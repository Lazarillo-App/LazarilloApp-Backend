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
//   suyo en la receta. Salvo que su receta reste algo (reemplazos armados a mano): esos cuentan. Se devuelve aparte («adicionados sin precio») para decidir artículo por artículo.
//   (Emparejar por ticket y la guarnición a elección: #239.)
//
//   Ritmo de carga: cada insumo se evalúa hasta donde su proveedor ya tiene comprobantes cargados (hay
//   proveedores que se cargan una vez al mes); lo que todavía no se cargó no se marca como faltante.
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
    // Las líneas en negativo cuentan (Diego: «a veces en las recetas resto»): «Sin guarnición» −230 g de
    // papa, «Mini César» −1 guarnición. Restan del insumo.
    const c = Number(l.costo) || 0;
    if (!c) continue;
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
  // `via` es el camino (elaborados / artículos intermedios) para el detalle por receta (Diego 17/12/2026).
  const repartir = (recId, pesos, destino, prof, via, destinoVia) => {
    const total = sumaReceta(recId);
    if (!total) return;
    for (const l of porReceta.get(recId) || []) {
      const p = pesos * (l.costo / total);
      if (prof < 8 && l.articulo != null && recDeArt.has(l.articulo)) repartir(recDeArt.get(l.articulo), p, destino, prof + 1, [...via, { tipo: 'articulo', id: l.articulo }], destinoVia);
      else if (prof < 8 && l.insumo != null && recDeIns.has(l.insumo)) repartir(recDeIns.get(l.insumo), p, destino, prof + 1, [...via, { tipo: 'elaborado', id: l.insumo }], destinoVia);
      else if (l.insumo != null) {
        destino.set(l.insumo, (destino.get(l.insumo) || 0) + p);
        const k = via.map((x) => `${x.tipo}:${x.id}`).join('>');
        if (!destinoVia.has(l.insumo)) destinoVia.set(l.insumo, new Map());
        const m = destinoVia.get(l.insumo);
        m.set(k, { via, pesos: (m.get(k)?.pesos || 0) + p });
      }
    }
  };
  const vectores = new Map();   // article_id → Map(insumo → $ por unidad vendida)
  const caminos = new Map();    // article_id → Map(insumo → Map(camino → { via, pesos por unidad }))
  const conResta = new Set();   // artículos cuya receta resta algo: son reemplazos, cuentan aunque vayan a $ 0
  for (const [art, recId] of recDeArt) {
    if ((porReceta.get(recId) || []).some((l) => l.costo < 0)) conResta.add(art);
    const porUnidad = sumaReceta(recId) / Math.max(info.get(recId).porciones, 1);
    const v = new Map(), cv = new Map();
    repartir(recId, porUnidad, v, 0, [], cv);
    if (v.size) { vectores.set(art, v); caminos.set(art, cv); }
  }
  return { vectores, caminos, conResta, elaborados: new Set(recDeIns.keys()) };
}

/**
 * @param {{ businessId:number, hasta?:string }} p
 * @returns {Promise<{hasta:string, insumos:object[], sinPrecio:object[], resumen:object}>}
 */
