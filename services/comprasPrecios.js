// services/comprasPrecios.js
//
// Compras › «¿Cuánto pago?» (Diego 10/12/2026): buscar un insumo desde el celular y ver cuánto se
// paga, en el negocio actual y en los otros negocios de la organización que el usuario puede ver.
//
// Nada está atado a un POS: lee las compras ya cargadas en Lazarillo (purchase_items, que llenan
// MaxiRest, los CSV, Fudo y la carga de facturas del Panel). Los insumos son de la organización
// (viven en el negocio principal); cada compra guarda el negocio donde se hizo.
//
// Precio = lo que se pagó por unidad base del insumo, con o sin impuestos según Configuración ›
// Insumos (mismo criterio que el costo). Si el insumo tiene envase (maestro del POS o envases de
// Lazarillo), también por envase: «Mapl» de 30 huevos. Las bonificaciones en $0 no cuentan.
// Solo lectura: no escribe nada, así que no lleva aviso a Notificaciones.
'use strict';

const pool = require('../config/db');
const { getConImpuestos, importeSql } = require('./precioCosteoInsumos');
const { leerFactoresEnvase } = require('./gestion/facturas/puente-costos');
const { avisarAbm } = require('./notificationService');

// «Ignorar este caso» (Diego 11/12/2026): «no quiere decir que no se habla más de ese insumo, sino que no
// aplica en esta oportunidad». Se ignora ESA comparación: este insumo, ese negocio, su precio y el tuyo. Si
// cambia cualquiera de los dos precios, o aparece otro negocio más barato, vuelve a aparecer.
let tablaIgnorados = null;
const asegurarIgnorados = () => (tablaIgnorados ||= pool.query(`
  CREATE TABLE IF NOT EXISTS compras_ignorados (
    id serial PRIMARY KEY, business_id int NOT NULL, insumo_id int NOT NULL, negocio text NOT NULL,
    precio_otro numeric(14,2) NOT NULL, precio_mio numeric(14,2) NOT NULL, user_id int,
    created_at timestamptz NOT NULL DEFAULT now(),
    UNIQUE (business_id, insumo_id, negocio, precio_otro, precio_mio))`).catch((e) => { tablaIgnorados = null; throw e; }));
const claveCaso = (insumoId, negocio, otro, mio) => `${insumoId}|${negocio}|${Number(otro).toFixed(2)}|${Number(mio).toFixed(2)}`;
async function casosIgnorados(bizId) {
  await asegurarIgnorados();
  const { rows } = await pool.query('SELECT insumo_id, negocio, precio_otro, precio_mio FROM compras_ignorados WHERE business_id = $1', [bizId]);
  return new Set(rows.map((r) => claveCaso(r.insumo_id, r.negocio, r.precio_otro, r.precio_mio)));
}

// Equivalencias (Diego 11/12/2026: «muestre el nombre del insumo del que lo paga menos, porque estás comparando
// peras con manzanas, e incluso se pueda cambiar la equivalencia»). Por organización: este insumo NO es aquel
// (mismo = false, no se compara más) o SÍ es aquel (mismo = true, se usa ese aunque el nombre no se parezca).
let tablaEquiv = null;
const asegurarEquiv = () => (tablaEquiv ||= pool.query(`
  CREATE TABLE IF NOT EXISTS compras_equivalencias (
    id serial PRIMARY KEY, organization_id int NOT NULL, insumo_id int NOT NULL, otro_insumo_id int NOT NULL,
    mismo boolean NOT NULL, user_id int, created_at timestamptz NOT NULL DEFAULT now(),
    UNIQUE (organization_id, insumo_id, otro_insumo_id))`).catch((e) => { tablaEquiv = null; throw e; }));
async function equivalencias(orgId, insumoIds = null) {
  await asegurarEquiv();
  const { rows } = await pool.query(
    `SELECT insumo_id, otro_insumo_id, mismo FROM compras_equivalencias WHERE organization_id = $1 ${insumoIds ? 'AND insumo_id = ANY($2::int[])' : ''}`,
    insumoIds ? [orgId, insumoIds] : [orgId]);
  const m = new Map();
  for (const r of rows) {
    const e = m.get(Number(r.insumo_id)) || { no: new Set(), si: new Set() };
    (r.mismo ? e.si : e.no).add(Number(r.otro_insumo_id));
    m.set(Number(r.insumo_id), e);
  }
  return m;
}
const SIN_EQUIV = { no: new Set(), si: new Set() };

// Datos de contacto del proveedor (Diego 15/12/2026: «cuando ponés el proveedor donde se compra más barato,
// sus datos de contacto: teléfono, mail o ambos, lo que haya»). null si no hay ninguno.
function contactoDe(p) {
  const limpio = (v) => (v == null ? null : String(v).trim() || null);
  const c = { nombre: limpio(p.contacto), telefono: limpio(p.telefono), celular: limpio(p.celular), email: limpio(p.email), localidad: limpio(p.localidad) };
  return c.telefono || c.celular || c.email ? c : null;
}

const DIAS_HISTORIA = 400;
const BASE_PROVEEDOR_PANEL = 9000000000;

// Negocios de la organización del negocio activo que el usuario puede abrir (mismo criterio que
// GET /businesses: dueño, asignaciones por negocio u organización, y soporte para super usuarios).
async function negociosVisibles(userId, activoId) {
  const { rows } = await pool.query(
    `WITH org AS (SELECT organization_id FROM app_businesses WHERE id = $2),
     propios AS (
       SELECT b.id FROM app_businesses b WHERE b.owner_id = $1
       UNION SELECT ub.business_id FROM user_businesses ub WHERE ub.user_id = $1
       UNION SELECT ua.scope_id FROM user_assignments ua
              WHERE ua.user_id = $1 AND ua.scope_type = 'business' AND ua.revoked_at IS NULL
       UNION SELECT b.id FROM user_assignments ua JOIN app_businesses b ON b.organization_id = ua.scope_id
              WHERE ua.user_id = $1 AND ua.scope_type = 'organization' AND ua.revoked_at IS NULL
       UNION SELECT b.id FROM app_businesses b
               JOIN organizations o ON o.id = b.organization_id AND o.soporte_activo
               JOIN app_users u ON u.id = $1 AND u.es_superusuario
     )
     SELECT b.id, b.name, b.organization_id
       FROM app_businesses b JOIN org ON org.organization_id = b.organization_id
      WHERE b.id = $2 OR b.id IN (SELECT id FROM propios)
      ORDER BY (b.id = $2) DESC, lower(b.name)`,
    [userId, activoId]
  );
  return rows;
}

