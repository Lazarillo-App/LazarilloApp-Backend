// services/tareasUnicas/renatoCucinaDuplicados.js
//
// Tarea ÚNICA (15/12/2026): unir en Renato (negocio 231) los artículos importados por CSV
// que tienen gemelo exacto en Cucina Go (mismo código del POS + mismo nombre normalizado),
// pasando recetas, agrupaciones, listas y precios al artículo de Cucina y borrando el duplicado.
//
// Solo corre en el servicio de los relojes (cierresHabilitado): testing y producción comparten
// la base y la escritura tiene que pasar una sola vez.
'use strict';

const pool = require('../../config/db');

const NOMBRE = 'renato_cucina_duplicados_20261218';
const RENATO_BIZ_ID = 231;

async function correr() {
  const { cierresHabilitado } = require('../cron');
  if (!cierresHabilitado()) return;

  await pool.query(`CREATE TABLE IF NOT EXISTS lz_tareas_unicas (
    nombre TEXT PRIMARY KEY, inicio_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    fin_at TIMESTAMPTZ, detalle JSONB)`);
  const { rows: marca } = await pool.query(
    `INSERT INTO lz_tareas_unicas (nombre) VALUES ($1) ON CONFLICT (nombre) DO NOTHING RETURNING nombre`,
    [NOMBRE]
  );
  if (!marca.length) return;

  console.log(`[tarea-unica] ${NOMBRE}: arranca para negocio ${RENATO_BIZ_ID}`);
  const { unirDuplicadosCucina } = require('../cucinaReconciliacion');
  const res = await unirDuplicadosCucina(RENATO_BIZ_ID, { dryRun: false, soloExactos: true });
  const detalle = {
    businessId: RENATO_BIZ_ID,
    unidos: res.unidos,
    omitidos: res.omitidos,
    errores: res.errores,
    resumen_previo: res.resumen_previo,
    resumen_final: res.resumen_final,
  };
  await pool.query(
    'UPDATE lz_tareas_unicas SET fin_at = NOW(), detalle = $2 WHERE nombre = $1',
    [NOMBRE, JSON.stringify(detalle)]
  );
  console.log(`[tarea-unica] ${NOMBRE}: listo`, JSON.stringify(detalle));
}

function programar() {
  setTimeout(() => {
    correr().catch((e) => console.error(`[tarea-unica] ${NOMBRE}:`, e?.message || e));
  }, 160_000).unref?.();
}

module.exports = { programar, correr };
