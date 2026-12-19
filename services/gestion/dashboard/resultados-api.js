// Endpoints del paso 3 del Panel (Resultados, tarjetas KPI y el bloque Operación), portados de
// lazarillo_gestion/app/api/dashboard/{proyeccion,equilibrio,equilibrio/variables,flujo-caja,
// diferencia-caja,canasta,canasta/aumentos,actualizado,rango-anios}/route.ts. Misma lógica; las
// rutas HTTP viven en routes/gestionRoutes.js.
//
// Traducción de tenancy (igual que pivot.js):
//   - local / PDV de gestion → negocio activo + sucursal opcional (undefined = todas,
//     null = la principal, número = esa sucursal), con filtroSucursalSql / buildPivotConditions.
//   - maestros (conceptos, rubros) → de la organización; visibilidad de rubros → del negocio.
//   - equilibrio_variables → por negocio; flujo_caja_manual / aumentos_precio → negocio + sucursal.
'use strict';

const { sql, db } = require('../db');
const { buildPivotConditions, filtroSucursalSql, rangoAnio } = require('./query-builders');
const { fuenteCompras } = require('./fuente-compras');
const { copiasExcluidas } = require('./duplicados');
const { toNumber } = require('./pivot-utils');
const { MONTH_IDXS } = require('./constants');
const { proyectarMes, debeProyectar, METODOS } = require('./proyeccion');
const recurrentesApi = require('./recurrentes');
const { clientesRecurrentes } = recurrentesApi;
const { cambioValido } = require('./equilibrio-config');
const { aggregateFlujoCajaPorMes } = require('./flujo-caja-agg');
const { findPrimerArqueo } = require('./primer-arqueo');
const { cajaDe, nombresDe } = require('./caja-compartida');
const { buildDiferenciaCajaSerie } = require('./diferencia-caja-serie');
const { mesesHasta, estimarIncompletos } = require('./canasta');
const { resolveAnioRange } = require('./anio-range');

class ErrorDatos extends Error {
  constructor(message) { super(message); this.status = 400; }
}

// Conceptos y rubros de la organización + visibilidad de rubros del negocio (alias cc / rc / rv,
// los que esperan buildPivotConditions y los filtros de visibilidad). `col` = columna de la fila
// de compras con el concepto efectivo.
const joinsConcepto = ({ organizationId, businessId }, t = "c") => sql`
  LEFT JOIN gestion_conceptos_caja cc       ON cc.organization_id = ${organizationId}
                                            AND COALESCE(${sql.raw(t)}."conceptoCodigoManual", ${sql.raw(t)}."conceptoCodigo") = cc.codigo
  LEFT JOIN gestion_rubros_concepto_caja rc ON rc.organization_id = ${organizationId} AND cc."codRga" = rc.codigo
  LEFT JOIN gestion_rubros_visibilidad rv   ON rv.business_id = ${businessId} AND rv.codigo = rc.codigo`;

// Ámbito con el que se guardan las proyecciones (en gestion: "<local>/<pdv>").
const ambitoDe = (sucursal) => (sucursal === undefined ? "*" : sucursal === null ? "principal" : String(sucursal));

// ---------------------------------------------------------------- proyeccion
// Proyección de cierre del mes con ventas incompletas (tooltip de Ingresos).
// Mismos filtros que pivot-ventas (negocio/sucursal), sin filtro de meses.
async function obtenerProyeccion({ businessId, params }) {
  const { year, sucursal } = params;
  const base = buildPivotConditions({ tableAlias: "v", hasFechaManual: false, businessId, sucursal });

  const ult = await db.one(sql`
    SELECT to_char(MAX(v.fecha)::date, 'YYYY-MM-DD') AS ultimo
    FROM gestion_ventas v
    WHERE ${sql.join([...base, rangoAnio(sql`v.fecha`, year)], " AND ")}
  `);
  const ultimo = ult?.ultimo ?? null;
  // "Hoy" en Argentina (UTC-3).
  const hoy = new Date(Date.now() - 3 * 3_600_000).toISOString().slice(0, 10);
  if (!ultimo || !debeProyectar(ultimo, hoy)) return { proyeccion: null };

  // Dos años y dos meses para atrás: estacionalidad de los 2 años anteriores (cada uno con su
  // ventana de 8 semanas), backtest de 6 meses y comparación con el año anterior.
  const [uy, um] = ultimo.split("-").map(Number);
  const desde = new Date(Date.UTC(uy - 2, um - 3, 1)).toISOString().slice(0, 10);

  // Facturas que se repiten todos los meses (Diego 18/11/2026): detectadas por Lazarillo y corregidas
  // por el usuario, por PDV (ver recurrentes.js). Se proyectan aparte y solo en sus meses.
  const mesActual = `${ultimo.slice(0, 7)}-01`;
  const cli = sql`lower(trim(COALESCE(NULLIF(v."cliRazon", ''), v."cliNombre")))`;
  const recurrentes = await clientesRecurrentes({ businessId, sucursal, mesActual, ultimo }).catch((err) => {
    console.error("No se pudieron leer los clientes recurrentes", err);
    return [];
  });
  const clientesRec = recurrentes.map((r) => r.cliente);

  const rows = await db.many(sql`
    SELECT to_char(v.fecha::date, 'YYYY-MM-DD') AS fecha,
           SUM(COALESCE(v."importeManual", v.importe)) AS total,
           SUM(CASE WHEN ${cli} = ANY(${clientesRec}::text[]) THEN COALESCE(v."importeManual", v.importe) ELSE 0 END) AS rec
    FROM gestion_ventas v
    WHERE ${sql.join([
      ...base,
      // Rangos sobre v.fecha (no v.fecha::date) para que use el índice (Diego 29/10/2026).
      sql`v.fecha >= ${desde}::timestamp`,
      sql`v.fecha < ${ultimo}::date + 1`,
    ], " AND ")}
    GROUP BY 1
    ORDER BY 1
  `);

  // Proyecciones guardadas de este negocio/sucursal (para medir qué método erró menos).
  const ambito = ambitoDe(sucursal);
  const guardadas = await db.many(sql`
    SELECT anio, mes, metodo, proyeccion FROM gestion_proyecciones_ingresos
    WHERE business_id = ${businessId} AND ambito = ${ambito} AND corte >= ${desde}::date
  `).catch((err) => {
    console.error("No se pudieron leer las proyecciones guardadas", err);
    return [];
  });

  // Calendario del negocio (RRHH › Cronogramas, Diego 14/11/2026): feriados y vísperas son de todo
  // el negocio; eventos y días cerrados, de la sucursal que se mira (con «Todas», solo lo compartido).
  // Desde el 20/11/2026: calendario único (feriados heredados por zona) + lo propio del negocio.
  // Días o turnos cerrados (19/12/2026): `queda` = parte de la venta del día que sigue (conCierres).
  const feriadosSvc = require('../../feriadosService');
  const fechas = await feriadosSvc.feriadosDe(businessId, { sucursal })
    .then((f) => feriadosSvc.conCierres(businessId, f, { sucursal }))
    .catch((err) => {
      console.error("No se pudo leer el calendario para la proyección", err);
      return [];
    });

  const proyeccion = proyectarMes(
    rows.map((r) => ({ fecha: r.fecha, total: toNumber(r.total), rec: toNumber(r.rec) })),
    ultimo,
    guardadas.map((g) => ({ anio: g.anio, mes: g.mes, metodo: g.metodo, proyeccion: toNumber(g.proyeccion) })),
    fechas.map((f) => ({ fecha: f.fecha, tipo: f.tipo, nombre: f.nombre, fijo: !!f.fijo, queda: f.queda })),
    recurrentes.map((r) => ({ cliente: r.cliente, nombre: r.nombre, esperado: r.esperado, ya: r.ya, esteMes: r.esteMes })),
  );

  // Se guarda la de hoy (los dos métodos). Mismo corte = se actualiza, no se duplica.
  if (proyeccion) {
    try {
      const branchId = typeof sucursal === "number" ? sucursal : null;
      for (const metodo of METODOS) {
        await db.execute(sql`
          INSERT INTO gestion_proyecciones_ingresos (business_id, branch_id, ambito, anio, mes, corte, metodo, facturado, proyeccion)
          VALUES (${businessId}, ${branchId}, ${ambito}, ${proyeccion.anio}, ${proyeccion.mes}, ${ultimo}::date, ${metodo},
                  ${Math.round(proyeccion.facturado * 100) / 100}, ${Math.round(proyeccion.proyecciones[metodo] * 100) / 100})
          ON CONFLICT (business_id, ambito, anio, mes, corte, metodo)
          DO UPDATE SET facturado = EXCLUDED.facturado, proyeccion = EXCLUDED.proyeccion, "creadoEn" = now()
        `);
      }
    } catch (err) {
      console.error("No se pudo guardar la proyección", err); // no frena el tooltip
    }
  }
  return { proyeccion };
}

