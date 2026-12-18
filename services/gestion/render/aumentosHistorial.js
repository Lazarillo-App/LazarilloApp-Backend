// Detección de aumentos de la carta con el HISTORIAL DE PRECIOS (Diego 17/12/2026).
// Antes se miraba el precio promedio cobrado por día (informe 12), que mezcla listas de precios
// (salón, mostrador, socios) y descuentos: el 7/12 marcó en Comercio un aumento de ~3% que no existió.
// Ahora se mira el precio de cada producto (articulo_precio_historial: la carga hacia atrás con las
// ventas y, desde el 18/12/2026, cada cambio de precio que se guarda). Las ventas solo se usan para
// pesar cada artículo (lo vendido en las 8 semanas anteriores) y para saber qué artículos cuentan.
// Mismas reglas de marca que antes (services/gestion/dashboard/aumentos.js: detectarSemanas).
'use strict';

const pool = require('../../../config/db');
const { consultaRender, identRender } = require('./db');
const { detectarSemanas, dias, grupoDeRubro } = require('../dashboard/aumentos');
const { ventanasDesdeHistorial, medirDesdeHistorial, sumarDias } = require('../../historialPrecios/calculo');

const T12 = 'i12_ventas_por_articulo_ranking_detallado_por_dia_';
const DIAS_ATRAS = 400;

const lunes = (f) => {
  const d = new Date(`${f}T00:00:00Z`);
  return sumarDias(f, -((d.getUTCDay() + 6) % 7));
};

/** Importe vendido por artículo y semana (lunes) en un pdv, de las tablas anuales del informe 12. */
async function ventasSemanales(esquema, pdv, desde) {
  const ts = await consultaRender(
    `SELECT table_name AS t FROM information_schema.tables WHERE table_schema = $1 AND table_name LIKE $2`,
    [esquema, `${T12}%`]);
  const tablas = ts.map((x) => x.t).filter((t) => /\d{4}$/.test(t) && Number(t.slice(-4)) >= Number(desde.slice(0, 4)));
  if (!tablas.length) return [];
  const sel = (t) => `SELECT codigo::text AS c, fecha::text::date AS f, NULLIF(importe::text, '')::numeric AS i
                        FROM ${identRender(esquema)}.${identRender(t)} WHERE pdv = $1`;
  return consultaRender(`
    SELECT c, date_trunc('week', f)::date::text AS w, SUM(i)::float8 AS i
      FROM (${tablas.map(sel).join(' UNION ALL ')}) t
     WHERE f >= $2::date AND i > 0 AND c ~ '^[0-9]+$'
     GROUP BY 1, 2`, [pdv, desde]);
}

async function rubros(esquema) {
  const filas = await consultaRender(
    `SELECT DISTINCT ON (codigo) codigo::text AS c, rubro FROM ${identRender(esquema)}.${identRender('m6_listado_de_articulos')} ORDER BY codigo`);
  return new Map(filas.map((r) => [String(r.c), r.rubro]));
}

/** Arma los artículos de un lugar (negocio + pdv) para las cuentas de calculo.js. */
async function articulosDelLugar(o, hoy) {
  const { rows: [rec] } = await pool.query(
    `SELECT hasta::text AS hasta, detalle FROM articulo_precio_reconstruccion WHERE business_id = $1`, [o.business_id]);
  if (!rec) return null; // sin la carga hacia atrás no hay con qué comparar
  const analizados = new Set((rec.detalle?.analizados || []).map(String));
  const desde = sumarDias(hoy, -DIAS_ATRAS - 70);
  const [ventas, rub, precios, hist] = await Promise.all([
    ventasSemanales(o.esquema, o.pdv, desde),
    rubros(o.esquema).catch(() => new Map()),
    pool.query('SELECT articulo_id::text AS c, precio::float8 AS precio FROM maxi_articles WHERE business_id = $1 AND precio > 0', [o.business_id]),
    pool.query(`SELECT articulo_id::text AS c, fecha::text AS fecha, precio_anterior::float8 AS precio_anterior,
                       precio_nuevo::float8 AS precio_nuevo
                  FROM articulo_precio_historial WHERE business_id = $1 AND fuente = 'maxi'
                 ORDER BY articulo_id, fecha, id`, [o.business_id]),
  ]);
  const actual = new Map(precios.rows.map((r) => [r.c, Number(r.precio)]));
  const historial = new Map();
  for (const h of hist.rows) {
    if (!historial.has(h.c)) historial.set(h.c, []);
    historial.get(h.c).push(h);
  }
  const semanal = new Map();
  for (const v of ventas) {
    if (!semanal.has(v.c)) semanal.set(v.c, new Map());
    semanal.get(v.c).set(v.w, Number(v.i));
  }
  const articulos = [];
  for (const [c, porSemana] of semanal) {
    if (!actual.has(c)) continue;
    articulos.push({
      codigo: c,
      grupo: grupoDeRubro(rub.get(c)),
      historial: historial.get(c) || [],
      actual: actual.get(c),
      peso: (w) => { let s = 0; for (let k = 1; k <= 8; k++) s += porSemana.get(sumarDias(w, -7 * k)) || 0; return s; },
      // Antes de la carga hacia atrás solo cuentan los artículos que se pudieron reconstruir; desde ahí,
      // todos (cada cambio queda anotado al guardarlo).
      cubierto: (w) => w >= rec.hasta || analizados.has(c),
    });
  }
  // Semanas candidatas: las que tienen cambios de precio y la anterior a cada una.
  const limite = sumarDias(hoy, -DIAS_ATRAS);
  const semanas = new Set();
  for (const h of hist.rows) {
    if (h.fecha < limite || h.fecha > hoy) continue;
    const w = lunes(h.fecha);
    semanas.add(w); semanas.add(sumarDias(w, -7));
  }
  return { articulos, semanas: [...semanas].sort() };
}

