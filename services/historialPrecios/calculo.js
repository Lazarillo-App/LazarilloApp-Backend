// Historial de precios de venta (Diego 17/12/2026): cuentas puras, sin base de datos.
//  * reconstruirArticulo: arma los cambios de precio pasados de un artículo con sus ventas por día.
//  * precioEnFecha: el precio que tenía un artículo un día dado, leyendo el historial.
// Lo usan services/historialPrecios/reconstruccion.js (carga hacia atrás) y
// services/gestion/render/aumentosHistorial.js (detección de aumentos de la Canasta).
'use strict';

const DIA = 86_400_000;
const sumarDias = (f, n) => new Date(Date.parse(f) + n * DIA).toISOString().slice(0, 10);
const diasEntre = (a, b) => Math.round((Date.parse(b) - Date.parse(a)) / DIA);

const OPC = {
  ventana: 21,        // días que se miran para decidir el precio "de lista" de cada momento
  recientes: 35,      // días antes del corte para comparar con el precio actual
  minUnidades: 10,    // unidades a precio exacto que necesita un artículo para reconstruirlo
  minCambio: 3,       // unidades al precio nuevo para aceptar un cambio
  minDias: 2,         // días distintos en que tiene que aparecer un precio para tomarlo como de lista
  minParte: 0.15,     // parte de lo vendido en la ventana que tiene que ser a ese precio
  maxVueltas: 2,      // si el precio sube y baja más veces que esto, el canal es ruido y no se usa
  tolerancia: 0.005,  // diferencias menores a 0,5% no son cambio
};

const distinto = (a, b, tol) => Math.abs(a - b) > tol * Math.max(a, b);

/** Precio más vendido (en unidades) de una lista de { p, u }. */
function moda(obs) {
  const m = new Map();
  for (const o of obs) m.set(o.p, (m.get(o.p) || 0) + o.u);
  let mejor = null; let total = 0;
  for (const [p, u] of m) { total += u; if (!mejor || u > mejor.u || (u === mejor.u && p > mejor.p)) mejor = { p, u }; }
  return mejor ? { p: mejor.p, u: mejor.u, total, parte: mejor.u / total } : null;
}

/**
 * Precio de lista de una ventana: obs { f, p, u }. Los descuentos (socios, promos, mesas con rebaja)
 * bajan el precio, nunca lo suben; por eso es el precio MÁS ALTO que tenga apoyo: que aparezca en al
 * menos minDias días, con minCambio unidades y minParte de lo vendido. Si ninguno lo tiene, el más vendido.
 */
function precioDeLista(obs, o = OPC) {
  if (!obs.length) return null;
  const m = new Map();
  let total = 0;
  for (const x of obs) {
    if (!m.has(x.p)) m.set(x.p, { u: 0, dias: new Set() });
    const e = m.get(x.p); e.u += x.u; e.dias.add(x.f); total += x.u;
  }
  let mejor = null;
  for (const [p, e] of m) {
    if (p % 10 !== 0) continue; // los precios de lista son redondos; 2016 o 1666 son descuentos
    if (e.dias.size < o.minDias || e.u < o.minCambio || e.u < o.minParte * total) continue;
    if (!mejor || p > mejor.p) mejor = { p, u: e.u };
  }
  if (mejor) return { p: mejor.p, u: mejor.u, total };
  const md = moda(obs);
  return { p: md.p, u: md.u, total, flojo: true }; // sin precio de lista claro: no cuenta como cambio
}

/**
 * Cambios de precio en UN canal (lista de precios): filas { f: 'YYYY-MM-DD', p, u } solo con ventas
 * a precio exacto (todas las unidades del día al mismo precio). Devuelve
 * { inicial, cambios: [{ fecha, anterior, nuevo }] } en precios de ese canal.
 */
