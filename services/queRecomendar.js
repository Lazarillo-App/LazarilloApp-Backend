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
//
// Por tipo de plato y por persona (Diego 15/12/2026: «eso se sabe resolviendo para cuántos rinde cada
// plato o si es principal, entrada o picoteo»): en la comida, cada plato compite con los de su TIPO
// (principal, para compartir, entrada o picoteo, acompañamiento, kids, postre), deducido del subrubro;
// y lo que deja se divide por los comensales. Si la receta no tiene cargado para cuántos rinde (está en
// 1), un plato para compartir usa el SUGERIDO: su precio ÷ el precio del principal del medio del
// negocio, redondeado (mínimo 2). Diego: «sugerencia, y en la receta hasta tanto se corrija».
// Bebidas, tragos y cafetería siguen comparándose por rubro.
// Nada atado a un POS: ventas de sales_daily_items, artículos de maxi_articles (tabla común de
// artículos del POS), recetas de Lazarillo.
'use strict';
// La base se pide recién al usarla: clasificar() se prueba sin base.
const base = () => require('../config/db');

const DIAS = 30;
const MIN_RUBRO = 4;
const MIN_UNIDADES = 4;
const MAX_INGREDIENTES = 12;
// Platos por grupo que salen (pantalla, mozos y mail) si el dueño no eligió otro tope (− / +).
const TOPE = 8;
const TOPE_MAX = 20;
const ADICIONAL = 0.3; // un artículo que cuesta menos del 30 % del precio típico del rubro es un adicional (extra cheddar)

// Tipo de plato por el nombre del subrubro (sirve para cualquier POS; lo que no se reconoce queda
// en su rubro). 'afuera' = no es un plato para recomendar (adicionales, elaborados, festejos…).
const TIPOS = [
  ['afuera', /adicional|extra|elaborad|panader|festejo|para llevar|promoci|sin precio|marketplace|insumo/i],
  ['compartir', /compartir|tabla|picada|degustaci|balde/i],
  ['picoteo', /finger|picoteo|entrada|tapeo|snack/i],
  ['acompanamiento', /guarni|acompa/i],
  ['kids', /kid|infant|niñ/i],
  ['postre', /postre|pasteler|dulce/i],
  ['principal', /hamburg|sandw|burrito|sangu|al plato|ensalad|wrap|pizza|pasta|milanes|principal|plato|carne|pollo|minuta/i],
];
const NOMBRE_TIPO = { principal: 'Principales', compartir: 'Para compartir', picoteo: 'Entradas y picoteo',
  acompanamiento: 'Acompañamientos', kids: 'Kids', postre: 'Postres' };
const ES_BEBIDA = /bebid|coctel|trago|cafe|vino|cervez|barra|drink/i;
function tipoDe(subrubro, rubro) {
  if (ES_BEBIDA.test(String(rubro || ''))) return null;
  const s = String(subrubro || '');
  for (const [t, re] of TIPOS) if (re.test(s)) return t;
  return null;
}

/** Para cuántos rinde: lo cargado en la receta si es más de 1; si no, el sugerido de un plato para
 *  compartir (precio ÷ precio del principal del medio, mínimo 2); si no, 1. */
function comensalesDe({ cargados, tipo, precio, precioPrincipal }) {
  const c = Number(cargados) || 0;
  if (c > 1) return { comensales: c, sugerido: false };
  if (tipo === 'compartir' && precio > 0 && precioPrincipal > 0) {
    return { comensales: Math.min(10, Math.max(2, Math.round(precio / precioPrincipal))), sugerido: true };
  }
  return { comensales: 1, sugerido: false };
}

const medianaDe = (xs) => {
  const a = [...xs].sort((x, y) => x - y); const k = Math.floor(a.length / 2);
  return a.length % 2 ? a[k] : (a[k - 1] + a[k]) / 2;
};

/**
 * Clasifica las filas de un negocio. Puro (sin base) para poder probarlo.
 * filas: [{ article_id, nombre, rubro, subrubro, u, m, costo, ingredientes }]
 */
