// Gastos del mes en curso por rubro, con las subas de temporada (Diego 10/12/2026: «las proyecciones
// de gastos contemplan los aguinaldos de junio y diciembre…?» y «cómo harías una solución que incluya
// cualquier suba de este tipo?»). Un solo cálculo, en el servidor: lo usan el Panel y el celular.
//
// Por cada rubro (menos Mercaderías, que va por food cost):
//   · Lo normal = promedio de los 3 meses anteriores, crucen o no de año (enero mira oct–dic), sin el
//     aguinaldo ni sus cargas (un mes con aguinaldo no infla los siguientes).
//     Un mes todavía a medio cargar no cuenta (ver `completo`).
//   · Índice del mes = lo de ese mes un año antes ÷ lo normal de sus 3 meses anteriores. Entra solo si es
//     una suba clara (> 1,10) en los DOS años anteriores (se toma la menor). Así aprende cualquier suba de
//     calendario (aguinaldo, gas en invierno, paritaria, seguro anual). Con un solo año no entra: probado
//     contra lo real de Container Bar (mar 2025–oct 2026), un solo año empeoraba el error de 15 % a 23 %
//     (lo de un mes suelto del año pasado tiene demasiadas cosas de una sola vez).
//   · Objetivo = lo normal × índice. Sin dos años de historia no se ajusta (índice 1).
//   · Piso legal (junio y diciembre): si en los últimos 6 meses hay sueldos cargados, lo normal + medio
//     sueldo (la mitad del sueldo habitual —mediana del semestre— de cada empleado, o del total si no se
//     identifica; el mejor mes daba de más por meses cargados dobles) +
//     sus cargas con la proporción cargas ÷ sueldos del propio negocio (sin cargas cargadas, no se
//     inventa un %). Si la historia da más, manda la historia.
// Las pantallas siguen poniendo el piso de lo cargado + lo que falta cargar (proyeccionGastos.js).
'use strict';

const UMBRAL = 1.10;
const esMercaderia = (r) => /mercader/i.test(r);
const clave = (t) => `${Math.floor(t / 12)}-${String((t % 12) + 1).padStart(2, '0')}`;
const mediana = (xs) => { const o = [...xs].sort((a, b) => a - b); const n = o.length; return n % 2 ? o[(n - 1) / 2] : (o[n / 2 - 1] + o[n / 2]) / 2; };
const prom = (xs) => (xs.length ? xs.reduce((s, x) => s + x, 0) / xs.length : 0);

/**
 * Puro. `meses`: { 'YYYY-MM': { [rubro]: { total, sac, carga, sueldo, empleados: { [key]: monto } } } }
 * con los meses cerrados anteriores (hasta 27 para atrás). Devuelve null sin historia.
 */
function calcularObjetivos({ meses, anio, mes }) {
  const t0 = anio * 12 + (mes - 1);
  const totalMes = (t) => Object.entries(meses[clave(t)] ?? {}).reduce((s, [r, x]) => s + (esMercaderia(r) ? 0 : x.total), 0);
  const activo = (t) => Math.abs(totalMes(t)) > 0.5;
  // Un mes a medio cargar (sueldos que todavía no entraron) no es «lo normal»: cuenta si llega al 60 %
  // de la mediana de sus 3 meses anteriores (Bar, nov 2026 a 10/12: $ 26,5 M contra ~$ 54 M).
  const completo = (t) => {
    if (!activo(t)) return false;
    const ref = [1, 2, 3].map((k) => t - k).filter(activo).map(totalMes);
    return ref.length < 2 || totalMes(t) >= 0.6 * mediana(ref);
  };
  const previos = (t) => [1, 2, 3].map((k) => t - k).filter(completo);
  if (!previos(t0).length) return null;

  const rubros = new Set();
  for (let t = t0 - 27; t < t0; t++) for (const r of Object.keys(meses[clave(t)] ?? {})) if (!esMercaderia(r)) rubros.add(r);

  const conSac = mes === 6 || mes === 12;
  const out = [];
  for (const rubro of rubros) {
    const de = (t) => meses[clave(t)]?.[rubro];
    // Proporción cargas ÷ sueldos de los últimos 6 meses (0 si no carga cargas).
    let sue = 0; let car = 0;
    for (let t = t0 - 6; t < t0; t++) { sue += de(t)?.sueldo ?? 0; car += de(t)?.carga ?? 0; }
    const ratio = sue > 0 && car > 0 ? car / sue : 0;
    const total = (t) => de(t)?.total ?? 0;
    const sinSac = (t) => total(t) - (de(t)?.sac ?? 0) * (1 + ratio);
    const normalDe = (t) => { const p = previos(t); return p.length ? prom(p.map(sinSac)) : null; };

    const base = normalDe(t0);
    // Índice de cada año para atrás (necesita el mes y al menos 2 meses previos con datos).
    const indices = [];
    for (const k of [1, 2]) {
      const tr = t0 - 12 * k;
      if (!activo(tr) || previos(tr).length < 2) continue;
      const b = normalDe(tr);
      if (!(b > 0)) continue;
      // En junio/diciembre el índice mira el mes entero (aprende el aguinaldo como se cargue); el resto
      // del año, sin aguinaldo (si un año se pagó en julio, julio no queda marcado como mes de suba).
      const v = conSac ? total(tr) : sinSac(tr);
      indices.push({ anio: Math.floor(tr / 12), mes: (tr % 12) + 1, valor: v, base: b, indice: v / b });
    }
    let indice = 1;
    if (indices.length === 2 && indices.every((x) => x.indice > UMBRAL)) indice = Math.min(indices[0].indice, indices[1].indice);
    const objetivoHist = (base ?? 0) * indice;

    let sac = null;
    if (conSac && sue > 0) {
      // Semestre: ene–may para junio, jul–nov para diciembre (los meses cerrados). Empleado activo = cobró
      // en alguno de los 2 últimos meses; lo no identificado ('*') va siempre.
      const semestre = []; for (let t = t0 - 5; t < t0; t++) semestre.push(t);
      const porEmp = {};
      for (const t of semestre) for (const [k, v] of Object.entries(de(t)?.empleados ?? {})) if (v > 0) (porEmp[k] ??= []).push(v);
      const mejor = Object.fromEntries(Object.entries(porEmp).map(([k, vs]) => [k, mediana(vs)]));
      const activos = new Set(['*']);
      for (const t of [t0 - 1, t0 - 2]) for (const k of Object.keys(de(t)?.empleados ?? {})) activos.add(k);
      const monto = Object.entries(mejor).filter(([k]) => activos.has(k)).reduce((s, [, v]) => s + v / 2, 0);
      if (monto > 0.5) sac = { monto, cargas: monto * ratio, ratio };
    }
    const piso = sac ? (base ?? 0) + sac.monto + sac.cargas : 0;
    const objetivo = Math.max(objetivoHist, piso);
    if (Math.abs(objetivo) < 0.5 && base == null) continue;
    out.push({
      rubro, objetivo, base: base ?? 0, indice,
      ref: indice !== 1 ? indices.find((x) => x.indice === indice) ?? indices[0] : null,
      sinHistoria: indices.length < 2,
      sac, manda: sac && piso > objetivoHist ? 'piso' : 'historia',
    });
  }
  return out.sort((a, b) => b.objetivo - a.objetivo);
}

