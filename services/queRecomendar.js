// services/queRecomendar.js
// «Qué recomendar» — estrategia de venta del negocio (Diego 15/12/2026).
// Para mozos y para quien arma el contenido de redes: qué conviene mostrar y ofrecer.
// Diego: «esto aplica para mozos también, es estrategia de venta del restaurante, no solo para
// marketing». Los platos nuevos no entran.
//
// Método (ingeniería de menú), dentro de cada rubro del POS (comida con comida, bebida con bebida),
// con las ventas de los últimos 30 días:
//   · Deja por plato = precio promedio cobrado (ventas ÷ unidades) − costo de la receta (por porción).
//   · Vende mucho  = unidades ≥ las del plato del medio del rubro (la mediana).
//   · Deja mucho   = deja por plato ≥ lo que deja el plato del medio del rubro.
// La mediana (y no el 70 % del promedio de Kasavana y Smith) porque los rubros largos tienen muchos
// platos que casi no salen y bajaban tanto el corte que un plato de 25 por mes ya era «popular».
// Cuadrantes: estrella (mucho y mucho), empujar (deja mucho, vende poco), no_gastar (vende mucho,
// deja poco), no_mostrar (poco y poco). Dentro de cada uno, ordenados por lo que mueven en el mes.
// Los platos nuevos (sin ventas antes de los 30 días) no entran: todavía no se sabe dónde caen.
// Los que se vendieron menos de 4 veces en el mes (casi fuera de carta) no entran.
// Los adicionales (precio por debajo del 30 % del típico del rubro) quedan afuera.
// Solo platos con receta cargada (sin costo no se puede saber cuánto dejan) y rubros con 4 o más.
// El Staff (mozos, CM) ve el cuadrante y los ingredientes, nunca precios, costos ni lo que deja.
// Nada atado a un POS: ventas de sales_daily_items, artículos de maxi_articles (tabla común de
// artículos del POS), recetas de Lazarillo.
'use strict';
// La base se pide recién al usarla: clasificar() se prueba sin base.
const base = () => require('../config/db');

const DIAS = 30;
const MIN_RUBRO = 4;
const MIN_UNIDADES = 4;
const MAX_INGREDIENTES = 12;
const ADICIONAL = 0.3; // un artículo que cuesta menos del 30 % del precio típico del rubro es un adicional (extra cheddar)

const medianaDe = (xs) => {
  const a = [...xs].sort((x, y) => x - y); const k = Math.floor(a.length / 2);
  return a.length % 2 ? a[k] : (a[k - 1] + a[k]) / 2;
};

/**
 * Clasifica las filas de un negocio. Puro (sin base) para poder probarlo.
 * filas: [{ article_id, nombre, rubro, subrubro, u, m, costo, ingredientes }]
 */
function clasificar(filas = []) {
  const porRubro = new Map();
  for (const f of filas) {
    const u = Number(f.u) || 0; const m = Number(f.m) || 0; const costo = Number(f.costo) || 0;
    if (u <= 0 || m <= 0 || costo <= 0) continue;
    const rubro = (f.rubro || 'Sin rubro').trim();
    const precio = m / u;
    const p = { articleId: Number(f.article_id), nombre: f.nombre, subrubro: f.subrubro || null, unidades: Math.round(u),
      precio, costo, deja: precio - costo, ingredientes: Array.isArray(f.ingredientes) ? f.ingredientes.slice(0, MAX_INGREDIENTES) : [] };
    if (!porRubro.has(rubro)) porRubro.set(rubro, []);
    porRubro.get(rubro).push(p);
  }
  const rubros = [];
  for (const [nombre, todos] of porRubro) {
    // Los adicionales y extras no se recomiendan ni se comparan con los platos.
    const precios = todos.map((p) => p.precio).sort((a, b) => a - b);
    const mediana = precios[Math.floor(precios.length / 2)] || 0;
    const platos = todos.filter((p) => p.precio >= mediana * ADICIONAL && p.unidades >= MIN_UNIDADES);
    if (platos.length < MIN_RUBRO) continue;
    const ut = platos.reduce((s, p) => s + p.unidades, 0);
    const umbralUnidades = medianaDe(platos.map((p) => p.unidades));
    const umbralDeja = medianaDe(platos.map((p) => p.deja));
    for (const p of platos) {
      const vende = p.unidades >= umbralUnidades; const deja = p.deja >= umbralDeja;
      p.cuadrante = vende ? (deja ? 'estrella' : 'no_gastar') : (deja ? 'empujar' : 'no_mostrar');
      p.mueve = p.deja * p.unidades;
    }
    platos.sort((a, b) => b.mueve - a.mueve);
    rubros.push({ nombre, n: platos.length, unidades: ut, umbralUnidades, umbralDeja, platos });
  }
  rubros.sort((a, b) => b.platos.reduce((s, p) => s + p.mueve, 0) - a.platos.reduce((s, p) => s + p.mueve, 0));
  return rubros;
}

