// services/ventasAnuladas.js
//
// Anular un comprobante de venta en Lazarillo (Diego 15/12/2026, pedido #16 de Container FC: «la
// transferencia de 60000 es un error, pasaron 2 veces la misma cancha» → «deberíamos bajarla de la
// facturación también y de todos lados donde ese comprobante impacte»).
//
// El POS no se toca (solo leemos). La anulación vive en ventas_anuladas y cada lugar la respeta:
//   · Facturación (Panel, Resultados, Detalle de ventas, proyección, tickets y cubiertos):
//     gestion_ventas."importeManual" = 0 en todas las filas del comprobante (las sumas ya usan
//     COALESCE(importeManual, importe) y los conteos saltean las filas en 0). La ingesta del POS
//     no pisa importeManual y, por las dudas, la vuelve a aplicar después de cada carga.
//   · Conciliación: el comprobante no llega como venta a conciliar (ni a la cuenta corriente).
//   · Ventas por artículo (Artículos, food cost, ranking): se restan EXACTAMENTE sus líneas, que el
//     kit sube en i22i_items_por_comprobante_<año> (detalle del ticket). Si ese detalle todavía no
//     está (otro POS, o el kit no subió), la anulación lo dice: la facturación sí baja.
// Deshacer deja todo como estaba (vuelve el importe que tenía, si alguien lo había corregido).
//
// sucursal: 0 = la principal (branch_id NULL); si no, el id de app_branches.
'use strict';

const pool = require('../config/db');
const { pdvsDeNegocio, refrescarPdvMap } = require('./maxiPdvMap');
const { avisarAlEquipoSinEsperar } = require('./notificationService');

const RE_FECHA = /^\d{4}-\d{2}-\d{2}$/;
const RE_IDENT = /^[a-z_][a-z0-9_]*$/;
const PREFIJO_ITEMS = 'i22i_items_por_comprobante';

const norm = (c) => String(c || '').trim().replace(/\s+/g, ' ');
const branchDe = (sucursal) => (Number(sucursal) > 0 ? Number(sucursal) : null);
const fmt = (n) => `$ ${Math.round(Number(n) || 0).toLocaleString('es-AR')}`;
const ddmm = (f) => `${String(f).slice(8, 10)}/${String(f).slice(5, 7)}`;

function errorDatos(error) { return { error }; }

/** Pdv del kit para esa sucursal (o null: otro POS, o sin kit). */
function pdvDe(businessId, sucursal) {
  const b = branchDe(sucursal);
  return pdvsDeNegocio(businessId).find((p) => (b == null ? p.branchId == null : Number(p.branchId) === b)) || null;
}

/** Líneas del ticket que subió el kit. { disponible, items: [{codigo, nombre, cantidad, importe}] } */
async function itemsDe(businessId, sucursal, comprobante, fecha, db = pool) {
  try { await refrescarPdvMap(); } catch { /* el mapa fijo alcanza */ }
  const p = pdvDe(businessId, sucursal);
  if (!p || !RE_IDENT.test(p.schema)) return { disponible: false, items: [] };
  const tabla = `${PREFIJO_ITEMS}_${String(fecha).slice(0, 4)}`;
  const { rows: t } = await db.query('SELECT to_regclass($1) AS r', [`"${p.schema}"."${tabla}"`]);
  if (!t[0]?.r) return { disponible: false, items: [] };
  const { rows } = await db.query(
    `SELECT codigo::int AS codigo, MAX(TRIM(nombre)) AS nombre,
            SUM(cantidad)::float8 AS cantidad, SUM(importe)::float8 AS importe
       FROM "${p.schema}"."${tabla}"
      WHERE pdv = $1 AND TRIM(comprobant) = $2 AND fecha::date = $3::date
      GROUP BY 1 ORDER BY 4 DESC, 1`, [p.pdv, norm(comprobante), fecha]);
  return { disponible: true, items: rows };
}

