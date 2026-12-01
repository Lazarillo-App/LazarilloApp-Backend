// services/tareasUnicas/costoUnitarioPromos.js
//
// Tarea ÚNICA (Diego 01/12/2026): al editar una promo, promocionesController solo actualizaba
// costo_total y dejaba costo_unitario / costo_total_con_merma (los que lee la tabla) con el valor
// viejo. Ej. «Menu mila por persona» 1286: componente a 0,5 u, costo $ 4.983, la tabla seguía en
// $ 9.966 (49,8 %). Recalcula una vez las promos que quedaron desfasadas.
// Respaldo previo: recetas_costo_promos_bkp_20261201.
'use strict';

const pool = require('../../config/db');
const { recalcularCostoReceta } = require('../costoRecetaService');

const NOMBRE = 'costo_unitario_promos_20261201';
const DESFASADAS = `SELECT id FROM recetas
  WHERE es_promo = TRUE AND active = TRUE AND servicio IS NULL
    AND ABS(COALESCE(costo_unitario, 0) - costo_total / NULLIF(porciones, 0)) > 0.01`;

async function correr() {
  await pool.query(`CREATE TABLE IF NOT EXISTS lz_tareas_unicas (
    nombre TEXT PRIMARY KEY, inicio_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    fin_at TIMESTAMPTZ, detalle JSONB)`);
  const { rows: marca } = await pool.query(
    `INSERT INTO lz_tareas_unicas (nombre) VALUES ($1) ON CONFLICT (nombre) DO NOTHING RETURNING nombre`,
    [NOMBRE]
  );
  if (!marca.length) return;
  await pool.query(`CREATE TABLE IF NOT EXISTS recetas_costo_promos_bkp_20261201 AS
    SELECT id, business_id, costo_total, costo_unitario, costo_total_con_merma, NOW() AS respaldado_at
      FROM recetas WHERE id IN (${DESFASADAS})`);
  let detalle;
  try {
    const { rows } = await pool.query(DESFASADAS);
    for (const r of rows) await recalcularCostoReceta(r.id);
    detalle = { ok: true, recetas: rows.map((r) => r.id) };
  } catch (e) { detalle = { ok: false, error: e.message }; }
  await pool.query(`UPDATE lz_tareas_unicas SET fin_at = NOW(), detalle = $2 WHERE nombre = $1`, [NOMBRE, detalle]);
  console.log(`[tarea-unica] ${NOMBRE}:`, JSON.stringify(detalle));
}

function programar() {
  setTimeout(() => { correr().catch((e) => console.error(`[tarea-unica] ${NOMBRE}:`, e.message)); }, 100_000).unref?.();
}

module.exports = { programar, correr };
