// services/recetasDesdeKit.js
// Recetas al día con lo que sube el kit (Diego, 06/11/2026). Corre los pipelines de Mairene
// que leen del kit — ventas del 12 (syncVentasDeNegocio → sales_daily_items) y compras/pagos
// del 25 y el 80 (syncComprasDeNegocio → purchases, con cascada a los costos) — sin tocarlos.
//
// Dos entradas:
//  - el pulso del header (POST /api/businesses/:id/pulso/actualizar): un negocio, a pedido;
//  - el reloj de cada hora (minuto 20, después de la ingesta de Balance del minuto 5): solo
//    los negocios cuyo kit subió algo del 12/25/80 DESPUÉS de la última pasada a Recetas
//    (_cargas del esquema vs. la última escritura 'maxi' en sales_daily_items / purchases).
//    Sin novedades no hace nada; cada pasada relee 2 años y tarda ~3 min por negocio.
//
// Candado: en memoria (un proceso) + pg_try_advisory_lock(7310000 + negocio), así el pulso,
// el reloj y otro servicio con la misma base no corren el mismo negocio a la vez.
'use strict';

const pool = require('../config/db');
const { PDV_MAP, refrescarPdvMap } = require('./maxiPdvMap');
const { syncVentasDeNegocio } = require('./maxiPipelineSalesSync');
const { syncComprasDeNegocio } = require('./maxiPipelinePurchasesSync');
const { syncSalidasStockDeNegocio } = require('./maxiPipelineStockSync');

const CANDADO_RECETAS = 7_310_000; // + businessId
const enCurso = new Set();
// Memoria de última corrida OK por negocio (compras y stock): si un negocio sube el informe pero no
// trajo compras/salidas nuevas (MAX(synced_at) vacío o viejo), evita repetir la corrida en cada hora.
const ultimaCorridaCompras = new Map();
const ultimaCorridaStock = new Map();

// Para el log: sin listas largas.
function resumir(r) {
  if (!r || typeof r !== 'object') return r;
  return JSON.parse(JSON.stringify(r, (k, v) => (Array.isArray(v) && v.length > 5 ? `[${v.length}]` : v)));
}

async function correrRecetas(businessId, origen = 'pulso', { solo = null } = {}) {
  const client = await pool.connect();
  let tomado = false;
  try {
    const { rows } = await client.query('SELECT pg_try_advisory_lock($1) AS ok', [CANDADO_RECETAS + businessId]);
    tomado = !!rows[0]?.ok;
    if (!tomado) { console.log(`[recetas-kit] ${origen} ${businessId}: ya corriendo en otro lado, se saltea`); return { saltado: true }; }
    const t0 = Date.now();
    await refrescarPdvMap(); // negocios nuevos del kit vinculado (kit_pcs)
    // Ventas y compras van por separado: si una falla, la otra igual se actualiza (antes un error
    // en ventas del 204 dejaba también las compras sin actualizar).
    const correrVentas = !solo || solo.ventas !== false;
    const correrCompras = !solo || solo.compras !== false;
    const correrStock = !solo || solo.stock !== false;
    const errores = [];
    let ventas = null; let compras = null;
    if (correrVentas) {
      try { ventas = await syncVentasDeNegocio(businessId); } catch (e) { errores.push(`ventas: ${e?.message || e}`); }
    }
    if (correrCompras) {
      try {
        compras = await syncComprasDeNegocio(businessId);
        ultimaCorridaCompras.set(Number(businessId), new Date());
      } catch (e) { errores.push(`compras: ${e?.message || e}`); }
    }
    // Salidas de stock sin venta (informe 27, pendiente #109): no frena ventas ni compras si falla.
    let stock = null;
    if (correrStock) {
      try {
        stock = await syncSalidasStockDeNegocio(businessId);
        ultimaCorridaStock.set(Number(businessId), new Date());
      } catch (e) { errores.push(`stock: ${e?.message || e}`); }
    }
    if (errores.length) console.error(`[recetas-kit] ${origen} ${businessId}: ${errores.join(' · ')}`);
    console.log(`[recetas-kit] ${origen} ${businessId} ${Date.now() - t0}ms`,
      JSON.stringify({ ventas: resumir(ventas), compras: resumir(compras), stock: resumir(stock) }).slice(0, 700));
    if (errores.length && !ventas && !compras) throw new Error(errores.join(' · '));
    return { ventas, compras, errores };
  } finally {
    if (tomado) await client.query('SELECT pg_advisory_unlock($1)', [CANDADO_RECETAS + businessId]).catch(() => {});
    client.release();
  }
}

