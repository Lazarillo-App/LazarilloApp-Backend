// services/cierresMensuales.js
//
// Cierres mensuales (Diego 15/12/2026, pendiente #229): «debería guardarlo, el food, el mix y el de
// personal». Cada mes cerrado queda grabado por negocio y sucursal (tabla cierres_mensuales,
// migración 197) con los MISMOS números que muestra la app:
//
//   · Food cost por compras y teórico (mix) del KPI General y de cada sub-KPI, tal como los configura
//     el usuario en Artículos. No se reimplementa nada: se llaman los mismos endpoints que usa la
//     pantalla (árbol de artículos, agrupaciones, costos de receta, ventas por mes, compras por mes con
//     sus ajustes) y la misma lógica pura de KpiFoodCost.jsx (copiada abajo, marcada como espejo).
//   · Ventas, tickets, cubiertos y gasto por rubro del Balance (obtenerAnual, el del Panel); el
//     personal es el rubro 3 («Gastos en personal», RUBRO_GASTOS_EN_PERSONAL_CODIGO).
//
// Los datos son vivos (Diego 15/12/2026): una compra, un sueldo o una venta se pueden corregir incluso
// varios meses después. Por eso NADA queda congelado salvo lo que no se puede reconstruir:
//   · detalle.costoUnit — el costo de receta de cada artículo al cerrar el mes. Se toma UNA vez (el
//     primer día del mes siguiente) y no se pisa nunca. El teórico de cualquier mes se recalcula con las
//     unidades de hoy × esos costos: si se corrige una venta, el teórico acompaña.
//   · al_cierre — los números tal como se vieron el día del cierre, solo para mostrar «cambió desde el
//     cierre» (nunca se usan como dato vigente).
// Todo lo demás (ventas, compras, personal, rubros) se recalcula con los datos de hoy: todos los días los
// últimos 3 meses cerrados y los domingos toda la historia. El relleno hacia atrás (origen 'relleno') no
// tiene costos guardados, así que no tiene teórico: con el costo de hoy daría un número que nunca existió.
'use strict';

const pool = require('../config/db');


// ───────────────────────── espejo de KpiFoodCost.jsx (lógica pura) ─────────────────────────
// Si cambia allá, cambia acá: src/componentes/KpiFoodCost.jsx (resolver, itemsDe, foodCost, foodCostTeorico).
function resolver(items, regla) {
  const g = regla?.grupos ?? [];
  const x = new Set(regla?.excluidos ?? []);
  const e = new Set(regla?.sueltos ?? []);
  return items.filter((it) => {
    const enGrupo = g.some((s) => it[s.nivel] === s.clave);
    return enGrupo ? !x.has(it.id) : e.has(it.id);
  });
}
function itemsDe(items, kpis, idKpi, lado) {
  const kpi = kpis.find((k) => k.id === idKpi);
  if (!kpi) return [];
  const propios = resolver(items, kpi[lado]);
  if (kpi.general) return propios;
  const general = kpis.find((k) => k.general);
  if (!general) return propios;
  const universo = new Set(resolver(items, general[lado]).map((i) => i.id));
  return propios.filter((i) => universo.has(i.id));
}
const sumar = (items) => items.reduce((t, i) => t + i.importe, 0);
function foodCostTeorico(ventas, kpis, idKpi) {
  const items = itemsDe(ventas, kpis, idKpi, 'ventas');
  if (!items.some((i) => i.costoTeo != null)) return null;
  let consumo = 0, ventasConCosto = 0, total = 0;
  for (const i of items) {
    total += i.importe;
    if (i.costoTeo > 0) { consumo += i.costoTeo; ventasConCosto += i.importe; }
  }
  if (!(ventasConCosto > 0)) return null;
  return { consumo, ventasConCosto, pct: (consumo / ventasConCosto) * 100, cobertura: total > 0 ? (ventasConCosto / total) * 100 : 0 };
}
function foodCost(ventas, compras, kpis, idKpi) {
  const v = sumar(itemsDe(ventas, kpis, idKpi, 'ventas'));
  const c = sumar(itemsDe(compras, kpis, idKpi, 'compras'));
  return { ventas: v, compras: c, pct: v ? (c / v) * 100 : 0, teorico: foodCostTeorico(ventas, kpis, idKpi) };
}

