// services/hoyEnTuNegocio.js
// «Hoy en tu negocio» — avisos del Inicio (pendiente #168, Diego 30/11/2026).
// Regla de Diego: cada aviso sale de datos reales y dice de dónde sale; lo que no tiene datos
// confiables no se muestra («no decir cualquier cosa»).
//
// Avisos de esta primera tanda (solo lo seguro):
//  1. Cambio de precio de un insumo que se usa en recetas: precio del medio (mediana) de las compras
//     de las últimas 3 semanas contra el de las 6 semanas anteriores, con al menos 2 compras de cada
//     lado y un cambio de 10% o más. Precio por unidad CON impuestos (IVA + internos), como el costo.
//     Comparar contra la compra anterior inventaba aumentos (verdulería por monto, cargas raras).
//  2. Carga para revisar: el mismo insumo con el mismo total al centavo en dos compras de 45 días,
//     pero con cantidades enteras que son una el doble (o el triple…) de la otra. Es la firma de una
//     unidad mal cargada (leche: $ 68.658,63 como 24 y como 48). Totales redondos ($ 4.000 de menta)
//     no cuentan: en la verdulería se compra por monto y el peso varía.
// Un insumo con carga para revisar no sale en cambios de precio (su precio está distorsionado).
//
// Nada está atado a un POS: lee compras (purchase_items), recetas y ventas (sales_daily_items).
'use strict';
const pool = require('../config/db');

const DIAS_AHORA = 21;        // ventana reciente
const DIAS_ANTES = 63;        // 21 + 6 semanas anteriores
const MIN_COMPRAS = 2;        // por ventana
const UMBRAL = 0.10;          // 10 %
const DIAS_CARGAS = 45;
const MAX_AVISOS = 5;

const num = (v) => (v == null ? null : Number(v));
const iso = (d) => (d == null ? null : (d instanceof Date ? d.toISOString().slice(0, 10) : String(d).slice(0, 10)));

/**
 * Arma los avisos con las filas que devuelve la base. Puro (sin base) para poder probarlo.
 * precios: [{ insumo_id, nombre, unidad, antes, ahora, n0, n1, desde, hasta, recetas }]
 * cargas:  [{ insumo_id, nombre, total, fecha_a, cant_a, fecha_b, cant_b, recetas }]
 * top:     [{ insumo_id, nombre, pos }]  artículos (top 20 por ventas) cuyas recetas usan el insumo
 */
function armarAvisos({ precios = [], cargas = [], top = [] }) {
  // Una carga para revisar por insumo: la más reciente.
  const porInsumo = new Map();
  for (const c of cargas) {
    const id = Number(c.insumo_id);
    const prev = porInsumo.get(id);
    if (!prev || iso(c.fecha_a) > iso(prev.fecha_a)) porInsumo.set(id, c);
  }
  const cargasRev = [...porInsumo.values()]
    .sort((a, b) => (iso(b.fecha_a) > iso(a.fecha_a) ? 1 : -1))
    .slice(0, MAX_AVISOS)
    .map((c) => {
      const fechas = [iso(c.fecha_b), iso(c.fecha_a)];
      const cants = [num(c.cant_b), num(c.cant_a)];
      return { tipo: 'carga', insumoId: Number(c.insumo_id), nombre: c.nombre, total: num(c.total), fechas, cantidades: cants, recetas: Number(c.recetas) || 0 };
    });
  const conCarga = new Set(cargasRev.map((c) => c.insumoId));

  const topPor = new Map();
  for (const t of top) {
    const id = Number(t.insumo_id);
    if (!topPor.has(id)) topPor.set(id, []);
    topPor.get(id).push({ nombre: t.nombre, pos: Number(t.pos) });
  }

  const cambios = precios
    .filter((p) => Number(p.n0) >= MIN_COMPRAS && Number(p.n1) >= MIN_COMPRAS && Number(p.antes) > 0)
    .map((p) => ({ ...p, pct: Number(p.ahora) / Number(p.antes) - 1 }))
    .filter((p) => Math.abs(p.pct) >= UMBRAL && !conCarga.has(Number(p.insumo_id)))
    // Primero lo que toca platos del Top 20, después las subas (lo que come margen) y después el cambio más grande.
    .map((p) => ({ ...p, top: (topPor.get(Number(p.insumo_id)) || []).sort((a, b) => a.pos - b.pos).slice(0, 2) }))
    .sort((a, b) => (b.top.length > 0) - (a.top.length > 0) || (b.pct > 0) - (a.pct > 0) || Math.abs(b.pct) - Math.abs(a.pct))
    .slice(0, MAX_AVISOS)
    .map((p) => ({
      tipo: 'precio', insumoId: Number(p.insumo_id), nombre: p.nombre, unidad: p.unidad || null,
      antes: Number(p.antes), ahora: Number(p.ahora), pct: Math.round(p.pct * 1000) / 10,
      desde: iso(p.desde), hasta: iso(p.hasta), recetas: Number(p.recetas) || 0, top: p.top,
    }));

  return { cambios, cargas: cargasRev };
}