// Dispara en segundo plano si no está corriendo. Devuelve 'iniciado' | 'en_curso'.
function dispararRecetas(businessId, origen = 'pulso') {
  if (enCurso.has(businessId)) return 'en_curso';
  enCurso.add(businessId);
  setImmediate(async () => {
    try {
      await correrRecetas(businessId, origen);
    } catch (e) {
      console.error(`[recetas-kit] ${origen} ${businessId}:`, e?.message || e);
    } finally {
      enCurso.delete(businessId);
    }
  });
  return 'iniciado';
}

const recetasEnCurso = (businessId) => enCurso.has(Number(businessId));

// negocio → { schema: [pdv, …] } a partir de PDV_MAP (whitelist: el esquema nunca viene de afuera).
function destinosPorNegocio() {
  const m = new Map();
  for (const [pdv, v] of Object.entries(PDV_MAP)) {
    if (!m.has(v.businessId)) m.set(v.businessId, {});
    const porEsq = m.get(v.businessId);
    (porEsq[v.schema] ||= []).push(pdv);
  }
  return m;
}

// Lógica pura: compara cada carril por separado (ventas i12, compras i25/i80, stock i27).
// Antes usaba GREATEST(ventas, compras, stock): si ventas se actualizaba sola (o pasaba bien cuando
// compras fallaba), el reloj creía que compras ya estaba al día y nunca la volvía a sincronizar.
// También acepta corridaComprasMem / corridaStockMem (Map en memoria) para no repetir en cada vuelta
// cuando el informe subió pero no dejó filas nuevas en purchases / stock_salidas.
function evaluarNovedadesPorCarril({
  cargaVentas, cargaCompras, cargaStock,
  pasadaVentas, pasadaCompras, pasadaStock,
  corridaComprasMem = null, corridaStockMem = null,
  tieneStock = true,
}) {
  const toDate = (v) => (v ? new Date(v) : null);
  const maxDate = (a, b) => {
    const da = toDate(a); const db = toDate(b);
    const va = da && !Number.isNaN(da.getTime()) ? da : null;
    const vb = db && !Number.isNaN(db.getTime()) ? db : null;
    if (!va) return vb;
    if (!vb) return va;
    return vb > va ? vb : va;
  };
  const pendiente = (carga, pasada) => {
    const c = toDate(carga);
    if (!c || Number.isNaN(c.getTime())) return false;
    const p = toDate(pasada);
    return !p || Number.isNaN(p.getTime()) || c > p;
  };
  const efCompras = maxDate(pasadaCompras, corridaComprasMem);
  const efStock = maxDate(pasadaStock, corridaStockMem);
  const ventas = pendiente(cargaVentas, pasadaVentas);
  const compras = pendiente(cargaCompras, efCompras);
  const stock = (!tieneStock && !efStock && !!toDate(cargaStock)) || pendiente(cargaStock, efStock);
  return { hay: ventas || compras || stock, ventas, compras, stock };
}

