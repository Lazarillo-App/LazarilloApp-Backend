// services/tareasUnicas/promosDePromos.js
//
// Tarea ÚNICA (Diego 04/12/2026: «no entiendo qué está sin costo»): una promo armada con OTRA promo
// tomaba $ 0 por ese componente (el costo de los componentes salía solo de recetas que no fueran promo).
// Ej. «H. doble kids (bd)» 501 lleva «Menu doblekids por persona» 1303 ($ 5.028) y quedaba en $ 0.
// Ya corregido en costoRecetaService / promocionesController; esto recalcula una vez lo que quedó viejo.
// Respaldo previo: receta_items_promos_bkp_20261204 y recetas_promos_bkp_20261204.
'use strict';

const pool = require('../../config/db');
const { actualizarComponentesDePromos } = require('../costoRecetaService');

const NOMBRE = 'promos_de_promos_20261204';

async function correr() {
  await pool.query(`CREATE TABLE IF NOT EXISTS lz_tareas_unicas (
    nombre TEXT PRIMARY KEY, inicio_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    fin_at TIMESTAMPTZ, detalle JSONB)`);
  const { rows: marca } = await pool.query(
    `INSERT INTO lz_tareas_unicas (nombre) VALUES ($1) ON CONFLICT (nombre) DO NOTHING RETURNING nombre`,
    [NOMBRE]
  );
  if (!marca.length) return;
  await pool.query(`CREATE TABLE IF NOT EXISTS receta_items_promos_bkp_20261204 AS
    SELECT ri.id, ri.receta_id, ri.costo_unitario, NOW() AS respaldado_at
      FROM receta_items ri JOIN recetas r ON r.id = ri.receta_id
     WHERE r.es_promo = TRUE AND ri.article_ref_id IS NOT NULL`);
  await pool.query(`CREATE TABLE IF NOT EXISTS recetas_promos_bkp_20261204 AS
    SELECT id, business_id, costo_total, costo_unitario, costo_total_con_merma, NOW() AS respaldado_at
      FROM recetas WHERE es_promo = TRUE`);
  let detalle;
  try { detalle = await actualizarComponentesDePromos({}); }
  catch (e) { detalle = { ok: false, error: e.message }; }
  await pool.query(`UPDATE lz_tareas_unicas SET fin_at = NOW(), detalle = $2 WHERE nombre = $1`, [NOMBRE, detalle]);
  console.log(`[tarea-unica] ${NOMBRE}:`, JSON.stringify(detalle));
}

function programar() {
  setTimeout(() => { correr().catch((e) => console.error(`[tarea-unica] ${NOMBRE}:`, e.message)); }, 110_000).unref?.();
}

module.exports = { programar, correr };