// ---------------------------------------------------------------- equilibrio
// Gastos VARIABLES por mes para el punto de equilibrio (Diego 30/10/2026), con los mismos filtros
// que la fila Egresos del tablero (vista Económica, rubros visibles).
// Variable = importe × % de equilibrio_variables (el del concepto manda sobre el de su rubro).
async function obtenerEquilibrio({ organizationId, businessId, year, sucursal }) {
  if (!year) throw new ErrorDatos("Datos inválidos");
  const cond = sql.join(buildPivotConditions({ year, tableAlias: "c", businessId, sucursal, filterRubrosOcultos: true, excluirRowIds: await copiasExcluidas({ businessId, organizationId }) }), " AND ");
  const filas = await db.many(sql`
    SELECT EXTRACT(MONTH FROM COALESCE(c."fechaManual", c.fecha))::int AS mes,
           TRIM(CASE WHEN vc.pct IS NOT NULL THEN cc.nombre ELSE rc.nombre END) AS nombre,
           SUM(COALESCE(c."importeManual", c.importe) * COALESCE(vc.pct, vr.pct) / 100)::float8 AS total
    FROM ${fuenteCompras(undefined)} c
    ${joinsConcepto({ organizationId, businessId })}
    LEFT JOIN gestion_equilibrio_variables vc ON vc.business_id = ${businessId} AND vc.tipo = 'concepto' AND vc.codigo = cc.codigo
    LEFT JOIN gestion_equilibrio_variables vr ON vr.business_id = ${businessId} AND vr.tipo = 'rubro' AND vr.codigo = rc.codigo
    WHERE ${cond} AND COALESCE(vc.pct, vr.pct) > 0
    GROUP BY 1, 2`);
  const variables = await db.many(sql`
    SELECT v.tipo, TRIM(COALESCE(rc.nombre, cc.nombre, v.codigo)) AS nombre, v.pct::float8 AS pct
    FROM gestion_equilibrio_variables v
    LEFT JOIN gestion_rubros_concepto_caja rc ON v.tipo = 'rubro' AND rc.organization_id = ${organizationId} AND rc.codigo = v.codigo
    LEFT JOIN gestion_conceptos_caja cc       ON v.tipo = 'concepto' AND cc.organization_id = ${organizationId} AND cc.codigo = v.codigo
    WHERE v.business_id = ${businessId} AND v.pct > 0 ORDER BY v.tipo DESC, 2`);

  const porMes = {};
  for (const f of filas) {
    const m = (porMes[f.mes] ??= { total: 0, detalle: [] });
    m.total += Number(f.total);
    m.detalle.push({ nombre: f.nombre, total: Number(f.total) });
  }
  for (const m of Object.values(porMes)) m.detalle.sort((a, b) => b.total - a.total);
  return { porMes, variables };
}

const MESES_PROMEDIO = 6;

// Configuración de gastos variables del punto de equilibrio (Diego 30/10/2026).
// Con anio+mes (mes de referencia, el último cerrado) suma además lo gastado por concepto ese mes y
// el promedio de los 6 meses que terminan en él, con los filtros de la fila Egresos (Económica,
// rubros visibles, negocio/sucursal): es lo que muestra el ⚙ de la fila para ver el antes → después.
async function obtenerEquilibrioVariables({ organizationId, businessId, anio, mes, sucursal }) {
  const variables = await db.many(sql`
    SELECT tipo, TRIM(codigo) AS codigo, pct::float8 AS pct FROM gestion_equilibrio_variables
    WHERE business_id = ${businessId} ORDER BY tipo, codigo`);
  if (!anio || !mes || mes > 12) return { variables };

  const ref = new Date(Date.UTC(anio, mes - 1, 1));
  const desde = new Date(Date.UTC(anio, mes - MESES_PROMEDIO, 1));
  const hasta = new Date(Date.UTC(anio, mes, 1));
  const iso = (d) => d.toISOString().slice(0, 10);
  const fecha = sql`COALESCE(c."fechaManual", c.fecha)`;
  const imp = sql`COALESCE(c."importeManual", c.importe)`;
  const cond = sql.join(buildPivotConditions({ tableAlias: "c", businessId, sucursal, filterRubrosOcultos: true, excluirRowIds: await copiasExcluidas({ businessId, organizationId }) }), " AND ");
  const gastos = await db.many(sql`
    SELECT TRIM(rc.codigo) AS "rubroCodigo", TRIM(COALESCE(rc.nombre, 'Sin rubro')) AS rubro,
           TRIM(cc.codigo) AS codigo, TRIM(cc.nombre) AS nombre,
           (SUM(${imp}) / ${MESES_PROMEDIO})::float8 AS prom,
           COALESCE(SUM(${imp}) FILTER (WHERE ${fecha} >= ${iso(ref)}::timestamp), 0)::float8 AS mes
    FROM ${fuenteCompras(undefined)} c
    JOIN gestion_conceptos_caja cc            ON cc.organization_id = ${organizationId}
                                              AND COALESCE(c."conceptoCodigoManual", c."conceptoCodigo") = cc.codigo
    LEFT JOIN gestion_rubros_concepto_caja rc ON rc.organization_id = ${organizationId} AND cc."codRga" = rc.codigo
    LEFT JOIN gestion_rubros_visibilidad rv   ON rv.business_id = ${businessId} AND rv.codigo = rc.codigo
    WHERE ${cond} AND ${fecha} >= ${iso(desde)}::timestamp AND ${fecha} < ${iso(hasta)}::timestamp
    GROUP BY 1, 2, 3, 4
    ORDER BY prom DESC`);
  return { variables, gastos };
}

