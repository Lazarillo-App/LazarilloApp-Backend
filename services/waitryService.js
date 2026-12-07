// services/waitryService.js
//
// Waitry (apidoc.waitry.net, 07/12/2026): POS gastronómico / plataforma de pedidos con API REST oficial
// (https://api.waitry.net/1/ en producción, https://api.waitry.net/dev/ en sandbox). Reglas:
//  - SOLO lectura: solo usa POST /user/login/login y POST /analytics/analytics/getordersdetails/.
//    Nunca llama endpoints de escritura (setLayout, update, cancelexternal, event, etc.).
//  - Autenticación: credenciales de partner (env WAITRY_CLIENT_ID / WAITRY_CLIENT_SECRET o propias del negocio)
//    + usuario con perfil «interface» y contraseña del cliente (cifrados). El bearer token dura 14 días y
//    se renueva automáticamente al vencer o ante un 401.
//  - Un negocio de Lazarillo = un local de Waitry (place_id).
//  - getordersdetails no tiene paginación: se pide por tramos de hasta 7 días; si un tramo falla por tamaño
//    o timeout (5xx), se parte a la mitad automáticamente hasta 1 día por pedido.
//
// Qué se trae a nuestras tablas:
//  - Panel de Resultados (gestion_ventas): por día y canal/sector (Salón, Take Away, Delivery…) con totales,
//    descuentos y cubiertos (serviceChargeCount).
//  - Artículos (maxi_articles, origen 'waitry'): cada artículo visto en las ventas (articulo_id = 600000000 + itemId).
//    Lo editado en Lazarillo no se pisa.
//  - Ventas por artículo (sales_daily_items, source 'waitry' + rebuildSalesDailyRange): cantidad e importe por día.
//  - Órdenes resumidas (waitry_ordenes): canal, mesa, pagado, cliente (nombre, email, teléfono).
'use strict';

const pool = require('../config/db');
const historial = require('./historialAtras');
const { encryptSecret, decryptSecretCompat } = require('../utils/cryptoField');
const { rebuildSalesDailyRange } = require('./salesDailyRebuildService');

const API_PROD = 'https://api.waitry.net/1';
const API_SANDBOX = 'https://api.waitry.net/dev';
const UA = 'Lazarillo-conector/1.0 (+https://lazarillo.com.ar)';
const SOURCE = 'waitry';
const DIAS_HISTORIAL = 90;   // primera vez: 3 meses
const DIAS_REPASO = 3;       // cada noche se repasan los últimos días (órdenes cerradas tarde)
const TRAMO_DIAS = 7;        // getordersdetails no pagina: tramos de 7 días (se parte hasta 1 día si falla)
const TOKEN_TTL_DIAS = 13;   // Waitry emite tokens válidos por 14 días; renovamos al día 13
const ART_BASE = 600000000;  // fuera de MaxiRest/Fudo (chicos), Cucina (700M) y Wona (800M)
const TZ = 'America/Argentina/Buenos_Aires';
const TRAER_DEFAULT = { ventas: true, articulos: true };
const TIMEOUT_MS = 45000;

const txt = (v) => (v == null ? '' : String(v).trim());
const num = (v) => (Number.isFinite(Number(v)) ? Number(v) : 0);
const redondear = (n) => Math.round(num(n) * 100) / 100;
const enCurso = new Set();

// ───────────────────────── fechas (puras) ─────────────────────────

