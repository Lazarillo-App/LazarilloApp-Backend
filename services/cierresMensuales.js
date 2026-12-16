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
// Nada queda fijo (Diego 16/12/2026: «cada vez que cambia pisa todo. Nada estático; si cambio el food
// cost de hace 4 años lo pisa y chau»). La tabla es una copia calculada: todas las noches se recalcula
// TODA la historia con los datos de hoy, y ?calcular= da el número al instante.
// El teórico de un mes usa el costo de receta A PRECIOS DE ESE MES: el costo de hoy de cada línea de la
// receta × (precio del insumo en ese mes ÷ su precio de hoy), bajando por los elaborados. Así una factura
// cargada tarde también mueve el teórico del mes al que pertenece. Ver costosDelMes().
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
  return { tree, agrupacionDe: (id) => porArt.get(Number(id)) || 'Sin agrupación', costoUnit, historia: await historiaPrecios(businessId) };
}

// ───────────────────────── costo de receta a precios de un mes ─────────────────────────
// Recetas de la organización (líneas con su costo de hoy) y precio por unidad de cada insumo, mes a mes
// (importe ÷ cantidad de todas las compras de la organización en ese mes).
async function historiaPrecios(businessId) {
  const { getOrgBizIds } = require('./costoRecetaService');
  const org = await getOrgBizIds(businessId, pool);
  const [{ rows: recetas }, { rows: lineas }, { rows: precios }] = await Promise.all([
    pool.query(`SELECT id, article_id, insumo_id, business_id FROM recetas WHERE business_id = ANY($1::int[]) AND active = TRUE`, [org]),
    pool.query(`SELECT ri.receta_id, ri.insumo_id, ri.article_ref_id,
                       COALESCE(ri.cantidad, 0) * COALESCE(ri.costo_unitario, 0) AS costo
                  FROM receta_items ri JOIN recetas r ON r.id = ri.receta_id
                 WHERE r.business_id = ANY($1::int[]) AND r.active = TRUE AND ri.tipo_costo IS DISTINCT FROM 'nulo'`, [org]),
    pool.query(`SELECT insumo_id, to_char(fecha, 'YYYY-MM') AS mes, SUM(precio_total) / NULLIF(SUM(cantidad), 0) AS p
                  FROM purchase_items
                 WHERE business_id = ANY($1::int[]) AND insumo_id IS NOT NULL AND cantidad > 0 AND precio_total > 0
                 GROUP BY 1, 2`, [org]),
  ]);
  const porReceta = new Map();
  for (const l of lineas) {
    const k = Number(l.receta_id);
    if (!porReceta.has(k)) porReceta.set(k, []);
    porReceta.get(k).push({ insumo: l.insumo_id != null ? Number(l.insumo_id) : null, articulo: l.article_ref_id != null ? Number(l.article_ref_id) : null, costo: Number(l.costo) || 0 });
  }
  // Receta de cada artículo y de cada elaborado: la del mismo negocio gana sobre las de la organización.
  const recetaDeArt = new Map(), recetaDeIns = new Map();
  const orden = [...recetas].sort((a, b) => (Number(a.business_id) === businessId ? 1 : 0) - (Number(b.business_id) === businessId ? 1 : 0));
  for (const r of orden) {
    if (!porReceta.has(Number(r.id))) continue;
    if (r.article_id != null) recetaDeArt.set(Number(r.article_id), Number(r.id));
    if (r.insumo_id != null) recetaDeIns.set(Number(r.insumo_id), Number(r.id));
  }
  const serie = new Map();   // insumo → [[mes, precio]] ordenado
  for (const r of precios) {
    const id = Number(r.insumo_id), p = Number(r.p);
    if (!(p > 0)) continue;
    if (!serie.has(id)) serie.set(id, []);
    serie.get(id).push([r.mes, p]);
  }
  for (const v of serie.values()) v.sort((a, b) => a[0].localeCompare(b[0]));
  return { porReceta, recetaDeArt, recetaDeIns, serie };
}

// Precio del insumo en `mes`: el de ese mes; si no compró, el último anterior; si todavía no lo
// compraba, el primero que hubo. «Hoy» = el último mes con compras.
function precioEn(serie, mes) {
  if (!serie?.length) return null;
  let p = serie[0][1];
  for (const [m, v] of serie) { if (m > mes) break; p = v; }
  return p;
}

// Factor de un mes para una receta: Σ costo_hoy × (precio del mes ÷ precio de hoy) ÷ Σ costo_hoy.
// Los elaborados y los artículos de una promo bajan a su propia receta. El salto de un insumo se acota
// a ×4 / ÷4 (un cambio de presentación no puede multiplicar el costo de un plato).
function factorDelMes(h, mes) {
  const memo = new Map();
  const deReceta = (recId, prof = 0) => {
    if (memo.has(recId)) return memo.get(recId);
    memo.set(recId, 1);
    let base = 0, mesTot = 0;
    for (const l of h.porReceta.get(recId) || []) {
      if (!(l.costo > 0)) continue;
      let f = 1;
      if (l.articulo != null && h.recetaDeArt.has(l.articulo) && prof < 8) f = deReceta(h.recetaDeArt.get(l.articulo), prof + 1);
      else if (l.insumo != null && h.recetaDeIns.has(l.insumo) && prof < 8) f = deReceta(h.recetaDeIns.get(l.insumo), prof + 1);
      else if (l.insumo != null) {
        const s = h.serie.get(l.insumo);
        const pm = precioEn(s, mes), ph = s?.length ? s[s.length - 1][1] : null;
        if (pm > 0 && ph > 0) f = Math.min(4, Math.max(0.25, pm / ph));
      }
      base += l.costo; mesTot += l.costo * f;
    }
    const r = base > 0 ? mesTot / base : 1;
    memo.set(recId, r);
    return r;
  };
  return (articleId) => (h.recetaDeArt.has(articleId) ? deReceta(h.recetaDeArt.get(articleId)) : 1);
}