/** Lo que el Panel tiene de ese comprobante: importe, cobro, hora, mesa. */
async function ventaDe(businessId, sucursal, comprobante, fecha, db = pool) {
  const { rows } = await db.query(
    `SELECT COUNT(*)::int AS filas, SUM(importe)::float8 AS importe,
            string_agg(DISTINCT TRIM(cobro), ' + ') AS cobro, MAX(TRIM(mesa)) AS mesa,
            -- Cada cobro del comprobante (Diego 15/12/2026: «al anularlo debería avisar» que salen todos).
            jsonb_agg(jsonb_build_object('cobro', TRIM(cobro), 'importe', importe::float8) ORDER BY importe DESC) AS cobros,
            jsonb_object_agg("rowId", "importeManual") FILTER (WHERE "importeManual" IS NOT NULL) AS manuales
       FROM gestion_ventas
      WHERE business_id = $1 AND branch_id IS NOT DISTINCT FROM $2::bigint
        AND TRIM(comprobant) = $3 AND fecha >= $4::date AND fecha < $4::date + 1`,
    [businessId, branchDe(sucursal), norm(comprobante), fecha]);
  return rows[0]?.filas ? rows[0] : null;
}

/** Vista previa antes de anular: qué se baja de cada lado. */
async function detalle(businessId, sucursal, comprobante, fecha) {
  if (!norm(comprobante) || !RE_FECHA.test(String(fecha || ''))) return errorDatos('datos_invalidos');
  const [venta, items, ya] = await Promise.all([
    ventaDe(businessId, sucursal, comprobante, fecha),
    itemsDe(businessId, sucursal, comprobante, fecha),
    vigente(businessId, sucursal, comprobante, fecha),
  ]);
  return { comprobante: norm(comprobante), fecha, venta, articulos: items, anulado: ya };
}

async function vigente(businessId, sucursal, comprobante, fecha, db = pool) {
  const { rows } = await db.query(
    `SELECT a.*, COALESCE(NULLIF(u.display_name, ''), NULLIF(u.name, ''), split_part(u.email, '@', 1)) AS creado_nombre
       FROM ventas_anuladas a LEFT JOIN app_users u ON u.id = a.creado_por
      WHERE a.business_id = $1 AND a.sucursal = $2 AND a.comprobante = $3 AND a.fecha = $4::date AND a.deshecho_en IS NULL`,
    [businessId, Number(sucursal) || 0, norm(comprobante), fecha]);
  return rows[0] || null;
}

/** Anulaciones vigentes del negocio (de una sucursal, o de todas con sucursal = null). */
async function listar(businessId, { sucursal = null, desde = null, hasta = null } = {}) {
  const { rows } = await pool.query(
    `SELECT a.id, a.sucursal, a.comprobante, to_char(a.fecha, 'YYYY-MM-DD') AS fecha, a.importe::float8 AS importe,
            a.motivo, a.creado_en, COALESCE(NULLIF(u.display_name, ''), NULLIF(u.name, ''), split_part(u.email, '@', 1)) AS creado_nombre
       FROM ventas_anuladas a LEFT JOIN app_users u ON u.id = a.creado_por
      WHERE a.business_id = $1 AND a.deshecho_en IS NULL
        AND ($2::bigint IS NULL OR a.sucursal = $2::bigint)
        AND ($3::date IS NULL OR a.fecha >= $3::date) AND ($4::date IS NULL OR a.fecha <= $4::date)
      ORDER BY a.fecha DESC, a.id DESC`,
    [businessId, sucursal == null ? null : Number(sucursal) || 0, desde, hasta]);
  return rows;
}

// Refresca lo derivado: ventas por artículo del negocio (se rearma desde el POS restando las
// anulaciones). En segundo plano: no hace esperar a quien anula.
function refrescarDerivados(businessId) {
  setImmediate(() => {
    require('./maxiPipelineSalesSync').syncVentasDeNegocio(businessId)
      .catch((e) => console.error('[ventas-anuladas] no pude rearmar ventas por artículo', businessId, e?.message));
  });
}