// ───────────────────────── llamar a los mismos endpoints que la pantalla ─────────────────────────
// Un req/res mínimo para ejecutar el handler tal cual (sin usuario = sin recorte por sector).
function llamar(handler, { businessId, params = {}, query = {}, business }) {
  return new Promise((resolve, reject) => {
    const headers = { 'x-business-id': String(businessId) };
    const req = {
      params: { id: String(businessId), businessId: String(businessId), ...params },
      query, headers, business, user: null, businessId,
      header: (n) => headers[String(n).toLowerCase()],
    };
    let status = 200;
    const res = {
      status(n) { status = n; return res; },
      json(d) { if (status >= 400) reject(new Error(`${handler.name || 'handler'} ${status}: ${JSON.stringify(d).slice(0, 200)}`)); else resolve(d); return res; },
      set() { return res; }, setHeader() { return res; },
    };
    Promise.resolve(handler(req, res, (e) => reject(e || new Error('next sin error')))).catch(reject);
  });
}

const artId = (a) => {
  const n = Number(a?.article_id ?? a?.articulo_id ?? a?.articuloId ?? a?.id);
  return Number.isFinite(n) && n !== 0 ? n : null;
};
const norm = (s) => String(s || '').trim().toLowerCase();
const esEspecial = (g) => ['todo', 'sin agrupacion', 'sin agrupación', 'sin agrupar', 'sin grupo', 'discontinuados', 'descontinuados', 'top 20'].includes(norm(g?.nombre));

// Lo que no depende del mes: árbol, agrupación de cada artículo y costo unitario de HOY (espejo de
// useFoodCostKpi.js: agrupacionDe y costoUnit).
async function catalogo(business) {
  const businessId = Number(business.id);
  const sync = require('../controllers/syncController');
  const agr = require('../controllers/agrupacionesController');
  const precios = require('../controllers/articlePriceConfigController');
  const [treeRes, agrRes, costosRes] = await Promise.all([
    llamar(sync.listArticlesTreeFromDB, { businessId, business }),
    llamar(agr.obtenerAgrupaciones, { businessId, business }),
    llamar(precios.getRecetasCostos, { businessId, business }).catch(() => ({ costos: {} })),
  ]);
  const tree = Array.isArray(treeRes?.tree) ? treeRes.tree : [];
  const grupos = (agrRes?.agrupaciones || agrRes?.list || []).filter((g) => !g.moved_to_business_id && !esEspecial(g));
  const porArt = new Map();
  [...grupos].sort((a, b) => Number(a.id) - Number(b.id)).forEach((g) => {
    const ids = [
      ...(Array.isArray(g.articulos) ? g.articulos.map(artId) : []),
      ...(Array.isArray(g.app_articles_ids) ? g.app_articles_ids.map(Number) : []),
    ];
    ids.forEach((id) => { if (id && !porArt.has(id)) porArt.set(id, g.nombre || 'Sin agrupación'); });
  });
  const recetas = costosRes?.costos || {};
  const costoUnit = new Map();
  for (const sub of tree) for (const cat of sub?.categorias || []) for (const a of cat?.articulos || []) {
    const id = artId(a);
    if (id == null) continue;
    const rec = recetas[String(id)] || recetas[id];
    const c = rec && Number(rec.costoTotal) > 0
      ? (Number(rec.porciones) > 1 ? rec.costoTotal / rec.porciones : Number(rec.costoTotal))
      : Number(a?.costo) || 0;
    if (c > 0) costoUnit.set(id, c);
  }
  return { tree, agrupacionDe: (id) => porArt.get(Number(id)) || 'Sin agrupación', costoUnit };
}

