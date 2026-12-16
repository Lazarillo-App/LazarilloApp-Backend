// services/cucinaService.js
//
// Cucina (cucinago.cloud, usuaria 01/12/2026): POS gastronómico con API REST oficial y documentada
// (https://cucinago.ar/api, manual en cucinago.cloud/api). Reglas:
//  - SOLO lectura (GET). La API también tiene «enviar orden» y «movimientos de stock»: no se usan.
//  - Autenticación: header x-api-key. El cliente pega su API Key de Empresa (Servicios › Configuración ›
//    Empresas) o de Sucursal en Configuración › Conexiones; se guarda cifrada.
//  - Un negocio de Lazarillo = una sucursal de Cucina (id_sucursal).
//  - LÍMITE de Cucina: 50 consultas por día por empresa (cada página cuenta). Se lleva la cuenta en
//    integraciones_cucina (consultas_dia/consultas_n) y se corta en CUPO_DIARIO; lo que falte sigue
//    la noche siguiente (ventas_hasta avanza solo con tramos completos).
//
// Qué se trae:
//  - Panel de Resultados (gestion_ventas): por día y medio de cobro, de las cajas cerradas
//    (/administracion/cajas, movimientos VENTAS). Los comensales del día (/ventas/agrupado/resumen por
//    FECHA_CAJA) van como cubiertos en la fila más grande de ese día. Si un día no tiene cajas, una fila
//    con el total del resumen.
//  - Artículos (maxi_articles, origen 'cucina'): la carta de la sucursal (/carta/{id_sucursal}): código,
//    nombre, familia → rubro, subfamilia → subrubro, precio. Número de artículo = 700000000 + código.
//  - Ventas por artículo (sales_daily_items, source 'cucina'): /ventas/agrupado/detalle por FECHA_CAJA
//    (cantidad, venta y costo por producto y día).
// Cucina no tiene compras ni insumos en la API.
'use strict';

const pool = require('../config/db');
const historial = require('./historialAtras');
const { encryptSecret, decryptSecretCompat } = require('../utils/cryptoField');
const { rebuildSalesDailyRange } = require('./salesDailyRebuildService');

const API = 'https://cucinago.ar/api';
const UA = 'Lazarillo-conector/1.0 (+https://lazarillo.com.ar)';
const SOURCE = 'cucina';
const DIAS_HISTORIAL = 90;   // primera vez: 3 meses (en tramos, repartido en varias noches si no alcanza el cupo)
const DIAS_REPASO = 3;       // cada noche se repasan los últimos días (cajas que cierran tarde)
const CUPO_DIARIO = 45;      // de las 50 que da Cucina: margen para «Traer ahora» y la conexión
// 04/12/2026: con 500 renglones Cucina falla adentro (contesta 200 con «Status: 500 … ORA-06502»: su JSON no
// puede pasar de ~32 KB y cada renglón de ventas por producto ocupa ~126 bytes). 200 ≈ 25 KB; si igual falla,
// la página se achica sola a la mitad (ver todas()).
const POR_PAGINA = 200;
const PAGINA_MINIMA = 25;
const ART_BASE = 700000000;  // números de artículo de Cucina: fuera de MaxiRest, Fudo (chicos) y Wona (800M)
const TZ = 'America/Argentina/Buenos_Aires';
const TRAER_DEFAULT = { ventas: true, articulos: true };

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
  // Una columna DATE llega como medianoche UTC: pasarla a hora argentina la corría al día anterior (el cupo
  // de consultas de hoy se mostraba en 0 y «ventas hasta» un día antes). 04/12/2026.
  if (v instanceof Date && v.getUTCHours() === 0 && v.getUTCMinutes() === 0 && v.getUTCSeconds() === 0) return v.toISOString().slice(0, 10);
  if (v instanceof Date) return new Intl.DateTimeFormat('en-CA', { timeZone: TZ }).format(v);
  const s = String(v);
  return /^\d{4}-\d{2}-\d{2}/.test(s) ? s.slice(0, 10) : null;
}
/** 'YYYY-MM-DD' → 'DD-MM-YYYY' (formato de la API). */
const aCucina = (iso) => `${iso.slice(8, 10)}-${iso.slice(5, 7)}-${iso.slice(0, 4)}`;
/** 'DD-MM-YYYY[ HH:MI:SS]' o 'YYYY-MM-DD…' → 'YYYY-MM-DD' (o null). */
function isoDeCucina(v) {
  const s = txt(v);
  let m = s.match(/^(\d{2})[-/](\d{2})[-/](\d{4})/);
  if (m) return `${m[3]}-${m[2]}-${m[1]}`;
  m = s.match(/^(\d{4})-(\d{2})-(\d{2})/);
  return m ? `${m[1]}-${m[2]}-${m[3]}` : null;
}
/** Tramos [desde, hasta] de a `largo` días que cubren el rango. */
function tramos(desde, hasta, largo = 31) {
  const out = [];
  for (let d = desde; d <= hasta; d = sumarDias(d, largo)) {
    const h = sumarDias(d, largo - 1);
    out.push([d, h < hasta ? h : hasta]);
  }
  return out;
}
const slug = (s) => txt(s).toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40) || 'ventas';

