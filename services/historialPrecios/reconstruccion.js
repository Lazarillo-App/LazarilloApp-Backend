// services/historialPrecios/reconstruccion.js
//
// Carga hacia atrás del historial de precios de venta (Diego 17/12/2026: «O podés hacerlo retroactivo»).
// Para cada negocio con ventas del kit (gestion_render_origenes) arma, artículo por artículo, los cambios
// de precio pasados con las ventas por día (informe 12 por servicio; si no hay, por turno o el general)
// y los guarda en articulo_precio_historial con origen 'reconstruido'. Solo escribe en esa tabla nueva.
// Se hace una sola vez por negocio (articulo_precio_reconstruccion). Testing y producción comparten la
// base: el primero que llega lo hace (con un lock), el otro ve la marca y no hace nada.
'use strict';

const pool = require('../../config/db');
const { consultaRender, identRender } = require('../gestion/render/db');
const { reconstruirArticulo } = require('./calculo');

const LOCK = 7_310_209;
// Si cambia la forma de reconstruir, subir VERSION: los negocios hechos con una versión anterior se
// rearman (se reemplazan solo sus renglones 'reconstruido'; los cambios anotados al guardar quedan).
const VERSION = 2;
const FAMILIAS = [
  { prefijo: 'i12s_ventas_por_articulo_por_servicio_', canal: 'servicio' },
  { prefijo: 'i12t_ventas_por_articulo_por_turno_', canal: 'turno' },
  { prefijo: 'i12_ventas_por_articulo_ranking_detallado_por_dia_', canal: null },
];

const hoyAr = () => new Date(Date.now() - 3 * 3600 * 1000).toISOString().slice(0, 10);

/** Tablas de ventas por día de un esquema: la primera familia que tenga datos. */
async function tablasDeVentas(esquema) {
  for (const fam of FAMILIAS) {
    const ts = await consultaRender(
      `SELECT table_name AS t FROM information_schema.tables
        WHERE table_schema = $1 AND table_name LIKE $2 ORDER BY table_name`,
      [esquema, `${fam.prefijo}%`]);
    const conDatos = [];
    for (const { t } of ts) {
      if (!/_\d{4}$/.test(t)) continue; // tablas anuales (i12s_..._2025)
      const [{ hay }] = await consultaRender(`SELECT EXISTS (SELECT 1 FROM ${identRender(esquema)}.${identRender(t)}) AS hay`);
      if (hay === true || hay === 't') conDatos.push(t);
    }
    if (conDatos.length) return { familia: fam, tablas: conDatos };
  }
  return null;
}

/** Ventas a precio exacto (todas las unidades del día al mismo precio), por artículo, canal y día. */
async function ventasExactas(esquema, pdvs, hasta) {
  const fuente = await tablasDeVentas(esquema);
  if (!fuente) return { fuente: null, filas: [] };
  const canal = fuente.familia.canal ? `pdv || '|' || COALESCE(${fuente.familia.canal}::text, '')` : 'pdv';
  // Las tablas de algunos años vienen como texto: se pasa todo por texto antes de convertir.
  const sel = (t) => `SELECT codigo::text AS c, ${canal} AS k, fecha::text::date AS f,
                             NULLIF(unidades::text, '')::numeric AS u, NULLIF(importe::text, '')::numeric AS i
                        FROM ${identRender(esquema)}.${identRender(t)} WHERE pdv = ANY($1)`;
  const filas = await consultaRender(`
    SELECT c, k, f::text AS f, (i / u)::float8 AS p, u::float8 AS u
      FROM (${fuente.tablas.map(sel).join(' UNION ALL ')}) t
     WHERE u > 0 AND i > 0 AND i % u = 0 AND f < $2::date AND c ~ '^[0-9]+$'`, [pdvs, hasta]);
  return { fuente: { familia: fuente.familia.prefijo, tablas: fuente.tablas }, filas };
}

/**
 * Reconstruye un negocio. Con dryRun no escribe nada y devuelve lo que guardaría.
 * Devuelve { businessId, hasta, articulos, conCambios, filas, ejemplo }.
 */