// Envase con el que se compra: el primero del maestro (o el de Lazarillo). Sin envase: null.
function envaseDe(factores, codigo) {
  const envases = factores.get(Number(codigo));
  if (!envases || !envases.size) return null;
  const [nombre, factor] = [...envases.entries()][0];
  return factor > 0 && factor !== 1 ? { nombre, factor } : null;
}

async function contexto(req) {
  const principalId = Number(req.business?.id);
  const activoId = Number(req._insumosResolvedFrom || principalId);
  if (!principalId || !activoId) return { error: 'negocio_requerido' };
  const negocios = await negociosVisibles(req.user?.id, activoId);
  if (!negocios.length) return { error: 'sin_acceso' };
  const conImp = await getConImpuestos(activoId);
  const client = await pool.connect();
  let factores;
  try { factores = await leerFactoresEnvase(client, activoId, negocios[0].organization_id); }
  catch { factores = new Map(); }
  finally { client.release(); }
  return { principalId, activoId, negocios, ids: negocios.map((n) => Number(n.id)), conImp, factores };
}

const n = (v) => (v == null ? null : Number(v));
// Letra del comprobante («A-6-382339» → A; «Z-1121-…» → Z). Con Z, C o B no hay IVA para descontar:
// el precio pagado es el final y el neto es el mismo (Diego 10/12/2026: «no se da cuenta cuándo tiene IVA»).
const letraDe = (c) => { const m = String(c || '').match(/^(NC[ABC]?|[A-Z])\b/); return m ? m[1] : null; };

// Diego 10/12/2026: «me tiene que mostrar el precio neto y con IVA, por envase y unitario».
// Neto = lo facturado sin IVA ni internos; con IVA = neto + IVA + impuestos internos del renglón
// (las percepciones son de la factura entera, no del insumo). En facturas Z/C el IVA viene adentro: neto = con IVA.
const IMP_IVA = '(pi.precio_total + COALESCE(pi.iva_total_item, 0) + COALESCE(pi.imp_int_total, 0))';
const netoIva = (r, f) => {
  const c = Number(r.cantidad);
  if (!c) return { precioNeto: null, precioIva: null };
  return { precioNeto: (Number(r.importe_neto) / c) * f, precioIva: (Number(r.importe_iva) / c) * f };
};

// Búsqueda tolerante (Diego 10/12/2026: buscó «Huivo» desde el celu y no encontró los huevos).
// Si la búsqueda literal no trae nada, se compara por cómo suena y con hasta 1-2 letras de diferencia:
// «huivo», «huebo», «quezo», «ceboya» encuentran HUEVOS, QUESO, CEBOLLA.
const sinTildes = (t) => String(t || '').toLowerCase().normalize('NFD').replace(/\p{M}/gu, '');
function sonido(t) {
  return sinTildes(t)
    .replace(/h/g, '').replace(/v/g, 'b').replace(/z/g, 's').replace(/ll/g, 'y')
    .replace(/c([ei])/g, 's$1').replace(/qu/g, 'k').replace(/c/g, 'k').replace(/w/g, 'u')
    .replace(/(.)\1+/g, '$1');
}
// Errores de tipeo en el celular (Diego 10/12/2026: «Hiev» no encontraba HUEVOS): cambiar una letra por la
// de al lado en el teclado cuesta la mitad que cualquier otra (i↔u, e↔r, n↔m…).
const FILAS_TECLADO = ['qwertyuiop', 'asdfghjklñ', 'zxcvbnm'];
const VECINAS = new Map();
FILAS_TECLADO.forEach((fila, r) => [...fila].forEach((ch, i) => {
  const v = new Set([fila[i - 1], fila[i + 1]]);
  if (r > 0) { v.add(FILAS_TECLADO[r - 1][i]); v.add(FILAS_TECLADO[r - 1][i + 1]); }
  if (r < 2) { v.add(FILAS_TECLADO[r + 1][i]); v.add(FILAS_TECLADO[r + 1][i - 1]); }
  VECINAS.set(ch, v);
}));
// Una vocal por otra (huevo/huivo) también es un error común: cuesta un poco más que la tecla de al lado.
const VOCALES = new Set(['a', 'e', 'i', 'o', 'u']);
const costoCambio = (x, y) => (x === y ? 0 : VECINAS.get(x)?.has(y) ? 0.5 : VOCALES.has(x) && VOCALES.has(y) ? 0.6 : 1);
function distancia(a, b) {
  const m = a.length; const k = b.length;
  let prev = Array.from({ length: k + 1 }, (_, j) => j);
  for (let i = 1; i <= m; i += 1) {
    const cur = [i];
    for (let j = 1; j <= k; j += 1) {
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + costoCambio(a[i - 1], b[j - 1]));
    }
    prev = cur;
  }
  return prev[k];
}
// Cuán lejos está una palabra buscada de alguna palabra del nombre (entera o su comienzo). null = no se parece.
function lejania(palabra, nombre) {
  const p = sonido(palabra);
  if (p.length < 3) return null;
  const largo = sinTildes(palabra).length;
  const tope = largo <= 4 ? 1 : 2;
  let mejor = null;
  for (const w of sinTildes(nombre).split(/[^a-z0-9ñ]+/).filter(Boolean).map(sonido)) {
    const d = Math.min(distancia(p, w), distancia(p, w.slice(0, p.length)) + 0.1) + (p[0] === w[0] ? 0 : 0.3);
    if (d <= tope && (mejor == null || d < mejor)) mejor = d;
  }
  return mejor;
}
function parecidos(q, filas) {
  const palabras = sinTildes(q).split(/\s+/).filter((w) => w.length >= 3);
  if (!palabras.length) return [];
  const cand = filas.map((r) => {
    let total = 0;
    for (const w of palabras) {
      const d = lejania(w, r.nombre);
      if (d == null) return null;
      total += d;
    }
    return { r, total };
  }).filter(Boolean).sort((a, b) => a.total - b.total);
  // Solo los más parecidos: con «huivo» sale HUEVOS y no HUESO ni CEBO.
  const corte = cand.length ? cand[0].total + 0.25 : 0;
  return cand.filter((x) => x.total <= corte).slice(0, 20).map((x) => x.r);
}