function hoyAr() { return new Intl.DateTimeFormat('en-CA', { timeZone: TZ }).format(new Date()); }
function sumarDias(dia, n) {
  const d = new Date(`${dia}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}
function diaDe(v) {
  if (!v) return null;
  if (v instanceof Date && v.getUTCHours() === 0 && v.getUTCMinutes() === 0 && v.getUTCSeconds() === 0) return v.toISOString().slice(0, 10);
  if (v instanceof Date) return new Intl.DateTimeFormat('en-CA', { timeZone: TZ }).format(v);
  const s = String(v);
  return /^\d{4}-\d{2}-\d{2}/.test(s) ? s.slice(0, 10) : null;
}
function tramos(desde, hasta, largo = TRAMO_DIAS) {
  const out = [];
  for (let d = desde; d <= hasta; d = sumarDias(d, largo)) {
    const h = sumarDias(d, largo - 1);
    out.push([d, h < hasta ? h : hasta]);
  }
  return out;
}
function diasEntre(desde, hasta) {
  const a = new Date(`${desde}T12:00:00Z`).getTime();
  const b = new Date(`${hasta}T12:00:00Z`).getTime();
  return Math.max(1, Math.round((b - a) / 86400000) + 1);
}
const slug = (s) => txt(s).toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40) || 'waitry';
const baseUrl = (ambiente) => (String(ambiente || 'prod').toLowerCase() === 'sandbox' ? API_SANDBOX : API_PROD);

// ───────────────────────── transformaciones (puras, con test) ─────────────────────────

/**
 * Timestamp de Waitry: { date: "2026-12-01 21:15:30.000000", timezone: "America/Argentina/Buenos_Aires" }
 * o string ISO/SQL → { day: 'YYYY-MM-DD', hora: 'HH:MM' } (o null).
 */
function fechaHoraAr(ts) {
  const raw = typeof ts === 'object' && ts !== null ? txt(ts.date) : txt(ts);
  if (!raw) return null;
  // Si viene con offset explícito o Z, convertir a zona Argentina.
  if (/(Z|[+-]\d{2}:?\d{2})$/.test(raw)) {
    const d = new Date(raw);
    if (Number.isNaN(d.getTime())) return null;
    const fmt = new Intl.DateTimeFormat('sv-SE', {
      timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false,
    }).format(d);
    return { day: fmt.slice(0, 10), hora: fmt.slice(11, 16) };
  }
  const m = raw.match(/^(\d{4}-\d{2}-\d{2})(?:[ T](\d{2}:\d{2}))?/);
  if (!m) return null;
  return { day: m[1], hora: m[2] || '12:00' };
}

/** Locales devueltos por POST /user/login/login (places[] o defaultPlace). */
function placesDeLogin(j) {
  const raw = Array.isArray(j?.places) && j.places.length
    ? j.places
    : (j?.defaultPlace ? [j.defaultPlace] : (Array.isArray(j?.response?.places) ? j.response.places : []));
  const vistos = new Set();
  const out = [];
  for (const p of raw) {
    const id = Number(p?.placeId ?? p?.place_id ?? p?.id);
    if (!Number.isFinite(id) || id <= 0 || vistos.has(id)) continue;
    vistos.add(id);
    out.push({
      id,
      nombre: txt(p.name) || `Local ${id}`,
      direccion: txt(p.address) || null,
      publicado: p.published == null ? true : !!p.published,
    });
  }
  return out;
}

const articuloDe = (itemId) => {
  const n = Number(itemId);
  return Number.isInteger(n) && n > 0 && n < 100000000 ? ART_BASE + n : null;
};

function esCancelada(o) {
  if (!o) return true;
  if (o.canceled === true || o.canceled === 1) return true;
  if (typeof o.canceled === 'string' && o.canceled.trim() !== '' && o.canceled.trim() !== '0' && o.canceled.trim().toLowerCase() !== 'false') return true;
  return false;
}

function canalDe(o) {
  return txt(o?.table?.layout?.name) || txt(o?.table?.layout?.sector) || 'Waitry';
}

function medioDe(o) {
  // Si en una versión nueva Waitry informa medio explícito (paymentMethod / payments), lo tomamos.
  const explicito = txt(o?.paymentMethod?.name ?? o?.paymentMethod ?? o?.payments?.[0]?.method ?? o?.payments?.[0]?.name);
  if (explicito) return explicito;
  if (o?.table?.layout?.paymentElectronic) return 'Pago electrónico';
  return canalDe(o);
}

function comensalDe(o) {
  const u = Array.isArray(o?.orderUsers) && o.orderUsers.length ? o.orderUsers[0]?.user : null;
  if (!u) return { nombre: null, email: null, telefono: null };
  const nombre = [txt(u.person?.name), txt(u.person?.lastName)].filter(Boolean).join(' ') || txt(u.username) || null;
  return {
    nombre,
    email: txt(u.email) || null,
    telefono: txt(u.cellphone) || null,
  };
}

/**
 * Transforma un arreglo de órdenes de /analytics/analytics/getordersdetails/ en las 4 vistas de Lazarillo:
 *  - filasPanel: para gestion_ventas (agrupado por día y canal/medio)
 *  - ventasProducto: para waitry_ventas_dia → sales_daily_items
 *  - productos: catálogo de artículos vistos en las ventas → waitry_productos → maxi_articles
 *  - ordenes: resumen por orden (canal, mesa, cubiertos, cliente) → waitry_ordenes
 */
function transformarOrdenes(lista, placeId) {
  const panelMap = new Map();     // `${day}|${canal}|${medio}` → { day, canal, medio, total, descuento, cubiertos }
  const ventasMap = new Map();    // `${day}|${itemId}` → { day, itemId, qty, amount }
  const prodMap = new Map();      // itemId → { itemId, nombre, precio, codigoExterno }
  const ordenes = [];

  for (const o of lista || []) {
    if (esCancelada(o)) continue;
    const fh = fechaHoraAr(o.timestamp || o.pickupTime);
    if (!fh) continue;
    const { day, hora } = fh;
    const canal = canalDe(o);
    const medio = medioDe(o);
    const cub = Math.max(0, Math.round(num(o.serviceChargeCount)));
    const cli = comensalDe(o);

    let sumaItems = 0;
    let sumaDesc = 0;
    for (const oi of Array.isArray(o.orderItems) ? o.orderItems : []) {
      if (!oi || oi.deletedAt) continue;
      const qty = num(oi.count);
      if (qty <= 0) continue;
      const unit = num(oi.price ?? oi.item?.price);
      const desc = Math.max(0, num(oi.discount));
      const sub = oi.subtotal != null && oi.subtotal !== '' ? num(oi.subtotal) : Math.max(0, unit * qty - desc);
      sumaItems += sub;
      sumaDesc += desc;

      const itemId = Number(oi.item?.itemId ?? oi.itemId);
      if (Number.isInteger(itemId) && itemId > 0) {
        const nombre = txt(oi.item?.name || oi.name).slice(0, 200) || `Artículo ${itemId}`;
        const codigoExterno = txt(oi.item?.externalCode || oi.item?.externalId) || null;
        const precio = num(oi.item?.price ?? oi.price);
        const prev = prodMap.get(itemId);
        if (!prev || precio > 0) prodMap.set(itemId, { itemId, nombre, precio: precio || prev?.precio || 0, codigoExterno: codigoExterno || prev?.codigoExterno || null });

        const vk = `${day}|${itemId}`;
        const va = ventasMap.get(vk) || { day, itemId, qty: 0, amount: 0 };
        va.qty += qty;
        va.amount += sub;
        ventasMap.set(vk, va);
      }
    }

    const totalOrden = o.totalAmount != null && o.totalAmount !== '' ? num(o.totalAmount) : sumaItems;
    const pk = `${day}|${canal}|${medio}`;
    const pa = panelMap.get(pk) || { day, canal, medio, total: 0, descuento: 0, cubiertos: 0 };
    pa.total += totalOrden;
    pa.descuento += sumaDesc;
    pa.cubiertos += cub;
    panelMap.set(pk, pa);

    const orderId = Number(o.orderId);
    if (Number.isInteger(orderId) && orderId > 0) {
      ordenes.push({
        orderId,
        day,
        hora,
        canal,
        mesa: txt(o.table?.name || o.table?.number) || null,
        total: redondear(totalOrden),
        descuento: redondear(sumaDesc),
        cubiertos: cub,
        pagado: !!o.paid,
        pagoElectronico: !!o.table?.layout?.paymentElectronic,
        medioPago: medio,
        clienteNombre: cli.nombre,
        clienteEmail: cli.email,
        clienteTelefono: cli.telefono,
      });
    }
  }

  // Filas para gestion_ventas: una por día y canal/medio (mismo molde que cucinaService).
  const filasPanel = [...panelMap.values()]
    .filter((x) => redondear(x.total) !== 0)
    .sort((a, b) => a.day.localeCompare(b.day) || b.total - a.total)
    .map((x) => {
      const total = redondear(x.total);
      const etiqueta = x.canal === x.medio ? x.canal : `${x.canal} · ${x.medio}`;
      return {
        rowId: `waitry-${placeId}-${x.day}-${slug(etiqueta)}`,
        comprobant: `Waitry · ${etiqueta}`,
        hora: '12:00',
        tipo: 'Waitry',
        cub: x.cubiertos ? String(x.cubiertos) : null,
        cobro: x.medio,
        codCobro: null,
        importe: total,
        total,
        descuento: redondear(x.descuento),
        cliNombre: null,
        fecha: `${x.day} 12:00:00`,
      };
    });

  const ventasProducto = [...ventasMap.values()].map((v) => ({ ...v, qty: Math.round(v.qty * 1000) / 1000, amount: redondear(v.amount) }));
  const productos = [...prodMap.values()].map((p) => ({ ...p, precio: redondear(p.precio) }));
  return { filasPanel, ventasProducto, productos, ordenes };
}

// ───────────────────────── cliente de la API ─────────────────────────

class ErrorWaitry extends Error { constructor(code, message) { super(message); this.code = code; } }

function partnerDe(override = {}) {
  const clientId = txt(override.clientId) || txt(process.env.WAITRY_CLIENT_ID);
  const clientSecret = txt(override.clientSecret) || txt(process.env.WAITRY_CLIENT_SECRET);
  return { clientId, clientSecret };
}

async function postJson(url, body, { token = null, fetchFn = fetch } = {}) {
  const headers = { 'User-Agent': UA, Accept: 'application/json', 'Content-Type': 'application/json' };
  if (token) headers.Authorization = `bearer ${token}`;
  const r = await fetchFn(url, {
    method: 'POST',
    headers,
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  const cuerpo = await r.text().catch(() => '');
  let j = null;
  try { j = JSON.parse(cuerpo); } catch { /* respuesta no JSON */ }
  if (r.status === 401 || r.status === 403) {
    throw new ErrorWaitry('waitry_clave_invalida', 'Waitry rechazó las credenciales o el token venció.');
  }
  if (r.status >= 500) {
    throw new ErrorWaitry('waitry_error_servidor', `Waitry respondió ${r.status} en ${url}`);
  }
  if (!r.ok || j == null) {
    throw new ErrorWaitry('waitry_error', `Waitry respondió ${r.status}${j?.msg || j?.message ? `: ${j.msg || j.message}` : ''}`);
  }
  if (j.ok === false) {
    const msg = txt(j.msg || j.message || j.msg_key);
    if (/auth|token|login|pass|cred|invalid|unauthorized/i.test(msg)) {
      throw new ErrorWaitry('waitry_clave_invalida', `Waitry rechazó las credenciales (${msg}).`);
    }
    throw new ErrorWaitry('waitry_error', msg || 'Waitry devolvió un error.');
  }
  return j;
}

async function loginWaitry({ usuario, password, ambiente = 'prod', clientId, clientSecret }, { fetchFn = fetch } = {}) {
  const p = partnerDe({ clientId, clientSecret });
  if (!p.clientId || !p.clientSecret) {
    throw new ErrorWaitry('waitry_sin_partner', 'Faltan las credenciales de partner de Waitry (WAITRY_CLIENT_ID / WAITRY_CLIENT_SECRET).');
  }
  const j = await postJson(`${baseUrl(ambiente)}/user/login/login`, {
    client_id: p.clientId,
    client_secret: p.clientSecret,
    grant_type: 'password',
    user: txt(usuario),
    password: String(password ?? ''),
  }, { fetchFn });
  const token = txt(j?.response?.access_token ?? j?.access_token);
  if (!token) throw new ErrorWaitry('waitry_clave_invalida', 'Waitry no devolvió access_token al iniciar sesión.');
  return { token, places: placesDeLogin(j), raw: j };
}

/** Pide órdenes de [desde, hasta]; si el servidor devuelve 5xx/timeout en un tramo de varios días, lo parte a la mitad. */
async function pedirOrdenesAdaptativo({ pedir, desde, hasta }) {
  try {
    return await pedir(desde, hasta);
  } catch (e) {
    const dias = diasEntre(desde, hasta);
    const divisible = e.code === 'waitry_error_servidor' || e.name === 'TimeoutError' || e.name === 'AbortError';
    if (!divisible || dias <= 1) throw e;
    const mitad = sumarDias(desde, Math.floor(dias / 2) - 1);
    const izq = await pedirOrdenesAdaptativo({ pedir, desde, hasta: mitad });
    const der = await pedirOrdenesAdaptativo({ pedir, desde: sumarDias(mitad, 1), hasta });
    return [...izq, ...der];
  }
}

async function leerConexion(bid) {
  const { rows } = await pool.query('SELECT * FROM integraciones_waitry WHERE business_id = $1', [bid]);
  return rows[0] || null;
}

async function tokenVigente(con, { forzar = false } = {}) {
  const exp = con.token_expira_at ? new Date(con.token_expira_at).getTime() : 0;
  if (!forzar && con.access_token && exp > Date.now() + 60 * 60 * 1000) {
    const t = decryptSecretCompat(con.access_token);
    if (t) return t;
  }
  const { token } = await loginWaitry({
    usuario: con.usuario,
    password: decryptSecretCompat(con.password),
    ambiente: con.ambiente,
    clientId: con.client_id ? decryptSecretCompat(con.client_id) : null,
    clientSecret: con.client_secret ? decryptSecretCompat(con.client_secret) : null,
  });
  const expira = new Date(Date.now() + TOKEN_TTL_DIAS * 86400 * 1000);
  await pool.query(
    'UPDATE integraciones_waitry SET access_token = $2, token_expira_at = $3, updated_at = now() WHERE business_id = $1',
    [con.business_id, encryptSecret(token), expira]);
  con.access_token = encryptSecret(token);
  con.token_expira_at = expira;
  return token;
}

function clienteDe(con) {
  const url = `${baseUrl(con.ambiente)}/analytics/analytics/getordersdetails/`;
  const pedirRango = async (desde, hasta) => {
    const ejecutar = async (forzarLogin) => {
      const token = await tokenVigente(con, { forzar: forzarLogin });
      const j = await postJson(url, { placeId: con.place_id, from: desde, to: hasta, layoutId: null }, { token });
      return Array.isArray(j?.response) ? j.response : [];
    };
    try {
      return await ejecutar(false);
    } catch (e) {
      if (e.code === 'waitry_clave_invalida') return ejecutar(true);
      throw e;
    }
  };
  return {
    ordenes: (desde, hasta) => pedirOrdenesAdaptativo({ pedir: pedirRango, desde, hasta }),
  };
}

// ───────────────────────── guardar en tablas de Lazarillo ─────────────────────────

async function guardarProductos(bid, productos) {
  if (!productos.length) return;
  await pool.query(
    `INSERT INTO waitry_productos AS p (business_id, item_id, codigo_externo, nombre, precio, articulo_id, visto_at)
     SELECT $1, t.item_id, t.cod, t.nombre, t.precio, t.art, now()
       FROM UNNEST($2::int[], $3::text[], $4::text[], $5::numeric[], $6::int[])
         AS t(item_id, cod, nombre, precio, art)
     ON CONFLICT (business_id, item_id) DO UPDATE SET
       codigo_externo = COALESCE(NULLIF(EXCLUDED.codigo_externo, ''), p.codigo_externo),
       nombre = COALESCE(NULLIF(EXCLUDED.nombre, ''), p.nombre),
       precio = CASE WHEN EXCLUDED.precio > 0 THEN EXCLUDED.precio ELSE p.precio END,
       visto_at = now()`,
    [bid, productos.map((x) => x.itemId), productos.map((x) => x.codigoExterno),
      productos.map((x) => x.nombre), productos.map((x) => x.precio), productos.map((x) => articuloDe(x.itemId))]);
}

async function guardarPanel(con, desde, hasta, filas) {
  const bid = con.business_id;
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query(
      `DELETE FROM gestion_ventas WHERE business_id = $1 AND "rowId" LIKE $5
         AND fecha >= $2::date AND fecha < $3::date + 1 AND NOT ("rowId" = ANY($4::text[]))`,
      [bid, desde, hasta, filas.map((f) => f.rowId), `waitry-${con.place_id}-%`]);
    if (filas.length) {
      await client.query(
        `INSERT INTO gestion_ventas (business_id, branch_id, "rowId", comprobant, hora, tipo, cub, cobro, "codCobro",
                                    importe, "importeTrabajado", total, descuento, "cliNombre", fecha)
         SELECT $1, $2::bigint, t."rowId", t.comprobant, t.hora, t.tipo, t.cub, t.cobro, t."codCobro",
                t.importe, t.importe, t.total, t.descuento, t."cliNombre", t.fecha
           FROM UNNEST($3::text[], $4::text[], $5::text[], $6::text[], $7::text[], $8::text[], $9::text[],
                       $10::numeric[], $11::numeric[], $12::numeric[], $13::text[], $14::timestamp[])
             AS t("rowId", comprobant, hora, tipo, cub, cobro, "codCobro", importe, total, descuento, "cliNombre", fecha)
         ON CONFLICT (business_id, "rowId") DO UPDATE SET
           comprobant = EXCLUDED.comprobant, hora = EXCLUDED.hora, tipo = EXCLUDED.tipo, cub = EXCLUDED.cub, cobro = EXCLUDED.cobro,
           importe = EXCLUDED.importe, total = EXCLUDED.total, descuento = EXCLUDED.descuento, fecha = EXCLUDED.fecha`,
        [bid, con.branch_id ?? null, filas.map((f) => f.rowId), filas.map((f) => f.comprobant), filas.map((f) => f.hora),
          filas.map((f) => f.tipo), filas.map((f) => f.cub), filas.map((f) => f.cobro), filas.map((f) => f.codCobro),
          filas.map((f) => f.importe), filas.map((f) => f.total), filas.map((f) => f.descuento), filas.map((f) => f.cliNombre),
          filas.map((f) => f.fecha)]);
    }
    await client.query('COMMIT');
  } catch (e) {
    await client.query('ROLLBACK').catch(() => {});
    throw e;
  } finally {
    client.release();
  }
}

async function guardarVentasYOrdenes(bid, desde, hasta, ventas, ordenes) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('DELETE FROM waitry_ventas_dia WHERE business_id = $1 AND day BETWEEN $2::date AND $3::date', [bid, desde, hasta]);
    if (ventas.length) {
      await client.query(
        `INSERT INTO waitry_ventas_dia (business_id, day, item_id, qty, amount)
         SELECT $1, * FROM UNNEST($2::date[], $3::int[], $4::numeric[], $5::numeric[])
         ON CONFLICT (business_id, day, item_id) DO UPDATE SET qty = EXCLUDED.qty, amount = EXCLUDED.amount, traida_at = now()`,
        [bid, ventas.map((v) => v.day), ventas.map((v) => v.itemId), ventas.map((v) => v.qty), ventas.map((v) => v.amount)]);
    }
    await client.query('DELETE FROM waitry_ordenes WHERE business_id = $1 AND day BETWEEN $2::date AND $3::date', [bid, desde, hasta]);
    if (ordenes.length) {
      await client.query(
        `INSERT INTO waitry_ordenes (business_id, order_id, day, hora, canal, mesa, total, descuento, cubiertos,
                                     pagado, pago_electronico, medio_pago, cliente_nombre, cliente_email, cliente_telefono)
         SELECT $1, * FROM UNNEST($2::bigint[], $3::date[], $4::text[], $5::text[], $6::text[], $7::numeric[], $8::numeric[],
                                  $9::int[], $10::boolean[], $11::boolean[], $12::text[], $13::text[], $14::text[], $15::text[])
         ON CONFLICT (business_id, order_id) DO UPDATE SET
           day = EXCLUDED.day, hora = EXCLUDED.hora, canal = EXCLUDED.canal, mesa = EXCLUDED.mesa,
           total = EXCLUDED.total, descuento = EXCLUDED.descuento, cubiertos = EXCLUDED.cubiertos,
           pagado = EXCLUDED.pagado, pago_electronico = EXCLUDED.pago_electronico, medio_pago = EXCLUDED.medio_pago,
           cliente_nombre = EXCLUDED.cliente_nombre, cliente_email = EXCLUDED.cliente_email,
           cliente_telefono = EXCLUDED.cliente_telefono, traida_at = now()`,
        [bid, ordenes.map((o) => o.orderId), ordenes.map((o) => o.day), ordenes.map((o) => o.hora), ordenes.map((o) => o.canal),
          ordenes.map((o) => o.mesa), ordenes.map((o) => o.total), ordenes.map((o) => o.descuento), ordenes.map((o) => o.cubiertos),
          ordenes.map((o) => o.pagado), ordenes.map((o) => o.pagoElectronico), ordenes.map((o) => o.medioPago),
          ordenes.map((o) => o.clienteNombre), ordenes.map((o) => o.clienteEmail), ordenes.map((o) => o.clienteTelefono)]);
    }
    await client.query('COMMIT');
  } catch (e) {
    await client.query('ROLLBACK').catch(() => {});
    throw e;
  } finally {
    client.release();
  }
}

/** Crea/actualiza artículos en maxi_articles (mismas reglas que Cucina/Wona/Fudo: lo editado en Lazarillo no se pisa). */
async function aplicarArticulos(bid) {
  const { rows: prods } = await pool.query('SELECT * FROM waitry_productos WHERE business_id = $1 AND articulo_id IS NOT NULL', [bid]);
  if (!prods.length) return { nuevos: 0, actualizados: 0 };
  const { rows: existentes } = await pool.query('SELECT articulo_id FROM maxi_articles WHERE business_id = $1 AND articulo_id = ANY($2::int[])',
    [bid, prods.map((p) => p.articulo_id)]);
  const yaEstaban = new Set(existentes.map((e) => Number(e.articulo_id)));
  const nuevos = prods.filter((p) => !yaEstaban.has(Number(p.articulo_id)));
  const client = await pool.connect();
  let actualizados = 0;
  try {
    await client.query('BEGIN');
    const r = await client.query(
      `WITH d AS (
         SELECT * FROM UNNEST($2::bigint[], $3::text[], $4::text[], $5::text[], $6::numeric[], $7::jsonb[])
           AS t(articulo_id, nombre, categoria, subrubro, precio, raw)
       )
       INSERT INTO maxi_articles (business_id, articulo_id, nombre, categoria, subrubro, precio, costo, raw, origen,
                                  nombre_maxi, categoria_maxi, subrubro_maxi, precio_maxi, updated_at)
       SELECT $1, articulo_id, nombre, categoria, subrubro, precio, 0, raw, '${SOURCE}', nombre, categoria, subrubro, precio, NOW() FROM d
       ON CONFLICT (business_id, articulo_id) DO UPDATE SET
         precio = CASE WHEN maxi_articles.precio IS DISTINCT FROM maxi_articles.precio_maxi THEN maxi_articles.precio ELSE EXCLUDED.precio END,
         nombre = CASE WHEN maxi_articles.nombre IS DISTINCT FROM maxi_articles.nombre_maxi THEN maxi_articles.nombre ELSE EXCLUDED.nombre END,
         precio_maxi = EXCLUDED.precio, nombre_maxi = EXCLUDED.nombre, updated_at = NOW()
       WHERE maxi_articles.origen = '${SOURCE}'
         AND (maxi_articles.nombre_maxi, maxi_articles.precio_maxi) IS DISTINCT FROM (EXCLUDED.nombre, EXCLUDED.precio)
         AND NOT EXISTS (SELECT 1 FROM article_price_config apc
                          WHERE apc.business_id = maxi_articles.business_id AND apc.scope = 'articulo'
                            AND apc.scope_id = maxi_articles.articulo_id::text AND apc.precio_manual IS NOT NULL)
       RETURNING (xmax = 0) AS nuevo`,
      [bid, prods.map((p) => p.articulo_id), prods.map((p) => p.nombre || `Artículo ${p.item_id}`),
        prods.map(() => 'Sin rubro'), prods.map(() => 'Sin subrubro'), prods.map((p) => num(p.precio)),
        prods.map((p) => JSON.stringify({ itemId: p.item_id, codigoExterno: p.codigo_externo, _source: SOURCE }))]);
    actualizados = r.rows.filter((x) => !x.nuevo).length;
    if (nuevos.length) {
      await client.query(
        `INSERT INTO maxi_article_map (business_id, articulo_id, categoria, subrubro, updated_at)
         SELECT $1, t.id, 'Sin rubro', 'Sin subrubro', now() FROM UNNEST($2::int[]) AS t(id)
         ON CONFLICT (business_id, articulo_id) DO NOTHING`,
        [bid, nuevos.map((p) => p.articulo_id)]);
    }
    await client.query('COMMIT');
  } catch (e) {
    await client.query('ROLLBACK').catch(() => {});
    throw e;
  } finally {
    client.release();
  }
  if (nuevos.length) {
    const { applyArticuloGroupRules, autoAssignNewArticles } = require('./autoGroupAssignment');
    for (const [n, fn] of [['reglas de rubro', applyArticuloGroupRules], ['auto-asignar', autoAssignNewArticles]]) {
      try { await fn(bid); } catch (e) { console.warn(`[waitry] ${bid} ${n}:`, e.message); }
    }
  }
  return { nuevos: nuevos.length, actualizados };
}

/** Pasa las ventas por artículo de esos días a sales_daily_items y rearma sales_daily. */
async function volcar(con, desde, hasta) {
  const bid = con.business_id;
  const branchId = con.branch_id ?? null;
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const { rows } = await client.query(
      `SELECT v.day::text AS day, p.articulo_id, MAX(COALESCE(ma.nombre, p.nombre)) AS nombre, SUM(v.qty) AS qty, SUM(v.amount) AS amount
         FROM waitry_ventas_dia v
         JOIN waitry_productos p ON p.business_id = v.business_id AND p.item_id = v.item_id AND p.articulo_id IS NOT NULL
         LEFT JOIN maxi_articles ma ON ma.business_id = v.business_id AND ma.articulo_id = p.articulo_id
        WHERE v.business_id = $1 AND v.day BETWEEN $2::date AND $3::date
        GROUP BY v.day, p.articulo_id`, [bid, desde, hasta]);
    const conVentas = [...new Set(rows.map((r) => r.day))];
    await client.query(
      `DELETE FROM sales_daily_items
        WHERE business_id = $1 AND branch_id IS NOT DISTINCT FROM $3::bigint
          AND (source IN ('csv','maxi','fudo','wona','cucina','waitry') AND day = ANY($2::date[])
               OR source = 'waitry' AND day BETWEEN $4::date AND $5::date)`,
      [bid, conVentas, branchId, desde, hasta]);
    if (rows.length) {
      await client.query(
        `INSERT INTO sales_daily_items (business_id, branch_id, day, article_id, article_name, qty, amount, source)
         SELECT $1, $2::bigint, day, article_id, article_name, qty, amount, '${SOURCE}'
           FROM UNNEST($3::date[], $4::int[], $5::text[], $6::numeric[], $7::numeric[]) AS t(day, article_id, article_name, qty, amount)`,
        [bid, branchId, rows.map((r) => r.day), rows.map((r) => r.articulo_id), rows.map((r) => r.nombre), rows.map((r) => r.qty), rows.map((r) => r.amount)]);
    }
    await rebuildSalesDailyRange({ businessId: bid, from: desde, to: hasta, client });
    await client.query('COMMIT');
    return { filas: rows.length };
  } catch (e) {
    await client.query('ROLLBACK').catch(() => {});
    throw e;
  } finally {
    client.release();
  }
}

// ───────────────────────── sincronizar ─────────────────────────

function normalizarTraer(t) {
  const o = { ...TRAER_DEFAULT };
  if (t && typeof t === 'object' && 'articulos' in t) o.articulos = !!t.articulos;
  o.ventas = true;
  return o;
}
function avisar(businessId, args) {
  const { avisarAlEquipo } = require('./notificationService');
  return avisarAlEquipo({ businessId, ...args }).catch((e) => console.error('[waitry] aviso', businessId, e.message));
}

async function traerTramo(con, api, a, b) {
  const bid = con.business_id;
  const crudas = await api.ordenes(a, b);
  const { filasPanel, ventasProducto, productos, ordenes } = transformarOrdenes(crudas, con.place_id);
  await guardarPanel(con, a, b, filasPanel);
  await guardarProductos(bid, productos);
  await guardarVentasYOrdenes(bid, a, b, ventasProducto, ordenes);
  return {
    ordenes: ordenes.length,
    panelFilas: filasPanel.length,
    total: Math.round(filasPanel.reduce((s, f) => s + f.importe, 0)),
    cubiertos: filasPanel.reduce((s, f) => s + num(f.cub), 0),
    ventasFilas: ventasProducto.length,
  };
}

async function sincronizar(businessId, { desde = null, hasta = null, origen = 'manual' } = {}) {
  const bid = Number(businessId);
  if (enCurso.has(bid)) return { ok: false, error: 'waitry_en_curso' };
  const con = await leerConexion(bid);
  if (!con) return { ok: false, error: 'waitry_no_conectado' };
  enCurso.add(bid);
  const resumen = { origen };
  try {
    const api = clienteDe(con);
    const traer = normalizarTraer(con.traer);
    const hoy = hoyAr();
    const ayer = sumarDias(hoy, -1);
    const h = hasta || (origen === 'cron' ? ayer : hoy);
    const guardado = diaDe(con.ventas_hasta);
    const d = desde || (guardado ? sumarDias(guardado, -DIAS_REPASO) : sumarDias(ayer, -DIAS_HISTORIAL));
    Object.assign(resumen, { desde: d, hasta: h, ordenes: 0, panel: { filas: 0, total: 0, cubiertos: 0 }, ventas: { filas: 0 } });

    let hastaOk = null;
    for (const [a, b] of tramos(d, h, TRAMO_DIAS)) {
      const t = await traerTramo(con, api, a, b);
      resumen.ordenes += t.ordenes;
      resumen.panel.filas += t.panelFilas;
      resumen.panel.total += t.total;
      resumen.panel.cubiertos += t.cubiertos;
      resumen.ventas.filas += t.ventasFilas;
      hastaOk = b;
    }

    if (traer.articulos && hastaOk) resumen.articulos = await aplicarArticulos(bid);
    if (hastaOk) await volcar(con, d, hastaOk);
    const nuevoHasta = hastaOk ? (hastaOk < ayer ? hastaOk : ayer) : null;

    // De noche, una vez al día hacia adelante, sigue trayendo historial hacia atrás (mismo patrón que Cucina).
    if (origen === 'cron' && nuevoHasta && nuevoHasta >= ayer) {
      resumen.historial = await historial.avanzar({
        source: SOURCE, bid, inicio: sumarDias(ayer, -DIAS_HISTORIAL), largo: 14, maxTramos: 6,
        traerTramo: async (a, b) => {
          const t = await traerTramo(con, api, a, b);
          if (traer.articulos && t.ventasFilas) await aplicarArticulos(bid);
          await volcar(con, a, b);
          return t.ordenes + t.ventasFilas;
        },
      });
    }

    await pool.query(
      `UPDATE integraciones_waitry SET ultimo_sync_at = now(), ultimo_sync_error = NULL, ultimo_resumen = $3,
              ventas_hasta = CASE WHEN $2::date IS NULL THEN ventas_hasta ELSE GREATEST(COALESCE(ventas_hasta, $2::date), $2::date) END,
              updated_at = now()
        WHERE business_id = $1`, [bid, nuevoHasta, JSON.stringify(resumen)]);

    if (origen !== 'cron' || resumen.articulos?.nuevos) {
      const partes = [];
      if (resumen.panel.total) partes.push(`$ ${resumen.panel.total.toLocaleString('es-AR')} en ventas`);
      if (resumen.ordenes) partes.push(`${resumen.ordenes} órdenes`);
      if (resumen.articulos?.nuevos) partes.push(`${resumen.articulos.nuevos} artículos nuevos`);
      await avisar(bid, {
        type: 'waitry_sincronizado',
        title: `Waitry: ${partes.join(', ') || 'datos al día'}`,
        message: null,
        metadata: { kind: 'waitry_sync', desde: d, hasta: hastaOk || h },
      });
    }
    return { ok: true, ...resumen };
  } catch (e) {
    console.error(`[waitry] negocio ${bid}:`, e.message);
    await pool.query('UPDATE integraciones_waitry SET ultimo_sync_at = now(), ultimo_sync_error = $2, updated_at = now() WHERE business_id = $1',
      [bid, String(e.message || e).slice(0, 300)]).catch(() => {});
    if (e.code === 'waitry_clave_invalida') {
      await avisar(bid, {
        type: 'waitry_vencido',
        title: 'La conexión con Waitry dejó de funcionar',
        message: 'Waitry rechazó las credenciales guardadas. Revisalas en Configuración › Conexiones.',
        metadata: { kind: 'waitry_error' },
      });
    }
    return { ok: false, error: e.code || 'waitry_error', message: e.message };
  } finally {
    enCurso.delete(bid);
  }
}

// ───────────────────────── conexión ─────────────────────────

/** Locales (places) que ve ese usuario de Waitry. No guarda nada. */
async function locales({ usuario, password, ambiente = 'prod', clientId = null, clientSecret = null }) {
  if (!txt(usuario) || !String(password ?? '')) return { error: 'faltan_datos' };
  try {
    const { places } = await loginWaitry({ usuario, password, ambiente, clientId, clientSecret });
    return { ok: true, locales: places };
  } catch (e) {
    return { error: e.code || 'waitry_error', message: e.message };
  }
}

async function estado(businessId) {
  const con = await leerConexion(businessId);
  const p = partnerDe();
  const partnerListo = !!(p.clientId && p.clientSecret);
  if (!con) return { conectado: false, partner_configurado: partnerListo };
  const [{ rows: rP }, { rows: rO }] = await Promise.all([
    pool.query('SELECT COUNT(*)::int AS n FROM waitry_productos WHERE business_id = $1', [businessId]),
    pool.query('SELECT COUNT(*)::int AS n FROM waitry_ordenes WHERE business_id = $1', [businessId]),
  ]);
  return {
    conectado: true,
    partner_configurado: partnerListo || !!(con.client_id && con.client_secret),
    ambiente: con.ambiente,
    usuario: con.usuario,
    local: con.place_nombre,
    place_id: con.place_id,
    branch_id: con.branch_id,
    conectado_at: con.conectado_at,
    ventas_hasta: diaDe(con.ventas_hasta),
    ultimo_sync_at: con.ultimo_sync_at,
    ultimo_sync_error: con.ultimo_sync_error,
    ultimo_resumen: con.ultimo_resumen,
    sincronizando: enCurso.has(Number(businessId)),
    traer: normalizarTraer(con.traer),
    productos: rP[0]?.n || 0,
    ordenes: rO[0]?.n || 0,
    historial: await historial.estado(SOURCE, businessId),
  };
}

async function conectar(businessId, userId, { usuario, password, placeId, branchId = null, ambiente = 'prod', clientId = null, clientSecret = null, traer = null } = {}) {
  const u = txt(usuario);
  const pw = String(password ?? '');
  const pid = Number(placeId);
  const amb = String(ambiente || 'prod').toLowerCase() === 'sandbox' ? 'sandbox' : 'prod';
  if (!u || !pw || !Number.isFinite(pid)) return { error: 'faltan_datos' };

  let login;
  try {
    login = await loginWaitry({ usuario: u, password: pw, ambiente: amb, clientId, clientSecret });
  } catch (e) {
    return { error: e.code || 'waitry_error', message: e.message };
  }
  const lugar = login.places.find((x) => x.id === pid);
  if (!lugar) return { error: 'local_invalido', message: 'Ese local no pertenece a ese usuario de Waitry.' };

  const branch = branchId == null || branchId === '' ? null : Number(branchId);
  if (branch != null) {
    const { rows } = await pool.query('SELECT 1 FROM app_branches WHERE id = $1 AND business_id = $2', [branch, businessId]);
    if (!rows[0]) return { error: 'sucursal_lazarillo_invalida' };
  }

  const { rows: previa } = await pool.query('SELECT 1 FROM integraciones_waitry WHERE business_id = $1', [businessId]);
  const expira = new Date(Date.now() + TOKEN_TTL_DIAS * 86400 * 1000);
  await pool.query(
    `INSERT INTO integraciones_waitry (business_id, branch_id, ambiente, usuario, password, client_id, client_secret,
                                       access_token, token_expira_at, place_id, place_nombre, traer, conectado_por, conectado_at, ultimo_sync_error, updated_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, now(), NULL, now())
     ON CONFLICT (business_id) DO UPDATE SET
       branch_id = EXCLUDED.branch_id, ambiente = EXCLUDED.ambiente, usuario = EXCLUDED.usuario, password = EXCLUDED.password,
       client_id = EXCLUDED.client_id, client_secret = EXCLUDED.client_secret,
       access_token = EXCLUDED.access_token, token_expira_at = EXCLUDED.token_expira_at,
       place_id = EXCLUDED.place_id, place_nombre = EXCLUDED.place_nombre, traer = EXCLUDED.traer,
       conectado_por = EXCLUDED.conectado_por, conectado_at = now(), ultimo_sync_error = NULL, updated_at = now()`,
    [businessId, branch, amb, u, encryptSecret(pw),
      txt(clientId) ? encryptSecret(txt(clientId)) : null,
      txt(clientSecret) ? encryptSecret(txt(clientSecret)) : null,
      encryptSecret(login.token), expira, pid, lugar.nombre,
      JSON.stringify(normalizarTraer(traer)), userId || null]);

  await avisar(businessId, {
    actorUserId: userId,
    type: 'waitry_conectado',
    title: previa[0] ? `Se volvió a conectar Waitry (${lugar.nombre})` : `Se conectó Waitry (${lugar.nombre})`,
    message: 'Lazarillo trae de Waitry las ventas, artículos y órdenes todas las noches. La primera vez trae los últimos 3 meses.',
  });
  setImmediate(() => {
    sincronizar(businessId, { origen: 'conexion' }).catch((e) => console.error('[waitry] primera carga', businessId, e.message));
  });
  return { ok: true, conectado: true, local: lugar.nombre, ambiente: amb };
}

async function desconectar(businessId, userId) {
  const { rows } = await pool.query('DELETE FROM integraciones_waitry WHERE business_id = $1 RETURNING place_nombre', [businessId]);
  if (!rows[0]) return { error: 'waitry_no_conectado' };
  await historial.borrar(SOURCE, businessId);
  await avisar(businessId, {
    actorUserId: userId,
    type: 'waitry_desconectado',
    title: 'Se desconectó Waitry',
    message: 'Lazarillo dejó de traer los datos de Waitry. Lo que ya estaba cargado queda.',
  });
  return { ok: true };
}

async function corridaDiaria() {
  const { rows } = await pool.query('SELECT business_id FROM integraciones_waitry ORDER BY business_id');
  for (const r of rows) {
    try { await sincronizar(r.business_id, { origen: 'cron' }); } catch (e) { console.error('[waitry] corrida diaria', r.business_id, e.message); }
  }
  return { negocios: rows.length };
}

module.exports = {
  locales, estado, conectar, desconectar, sincronizar, corridaDiaria,
  // para tests y scripts
  _fechaHoraAr: fechaHoraAr, _placesDeLogin: placesDeLogin, _transformarOrdenes: transformarOrdenes,
  _tramos: tramos, _articuloDe: articuloDe, _esCancelada: esCancelada, _pedirOrdenesAdaptativo: pedirOrdenesAdaptativo,
  _normalizarTraer: normalizarTraer, _diaDe: diaDe, _baseUrl: baseUrl,
};