async function consumoInsumos({ businessId, hasta = null, detalleInsumoId = null }) {
  businessId = Number(businessId);
  hasta = hasta || ayerAR();
  const { getOrgBizIds } = require('./costoRecetaService');
  const org = await getOrgBizIds(businessId, pool);
  const desdeHistoria = restarDias(hasta, MESES_HISTORIA * 30);
  const desdeVentas = restarDias(hasta, CICLOS_A_MIRAR * 90);

  const [{ vectores, caminos, conResta, elaborados }, { rows: ins }, { rows: fechas }, { rows: compras }, { rows: ventas }, { rows: salidas }] = await Promise.all([
    vectoresPorArticulo(businessId, org),
    pool.query(
      `SELECT i.id, i.nombre, i.unidad_med, i.rubro, COALESCE(NULLIF(icl.precio, 0), i.precio_ref) AS precio
         FROM insumos i LEFT JOIN insumo_costos_local icl ON icl.insumo_id = i.id AND icl.business_id = $1
        WHERE i.business_id = ANY($2::int[])`, [businessId, org]),
    pool.query(
      `SELECT pi.insumo_id, pi.fecha::date AS fecha, p.proveedor_id FROM purchase_items pi
         LEFT JOIN purchases p ON p.id = pi.purchase_id
        WHERE pi.business_id = $1 AND pi.insumo_id IS NOT NULL AND pi.cantidad > 0 AND pi.fecha BETWEEN $2 AND $3
        GROUP BY 1, 2, 3 ORDER BY 1, 2`, [businessId, desdeHistoria, hasta]),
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

  // Ritmo de carga (Diego 16/12/2026): hay proveedores que se cargan una sola vez al mes. Cada insumo
  // se evalúa hasta donde su proveedor principal ya tiene comprobantes cargados, no hasta ayer: lo que
  // todavía no se cargó no es un faltante. «Hasta dónde está cargado» = su último comprobante.
  const fechasDe = new Map();
  const provDe = new Map();          // insumo → Map(proveedor → veces)
  const cargadoHasta = new Map();    // proveedor → último día con comprobante
  for (const r of fechas) {
    const id = Number(r.insumo_id), f = dia(r.fecha), pv = r.proveedor_id != null ? Number(r.proveedor_id) : null;
    if (!fechasDe.has(id)) fechasDe.set(id, []);
    const fs = fechasDe.get(id);
    const t = Date.parse(f);
    if (fs[fs.length - 1] !== t) fs.push(t);
    if (pv != null) {
      if (!provDe.has(id)) provDe.set(id, new Map());
      provDe.get(id).set(pv, (provDe.get(id).get(pv) || 0) + 1);
      if (!cargadoHasta.has(pv) || cargadoHasta.get(pv) < f) cargadoHasta.set(pv, f);
    }
  }
  const hastaDe = (id) => {
    const m = provDe.get(id);
    if (!m) return hasta;
    const principal = [...m].sort((a, b) => b[1] - a[1])[0][0];
    const c = cargadoHasta.get(principal);
    return c && c < hasta ? c : hasta;
  };
  const cicloInsumo = new Map();
  for (const [id, fs] of fechasDe) {
    if (fs.length < COMPRAS_MINIMAS) { cicloInsumo.set(id, { compras: fs.length }); continue; }
    const gaps = fs.slice(1).map((f, i) => (f - fs[i]) / 86400e3).sort((a, b) => a - b);
    const med = gaps[Math.floor(gaps.length / 2)];
    const c = cicloDe(med);
    const ultima = ymd(new Date(fs[fs.length - 1]));
    const hastaI = hastaDe(id);
    // Su proveedor sigue cargando comprobantes y este insumo no aparece hace más de 2 ciclos: rompe el ritmo.
    const diasSinComprar = Math.round((Date.parse(`${hastaI}T00:00:00Z`) - fs[fs.length - 1]) / 86400e3);
    cicloInsumo.set(id, { compras: fs.length, cadaDias: Math.round(med), ciclo: c.nombre,
      hasta: hastaI, desde: restarDias(hastaI, c.dias * CICLOS_A_MIRAR - 1),
      ultima, atrasada: diasSinComprar > Math.max(2 * med, 7) });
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
    if (imp === 0 && u > 0 && !conResta.has(art)) {
      // Adicionado sin precio: no suma (el plato ya trae lo suyo). Si su receta resta algo (un reemplazo
      // armado a mano, «Mini César» = ensalada − guarnición), sí cuenta.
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
      compras_6m: cic.compras, cada_dias: cic.cadaDias ?? null, ciclo: cic.ciclo ?? null,
      ultima_compra: cic.ultima ?? null, compra_atrasada: !!cic.atrasada && consumoDia.has(id) };
    const usaReceta = consumoDia.has(id);
    if (!cic.ciclo) {
      out.push({ ...base, estado: usaReceta ? 'sin_historia' : 'sin_receta',
        motivo: cic.compras === 0
          ? 'Sin compras en los últimos 6 meses'
          : `Comprado ${cic.compras} ${cic.compras === 1 ? 'vez' : 'veces'} en los últimos 6 meses: hacen falta ${COMPRAS_MINIMAS} compras para saber cada cuánto se repone` });
      continue;
    }
    const desde = cic.desde, hastaI = cic.hasta;
    let cant = 0, pesos = 0;
    for (const c of comprasDe.get(id) || []) if (c.d >= desde && c.d <= hastaI) { cant += c.cant; pesos += c.pesos; }
    let teo$ = 0;
    for (const [d, $] of consumoDia.get(id) || []) if (d >= desde && d <= hastaI) teo$ += $;
    const teo = precio > 0 ? teo$ / precio : null;
    const dif = teo != null ? cant - teo : null;
    const platos = [...(aporte.get(id) || new Map())].sort((a, b) => b[1] - a[1]).slice(0, 5)
      .map(([art, $]) => ({ article_id: art, nombre: nombreArt.get(art) || `#${art}`, unidades_insumo: precio > 0 ? $ / precio : null }));
    out.push({
      ...base, estado: usaReceta ? 'ok' : 'sin_receta', desde, hasta: hastaI,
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

  if (detalleInsumoId != null) {
    const det = detallePorReceta({ id: Number(detalleInsumoId), fila: out.find((r) => r.insumo_id === Number(detalleInsumoId)) || null,
      vectores, caminos, conResta, ventas, salidas, insumo, nombreArt, dia, hasta });
    if (det.insumo) det.insumo.equivalencia = await equivalenciaEnUnidad(Number(detalleInsumoId));
    return det;
  }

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

/**
 * Detalle de «según recetas» de un insumo (Diego 17/12/2026: «apretar en según recetas y que me diga
 * cuántos usó en cada receta, para encontrar las fallas»). Mismas ventas, salidas, ventana y recetas que
 * la fila de «A revisar»: la suma de `unidades` de todas las recetas da exactamente `segun_recetas`.
 */
function detallePorReceta({ id, fila, vectores, caminos, conResta, ventas, salidas, insumo, nombreArt, dia, hasta }) {
  const i = insumo.get(id);
  if (!i) return { insumo: null, recetas: [] };
  const precio = Number(i.precio) || 0;
  const desde = fila?.desde || null, hastaI = fila?.hasta || hasta;
  const enVentana = (d) => (!desde || d >= desde) && d <= hastaI;
  const porArt = new Map();   // artículo → { vendidas, salidas, sin_precio }
  const acum = (art) => { if (!porArt.has(art)) porArt.set(art, { vendidas: 0, salidas: 0, sin_precio: 0 }); return porArt.get(art); };
  for (const r of ventas) {
    const art = Number(r.article_id);
    if (!vectores.get(art)?.has(id)) continue;
    const d = dia(r.day);
    if (!enVentana(d)) continue;
    const u = Number(r.u) || 0, imp = Number(r.imp) || 0;
    if (!(u > 0)) continue;
    // Igual que el cálculo principal: lo adicionado a $ 0 no suma (salvo reemplazos con resta).
    if (imp === 0 && !conResta.has(art)) acum(art).sin_precio += u;
    else acum(art).vendidas += u;
  }
  for (const r of salidas) {
    const art = Number(r.article_id);
    if (!vectores.get(art)?.has(id)) continue;
    const u = Number(r.u) || 0;
    if (!(u > 0) || !enVentana(dia(r.day))) continue;
    acum(art).salidas += u;
  }
  const nombreVia = (x) => (x.tipo === 'elaborado' ? (insumo.get(x.id)?.nombre || `Elaborado #${x.id}`) : (nombreArt.get(x.id) || `Artículo #${x.id}`));
  const recetas = [];
  for (const [art, c] of porArt) {
    const u = c.vendidas + c.salidas;
    if (!(u > 0) && !(c.sin_precio > 0)) continue;
    const porUnidad$ = vectores.get(art).get(id);
    const total$ = porUnidad$ * u;
    const vias = [...(caminos.get(art)?.get(id) || new Map()).values()]
      .filter((x) => x.via.length)
      .sort((a, b) => Math.abs(b.pesos) - Math.abs(a.pesos))
      .map((x) => ({ camino: x.via.map(nombreVia), por_unidad: precio > 0 ? x.pesos / precio : null }));
    recetas.push({
      article_id: art, nombre: nombreArt.get(art) || `Artículo #${art}`,
      vendidas: c.vendidas, salidas: c.salidas, sin_precio: c.sin_precio,
      por_unidad: precio > 0 ? porUnidad$ / precio : null,
      unidades: precio > 0 ? total$ / precio : null,
      pesos: total$,
      via: vias,
    });
  }
  recetas.sort((a, b) => Math.abs(b.pesos) - Math.abs(a.pesos));
  const suma = recetas.reduce((t, r) => t + (r.unidades || 0), 0);
  for (const r of recetas) r.pct = suma ? ((r.unidades || 0) / suma) * 100 : null;
  return {
    insumo: { insumo_id: id, nombre: i.nombre, unidad: i.unidad_med, precio },
    fila,
    desde, hasta: hastaI,
    suma_unidades: suma,
    recetas,
  };
}

// Una equivalencia del insumo («Rodaja» = 60 gr) medida en su unidad de compra, para traducir
// «0,071 u» de pan de molde a «1 rodaja» (Diego 17/12/2026). Un insumo por unidad necesita el
// contenido del envase (pan de 850 gr) para pasar de gramos a panes.
async function equivalenciaEnUnidad(insumoId) {
  const { tamanoUnidad } = require('./unidades');
  const [{ rows: eqs }, { rows: [ins] }] = await Promise.all([
    pool.query(`SELECT nombre, contenido, unidad FROM insumo_equivalencias WHERE insumo_id = $1 ORDER BY id`, [insumoId]),
    pool.query(`SELECT unidad_med, contenido_envase, unidad_envase FROM insumos WHERE id = $1`, [insumoId]),
  ]);
  if (!ins || !eqs?.length) return null;
  const tamCompra = tamanoUnidad(ins.unidad_med);
  const env = Number(ins.contenido_envase) > 0 ? tamanoUnidad(ins.unidad_envase) : null;
  for (const e of eqs) {
    const t = tamanoUnidad(e.unidad);
    if (!t || !(t.valor > 0) || t.familia === 'u') continue;
    const contenido = (Number(e.contenido) || 0) * t.valor;
    let enUnidad = null;
    if (tamCompra && tamCompra.familia === t.familia) enUnidad = contenido / tamCompra.valor;
    else if (env && env.familia === t.familia) enUnidad = contenido / (Number(ins.contenido_envase) * env.valor);
    if (enUnidad > 0) return { nombre: String(e.nombre || '').trim(), en_unidad: enUnidad };
  }
  return null;
}

module.exports = { consumoInsumos, cicloDe, _internos: { vectoresPorArticulo } };