// GET /api/insumos/precios-compra?q=huevo&orden=recientes|subas
async function buscar(req) {
  const ctx = await contexto(req);
  if (ctx.error) return { status: ctx.error === 'sin_acceso' ? 403 : 400, body: { ok: false, error: ctx.error } };
  const q = String(req.query.q || '').trim().toLowerCase().slice(0, 60);
  // Recientes · Más subieron · Más inciden (Diego 11/12/2026: lo que más plata se lleva en compras).
  // «Más barato en otro» (Diego 11/12/2026): los que otro negocio paga menos. Orden por lo que te ahorrarías
  // (Diego 11/12: «el volumen multiplicado por la diferencia»): cantidad comprada en 90 días × diferencia neta.
  const orden = ['subas', 'inciden', 'barato'].includes(req.query.orden) ? req.query.orden : 'recientes';
  const imp = importeSql('pi', ctx.conImp);
  const consultar = (texto) => pool.query(
    `WITH ins AS (
       SELECT i.id, i.nombre, i.unidad_med, i.codigo_maxi FROM insumos i
        WHERE i.business_id = $1 AND COALESCE(i.estado, 'activo') <> 'discontinuado'
          AND NOT COALESCE(i.es_elaborado, false)
          AND ($4 = '' OR $5 OR unaccent(lower(i.nombre)) LIKE '%' || unaccent($4) || '%')
     ), c AS (
       SELECT pi.insumo_id, pi.business_id, pi.fecha, pi.id, ${imp} / pi.cantidad AS unit, ${imp} AS importe,
              pi.precio_total / pi.cantidad AS unit_neto, ${IMP_IVA} / pi.cantidad AS unit_iva, pi.cantidad AS cant
         FROM purchase_items pi JOIN ins ON ins.id = pi.insumo_id
        WHERE pi.business_id = ANY($2::int[]) AND pi.precio > 0 AND pi.cantidad > 0 AND pi.precio_total > 0
          AND pi.fecha >= CURRENT_DATE - ${DIAS_HISTORIA}
     ), ult AS (
       SELECT DISTINCT ON (insumo_id) insumo_id, fecha, unit, unit_neto, unit_iva FROM c WHERE business_id = $3
        ORDER BY insumo_id, fecha DESC, id DESC
     ), ant AS (
       SELECT DISTINCT ON (c.insumo_id) c.insumo_id, c.unit FROM c JOIN ult u ON u.insumo_id = c.insumo_id
        WHERE c.business_id = $3 AND c.fecha <= u.fecha - 30 ORDER BY c.insumo_id, c.fecha DESC, c.id DESC
     ), gasto AS (
       SELECT insumo_id, SUM(importe) AS g, SUM(cant) AS q FROM c WHERE business_id = $3 AND fecha >= CURRENT_DATE - 90 GROUP BY 1
     ), otros AS (
       SELECT DISTINCT ON (insumo_id) insumo_id, fecha, unit, unit_neto, business_id FROM c WHERE business_id <> $3
        ORDER BY insumo_id, fecha DESC, id DESC
     )
     SELECT ins.id, ins.nombre, ins.unidad_med, ins.codigo_maxi,
            ult.fecha, ult.unit, ult.unit_neto, ult.unit_iva, ant.unit AS unit_antes, gasto.g AS gasto90, gasto.q AS cant90,
            SUM(gasto.g) OVER () AS gasto_total, otros.fecha AS otros_fecha, otros.unit AS otros_unit, otros.unit_neto AS otros_neto, otros.business_id AS otros_biz
       FROM ins
       LEFT JOIN ult ON ult.insumo_id = ins.id
       LEFT JOIN ant ON ant.insumo_id = ins.id
       LEFT JOIN gasto ON gasto.insumo_id = ins.id
       LEFT JOIN otros ON otros.insumo_id = ins.id
      WHERE (ult.insumo_id IS NOT NULL OR otros.insumo_id IS NOT NULL)
        AND ($4 <> '' OR $5 OR ult.fecha >= CURRENT_DATE - 90)
      ORDER BY ${orden === 'subas'
        ? '(ult.unit / NULLIF(ant.unit, 0)) DESC NULLS LAST, ult.fecha DESC'
        : orden === 'inciden' || orden === 'barato'
          ? 'gasto.g DESC NULLS LAST, ult.fecha DESC'
          : 'ult.fecha DESC NULLS LAST, otros.fecha DESC NULLS LAST, ins.nombre'}
      LIMIT ${texto === null ? 2000 : orden === 'barato' ? 400 : 60}`,
    [ctx.principalId, ctx.ids, ctx.activoId, texto ?? '', texto === null]
  );
  let { rows } = await consultar(q);
  let aproximado = false;
  if (q && !rows.length) {
    // Todos los insumos con compras del último año (pocos cientos) y se elige en memoria.
    rows = parecidos(q, (await consultar(null)).rows);
    aproximado = rows.length > 0;
  }
  let insumos = rows.map((r) => {
    const env = envaseDe(ctx.factores, r.codigo_maxi);
    const f = env?.factor || 1;
    const unit = n(r.unit);
    const antes = n(r.unit_antes);
    return {
      id: Number(r.id), nombre: r.nombre, unidad: r.unidad_med || null, envase: env,
      fecha: r.fecha, precio: unit != null ? unit * f : null,
      precioNeto: r.unit_neto != null ? n(r.unit_neto) * f : null,
      precioIva: r.unit_iva != null ? n(r.unit_iva) * f : null,
      variacion: unit && antes ? unit / antes - 1 : null,
      otros: r.otros_unit != null ? { fecha: r.otros_fecha, precio: n(r.otros_unit) * f } : null,
      // Lo comprado en 90 días y qué parte es del total de compras de insumos del negocio.
      gasto90: r.gasto90 != null ? Math.round(n(r.gasto90)) : null,
      peso: !q && r.gasto90 != null && n(r.gasto_total) > 0 ? n(r.gasto90) / n(r.gasto_total) : null,
    };
  });
  if (orden === 'barato') {
    // Se compara SIN IMPUESTOS contra la última compra de este negocio (Diego 11/12/2026: «el error común
    // es comparar distintos tipos de precios»): con factura A, el neto; con Z, B, C o ticket, lo pagado (no
    // tiene IVA aparte). Tus otros negocios y los demás clientes de Lazarillo.
    const nombres = new Map(ctx.negocios.map((b) => [Number(b.id), b.name]));
    const cands = await candidatosOtrosClientes(ctx);
    const alic = await alicuotas(ctx.activoId, rows.map((r) => Number(r.id)));
    const ignorados = await casosIgnorados(ctx.activoId);
    const equiv = await equivalencias(ctx.negocios[0].organization_id);
    const porId = new Map(rows.map((r) => [Number(r.id), r]));
    insumos = insumos.filter((x) => x.gasto90 != null && x.precio != null).map((x) => {
      const r = porId.get(x.id);
      const f = x.envase?.factor || 1;
      const mio = Number(r.unit_neto);
      const ofertas = [];
      if (r.otros_neto != null) ofertas.push({ negocio: nombres.get(Number(r.otros_biz)) || 'Otro negocio tuyo', unit: Number(r.otros_neto), propio: true });
      for (const o of otrosDesdeCandidatos(r, cands, equiv.get(Number(r.id)))) ofertas.push({ negocio: o.negocio, unit: o.unitNeto, insumo: o.insumo, insumoId: o.insumoId, orgId: o.orgId, elegido: o.elegido });
      const mejor = ofertas
        .filter((o) => o.unit > 0 && PRECIO_CREIBLE(o.unit, mio) && !ignorados.has(claveCaso(x.id, o.negocio, o.unit, mio)))
        .sort((a, b) => a.unit - b.unit)[0];
      if (!mejor || !(mejor.unit < mio * 0.99)) return null;
      const a = alic.get(Number(x.id)) || 0;
      return {
        ...x,
        masBarato: {
          negocio: mejor.negocio, propio: !!mejor.propio, base: 'neto',
          // precio = neto. Con IVA = ese neto más la MISMA alícuota que paga este negocio por el insumo
          // (10,5 % la carne, 21 % la bebida…), para comparar «con IVA» sin mezclar.
          precio: mejor.unit * f, precioNeto: mejor.unit * f, precioIva: mejor.unit * f * (1 + a), alicuota: a,
          miNeto: mio * f, diferencia: mejor.unit / mio - 1,
          // Por unidad base, para «Ignorar este caso».
          unitOtro: mejor.unit, unitMio: mio,
          // El insumo del otro cliente con que se compara (en tus negocios es el mismo insumo de la organización).
          insumoOtro: mejor.propio ? null : mejor.insumo, insumoOtroId: mejor.insumoId || null, orgOtro: mejor.orgId || null, elegido: !!mejor.elegido,
        },
        // Lo que te ahorrarías por mes comprando lo mismo que en los últimos 90 días a ese precio (sin impuestos).
        ahorroMes: Math.round(((mio - mejor.unit) * (Number(r.cant90) || 0)) / 3),
      };
    }).filter(Boolean).sort((a, b) => b.ahorroMes - a.ahorroMes).slice(0, 80);
  }
  return {
    status: 200,
    body: { ok: true, aproximado, negocioId: ctx.activoId, conImpuestos: ctx.conImp, otrosNegocios: ctx.negocios.length - 1, insumos },
  };
}