// cambios: [{ tipo, codigo, pct | null }] — todo junto o nada. pct null = sin marca (hereda
// del rubro, o fijo si es un rubro). Un concepto con 0 queda fijo aunque su rubro sea variable.
async function guardarEquilibrioVariables({ organizationId, businessId, body }) {
  const cambios = Array.isArray(body?.cambios) ? body.cambios : null;
  if (!cambios || cambios.length === 0 || cambios.length > 500 || !cambios.every(cambioValido)) {
    throw new ErrorDatos("Datos inválidos");
  }
  const lista = cambios.map((c) => ({ ...c, codigo: c.codigo.trim() }));

  // Solo códigos que existen en los maestros de la organización (no se guardan marcas huérfanas).
  const rubros = lista.filter((c) => c.tipo === "rubro").map((c) => c.codigo);
  const conceptos = lista.filter((c) => c.tipo === "concepto").map((c) => c.codigo);
  const [rOk, cOk] = await Promise.all([
    rubros.length ? db.many(sql`SELECT TRIM(codigo) AS c FROM gestion_rubros_concepto_caja WHERE organization_id = ${organizationId} AND TRIM(codigo) = ANY(${rubros})`) : [],
    conceptos.length ? db.many(sql`SELECT TRIM(codigo) AS c FROM gestion_conceptos_caja WHERE organization_id = ${organizationId} AND TRIM(codigo) = ANY(${conceptos})`) : [],
  ]);
  const existe = new Set([...rOk.map((r) => `rubro:${r.c}`), ...cOk.map((r) => `concepto:${r.c}`)]);
  const faltan = lista.filter((c) => !existe.has(`${c.tipo}:${c.codigo}`));
  if (faltan.length) throw new ErrorDatos(`No existe: ${faltan.map((f) => `${f.tipo} ${f.codigo}`).join(", ")}`);

  await db.transaction(async (tx) => {
    for (const c of lista) {
      if (c.pct == null) {
        await tx.execute(sql`DELETE FROM gestion_equilibrio_variables WHERE business_id = ${businessId} AND tipo = ${c.tipo} AND TRIM(codigo) = ${c.codigo}`);
      } else {
        await tx.execute(sql`INSERT INTO gestion_equilibrio_variables (business_id, tipo, codigo, pct) VALUES (${businessId}, ${c.tipo}, ${c.codigo}, ${c.pct})
          ON CONFLICT (business_id, tipo, codigo) DO UPDATE SET pct = EXCLUDED.pct`);
      }
    }
  });
  return { ok: true, guardados: lista.length };
}

// ---------------------------------------------------------------- flujo de caja (arqueos)
// Disponible en caja por mes. En gestion se priorizaba la fila "todo el local" sobre la suma de
// PDVs; en Lazarillo cada arqueo es de una sucursal concreta (NULL = la principal), así que
// "todas" es la suma directa (aggregateFlujoCajaPorMes con un PDV puntual = suma sin niveles).
async function disponiblePorMes({ businessId, anio, sucursal }) {
  const rows = await db.many(sql`
    SELECT f.mes, f.monto FROM gestion_flujo_caja_manual f
    WHERE ${filtroSucursalSql("f", businessId, sucursal)} AND f.anio = ${anio} AND f.monto <> 0
  `);
  return aggregateFlujoCajaPorMes(
    rows.map((r) => ({ localId: null, puntoDeVentaId: null, mes: r.mes, monto: Number(r.monto) })),
    "suma",
  );
}

// Suma mes a mes de varias series ({mes: número|null}); un mes sin dato en todas queda null.
function sumarSeries(series) {
  const out = {};
  for (const s of series) {
    for (const [mes, v] of Object.entries(s)) {
      if (v == null) { if (!(mes in out)) out[mes] = null; continue; }
      out[mes] = (out[mes] ?? 0) + v;
    }
  }
  return out;
}

// Lugares que entran en la caja de esta vista: ella misma + los que comparten caja (caja-compartida.js).
async function lugaresDeCaja({ businessId, sucursal }) {
  const { extras } = await cajaDe({ businessId, sucursal });
  return { lugares: [{ businessId, sucursal }, ...extras], extras };
}

async function obtenerFlujoCaja({ businessId, anio, sucursal }) {
  if (!Number.isInteger(anio)) throw new ErrorDatos("Falta anio");
  const { lugares, extras } = await lugaresDeCaja({ businessId, sucursal });
  const meses = sumarSeries(await Promise.all(lugares.map((l) => disponiblePorMes({ ...l, anio }))));
  return { anio, meses, ...(extras.length ? { compartidaCon: await nombresDe(extras) } : {}) };
}

// body { anio, mes, monto }; la sucursal sale del filtro (undefined = todas no se puede cargar:
// el arqueo es de una caja concreta).
async function guardarFlujoCaja({ businessId, sucursal, body }) {
  const anio = body?.anio, mes = body?.mes, monto = body?.monto;
  const valido = Number.isInteger(anio) && anio >= 2000 && anio <= 2100
    && Number.isInteger(mes) && mes >= 1 && mes <= 12
    && typeof monto === "number" && Number.isFinite(monto);
  if (!valido || sucursal === undefined) throw new ErrorDatos("Invalid body");
  // Caja compartida: el arqueo es uno solo para todo el grupo y vive en su lugar ancla.
  const { ancla } = await cajaDe({ businessId, sucursal });
  if (ancla) { businessId = ancla.businessId; sucursal = ancla.sucursal; }
  // Un monto en 0 significa "sin dato" (ver spec 2026-08-31): se borra la fila en vez de
  // guardar un $0 que después no se puede limpiar. Borrar una fila inexistente es no-op.
  if (monto === 0) {
    await db.execute(sql`
      DELETE FROM gestion_flujo_caja_manual
      WHERE business_id = ${businessId} AND branch_id IS NOT DISTINCT FROM ${sucursal}::bigint
        AND anio = ${anio} AND mes = ${mes}
    `);
    return { ok: true };
  }
  // Índice único (business_id, branch_id, anio, mes) NULLS NOT DISTINCT: ON CONFLICT también
  // matchea la principal (branch_id NULL).
  await db.execute(sql`
    INSERT INTO gestion_flujo_caja_manual (business_id, branch_id, anio, mes, monto)
    VALUES (${businessId}, ${sucursal}::bigint, ${anio}, ${mes}, ${monto})
    ON CONFLICT (business_id, branch_id, anio, mes)
    DO UPDATE SET monto = EXCLUDED.monto
  `);
  return { ok: true };
}

// ---------------------------------------------------------------- diferencia de caja
function diferenciaVacia() {
  const vacio = {};
  for (const mes of MONTH_IDXS) vacio[mes] = { valor: null, acumulado: null };
  return vacio;
}

// Suma mensual de compras para una vista de visibilidad: el columnTotals del pivot, con GROUP BY.
async function sumComprasPorMes({ organizationId, businessId, anio, sucursal, visibilidadCol }) {
  const where = sql.join(buildPivotConditions({
    year: anio, tableAlias: "c", businessId, sucursal, filterRubrosOcultos: true, visibilidadCol,
    excluirRowIds: await copiasExcluidas({ businessId, organizationId }),
  }), " AND ");
  const rows = await db.many(sql`
    SELECT
      EXTRACT(MONTH FROM COALESCE(c."fechaManual", c.fecha))::int AS mes,
      SUM(COALESCE(c."importeManual", c.importe))                 AS total
    FROM gestion_v_compras_distribuidas c
    ${joinsConcepto({ organizationId, businessId })}
    WHERE ${where}
    GROUP BY 1
  `);
  const out = {};
  for (const r of rows) out[r.mes] = toNumber(r.total ?? 0);
  return out;
}