async function anular({ businessId, sucursal = 0, comprobante, fecha, motivo, userId }) {
  const comp = norm(comprobante);
  const mot = String(motivo || '').trim().slice(0, 300);
  if (!comp || !RE_FECHA.test(String(fecha || ''))) return errorDatos('datos_invalidos');
  if (!mot) return errorDatos('falta_motivo');
  const suc = Number(sucursal) || 0;
  const client = await pool.connect();
  let r;
  try {
    await client.query('BEGIN');
    const venta = await ventaDe(businessId, suc, comp, fecha, client);
    if (!venta) { await client.query('ROLLBACK'); return errorDatos('comprobante_no_encontrado'); }
    const { rows } = await client.query(
      `INSERT INTO ventas_anuladas (business_id, sucursal, comprobante, fecha, importe, motivo, creado_por, previo)
       VALUES ($1, $2, $3, $4::date, $5, $6, $7, $8::jsonb)
       ON CONFLICT (business_id, sucursal, comprobante, fecha) WHERE deshecho_en IS NULL DO NOTHING
       RETURNING id`,
      [businessId, suc, comp, fecha, venta.importe, mot, userId || null, JSON.stringify(venta.manuales || {})]);
    if (!rows.length) { await client.query('ROLLBACK'); return errorDatos('ya_anulado'); }
    await client.query(
      `UPDATE gestion_ventas SET "importeManual" = 0
        WHERE business_id = $1 AND branch_id IS NOT DISTINCT FROM $2::bigint AND TRIM(comprobant) = $3 AND fecha >= $4::date AND fecha < $4::date + 1`,
      [businessId, branchDe(suc), comp, fecha]);
    await client.query('COMMIT');
    r = { id: rows[0].id, importe: venta.importe };
  } catch (e) {
    await client.query('ROLLBACK').catch(() => {});
    throw e;
  } finally {
    client.release();
  }
  const items = await itemsDe(businessId, suc, comp, fecha);
  refrescarDerivados(businessId);
  avisarAlEquipoSinEsperar({
    businessId, actorUserId: userId, type: 'venta_anulada', incluirActor: true,
    title: `Comprobante anulado: ${comp} (${ddmm(fecha)})`,
    message: `${fmt(r.importe)} · ${mot}. Sale de la facturación, la conciliación`
      + (items.disponible ? ` y las ventas por artículo (${items.items.length} artículo${items.items.length === 1 ? '' : 's'}).` : '. El detalle de artículos del ticket todavía no está: las ventas por artículo no cambian.'),
    metadata: { comprobante: comp, fecha, sucursal: suc, anulacion_id: r.id },
  });
  return { ok: true, id: r.id, comprobante: comp, fecha, importe: r.importe, articulos: items };
}

async function deshacer({ businessId, id, userId }) {
  const client = await pool.connect();
  let a;
  try {
    await client.query('BEGIN');
    const { rows } = await client.query(
      `UPDATE ventas_anuladas SET deshecho_en = now(), deshecho_por = $3
        WHERE id = $1 AND business_id = $2 AND deshecho_en IS NULL
        RETURNING sucursal, comprobante, to_char(fecha, 'YYYY-MM-DD') AS fecha, importe::float8 AS importe, previo`,
      [id, businessId, userId || null]);
    if (!rows.length) { await client.query('ROLLBACK'); return errorDatos('no_encontrado'); }
    a = rows[0];
    // Vuelve el importe que tenía cada fila (null = el del POS; o el que alguien había corregido a mano).
    await client.query(
      `UPDATE gestion_ventas v SET "importeManual" = (($5::jsonb) ->> v."rowId")::numeric
        WHERE business_id = $1 AND branch_id IS NOT DISTINCT FROM $2::bigint AND TRIM(comprobant) = $3 AND fecha >= $4::date AND fecha < $4::date + 1`,
      [businessId, branchDe(a.sucursal), a.comprobante, a.fecha, JSON.stringify(a.previo || {})]);
    await client.query('COMMIT');
  } catch (e) {
    await client.query('ROLLBACK').catch(() => {});
    throw e;
  } finally {
    client.release();
  }
  refrescarDerivados(businessId);
  avisarAlEquipoSinEsperar({
    businessId, actorUserId: userId, type: 'venta_anulada', incluirActor: true,
    title: `Anulación deshecha: ${a.comprobante} (${ddmm(a.fecha)})`,
    message: `${fmt(a.importe)} vuelve a la facturación, la conciliación y las ventas por artículo.`,
    metadata: { comprobante: a.comprobante, fecha: a.fecha, sucursal: Number(a.sucursal), anulacion_id: Number(id) },
  });
  return { ok: true };
}

