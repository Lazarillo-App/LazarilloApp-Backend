// services/historialAtras.js — Historial hacia atrás de los POS conectados (usuaria 02/12/2026).
// Al conectar, cada conector trae los últimos meses (rápido, para ver algo enseguida). Después, cada
// noche, este módulo sigue HACIA ATRÁS de a tramos con lo que sobra del cupo de la API, sin saturarla:
//   · cada conector da «traer este tramo» (desde, hasta) → cuántos datos encontró;
//   · se avanza hasta `maxTramos` por noche, o hasta que el conector avise que se terminó el cupo;
//   · cuando `VACIOS_FIN` tramos seguidos vienen vacíos (o se llega al piso), el historial queda completo.
// Volver a traer un tramo es seguro: los conectores reemplazan el rango entero.
'use strict';
const pool = require('../config/db');

const PISO = '2015-01-01';  // nunca más atrás que esto
const VACIOS_FIN = 3;       // 3 tramos (≈3 meses) seguidos sin nada: no hay más historia

function sumarDias(dia, n) {
  const d = new Date(`${dia}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}
const iso = (v) => (v instanceof Date ? v.toISOString().slice(0, 10) : v ? String(v).slice(0, 10) : null);

async function leer(source, bid) {
  const { rows } = await pool.query('SELECT * FROM integraciones_historial WHERE source = $1 AND business_id = $2', [source, bid]);
  const r = rows[0];
  return r ? { desde: iso(r.desde), completo: r.completo, vacios: r.vacios, tramos_n: r.tramos_n, ultimo_error: r.ultimo_error, updated_at: r.updated_at } : null;
}

/** Estado para mostrar en Conexiones: { desde, completo } o null si todavía no empezó. */
async function estado(source, bid) { return leer(source, Number(bid)); }

/**
 * Avanza el historial hacia atrás.
 * @param {object} o
 * @param {string} o.source        'cucina' | 'fudo' | …
 * @param {number} o.bid           negocio
 * @param {string} o.inicio        lo más viejo que trajo la primera conexión (YYYY-MM-DD), si no hay fila todavía
 * @param {number} [o.largo=31]    días por tramo
 * @param {number} [o.maxTramos=6] tramos por noche como mucho
 * @param {Function} o.traerTramo  async (desde, hasta) → número de datos encontrados (ventas, filas…)
 * @param {Function} [o.esSinCupo] (error) → true si el error es «se terminó el cupo» (se corta sin marcar error)
 */
async function avanzar({ source, bid, inicio, largo = 31, maxTramos = 6, traerTramo, esSinCupo = () => false }) {
  bid = Number(bid);
  let st = await leer(source, bid);
  if (!st) {
    if (!inicio) return { ok: false, motivo: 'sin_inicio' };
    await pool.query(
      `INSERT INTO integraciones_historial (source, business_id, desde) VALUES ($1, $2, $3::date) ON CONFLICT (source, business_id) DO NOTHING`,
      [source, bid, inicio]);
    st = await leer(source, bid);
  }
  if (st.completo) return { ok: true, completo: true, desde: st.desde, tramos: 0 };

  let { desde, vacios } = st;
  let hechos = 0;
  let datos = 0;
  let cortado = null;
  while (hechos < maxTramos) {
    const hasta = sumarDias(desde, -1);
    if (hasta < PISO) { vacios = VACIOS_FIN; break; }
    const a = sumarDias(desde, -largo) < PISO ? PISO : sumarDias(desde, -largo);
    let n;
    try {
      n = Number(await traerTramo(a, hasta)) || 0;
    } catch (e) {
      if (esSinCupo(e)) { cortado = 'sin_cupo'; break; }
      await pool.query(`UPDATE integraciones_historial SET ultimo_error = $3, updated_at = now() WHERE source = $1 AND business_id = $2`,
        [source, bid, String(e.message || e).slice(0, 300)]);
      console.error(`[historial] ${source} negocio ${bid} ${a}..${hasta}:`, e.message);
      return { ok: false, error: e.message, desde, tramos: hechos };
    }
    hechos++;
    datos += n;
    vacios = n > 0 ? 0 : vacios + 1;
    desde = a;
    await pool.query(
      `UPDATE integraciones_historial SET desde = $3::date, vacios = $4, tramos_n = tramos_n + 1, ultimo_error = NULL, updated_at = now()
        WHERE source = $1 AND business_id = $2`, [source, bid, desde, vacios]);
    if (vacios >= VACIOS_FIN) break;
  }
  const completo = vacios >= VACIOS_FIN;
  if (completo) {
    await pool.query(`UPDATE integraciones_historial SET completo = TRUE, updated_at = now() WHERE source = $1 AND business_id = $2`, [source, bid]);
  }
  console.log(`[historial] ${source} negocio ${bid}: ${hechos} tramo(s), ${datos} dato(s), desde ${desde}${completo ? ' · completo' : ''}${cortado ? ` · ${cortado}` : ''}`);
  return { ok: true, desde, tramos: hechos, datos, completo, cortado };
}

/** Al desconectar: el historial vuelve a empezar si se conecta de nuevo. */
async function borrar(source, bid) {
  await pool.query('DELETE FROM integraciones_historial WHERE source = $1 AND business_id = $2', [source, Number(bid)]);
}

module.exports = { avanzar, estado, borrar, _sumarDias: sumarDias, PISO, VACIOS_FIN };