// GET /api/insumos/:id/precios-compra — ficha: por negocio, la última compra, los meses y las compras.
async function ficha(req) {
  const ctx = await contexto(req);
  if (ctx.error) return { status: ctx.error === 'sin_acceso' ? 403 : 400, body: { ok: false, error: ctx.error } };
  const insumoId = Number(req.params.id);
  if (!Number.isInteger(insumoId) || insumoId <= 0) return { status: 400, body: { ok: false, error: 'insumo_invalido' } };
  const { rows: ins } = await pool.query(
    `SELECT id, nombre, unidad_med, codigo_maxi FROM insumos WHERE id = $1 AND business_id = $2`,
    [insumoId, ctx.principalId]
  );
  if (!ins[0]) return { status: 404, body: { ok: false, error: 'insumo_no_encontrado' } };
  const imp = importeSql('pi', ctx.conImp);
  const { rows } = await pool.query(
    `SELECT pi.business_id, pi.fecha, pi.cantidad, ${imp} AS importe, ${imp} / pi.cantidad AS unit,
            pi.precio_total AS importe_neto, ${IMP_IVA} AS importe_iva,
            p.proveedor_id, split_part(p.factura_key, '~', 1) AS comprobante
       FROM purchase_items pi
       LEFT JOIN purchases p ON p.id = pi.purchase_id AND p.business_id = pi.business_id
      WHERE pi.insumo_id = $1 AND pi.business_id = ANY($2::int[])
        AND pi.precio > 0 AND pi.cantidad > 0 AND pi.precio_total > 0
        AND pi.fecha >= CURRENT_DATE - ${DIAS_HISTORIA}
      ORDER BY pi.fecha DESC, pi.id DESC`,
    [insumoId, ctx.ids]
  );
  // Nombres de proveedor: maestro de la organización (códigos del POS y los «L<n>» del Panel).
  const codigos = [...new Set(rows.map((r) => r.proveedor_id).filter((v) => v != null).map((v) => {
    const k = Number(v);
    return k >= BASE_PROVEEDOR_PANEL ? `L${k - BASE_PROVEEDOR_PANEL}` : String(k);
  }))];
  const nombres = new Map();
  const contactos = new Map();
  if (codigos.length) {
    const { rows: pv } = await pool.query(
      `SELECT codigo::text AS codigo, nombre, contacto, telefono, celular, email, localidad
         FROM gestion_proveedores WHERE organization_id = $1 AND codigo::text = ANY($2::text[])`,
      [ctx.negocios[0].organization_id, codigos]
    );
    for (const p of pv) { nombres.set(p.codigo, p.nombre); contactos.set(p.codigo, contactoDe(p)); }
  }
  const contactoProveedorDe = (v) => {
    if (v == null) return null;
    const k = Number(v);
    return contactos.get(k >= BASE_PROVEEDOR_PANEL ? `L${k - BASE_PROVEEDOR_PANEL}` : String(k)) || null;
  };
  const proveedorDe = (v) => {
    if (v == null) return null;
    const k = Number(v);
    return nombres.get(k >= BASE_PROVEEDOR_PANEL ? `L${k - BASE_PROVEEDOR_PANEL}` : String(k)) || null;
  };

  const env = envaseDe(ctx.factores, ins[0].codigo_maxi);
  const f = env?.factor || 1;
  const negocios = ctx.negocios.map((b) => {
    const suyas = rows.filter((r) => Number(r.business_id) === Number(b.id));
    const meses = new Map();
    for (const r of suyas) {
      const k = new Date(r.fecha).toISOString().slice(0, 7);
      const m = meses.get(k) || { importe: 0, cantidad: 0 };
      m.importe += Number(r.importe); m.cantidad += Number(r.cantidad);
      meses.set(k, m);
    }
    const ult = suyas[0];
    return {
      id: Number(b.id), nombre: b.name, actual: Number(b.id) === ctx.activoId,
      ultima: ult ? {
        fecha: ult.fecha, precio: Number(ult.unit) * f, cantidad: Number(ult.cantidad) / f,
        importe: Number(ult.importe), proveedor: proveedorDe(ult.proveedor_id), contacto: contactoProveedorDe(ult.proveedor_id),
        ...netoIva(ult, f), letra: letraDe(ult.comprobante),
      } : null,
      // Precio de cada mes = lo pagado ÷ lo comprado (ponderado), los últimos 12 meses.
      meses: [...meses.entries()].sort(([a], [b2]) => a.localeCompare(b2)).slice(-12)
        .map(([mes, m]) => ({ mes, precio: m.cantidad ? (m.importe / m.cantidad) * f : null })),
      compras: suyas.slice(0, 20).map((r) => ({
        fecha: r.fecha, cantidad: Number(r.cantidad) / f, precio: Number(r.unit) * f, ...netoIva(r, f),
        importe: Number(r.importe), proveedor: proveedorDe(r.proveedor_id), comprobante: r.comprobante || null, letra: letraDe(r.comprobante),
      })),
    };
  });
  return {
    status: 200,
    body: {
      ok: true, conImpuestos: ctx.conImp,
      insumo: { id: insumoId, nombre: ins[0].nombre, unidad: ins[0].unidad_med || null, envase: env },
      negocios,
      // Otros clientes de Lazarillo, por el mismo envase que este negocio (o la unidad si no tiene).
      otrosClientes: (await otrosClientes(ctx, ins[0]).catch((e) => { console.error('[comprasPrecios] otros', e.message); return []; }))
        .map((o) => ({
          ...o, precioNeto: o.unitNeto * f, precioIva: o.unitIva * f,
          compras: (o.compras || []).map((c) => ({ fecha: c.fecha, cantidad: c.cantidad / f, precioNeto: c.unitNeto * f, precioIva: c.unitIva * f, proveedor: c.proveedor })),
        }))
        // Sin precios increíbles (menos de la mitad o más del triple): casi siempre es otra presentación.
        .filter((o) => {
          const mio = negocios.find((x) => x.actual)?.ultima?.precioNeto;
          return !mio || PRECIO_CREIBLE(o.precioNeto, mio);
        })
        .sort((a, b) => a.precioNeto - b.precioNeto),
      // Para mostrar «con IVA» los precios que vinieron sin IVA (Z, B, C), con la alícuota de este negocio.
      alicuota: (await alicuotas(ctx.activoId, [insumoId])).get(insumoId) || 0,
    },
  };
}

