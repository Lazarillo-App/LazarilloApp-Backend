// services/tareasUnicas/cierresRelleno.js
//
// Tarea ÚNICA (Diego 15/12/2026, #229): primera carga de cierres_mensuales.
//   · ene-2025 → el mes anterior al último cerrado: 'relleno' (Balance + food cost por compras, sin
//     teórico: con el costo de receta de hoy daría un número que nunca existió).
//   · el último mes cerrado: 'cierre' con teórico (guarda el costo de receta del día en que corre).
// Después la corrida diaria los mantiene al día con los datos de hoy (services/cierresMensuales.js).
// Solo corre en el servicio de los relojes (cierresHabilitado): testing y producción comparten la
// base y la escritura tiene que pasar una sola vez.
'use strict';

const pool = require('../../config/db');

const NOMBRE = 'cierres_mensuales_relleno_20261215';

async function correr() {
  const { cierresHabilitado } = require('../cron');
  if (!cierresHabilitado()) return;
  await pool.query(`CREATE TABLE IF NOT EXISTS lz_tareas_unicas (
    nombre TEXT PRIMARY KEY, inicio_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    fin_at TIMESTAMPTZ, detalle JSONB)`);
  const { rows: marca } = await pool.query(
    `INSERT INTO lz_tareas_unicas (nombre) VALUES ($1) ON CONFLICT (nombre) DO NOTHING RETURNING nombre`, [NOMBRE]);
  if (!marca.length) return;
  console.log(`[tarea-unica] ${NOMBRE}: arranca`);
  const c = require('../cierresMensuales');
  const ultimo = c.mesAnterior();
  const [y, m] = ultimo.split('-').map(Number);
  const antes = new Date(Date.UTC(y, m - 2, 1)).toISOString().slice(0, 7);
  const relleno = await c.rellenar({ desde: '2025-01', hasta: antes });
  let ok = 0, fallas = 0;
  for (const b of await c.negociosActivos()) {
    try { await c.cerrarNegocio(b, ultimo); ok++; }
    catch (e) { fallas++; console.error(`[tarea-unica] ${NOMBRE} ${b.id}:`, e.message); }
  }
  const detalle = { relleno, cierre: { mes: ultimo, ok, fallas } };
  await pool.query('UPDATE lz_tareas_unicas SET fin_at = NOW(), detalle = $2 WHERE nombre = $1', [NOMBRE, JSON.stringify(detalle)]);
  console.log(`[tarea-unica] ${NOMBRE}: listo`, JSON.stringify(detalle));
}

function programar() {
  // Después del arranque y de las otras tareas únicas, sin frenarlo.
  setTimeout(() => { correr().catch((e) => console.error(`[tarea-unica] ${NOMBRE}:`, e?.message || e)); }, 150_000).unref?.();
}

module.exports = { programar, correr };