// Suma mensual de ventas. Mismo WHERE base que pivot-ventas.
async function sumVentasPorMes({ businessId, anio, sucursal }) {
  const where = sql.join(buildPivotConditions({ year: anio, tableAlias: "v", hasFechaManual: false, businessId, sucursal }), " AND ");
  const rows = await db.many(sql`
    SELECT
      EXTRACT(MONTH FROM v.fecha)::int            AS mes,
      SUM(COALESCE(v."importeManual", v.importe)) AS total
    FROM gestion_ventas v
    WHERE ${where}
    GROUP BY 1
  `);
  const out = {};
  for (const r of rows) out[r.mes] = toNumber(r.total ?? 0);
  return out;
}

async function obtenerDiferenciaCaja({ organizationId, businessId, year, sucursal }) {
  if (!Number.isInteger(year)) throw new ErrorDatos("Parámetros inválidos");
  // Guarda de fan-out: cada año en [primerArqueo.anio .. year] cuesta 4 queries. Fuera de
  // rango → los 12 meses en null (spec §3.1), nunca 400.
  if (year < 2000 || year > new Date().getFullYear() + 1) return { diferenciaPorMes: diferenciaVacia() };

  // Caja compartida: los arqueos son del grupo, así que ventas y compras también (todos sus lugares).
  const { lugares } = await lugaresDeCaja({ businessId, sucursal });
  const primeros = (await Promise.all(lugares.map((l) => findPrimerArqueo(l)))).filter(Boolean);
  const primerArqueo = primeros.sort((a, b) => a.anio - b.anio || a.mes - b.mes)[0] ?? null;
  if (primerArqueo == null || primerArqueo.anio > year) return { diferenciaPorMes: diferenciaVacia() };

  const anios = [];
  for (let a = primerArqueo.anio; a <= year; a++) anios.push(a);

  const totalesPorAnio = {};
  await Promise.all(anios.map(async (anio) => {
    const porLugar = await Promise.all(lugares.map(async (l) => {
      const o = { organizationId, businessId: l.businessId, anio, sucursal: l.sucursal };
      return Promise.all([
        sumVentasPorMes(o),
        sumComprasPorMes({ ...o, visibilidadCol: "visibleEnDashboard" }),
        sumComprasPorMes({ ...o, visibilidadCol: "visibleEnResultados" }),
        disponiblePorMes(o),
      ]);
    }));
    const serie = (i) => sumarSeries(porLugar.map((p) => p[i]));
    totalesPorAnio[anio] = { ingresosPorMes: serie(0), egresosPorMes: serie(1), gananciaPorMes: serie(2), disponiblePorMes: serie(3) };
  }));

  return { diferenciaPorMes: buildDiferenciaCajaSerie({ year, primerArqueo, totalesPorAnio }) };
}

// ---------------------------------------------------------------- canasta
// Rubros estándar de MaxiRest (mismos códigos en todas las organizaciones).
const RUBRO = { mercaderias: "1", servicios: "2", personal: "3", alquiler: "21" };
const N = 13; // 12 variaciones: hacen falta 13 meses

// Los aumentos de la carta son de una caja concreta: con "todas" las sucursales, si al negocio
// no le entra nada de otra sucursal que la principal (gestion_render_origenes), son los de la
// principal; si sí, no hay un único juego de aumentos (gestion tampoco los mostraba sin PDV elegido).
async function sucursalDeAumentos(businessId, sucursal) {
  if (sucursal !== undefined) return sucursal;
  const r = await db.one(sql`SELECT COUNT(*)::int AS n FROM gestion_render_origenes WHERE business_id = ${businessId} AND branch_id IS NOT NULL`);
  return r && r.n === 0 ? null : undefined;
}