// Espejo de recorrerArbol (useFoodCostKpi.js).
function itemsVentas(cat, importes, unidades, conTeorico) {
  const out = [];
  const vistos = new Set();
  for (const sub of cat.tree) {
    const rubro = sub?.subrubro || 'Sin rubro';
    for (const c of sub?.categorias || []) {
      const subrubro = c?.categoria || 'Sin subrubro';
      for (const a of c?.articulos || []) {
        const id = artId(a);
        if (id == null || vistos.has(id)) continue;
        vistos.add(id);
        const importe = importes[id] || 0;
        const u = Number(unidades?.[id]) || 0;
        const cu = cat.costoUnit.get(id) || 0;
        const costoTeo = conTeorico ? (u > 0 && cu > 0 ? u * cu : 0) : undefined;
        if (!(importe > 0) && !(costoTeo > 0)) continue;
        out.push({ id: String(id), agrupacion: cat.agrupacionDe(id), rubro, subrubro, importe: Math.max(importe, 0), costoTeo, unidades: u, costoUnit: cu });
      }
    }
  }
  Object.entries(importes || {}).forEach(([k, importe]) => {
    const id = Number(k);
    if (vistos.has(id) || !importe) return;
    out.push({ id: String(id), agrupacion: 'Sin agrupación', rubro: 'Sin rubro', subrubro: 'Sin subrubro', importe });
  });
  return out;
}

// sucursal: 'todas' | 'principal' | id → parámetros de cada fuente.
function paramsSucursal(sucursal) {
  if (sucursal === 'todas') return { ventas: 'all', compras: 'all', balance: undefined };
  if (sucursal === 'principal') return { ventas: 'main', compras: 'none', balance: null };
  return { ventas: String(sucursal), compras: String(sucursal), balance: Number(sucursal) };
}

const primerDia = (mes) => `${mes}-01`;
function ultimoDia(mes) {
  const [y, m] = mes.split('-').map(Number);
  return new Date(Date.UTC(y, m, 0)).toISOString().slice(0, 10);
}