async function avisosDe(businessId, db = pool) {
  const biz = Number(businessId);
  const [precios, cargas, top, base] = await Promise.all([
    db.query(
      `WITH en_recetas AS (
         SELECT ri.insumo_id, count(DISTINCT r.id) AS recetas
           FROM receta_items ri JOIN recetas r ON r.id = ri.receta_id AND r.active
          WHERE r.business_id = $1 AND ri.insumo_id IS NOT NULL
          GROUP BY 1),
       pi AS (
         SELECT p.insumo_id, p.fecha,
                p.precio * (1 + COALESCE(p.iva_tasa, 0) / 100) + COALESCE(p.imp_int_total, 0) / NULLIF(p.cantidad, 0) AS unit
           FROM purchase_items p JOIN en_recetas e ON e.insumo_id = p.insumo_id
          WHERE p.business_id = $1 AND p.precio > 0 AND p.cantidad > 0 AND p.fecha > current_date - $3::int),
       w AS (
         SELECT insumo_id,
                percentile_cont(.5) WITHIN GROUP (ORDER BY unit) FILTER (WHERE fecha >  current_date - $2::int) AS ahora,
                count(*)                                        FILTER (WHERE fecha >  current_date - $2::int) AS n1,
                percentile_cont(.5) WITHIN GROUP (ORDER BY unit) FILTER (WHERE fecha <= current_date - $2::int) AS antes,
                count(*)                                        FILTER (WHERE fecha <= current_date - $2::int) AS n0,
                min(fecha) AS desde, max(fecha) AS hasta
           FROM pi GROUP BY 1)
       SELECT w.*, e.recetas, i.nombre, i.unidad_med AS unidad
         FROM w JOIN en_recetas e USING (insumo_id) JOIN insumos i ON i.id = w.insumo_id
        WHERE w.n0 >= $4 AND w.n1 >= $4 AND w.antes > 0 AND abs(w.ahora / w.antes - 1) >= $5`,
      [biz, DIAS_AHORA, DIAS_ANTES, MIN_COMPRAS, UMBRAL]),
    db.query(
      `SELECT a.insumo_id, i.nombre, a.precio_total AS total, a.fecha AS fecha_a, a.cantidad AS cant_a,
              b.fecha AS fecha_b, b.cantidad AS cant_b,
              (SELECT count(DISTINCT r.id) FROM receta_items ri JOIN recetas r ON r.id = ri.receta_id AND r.active
                WHERE r.business_id = $1 AND ri.insumo_id = a.insumo_id)::int AS recetas
         FROM purchase_items a
         JOIN purchase_items b ON b.insumo_id = a.insumo_id AND b.business_id = a.business_id AND b.id <> a.id
          AND b.fecha BETWEEN a.fecha - $3::int AND a.fecha AND (b.fecha < a.fecha OR b.id < a.id)
          AND b.precio_total = a.precio_total
          AND b.cantidad = trunc(b.cantidad) AND b.cantidad > 0
          AND greatest(a.cantidad, b.cantidad) >= 2 * least(a.cantidad, b.cantidad)
          AND mod(greatest(a.cantidad, b.cantidad), least(a.cantidad, b.cantidad)) = 0
         JOIN insumos i ON i.id = a.insumo_id
        WHERE a.business_id = $1 AND a.fecha > current_date - $2::int
          AND a.precio_total > 0 AND mod(a.precio_total, 100) <> 0
          AND a.cantidad = trunc(a.cantidad) AND a.cantidad > 0`,
      [biz, DIAS_AHORA, DIAS_CARGAS]),
    db.query(
      `WITH v AS (
         SELECT article_id, max(article_name) AS nombre, rank() OVER (ORDER BY sum(amount) DESC) AS pos
           FROM sales_daily_items WHERE business_id = $1 AND day > current_date - 30
          GROUP BY article_id)
       SELECT DISTINCT ri.insumo_id, v.nombre, v.pos
         FROM v JOIN recetas r ON r.article_id = v.article_id AND r.business_id = $1 AND r.active
         JOIN receta_items ri ON ri.receta_id = r.id
        WHERE v.pos <= 20 AND ri.insumo_id IS NOT NULL`,
      [biz]),
    db.query(
      `SELECT (SELECT count(*) FROM purchase_items WHERE business_id = $1 AND fecha > current_date - $2::int)::int AS compras,
              (SELECT count(*) FROM recetas WHERE business_id = $1 AND active)::int AS recetas`,
      [biz, DIAS_ANTES]),
  ]);

  const { cambios, cargas: cargasRev } = armarAvisos({ precios: precios.rows, cargas: cargas.rows, top: top.rows });
  return {
    ok: true,
    regla: { diasAhora: DIAS_AHORA, diasAntes: DIAS_ANTES, umbralPct: UMBRAL * 100, minCompras: MIN_COMPRAS },
    base: base.rows[0] || { compras: 0, recetas: 0 },
    cambios,
    cargas: cargasRev,
  };
}

module.exports = { avisosDe, armarAvisos, DIAS_AHORA, DIAS_ANTES, UMBRAL, MIN_COMPRAS };