function cambiosDelCanal(filas, opc = {}) {
  const o = { ...OPC, ...opc };
  const obs = filas.filter((r) => r.u > 0 && r.p > 0).map((r) => ({ f: r.f, p: r.p, u: r.u }))
    .sort((a, b) => (a.f < b.f ? -1 : a.f > b.f ? 1 : 0));
  if (!obs.length) return { inicial: null, cambios: [] };
  const diasOrd = [...new Set(obs.map((x) => x.f))];
  const enRango = (desde, hasta) => obs.filter((x) => x.f >= desde && x.f < hasta);

  const ini = precioDeLista(enRango(diasOrd[0], sumarDias(diasOrd[0], o.ventana)), o);
  let actual = ini.p;
  const cambios = [];
  for (const d of diasOrd) {
    const desde = sumarDias(d, -o.ventana + 1);
    const l = precioDeLista(enRango(desde, sumarDias(d, 1)), o);
    if (!l || l.flojo || !distinto(l.p, actual, o.tolerancia)) continue;
    // Desde qué día rige: el primer día de la ventana en que se vendió a ese precio.
    const inicio = (enRango(desde, sumarDias(d, 1)).find((x) => x.p === l.p) || { f: d }).f;
    // Confirmación: si hay ventas entre 1 y 5 semanas después, tiene que seguir siendo el precio de lista.
    // (si después sube otra vez, vale igual; si vuelve para atrás, era ruido).
    const despues = precioDeLista(enRango(sumarDias(inicio, 7), sumarDias(inicio, 35)), o);
    if (despues && !despues.flojo && distinto(despues.p, l.p, o.tolerancia)
        && (l.p > actual ? despues.p < l.p : despues.p > l.p)) continue;
    const ult = cambios[cambios.length - 1];
    if (ult && ult.fecha >= inicio) {
      ult.nuevo = l.p;
    } else {
      cambios.push({ fecha: inicio, anterior: actual, nuevo: l.p });
    }
    actual = l.p;
  }
  return { inicial: ini.p, cambios: cambios.filter((c) => distinto(c.anterior, c.nuevo, o.tolerancia)) };
}

/** Cuántas veces el precio cambia de dirección (sube y después baja, o al revés). */
function vueltas(cambios) {
  let n = 0;
  for (let i = 1; i < cambios.length; i++) {
    const a = Math.sign(cambios[i - 1].nuevo - cambios[i - 1].anterior);
    const b = Math.sign(cambios[i].nuevo - cambios[i].anterior);
    if (a && b && a !== b) n++;
  }
  return n;
}

const redondear = (v, escala) => (escala === 1 ? v : Math.round(v * escala / 10) * 10);

/**
 * Reconstruye el historial de un artículo.
 *  filas: [{ k: canal, f: 'YYYY-MM-DD', p: precio unitario exacto, u: unidades }]
 *  precioActual: el precio de venta que tiene hoy en Lazarillo
 *  hasta: 'YYYY-MM-DD' (solo se miran ventas anteriores)
 * Elige el canal cuyo precio reciente es el actual (o, si ninguno, el más vendido, llevado a la
 * escala del precio actual) y devuelve { canal, escala, cambios: [{ fecha, anterior, nuevo }] } o null.
 */
function reconstruirArticulo(filas, precioActual, hasta, opc = {}) {
  const o = { ...OPC, ...opc };
  if (!(precioActual > 0)) return null;
  const porCanal = new Map();
  for (const r of filas) {
    if (r.f >= hasta) continue;
    if (!porCanal.has(r.k)) porCanal.set(r.k, []);
    porCanal.get(r.k).push(r);
  }
  const candidatos = [];
  for (const [k, fs] of porCanal) {
    const total = fs.reduce((s, r) => s + r.u, 0);
    if (total < o.minUnidades) continue;
    const ultimo = fs.reduce((mx, r) => (r.f > mx ? r.f : mx), fs[0].f);
    const corte = sumarDias(ultimo, -o.recientes);
    const rec = precioDeLista(fs.filter((r) => r.f > corte), o);
    if (!rec) continue;
    const escala = precioActual / rec.p;
    if (escala < 0.5 || escala > 2.5) continue;
    const { cambios } = cambiosDelCanal(fs, o);
    candidatos.push({
      k, total, cambios, reciente: rec.p, vueltas: vueltas(cambios),
      igual: !distinto(rec.p, precioActual, o.tolerancia), lejania: Math.abs(Math.log(escala)),
    });
  }
  // El canal más prolijo (el precio no va y viene); después, el que hoy tiene el precio actual; después,
  // el más parecido; a igualdad, el más vendido.
  candidatos.sort((a, b) => (a.vueltas - b.vueltas) || (b.igual - a.igual) || (a.lejania - b.lejania) || (b.total - a.total));
  const c = candidatos[0];
  if (!c || c.vueltas > o.maxVueltas) return null;
  const escala = c.igual ? 1 : precioActual / c.reciente;
  const cambios = c.cambios;
  return {
    canal: c.k,
    escala: escala === 1 ? 1 : Number(escala.toFixed(4)),
    cambios: cambios
      .map((x) => ({ fecha: x.fecha, anterior: redondear(x.anterior, escala), nuevo: redondear(x.nuevo, escala) }))
      .filter((x) => x.anterior !== x.nuevo),
  };
}