/** Calcula el cierre de un mes ('AAAA-MM') sin grabarlo. */
async function calcularCierre({ business, organizationId, sucursal = 'todas', mes, conTeorico = true, cat = null, kpis = null, costosFijos = null }) {
  const businessId = Number(business.id);
  const p = paramsSucursal(sucursal);
  const from = primerDia(mes);
  const to = ultimoDia(mes);
  const sales = require('../controllers/salesSyncController');
  const compras = require('../controllers/purchasesController');
  const { obtenerAnual } = require('./gestion/dashboard/resultados-api');
  cat = cat || await catalogo(business);
  if (!kpis) {
    const { rows } = await pool.query('SELECT props FROM app_businesses WHERE id = $1', [businessId]);
    kpis = Array.isArray(rows[0]?.props?.food_cost_kpis) ? rows[0].props.food_cost_kpis : [];
  }

  const [ventasRes, comprasRes, anual, rubrosCod] = await Promise.all([
    llamar(sales.listDailyItems, { businessId, business, query: { from, to, por: 'mes', branch_id: p.ventas } }),
    llamar(compras.foodCostMonthly, { businessId, business, query: { from, to, branch_id: p.compras } }),
    organizationId ? obtenerAnual({ organizationId, businessId, anio: Number(mes.slice(0, 4)), sucursal: p.balance }) : null,
    organizationId ? pool.query('SELECT codigo, nombre FROM gestion_rubros_concepto_caja WHERE organization_id = $1', [organizationId]) : { rows: [] },
  ]);

  const importes = {}, unidades = {};
  for (const r of ventasRes?.items || []) {
    const id = Number(r.article_id);
    if (!Number.isFinite(id)) continue;
    importes[id] = (importes[id] || 0) + Number(r.amount || 0);
    unidades[id] = (unidades[id] || 0) + Number(r.qty || 0) + Number(r.stock_qty || 0);
  }
  // Con costos guardados del cierre, el teórico usa esos (no los de hoy).
  const catMes = costosFijos ? { ...cat, costoUnit: costosFijos } : cat;
  const ventas = itemsVentas(catMes, importes, unidades, conTeorico);
  const itemsCompras = ((comprasRes?.months || []).find((m) => m.mes === mes)?.items || [])
    .filter((i) => Math.abs(i.importe) >= 0.5);

  const kpisRes = kpis.map((k) => {
    const f = foodCost(ventas, itemsCompras, kpis, k.id);
    return { id: k.id, nombre: k.nombre, general: !!k.general, ventas: f.ventas, compras: f.compras, pct: f.pct, teorico: f.teorico };
  });
  const general = kpisRes.find((k) => k.general) || null;
  const configurado = !!general && kpis.some((k) => k.general && ((k.ventas?.grupos || []).length || (k.ventas?.sueltos || []).length));

  const m = Number(mes.slice(5, 7));
  const bal = anual?.meses?.find((x) => x.mes === m) || null;
  const nombreDe = new Map(rubrosCod.rows.map((r) => [String(r.codigo), String(r.nombre).trim()]));
  const totalRubro = (cod) => {
    const n = nombreDe.get(cod);
    return n && bal ? (bal.rubros.find((r) => r.rubro === n)?.total ?? 0) : null;
  };
  const personal = totalRubro('3');
  const ventasBal = bal ? bal.ventas : null;

  return {
    business_id: businessId, sucursal: String(sucursal), mes: from,
    ventas: ventasBal, tickets: bal?.tickets ?? null, cubiertos: bal?.cubiertos ?? null, gastos: bal?.gastos ?? null,
    rubros: bal ? bal.rubros : [],
    personal, personal_pct: personal != null && ventasBal ? (personal / ventasBal) * 100 : null,
    mercaderias: totalRubro('1'),
    fc_ventas: configurado ? general.ventas : null,
    fc_compras: configurado ? general.compras : null,
    fc_pct: configurado && general.ventas ? general.pct : null,
    fc_teo_pct: configurado && conTeorico ? (general.teorico?.pct ?? null) : null,
    fc_teo_consumo: configurado && conTeorico ? (general.teorico?.consumo ?? null) : null,
    fc_teo_cobertura: configurado && conTeorico ? (general.teorico?.cobertura ?? null) : null,
    kpis: configurado ? kpisRes.map((k) => (conTeorico ? k : { ...k, teorico: null })) : [],
    detalle: conTeorico
      ? { costoUnit: Object.fromEntries(ventas.filter((v) => v.costoUnit > 0).map((v) => [v.id, Math.round(v.costoUnit * 100) / 100])) }
      : {},
  };
}

// Lo que se recalcula siempre con los datos de hoy.
const COLS = ['ventas', 'tickets', 'cubiertos', 'gastos', 'rubros', 'personal', 'personal_pct', 'mercaderias',
  'fc_ventas', 'fc_compras', 'fc_pct', 'fc_teo_pct', 'fc_teo_consumo', 'fc_teo_cobertura', 'kpis'];
const JSONB = new Set(['rubros', 'kpis']);

/**
 * Graba o refresca un mes. `detalle` (costos de receta) y `al_cierre` (la foto del día del cierre)
 * se escriben solo la primera vez que el mes se cierra con teórico; después no se tocan.
 * Un 'relleno' nunca pisa un 'cierre'.
 */
