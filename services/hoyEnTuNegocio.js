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
//  3. Ventas de un plato (área Ventas): artículos del Top 20 (ventas en $ de los 30 días anteriores)
//     cuyas unidades de la última semana cerrada (lunes a domingo) cambiaron 20% o más contra la
//     semana anterior, con al menos 20 unidades en alguna de las dos. Solo si las ventas del domingo
//     ya entraron. Lleva la foto del plato si la receta tiene una con link (las fotos guardadas
//     adentro de la base no viajan: pesan).
//  4. Cumpleaños (área Equipo): empleados activos de la nómina con fecha de nacimiento hoy
//     (hora de Argentina). Diego 30/11/2026, idea de Martín.
//  5. Receta para revisar (área Recetas, Diego 04/12/2026: «necesito un sector que me diga estas cosas»;
//     a la H. simple con cheddar le faltaba el medallón y nadie se dio cuenta). Recetas vendidas en los
//     últimos 30 días cuyo costo (% del precio) es menos del 60 % del de las demás de su subrubro (subrubro
//     con 5 o más recetas, mediana entre 5 % y 80 %), o menos del 85 % y además les falta un insumo que
//     llevan 7 de cada 10 del subrubro y que pesa (≥ 25 % del costo típico). Ordenadas por ventas, hasta 10.
//     «No le falta nada» (Diego 10/12/2026) guarda su costo % como el correcto (hoy_recetas_ok): no vuelve
//     a salir mientras la receta no baje más de un 10 % de ese costo.
//  6. «A revisar» de Artículos (Diego 10/12/2026: «no quiero que aparezcan individualmente sino como un
//     lote»): un solo aviso con cuántos artículos hay y por qué (cuesta más de lo que se cobra, costo %
//     muy alto, vende y no tiene costo).
// Cada aviso lleva su área (compras, ventas, equipo, recetas): las noticias se arman por área (#169).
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
const VENTAS_MIN_UNIDADES = 20;
const VENTAS_UMBRAL = 0.20;
const MAX_VENTAS = 3;
const MAX_RECETAS = 10;
const COSTO_PCT_ALTO = 45; // igual que COSTO_PCT_ALTO del front (vista «A revisar» de Artículos)
const BAJA_OK = 0.9; // una receta marcada «No le falta nada» vuelve si su costo % baja más de un 10 %

const num = (v) => (v == null ? null : Number(v));
const iso = (d) => (d == null ? null : (d instanceof Date ? d.toISOString().slice(0, 10) : String(d).slice(0, 10)));

/**
 * Arma los avisos con las filas que devuelve la base. Puro (sin base) para poder probarlo.
 * precios: [{ insumo_id, nombre, unidad, antes, ahora, n0, n1, desde, hasta, recetas }]
 * cargas:  [{ insumo_id, nombre, total, fecha_a, cant_a, fecha_b, cant_b, recetas }]
 * top:     [{ insumo_id, nombre, pos }]  artículos (top 20 por ventas) cuyas recetas usan el insumo
 */
function armarVentas(filas = []) {
  return filas
    .map((v) => {
      const q0 = Number(v.q0) || 0; const q1 = Number(v.q1) || 0;
      return { ...v, q0, q1, m0: Number(v.m0) || 0, m1: Number(v.m1) || 0, pct: q0 > 0 ? q1 / q0 - 1 : null };
    })
    .filter((v) => Math.max(v.q0, v.q1) >= VENTAS_MIN_UNIDADES && v.q0 > 0 && Math.abs(v.pct) >= VENTAS_UMBRAL)
    .sort((a, b) => Math.abs(b.m1 - b.m0) - Math.abs(a.m1 - a.m0))
    .slice(0, MAX_VENTAS)
    .map((v) => ({
      tipo: 'ventas', area: 'ventas', articleId: Number(v.article_id), nombre: v.nombre, pos: Number(v.pos),
      antes: v.q0, ahora: v.q1, pct: Math.round(v.pct * 1000) / 10, montoAntes: v.m0, montoAhora: v.m1,
      desde: iso(v.desde), hasta: iso(v.hasta),
      foto: typeof v.foto === 'string' && /^https?:\/\//.test(v.foto) ? v.foto : null,
    }));
}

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
      return { tipo: 'carga', area: 'compras', insumoId: Number(c.insumo_id), nombre: c.nombre, total: num(c.total), fechas, cantidades: cants, recetas: Number(c.recetas) || 0 };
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
      tipo: 'precio', area: 'compras', insumoId: Number(p.insumo_id), nombre: p.nombre, unidad: p.unidad || null,
      antes: Number(p.antes), ahora: Number(p.ahora), pct: Math.round(p.pct * 1000) / 10,
      desde: iso(p.desde), hasta: iso(p.hasta), recetas: Number(p.recetas) || 0, top: p.top,
    }));

  return { cambios, cargas: cargasRev };
}