/** Saca importes para el Staff: ve el cuadrante, las unidades y los ingredientes. */
function sinImportes(rubros) {
  return rubros.map(({ umbralDeja, ...r }) => ({
    ...r,
    platos: r.platos.map(({ precio, costo, deja, mueve, ...p }) => p),
  }));
}

async function queRecomendar(businessId, { staff = false } = {}, db = base()) {
  const biz = Number(businessId);
  const { rows } = await db.query(
    `WITH v AS (SELECT article_id, sum(qty)::float8 AS u, sum(amount)::float8 AS m
                  FROM sales_daily_items
                 WHERE business_id = $1 AND day > current_date - $2::int
                 GROUP BY 1 HAVING sum(qty) > 0 AND sum(amount) > 0),
          hist AS (SELECT EXISTS (SELECT 1 FROM sales_daily_items WHERE business_id = $1 AND day <= current_date - $2::int) AS hay)
     SELECT v.article_id, ma.nombre, ma.categoria AS rubro, ma.subrubro, v.u, v.m,
            (r.costo_total / NULLIF(r.porciones, 0))::float8 AS costo,
            (SELECT array_agg(n ORDER BY o) FROM (
               SELECT DISTINCT ON (lower(nom)) nom AS n, ord AS o FROM (
                 SELECT COALESCE(i.nombre, a2.nombre, ri.nombre_insumo_maxi) AS nom, COALESCE(ri.orden, 999) AS ord
                   FROM receta_items ri
                   LEFT JOIN insumos i ON i.id = ri.insumo_id
                   LEFT JOIN maxi_articles a2 ON a2.business_id = r.business_id AND a2.articulo_id = ri.article_ref_id
                  WHERE ri.receta_id = r.id AND ri.secreto IS NOT TRUE AND COALESCE(ri.cantidad, 0) > 0) t
                WHERE nom IS NOT NULL AND nom !~* '^[[:space:]]*guarnici[oó]n manual' ORDER BY lower(nom), ord) z) AS ingredientes
       FROM v
       JOIN maxi_articles ma ON ma.business_id = $1 AND ma.articulo_id = v.article_id
       JOIN LATERAL (SELECT id, business_id, costo_total, porciones FROM recetas
                      WHERE business_id = $1 AND article_id = v.article_id AND active
                        AND es_promo IS NOT TRUE AND servicio IS NULL AND costo_total > 0
                      ORDER BY id DESC LIMIT 1) r ON true
       CROSS JOIN hist
      -- Los nuevos no entran (Diego): sin ventas antes de la ventana. Si el negocio no tiene historia
      -- más vieja, entran todos (si no, la pantalla quedaría vacía el primer mes).
      WHERE NOT hist.hay OR EXISTS (SELECT 1 FROM sales_daily_items s2
                                     WHERE s2.business_id = $1 AND s2.article_id = v.article_id AND s2.day <= current_date - $2::int)`,
    [biz, DIAS]);
  const { rows: [tot] } = await db.query(
    `SELECT count(DISTINCT article_id)::int AS vendidos, (current_date - $2::int + 1)::text AS desde, current_date::text AS hasta
       FROM sales_daily_items WHERE business_id = $1 AND day > current_date - $2::int AND qty > 0`, [biz, DIAS]);
  const rubros = clasificar(rows);
  const conReceta = rubros.reduce((s, r) => s + r.n, 0);
  return {
    ok: true,
    dias: DIAS,
    desde: tot?.desde || null,
    hasta: tot?.hasta || null,
    vendidos: tot?.vendidos || 0,
    clasificados: conReceta,
    conImportes: !staff,
    rubros: staff ? sinImportes(rubros) : rubros,
  };
}

module.exports = { queRecomendar, clasificar, sinImportes, DIAS, MIN_RUBRO, MIN_UNIDADES };