async function grabar(c, origen) {
  const vals = COLS.map((k) => (JSONB.has(k) ? JSON.stringify(c[k] ?? []) : c[k]));
  const ph = COLS.map((k, i) => `$${i + 7}${JSONB.has(k) ? '::jsonb' : ''}`);
  const set = COLS.map((k) => `${k} = EXCLUDED.${k}`).join(', ');
  const foto = origen === 'cierre'
    ? { fc_pct: c.fc_pct, fc_teo_pct: c.fc_teo_pct, personal_pct: c.personal_pct, ventas: c.ventas, fc_compras: c.fc_compras, personal: c.personal }
    : null;
  const { rowCount } = await pool.query(
    `INSERT INTO cierres_mensuales (business_id, sucursal, mes, origen, detalle, al_cierre, ${COLS.join(', ')})
     VALUES ($1, $2, $3, $4, $5::jsonb, $6::jsonb, ${ph.join(', ')})
     ON CONFLICT (business_id, sucursal, mes) DO UPDATE SET ${set},
       origen = CASE WHEN cierres_mensuales.origen = 'cierre' THEN 'cierre' ELSE EXCLUDED.origen END,
       detalle = CASE WHEN cierres_mensuales.detalle ? 'costoUnit' THEN cierres_mensuales.detalle ELSE EXCLUDED.detalle END,
       al_cierre = COALESCE(cierres_mensuales.al_cierre, EXCLUDED.al_cierre),
       actualizado_at = NOW()`,
    [c.business_id, c.sucursal, c.mes, origen, JSON.stringify(c.detalle || {}), foto ? JSON.stringify(foto) : null, ...vals]
  );
  return rowCount > 0;
}

// Costos de receta guardados al cierre de ese mes (Map id → costo), o null si no hay.
async function costosGuardados(businessId, sucursal, mes) {
  const { rows } = await pool.query(
    `SELECT detalle->'costoUnit' AS cu FROM cierres_mensuales
      WHERE business_id = $1 AND sucursal = $2 AND mes = $3 AND detalle ? 'costoUnit'`,
    [businessId, String(sucursal), `${mes}-01`]);
  if (!rows.length || !rows[0].cu) return null;
  return new Map(Object.entries(rows[0].cu).map(([k, v]) => [Number(k), Number(v)]));
}

const hoyAR = () => new Date(Date.now() - 3 * 3600e3);
function mesAnterior(d = hoyAR()) {
  const x = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() - 1, 1));
  return x.toISOString().slice(0, 7);
}

// Negocios con movimiento: ventas del POS o compras en los últimos 3 meses.
async function negociosActivos() {
  const { rows } = await pool.query(
    `SELECT b.id, b.organization_id, b.props, b.name
       FROM app_businesses b
      WHERE b.paused_at IS NULL
        AND (EXISTS (SELECT 1 FROM sales_daily s WHERE s.business_id = b.id AND s.day >= CURRENT_DATE - 90)
          OR EXISTS (SELECT 1 FROM purchases p WHERE p.business_id = b.id AND p.fecha >= CURRENT_DATE - 90))
      ORDER BY b.id`);
  return rows;
}
async function sucursalesDe(businessId) {
  const { rows } = await pool.query('SELECT id FROM app_branches WHERE business_id = $1 ORDER BY id', [businessId]);
  return rows.length ? ['todas', 'principal', ...rows.map((r) => String(r.id))] : ['todas'];
}

/** Cierre de un negocio para un mes, en todas sus sucursales. */
/**
 * Graba o refresca un mes de un negocio, en todas sus sucursales.
 * origen 'cierre': si el mes todavía no tiene costos guardados, toma los de hoy y los guarda (pasa una
 * sola vez, el primer día del mes siguiente). 'refresco': recalcula con los datos de hoy y, para el
 * teórico, con los costos guardados (sin costos guardados, sin teórico). 'relleno': igual que refresco.
 */
async function cerrarNegocio(business, mes, { origen = 'cierre', cat = null } = {}) {
  cat = cat || await catalogo(business);
  const kpis = Array.isArray(business.props?.food_cost_kpis) ? business.props.food_cost_kpis : [];
  const out = [];
  for (const sucursal of await sucursalesDe(business.id)) {
    const costosFijos = await costosGuardados(business.id, sucursal, mes);
    const tomaCostos = origen === 'cierre' && !costosFijos;
    const conTeorico = tomaCostos || !!costosFijos;
    const c = await calcularCierre({ business, organizationId: Number(business.organization_id) || null, sucursal, mes, conTeorico, cat, kpis, costosFijos });
    out.push({ sucursal, grabado: await grabar(c, tomaCostos ? 'cierre' : 'relleno') });
  }
  return out;
}