async function avisosDe(businessId, db = pool) {
  const biz = Number(businessId);
  const [precios, cargas, top, base, ventas, cumples, recetas, recetasOk, aRevisar] = await Promise.all([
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
    // Ventas: última semana cerrada (lun–dom) contra la anterior, artículos del Top 20.
    db.query(
      `WITH h AS (SELECT (now() AT TIME ZONE 'America/Argentina/Buenos_Aires')::date AS hoy),
       sem AS (SELECT date_trunc('week', hoy)::date - 7 AS d1, date_trunc('week', hoy)::date - 1 AS h1 FROM h),
       ok AS (SELECT 1 FROM sales_daily_items, sem WHERE business_id = $1 AND day = sem.h1 LIMIT 1),
       top AS (
         SELECT article_id, rank() OVER (ORDER BY sum(amount) DESC) AS pos
           FROM sales_daily_items, sem WHERE business_id = $1 AND day BETWEEN sem.h1 - 29 AND sem.h1
          GROUP BY article_id),
       s AS (
         SELECT article_id, max(article_name) AS nombre,
                COALESCE(sum(qty)    FILTER (WHERE day >= sem.d1), 0) AS q1,
                COALESCE(sum(qty)    FILTER (WHERE day <  sem.d1), 0) AS q0,
                COALESCE(sum(amount) FILTER (WHERE day >= sem.d1), 0) AS m1,
                COALESCE(sum(amount) FILTER (WHERE day <  sem.d1), 0) AS m0
           FROM sales_daily_items, sem
          WHERE business_id = $1 AND day BETWEEN sem.d1 - 7 AND sem.h1
          GROUP BY article_id)
       SELECT s.*, t.pos, sem.d1 AS desde, sem.h1 AS hasta,
              (SELECT COALESCE(r.foto, r.fotos->>0) FROM recetas r
                WHERE r.article_id = s.article_id AND r.business_id = $1 AND r.active LIMIT 1) AS foto
         FROM s JOIN top t USING (article_id) CROSS JOIN sem
        WHERE t.pos <= 20 AND EXISTS (SELECT 1 FROM ok)`,
      [biz]),
    // Cumpleaños de hoy (nómina propia o la vinculada).
    db.query(
      `WITH n AS (SELECT COALESCE((SELECT origen_business_id FROM rrhh_nomina_vinculo WHERE business_id = $1), $1) AS id),
       h AS (SELECT (now() AT TIME ZONE 'America/Argentina/Buenos_Aires')::date AS hoy)
       SELECT e.id, e.nombre, e.apellido, e.sector
         FROM rrhh_empleados e, n, h
        WHERE e.business_id = n.id AND e.activo AND e.fecha_nacimiento IS NOT NULL
          AND extract(month FROM e.fecha_nacimiento) = extract(month FROM h.hoy)
          AND extract(day FROM e.fecha_nacimiento) = extract(day FROM h.hoy)
        ORDER BY e.nombre`,
      [biz]).catch(() => ({ rows: [] })), // si la migración 178 todavía no corrió, sin cumpleaños
    // Recetas para revisar: costo muy por debajo de su subrubro (aviso 5).
    db.query(
      `WITH v AS (SELECT article_id, sum(amount) AS m FROM sales_daily_items
                   WHERE business_id = $1 AND day > current_date - 30 GROUP BY 1 HAVING sum(amount) > 0),
       f AS (SELECT r.id, r.article_id, ma.nombre, ma.subrubro AS sub, ma.precio::float8 AS precio,
                    (r.costo_total / NULLIF(r.porciones, 0))::float8 AS costo,
                    (r.costo_total / NULLIF(r.porciones, 0))::float8 / ma.precio::float8 AS fc
               FROM recetas r JOIN maxi_articles ma ON ma.articulo_id = r.article_id AND ma.business_id = r.business_id
              WHERE r.business_id = $1 AND r.active AND r.es_promo IS NOT TRUE AND r.servicio IS NULL
                AND ma.precio > 0 AND r.costo_total > 0 AND COALESCE(ma.subrubro, '') <> ''),
       med AS (SELECT sub, count(*) AS n, percentile_cont(.5) WITHIN GROUP (ORDER BY fc) AS m,
                      percentile_cont(.5) WITHIN GROUP (ORDER BY costo) AS mc
                 FROM f GROUP BY sub HAVING count(*) >= 5),
       c AS (SELECT f.*, med.m AS med, med.mc, med.n, v.m AS ventas
               FROM f JOIN med USING (sub) JOIN v USING (article_id)
              WHERE med.m BETWEEN 0.05 AND 0.8 AND f.fc < med.m * 0.85)
       SELECT c.article_id, c.nombre, c.sub, c.precio, c.fc, c.med, c.n, c.ventas, falta.nombre AS falta, falta.cant AS falta_en
         FROM c
         LEFT JOIN LATERAL (
           SELECT max(i.nombre) AS nombre, count(DISTINCT ri.receta_id) AS cant
             FROM f f2 JOIN receta_items ri ON ri.receta_id = f2.id JOIN insumos i ON i.id = ri.insumo_id
            WHERE f2.sub = c.sub AND ri.insumo_id IS NOT NULL
              AND NOT EXISTS (SELECT 1 FROM receta_items x WHERE x.receta_id = c.id AND x.insumo_id = ri.insumo_id)
            GROUP BY ri.insumo_id
           HAVING count(DISTINCT ri.receta_id) >= 0.7 * c.n AND avg(ri.cantidad * ri.costo_unitario) >= 0.25 * c.mc
            ORDER BY avg(ri.cantidad * ri.costo_unitario) DESC LIMIT 1) falta ON true
        WHERE c.fc < c.med * 0.6 OR falta.nombre IS NOT NULL
        ORDER BY c.ventas DESC
        LIMIT $2`,
      [biz, MAX_RECETAS * 3]).catch((e) => { console.warn('[hoy] recetas para revisar:', e.message); return { rows: [] }; }),
    // Recetas que el usuario marcó «No le falta nada» (Diego 10/12/2026), con el costo % de ese momento.
    db.query('SELECT article_id, fc::float8 AS fc FROM hoy_recetas_ok WHERE business_id = $1', [biz])
      .catch(() => ({ rows: [] })), // si la migración 194 todavía no corrió, ninguna confirmada
    // «A revisar» de Artículos como UN aviso con la cantidad (aviso 6): mismo criterio que la vista
    // (utils/articuloGruposEspeciales.js del front): costo de la receta (o el del POS) contra el precio
    // efectivo (manual en article_price_config / app_articles si existe, si no el del POS), excluyendo
    // discontinuados tanto en `articulos` como en `app_articles_ids`.
    db.query(
      `WITH disc AS (
              SELECT (e->>'id')::bigint AS id
                FROM agrupaciones ag, jsonb_array_elements(ag.articulos) e
               WHERE ag.business_id = $1 AND ag.nombre ~* '^\\s*(dis|des)continuad'
                 AND jsonb_typeof(ag.articulos) = 'array' AND (e->>'id') ~ '^-?\\d+$'
              UNION
              SELECT x::bigint AS id
                FROM agrupaciones ag, jsonb_array_elements_text(ag.app_articles_ids) x
               WHERE ag.business_id = $1 AND ag.nombre ~* '^\\s*(dis|des)continuad'
                 AND jsonb_typeof(ag.app_articles_ids) = 'array' AND x ~ '^-?\\d+$'
            ),
            v AS (SELECT article_id, sum(amount) AS m FROM sales_daily_items
                   WHERE business_id = $1 AND day > current_date - 30 GROUP BY 1 HAVING sum(amount) > 0),
            a AS (SELECT ma.articulo_id,
                         COALESCE(
                           NULLIF(apc.precio_manual, 0),
                           CASE WHEN ma.articulo_id < 0 THEN NULLIF(aa.price, 0) END,
                           ma.precio
                         )::float8 AS precio,
                         v.m AS ventas,
                         COALESCE(NULLIF(CASE WHEN r.porciones > 1 THEN r.costo_total / r.porciones ELSE r.costo_total END, 0),
                                  ma.costo)::float8 AS costo
                    FROM maxi_articles ma
                    LEFT JOIN article_price_config apc
                      ON apc.business_id = ma.business_id AND apc.scope = 'articulo'
                     AND apc.scope_id = ma.articulo_id::text
                    LEFT JOIN app_articles aa
                      ON aa.business_id = ma.business_id AND aa.id = ma.articulo_id AND ma.articulo_id < 0
                    LEFT JOIN LATERAL (SELECT costo_total, porciones FROM recetas
                                        WHERE business_id = ma.business_id AND article_id = ma.articulo_id AND active
                                        ORDER BY id DESC LIMIT 1) r ON true
                    LEFT JOIN v ON v.article_id = ma.articulo_id
                   WHERE ma.business_id = $1 AND ma.is_active IS NOT FALSE
                     AND NOT EXISTS (SELECT 1 FROM disc WHERE disc.id = ma.articulo_id)),
            m AS (SELECT CASE WHEN costo > 0 AND precio > 0 THEN
                                CASE WHEN costo > precio THEN 'supera' WHEN costo / precio * 100 > ${COSTO_PCT_ALTO} THEN 'alto' END
                              WHEN ventas IS NOT NULL THEN 'sinCosto' END AS motivo, ventas
                    FROM a)
       SELECT motivo, count(*)::int AS n, COALESCE(sum(ventas), 0)::float8 AS ventas,
              (SELECT COALESCE(sum(m), 0)::float8 FROM v) AS total
         FROM m WHERE motivo IS NOT NULL GROUP BY motivo`,
      [biz]).catch((e) => { console.warn('[hoy] a revisar:', e.message); return { rows: [] }; }),
  ]);
  // Una receta confirmada no vuelve mientras su costo % no baje más de un 10 % de lo confirmado.
  const oks = new Map(recetasOk.rows.map((r) => [Number(r.article_id), Number(r.fc)]));
  const recetasVivas = recetas.rows
    .filter((r) => !oks.has(Number(r.article_id)) || Number(r.fc) < oks.get(Number(r.article_id)) * BAJA_OK)
    .slice(0, MAX_RECETAS);

  const { cambios, cargas: cargasRev } = armarAvisos({ precios: precios.rows, cargas: cargas.rows, top: top.rows });
  return {
    ok: true,
    regla: { diasAhora: DIAS_AHORA, diasAntes: DIAS_ANTES, umbralPct: UMBRAL * 100, minCompras: MIN_COMPRAS },
    base: base.rows[0] || { compras: 0, recetas: 0 },
    cambios,
    cargas: cargasRev,
    ventas: armarVentas(ventas.rows),
    recetas: recetasVivas.map((r) => ({
      tipo: 'receta', area: 'recetas', articleId: Number(r.article_id), nombre: r.nombre, subrubro: r.sub,
      pct: Math.round(Number(r.fc) * 1000) / 10, pctSubrubro: Math.round(Number(r.med) * 1000) / 10,
      precio: Number(r.precio) || 0, fc: Number(r.fc), otras: Number(r.n) - 1, falta: r.falta || null, faltaEn: r.falta_en != null ? Number(r.falta_en) : null,
    })),
    aRevisar: armarARevisar(aRevisar.rows),
    cumples: cumples.rows.map((e) => ({ tipo: 'cumple', area: 'equipo', empleadoId: Number(e.id), nombre: e.nombre, apellido: e.apellido || null, sector: e.sector || null })),
  };
}