function clasificar(filas = [], { precioPrincipal = 0, juntos = new Map() } = {}) {
  const porRubro = new Map();
  for (const f of filas) {
    const u = Number(f.u) || 0; const m = Number(f.m) || 0; const costo = Number(f.costo) || 0;
    if (u <= 0 || m <= 0 || costo <= 0) continue;
    const tipo = tipoDe(f.subrubro, f.rubro);
    if (tipo === 'afuera') continue;
    const propio = tipo ? NOMBRE_TIPO[tipo] : (f.rubro || 'Sin rubro').trim();
    // Rubros juntados por el dueño: se comparan y se muestran juntos, bajo el rubro elegido.
    const rubro = juntos.get(propio) || propio;
    const precio = m / u;
    const { comensales, sugerido } = comensalesDe({ cargados: f.comensales, tipo, precio: Number(f.precio_lista) || precio, precioPrincipal });
    const p = { articleId: Number(f.article_id), nombre: f.nombre, subrubro: f.subrubro || null, unidades: Math.round(u),
      precio, costo, comensales, comensalesSugerido: sugerido, deja: (precio - costo) / comensales,
      ingredientes: Array.isArray(f.ingredientes) ? f.ingredientes.slice(0, MAX_INGREDIENTES) : [] };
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
      p.mueve = p.deja * p.comensales * p.unidades;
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

/** Precio de lista del plato principal del medio del negocio (para sugerir cuántos rinde una tabla). */
async function precioPrincipalDe(biz, db = base()) {
  const { rows } = await db.query(
    `SELECT subrubro, categoria, precio::float8 AS precio FROM maxi_articles
      WHERE business_id = $1 AND is_active IS NOT FALSE AND precio > 0 AND COALESCE(subrubro, '') <> ''`, [biz]);
  const ps = rows.filter((r) => tipoDe(r.subrubro, r.categoria) === 'principal').map((r) => r.precio);
  return ps.length ? medianaDe(ps) : 0;
}

/** Para la receta: cuántos comensales sugerir (o null) para un artículo. */
async function comensalesSugeridoDe(biz, articleId, cargados, db = base()) {
  if (Number(cargados) > 1) return null;
  const { rows: [a] } = await db.query(
    'SELECT subrubro, categoria, precio::float8 AS precio FROM maxi_articles WHERE business_id = $1 AND articulo_id = $2', [biz, articleId]);
  if (!a || tipoDe(a.subrubro, a.categoria) !== 'compartir') return null;
  const r = comensalesDe({ cargados, tipo: 'compartir', precio: a.precio, precioPrincipal: await precioPrincipalDe(biz, db) });
  return r.sugerido ? r.comensales : null;
}

async function queRecomendar(businessId, { staff = false } = {}, db = base()) {
  const biz = Number(businessId);
  const { rows } = await db.query(
    `WITH v AS (SELECT article_id, sum(qty)::float8 AS u, sum(amount)::float8 AS m
                  FROM sales_daily_items
                 WHERE business_id = $1 AND day > current_date - $2::int
                 GROUP BY 1 HAVING sum(qty) > 0 AND sum(amount) > 0),
          hist AS (SELECT EXISTS (SELECT 1 FROM sales_daily_items WHERE business_id = $1 AND day <= current_date - $2::int) AS hay)
     SELECT v.article_id, ma.nombre, ma.categoria AS rubro, ma.subrubro, v.u, v.m, r.comensales, ma.precio::float8 AS precio_lista,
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
       JOIN LATERAL (SELECT id, business_id, costo_total, porciones, comensales FROM recetas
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
  const precioPrincipal = await precioPrincipalDe(biz, db);
  // Por rubro: tope de platos por grupo, si se recomienda y con qué rubro se junta (Diego 16/12/2026).
  const { rows: cfg } = await db.query('SELECT rubro, tope, tope_rec, activo, junto_a, titulo FROM recomendar_rubros WHERE business_id = $1', [biz]);
  const juntos = new Map();
  for (const c of cfg) if (c.junto_a && c.junto_a !== c.rubro) juntos.set(c.rubro, c.junto_a);
  // Sin cadenas: si el destino también está juntado, va al destino final.
  for (const [k, v] of juntos) { let d = v; const vistos = new Set([k]); while (juntos.has(d) && !vistos.has(d)) { vistos.add(d); d = juntos.get(d); } juntos.set(k, d); }
  const rubros = clasificar(rows, { precioPrincipal, juntos });
  for (const r of rubros) r.juntados = [...juntos].filter(([, d]) => d === r.nombre).map(([k]) => k);
  // «Este no» (Diego 16/12/2026): los platos que el dueño sacó no se ofrecen ni van al mail; entra el que
  // sigue. Siguen contando para los cortes (la mediana no se mueve) y en la matriz del dueño.
  const { rows: exc } = await db.query('SELECT article_id FROM recomendar_excluidos WHERE business_id = $1', [biz]);
  const sacados = new Set(exc.map((r) => Number(r.article_id)));
  for (const r of rubros) for (const p of r.platos) if (sacados.has(p.articleId)) p.excluido = true;
  const deRubro = new Map(cfg.map((c) => [c.rubro, c]));
  for (const r of rubros) {
    const c = deRubro.get(r.nombre);
    r.tope = Math.min(TOPE_MAX, Math.max(1, Number(c?.tope) || TOPE));
    r.topeRec = r.tope;  // Un solo tope para Estrellas y Recomendá (Diego 16/12/2026); tope_rec queda sin uso.
    // Nombre que se ve y sale en el mail: el que eligió el dueño o, si tiene rubros juntados, todos.
    r.tituloPropio = !!(c?.titulo && String(c.titulo).trim());
    r.titulo = r.tituloPropio ? String(c.titulo).trim() : [r.nombre, ...(r.juntados || [])].join(' + ');
    r.activo = c ? c.activo !== false : true;
  }
  // Rotación (Diego 16/12/2026): el 20 % de abajo de cada lista (mínimo 1 lugar) se turna entre los platos
  // que quedan afuera, uno distinto en cada período de envío (por defecto, cada mes). Los de arriba quedan
  // fijos. Pantalla, mozos y mail usan el mismo período, así que cambian juntos el día del envío.
  const { rows: [rep] } = await db.query('SELECT frecuencia FROM reparto_config WHERE business_id = $1', [biz]).catch(() => ({ rows: [] }));
  const turno = turnoDe(rep?.frecuencia);
  for (const r of rubros) rotar(r, turno);
  const conReceta = rubros.reduce((s, r) => s + r.n, 0);
  return {
    ok: true,
    dias: DIAS,
    desde: tot?.desde || null,
    hasta: tot?.hasta || null,
    vendidos: tot?.vendidos || 0,
    clasificados: conReceta,
    conImportes: !staff,
    rubros: staff
      ? sinImportes(rubros).filter((r) => r.activo).map((r) => ({ ...r, platos: r.platos.filter((p) => !p.excluido) }))
      : rubros,
  };
}


// ── Rotación ─────────────────────────────────────────────────────────────────────────────────────────
const ROTA = 0.2;
/** Número de período de envío para hoy (Buenos Aires): cambia cada mes, quincena o semana. */
function turnoDe(frecuencia = 'mensual', hoy = new Date()) {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Argentina/Buenos_Aires', year: 'numeric', month: '2-digit', day: '2-digit' })
    .formatToParts(hoy).filter((x) => x.type !== 'literal').map((x) => [x.type, Number(x.value)]));
  const meses = p.year * 12 + (p.month - 1);
  if (frecuencia === 'quincenal') return meses * 2 + (p.day >= 16 ? 1 : 0);
  if (frecuencia === 'semanal') return Math.floor((Date.UTC(p.year, p.month - 1, p.day) / 86400000 + 3) / 7);
  return meses;
}

/** Reordena Estrellas y Recomendá para que los primeros `tope` sean los que salen este período. */
function rotar(r, turno) {
  const tope = Number(r.tope) || 8;
  const otros = r.platos.filter((p) => p.excluido || !['estrella', 'empujar'].includes(p.cuadrante));
  const listas = ['estrella', 'empujar'].map((q) => {
    const L = r.platos.filter((p) => !p.excluido && p.cuadrante === q);
    if (L.length <= tope) return L;
    const k = Math.max(1, Math.round(tope * ROTA));
    const fijos = L.slice(0, tope - k);
    const cand = L.slice(tope - k);
    const elegidos = [];
    for (let i = 0; i < k; i++) {
      const p = cand[((turno * k + i) % cand.length + cand.length) % cand.length];
      if (!elegidos.includes(p)) elegidos.push(p);
    }
    for (const p of elegidos) p.rota = true;
    return [...fijos, ...elegidos, ...cand.filter((p) => !elegidos.includes(p))];
  });
  r.platos = [...listas[0], ...listas[1], ...otros];
}

module.exports = { queRecomendar, clasificar, sinImportes, tipoDe, comensalesDe, comensalesSugeridoDe, precioPrincipalDe, DIAS, MIN_RUBRO, MIN_UNIDADES, TOPE, TOPE_MAX, turnoDe, rotar };
