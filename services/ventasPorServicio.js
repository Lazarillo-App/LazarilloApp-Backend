// services/ventasPorServicio.js
//
// Ventas por artículo filtradas por SERVICIO del POS (Diego 04/12/2026: «en recetas quiero poder
// filtrar las ventas — top 20 o todas — por módulo: salón, takeaway, delivery… según el PDV, otros
// PDV tienen otros servicios»). Lee la tabla i12s_ventas_por_articulo_por_servicio_<año> que sube el
// kit (gen12.generar_12s): artículo · día · servicio · unidades · importe, por pdv. Los nombres de
// servicio son los de cada PDV, tal cual (SALON, TAKEAWAY, DOMICILIO, MOSTR…): no se traducen acá.
// Sin la tabla (otro POS, o el kit todavía no subió) → disponible: false y la pantalla no muestra
// el filtro.
'use strict';

const pool = require('../config/db');
const { pdvsDeNegocio, refrescarPdvMap } = require('./maxiPdvMap');

const PREFIJO = 'i12s_ventas_por_articulo_por_servicio';

// pdvs del negocio según la sucursal pedida: 'main' = principal, número = esa sucursal, nada = todas.
function pdvsDe(businessId, rawBranch) {
  const todos = pdvsDeNegocio(businessId);
  if (rawBranch === 'main') return todos.filter((p) => p.branchId == null);
  const bid = Number(rawBranch);
  if (rawBranch != null && rawBranch !== '' && rawBranch !== 'null' && Number.isFinite(bid) && bid > 0) {
    return todos.filter((p) => Number(p.branchId) === bid);
  }
  return todos;
}

// Tablas por año que existen y cubren el rango, por esquema.
async function fuentes(businessId, { from, to, branch }) {
  try { await refrescarPdvMap(); } catch { /* el mapa fijo alcanza */ }
  const pdvs = pdvsDe(businessId, branch);
  if (!pdvs.length) return [];
  const y1 = Number(String(from).slice(0, 4)), y2 = Number(String(to).slice(0, 4));
  const porEsquema = new Map();
  for (const p of pdvs) {
    if (!porEsquema.has(p.schema)) porEsquema.set(p.schema, []);
    porEsquema.get(p.schema).push(p.pdv);
  }
  const out = [];
  for (const [schema, lista] of porEsquema) {
    const nombres = [];
    for (let y = y1; y <= y2; y++) nombres.push(`${PREFIJO}_${y}`);
    const { rows } = await pool.query(
      `SELECT table_name FROM information_schema.tables WHERE table_schema = $1 AND table_name = ANY($2)`,
      [schema, nombres]
    );
    for (const r of rows) out.push({ schema, tabla: r.table_name, pdvs: lista });
  }
  return out;
}

function unionSql(fs, cols, params) {
  // params: [$1 from, $2 to, ...]; cada fuente agrega sus pdvs como parámetro.
  return fs.map((f) => {
    params.push(f.pdvs);
    return `SELECT ${cols} FROM "${f.schema}"."${f.tabla}"
             WHERE pdv = ANY($${params.length}) AND fecha >= $1::date AND fecha < ($2::date + 1)`;
  }).join('\nUNION ALL\n');
}

// Servicios del período con su importe (para armar el filtro).
async function servicios(businessId, { from, to, branch }) {
  const fs = await fuentes(businessId, { from, to, branch });
  if (!fs.length) return { disponible: false, servicios: [] };
  const params = [from, to];
  const { rows } = await pool.query(
    `SELECT TRIM(servicio) AS nombre, SUM(importe)::numeric AS importe, SUM(unidades)::numeric AS unidades
       FROM (${unionSql(fs, 'servicio, importe, unidades', params)}) x
      GROUP BY TRIM(servicio)
      ORDER BY SUM(importe) DESC`,
    params
  );
  return {
    disponible: rows.length > 0,
    servicios: rows.map((r) => ({ nombre: r.nombre, importe: Number(r.importe) || 0, unidades: Number(r.unidades) || 0 })),
  };
}

// Mismo formato que /sales/summary (article_id, total_qty, total_amount) pero de un servicio.
async function resumenServicio(businessId, { from, to, branch, servicio }) {
  const fs = await fuentes(businessId, { from, to, branch });
  if (!fs.length) return [];
  const params = [from, to];
  const union = unionSql(fs, 'codigo, unidades, importe, fecha, servicio', params);
  params.push(String(servicio).trim());
  const { rows } = await pool.query(
    `SELECT codigo AS article_id,
            SUM(unidades)::numeric AS total_qty,
            SUM(importe)::numeric  AS total_amount,
            COUNT(DISTINCT fecha::date) AS days_with_sales,
            MIN(fecha)::date AS first_sale, MAX(fecha)::date AS last_sale,
            0 AS stock_qty
       FROM (${union}) x
      WHERE TRIM(servicio) = $${params.length}
      GROUP BY codigo
     HAVING SUM(unidades) > 0
      ORDER BY SUM(unidades) DESC`,
    params
  );
  return rows;
}

module.exports = { servicios, resumenServicio };