// ── Otros clientes de Lazarillo que lo pagan más barato (Diego 10/12/2026, pendiente #201) ──
// «Si otro negocio lo paga más barato, que me lo diga… de todos.» Por ahora todos los negocios que
// cargan compras en Lazarillo (los términos que lo habilitan se dan por aceptados: hoy son todos de
// Diego); más adelante, solo los de la zona y solo los que aceptaron los términos.
// Revisión 13/12/2026: el nombre del negocio de OTRA organización no se muestra («Otro cliente de
// Lazarillo») hasta que Mairene y Diego definan los términos; el precio, la fecha y el proveedor sí.
// Los insumos de otra organización son otros (otro nombre, otro código): se emparejan por nombre
// (búsqueda de la lista de precios) y solo si la unidad base es la misma (huevo por unidad contra
// huevo por unidad). Se compara la última compra de los últimos 120 días, por unidad base.
// Alícuota de IVA de cada insumo en este negocio: la de su última compra con IVA discriminado (factura A).
// 0 si nunca vino con IVA. Se usa para pasar a «con IVA» un precio que vino sin (Z, B, C) y comparar parejo.
async function alicuotas(bizId, ids) {
  const m = new Map();
  if (!ids.length) return m;
  const { rows } = await pool.query(
    `SELECT DISTINCT ON (insumo_id) insumo_id, iva_total_item / precio_total AS a
       FROM purchase_items
      WHERE business_id = $1 AND insumo_id = ANY($2::bigint[]) AND iva_total_item > 0 AND precio_total > 0
        AND fecha >= CURRENT_DATE - 400
      ORDER BY insumo_id, fecha DESC, id DESC`, [bizId, ids]);
  for (const r of rows) {
    // La que vino en la factura (10,5 %, 21 %, 27 % o la que sea), redondeada a la décima.
    m.set(Number(r.insumo_id), Math.round(Number(r.a) * 1000) / 1000);
  }
  return m;
}

// Tamaño escrito en el nombre («COCA 1.75L», «AGUA 500CC», «PAPAS 1 KG»), llevado a ml o g. Si los dos
// nombres traen tamaño y no coincide, son otros productos aunque se llamen parecido (Diego 11/12/2026:
// COCA 1.75L no se compara con una de 500 cc).
function tamanoDe(nombre) {
  const m = sinTildes(nombre).replace(',', '.').match(/(\d+(?:\.\d+)?)\s*(l|lt|lts|litros?|cc|ml|kg|kgs|g|gr|grs)\b/);
  if (!m) return null;
  const v = Number(m[1]); const u = m[2];
  if (/^(l|lt|lts|litro|litros)$/.test(u)) return { b: 'ml', v: v * 1000 };
  if (/^(cc|ml)$/.test(u)) return { b: 'ml', v };
  if (/^(kg|kgs)$/.test(u)) return { b: 'g', v: v * 1000 };
  return { b: 'g', v };
}
function mismoTamano(a, b) {
  const x = tamanoDe(a); const y = tamanoDe(b);
  return !x || !y || (x.b === y.b && Math.abs(x.v - y.v) <= 0.02 * Math.max(x.v, y.v));
}
// Palabras para preseleccionar candidatos (y no comparar contra todos): «huevos» también busca «huevo».
const raicesDe = (nombre) => sinTildes(nombre).split(/[^a-z0-9ñ]+/).filter((w) => w.length >= 4 && !/\d/.test(w)).slice(0, 4)
  .map((w) => (w.length > 5 ? w.replace(/(es|s)$/, '') : w));
// Un precio de otro negocio que es menos de la mitad (o más del triple) casi siempre es otra presentación
// u otro producto: no se ofrece como «más barato».
// Mismo producto entre clientes (Diego 11/12/2026: «estás comparando peras con manzanas»: Tomate cherry
// contra TOMATE, Queso reggianito contra QUESO AZUL). Todas mis palabras tienen que estar en el otro, o todas
// las del otro (si son 2 o más, ej. «Panceta ahumada» contra PANCETA AHUMADA FRIPASA) en el mío; y si los dos
// dicen un número (750, 500), tiene que ser el mismo. Con una sola palabra de más como mucho.
const PALABRAS_FUERA = new Set(['del', 'los', 'las', 'por', 'con', 'sin', 'para', 'unid', 'unidad', 'unidades', 'kilo', 'kilos', 'litro', 'litros', 'pack', 'caja', 'bolsa']);
const palabrasDe = (t) => sinTildes(t).split(/[^a-z0-9ñ]+/)
  .filter((w) => w.length >= 3 && !/\d/.test(w) && !PALABRAS_FUERA.has(w))
  .map((w) => (w.length > 4 ? w.replace(/(es|s)$/, '') : w));