// «A revisar» en un solo aviso: { n, supera, alto, sinCosto, ventasSinCosto, pctSinCosto } o null.
function armarARevisar(filas = []) {
  if (!filas.length) return null;
  const out = { n: 0, supera: 0, alto: 0, sinCosto: 0, ventasSinCosto: 0, pctSinCosto: 0 };
  for (const f of filas) {
    out[f.motivo] = Number(f.n) || 0;
    out.n += Number(f.n) || 0;
    if (f.motivo === 'sinCosto') {
      out.ventasSinCosto = Number(f.ventas) || 0;
      out.pctSinCosto = Number(f.total) > 0 ? Math.round((Number(f.ventas) / Number(f.total)) * 1000) / 10 : 0;
    }
  }
  return out.n ? out : null;
}

// «No le falta nada»: guarda el costo % actual de la receta como el correcto (y deshacer).
async function confirmarReceta({ businessId, articleId, userId = null }, db = pool) {
  const { rows } = await db.query(
    `SELECT ma.nombre, ((r.costo_total / NULLIF(r.porciones, 0)) / NULLIF(ma.precio, 0))::float8 AS fc
       FROM recetas r JOIN maxi_articles ma ON ma.articulo_id = r.article_id AND ma.business_id = r.business_id
      WHERE r.business_id = $1 AND r.article_id = $2 AND r.active LIMIT 1`, [businessId, articleId]);
  const r = rows[0];
  if (!r || !(r.fc > 0)) return null;
  await db.query(
    `INSERT INTO hoy_recetas_ok (business_id, article_id, fc, user_id) VALUES ($1, $2, $3, $4)
     ON CONFLICT (business_id, article_id) DO UPDATE SET fc = EXCLUDED.fc, user_id = EXCLUDED.user_id, confirmado_en = NOW()`,
    [businessId, articleId, r.fc, userId]);
  return { nombre: r.nombre, fc: r.fc };
}
async function desconfirmarReceta({ businessId, articleId }, db = pool) {
  const { rows } = await db.query(
    `DELETE FROM hoy_recetas_ok k USING maxi_articles ma
      WHERE k.business_id = $1 AND k.article_id = $2 AND ma.business_id = k.business_id AND ma.articulo_id = k.article_id
      RETURNING ma.nombre`, [businessId, articleId]);
  return rows[0] || null;
}

module.exports = { avisosDe, armarARevisar, confirmarReceta, desconfirmarReceta, BAJA_OK, armarAvisos, armarVentas, DIAS_AHORA, DIAS_ANTES, UMBRAL, MIN_COMPRAS };
