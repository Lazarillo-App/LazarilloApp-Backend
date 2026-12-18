// Detección de aumentos de la carta con el HISTORIAL DE PRECIOS (Diego 17/12/2026).
// Antes se miraba el precio promedio cobrado por día (informe 12), que mezcla listas de precios
// (salón, mostrador, socios) y descuentos: el 7/12 marcó en Comercio un aumento de ~3% que no existió.
// Ahora se mira el precio de cada producto (articulo_precio_historial: la carga hacia atrás con las
// ventas y, desde el 18/12/2026, cada cambio de precio que se guarda). Las ventas solo se usan para
// pesar cada artículo (lo vendido en las 8 semanas anteriores) y para saber qué artículos cuentan.
// Los aumentos se arman semana por semana (calculo.js: aumentosPorSemana).
//
// 18/12/2026 (Diego: «corregime todos los avisos porque quizás no sea el único que esté mal»): los
// avisos ya anotados se ponen de acuerdo con el historial (reconciliar). Uno detectado que cae dentro
// de un aumento queda (se le corrige el %); uno que no coincide con ningún aumento se descarta (como el
// botón de borrar: no se pierde y se puede volver a anotar); el aumento que falta se agrega. Los cargados
// a mano y los descartados a mano no se tocan, y un aumento cerca de ellos no se agrega. Tampoco se
// tocan las primeras 8 semanas del historial de cada negocio (todavía no se ve bien qué precio había).
'use strict';

const pool = require('../../../config/db');
const { consultaRender, identRender } = require('./db');
const { grupoDeRubro } = require('../dashboard/aumentos');
const { aumentosPorSemana, sumarDias } = require('../../historialPrecios/calculo');
const { planificar } = require('./aumentosPlan');