async function reconstruirNegocio(businessId, { hasta = hoyAr(), dryRun = false, codigos = null } = {}) {
  const { rows: origenes } = await pool.query(
    'SELECT esquema, pdv FROM gestion_render_origenes WHERE activo AND business_id = $1', [businessId]);
  if (!origenes.length) return { businessId, sinVentas: true };
  const { rows: precios } = await pool.query(
    'SELECT articulo_id, precio::float8 AS precio FROM maxi_articles WHERE business_id = $1 AND precio > 0', [businessId]);
  const actual = new Map(precios.map((r) => [String(r.articulo_id), Number(r.precio)]));

  const porEsquema = new Map();
  for (const o of origenes) {
    if (!porEsquema.has(o.esquema)) porEsquema.set(o.esquema, []);
    porEsquema.get(o.esquema).push(o.pdv);
  }
  const porArticulo = new Map();
  const fuentes = [];
  for (const [esquema, pdvs] of porEsquema) {
    const { fuente, filas } = await ventasExactas(esquema, pdvs, hasta);
    if (fuente) fuentes.push({ esquema, ...fuente, filas: filas.length });
    for (const r of filas) {
      if (codigos && !codigos.includes(String(r.c))) continue;
      if (!actual.has(String(r.c))) continue;
      if (!porArticulo.has(r.c)) porArticulo.set(r.c, []);
      porArticulo.get(r.c).push({ k: r.k, f: r.f, p: Number(r.p), u: Number(r.u) });
    }
  }

  const analizados = [];
  const renglones = [];
  for (const [c, filas] of porArticulo) {
    const r = reconstruirArticulo(filas, actual.get(String(c)), hasta);
    if (!r) continue;
    analizados.push(Number(c));
    for (const x of r.cambios) {
      renglones.push({
        articulo_id: Number(c), fecha: x.fecha, anterior: x.anterior, nuevo: x.nuevo,
        detalle: { canal: r.canal, escala: r.escala, ...(r.escala !== 1 ? { estimado: true } : {}) },
      });
    }
  }
  const resumen = {
    businessId, hasta, fuentes, articulos: analizados.length,
    conCambios: new Set(renglones.map((x) => x.articulo_id)).size, filas: renglones.length,
  };
  if (dryRun) return { ...resumen, renglones };

  const cliente = await pool.connect();
  try {
    await cliente.query('BEGIN');
    await cliente.query(
      `DELETE FROM articulo_precio_historial WHERE business_id = $1 AND fuente = 'maxi' AND origen = 'reconstruido'`,
      [businessId]);
    for (let i = 0; i < renglones.length; i += 500) {
      const lote = renglones.slice(i, i + 500);
      await cliente.query(`
        INSERT INTO articulo_precio_historial
          (business_id, fuente, articulo_id, fecha, precio_anterior, precio_nuevo, origen, detalle)
        SELECT $1, 'maxi', x.articulo_id, x.fecha, x.anterior, x.nuevo, 'reconstruido', x.detalle
          FROM jsonb_to_recordset($2::jsonb)
               AS x(articulo_id integer, fecha date, anterior numeric, nuevo numeric, detalle jsonb)
        ON CONFLICT (business_id, fuente, articulo_id, fecha) WHERE origen = 'reconstruido' DO NOTHING`,
      [businessId, JSON.stringify(lote)]);
    }
    await cliente.query(`
      INSERT INTO articulo_precio_reconstruccion (business_id, hasta, filas, detalle)
      VALUES ($1, $2::date, $3, $4::jsonb)
      ON CONFLICT (business_id) DO UPDATE SET hasta = EXCLUDED.hasta, filas = EXCLUDED.filas,
        detalle = EXCLUDED.detalle, hecho_en = now()`,
    [businessId, hasta, renglones.length, JSON.stringify({ ...resumen, version: VERSION, analizados })]);
    await cliente.query('COMMIT');
  } catch (e) {
    await cliente.query('ROLLBACK').catch(() => {});
    throw e;
  } finally {
    cliente.release();
  }
  return resumen;
}

/** Reconstruye los negocios con ventas del kit que todavía no se hicieron. */
async function reconstruirPendientes() {
  const cliente = await pool.connect();
  let conLock = false;
  try {
    const { rows: [l] } = await cliente.query('SELECT pg_try_advisory_lock($1) AS ok', [LOCK]);
    conLock = l.ok;
    if (!conLock) return [];
    const { rows } = await pool.query(`
      SELECT DISTINCT o.business_id::int AS id FROM gestion_render_origenes o
       WHERE o.activo AND NOT EXISTS (SELECT 1 FROM articulo_precio_reconstruccion r
                                       WHERE r.business_id = o.business_id
                                         AND COALESCE((r.detalle->>'version')::int, 0) >= $1)
       ORDER BY 1`, [VERSION]);
    const out = [];
    for (const { id } of rows) {
      try {
        const r = await reconstruirNegocio(id);
        out.push(r);
        console.log(`[historial-precios] negocio ${id}: ${r.articulos} artículos, ${r.filas} cambios reconstruidos`);
      } catch (e) {
        console.error(`[historial-precios] negocio ${id}:`, e.message);
      }
    }
    return out;
  } finally {
    if (conLock) await cliente.query('SELECT pg_advisory_unlock($1)', [LOCK]).catch(() => {});
    cliente.release();
  }
}

function programar() {
  // Después del arranque, sin frenarlo.
  setTimeout(() => {
    reconstruirPendientes().catch((e) => console.error('[historial-precios]', e?.message || e));
  }, 90_000).unref?.();
}

module.exports = { VERSION, programar, reconstruirPendientes, reconstruirNegocio, ventasExactas };