const numerosDe = (t) => (sinTildes(t).match(/\d+(?:[.,]\d+)?/g) || []).map((x) => Number(x.replace(',', '.')));
const igualPalabra = (a, b) => a === b || (Math.min(a.length, b.length) >= 4 && (a.startsWith(b) || b.startsWith(a)));
const contiene = (xs, ys) => xs.every((x) => ys.some((y) => igualPalabra(x, y)));
function mismoProducto(mio, suyo) {
  const a = palabrasDe(mio); const b = palabrasDe(suyo);
  if (!a.length || !b.length) return false;
  const na = numerosDe(mio); const nb = numerosDe(suyo);
  if (na.length && nb.length && !na.some((x) => nb.includes(x))) return false;
  // A lo sumo una palabra de más («Gatorade 500 blue» = GATORADE 500ML COOL BLUE), y ninguna si un nombre es de
  // una sola palabra («Agua» ≠ «Agua con gas», «Coca» ≠ «Coca-Cola Zero», «Bowl» ≠ «Bondiola BBQ Bowl»).
  const deMas = (x, y) => y.length - x.length <= (x.length === 1 ? 0 : 1);
  return (contiene(a, b) && deMas(a, b)) || (b.length >= 2 && contiene(b, a) && deMas(b, a));
}
const PRECIO_CREIBLE = (otro, mio) => otro >= mio * 0.5 && otro <= mio * 3;

// Todos los insumos de otras organizaciones con compras en 120 días y su última compra (para «Más barato
// en otro», que compara muchos insumos a la vez: una sola consulta y el parecido se busca en memoria).
async function candidatosOtrosClientes(ctx) {
  const { rows } = await pool.query(
    `SELECT DISTINCT ON (pi.insumo_id) i.id, i.nombre, i.unidad_med, b2.organization_id,
            pi.fecha, 'Otro cliente de Lazarillo'::text AS negocio, pi.precio_total / pi.cantidad AS neto, ${IMP_IVA} / pi.cantidad AS con_iva
       FROM purchase_items pi
       JOIN insumos i ON i.id = pi.insumo_id
       JOIN app_businesses b ON b.id = i.business_id
       JOIN app_businesses b2 ON b2.id = pi.business_id AND b2.organization_id = b.organization_id
      WHERE b.organization_id <> $1 AND pi.precio > 0 AND pi.cantidad > 0 AND pi.precio_total > 0
        AND pi.fecha >= CURRENT_DATE - 120 AND COALESCE(i.estado, 'activo') <> 'discontinuado'
      ORDER BY pi.insumo_id, pi.fecha DESC, pi.id DESC`,
    [ctx.negocios[0].organization_id]
  );
  return rows;
}
// De los candidatos, el más parecido de cada organización (misma unidad base y nombre completo).
function otrosDesdeCandidatos(insumo, rows, eq = SIN_EQUIV) {
  const { mejorInsumo, UNIDAD } = require('./comprasListaPrecios');
  const uMia = UNIDAD(insumo.unidad_med || '');
  if (!uMia) return [];
  const raices = raicesDe(insumo.nombre);
  const out = [];
  const forzadas = new Set();
  // Las equivalencias elegidas por el usuario mandan: ese insumo, aunque el nombre no se parezca.
  for (const r of rows) {
    if (!eq.si.has(Number(r.id))) continue;
    const u = UNIDAD(r.unidad_med || '');
    if (!u || u.base !== uMia.base) continue;
    forzadas.add(r.organization_id);
    const fU = u.f / uMia.f;
    out.push({ negocio: r.negocio, insumo: r.nombre, insumoId: Number(r.id), orgId: r.organization_id, elegido: true, fecha: r.fecha,
      unitNeto: Number(r.neto) / fU, unitIva: Number(r.con_iva) / fU });
  }
  if (!raices.length) return out;
  const porOrg = new Map();
  for (const r of rows) {
    if (forzadas.has(r.organization_id) || eq.no.has(Number(r.id))) continue;
    const nom = sinTildes(r.nombre);
    if (!raices.some((w) => nom.includes(w)) || !mismoTamano(insumo.nombre, r.nombre) || !mismoProducto(insumo.nombre, r.nombre)) continue;
    const u = UNIDAD(r.unidad_med || '');
    if (!u || u.base !== uMia.base) continue;
    const lista = porOrg.get(r.organization_id) || [];
    lista.push({ ...r, factorU: u.f / uMia.f });
    porOrg.set(r.organization_id, lista);
  }
  for (const cands of porOrg.values()) {
    const m = mejorInsumo({ producto: insumo.nombre, buscar: '' }, cands);
    if (!m || !m.completo) continue;
    out.push({ negocio: m.ins.negocio, insumo: m.ins.nombre, insumoId: Number(m.ins.id), orgId: m.ins.organization_id, fecha: m.ins.fecha,
      unitNeto: Number(m.ins.neto) / m.ins.factorU, unitIva: Number(m.ins.con_iva) / m.ins.factorU });
  }
  return out;
}

