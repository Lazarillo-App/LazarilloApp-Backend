// services/feriadosService.js
// Calendario de feriados ÚNICO de Lazarillo (Diego 20/11/2026). Una sola fuente (lz_feriados, por
// zona) que heredan todos los negocios: nacional ('AR') + la de su provincia
// (app_businesses.zona_feriados). Lo propio del negocio sigue en rrhh_fechas (eventos, cerrados,
// vísperas) y manda sobre lo heredado; tipo 'no_aplica' = «este feriado abrimos igual».
// La usan: Cronogramas (config.feriados), la proyección de ventas y «Sin carga» de sueldos.
const pool = require('../config/db');

// Feriados separados por país (Diego 14/12/2026): cada país tiene su zona nacional (código ISO) y,
// si hace falta, sus provincias/estados ('AR-B'). Un negocio hereda el nacional de SU país + su zona.
const PAISES = [
  ['AR', 'Argentina'], ['UY', 'Uruguay'], ['CL', 'Chile'], ['PY', 'Paraguay'], ['BO', 'Bolivia'],
  ['PE', 'Perú'], ['CO', 'Colombia'], ['MX', 'México'], ['ES', 'España'],
];
const paisDe = (z) => String(z || 'AR').split('-')[0];
const ZONAS = [
  ['AR', 'Nacional'], ['AR-B', 'Provincia de Buenos Aires'], ['AR-C', 'Ciudad de Buenos Aires'],
  ['AR-X', 'Córdoba'], ['AR-S', 'Santa Fe'], ['AR-M', 'Mendoza'], ['AR-T', 'Tucumán'],
  ['AR-A', 'Salta'], ['AR-Q', 'Neuquén'], ['AR-U', 'Chubut'], ['AR-E', 'Entre Ríos'],
  ['AR-H', 'Chaco'], ['AR-N', 'Misiones'], ['AR-W', 'Corrientes'], ['AR-G', 'Santiago del Estero'],
  ['AR-J', 'San Juan'], ['AR-D', 'San Luis'], ['AR-F', 'La Rioja'], ['AR-K', 'Catamarca'],
  ['AR-Y', 'Jujuy'], ['AR-P', 'Formosa'], ['AR-L', 'La Pampa'], ['AR-R', 'Río Negro'],
  ['AR-Z', 'Santa Cruz'], ['AR-V', 'Tierra del Fuego'],
  ...PAISES.filter(([k]) => k !== 'AR'),
];
const TIPOS = ['inamovible', 'trasladable', 'no_laborable', 'extraordinario'];
const zonaValida = (z) => ZONAS.some(([k]) => k === z);

/** Feriados heredados de una zona (nacional de su país + provincia), entre dos fechas ISO (incluidas). */
async function heredados(zona, desde, hasta, db = pool) {
  const pais = paisDe(zona);
  const zonas = zona && zona !== pais ? [pais, zona] : [pais];
  const { rows } = await db.query(
    `SELECT to_char(fecha,'YYYY-MM-DD') AS fecha, string_agg(DISTINCT nombre, ' · ') AS nombre,
            min(tipo) AS subtipo, string_agg(DISTINCT zona, ',') AS zona
       FROM lz_feriados
      WHERE zona = ANY($1::text[])
        AND ($2::date IS NULL OR fecha >= $2::date) AND ($3::date IS NULL OR fecha <= $3::date)
      GROUP BY fecha ORDER BY fecha`, [zonas, desde || null, hasta || null]
  );
  return rows.map((r) => ({ ...r, tipo: 'feriado', heredado: true }));
}

/**
 * Vísperas (pre feriados) que salen solas del calendario (Diego 03/12/2026): el día anterior a cada
 * feriado heredado es «Pre feriado», salvo que ese día también sea feriado (7 y 8/12 → solo el 6).
 * `de` = el feriado que la genera (si el negocio abre ese feriado, la víspera no se muestra).
 */