/**
 * Precio de un artículo en una fecha. historial: renglones { fecha, precio_anterior, precio_nuevo }
 * ordenados por fecha (y id). Si no hay renglones hasta esa fecha, vale el precio anterior del primer
 * cambio posterior; si no hay ninguno, el precio actual.
 */
function precioEnFecha(historial, fecha, precioActual) {
  let previo = null;
  for (const h of historial) {
    if (h.fecha <= fecha) previo = h; else {
      if (previo) return Number(previo.precio_nuevo);
      return h.precio_anterior != null ? Number(h.precio_anterior) : Number(h.precio_nuevo);
    }
  }
  return previo ? Number(previo.precio_nuevo) : (precioActual != null ? Number(precioActual) : null);
}

module.exports = { OPC, moda, precioDeLista, vueltas, cambiosDelCanal, reconstruirArticulo, precioEnFecha, sumarDias, diasEntre };

/**
 * Ventanas de aumento leídas del historial de precios (Diego 17/12/2026: mirar el precio de cada
 * producto, no el promedio cobrado). Para cada semana candidata w (lunes) y cada artículo vendido en
 * las 8 semanas anteriores: rel = precio 4 semanas después (w+27) / precio el domingo anterior a w.
 * Cuatro semanas porque los locales no cambian toda la carta el mismo día (calibrado con el Bar y
 * Comercio, dic-25 a nov-26: marca las mismas fechas que se ven en los precios de lista).
 * Devuelve las mismas ventanas que usa detectarSemanas ({ semana, grupo, n, suben, variacion }) y,
 * por semana, la fracción de artículos que subieron de precio dentro de esa semana.
 *  articulos: [{ codigo, grupo, historial: [{ fecha, precio_anterior, precio_nuevo }], actual,
 *               peso: (semana) => importe vendido en las 8 semanas anteriores, cubierto: (fecha) => bool }]
 */
function ventanasDesdeHistorial(semanas, articulos) {
  const ventanas = [];
  const subenSemanal = new Map();
  for (const w of semanas) {
    const antes = sumarDias(w, -1);
    const despues = sumarDias(w, 27);
    const finSemana = sumarDias(w, 6);
    const porGrupo = new Map();
    let total = 0; let subenEnLaSemana = 0;
    for (const a of articulos) {
      const peso = a.peso(w);
      if (!(peso > 0) || !a.cubierto(w)) continue;
      const p0 = precioEnFecha(a.historial, antes, a.actual);
      const p1 = precioEnFecha(a.historial, despues, a.actual);
      if (!(p0 > 0) || !(p1 > 0)) continue;
      const rel = p1 / p0;
      if (rel < 0.7 || rel > 1.6) continue;
      if (!porGrupo.has(a.grupo)) porGrupo.set(a.grupo, []);
      porGrupo.get(a.grupo).push({ peso, rel });
      total++;
      if (precioEnFecha(a.historial, finSemana, a.actual) > p0 * 1.005) subenEnLaSemana++;
    }
    for (const [grupo, xs] of porGrupo) {
      ventanas.push({ semana: w, grupo, ...medir(xs) });
    }
    subenSemanal.set(w, total ? subenEnLaSemana / total : 0);
  }
  return { ventanas, subenSemanal };
}

function medir(xs) {
  const sp = xs.reduce((s, x) => s + x.peso, 0);
  return {
    n: xs.length,
        // Parte de lo vendido (no de la cantidad de artículos) que subió: con el historial se ven también
    // los artículos chicos que no cambiaron, y un aumento de carta mueve sobre todo a los que más se venden.
    suben: xs.filter((x) => x.rel > 1.005).reduce((s, x) => s + x.peso, 0) / sp,
    variacion: Math.exp(xs.reduce((s, x) => s + x.peso * Math.log(x.rel), 0) / sp) - 1,
  };
}

