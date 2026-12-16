// services/consumoInsumos.js
//
// Consumo teórico por insumo (Diego 16/12/2026, pendiente #236): por cada insumo, cuánto se compró
// contra cuánto tendrían que haber usado las recetas, para encontrar los desfasajes y decidir.
//
//   Según recetas = (unidades vendidas + salidas de stock sin venta) × receta de cada artículo,
//   bajando por elaborados y promos hasta el insumo comprado. El costo de cada línea de receta ya trae
//   las conversiones de unidad, el desperdicio (global o el propio del insumo) y las mermas de ese
//   ingrediente (receta_items.costo_unitario, services/costoRecetaService.js): se reparte en pesos y se
//   pasa a unidades de compra con el precio del insumo, así no hay que convertir gramos ↔ kilos ↔ cajas.
//
//   Período: el de reposición de cada insumo (Diego: «según reposición se evalúa»). Con las fechas de
//   compra de los últimos 180 días se toma cada cuánto se compra (mediana) → semanal, quincenal,
//   mensual, bimestral o trimestral, y se comparan los últimos 3 ciclos juntos para que una compra que
//   cae un día antes o después no desfase. Hacen falta 3 compras para saber el ciclo.
//
//   Lo adicionado a $ 0 (guarnición incluida, «Papas Fritas» sin precio) NO suma: el plato ya trae lo
//   suyo en la receta. Se devuelve aparte («adicionados sin precio») para decidir artículo por artículo.
//   (Emparejar por ticket y la guarnición a elección: #239.)
//
//   Stock: la cuenta queda como inicial + compras − final. Hasta que exista el conteo, inicial y final
//   son null y «comprado» es solo compras.
'use strict';

const pool = require('../config/db');

const CICLOS = [
  { hasta: 9, dias: 7, nombre: 'semanal' },
  { hasta: 18, dias: 14, nombre: 'quincenal' },
  { hasta: 40, dias: 30, nombre: 'mensual' },
  { hasta: 75, dias: 60, nombre: 'bimestral' },
  { hasta: Infinity, dias: 90, nombre: 'trimestral' },
];
const CICLOS_A_MIRAR = 3;
const COMPRAS_MINIMAS = 3;
const MESES_HISTORIA = 6;

const ymd = (d) => d.toISOString().slice(0, 10);
const restarDias = (iso, n) => ymd(new Date(Date.parse(`${iso}T00:00:00Z`) - n * 86400e3));
const ayerAR = () => ymd(new Date(Date.now() - 3 * 3600e3 - 86400e3));

function cicloDe(diasEntreCompras) {
  return CICLOS.find((c) => diasEntreCompras <= c.hasta);
}

/** Recetas de la organización desarmadas: $ de cada insumo comprado por 1 unidad vendida de cada artículo. */
async function vectoresPorArticulo(businessId, org) {
  const [{ rows: recetas }, { rows: lineas }] = await Promise.all([
    pool.query(
      `SELECT id, article_id, insumo_id, business_id, porciones, costo_total
         FROM recetas WHERE business_id = ANY($1::int[]) AND active = TRUE`, [org]),
    pool.query(
      `SELECT ri.receta_id, ri.insumo_id, ri.article_ref_id,
              COALESCE(ri.cantidad, 0) * COALESCE(ri.costo_unitario, 0) AS costo
         FROM receta_items ri JOIN recetas r ON r.id = ri.receta_id
        WHERE r.business_id = ANY($1::int[]) AND r.active = TRUE AND ri.tipo_costo IS DISTINCT FROM 'nulo'`, [org]),
  ]);
  const porReceta = new Map();
  for (const l of lineas) {
    const c = Number(l.costo) || 0;
    if (!(c > 0)) continue;
    const k = Number(l.receta_id);
    if (!porReceta.has(k)) porReceta.set(k, []);
    porReceta.get(k).push({ insumo: l.insumo_id != null ? Number(l.insumo_id) : null, articulo: l.article_ref_id != null ? Number(l.article_ref_id) : null, costo: c });
  }
  // La receta del propio negocio gana sobre las de la organización.
  const orden = [...recetas].sort((a, b) => (Number(a.business_id) === businessId ? 1 : 0) - (Number(b.business_id) === businessId ? 1 : 0));
  const recDeArt = new Map(), recDeIns = new Map(), info = new Map();
  for (const r of orden) {
    const id = Number(r.id);
    if (!porReceta.has(id)) continue;
    info.set(id, { porciones: Number(r.porciones) || 1 });
    if (r.article_id != null) recDeArt.set(Number(r.article_id), id);
    if (r.insumo_id != null) recDeIns.set(Number(r.insumo_id), id);
  }
  const sumaReceta = (id) => (porReceta.get(id) || []).reduce((t, l) => t + l.costo, 0);

  // Reparte `pesos` de una receta entre sus líneas, bajando por elaborados y artículos de promo.
  const repartir = (recId, pesos, destino, prof) => {
    const total = sumaReceta(recId);
    if (!(total > 0)) return;
    for (const l of porReceta.get(recId) || []) {
      const p = pesos * (l.costo / total);
      if (prof < 8 && l.articulo != null && recDeArt.has(l.articulo)) repartir(recDeArt.get(l.articulo), p, destino, prof + 1);
      else if (prof < 8 && l.insumo != null && recDeIns.has(l.insumo)) repartir(recDeIns.get(l.insumo), p, destino, prof + 1);
      else if (l.insumo != null) destino.set(l.insumo, (destino.get(l.insumo) || 0) + p);
    }
  };
  const vectores = new Map();   // article_id → Map(insumo → $ por unidad vendida)
  for (const [art, recId] of recDeArt) {
    const porUnidad = sumaReceta(recId) / Math.max(info.get(recId).porciones, 1);
    const v = new Map();
    repartir(recId, porUnidad, v, 0);
    if (v.size) vectores.set(art, v);
  }
  return { vectores, elaborados: new Set(recDeIns.keys()) };
}