function visperas(feriados) {
  const fechas = new Set(feriados.map((f) => f.fecha));
  const out = [];
  for (const f of feriados) {
    const d = new Date(`${f.fecha}T12:00:00Z`);
    d.setUTCDate(d.getUTCDate() - 1);
    const antes = d.toISOString().slice(0, 10);
    if (fechas.has(antes)) continue;
    out.push({ fecha: antes, nombre: 'Pre feriado', tipo: 'prefer', zona: f.zona, heredado: true, de: f.fecha, deNombre: f.nombre });
  }
  return out;
}

/** Zona de un negocio (null = solo nacional). */
async function zonaDe(businessId, db = pool) {
  const { rows } = await db.query('SELECT zona_feriados FROM app_businesses WHERE id = $1', [businessId]);
  return rows[0]?.zona_feriados || null;
}

/**
 * Calendario completo de un negocio: heredados + propios (rrhh_fechas). Lo propio manda; un
 * propio 'no_aplica' saca el heredado de ese día. `sucursal`: undefined = solo lo compartido;
 * número/null = también los eventos y cerrados de esa sucursal (null = principal).
 */
async function feriadosDe(businessId, { desde = null, hasta = null, sucursal } = {}, db = pool) {
  const zona = await zonaDe(businessId, db);
  // Con «Todas» (sucursal undefined) en un negocio de UNA sola sucursal, lo propio de esa sucursal
  // (eventos, días y turnos cerrados) también vale (19/12/2026: los cierres no llegaban a la proyección).
  let propiasDe = sucursal;
  if (sucursal === undefined) {
    const { rows: b } = await db.query('SELECT count(*)::int AS n FROM app_branches WHERE business_id = $1', [businessId]);
    if ((b[0]?.n || 0) <= 1) propiasDe = null;
  }
  const [her, { rows: prop }] = await Promise.all([
    heredados(zona, desde, hasta, db),
    db.query(
      `SELECT to_char(fecha,'YYYY-MM-DD') AS fecha, tipo, nombre, fijo, turnos, branch_id AS "branchId"
         FROM rrhh_fechas
        WHERE business_id = $1
          AND ($2::date IS NULL OR fecha >= $2::date) AND ($3::date IS NULL OR fecha <= $3::date)
          AND (compartida OR ($4::boolean AND branch_id IS NOT DISTINCT FROM $5::bigint))`,
      [businessId, desde, hasta, propiasDe !== undefined, typeof propiasDe === 'number' ? propiasDe : null]
    ),
  ]);
  const porFecha = new Map(her.map((h) => [h.fecha, h]));
  const heredadas = new Set(porFecha.keys());
  // Un feriado propio en un día que ya trae el calendario (los que se sembraban antes del
  // 20/11/2026) no cuenta dos veces: manda el heredado. Eventos, cerrados y vísperas sí pisan.
  for (const p of prop) {
    if (p.tipo === 'no_aplica' || (p.tipo === 'feriado' && heredadas.has(p.fecha))) continue;
    porFecha.set(p.fecha, { fecha: p.fecha, tipo: p.tipo, nombre: p.nombre, fijo: !!p.fijo, heredado: false,
      ...(p.tipo === 'cerrado' && Array.isArray(p.turnos) && p.turnos.length ? { turnos: p.turnos.map(Number), branchId: p.branchId } : {}) });
  }
  for (const p of prop) if (p.tipo === 'no_aplica') porFecha.delete(p.fecha);
  return [...porFecha.values()].sort((a, b) => a.fecha.localeCompare(b.fecha));
}

/**
 * Cierres por turno (Diego 19/12/2026): a cada fecha 'cerrado' con `turnos` le agrega `queda` = la parte
 * de la venta de ese día que SIGUE (0 = cerrado entero). Vale lo que suelen vender esas franjas: la hora
 * de cada venta del POS en las 8 semanas anteriores, el mismo día de la semana. La franja de un turno va
 * de su entrada a la del siguiente del mismo espacio (lo de después de medianoche es del último). Si el
 * POS no trae la hora (o es siempre la misma), se reparte parejo entre los turnos del espacio.
 * Devuelve las fechas nuevas (no toca las que recibe).
 */