// Canasta (inflación propia) de los 12 meses que terminan en anio/mes (el último mes cerrado),
// con aperturas aplicadas (v_compras_distribuidas). Ver canasta.js.
async function obtenerCanasta({ organizationId, businessId, anio, mes, sucursal }) {
  if (!anio || !mes || mes > 12) throw new ErrorDatos("Datos inválidos");

  const meses = mesesHasta(anio, mes, N);
  const desde = `${meses[0]}-01`;
  const finRef = new Date(Date.UTC(anio, mes, 1)).toISOString().slice(0, 10);
  const desdePeso = `${meses[N - 6]}-01`;
  const fecha = sql`COALESCE(v."fechaManual", v.periodo, v.fecha)`;
  const imp = sql`COALESCE(v."importeManual", v.importe)`;
  const lugar = filtroSucursalSql("v", businessId, sucursal);
  const rango = sql`${fecha} >= ${desde}::timestamp AND ${fecha} < ${finRef}::timestamp`;
  // Precio de un insumo = mes de la FACTURA, no la fecha del renglón del 25 (en MaxiRest es la de carga y
  // en Lazarillo la de factura). Regla del proyecto: la fecha vive en el comprobante (Diego 30/10/2026).
  const fFactura = sql`COALESCE(c."fechaManual", c.fecha)`;
  const cc = sql`gestion_conceptos_caja cc`;
  const concepto = sql`cc.organization_id = ${organizationId} AND cc.codigo = COALESCE(v."conceptoCodigoManual", v."conceptoCodigo")`;
  const mesDe = (e) => sql`to_char(date_trunc('month', ${e}), 'YYYY-MM')`;
  const anterior = (a) => sql`to_char(to_date(${sql.raw(a)}, 'YYYY-MM') - interval '1 month', 'YYYY-MM')`;
  const sucAumentos = await sucursalDeAumentos(businessId, sucursal);

  const [merc, sue, serv, alq, pesos, aumentos] = await Promise.all([
    // Mercaderías: Laspeyres por insumo (cantidades del mes anterior), saltos raros aparte.
    db.many(sql`
      WITH comp AS (SELECT DISTINCT v."rowId" FROM gestion_v_compras_distribuidas v WHERE ${lugar} AND ${rango}),
      l AS (
        SELECT ${mesDe(fFactura)} AS m, d.codigo || '|' || COALESCE(UPPER(TRIM(d.medida)), '') AS k,
               -- "neto" del 25 es el precio UNITARIO: el valor del renglón es totalIns (o neto × cantidad).
               -- Antes se sumaba neto como si fuera el total: el "precio" bajaba cuando se compraba más
               -- cantidad (Comercio oct-26: -11,6% a 3 meses en vez de +2,1%). Diego 05/11/2026.
               SUM(d.cantidad) AS q, SUM(COALESCE(d."totalIns", d.neto * d.cantidad)) AS val
        FROM gestion_detalle_compras d
        JOIN gestion_compras c ON c."rowId" = d."compraId"
        JOIN comp ON comp."rowId" = c."rowId"
        JOIN ${cc} ON cc.organization_id = ${organizationId}
                  AND cc.codigo = COALESCE(d."codCga", c."conceptoCodigoManual", c."conceptoCodigo")
        WHERE cc."codRga" = ${RUBRO.mercaderias} AND ${fFactura} >= ${desde}::timestamp AND ${fFactura} < ${finRef}::timestamp
          AND d.cantidad > 0 AND d.neto > 0 AND d.codigo IS NOT NULL
        GROUP BY 1, 2),
      p AS (SELECT m, k, q, val / q AS pr FROM l),
      par AS (SELECT a.m, a.pr AS pa, b.pr AS pb, b.q AS qb, (a.pr / b.pr BETWEEN 0.667 AND 1.5) AS ok
              FROM p a JOIN p b ON b.k = a.k AND b.m = ${anterior("a.m")})
      SELECT m, (SUM(qb * pa) FILTER (WHERE ok) / NULLIF(SUM(qb * pb) FILTER (WHERE ok), 0) - 1)::float8 AS v,
             (COUNT(*) FILTER (WHERE NOT ok))::int AS revisar
      FROM par GROUP BY m`),
    // Sueldos: mediana de la variación del mismo empleado (liquidación de sueldo + presentismo).
    db.many(sql`
      WITH e AS (
        SELECT ${mesDe(fecha)} AS m, v.codigo AS emp, SUM(${imp}) AS s
        FROM gestion_v_compras_distribuidas v
        JOIN ${cc} ON ${concepto}
        JOIN gestion_empleados em ON em.codigo = v.codigo AND em.business_id = v.business_id_origen
                                 AND em.branch_id IS NOT DISTINCT FROM v.branch_id_origen
        WHERE ${lugar} AND ${rango} AND cc."codRga" = ${RUBRO.personal}
          AND cc.nombre ~* '(liquidaci.*sueldo|presentismo)' AND cc.nombre !~* '(sac|final)'
        GROUP BY 1, 2 HAVING SUM(${imp}) > 0)
      , st AS (SELECT m, COUNT(*)::int AS n, SUM(s)::float8 AS tot FROM e GROUP BY m),
      va AS (
        SELECT a.m, (exp(percentile_cont(0.5) WITHIN GROUP (ORDER BY ln(a.s / b.s))) - 1)::float8 AS v
        FROM e a JOIN e b ON b.emp = a.emp AND b.m = ${anterior("a.m")}
        WHERE a.s / b.s BETWEEN 0.5 AND 2 GROUP BY a.m HAVING COUNT(*) >= 3)
      SELECT st.m, st.n, st.tot, va.v FROM st LEFT JOIN va ON va.m = st.m`),
    // Servicios: mediana de la variación de cada proveedor × concepto.
    db.many(sql`
      WITH s AS (
        SELECT ${mesDe(fecha)} AS m, COALESCE(v.codigo, '') || '|' || cc.codigo AS k, SUM(${imp}) AS val
        FROM gestion_v_compras_distribuidas v JOIN ${cc} ON ${concepto}
        WHERE ${lugar} AND ${rango} AND cc."codRga" = ${RUBRO.servicios}
        GROUP BY 1, 2 HAVING SUM(${imp}) > 0)
      SELECT a.m, (exp(percentile_cont(0.5) WITHIN GROUP (ORDER BY ln(a.val / b.val))) - 1)::float8 AS v
      FROM s a JOIN s b ON b.k = a.k AND b.m = ${anterior("a.m")}
      WHERE a.val / b.val BETWEEN 0.667 AND 1.5 GROUP BY a.m HAVING COUNT(*) >= 2`),
    // Alquiler: el monto del mes. Entra a la canasta (Diego 20/11/2026: «el alquiler no lo saquemos
    // afuera»; antes quedaba «en revisión» y no había cómo volver a ponerlo).
    db.many(sql`
      SELECT ${mesDe(fecha)} AS m, SUM(${imp})::float8 AS total
      FROM gestion_v_compras_distribuidas v JOIN ${cc} ON ${concepto}
      WHERE ${lugar} AND ${rango} AND cc."codRga" = ${RUBRO.alquiler}
      GROUP BY 1`),
    // Pesos: gasto de cada rubro en los últimos 6 meses.
    db.many(sql`
      SELECT cc."codRga" AS r, SUM(${imp})::float8 AS total
      FROM gestion_v_compras_distribuidas v JOIN ${cc} ON ${concepto}
      WHERE ${lugar} AND ${fecha} >= ${desdePeso}::timestamp AND ${fecha} < ${finRef}::timestamp
        AND cc."codRga" IN (${RUBRO.mercaderias}, ${RUBRO.servicios}, ${RUBRO.personal}, ${RUBRO.alquiler})
      GROUP BY 1`),
    sucAumentos !== undefined
      ? db.many(sql`
          SELECT a.fecha::text AS fecha, a.origen, a.pct::float8 AS pct, a.provisorio, a.detalle
          FROM gestion_aumentos_precio a
          WHERE ${filtroSucursalSql("a", businessId, sucAumentos)} AND NOT a.descartado ORDER BY a.fecha`)
      : Promise.resolve([]),
  ]);

  const serie = (filas) => {
    const map = new Map(filas.map((f) => [f.m, f.v == null ? null : Number(f.v)]));
    return meses.slice(1).map((m) => map.get(m) ?? null);
  };
  // Sueldos: los meses a medio cargar no se miden, se estiman (ver estimarIncompletos).
  const stSue = new Map(sue.map((f) => [f.m, { n: Number(f.n), tot: Number(f.tot) }]));
  const sueldos = estimarIncompletos(serie(sue), meses.map((m) => stSue.get(m) ?? null));
  const alqMap = new Map(alq.map((a) => [a.m, Number(a.total)]));
  const alqVar = meses.slice(1).map((m, i) => {
    const a = alqMap.get(m), b = alqMap.get(meses[i]);
    return a != null && b != null && b > 0 ? a / b - 1 : null;
  });
  const peso = (r) => Number(pesos.find((p) => p.r === r)?.total ?? 0);
  const componentes = [
    { clave: "sueldos", nombre: "Sueldos", peso: peso(RUBRO.personal), ...sueldos, cuenta: true },
    { clave: "mercaderias", nombre: "Mercaderías", peso: peso(RUBRO.mercaderias), variaciones: serie(merc), cuenta: true,
      aRevisar: merc.find((x) => x.m === meses[N - 1])?.revisar ?? 0 },
    { clave: "servicios", nombre: "Servicios", peso: peso(RUBRO.servicios), variaciones: serie(serv), cuenta: true },
    { clave: "alquiler", nombre: "Alquiler", peso: peso(RUBRO.alquiler), variaciones: alqVar, cuenta: true },
  ].filter((c) => c.peso > 0);

  return { meses: meses.slice(1), componentes, aumentos };
}

const FECHA = /^\d{4}-\d{2}-\d{2}$/;
function leerAumento(body, sucursal) {
  const fecha = String(body?.fecha ?? "");
  if (sucursal === undefined || !FECHA.test(fecha) || Number.isNaN(Date.parse(fecha))) return null;
  return { fecha };
}

// Anota un aumento de precios de la carta (sin duplicar). Si era uno detectado y descartado, vuelve a valer.
async function anotarAumento({ businessId, sucursal, body }) {
  const suc = await sucursalDeAumentos(businessId, sucursal);
  const d = leerAumento(body, suc);
  if (!d) throw new ErrorDatos("Datos inválidos");
  await db.execute(sql`
    INSERT INTO gestion_aumentos_precio (business_id, branch_id, fecha, origen)
    VALUES (${businessId}, ${suc}::bigint, ${d.fecha}::date, 'manual')
    ON CONFLICT (business_id, branch_id, fecha) DO UPDATE SET descartado = false`);
  return { ok: true };
}