// ───────────────────────── transformaciones (puras, con test) ─────────────────────────

/**
 * Medio de cobro de un movimiento VENTAS de la caja (probado con la API real 02/12/2026): sale de la
 * denominación («VENTAS EN EFECTIVO» → «Efectivo», «VENTAS EN RAPPI» → «Rappi»). La cuenta destino no sirve:
 * el efectivo va a «CAJA» y Rappi a «TRANSFERENCIA» (se mezclaba con las transferencias).
 */
function medioDe(d) {
  const den = txt(d?.denominacion).replace(/^VENTAS?\s+EN\s+/i, '');
  const crudo = den || (txt(d?.cuenta_destino).toUpperCase() === 'CAJA' ? 'Efectivo' : txt(d?.cuenta_destino)) || 'Ventas';
  const l = crudo.toLowerCase();
  return l.charAt(0).toUpperCase() + l.slice(1);
}
/** Sucursales de /servicios/configuracion/sucursales: la API real manda { Sucursales: [{ ID, DENOMINACION, ESTADO }] }. */
function sucursalesDe(j) {
  const lista = Array.isArray(j) ? j : Array.isArray(j?.Sucursales) ? j.Sucursales : Array.isArray(j?.sucursales) ? j.sucursales : [];
  return lista
    .filter((s) => !/baja|^n$/i.test(txt(s.ESTADO ?? s.estado)))
    .map((s) => ({ id: Number(s.ID ?? s.ID_SUCURSAL ?? s.id), nombre: txt(s.DENOMINACION) || txt(s.ABREVIADO) || `Sucursal ${s.ID ?? s.ID_SUCURSAL}`,
      abreviado: txt(s.ABREVIADO), direccion: txt(s.DIRECCION), cuit: txt(s.IDENTIFICACION) }))
    .filter((s) => Number.isFinite(s.id) && s.id > 0);
}
/** ¿Hay otra página? Las ventas mandan has_more "true"/"false"; las cajas, hasMore 1/0. */
const hayMas = (j) => /^(true|1)$/i.test(txt(j?.hasMore ?? j?.has_more));

/** Comensales, tickets y total por día, del resumen agrupado por FECHA_CAJA. */
function porDiaDeResumen(filas) {
  const m = new Map();
  for (const r of filas || []) {
    const dia = isoDeCucina(r.fecha_caja ?? r.FECHA_CAJA ?? r.agrupar1);
    if (!dia) continue;
    const a = m.get(dia) || { comensales: 0, documentos: 0, total: 0 };
    a.comensales += num(r.cantidad_comensales);
    a.documentos += num(r.cantidad_documentos);
    a.total += num(r.ventas_totales);
    m.set(dia, a);
  }
  return m;
}

/**
 * Filas del Panel: una por día y medio de cobro (movimientos VENTAS de las cajas cerradas). Los comensales
 * del día van en la fila más grande. Días con ventas en el resumen pero sin cajas: una fila con el total.
 */