async function conCierres(businessId, fechas, { sucursal } = {}, db = pool) {
  const parciales = (fechas || []).filter((f) => f.tipo === 'cerrado' && Array.isArray(f.turnos) && f.turnos.length);
  if (!parciales.length) return fechas || [];
  const ids = [...new Set(parciales.flatMap((f) => f.turnos))];
  const { rows: tr } = await db.query(
    `SELECT t.id, t.espacio_id AS "espacioId", t.entrada, t.nombre, t.orden
       FROM rrhh_turnos t JOIN rrhh_espacios e ON e.id = t.espacio_id
      WHERE e.business_id = $1 AND t.espacio_id IN (SELECT espacio_id FROM rrhh_turnos WHERE id = ANY($2::int[]))
      ORDER BY t.espacio_id, t.orden, t.id`, [businessId, ids]
  );
  const porEspacio = new Map();
  for (const t of tr) { if (!porEspacio.has(t.espacioId)) porEspacio.set(t.espacioId, []); porEspacio.get(t.espacioId).push(t); }
  const aMin = (h) => { const m = /^(\d{1,2}):(\d{2})/.exec(String(h || '')); return m ? Number(m[1]) * 60 + Number(m[2]) : null; };
  // Franjas [desde, hasta) en minutos del día por turno; la última sigue hasta la primera del día siguiente.
  const franjas = new Map();
  for (const lista of porEspacio.values()) {
    const conHora = lista.map((t) => ({ ...t, min: aMin(t.entrada) })).filter((t) => t.min != null).sort((a, b) => a.min - b.min);
    conHora.forEach((t, i) => franjas.set(t.id, { desde: t.min, hasta: i + 1 < conHora.length ? conHora[i + 1].min : conHora[0].min + 1440, espacio: t.espacioId, n: lista.length }));
    for (const t of lista) if (!franjas.has(t.id)) franjas.set(t.id, { desde: null, hasta: null, espacio: t.espacioId, n: lista.length });
  }
  // Ventas por hora de las 8 semanas antes de la fecha (o de hoy, si es futura), mismo día de semana.
  const hoy = new Date(Date.now() - 3 * 3_600_000).toISOString().slice(0, 10);
  const salida = [];
  const cache = new Map();
  for (const f of fechas) {
    if (!parciales.includes(f)) { salida.push(f); continue; }
    const tur = f.turnos.map((id) => franjas.get(id)).filter(Boolean);
    const total = tur[0]?.n || 0;
    let queda = total ? Math.max(0, 1 - tur.length / total) : 0;
    let fuente = 'parejo';
    if (tur.length && tur.every((t) => t.desde != null)) {
      const ref = f.fecha < hoy ? f.fecha : hoy;
      const dow = new Date(`${f.fecha}T12:00:00Z`).getUTCDay();
      const k = `${ref}|${dow}`;
      if (!cache.has(k)) {
        const { rows } = await db.query(
          `SELECT floor(((hora::numeric) * 1440))::int AS minuto, sum(COALESCE("importeManual", importe))::float AS total
             FROM gestion_ventas
            WHERE business_id = $1 AND ($4::boolean IS FALSE OR branch_id IS NOT DISTINCT FROM $5::bigint)
              AND fecha >= $2::date - 56 AND fecha < $2::date AND extract(dow FROM fecha) = $3
              AND hora ~ '^0?\.[0-9]+$'
            GROUP BY 1`, [businessId, ref, dow, sucursal !== undefined, typeof sucursal === 'number' ? sucursal : null]
        ).catch(() => ({ rows: [] }));
        cache.set(k, rows);
      }
      const rows = cache.get(k);
      const totalDia = rows.reduce((a, r) => a + (r.total || 0), 0);
      if (rows.length >= 6 && totalDia > 0) {
        const en = (min, fr) => (min >= fr.desde && min < fr.hasta) || (min + 1440 >= fr.desde && min + 1440 < fr.hasta);
        const cerrado = rows.reduce((a, r) => a + (tur.some((fr) => en(r.minuto, fr)) ? r.total : 0), 0);
        queda = Math.max(0, Math.min(1, 1 - cerrado / totalDia));
        fuente = 'horas';
      }
    }
    salida.push({ ...f, queda, fuenteCierre: fuente });
  }
  return salida;
}