// ¿El kit subió 12, 25/80 o 27 de este negocio después de la última pasada de ESE carril?
async function novedadesPorCarril(businessId, porEsquema) {
  let cargaVentas = null;
  let cargaCompras = null;
  let cargaStock = null;
  const tomarMax = (actual, nuevo) => {
    if (!nuevo) return actual;
    const d = new Date(nuevo);
    return (!actual || d > actual) ? d : actual;
  };
  for (const [schema, pdvs] of Object.entries(porEsquema)) {
    if (!/^[a-z_][a-z0-9_]*$/.test(schema)) continue;
    const { rows } = await pool.query(
      `SELECT
         MAX(cargado) FILTER (WHERE tabla LIKE 'i12\\_%') AS c_ventas,
         MAX(cargado) FILTER (WHERE tabla LIKE 'i25\\_%' OR tabla LIKE 'i80\\_%') AS c_compras,
         MAX(cargado) FILTER (WHERE tabla LIKE 'i27\\_%') AS c_stock
       FROM "${schema}"._cargas
      WHERE pdv = ANY($1::text[])`,
      [pdvs]
    );
    cargaVentas = tomarMax(cargaVentas, rows[0]?.c_ventas);
    cargaCompras = tomarMax(cargaCompras, rows[0]?.c_compras);
    cargaStock = tomarMax(cargaStock, rows[0]?.c_stock);
  }
  if (!cargaVentas && !cargaCompras && !cargaStock) {
    return { hay: false, ventas: false, compras: false, stock: false };
  }
  const [stRes, pasRes] = await Promise.all([
    pool.query('SELECT EXISTS (SELECT 1 FROM stock_salidas WHERE business_id = $1) AS hay', [businessId])
      .catch(() => ({ rows: [{ hay: true }] })),
    pool.query(
      `SELECT
         (SELECT MAX(updated_at) FROM sales_daily_items WHERE business_id = $1 AND source = 'maxi') AS p_ventas,
         (SELECT MAX(synced_at) FROM purchases WHERE business_id = $1 AND source = 'maxi') AS p_compras,
         (SELECT MAX(updated_at) FROM stock_salidas WHERE business_id = $1 AND source = 'maxi') AS p_stock`,
      [businessId]
    ),
  ]);
  const p = pasRes.rows[0] || {};
  const bid = Number(businessId);
  return evaluarNovedadesPorCarril({
    cargaVentas,
    cargaCompras,
    cargaStock,
    pasadaVentas: p.p_ventas,
    pasadaCompras: p.p_compras,
    pasadaStock: p.p_stock,
    corridaComprasMem: ultimaCorridaCompras.get(bid) || null,
    corridaStockMem: ultimaCorridaStock.get(bid) || null,
    tieneStock: !!stRes.rows[0]?.hay,
  });
}

async function hayNovedades(businessId, porEsquema) {
  const n = await novedadesPorCarril(businessId, porEsquema);
  return n.hay;
}

// La pasada del reloj: de a un negocio (no cargar la base de golpe).
async function recetasDelReloj() {
  await refrescarPdvMap({ forzar: true });
  // Primero los maestros (artículos m6 / insumos m0) si el kit subió nuevos: así las ventas y
  // compras de abajo ya encuentran los artículos e insumos con qué cruzarse. Nunca corta la pasada.
  try {
    await require('./kit/maestrosDesdeKit').maestrosDelReloj();
  } catch (e) {
    console.error('[recetas-kit] maestros:', e?.message || e);
  }
  for (const [businessId, porEsquema] of destinosPorNegocio()) {
    try {
      if (enCurso.has(businessId)) continue;
      const nov = await novedadesPorCarril(businessId, porEsquema);
      if (!nov.hay) continue;
      enCurso.add(businessId);
      try { await correrRecetas(businessId, 'reloj', { solo: nov }); } finally { enCurso.delete(businessId); }
    } catch (e) {
      console.error(`[recetas-kit] reloj ${businessId}:`, e?.message || e);
    }
  }
}

module.exports = {
  correrRecetas, dispararRecetas, recetasEnCurso, recetasDelReloj,
  hayNovedades, novedadesPorCarril, evaluarNovedadesPorCarril,
};