/**
 * Por lugar, las fechas detectadas y qué se anotaría/anotó. Con dryRun no escribe nada.
 * Al escribir: no vuelve a agregar un aumento que se sacó a mano (descartado), no toca los cargados a
 * mano salvo para completar un % vacío, y de los detectados solo actualiza los provisorios.
 */
async function detectarAumentosHistorial({ hoy = new Date(Date.now() - 3 * 3600 * 1000).toISOString().slice(0, 10), dryRun = false, businessId = null } = {}) {
  const { rows: origenes } = await pool.query(
    `SELECT esquema, pdv, business_id::int AS business_id, branch_id FROM gestion_render_origenes
      WHERE activo AND ($1::int IS NULL OR business_id = $1) ORDER BY id`, [businessId]);
  const out = [];
  for (const o of origenes) {
    const lugar = { pdv: o.pdv, businessId: o.business_id, branchId: o.branch_id == null ? null : Number(o.branch_id) };
    const datos = await articulosDelLugar(o, hoy);
    if (!datos) { out.push({ ...lugar, sinHistorial: true, detectados: [], nuevos: [] }); continue; }
    const { ventanas, subenSemanal } = ventanasDesdeHistorial(datos.semanas, datos.articulos);
    const fechas = detectarSemanas(ventanas, subenSemanal);
    const medidos = [];
    const nuevos = [];
    for (const f of fechas) {
      const { pct, detalle } = medirDesdeHistorial(f, datos.articulos);
      const provisorio = dias(f, hoy) < 7; // los precios de la semana del aumento todavía pueden cambiar
      medidos.push({ fecha: f, pct, detalle, provisorio });
      if (dryRun) continue;
      const det = JSON.stringify({ ...detalle, fuente: 'historial' });
      const { rows: cerca } = await pool.query(
        `SELECT fecha::text AS fecha, descartado, origen, provisorio, pct FROM gestion_aumentos_precio
          WHERE business_id = $1 AND branch_id IS NOT DISTINCT FROM $2 AND ABS(fecha - $3::date) <= 7
          ORDER BY ABS(fecha - $3::date)`,
        [lugar.businessId, lugar.branchId, f]);
      if (cerca.some((c) => c.descartado)) continue; // lo sacaron a mano: no se vuelve a agregar
      if (cerca.length) {
        await pool.query(
          `UPDATE gestion_aumentos_precio SET pct = $4, detalle = $5::jsonb, provisorio = $6
            WHERE business_id = $1 AND branch_id IS NOT DISTINCT FROM $2 AND fecha = $3::date
              AND ((origen = 'detectado' AND provisorio) OR pct IS NULL)`,
          [lugar.businessId, lugar.branchId, cerca[0].fecha, pct, det, provisorio]);
      } else {
        const r = await pool.query(
          `INSERT INTO gestion_aumentos_precio (business_id, branch_id, fecha, origen, pct, detalle, provisorio)
           VALUES ($1, $2, $3::date, 'detectado', $4, $5::jsonb, $6) ON CONFLICT DO NOTHING`,
          [lugar.businessId, lugar.branchId, f, pct, det, provisorio]);
        if (r.rowCount) nuevos.push(f);
      }
    }
    out.push({
      ...lugar, detectados: fechas, nuevos, medidos,
      ...(dryRun ? { ventanas: ventanas.filter((v) => v.n >= 5).sort((a, b) => (a.semana < b.semana ? -1 : 1)) } : {}),
    });
  }
  return out;
}

// Una vez por día. Antes completa la carga hacia atrás de los negocios que falten.
let ultimoDia = null;
async function detectarAumentosDelDia() {
  const hoy = new Date(Date.now() - 3 * 3600 * 1000).toISOString().slice(0, 10);
  if (ultimoDia === hoy) return null;
  ultimoDia = hoy;
  try {
    await require('../../historialPrecios/reconstruccion').reconstruirPendientes();
    const r = await detectarAumentosHistorial({ hoy });
    const conNuevos = r.filter((x) => x.nuevos.length);
    console.log(`[gestion] aumentos (historial): ${r.length} lugares${conNuevos.length ? `, nuevos ${JSON.stringify(conNuevos.map((x) => ({ pdv: x.pdv, nuevos: x.nuevos })))}` : ', sin nuevos'}`);
    return r;
  } catch (e) {
    ultimoDia = null;
    console.error('[gestion] aumentos (historial)', e.message);
    return null;
  }
}

module.exports = { detectarAumentosHistorial, detectarAumentosDelDia, lunes };