// Clase del concepto (por su nombre): aguinaldo, sueldo, cargas u otro.
const CLASE = `CASE
  WHEN n ~* '\\msac\\M|aguinaldo' THEN 'sac'
  WHEN n ~* 'liquidaci[oó]n final|vacacion' THEN 'otro'
  WHEN n ~* 'sueldo|presentismo|feriado|horas? extra|jornal' THEN 'sueldo'
  WHEN n ~* 'aporte|contribuc|cargas? social|sindic|l\\.?r\\.?t|\\mart\\M|\\m931\\M|utedyc|seguro colectivo' THEN 'carga'
  ELSE 'otro' END`;

async function obtenerGastosEstacional({ organizationId, businessId, anio, mes, sucursal, excluirRowIds }, deps) {
  const { sql, db, buildPivotConditions, fuenteCompras, joinsConcepto } = deps;
  const t0 = anio * 12 + (mes - 1);
  const desde = `${clave(t0 - 27)}-01`;
  const hasta = `${clave(t0)}-01`;
  const fecha = sql`COALESCE(c."fechaManual", c.fecha)`;
  const cond = sql.join([
    ...buildPivotConditions({ tableAlias: 'c', businessId, sucursal, filterRubrosOcultos: true, excluirRowIds }),
    sql`${fecha} >= ${desde}::date`, sql`${fecha} < ${hasta}::date`,
  ], ' AND ');
  const filas = await db.many(sql`
    SELECT mes, rubro, clase, k, SUM(imp)::float8 AS total FROM (
      SELECT to_char(${fecha}, 'YYYY-MM') AS mes, COALESCE(rc.nombre, 'Sin Rubro') AS rubro,
             COALESCE(c."importeManual", c.importe) AS imp, x.clase,
             CASE WHEN x.clase = 'sueldo' AND c."proveedorId" IS NULL AND NULLIF(TRIM(c.codigo), '') IS NOT NULL
                  THEN TRIM(c.codigo) ELSE '*' END AS k
      FROM ${fuenteCompras(undefined)} c
      ${joinsConcepto({ organizationId, businessId })}
      CROSS JOIN LATERAL (SELECT ${sql.raw(CLASE)} AS clase FROM (SELECT COALESCE(cc.nombre, c.concepto, '') AS n) q) x
      WHERE ${cond}) f
    GROUP BY 1, 2, 3, 4`);
  const meses = {};
  for (const f of filas) {
    const rub = f.rubro.trim();
    const m = (meses[f.mes] ??= {});
    const r = (m[rub] ??= { total: 0, sac: 0, carga: 0, sueldo: 0, empleados: {} });
    const v = Number(f.total);
    r.total += v;
    if (f.clase === 'sac') r.sac += v;
    if (f.clase === 'carga') r.carga += v;
    if (f.clase === 'sueldo') { r.sueldo += v; r.empleados[f.k] = (r.empleados[f.k] ?? 0) + v; }
  }
  return { anio, mes, rubros: calcularObjetivos({ meses, anio, mes }) };
}

module.exports = { calcularObjetivos, obtenerGastosEstacional, UMBRAL };