// Costo unitario de cada artículo a precios de `mes` (el de hoy × el factor de su receta).
function costosDelMes(cat, mes) {
  const factor = factorDelMes(cat.historia, mes);
  const out = new Map();
  for (const [id, c] of cat.costoUnit) out.set(id, c * factor(id));
  return out;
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
async function calcularCierre({ business, organizationId, sucursal = 'todas', mes, cat = null, kpis = null }) {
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
  // Teórico con el costo de receta a precios de ESE mes.
  const ventas = itemsVentas({ ...cat, costoUnit: costosDelMes(cat, mes) }, importes, unidades, true);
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
    fc_teo_pct: configurado ? (general.teorico?.pct ?? null) : null,
    fc_teo_consumo: configurado ? (general.teorico?.consumo ?? null) : null,
    fc_teo_cobertura: configurado ? (general.teorico?.cobertura ?? null) : null,
    kpis: configurado ? kpisRes : [],
    detalle: { costoUnit: Object.fromEntries(ventas.filter((v) => v.costoUnit > 0).map((v) => [v.id, Math.round(v.costoUnit * 100) / 100])) },
  };
}

const COLS = ['ventas', 'tickets', 'cubiertos', 'gastos', 'rubros', 'personal', 'personal_pct', 'mercaderias',
  'fc_ventas', 'fc_compras', 'fc_pct', 'fc_teo_pct', 'fc_teo_consumo', 'fc_teo_cobertura', 'kpis', 'detalle'];
const JSONB = new Set(['rubros', 'kpis', 'detalle']);

/** Graba un mes pisando lo que hubiera (nada es fijo). */
async function grabar(c) {
  const vals = COLS.map((k) => (JSONB.has(k) ? JSON.stringify(c[k] ?? (k === 'detalle' ? {} : [])) : c[k]));
  const ph = COLS.map((k, i) => `$${i + 4}${JSONB.has(k) ? '::jsonb' : ''}`);
  const set = COLS.map((k) => `${k} = EXCLUDED.${k}`).join(', ');
  await pool.query(
    `INSERT INTO cierres_mensuales (business_id, sucursal, mes, origen, ${COLS.join(', ')})
     VALUES ($1, $2, $3, 'calculado', ${ph.join(', ')})
     ON CONFLICT (business_id, sucursal, mes) DO UPDATE SET ${set}, origen = 'calculado', al_cierre = NULL, actualizado_at = NOW()`,
    [c.business_id, c.sucursal, c.mes, ...vals]
  );
  return true;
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

/** Recalcula y graba un mes de un negocio, en todas sus sucursales. */
async function cerrarNegocio(business, mes, { cat = null } = {}) {
  cat = cat || await catalogo(business);
  const kpis = Array.isArray(business.props?.food_cost_kpis) ? business.props.food_cost_kpis : [];
  const out = [];
  for (const sucursal of await sucursalesDe(business.id)) {
    const c = await calcularCierre({ business, organizationId: Number(business.organization_id) || null, sucursal, mes, cat, kpis });
    out.push({ sucursal, grabado: await grabar(c) });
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
 * Corrida diaria: recalcula TODA la historia desde ene-2025 hasta el mes anterior con los datos de hoy
 * y pisa lo grabado. Un negocio que falla no frena a los demás.
 */
async function corridaDiaria({ desde = '2025-01' } = {}) {
  return rellenar({ desde });
}

/** Recalcula y graba desde `desde` hasta `hasta` (por defecto, el mes anterior). */
async function rellenar({ desde = '2025-01', hasta = null } = {}) {
  const tope = hasta || mesAnterior(hoyAR());
  const meses = mesesEntre(desde, tope);
  let ok = 0, fallas = 0;
  for (const b of await negociosActivos()) {
    let cat;
    try { cat = await catalogo(b); } catch (e) { fallas++; console.error(`[cierres] relleno ${b.id}:`, e.message); continue; }
    for (const mes of meses) {
      try { await cerrarNegocio(b, mes, { cat }); ok++; }
      catch (e) { fallas++; console.error(`[cierres] relleno ${b.id} ${mes}:`, e.message); }
    }
  }
  console.log(`[cierres] ${desde}→${tope}: ${ok} negocio-mes, ${fallas} con error`);
  return { ok, fallas };
}

/** Lectura para la app: los cierres de un negocio (y sucursal), del más nuevo al más viejo. */
async function listar({ businessId, sucursal = 'todas', limite = 36 }) {
  const { rows } = await pool.query(
    `SELECT to_char(mes, 'YYYY-MM') AS mes, origen, ventas, tickets, cubiertos, gastos, personal, personal_pct,
            mercaderias, fc_ventas, fc_compras, fc_pct, fc_teo_pct, fc_teo_cobertura, kpis, rubros, actualizado_at
       FROM cierres_mensuales WHERE business_id = $1 AND sucursal = $2 ORDER BY mes DESC LIMIT $3`,
    [businessId, String(sucursal), limite]);
  return rows;
}

module.exports = { mesAnterior, negociosActivos, calcularCierre, cerrarNegocio, corridaDiaria, rellenar, listar, _espejo: { resolver, itemsDe, foodCost, foodCostTeorico }, _historia: { precioEn, factorDelMes } };