const T12 = 'i12_ventas_por_articulo_ranking_detallado_por_dia_';
const DIAS_ATRAS = 400;       // la detección de todos los días mira este tramo
const DIAS_VENTANA = 70;      // y corrige los avisos de este tramo para atrás
const PROTEGIDO = 56;         // días del comienzo del historial que no se juzgan
const VERSION_CORRECCION = 1;
const LOCK = 7_310_210;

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
async function articulosDelLugar(o, hoy, { completo = false } = {}) {
  const { rows: [rec] } = await pool.query(
    `SELECT hasta::text AS hasta, detalle FROM articulo_precio_reconstruccion WHERE business_id = $1`, [o.business_id]);
  if (!rec) return null; // sin la carga hacia atrás no hay con qué comparar
  const { rows: hist } = await pool.query(
    `SELECT articulo_id::text AS c, fecha::text AS fecha, precio_anterior::float8 AS precio_anterior,
            precio_nuevo::float8 AS precio_nuevo
       FROM articulo_precio_historial WHERE business_id = $1 AND fuente = 'maxi'
      ORDER BY articulo_id, fecha, id`, [o.business_id]);
  if (!hist.length) return null;
  const inicio = hist.reduce((m, h) => (h.fecha < m ? h.fecha : m), hist[0].fecha);
  const limite = completo ? inicio : sumarDias(hoy, -DIAS_ATRAS);
  const analizados = new Set((rec.detalle?.analizados || []).map(String));
  const [ventas, rub, precios] = await Promise.all([
    ventasSemanales(o.esquema, o.pdv, sumarDias(limite, -70)),
    rubros(o.esquema).catch(() => new Map()),
    pool.query('SELECT articulo_id::text AS c, precio::float8 AS precio FROM maxi_articles WHERE business_id = $1 AND precio > 0', [o.business_id]),
  ]);
  const actual = new Map(precios.rows.map((r) => [r.c, Number(r.precio)]));
  const historial = new Map();
  for (const h of hist) {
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
  const semanas = [...new Set(hist.filter((h) => h.fecha >= limite && h.fecha <= hoy).map((h) => lunes(h.fecha)))].sort();
  return { articulos, semanas, protegido: sumarDias(inicio, PROTEGIDO) };
}

const comoObjeto = (d) => {
  let x = d;
  if (typeof x === 'string') { try { x = JSON.parse(x); } catch { x = null; } }
  return x && typeof x === 'object' && !Array.isArray(x) ? x : {};
};

/** Aplica las acciones de planificar en gestion_aumentos_precio. */
async function aplicar(cliente, lugar, acciones, hoy) {
  for (const a of acciones) {
    const corregido = { el: hoy };
    if (a.accion === 'corrige') {
      const { rows: [f] } = await cliente.query('SELECT detalle FROM gestion_aumentos_precio WHERE id = $1', [a.id]);
      const det = { ...a.detalle, fuente: 'historial', desde: a.desde, hasta: a.hasta, cambios: a.cambios,
        corregido: { ...corregido, antes: { fecha: a.antes.fecha, pct: a.antes.pct, provisorio: a.antes.provisorio, detalle: comoObjeto(f?.detalle) } } };
      await cliente.query(
        `UPDATE gestion_aumentos_precio SET fecha = $2::date, pct = $3, provisorio = $4, detalle = $5::jsonb
          WHERE id = $1 AND origen = 'detectado' AND NOT descartado`,
        [a.id, a.fecha, a.pct, a.provisorio, JSON.stringify(det)]);
    } else if (a.accion === 'descarta') {
      const { rows: [f] } = await cliente.query('SELECT detalle FROM gestion_aumentos_precio WHERE id = $1', [a.id]);
      const det = { ...comoObjeto(f?.detalle), corregido: { ...corregido, motivo: a.motivo } };
      await cliente.query(
        `UPDATE gestion_aumentos_precio SET descartado = true, detalle = $2::jsonb
          WHERE id = $1 AND origen = 'detectado' AND NOT descartado`,
        [a.id, JSON.stringify(det)]);
    } else if (a.accion === 'agrega') {
      const det = { ...a.detalle, fuente: 'historial', desde: a.desde, hasta: a.hasta, cambios: a.cambios };
      const r = await cliente.query(
        `INSERT INTO gestion_aumentos_precio (business_id, branch_id, fecha, origen, pct, detalle, provisorio)
         VALUES ($1, $2, $3::date, 'detectado', $4, $5::jsonb, $6) ON CONFLICT DO NOTHING RETURNING id`,
        [lugar.businessId, lugar.branchId, a.fecha, a.pct, JSON.stringify(det), a.provisorio]);
      a.id = r.rows[0]?.id ?? null;
    }
  }
}

/**
 * Por lugar, los aumentos del historial y qué se cambió (o cambiaría, con dryRun) en los avisos.
 * completo: corrige todos los avisos desde el comienzo del historial; si no, los de las últimas 10 semanas.
 */
async function detectarAumentosHistorial({ hoy = new Date(Date.now() - 3 * 3600 * 1000).toISOString().slice(0, 10), dryRun = false, businessId = null, completo = false, soloPendientes = false } = {}) {
  const { rows: origenes } = await pool.query(
    `SELECT o.esquema, o.pdv, o.business_id::int AS business_id, o.branch_id FROM gestion_render_origenes o
      WHERE o.activo AND ($1::int IS NULL OR o.business_id = $1)
        AND (NOT $2 OR NOT EXISTS (SELECT 1 FROM gestion_aumentos_correccion c
                                    WHERE c.business_id = o.business_id AND c.branch_id IS NOT DISTINCT FROM o.branch_id
                                      AND c.version >= $3))
      ORDER BY o.id`, [businessId, soloPendientes, VERSION_CORRECCION]);
  const out = [];
  for (const o of origenes) {
    const lugar = { pdv: o.pdv, businessId: o.business_id, branchId: o.branch_id == null ? null : Number(o.branch_id) };
    const datos = await articulosDelLugar(o, hoy, { completo });
    if (!datos) { out.push({ ...lugar, sinHistorial: true, eventos: [], acciones: [] }); continue; }
    const eventos = aumentosPorSemana(datos.semanas, datos.articulos);
    const cliente = await pool.connect();
    try {
      await cliente.query('BEGIN');
      const { rows: filas } = await cliente.query(
        `SELECT id, fecha::text AS fecha, origen, pct::float8 AS pct, provisorio, descartado, detalle FROM gestion_aumentos_precio
          WHERE business_id = $1 AND branch_id IS NOT DISTINCT FROM $2 ORDER BY fecha FOR UPDATE`,
        [lugar.businessId, lugar.branchId]);
      const desde = completo ? datos.protegido : sumarDias(hoy, -DIAS_VENTANA);
      const acciones = planificar(eventos, filas, { desde, protegido: datos.protegido, hoy });
      if (!dryRun) {
        await aplicar(cliente, lugar, acciones, hoy);
        if (completo) {
          await cliente.query(
            `INSERT INTO gestion_aumentos_correccion (business_id, branch_id, version, cambios)
             VALUES ($1, $2, $3, $4::jsonb)
             ON CONFLICT (business_id, branch_id) DO UPDATE SET version = EXCLUDED.version, hecho_en = now(), cambios = EXCLUDED.cambios`,
            [lugar.businessId, lugar.branchId, VERSION_CORRECCION, JSON.stringify(acciones.filter((a) => a.accion !== 'queda'))]);
        }
      }
      await cliente.query(dryRun ? 'ROLLBACK' : 'COMMIT');
      out.push({ ...lugar, eventos, acciones });
    } catch (e) {
      await cliente.query('ROLLBACK').catch(() => {});
      throw e;
    } finally {
      cliente.release();
    }
  }
  return out;
}

const resumenAcciones = (acciones) => acciones.filter((a) => a.accion !== 'queda')
  .map((a) => `${a.accion} ${a.antes?.fecha && a.antes.fecha !== a.fecha ? `${a.antes.fecha}→` : ''}${a.fecha}${a.pct != null ? ` ${(a.pct * 100).toFixed(1)}%` : ''}`);

/** Una sola vez por lugar (y por versión): corrige todos los avisos con el historial. */
async function corregirAvisos() {
  const cliente = await pool.connect();
  let conLock = false;
  try {
    const { rows: [l] } = await cliente.query('SELECT pg_try_advisory_lock($1) AS ok', [LOCK]);
    conLock = l.ok;
    if (!conLock) return [];
    const r = await detectarAumentosHistorial({ completo: true, soloPendientes: true });
    for (const x of r) {
      if (x.sinHistorial) continue;
      console.log(`[aumentos] corrección ${x.pdv} (negocio ${x.businessId}): ${resumenAcciones(x.acciones).join(', ') || 'sin cambios'}`);
    }
    return r;
  } finally {
    if (conLock) await cliente.query('SELECT pg_advisory_unlock($1)', [LOCK]).catch(() => {});
    cliente.release();
  }
}

// Una vez por día. Antes completa la carga hacia atrás de los negocios que falten.
let ultimoDia = null;
async function detectarAumentosDelDia() {
  const hoy = new Date(Date.now() - 3 * 3600 * 1000).toISOString().slice(0, 10);
  if (ultimoDia === hoy) return null;
  ultimoDia = hoy;
  try {
    await require('../../historialPrecios/reconstruccion').reconstruirPendientes();
    await corregirAvisos();
    const r = await detectarAumentosHistorial({ hoy });
    const cambios = r.map((x) => ({ pdv: x.pdv, cambios: resumenAcciones(x.acciones || []) })).filter((x) => x.cambios.length);
    console.log(`[gestion] aumentos (historial): ${r.length} lugares${cambios.length ? `, ${JSON.stringify(cambios)}` : ', sin cambios'}`);
    return r;
  } catch (e) {
    ultimoDia = null;
    console.error('[gestion] aumentos (historial)', e.message);
    return null;
  }
}

function programar() {
  // Después de la carga hacia atrás (reconstruccion.programar corre a los 90 s del arranque).
  setTimeout(async () => {
    try {
      await require('../../historialPrecios/reconstruccion').reconstruirPendientes();
      await corregirAvisos();
      // Lo que muestra la Canasta de cada lugar, en el log (solo lee).
      const { rows: lugares } = await pool.query(
        `SELECT DISTINCT o.business_id::int AS b, o.branch_id FROM gestion_render_origenes o
          WHERE o.activo AND EXISTS (SELECT 1 FROM articulo_precio_reconstruccion r WHERE r.business_id = o.business_id)`);
      for (const l of lugares) {
        await require('./canastaLog').registrar(l.b, l.branch_id == null ? null : Number(l.branch_id))
          .catch((e) => console.error(`[aumentos] canasta negocio ${l.b}`, e?.message || e));
      }
    } catch (e) {
      console.error('[aumentos] corrección', e?.message || e);
    }
  }, 150_000).unref?.();
}

module.exports = { detectarAumentosHistorial, detectarAumentosDelDia, corregirAvisos, planificar, programar, lunes, VERSION_CORRECCION };