async function otrosClientes(ctx, insumo) {
  const { mejorInsumo, UNIDAD } = require('./comprasListaPrecios');
  const uMia = UNIDAD(insumo.unidad_med || '');
  if (!uMia) return [];
  const eq = (await equivalencias(ctx.negocios[0].organization_id, [Number(insumo.id)])).get(Number(insumo.id)) || SIN_EQUIV;
  const palabras = sinTildes(insumo.nombre).split(/[^a-z0-9ñ]+/).filter((w) => w.length >= 4 && !/\d/.test(w)).slice(0, 4)
    .map((w) => (w.length > 5 ? w.replace(/(es|s)$/, '') : w)); // «huevos» busca también «huevo»
  if (!palabras.length) return [];
  const { rows } = await pool.query(
    `WITH cand AS (
       SELECT i.id, i.nombre, i.unidad_med, b.organization_id
         FROM insumos i JOIN app_businesses b ON b.id = i.business_id
        WHERE b.organization_id <> $1 AND COALESCE(i.estado, 'activo') <> 'discontinuado'
          AND (unaccent(lower(i.nombre)) LIKE ANY($2::text[]) OR i.id = ANY($3::int[]))
     )
     SELECT DISTINCT ON (pi.insumo_id) cand.id, cand.nombre, cand.unidad_med, cand.organization_id,
            pi.fecha, pi.business_id, 'Otro cliente de Lazarillo'::text AS negocio, p.proveedor_id,
            pi.precio_total / pi.cantidad AS neto, ${IMP_IVA} / pi.cantidad AS con_iva
       FROM cand
       JOIN purchase_items pi ON pi.insumo_id = cand.id AND pi.precio > 0 AND pi.cantidad > 0 AND pi.precio_total > 0
            AND pi.fecha >= CURRENT_DATE - 120
       JOIN app_businesses b ON b.id = pi.business_id AND b.organization_id = cand.organization_id
       LEFT JOIN purchases p ON p.id = pi.purchase_id AND p.business_id = pi.business_id
      ORDER BY pi.insumo_id, pi.fecha DESC, pi.id DESC`,
    [ctx.negocios[0].organization_id, palabras.map((w) => `%${w}%`), [...eq.si]]
  );
  // Por organización, el insumo que mejor se parece (y con la misma unidad base).
  const porOrg = new Map();
  const forzado = new Map();
  for (const r of rows) {
    const u = UNIDAD(r.unidad_med || '');
    if (!u || u.base !== uMia.base) continue;
    if (eq.si.has(Number(r.id))) { forzado.set(r.organization_id, { ...r, factorU: u.f / uMia.f }); continue; }
    if (eq.no.has(Number(r.id)) || !mismoTamano(insumo.nombre, r.nombre) || !mismoProducto(insumo.nombre, r.nombre)) continue;
    const lista = porOrg.get(r.organization_id) || [];
    lista.push({ ...r, factorU: u.f / uMia.f });
    porOrg.set(r.organization_id, lista);
  }
  for (const org of forzado.keys()) if (!porOrg.has(org)) porOrg.set(org, []);
  const out = [];
  for (const [org, cands] of porOrg) {
    const m = forzado.has(org) ? { ins: forzado.get(org), completo: true } : mejorInsumo({ producto: insumo.nombre, buscar: '' }, cands);
    if (!m || !m.completo) continue;
    const r = m.ins;
    let proveedor = null;
    let contacto = null;
    if (r.proveedor_id != null && Number(r.proveedor_id) < 9e9) {
      const { rows: pv } = await pool.query(
        'SELECT nombre, contacto, telefono, celular, email, localidad FROM gestion_proveedores WHERE organization_id = $1 AND codigo::text = $2 LIMIT 1',
        [org, String(r.proveedor_id)]);
      proveedor = pv[0]?.nombre || null;
      contacto = pv[0] ? contactoDe(pv[0]) : null;
    }
    // Sus últimas compras (Diego 14/12/2026: «¿cómo sé si el precio fue de una compra mal cargada o una
    // eventual?»): las 8 últimas de 120 días, en la unidad del insumo propio y sin impuestos.
    const { rows: suyas } = await pool.query(
      `SELECT pi.fecha, pi.cantidad, pi.precio_total / pi.cantidad AS neto, ${IMP_IVA} / pi.cantidad AS con_iva, p.proveedor_id
         FROM purchase_items pi
         JOIN app_businesses b ON b.id = pi.business_id AND b.organization_id = $2
         LEFT JOIN purchases p ON p.id = pi.purchase_id AND p.business_id = pi.business_id
        WHERE pi.insumo_id = $1 AND pi.precio > 0 AND pi.cantidad > 0 AND pi.precio_total > 0 AND pi.fecha >= CURRENT_DATE - 120
        ORDER BY pi.fecha DESC, pi.id DESC LIMIT 8`, [Number(r.id), org]);
    const codigos = [...new Set(suyas.map((c) => c.proveedor_id).filter((x) => x != null && Number(x) < 9e9).map(String))];
    const nombres = new Map(codigos.length ? (await pool.query(
      'SELECT codigo::text AS codigo, nombre FROM gestion_proveedores WHERE organization_id = $1 AND codigo::text = ANY($2::text[])',
      [org, codigos])).rows.map((x) => [x.codigo, x.nombre]) : []);
    // Precio por la unidad base del insumo propio (kg contra kg, aunque el otro cargue en gramos).
    out.push({
      negocio: r.negocio, insumo: r.nombre, insumoId: Number(r.id), orgId: org, elegido: forzado.has(org), fecha: r.fecha, proveedor, contacto,
      unitNeto: Number(r.neto) / r.factorU, unitIva: Number(r.con_iva) / r.factorU,
      compras: suyas.map((c) => ({
        fecha: c.fecha, cantidad: Number(c.cantidad) * r.factorU, unitNeto: Number(c.neto) / r.factorU, unitIva: Number(c.con_iva) / r.factorU,
        proveedor: c.proveedor_id != null ? nombres.get(String(c.proveedor_id)) || null : null,
      })),
    });
  }
  return out;
}

// POST / DELETE /api/insumos/:id/precios-compra/ignorar {negocio, unitOtro, unitMio}: ignora (o vuelve a
// mostrar) ese caso de «Más barato en otro» en el negocio activo. Deja aviso en Notificaciones.
async function ignorar(req, volver = false) {
  const ctx = await contexto(req);
  if (ctx.error) return { status: 400, body: { ok: false, error: ctx.error } };
  const insumoId = Number(req.params.id);
  const { negocio, unitOtro, unitMio } = req.body || {};
  if (!insumoId || !negocio || !(Number(unitOtro) > 0) || !(Number(unitMio) > 0)) return { status: 400, body: { ok: false, error: 'datos_incompletos' } };
  await asegurarIgnorados();
  const ins = (await pool.query('SELECT nombre FROM insumos WHERE id = $1 AND business_id = $2', [insumoId, ctx.principalId])).rows[0];
  if (!ins) return { status: 404, body: { ok: false, error: 'insumo_no_encontrado' } };
  const args = [ctx.activoId, insumoId, String(negocio), Number(unitOtro).toFixed(2), Number(unitMio).toFixed(2)];
  if (volver) {
    await pool.query('DELETE FROM compras_ignorados WHERE business_id = $1 AND insumo_id = $2 AND negocio = $3 AND precio_otro = $4 AND precio_mio = $5', args);
  } else {
    await pool.query(`INSERT INTO compras_ignorados (business_id, insumo_id, negocio, precio_otro, precio_mio, user_id)
      VALUES ($1, $2, $3, $4, $5, $6) ON CONFLICT DO NOTHING`, [...args, Number(req.user?.id) || null]);
  }
  avisarAbm(req, {
    businessId: ctx.activoId, type: 'compras_ignorar',
    title: volver ? `Vuelve a mostrarse: ${ins.nombre} más barato en ${negocio}` : `Ignorado: ${ins.nombre} más barato en ${negocio}`,
    metadata: { insumoId, negocio },
  });
  return { status: 200, body: { ok: true } };
}