/** Comprobantes anulados de esa sucursal (texto normalizado), para sacarlos de la conciliación. */
async function comprobantesAnulados(businessId, sucursal) {
  const { rows } = await pool.query(
    `SELECT comprobante FROM ventas_anuladas WHERE business_id = $1 AND sucursal = $2 AND deshecho_en IS NULL`,
    [businessId, Number(sucursal) || 0]);
  return new Set(rows.map((r) => norm(r.comprobante)));
}

/** Después de cada carga del POS: las filas de comprobantes anulados quedan en 0 (si cambió su rowId). */
async function reaplicarEnPanel(businessId, branchId) {
  await pool.query(
    `UPDATE gestion_ventas v SET "importeManual" = 0
       FROM ventas_anuladas a
      WHERE a.business_id = $1 AND a.deshecho_en IS NULL AND a.sucursal = COALESCE($2::bigint, 0)
        AND v.business_id = a.business_id AND v.branch_id IS NOT DISTINCT FROM $2::bigint
        AND TRIM(v.comprobant) = a.comprobante AND v.fecha >= a.fecha AND v.fecha < a.fecha + 1
        AND v."importeManual" IS DISTINCT FROM 0`, [businessId, branchId ?? null]);
}

/**
 * Líneas a restar de las ventas por artículo de un pdv: las de sus comprobantes anulados, en
 * negativo, con la misma forma que una fila del 12 ({ fecha, codigo, nombre, unidades, importe }).
 */
async function restasDelRanking(businessId, branchId, pdv, schema) {
  if (!RE_IDENT.test(String(schema || ''))) return [];
  const { rows: an } = await pool.query(
    `SELECT comprobante, to_char(fecha, 'YYYY-MM-DD') AS fecha FROM ventas_anuladas
      WHERE business_id = $1 AND sucursal = COALESCE($2::bigint, 0) AND deshecho_en IS NULL`,
    [businessId, branchId ?? null]);
  if (!an.length) return [];
  const out = [];
  const porAnio = new Map();
  for (const a of an) {
    const y = a.fecha.slice(0, 4);
    if (!porAnio.has(y)) porAnio.set(y, []);
    porAnio.get(y).push(a);
  }
  for (const [y, lista] of porAnio) {
    const tabla = `${PREFIJO_ITEMS}_${y}`;
    const { rows: t } = await pool.query('SELECT to_regclass($1) AS r', [`"${schema}"."${tabla}"`]);
    if (!t[0]?.r) continue;
    const { rows } = await pool.query(
      `SELECT i.fecha, i.codigo, i.nombre, -SUM(i.cantidad)::float8 AS unidades, -SUM(i.importe)::float8 AS importe
         FROM "${schema}"."${tabla}" i
         JOIN UNNEST($2::text[], $3::date[]) AS a(comprobante, fecha)
           ON TRIM(i.comprobant) = a.comprobante AND i.fecha::date = a.fecha
        WHERE i.pdv = $1
        GROUP BY 1, 2, 3`,
      [pdv, lista.map((a) => a.comprobante), lista.map((a) => a.fecha)]);
    out.push(...rows);
  }
  return out;
}

module.exports = {
  detalle, listar, anular, deshacer, itemsDe, comprobantesAnulados, reaplicarEnPanel, restasDelRanking, norm,
};