function mesesEntre(desde, hasta) {
  const meses = [];
  let [y, m] = desde.split('-').map(Number);
  for (;;) {
    const k = `${y}-${String(m).padStart(2, '0')}`;
    if (k > hasta) break;
    meses.push(k);
    if (m === 12) { y++; m = 1; } else m++;
  }
  return meses;
}
const mesMenos = (mes, n) => {
  const [y, m] = mes.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1 - n, 1)).toISOString().slice(0, 7);
};

/**
 * Corrida diaria: cierra el mes anterior (la primera vez guarda los costos de receta) y refresca con los
 * datos de hoy los 2 meses previos; los domingos refresca toda la historia desde ene-2025 (una venta o
 * una compra se pueden corregir meses después). Un negocio que falla no frena a los demás.
 */
async function corridaDiaria() {
  const hoy = hoyAR();
  const mes = mesAnterior(hoy);
  const desde = hoy.getUTCDay() === 0 ? '2025-01' : mesMenos(mes, 2);
  const meses = mesesEntre(desde, mes);
  let ok = 0, fallas = 0;
  for (const b of await negociosActivos()) {
    let cat;
    try { cat = await catalogo(b); } catch (e) { fallas++; console.error(`[cierres] negocio ${b.id}:`, e.message); continue; }
    for (const m of meses) {
      try { await cerrarNegocio(b, m, { origen: m === mes ? 'cierre' : 'refresco', cat }); ok++; }
      catch (e) { fallas++; console.error(`[cierres] negocio ${b.id} ${m}:`, e.message); }
    }
  }
  console.log(`[cierres] ${desde}→${mes}: ${ok} negocio-mes, ${fallas} con error`);
  return { desde, mes, ok, fallas };
}

/** Relleno hacia atrás (una sola vez): desde `desde` hasta el mes anterior al último cerrado, sin teórico. */
async function rellenar({ desde = '2025-01', hasta = null } = {}) {
  const tope = hasta || mesAnterior(new Date(Date.UTC(hoyAR().getUTCFullYear(), hoyAR().getUTCMonth() - 1, 1)));
  const meses = mesesEntre(desde, tope);
  let ok = 0, fallas = 0;
  for (const b of await negociosActivos()) {
    let cat;
    try { cat = await catalogo(b); } catch (e) { fallas++; console.error(`[cierres] relleno ${b.id}:`, e.message); continue; }
    for (const mes of meses) {
      try { await cerrarNegocio(b, mes, { origen: 'relleno', cat }); ok++; }
      catch (e) { fallas++; console.error(`[cierres] relleno ${b.id} ${mes}:`, e.message); }
    }
  }
  console.log(`[cierres] relleno ${desde}→${tope}: ${ok} negocio-mes, ${fallas} con error`);
  return { ok, fallas };
}

/** Lectura para la app: los cierres de un negocio (y sucursal), del más nuevo al más viejo. */
async function listar({ businessId, sucursal = 'todas', limite = 36 }) {
  const { rows } = await pool.query(
    `SELECT to_char(mes, 'YYYY-MM') AS mes, origen, ventas, tickets, cubiertos, gastos, personal, personal_pct,
            mercaderias, fc_ventas, fc_compras, fc_pct, fc_teo_pct, fc_teo_cobertura, kpis, rubros, al_cierre, grabado_at, actualizado_at
       FROM cierres_mensuales WHERE business_id = $1 AND sucursal = $2 ORDER BY mes DESC LIMIT $3`,
    [businessId, String(sucursal), limite]);
  return rows;
}

module.exports = { costosGuardados, mesAnterior, negociosActivos, calcularCierre, cerrarNegocio, corridaDiaria, rellenar, listar, _espejo: { resolver, itemsDe, foodCost, foodCostTeorico } };