// GET /api/insumos/:id/precios-compra/candidatos?org=&q= — insumos de esa otra organización con compras en
// 120 días y la misma unidad base, para elegir la equivalencia. Los que comparten una palabra, primero.
async function candidatos(req) {
  const ctx = await contexto(req);
  if (ctx.error) return { status: 400, body: { ok: false, error: ctx.error } };
  const { UNIDAD } = require('./comprasListaPrecios');
  const insumoId = Number(req.params.id);
  const org = Number(req.query.org);
  const ins = (await pool.query('SELECT id, nombre, unidad_med FROM insumos WHERE id = $1 AND business_id = $2', [insumoId, ctx.principalId])).rows[0];
  if (!ins || !org) return { status: 404, body: { ok: false, error: 'insumo_no_encontrado' } };
  if (org === Number(ctx.negocios[0].organization_id)) return { status: 400, body: { ok: false, error: 'misma_organizacion' } };
  const uMia = UNIDAD(ins.unidad_med || '');
  const eq = (await equivalencias(ctx.negocios[0].organization_id, [insumoId])).get(insumoId) || SIN_EQUIV;
  const rows = (await candidatosOtrosClientes(ctx)).filter((r) => Number(r.organization_id) === org);
  const raices = raicesDe(ins.nombre);
  const q = sinTildes(req.query.q || '').trim();
  const lista = rows.map((r) => {
    const u = UNIDAD(r.unidad_med || '');
    if (!uMia || !u || u.base !== uMia.base) return null;
    const nom = sinTildes(r.nombre);
    if (q && !nom.includes(q)) return null;
    const fU = u.f / uMia.f;
    return { id: Number(r.id), nombre: r.nombre, negocio: r.negocio, fecha: r.fecha, unitNeto: Number(r.neto) / fU,
      parecido: raices.filter((w) => nom.includes(w)).length, elegido: eq.si.has(Number(r.id)), descartado: eq.no.has(Number(r.id)) };
  }).filter(Boolean).sort((a, b) => Number(b.elegido) - Number(a.elegido) || b.parecido - a.parecido || a.nombre.localeCompare(b.nombre)).slice(0, 40);
  return { status: 200, body: { ok: true, insumo: { id: insumoId, nombre: ins.nombre }, candidatos: lista } };
}

// POST /api/insumos/:id/precios-compra/equivalencia {otroInsumoId, mismo, anteriorId?}: «sí es este» (mismo
// true; el anterior queda como «no es») o «no es este» (mismo false). DELETE {otroInsumoId}: vuelve a lo automático.
async function equivalencia(req, borrar = false) {
  const ctx = await contexto(req);
  if (ctx.error) return { status: 400, body: { ok: false, error: ctx.error } };
  const insumoId = Number(req.params.id);
  const org = Number(ctx.negocios[0].organization_id);
  const { otroInsumoId, mismo, anteriorId } = req.body || {};
  const otro = Number(otroInsumoId);
  const ins = (await pool.query('SELECT nombre FROM insumos WHERE id = $1 AND business_id = $2', [insumoId, ctx.principalId])).rows[0];
  const suyo = (await pool.query(
    'SELECT i.nombre, b.organization_id FROM insumos i JOIN app_businesses b ON b.id = i.business_id WHERE i.id = $1', [otro])).rows[0];
  if (!ins || !suyo || Number(suyo.organization_id) === org) return { status: 404, body: { ok: false, error: 'insumo_no_encontrado' } };
  await asegurarEquiv();
  const guardar = (id, m) => pool.query(`INSERT INTO compras_equivalencias (organization_id, insumo_id, otro_insumo_id, mismo, user_id)
    VALUES ($1, $2, $3, $4, $5) ON CONFLICT (organization_id, insumo_id, otro_insumo_id) DO UPDATE SET mismo = EXCLUDED.mismo, user_id = EXCLUDED.user_id, created_at = now()`,
    [org, insumoId, id, m, Number(req.user?.id) || null]);
  if (borrar) {
    await pool.query('DELETE FROM compras_equivalencias WHERE organization_id = $1 AND insumo_id = $2 AND otro_insumo_id = $3', [org, insumoId, otro]);
  } else if (mismo) {
    // Un solo «sí es» por organización: el que estaba elegido de esa misma organización pasa a «no es».
    await pool.query(`UPDATE compras_equivalencias e SET mismo = false FROM insumos i JOIN app_businesses b ON b.id = i.business_id
      WHERE e.organization_id = $1 AND e.insumo_id = $2 AND e.mismo AND i.id = e.otro_insumo_id AND b.organization_id = $3 AND e.otro_insumo_id <> $4`,
      [org, insumoId, Number(suyo.organization_id), otro]);
    await guardar(otro, true);
    if (Number(anteriorId) && Number(anteriorId) !== otro) await guardar(Number(anteriorId), false);
  } else {
    await guardar(otro, false);
  }
  avisarAbm(req, {
    businessId: ctx.activoId, type: 'compras_equivalencia',
    title: borrar ? `Equivalencia automática: ${ins.nombre}` : mismo ? `Equivalencia: ${ins.nombre} = ${suyo.nombre}` : `No es el mismo: ${ins.nombre} ≠ ${suyo.nombre}`,
    metadata: { insumoId, otroInsumoId: otro, mismo: !!mismo },
  });
  return { status: 200, body: { ok: true } };
}

const responder = (fn) => async (req, res) => {
  try {
    const r = await fn(req);
    res.status(r.status).json(r.body);
  } catch (e) {
    console.error('[comprasPrecios]', e.message);
    res.status(500).json({ ok: false, error: 'No se pudieron leer los precios de compra' });
  }
};

module.exports = { buscar: responder(buscar), ficha: responder(ficha), ignorar: responder((r) => ignorar(r)), candidatos: responder(candidatos), equivalencia: responder((r) => equivalencia(r)), borrarEquivalencia: responder((r) => equivalencia(r, true)), dejarDeIgnorar: responder((r) => ignorar(r, true)), envaseDe, parecidos, sonido, lejania, sinTildes, contexto, responder, IMP_IVA };