/**
 * @param {{ businessId:number, hasta?:string }} p
 * @returns {Promise<{hasta:string, insumos:object[], sinPrecio:object[], resumen:object}>}
 */
async function consumoInsumos({ businessId, hasta = null }) {
  businessId = Number(businessId);
  hasta = hasta || ayerAR();
  const { getOrgBizIds } = require('./costoRecetaService');
  const org = await getOrgBizIds(businessId, pool);
  const desdeHistoria = restarDias(hasta, MESES_HISTORIA * 30);
  const desdeVentas = restarDias(hasta, CICLOS_A_MIRAR * 90);

  const [{ vectores, elaborados }, { rows: ins }, { rows: fechas }, { rows: compras }, { rows: ventas }, { rows: salidas }] = await Promise.all([
    vectoresPorArticulo(businessId, org),
    pool.query(
      `SELECT i.id, i.nombre, i.unidad_med, i.rubro, COALESCE(NULLIF(icl.precio, 0), i.precio_ref) AS precio
         FROM insumos i LEFT JOIN insumo_costos_local icl ON icl.insumo_id = i.id AND icl.business_id = $1
        WHERE i.business_id = ANY($2::int[])`, [businessId, org]),
    pool.query(
      `SELECT DISTINCT insumo_id, fecha::date AS fecha FROM purchase_items
        WHERE business_id = $1 AND insumo_id IS NOT NULL AND cantidad > 0 AND fecha BETWEEN $2 AND $3
        ORDER BY 1, 2`, [businessId, desdeHistoria, hasta]),
    pool.query(
      `SELECT insumo_id, fecha::date AS fecha, SUM(cantidad) AS cant, SUM(precio_total) AS pesos FROM purchase_items
        WHERE business_id = $1 AND insumo_id IS NOT NULL AND fecha BETWEEN $2 AND $3 GROUP BY 1, 2`, [businessId, desdeVentas, hasta]),
    pool.query(
      `SELECT article_id, day::date AS day, MAX(article_name) AS nombre, SUM(qty) AS u, SUM(amount) AS imp FROM sales_daily_items
        WHERE business_id = $1 AND day BETWEEN $2 AND $3 AND article_id <> 0 GROUP BY 1, 2`, [businessId, desdeVentas, hasta]),
    pool.query(
      `SELECT article_id, day::date AS day, SUM(qty) AS u FROM stock_salidas
        WHERE business_id = $1 AND NOT transferencia AND day BETWEEN $2 AND $3 GROUP BY 1, 2`, [businessId, desdeVentas, hasta]),
  ]);

  const insumo = new Map(ins.map((r) => [Number(r.id), r]));
  const dia = (d) => ymd(new Date(d));

  // Ciclo de reposición de cada insumo.
  const fechasDe = new Map();
  for (const r of fechas) {
    const id = Number(r.insumo_id);
    if (!fechasDe.has(id)) fechasDe.set(id, []);
    fechasDe.get(id).push(Date.parse(dia(r.fecha)));
  }
  const cicloInsumo = new Map();
  for (const [id, fs] of fechasDe) {
    if (fs.length < COMPRAS_MINIMAS) { cicloInsumo.set(id, { compras: fs.length }); continue; }
    const gaps = fs.slice(1).map((f, i) => (f - fs[i]) / 86400e3).sort((a, b) => a - b);
    const med = gaps[Math.floor(gaps.length / 2)];
    const c = cicloDe(med);
    cicloInsumo.set(id, { compras: fs.length, cadaDias: Math.round(med), ciclo: c.nombre, desde: restarDias(hasta, c.dias * CICLOS_A_MIRAR - 1) });
  }

  // Consumo por insumo, por día (una sola pasada), para sumar en la ventana de cada uno.
  const consumoDia = new Map();   // insumo → Map(día → $)
  const aporte = new Map();       // insumo → Map(artículo → $) para mostrar qué platos lo explican
  const sumar = (art, u, d) => {
    const v = vectores.get(art);
    if (!v || !(u > 0)) return;
    for (const [id, p] of v) {
      const $ = p * u;
      if (!consumoDia.has(id)) consumoDia.set(id, new Map());
      const m = consumoDia.get(id);
      m.set(d, (m.get(d) || 0) + $);
      if (!aporte.has(id)) aporte.set(id, new Map());
      const a = aporte.get(id);
      a.set(art, (a.get(art) || 0) + $);
    }
  };
  const sinPrecio = new Map();    // artículo → { nombre, unidades }
  const nombreArt = new Map();
  for (const r of ventas) {
    const art = Number(r.article_id), u = Number(r.u) || 0, imp = Number(r.imp) || 0, d = dia(r.day);
    nombreArt.set(art, r.nombre);
    if (imp === 0 && u > 0) {
      // Adicionado sin precio: no suma (el plato ya trae lo suyo).
      const s = sinPrecio.get(art) || { article_id: art, nombre: r.nombre, unidades: 0, conReceta: vectores.has(art) };
      s.unidades += u;
      sinPrecio.set(art, s);
      continue;
    }
    sumar(art, u, d);
  }
  for (const r of salidas) sumar(Number(r.article_id), Number(r.u) || 0, dia(r.day));

  const comprasDe = new Map();    // insumo → [{d, cant, pesos}]
  for (const r of compras) {
    const id = Number(r.insumo_id);
    if (!comprasDe.has(id)) comprasDe.set(id, []);
    comprasDe.get(id).push({ d: dia(r.fecha), cant: Number(r.cant) || 0, pesos: Number(r.pesos) || 0 });
  }

  const ids = new Set([...consumoDia.keys(), ...comprasDe.keys()]);
  const out = [];
  for (const id of ids) {
    if (elaborados.has(id)) continue;
    const i = insumo.get(id);
    if (!i) continue;
    const precio = Number(i.precio) || 0;
    const cic = cicloInsumo.get(id) || { compras: 0 };
    const base = { insumo_id: id, nombre: i.nombre, unidad: i.unidad_med, rubro: i.rubro, precio,
      compras_6m: cic.compras, cada_dias: cic.cadaDias ?? null, ciclo: cic.ciclo ?? null };
    const usaReceta = consumoDia.has(id);
    if (!cic.ciclo) {
      out.push({ ...base, estado: usaReceta ? 'sin_historia' : 'sin_receta',
        motivo: cic.compras === 0
          ? 'Sin compras en los últimos 6 meses'
          : `Comprado ${cic.compras} ${cic.compras === 1 ? 'vez' : 'veces'} en los últimos 6 meses: hacen falta ${COMPRAS_MINIMAS} compras para saber cada cuánto se repone` });
      continue;
    }
    const desde = cic.desde;
    let cant = 0, pesos = 0;
    for (const c of comprasDe.get(id) || []) if (c.d >= desde && c.d <= hasta) { cant += c.cant; pesos += c.pesos; }
    let teo$ = 0;
    for (const [d, $] of consumoDia.get(id) || []) if (d >= desde && d <= hasta) teo$ += $;
    const teo = precio > 0 ? teo$ / precio : null;
    const dif = teo != null ? cant - teo : null;
    const platos = [...(aporte.get(id) || new Map())].sort((a, b) => b[1] - a[1]).slice(0, 5)
      .map(([art, $]) => ({ article_id: art, nombre: nombreArt.get(art) || `#${art}`, unidades_insumo: precio > 0 ? $ / precio : null }));
    out.push({
      ...base, estado: usaReceta ? 'ok' : 'sin_receta', desde, hasta,
      stock_inicial: null, stock_final: null,
      comprado: cant, comprado_pesos: pesos,
      segun_recetas: teo,
      diferencia: dif,
      diferencia_pct: teo > 0 ? (dif / teo) * 100 : null,
      diferencia_pesos: dif != null ? dif * precio : null,
      platos,
    });
  }
  out.sort((a, b) => Math.abs(b.diferencia_pesos || 0) - Math.abs(a.diferencia_pesos || 0));

  const conDif = out.filter((r) => r.estado === 'ok');
  return {
    hasta,
    insumos: out,
    sinPrecio: [...sinPrecio.values()].sort((a, b) => b.unidades - a.unidades),
    resumen: {
      insumos: out.length,
      evaluados: conDif.length,
      sin_historia: out.filter((r) => r.estado === 'sin_historia').length,
      sin_receta: out.filter((r) => r.estado === 'sin_receta').length,
      de_mas_pesos: conDif.reduce((t, r) => t + Math.max(r.diferencia_pesos || 0, 0), 0),
      de_menos_pesos: conDif.reduce((t, r) => t + Math.min(r.diferencia_pesos || 0, 0), 0),
    },
  };
}

module.exports = { consumoInsumos, cicloDe, _internos: { vectoresPorArticulo } };
