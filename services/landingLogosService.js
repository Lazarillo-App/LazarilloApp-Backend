// services/landingLogosService.js
// Logos de la banda «Ya lo usan» de la landing (Diego 07/12/2026).
// - Todo negocio que carga su logo aparece solo en el Panel super › «Logos de la home», como pendiente.
// - Diego lo aprueba u oculta ahí; en producción la landing muestra solo los aprobados.
// - El backend de testing tiene LANDING_LOGOS_TODOS=1 y muestra todos los que tienen logo, menos los ocultos.
// - El logo se pasa a un solo tono gris con transformaciones de Cloudinary (sin costo extra).
// - Un negocio pausado (paused_at) sale solo de la landing.
'use strict';

const pool = require('../config/db');

const GRIS = 'c8d0dc'; // mismo gris que los logos armados a mano de la landing
const ESTADOS = ['pendiente', 'aprobado', 'oculto'];

/** URL del logo en gris: saca el fondo liso, recorta, pinta de un solo tono y achica. */
function urlGris(url) {
  const u = String(url || '');
  if (!u.includes('res.cloudinary.com/') || !u.includes('/image/upload/')) return u || null;
  return u.replace('/image/upload/', `/image/upload/e_make_transparent:20/e_trim/e_colorize:100,co_rgb:${GRIS}/h_120/f_png/`);
}

const LOGO_SQL = `NULLIF(COALESCE(b.props->'branding'->>'logo_url', b.brand_logo_url), '')`;

function fila(r) {
  const landing = r.landing || {};
  return {
    id: Number(r.id),
    negocio: r.name,
    nombre: landing.nombre || r.name,
    estado: ESTADOS.includes(landing.estado) ? landing.estado : 'pendiente',
    pausado: !!r.paused_at,
    logo: r.logo,
    logo_gris: urlGris(r.logo),
    cambiado_at: landing.at || null,
  };
}

/** Para la landing (sin sesión). Solo nombre y logo gris: nada más del negocio sale de acá. */
async function listarPublico() {
  const todos = process.env.LANDING_LOGOS_TODOS === '1';
  const { rows } = await pool.query(
    `SELECT b.id, b.name, b.paused_at, b.props->'landing' AS landing, ${LOGO_SQL} AS logo
       FROM app_businesses b
      WHERE ${LOGO_SQL} IS NOT NULL OR b.paused_at IS NOT NULL OR b.props->'landing'->>'estado' = 'oculto'
      ORDER BY b.id`);
  const filas = rows.map(fila);
  const logos = filas
    .filter((f) => f.logo && !f.pausado && f.estado !== 'oculto' && (todos || f.estado === 'aprobado'))
    .map((f) => ({ id: f.id, nombre: f.nombre, logo: f.logo_gris }));
  // Los logos fijos de la landing se esconden si su negocio quedó pausado u oculto.
  const ocultos = filas.filter((f) => f.pausado || f.estado === 'oculto').map((f) => f.id);
  return { logos, ocultos, todos };
}

/** Para el Panel super: todos los negocios con logo, con su estado. */
async function listarSuper() {
  const { rows } = await pool.query(
    `SELECT b.id, b.name, b.paused_at, b.props->'landing' AS landing, ${LOGO_SQL} AS logo
       FROM app_businesses b
      WHERE ${LOGO_SQL} IS NOT NULL
      ORDER BY b.id DESC`);
  return { logos: rows.map(fila) };
}

/** Aprobar / ocultar / volver a pendiente, y el nombre que se ve debajo del logo. */
async function cambiar(id, { estado, nombre } = {}, actorId = null) {
  const bid = Number(id);
  if (!bid) return { error: 'negocio_invalido' };
  if (estado !== undefined && !ESTADOS.includes(estado)) return { error: 'estado_invalido' };
  const { rows: prev } = await pool.query(
    `SELECT b.id, b.name, b.paused_at, b.props->'landing' AS landing, ${LOGO_SQL} AS logo FROM app_businesses b WHERE b.id = $1`, [bid]);
  if (!prev[0]) return { status: 404, error: 'no_encontrado' };
  const antes = fila(prev[0]);
  const landing = { ...(prev[0].landing || {}) };
  if (estado !== undefined) landing.estado = estado;
  if (nombre !== undefined) {
    const n = String(nombre || '').replace(/\s+/g, ' ').trim().slice(0, 60);
    if (n && n !== prev[0].name) landing.nombre = n; else delete landing.nombre;
  }
  landing.at = new Date().toISOString();
  landing.por = Number(actorId) || null;
  const { rows } = await pool.query(
    `UPDATE app_businesses b SET props = jsonb_set(COALESCE(b.props, '{}'::jsonb), '{landing}', $2::jsonb, true)
      WHERE b.id = $1
      RETURNING b.id, b.name, b.paused_at, b.props->'landing' AS landing, ${LOGO_SQL} AS logo`,
    [bid, JSON.stringify(landing)]);
  return { logo: fila(rows[0]), antes };
}

module.exports = { listarPublico, listarSuper, cambiar, urlGris };