// Saca un aumento mal anotado (o mal detectado). Uno detectado se marca descartado (si se borrara,
// la próxima detección lo volvería a agregar).
// Tablero #10: borrar un aumento queda en Notificaciones con «Deshacer» (lo vuelve a anotar en la
// misma sucursal; anotarAumento reactiva uno detectado o recrea uno manual).
async function borrarAumento({ businessId, sucursal, body, actorUserId = null, sucursalParam = null }) {
  const suc = await sucursalDeAumentos(businessId, sucursal);
  const d = leerAumento(body, suc);
  if (!d) throw new ErrorDatos("Datos inválidos");
  const donde = sql`business_id = ${businessId} AND branch_id IS NOT DISTINCT FROM ${suc}::bigint AND fecha = ${d.fecha}::date`;
  await db.execute(sql`UPDATE gestion_aumentos_precio SET descartado = true WHERE ${donde} AND origen = 'detectado'`);
  await db.execute(sql`DELETE FROM gestion_aumentos_precio WHERE ${donde} AND origen = 'manual'`);
  const [a, m, dd] = d.fecha.split("-");
  require("../../notificationService").avisarAlEquipo({
    businessId, actorUserId, type: "aumento_borrado", incluirActor: true,
    title: `Se borró el aumento de precios del ${dd}/${m}/${a}`,
    message: "Si fue un error, tocá Deshacer y vuelve a quedar anotado.",
    metadata: { kind: "aumento_borrado", fecha: d.fecha, sucursal: sucursalParam ?? null },
  }).catch((e) => console.error("[aumentos] aviso", e?.message || e));
  return { ok: true };
}

// ---------------------------------------------------------------- actualizado / rango de años
// "Actualizado al …" del encabezado del panel (Diego, 24/10/2026): último día con ventas y con
// compras del negocio/sucursal, y cuándo fue la última importación que salió bien.
async function obtenerActualizado({ businessId, sucursal }) {
  const filtro = (alias) => sql`${sql.raw(alias)}.fecha <= now() + interval '1 day' AND ${filtroSucursalSql(alias, businessId, sucursal)}`;
  const r = await db.one(sql`
    SELECT
      -- MAX(fecha)::date y no MAX(fecha::date): así sale del índice al toque (6 s → 10 ms, 29/10/2026).
      (SELECT to_char(MAX(v.fecha)::date, 'YYYY-MM-DD') FROM gestion_ventas v WHERE ${filtro("v")}) AS ventas,
      (SELECT to_char(MAX(c.fecha)::date, 'YYYY-MM-DD') FROM gestion_compras c WHERE ${filtro("c")}) AS compras,
      (SELECT MAX("creadoEn") FROM gestion_import_logs WHERE estado = 'ok' AND business_id = ${businessId}) AS importado
  `);
  return {
    ventas: r?.ventas ?? null,
    compras: r?.compras ?? null,
    importado: r?.importado ? new Date(r.importado).toISOString() : null,
  };
}

async function obtenerRangoAnios({ businessId, sucursal }) {
  const fc = filtroSucursalSql("c", businessId, sucursal);
  const fv = filtroSucursalSql("v", businessId, sucursal);
  // COALESCE(fechaManual, fecha) en compras — un override manual de fecha puede mover la fila a
  // otro año. MIN/MAX directo sobre la fecha: sale de los índices de fecha (29/10/2026).
  const row = await db.one(sql`
    SELECT EXTRACT(YEAR FROM LEAST(t.c_min, t.v_min))::int    AS "minYear",
           EXTRACT(YEAR FROM GREATEST(t.c_max, t.v_max))::int AS "maxYear"
    FROM (
      SELECT
        (SELECT MIN(COALESCE(c."fechaManual", c.fecha)) FROM gestion_compras c WHERE ${fc}) AS c_min,
        (SELECT MAX(COALESCE(c."fechaManual", c.fecha)) FROM gestion_compras c WHERE ${fc}) AS c_max,
        (SELECT MIN(v.fecha) FROM gestion_ventas v WHERE ${fv}) AS v_min,
        (SELECT MAX(v.fecha) FROM gestion_ventas v WHERE ${fv}) AS v_max
    ) t
  `);
  return resolveAnioRange(row?.minYear ?? null, row?.maxYear ?? null, new Date().getFullYear());
}

// ---------------------------------------------------------------- año mes a mes (/m/anual)
// Port de app/api/m/anual: el año mes a mes (ventas y gastos por rubro de cada mes), con los
// filtros de la fila Egresos (Económica, rubros visibles). Lo usan las tarjetas KPI y la
// proyección de egresos.
async function obtenerAnual({ organizationId, businessId, anio, sucursal }) {
  if (!anio) throw new ErrorDatos("Datos inválidos");
  const condV = sql.join(buildPivotConditions({ year: anio, tableAlias: "v", hasFechaManual: false, businessId, sucursal }), " AND ");
  const condC = sql.join(buildPivotConditions({ year: anio, tableAlias: "c", businessId, sucursal, filterRubrosOcultos: true, excluirRowIds: await copiasExcluidas({ businessId, organizationId }) }), " AND ");
  const [ventas, rubros] = await Promise.all([
    db.many(sql`
      -- Primero por ticket (día + comprobante) y después por mes: 4 veces más rápido que COUNT(DISTINCT …)
      -- (Comercio 2026: 409 → 97 ms, 23/11/2026).
      SELECT mes, SUM(t)::float8 AS total, COUNT(*)::int AS tickets, SUM(c)::int AS cubiertos FROM (
        SELECT EXTRACT(MONTH FROM v.fecha)::int AS mes, v.fecha::date, v.comprobant,
               SUM(COALESCE(v."importeManual", v.importe)) AS t, SUM(${CUBIERTOS}) AS c
        FROM gestion_ventas v WHERE ${condV} AND v."importeManual" IS DISTINCT FROM 0 GROUP BY 1, 2, 3) x
      GROUP BY 1`),
    db.many(sql`
      SELECT EXTRACT(MONTH FROM COALESCE(c."fechaManual", c.fecha))::int AS mes,
             COALESCE(rc.nombre, 'Sin Rubro') AS rubro, SUM(COALESCE(c."importeManual", c.importe))::float8 AS total
      FROM ${fuenteCompras(undefined)} c
      ${joinsConcepto({ organizationId, businessId })}
      WHERE ${condC}
      GROUP BY 1, 2`),
  ]);
  const meses = Array.from({ length: 12 }, (_, i) => {
    const lista = rubros.filter((r) => r.mes === i + 1).map((r) => ({ rubro: r.rubro.trim(), total: Number(r.total) })).filter((r) => Math.abs(r.total) > 0.5);
    const v = ventas.find((x) => x.mes === i + 1);
    return { mes: i + 1, ventas: Number(v?.total ?? 0), tickets: v?.tickets ?? 0, cubiertos: v?.cubiertos ?? 0, gastos: lista.reduce((s, r) => s + r.total, 0), rubros: lista };
  });
  return { anio, meses };
}