/** Cuánto subió la carta en la semana w, en total y por agrupación (como medirAumento). */
function medirDesdeHistorial(w, articulos) {
  const { ventanas } = ventanasDesdeHistorial([w], articulos);
  const detalle = {};
  const todos = [];
  for (const v of ventanas) if (v.n >= 5) detalle[v.grupo] = v.variacion;
  for (const a of articulos) {
    const peso = a.peso(w);
    if (!(peso > 0) || !a.cubierto(w)) continue;
    const p0 = precioEnFecha(a.historial, sumarDias(w, -1), a.actual);
    const p1 = precioEnFecha(a.historial, sumarDias(w, 27), a.actual);
    if (!(p0 > 0) || !(p1 > 0) || p1 / p0 < 0.7 || p1 / p0 > 1.6) continue;
    todos.push({ peso, rel: p1 / p0 });
  }
  return { pct: todos.length >= 5 ? medir(todos).variacion : null, detalle };
}

module.exports.ventanasDesdeHistorial = ventanasDesdeHistorial;
module.exports.medirDesdeHistorial = medirDesdeHistorial;

/**
 * Aumentos de la carta semana por semana (Diego 18/12/2026: «corregime todos los avisos»). Las ventanas
 * de 4 semanas de arriba juntaban dos aumentos cercanos en uno (Comercio ago-25 y sep-25) y la fecha
 * podía caer en una semana sin cambios. Acá, para cada semana w (lunes): cuánto cambió el precio de la
 * carta entre el domingo anterior y el domingo de esa semana, pesando cada artículo por lo vendido en las
 * 8 semanas anteriores. Las semanas seguidas que suben (≥ 0,3%) forman un aumento (los locales cambian
 * la carta de a partes, en 2 o 3 semanas) si en total la carta subió ≥ 1,5% con al menos 3 artículos,
 * o ≥ 1% con 20 artículos o más (una tanda grande de cambios chicos). La fecha es la semana que más subió.
 *  semanas: lunes a mirar (todas las que tienen cambios). articulos: como en ventasDesdeHistorial.
 *  Devuelve [{ fecha, desde, hasta, pct, detalle: { grupo: pct }, cambios }].
 */
const AUM = { semanaMin: 0.003, total: 0.015, minArticulos: 3, tanda: 20, totalTanda: 0.01 };

function cambioCarta(articulos, w, desde, hasta) {
  const antes = sumarDias(desde, -1);
  const despues = sumarDias(hasta, 6);
  let peso = 0; let suma = 0; let cambios = 0;
  const grupos = new Map();
  for (const a of articulos) {
    const pe = a.peso(w);
    if (!(pe > 0) || !a.cubierto(desde)) continue;
    const p0 = precioEnFecha(a.historial, antes, a.actual);
    const p1 = precioEnFecha(a.historial, despues, a.actual);
    if (!(p0 > 0) || !(p1 > 0)) continue;
    const r = p1 / p0;
    if (r < 0.5 || r > 2) continue;
    peso += pe; suma += pe * (r - 1);
    if (r > 1 + OPC.tolerancia) cambios++;
    const g = grupos.get(a.grupo) || { peso: 0, suma: 0, n: 0 };
    g.peso += pe; g.suma += pe * (r - 1); g.n++;
    grupos.set(a.grupo, g);
  }
  const detalle = {};
  for (const [grupo, g] of grupos) if (g.n >= 5 && g.peso > 0) detalle[grupo] = g.suma / g.peso;
  return { pct: peso > 0 ? suma / peso : 0, cambios, detalle };
}

function aumentosPorSemana(semanas, articulos, opc = AUM) {
  const ws = [...new Set(semanas)].sort();
  const sem = ws.map((w) => ({ w, ...cambioCarta(articulos, w, w, w) }));
  const out = [];
  let tramo = [];
  const cerrar = () => {
    if (!tramo.length) return;
    const desde = tramo[0].w; const hasta = tramo[tramo.length - 1].w;
    const total = cambioCarta(articulos, desde, desde, hasta);
    const pico = tramo.reduce((m, s) => (s.pct > m.pct ? s : m), tramo[0]);
    if ((total.pct >= opc.total && total.cambios >= opc.minArticulos)
        || (total.pct >= opc.totalTanda && total.cambios >= opc.tanda)) {
      out.push({ fecha: pico.w, desde, hasta, pct: total.pct, detalle: total.detalle, cambios: total.cambios });
    }
    tramo = [];
  };
  for (const s of sem) {
    const sigue = tramo.length && diasEntre(tramo[tramo.length - 1].w, s.w) === 7;
    if (s.pct >= opc.semanaMin) {
      if (!sigue) cerrar();
      tramo.push(s);
    } else cerrar();
  }
  cerrar();
  return out;
}

module.exports.AUM = AUM;
module.exports.cambioCarta = cambioCarta;
module.exports.aumentosPorSemana = aumentosPorSemana;