function filasPanel(cajas, resumenPorDia, idSucursal) {
  const porDia = new Map(); // dia → Map(medio → importe)
  for (const c of cajas || []) {
    const dia = isoDeCucina(c.fecha_inicio ?? c.fecha_Cierre ?? c.fecha_cierre);
    if (!dia) continue;
    for (const d of c.detalle || []) {
      if (txt(d.tipo_movimiento).toUpperCase() !== 'VENTAS') continue;
      const medio = medioDe(d);
      if (!porDia.has(dia)) porDia.set(dia, new Map());
      const mm = porDia.get(dia);
      mm.set(medio, num(mm.get(medio)) + num(d.importe));
    }
  }
  for (const [dia, r] of resumenPorDia || new Map()) {
    if (!porDia.has(dia) && num(r.total)) porDia.set(dia, new Map([['Ventas', num(r.total)]]));
  }
  const filas = [];
  for (const [dia, medios] of [...porDia.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
    const orden = [...medios.entries()].filter(([, v]) => redondear(v) !== 0).sort((a, b) => b[1] - a[1]);
    const com = resumenPorDia?.get(dia)?.comensales;
    orden.forEach(([medio, importe], i) => {
      const total = redondear(importe);
      filas.push({
        rowId: `cucina-${idSucursal}-${dia}-${slug(medio)}`,
        comprobant: `Cucina · ${medio}`,
        hora: '12:00',
        tipo: 'Cucina',
        cub: i === 0 && com ? String(Math.round(com)) : null,
        cobro: medio,
        codCobro: null,
        importe: total,
        total,
        descuento: 0,
        cliNombre: null,
        fecha: `${dia} 12:00:00`,
      });
    });
  }
  return filas;
}

/** Ventas por día y producto (del detalle agrupado por FECHA_CAJA). */
function ventasPorProducto(filas) {
  const m = new Map();
  for (const r of filas || []) {
    const day = isoDeCucina(r.fecha_caja ?? r.FECHA_CAJA ?? r.agrupar1);
    const codigo = txt(r.codigo ?? r.CODIGO);
    if (!day || !codigo) continue;
    const k = `${day}|${codigo}`;
    const a = m.get(k) || { day, codigo, nombre: txt(r.descripcion ?? r.DESCRIPCION), qty: 0, amount: 0, costo: 0 };
    a.qty += num(r.cantidad ?? r.CANTIDAD);
    a.amount += num(r.venta_total ?? r.VENTA_TOTAL);
    a.costo += num(r.costo_total ?? r.COSTO_TOTAL);
    m.set(k, a);
  }
  return [...m.values()].map((x) => ({ ...x, amount: redondear(x.amount), costo: redondear(x.costo) }));
}

/** Productos de la carta (los grupos de opciones —«sin cebolla», «extra bacon»— no son artículos). */
function productosDeCarta(j) {
  const lista = Array.isArray(j?.Productos) ? j.Productos : Array.isArray(j) ? j : [];
  return lista
    .map((p) => ({
      codigo: txt(p.Codigo ?? p.codigo),
      nombre: txt(p.Denominacion ?? p.denominacion).slice(0, 200),
      familia: txt(p.Familia ?? p.familia) || null,
      subfamilia: txt(p.Subfamilia ?? p.subfamilia) || null,
      precio: num(p['Precio Venta'] ?? p.precio_venta ?? p.Precio),
      disponible: /^s/i.test(txt(p.Disponible ?? 'Si')),
    }))
    .filter((p) => p.codigo && p.nombre);
}

const articuloDe = (codigo) => (/^\d{1,8}$/.test(txt(codigo)) ? ART_BASE + Number(codigo) : null);

// ───────────────────────── cliente de la API (con cupo diario) ─────────────────────────

class ErrorCucina extends Error { constructor(code, message) { super(message); this.code = code; } }

/** Suma una consulta al cupo del día; si se pasa, corta (lo que falte sigue la noche siguiente). */
async function gastarConsulta(bid) {
  if (!bid) return;
  const hoy = hoyAr();
  const { rows } = await pool.query(
    `UPDATE integraciones_cucina
        SET consultas_n = CASE WHEN consultas_dia = $2::date THEN consultas_n + 1 ELSE 1 END, consultas_dia = $2::date
      WHERE business_id = $1 RETURNING consultas_n`, [bid, hoy]);
  if (rows[0] && rows[0].consultas_n > CUPO_DIARIO) {
    throw new ErrorCucina('cucina_sin_cupo', `Se usaron las ${CUPO_DIARIO} consultas de hoy a Cucina: lo que falta sigue esta noche.`);
  }
}

function cliente(apiKey, bid = null) {
  const pedir = async (ruta, params = {}) => {
    await gastarConsulta(bid);
    const qs = new URLSearchParams(Object.entries(params).filter(([, v]) => v != null && v !== '').map(([k, v]) => [k, String(v)])).toString();
    const r = await fetch(`${API}${ruta}${qs ? `?${qs}` : ''}`, { headers: { 'User-Agent': UA, Accept: 'application/json', 'x-api-key': apiKey } });
    const cuerpo = await r.text().catch(() => '');
    let j = null;
    try { j = JSON.parse(cuerpo); } catch { /* respuesta no JSON */ }
    if (r.status === 401 || r.status === 403) throw new ErrorCucina('cucina_clave_invalida', 'Cucina no aceptó la API Key (o no tiene permiso para esa sucursal).');
    if (r.status === 429) throw new ErrorCucina('cucina_sin_cupo', 'Cucina avisó que se terminaron las consultas de hoy: lo que falta sigue esta noche.');
    // Cucina (Oracle APEX) a veces contesta 200 con un error adentro: «Status: 500 … {"error":"ORA-…"}».
    if (j == null && /^\s*Status:\s*5\d\d/i.test(cuerpo)) {
      const m = /\{[\s\S]*\}\s*$/.exec(cuerpo);
      let msg = ''; try { msg = m ? JSON.parse(m[0]).error || '' : ''; } catch { /* sin detalle */ }
      throw new ErrorCucina('cucina_error_interno', `Cucina tuvo un error interno en ${ruta}${msg ? ` (${String(msg).slice(0, 80)})` : ''}`);
    }
    if (!r.ok || j == null) throw new ErrorCucina('cucina_error', `Cucina respondió ${r.status} en ${ruta}${j == null ? ' (sin datos legibles)' : ''}`);
    return j;
  };
  /** Todas las páginas de una lista (cada página es una consulta). */
  const todas = async (ruta, params, clave) => {
    const out = [];
    let limite = POR_PAGINA;
    for (let offset = 0, vueltas = 0; vueltas < 80; vueltas++) {
      let j;
      try { j = await pedir(ruta, { ...params, limit: limite, offset }); }
      catch (e) {
        // respuesta demasiado grande para Cucina: la misma página, a la mitad
        if (e.code === 'cucina_error_interno' && limite > PAGINA_MINIMA) { limite = Math.max(PAGINA_MINIMA, Math.floor(limite / 2)); continue; }
        throw e;
      }
      const lista = Array.isArray(j?.[clave]) ? j[clave] : [];
      out.push(...lista);
      if (!hayMas(j) || !lista.length) break;
      offset += lista.length;
    }
    return out;
  };
  return { get: pedir, todas };
}

async function leerConexion(bid) {
  const { rows } = await pool.query('SELECT * FROM integraciones_cucina WHERE business_id = $1', [bid]);
  return rows[0] || null;
}
const clienteDe = (con) => cliente(decryptSecretCompat(con.api_key), con.business_id);

// ───────────────────────── guardar ─────────────────────────

async function guardarProductos(bid, productos, { enCarta }) {
  if (!productos.length) return;
  await pool.query(
    `INSERT INTO cucina_productos AS c (business_id, codigo, nombre, familia, subfamilia, precio, disponible, en_carta, articulo_id, visto_at)
     SELECT $1, t.codigo, t.nombre, t.familia, t.subfamilia, t.precio, t.disponible, $8, t.art, now()
       FROM UNNEST($2::text[], $3::text[], $4::text[], $5::text[], $6::numeric[], $7::boolean[], $9::int[])
         AS t(codigo, nombre, familia, subfamilia, precio, disponible, art)
     ON CONFLICT (business_id, codigo) DO UPDATE SET
       nombre = COALESCE(NULLIF(EXCLUDED.nombre, ''), c.nombre),
       familia = CASE WHEN $8 THEN EXCLUDED.familia ELSE c.familia END,
       subfamilia = CASE WHEN $8 THEN EXCLUDED.subfamilia ELSE c.subfamilia END,
       precio = CASE WHEN $8 THEN EXCLUDED.precio ELSE c.precio END,
       disponible = CASE WHEN $8 THEN EXCLUDED.disponible ELSE c.disponible END,
       en_carta = c.en_carta OR $8, visto_at = now()`,
    [bid, productos.map((p) => p.codigo), productos.map((p) => p.nombre), productos.map((p) => p.familia),
      productos.map((p) => p.subfamilia), productos.map((p) => p.precio ?? null), productos.map((p) => p.disponible ?? true), !!enCarta,
      productos.map((p) => articuloDe(p.codigo))]);
}

async function guardarPanel(con, desde, hasta, filas) {
  const bid = con.business_id;
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query(
      `DELETE FROM gestion_ventas WHERE business_id = $1 AND "rowId" LIKE $5
         AND fecha >= $2::date AND fecha < $3::date + 1 AND NOT ("rowId" = ANY($4::text[]))`,
      [bid, desde, hasta, filas.map((f) => f.rowId), `cucina-${con.id_sucursal}-%`]);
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
           importe = EXCLUDED.importe, total = EXCLUDED.total, fecha = EXCLUDED.fecha`,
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

async function guardarVentasProducto(bid, desde, hasta, ventas) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('DELETE FROM cucina_ventas_dia WHERE business_id = $1 AND day BETWEEN $2::date AND $3::date', [bid, desde, hasta]);
    if (ventas.length) {
      await client.query(
        `INSERT INTO cucina_ventas_dia (business_id, day, codigo, qty, amount, costo)
         SELECT $1, * FROM UNNEST($2::date[], $3::text[], $4::numeric[], $5::numeric[], $6::numeric[])
         ON CONFLICT (business_id, day, codigo) DO UPDATE SET qty = EXCLUDED.qty, amount = EXCLUDED.amount, costo = EXCLUDED.costo, traida_at = now()`,
        [bid, ventas.map((v) => v.day), ventas.map((v) => v.codigo), ventas.map((v) => v.qty), ventas.map((v) => v.amount), ventas.map((v) => v.costo)]);
    }
    // Costo unitario de referencia (el último que informó Cucina) para el artículo.
    await client.query(
      `UPDATE cucina_productos c SET costo = s.cu
         FROM (SELECT DISTINCT ON (codigo) codigo, costo / NULLIF(qty, 0) AS cu FROM cucina_ventas_dia
                WHERE business_id = $1 AND qty > 0 AND costo > 0 ORDER BY codigo, day DESC) s
        WHERE c.business_id = $1 AND c.codigo = s.codigo`, [bid]);
    await client.query('COMMIT');
  } catch (e) {
    await client.query('ROLLBACK').catch(() => {});
    throw e;
  } finally {
    client.release();
  }
}

/** Crea/actualiza los artículos (mismas reglas que Wona y Fudo: lo editado en Lazarillo no se pisa). */
async function aplicarArticulos(bid) {
  const { rows: prods } = await pool.query('SELECT * FROM cucina_productos WHERE business_id = $1 AND articulo_id IS NOT NULL', [bid]);
  if (!prods.length) return { nuevos: 0, actualizados: 0 };
  const { rows: existentes } = await pool.query('SELECT articulo_id FROM maxi_articles WHERE business_id = $1 AND articulo_id = ANY($2::int[])',
    [bid, prods.map((p) => p.articulo_id)]);
  const yaEstaban = new Set(existentes.map((e) => Number(e.articulo_id)));
  const nuevos = prods.filter((p) => !yaEstaban.has(Number(p.articulo_id)));
  const cat = (p) => p.familia || 'Sin rubro';
  const sub = (p) => p.subfamilia || 'Sin subrubro';
  const client = await pool.connect();
  let actualizados = 0;
  try {
    await client.query('BEGIN');
    const r = await client.query(
      `WITH d AS (
         SELECT * FROM UNNEST($2::bigint[], $3::text[], $4::text[], $5::text[], $6::numeric[], $7::numeric[], $8::jsonb[])
           AS t(articulo_id, nombre, categoria, subrubro, precio, costo, raw)
       )
       INSERT INTO maxi_articles (business_id, articulo_id, nombre, categoria, subrubro, precio, costo, raw, origen,
                                  nombre_maxi, categoria_maxi, subrubro_maxi, precio_maxi, updated_at)
       SELECT $1, articulo_id, nombre, categoria, subrubro, precio, costo, raw, '${SOURCE}', nombre, categoria, subrubro, precio, NOW() FROM d
       ON CONFLICT (business_id, articulo_id) DO UPDATE SET
         precio = CASE WHEN maxi_articles.precio IS DISTINCT FROM maxi_articles.precio_maxi THEN maxi_articles.precio ELSE EXCLUDED.precio END,
         nombre = CASE WHEN maxi_articles.nombre IS DISTINCT FROM maxi_articles.nombre_maxi THEN maxi_articles.nombre ELSE EXCLUDED.nombre END,
         categoria = CASE WHEN maxi_articles.categoria IS DISTINCT FROM maxi_articles.categoria_maxi THEN maxi_articles.categoria ELSE EXCLUDED.categoria END,
         subrubro = CASE WHEN maxi_articles.subrubro IS DISTINCT FROM maxi_articles.subrubro_maxi THEN maxi_articles.subrubro ELSE EXCLUDED.subrubro END,
         costo = EXCLUDED.costo,
         precio_maxi = EXCLUDED.precio, nombre_maxi = EXCLUDED.nombre,
         categoria_maxi = EXCLUDED.categoria, subrubro_maxi = EXCLUDED.subrubro, updated_at = NOW()
       WHERE maxi_articles.origen = '${SOURCE}'
         AND (maxi_articles.nombre_maxi, maxi_articles.precio_maxi, maxi_articles.categoria_maxi, maxi_articles.subrubro_maxi, maxi_articles.costo)
             IS DISTINCT FROM (EXCLUDED.nombre, EXCLUDED.precio, EXCLUDED.categoria, EXCLUDED.subrubro, EXCLUDED.costo)
         AND NOT EXISTS (SELECT 1 FROM article_price_config apc
                          WHERE apc.business_id = maxi_articles.business_id AND apc.scope = 'articulo'
                            AND apc.scope_id = maxi_articles.articulo_id::text AND apc.precio_manual IS NOT NULL)
       RETURNING (xmax = 0) AS nuevo`,
      [bid, prods.map((p) => p.articulo_id), prods.map((p) => p.nombre || `Producto ${p.codigo}`), prods.map(cat), prods.map(sub),
        prods.map((p) => num(p.precio)), prods.map((p) => num(p.costo)),
        prods.map((p) => JSON.stringify({ codigo: p.codigo, en_carta: p.en_carta, _source: SOURCE }))]);
    actualizados = r.rows.filter((x) => !x.nuevo).length;
    if (nuevos.length) {
      await client.query(
        `INSERT INTO maxi_article_map (business_id, articulo_id, categoria, subrubro, updated_at)
         SELECT $1, t.id, t.cat, t.sub, now() FROM UNNEST($2::int[], $3::text[], $4::text[]) AS t(id, cat, sub)
         ON CONFLICT (business_id, articulo_id) DO NOTHING`,
        [bid, nuevos.map((p) => p.articulo_id), nuevos.map(cat), nuevos.map(sub)]);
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
      try { await fn(bid); } catch (e) { console.warn(`[cucina] ${bid} ${n}:`, e.message); }
    }
  }
  // Evitar duplicados con artículos importados previamente por CSV o creados a mano en Lazarillo:
  // si existe el mismo código + mismo nombre en CSV (o un manual con ese código POS), los unimos.
  let unidos = 0;
  try {
    const { unirDuplicadosCucina } = require('./cucinaReconciliacion');
    const rUnir = await unirDuplicadosCucina(bid, { dryRun: false, soloExactos: true });
    unidos = rUnir.unidos || 0;
  } catch (e) {
    console.warn(`[cucina] ${bid} unir duplicados:`, e.message);
  }
  try {
    const { reconcileManualsAfterSync } = require('./manualReconciliation');
    await reconcileManualsAfterSync(bid);
  } catch (e) {
    console.warn(`[cucina] ${bid} reconciliar manuales:`, e.message);
  }
  return { nuevos: nuevos.length, actualizados, unidos };
}

/** Pasa las ventas por producto de esos días a sales_daily_items y rearma los acumulados. */
async function volcar(con, desde, hasta) {
  const bid = con.business_id;
  const branchId = con.branch_id ?? null;
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const { rows } = await client.query(
      `SELECT v.day::text AS day, p.articulo_id, MAX(COALESCE(ma.nombre, p.nombre)) AS nombre, SUM(v.qty) AS qty, SUM(v.amount) AS amount
         FROM cucina_ventas_dia v
         JOIN cucina_productos p ON p.business_id = v.business_id AND p.codigo = v.codigo AND p.articulo_id IS NOT NULL
         LEFT JOIN maxi_articles ma ON ma.business_id = v.business_id AND ma.articulo_id = p.articulo_id
        WHERE v.business_id = $1 AND v.day BETWEEN $2::date AND $3::date
        GROUP BY v.day, p.articulo_id`, [bid, desde, hasta]);
    const conVentas = [...new Set(rows.map((r) => r.day))];
    await client.query(
      `DELETE FROM sales_daily_items
        WHERE business_id = $1 AND branch_id IS NOT DISTINCT FROM $3::bigint
          AND (source IN ('csv','maxi','fudo','wona','cucina','waitry') AND day = ANY($2::date[])
               OR source = 'cucina' AND day BETWEEN $4::date AND $5::date)`,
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
  return avisarAlEquipo({ businessId, ...args }).catch((e) => console.error('[cucina] aviso', businessId, e.message));
}

/**
 * Trae de Cucina lo pendiente. Primera vez: 3 meses; después, desde ventas_hasta − 3 días. La noche trae hasta
 * ayer; «Traer ahora», hasta hoy. Por tramos de 31 días: si se acaba el cupo de consultas, lo hecho queda
 * guardado y el resto sigue la próxima vez.
 */
/** Un tramo [a, b]: Panel (cajas por medio de cobro + cubiertos) y ventas por producto. 3 consultas o más (páginas). */
async function traerTramo(con, api, a, b) {
  const bid = con.business_id;
  const idSuc = con.id_sucursal;
  const params = { desde: aCucina(a), hasta: aCucina(b), id_sucursal: idSuc };
  const res = await api.todas('/ventas/agrupado/resumen', { ...params, agrupar1: 'FECHA_CAJA' }, 'ventas');
  const cajas = await api.todas('/administracion/cajas', params, 'cajas');
  const filas = filasPanel(cajas, porDiaDeResumen(res), idSuc);
  await guardarPanel(con, a, b, filas);
  const det = ventasPorProducto(await api.todas('/ventas/agrupado/detalle', { ...params, agrupar1: 'FECHA_CAJA' }, 'ventas'));
  // productos vendidos que ya no están en la carta: igual son artículos
  const nombres = new Map(det.map((v) => [v.codigo, v.nombre]));
  await guardarProductos(bid, [...nombres].map(([codigo, nombre]) => ({ codigo, nombre })), { enCarta: false });
  await guardarVentasProducto(bid, a, b, det);
  return {
    panelFilas: filas.length,
    total: Math.round(filas.reduce((s, f) => s + f.importe, 0)),
    cubiertos: filas.reduce((s, f) => s + num(f.cub), 0),
    ventasFilas: det.length,
  };
}

async function sincronizar(businessId, { desde = null, hasta = null, origen = 'manual' } = {}) {
  const bid = Number(businessId);
  if (enCurso.has(bid)) return { ok: false, error: 'cucina_en_curso' };
  const con = await leerConexion(bid);
  if (!con) return { ok: false, error: 'cucina_no_conectado' };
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
    Object.assign(resumen, { desde: d, hasta: h, panel: { filas: 0, total: 0 }, ventas: { filas: 0 } });
    const idSuc = con.id_sucursal;

    if (traer.articulos) {
      const carta = productosDeCarta(await api.get(`/carta/${idSuc}`));
      await guardarProductos(bid, carta, { enCarta: true });
      resumen.carta = carta.length;
    }

    let hastaOk = null;
    try {
      for (const [a, b] of tramos(d, h, 31)) {
        const t = await traerTramo(con, api, a, b);
        resumen.panel.filas += t.panelFilas;
        resumen.panel.total += t.total;
        resumen.panel.cubiertos = num(resumen.panel.cubiertos) + t.cubiertos;
        resumen.ventas.filas += t.ventasFilas;
        hastaOk = b;
      }
    } catch (e) {
      if (e.code !== 'cucina_sin_cupo') throw e;
      resumen.pendiente = e.message;
    }

    if (traer.articulos || hastaOk) resumen.articulos = await aplicarArticulos(bid);
    if (hastaOk) await volcar(con, d, hastaOk);
    const nuevoHasta = hastaOk ? (hastaOk < ayer ? hastaOk : ayer) : null;

    // De noche, con lo que sobra del cupo, el historial sigue hacia atrás (usuaria 02/12/2026). Solo cuando
    // lo de adelante ya está al día (la primera carga puede repartirse en varias noches).
    if (origen === 'cron' && !resumen.pendiente && nuevoHasta && nuevoHasta >= ayer) {
      resumen.historial = await historial.avanzar({
        source: SOURCE, bid, inicio: sumarDias(ayer, -DIAS_HISTORIAL), largo: 31, maxTramos: 12,
        esSinCupo: (e) => e.code === 'cucina_sin_cupo',
        traerTramo: async (a, b) => {
          const t = await traerTramo(con, api, a, b);
          if (t.ventasFilas) await aplicarArticulos(bid);
          await volcar(con, a, b);
          return t.panelFilas + t.ventasFilas;
        },
      });
    }
    await pool.query(
      `UPDATE integraciones_cucina SET ultimo_sync_at = now(), ultimo_sync_error = NULL, ultimo_resumen = $3,
              ventas_hasta = CASE WHEN $2::date IS NULL THEN ventas_hasta ELSE GREATEST(COALESCE(ventas_hasta, $2::date), $2::date) END,
              updated_at = now()
        WHERE business_id = $1`, [bid, nuevoHasta, JSON.stringify(resumen)]);
    if (origen !== 'cron' || resumen.articulos?.nuevos) {
      const partes = [];
      if (resumen.panel.total) partes.push(`$ ${resumen.panel.total.toLocaleString('es-AR')} en ventas`);
      if (resumen.panel.cubiertos) partes.push(`${Math.round(resumen.panel.cubiertos)} cubiertos`);
      if (resumen.articulos?.nuevos) partes.push(`${resumen.articulos.nuevos} artículos nuevos`);
      await avisar(bid, {
        type: 'cucina_sincronizado',
        title: `Cucina: ${partes.join(', ') || 'datos al día'}`,
        message: resumen.pendiente || null,
        metadata: { kind: 'cucina_sync', desde: d, hasta: hastaOk || h },
      });
    }
    return { ok: true, ...resumen };
  } catch (e) {
    console.error(`[cucina] negocio ${bid}:`, e.message);
    await pool.query('UPDATE integraciones_cucina SET ultimo_sync_at = now(), ultimo_sync_error = $2, updated_at = now() WHERE business_id = $1',
      [bid, e.message.slice(0, 300)]).catch(() => {});
    if (e.code === 'cucina_clave_invalida') {
      await avisar(bid, { type: 'cucina_vencido', title: 'La conexión con Cucina dejó de funcionar', message: 'Cucina no acepta la API Key guardada. Revisala en Configuración › Conexiones.', metadata: { kind: 'cucina_error' } });
    }
    return { ok: false, error: e.code || 'cucina_error', message: e.message };
  } finally {
    enCurso.delete(bid);
  }
}

// ───────────────────────── conexión ─────────────────────────

/** Sucursales que ve esa API Key (para elegir cuál va a este negocio). Una consulta, no guarda nada. */
async function sucursales({ apiKey }) {
  const k = txt(apiKey);
  if (!k || k.length > 300) return { error: 'faltan_datos' };
  try {
    const j = await cliente(k).get('/servicios/configuracion/sucursales');
    return { ok: true, sucursales: sucursalesDe(j) };
  } catch (e) {
    return { error: e.code || 'cucina_error', message: e.code === 'cucina_clave_invalida' ? 'Cucina no aceptó esa API Key.' : 'No pude hablar con Cucina. Probá de nuevo en unos minutos.' };
  }
}

async function estado(businessId) {
  const con = await leerConexion(businessId);
  if (!con) return { conectado: false };
  const { rows } = await pool.query('SELECT COUNT(*)::int AS productos FROM cucina_productos WHERE business_id = $1', [businessId]);
  return {
    conectado: true,
    sucursal: con.sucursal_nombre,
    id_sucursal: con.id_sucursal,
    branch_id: con.branch_id,
    conectado_at: con.conectado_at,
    ventas_hasta: diaDe(con.ventas_hasta),
    ultimo_sync_at: con.ultimo_sync_at,
    ultimo_sync_error: con.ultimo_sync_error,
    ultimo_resumen: con.ultimo_resumen,
    consultas_hoy: diaDe(con.consultas_dia) === hoyAr() ? con.consultas_n : 0,
    cupo_diario: CUPO_DIARIO,
    sincronizando: enCurso.has(Number(businessId)),
    traer: normalizarTraer(con.traer),
    productos: rows[0]?.productos || 0,
    historial: await historial.estado(SOURCE, businessId),
  };
}

async function conectar(businessId, userId, { apiKey, idSucursal, branchId = null, traer = null } = {}) {
  const k = txt(apiKey);
  const suc = Number(idSucursal);
  if (!k || !Number.isFinite(suc)) return { error: 'faltan_datos' };
  const lista = await sucursales({ apiKey: k });
  if (lista.error) return lista;
  const s = lista.sucursales.find((x) => x.id === suc);
  if (!s) return { error: 'sucursal_invalida', message: 'Esa sucursal no es de esta API Key.' };
  const branch = branchId == null || branchId === '' ? null : Number(branchId);
  if (branch != null) {
    const { rows } = await pool.query('SELECT 1 FROM app_branches WHERE id = $1 AND business_id = $2', [branch, businessId]);
    if (!rows[0]) return { error: 'sucursal_lazarillo_invalida' };
  }
  const { rows: previa } = await pool.query('SELECT 1 FROM integraciones_cucina WHERE business_id = $1', [businessId]);
  await pool.query(
    `INSERT INTO integraciones_cucina (business_id, branch_id, api_key, id_sucursal, sucursal_nombre, traer, conectado_por, conectado_at, ultimo_sync_error, updated_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, now(), NULL, now())
     ON CONFLICT (business_id) DO UPDATE SET
       branch_id = EXCLUDED.branch_id, api_key = EXCLUDED.api_key, id_sucursal = EXCLUDED.id_sucursal, sucursal_nombre = EXCLUDED.sucursal_nombre,
       traer = EXCLUDED.traer, conectado_por = EXCLUDED.conectado_por, conectado_at = now(), ultimo_sync_error = NULL, updated_at = now()`,
    [businessId, branch, encryptSecret(k), suc, s.nombre, JSON.stringify(normalizarTraer(traer)), userId || null]);
  await avisar(businessId, {
    actorUserId: userId,
    type: 'cucina_conectado',
    title: previa[0] ? `Se volvió a conectar Cucina (${s.nombre})` : `Se conectó Cucina (${s.nombre})`,
    message: 'Lazarillo trae de Cucina las ventas, los cubiertos, los cobros por medio de pago y los artículos todas las noches. La primera vez trae los últimos 3 meses.',
  });
  setImmediate(() => {
    sincronizar(businessId, { origen: 'conexion' }).catch((e) => console.error('[cucina] primera carga', businessId, e.message));
  });
  return { ok: true, conectado: true, sucursal: s.nombre };
}

async function desconectar(businessId, userId) {
  const { rows } = await pool.query('DELETE FROM integraciones_cucina WHERE business_id = $1 RETURNING sucursal_nombre', [businessId]);
  if (!rows[0]) return { error: 'cucina_no_conectado' };
  await historial.borrar(SOURCE, businessId);
  await avisar(businessId, {
    actorUserId: userId,
    type: 'cucina_desconectado',
    title: 'Se desconectó Cucina',
    message: 'Lazarillo dejó de traer los datos de Cucina. Lo que ya estaba cargado queda.',
  });
  return { ok: true };
}

async function corridaDiaria() {
  const { rows } = await pool.query('SELECT business_id FROM integraciones_cucina ORDER BY business_id');
  for (const r of rows) {
    try { await sincronizar(r.business_id, { origen: 'cron' }); } catch (e) { console.error('[cucina] corrida diaria', r.business_id, e.message); }
  }
  return { negocios: rows.length };
}

module.exports = {
  sucursales, estado, conectar, desconectar, sincronizar, corridaDiaria,
  // para tests y scripts
  _isoDeCucina: isoDeCucina, _aCucina: aCucina, _tramos: tramos, _porDiaDeResumen: porDiaDeResumen, _filasPanel: filasPanel,
  _ventasPorProducto: ventasPorProducto, _productosDeCarta: productosDeCarta, _articuloDe: articuloDe, _normalizarTraer: normalizarTraer,
  _medioDe: medioDe, _sucursalesDe: sucursalesDe, _hayMas: hayMas, _cliente: cliente, _diaDe: diaDe,
};