// Cubiertos del POS: a veces vienen como texto; lo que no es número cuenta 0 (igual que el detalle de ventas).
const CUBIERTOS = sql`COALESCE(NULLIF(regexp_replace(COALESCE(v.cub::text, ''), '[^0-9]', '', 'g'), '')::int, 0)`;

// ---------------------------------------------------------------- el mes, año por año (/m/mes-anios)
// Diego 23/11/2026: comparar un mes contra el mismo mes de años anteriores. Si es el mes en curso, se
// compara del 1 al último día con ventas en todos los años (si no, el año actual siempre pierde).
// Los importes se llevan a «pesos de hoy» con el IPC; tickets y cubiertos no se ajustan.
async function obtenerMesAnios({ businessId, anio, mes, sucursal, completo = false }) {
  if (!anio || !mes || mes > 12) throw new ErrorDatos("Datos inválidos");
  const lugar = filtroSucursalSql("v", businessId, sucursal);
  const hoy = new Date(Date.now() - 3 * 3_600_000);
  const enCurso = anio === hoy.getUTCFullYear() && mes === hoy.getUTCMonth() + 1;
  // completo: el front reemplaza el mes en curso por su proyección (Diego 23/11/2026: «siempre el mes
  // actual con proyección»), así que los otros años van con el mes entero.
  let hastaDia = 31;
  if (enCurso && !completo) {
    const u = await db.one(sql`SELECT EXTRACT(DAY FROM MAX(v.fecha))::int AS d FROM gestion_ventas v
      WHERE ${lugar} AND v.fecha >= make_date(${anio}::int, ${mes}::int, 1) AND v.fecha < make_date(${anio}::int, ${mes}::int, 1) + interval '1 month'`);
    hastaDia = u?.d ?? 0;
  }
  const [filas, ipc] = await Promise.all([
    hastaDia ? db.many(sql`
      SELECT anio, SUM(t)::float8 AS ventas, COUNT(*)::int AS tickets, SUM(c)::int AS cubiertos FROM (
        SELECT g.y AS anio, v.fecha::date, v.comprobant, SUM(COALESCE(v."importeManual", v.importe)) AS t, SUM(${CUBIERTOS}) AS c
        FROM generate_series(2000, ${anio}::int) g(y)
        JOIN gestion_ventas v ON v.fecha >= make_date(g.y, ${mes}::int, 1)
                             AND v.fecha < LEAST(make_date(g.y, ${mes}::int, 1) + interval '1 month', make_date(g.y, ${mes}::int, 1) + ${hastaDia}::int)
        WHERE ${lugar} AND v.importe IS NOT NULL AND COALESCE(v."importeManual", v.importe) != 0
        GROUP BY 1, 2, 3) x
      GROUP BY 1 ORDER BY 1`) : [],
    require('../ipc').nivelesIpc().catch(() => ({ disponible: false })),
  ]);
  const clave = (a) => `${a}-${String(mes).padStart(2, "0")}`;
  const hoyNivel = ipc.disponible ? ipc.nivel.get(ipc.hasta) : null;
  const anios = filas.map((f) => {
    // El mes en curso todavía no tiene IPC: vale como «hoy» (factor 1).
    const k = clave(f.anio) > (ipc.hasta ?? "") ? ipc.hasta : clave(f.anio);
    const nivel = ipc.disponible ? ipc.nivel.get(k) : null;
    return { anio: f.anio, ventas: Number(f.ventas ?? 0), ventasHoy: nivel ? Number(f.ventas ?? 0) * (hoyNivel / nivel) : null,
      tickets: f.tickets ?? 0, cubiertos: f.cubiertos ?? 0 };
  });
  return { anio, mes, hastaDia: enCurso && !completo ? hastaDia : null, ipc: ipc.disponible ? { disponible: true, hasta: ipc.hasta } : { disponible: false }, anios };
}

// ---------------------------------------------------------------- histórico de ventas (/m/historico)
// Diego 23/11/2026: un solo gráfico que cambia entre «mes a mes», «{mes} histórico» y «anual
// histórico». Se manda todo el historial por año y mes (unas 130 filas) y el celular arma cada vista
// sin volver a pedir. Pesos de cada mes llevados a pesos de hoy con el IPC; tickets y cubiertos no.
// Recorre toda la historia del negocio (Bar: 200 mil filas, 1,2 s en testing): se guarda 1 h en memoria.
const cacheHistorico = new Map();
async function obtenerHistorico({ businessId, sucursal }) {
  const clave = `${businessId}|${sucursal === undefined ? "*" : sucursal}`;
  const c = cacheHistorico.get(clave);
  if (c && Date.now() - c.t < 3_600_000) return c.r;
  const lugar = filtroSucursalSql("v", businessId, sucursal);
  // «Anual histórico» hasta hoy, todo real (Diego 29/11/2026): del mes en curso, cada año hasta el
  // mismo día que el último con ventas de este año.
  // El corte es el último día CON VENTAS, no el reloj: el 1/12 a la mañana todavía no hay ventas de
  // diciembre y el último mes con datos es noviembre (Diego 01/12/2026).
  const u = await db.one(sql`SELECT EXTRACT(YEAR FROM MAX(v.fecha))::int AS a, EXTRACT(MONTH FROM MAX(v.fecha))::int AS m,
    EXTRACT(DAY FROM MAX(v.fecha))::int AS d FROM gestion_ventas v WHERE ${lugar} AND v.fecha < now() + interval '1 day'`);
  const anioHoy = u?.a ?? 0, mesHoy = u?.m ?? 0;
  const hastaDia = u?.d ?? 0;
  const [filas, ipc, parcial] = await Promise.all([
    db.many(sql`
      SELECT anio, mes, SUM(t)::float8 AS ventas, COUNT(*)::int AS tickets, SUM(c)::int AS cubiertos FROM (
        SELECT EXTRACT(YEAR FROM v.fecha)::int AS anio, EXTRACT(MONTH FROM v.fecha)::int AS mes, v.fecha::date, v.comprobant,
               SUM(COALESCE(v."importeManual", v.importe)) AS t, SUM(${CUBIERTOS}) AS c
        FROM gestion_ventas v
        WHERE ${lugar} AND v.fecha < now() + interval '1 day' AND v.importe IS NOT NULL AND COALESCE(v."importeManual", v.importe) != 0
        GROUP BY 1, 2, 3, 4) x
      GROUP BY 1, 2 ORDER BY 1, 2`),
    require('../ipc').nivelesIpc().catch(() => ({ disponible: false })),
    hastaDia ? db.many(sql`
      SELECT anio, SUM(t)::float8 AS ventas, COUNT(*)::int AS tickets, SUM(c)::int AS cubiertos FROM (
        SELECT EXTRACT(YEAR FROM v.fecha)::int AS anio, v.fecha::date, v.comprobant,
               SUM(COALESCE(v."importeManual", v.importe)) AS t, SUM(${CUBIERTOS}) AS c
        FROM gestion_ventas v
        WHERE ${lugar} AND EXTRACT(MONTH FROM v.fecha) = ${mesHoy}::int AND EXTRACT(DAY FROM v.fecha) <= ${hastaDia}::int
          AND v.fecha < now() + interval '1 day' AND v.importe IS NOT NULL AND COALESCE(v."importeManual", v.importe) != 0
        GROUP BY 1, 2, 3) x
      GROUP BY 1 ORDER BY 1`) : [],
  ]);
  const hoyNivel = ipc.disponible ? ipc.nivel.get(ipc.hasta) : null;
  const aHoy = (anio, mes, ventas) => {
    const k = `${anio}-${String(mes).padStart(2, "0")}`;
    const nivel = ipc.disponible ? ipc.nivel.get(k > ipc.hasta ? ipc.hasta : k) : null;
    return nivel ? ventas * (hoyNivel / nivel) : null;
  };
  const mesActual = { anio: anioHoy, mes: mesHoy, hastaDia, anios: parcial.map((f) => ({ anio: f.anio, ventas: Number(f.ventas ?? 0),
    ventasHoy: aHoy(f.anio, mesHoy, Number(f.ventas ?? 0)), tickets: f.tickets ?? 0, cubiertos: f.cubiertos ?? 0 })) };
  const meses = filas.map((f) => {
    const k = `${f.anio}-${String(f.mes).padStart(2, "0")}`;
    // Un mes sin IPC publicado todavía (el en curso) vale como «hoy».
    const nivel = ipc.disponible ? ipc.nivel.get(k > ipc.hasta ? ipc.hasta : k) : null;
    const ventas = Number(f.ventas ?? 0);
    return { anio: f.anio, mes: f.mes, ventas, ventasHoy: nivel ? ventas * (hoyNivel / nivel) : null, tickets: f.tickets ?? 0, cubiertos: f.cubiertos ?? 0 };
  });
  const r = { ipc: ipc.disponible ? { disponible: true, hasta: ipc.hasta } : { disponible: false }, meses, mesActual };
  cacheHistorico.set(clave, { t: Date.now(), r });
  return r;
}