/* ── caché de los NACIONALES por año, para el código sincrónico («Sin carga» de sueldos) ── */
const cacheNacional = new Map(); // año → [fechas]
async function refrescarNacionales() {
  try {
    const { rows } = await pool.query(
      `SELECT to_char(fecha,'YYYY-MM-DD') AS f FROM lz_feriados WHERE zona = 'AR' ORDER BY fecha`
    );
    const nuevo = new Map();
    for (const { f } of rows) { const y = Number(f.slice(0, 4)); if (!nuevo.has(y)) nuevo.set(y, []); nuevo.get(y).push(f); }
    cacheNacional.clear(); for (const [y, l] of nuevo) cacheNacional.set(y, l);
  } catch (e) { /* tabla todavía no creada: queda la lista fija de feriados.js */ }
}
function nacionalesDelAnio(anio) { return cacheNacional.get(Number(anio)) || null; }

/* ── ABM desde Panel super ── */
async function listar({ anio, zona } = {}) {
  const { rows } = await pool.query(
    `SELECT id, to_char(fecha,'YYYY-MM-DD') AS fecha, nombre, tipo, zona, fuente, updated_at
       FROM lz_feriados
      WHERE ($1::int IS NULL OR EXTRACT(YEAR FROM fecha) = $1::int)
        AND ($2::text IS NULL OR zona = $2::text)
      ORDER BY fecha, zona`, [anio ? Number(anio) : null, zona || null]
  );
  return {
    feriados: rows,
    zonas: ZONAS.map(([k, n]) => ({ zona: k, nombre: k === paisDe(k) ? 'Nacional' : n, pais: paisDe(k) })),
    paises: PAISES.map(([k, n]) => ({ pais: k, nombre: n })),
    tipos: TIPOS,
  };
}
function limpiar(b) {
  const fecha = String(b.fecha || '').slice(0, 10);
  const nombre = String(b.nombre || '').trim().slice(0, 120);
  const tipo = TIPOS.includes(b.tipo) ? b.tipo : 'inamovible';
  const zona = zonaValida(b.zona) ? b.zona : 'AR';
  if (!/^\d{4}-\d{2}-\d{2}$/.test(fecha) || !nombre) return null;
  return { fecha, nombre, tipo, zona, fuente: String(b.fuente || '').trim().slice(0, 200) || null };
}
async function guardar(id, body, userId) {
  const f = limpiar(body || {});
  if (!f) return { error: 'datos_invalidos', status: 400 };
  try {
    const { rows } = id
      ? await pool.query(
        `UPDATE lz_feriados SET fecha=$2, nombre=$3, tipo=$4, zona=$5, fuente=$6, updated_by=$7, updated_at=now()
          WHERE id=$1 RETURNING id`, [id, f.fecha, f.nombre, f.tipo, f.zona, f.fuente, userId])
      : await pool.query(
        `INSERT INTO lz_feriados (fecha, nombre, tipo, zona, fuente, updated_by) VALUES ($1,$2,$3,$4,$5,$6) RETURNING id`,
        [f.fecha, f.nombre, f.tipo, f.zona, f.fuente, userId]);
    if (!rows.length) return { error: 'no_encontrado', status: 404 };
    refrescarNacionales();
    return { id: rows[0].id, feriado: f };
  } catch (e) {
    if (e.code === '23505') return { error: 'ya_existe', status: 409 };
    throw e;
  }
}
async function borrar(id) {
  const { rows } = await pool.query(
    `DELETE FROM lz_feriados WHERE id=$1 RETURNING to_char(fecha,'YYYY-MM-DD') AS fecha, nombre, zona`, [id]);
  if (!rows.length) return { error: 'no_encontrado', status: 404 };
  refrescarNacionales();
  return { feriado: rows[0] };
}

module.exports = {
  ZONAS, PAISES, paisDe, TIPOS, zonaValida, heredados, visperas, zonaDe, feriadosDe, conCierres, refrescarNacionales, nacionalesDelAnio,
  listar, guardar, borrar,
};