// El mes de un vistazo para el celular: ventas, gastos por rubro y resultado, con los mismos filtros
// que el Panel (Económica, rubros visibles). Liviano: solo sumas.
async function obtenerResumenMes({ organizationId, businessId, anio, mes, sucursal }) {
  if (!anio || !mes || mes > 12) throw new ErrorDatos("Datos inválidos");
  const condV = sql.join(buildPivotConditions({ year: anio, tableAlias: "v", hasFechaManual: false, businessId, sucursal, months: [mes] }), " AND ");
  const condC = sql.join(buildPivotConditions({ year: anio, tableAlias: "c", businessId, sucursal, months: [mes], filterRubrosOcultos: true, excluirRowIds: await copiasExcluidas({ businessId, organizationId }) }), " AND ");
  const [ventas, rubros] = await Promise.all([
    db.one(sql`SELECT SUM(COALESCE(v."importeManual", v.importe))::float8 AS total FROM gestion_ventas v WHERE ${condV}`),
    db.many(sql`
      SELECT COALESCE(rc.nombre, 'Sin Rubro') AS rubro, SUM(COALESCE(c."importeManual", c.importe))::float8 AS total
      FROM ${fuenteCompras(undefined)} c
      ${joinsConcepto({ organizationId, businessId })}
      WHERE ${condC}
      GROUP BY 1 ORDER BY 2 DESC`),
  ]);
  const v = Number(ventas?.total ?? 0);
  const lista = rubros.map((r) => ({ rubro: r.rubro.trim(), total: Number(r.total) })).filter((r) => Math.abs(r.total) > 0.5);
  const gastos = lista.reduce((s, r) => s + r.total, 0);
  const foodCostProy = await factoresFoodCost({ organizationId, businessId, anio, mes, sucursal }).catch((e) => {
    console.error('[resumen] food cost proyectado', e.message); return null;
  });
  return { ventas: v, gastos, resultado: v - gastos, rubros: lista, foodCostProy };
}

// Gastos del mes por rubro con las subas de temporada (aguinaldo y cualquier suba de calendario,
// Diego 10/12/2026). El cálculo vive en gastos-estacional.js; lo usan el Panel y el celular.
async function obtenerGastosEstacional(p) {
  if (!p.anio || !p.mes || p.mes > 12) throw new ErrorDatos("Datos inválidos");
  const excluirRowIds = await copiasExcluidas({ businessId: p.businessId, organizationId: p.organizationId });
  return require('./gastos-estacional').obtenerGastosEstacional({ ...p, excluirRowIds }, { sql, db, buildPivotConditions, fuenteCompras, joinsConcepto });
}

// Food cost del mes en curso con LA MISMA proyección que Artículos (Diego 23/11/2026: «las proyecciones
// también dan distintas y no deberían»): compras con el ritmo de cada día y el efecto víspera, sobre los
// rubros de insumo que van a Mercaderías (services/foodCostProyeccion.js). El celular multiplica lo
// cargado de Mercaderías por factorCompras. Solo el mes en curso; null si no hay con qué proyectar.
async function factoresFoodCost({ organizationId, businessId, anio, mes, sucursal }) {
  const hoy = new Date(Date.now() - 3 * 3600e3);
  if (anio !== hoy.getUTCFullYear() || mes !== hoy.getUTCMonth() + 1) return null;
  const pool = require('../../../config/db');
  const { principalDe } = require('../../foodCostAjustes');
  const principal = await principalDe(businessId);
  const { rows } = await pool.query(
    `SELECT DISTINCT ir.nombre FROM insumo_rubros ir
       JOIN gestion_conceptos_caja cc ON cc.organization_id = $2 AND cc.codigo::text = COALESCE(ir.cpto_caja_lazarillo::text, ir.cpto_caja::text)
       JOIN gestion_rubros_concepto_caja rc ON rc.organization_id = $2 AND rc.codigo = cc."codRga"
      WHERE ir.business_id = $1 AND rc.nombre ILIKE '%mercader%'`, [principal, organizationId]);
  if (!rows.length) return null;
  const branchId = sucursal === undefined ? 'all' : sucursal === null ? 'none' : sucursal;
  const p = await require('../../foodCostProyeccion').proyeccionFoodCost({ businessId, rubros: rows.map((r) => r.nombre), branchId });
  if (!p || p.mes !== `${anio}-${String(mes).padStart(2, '0')}`) return null;
  return { factorCompras: p.compras.factor, factorVentas: p.ventas.factor, metodo: p.compras.metodo, corte: p.corte };
}

// Editor de «Facturas que se repiten» (Diego 18/11/2026).
const conDatos = (fn) => async (args) => {
  try { return await fn(args); } catch (e) { if (e.datos) throw new ErrorDatos(e.message); throw e; }
};
const obtenerRecurrentes = conDatos(recurrentesApi.obtenerRecurrentes);
const guardarRecurrentes = conDatos(recurrentesApi.guardarRecurrentes);
const clientesDelPos = conDatos(recurrentesApi.clientesDelPos);

module.exports = {
  ErrorDatos,
  obtenerAnual,
  obtenerMesAnios,
  obtenerHistorico,
  obtenerResumenMes,
  obtenerGastosEstacional,
  obtenerProyeccion,
  obtenerRecurrentes,
  guardarRecurrentes,
  clientesDelPos,
  obtenerEquilibrio,
  obtenerEquilibrioVariables,
  guardarEquilibrioVariables,
  obtenerFlujoCaja,
  guardarFlujoCaja,
  obtenerDiferenciaCaja,
  obtenerCanasta,
  anotarAumento,
  borrarAumento,
  obtenerActualizado,
  obtenerRangoAnios,
};
