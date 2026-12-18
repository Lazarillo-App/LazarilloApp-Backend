// services/gestion/prestamos-api.js
// Préstamos del Panel: los de Mercado Pago (solos) y los de otros bancos (cargados a mano).
// La cuenta está en prestamos-calc.js; el modelo en db/migrations/live/208_prestamos.sql.
const { sql, db } = require('./db');
const { ErrorDatos } = require('./dashboard/resultados-api');
const { calcularFinanciacion, costoTotal } = require('./prestamos-calc');
const { copiasExcluidas } = require('./dashboard/duplicados');

const CREDITS = sql`m.raw->'point_of_interaction'->>'type' = 'CREDITS'`;
// Mercado Crédito como proveedor: mismo CUIT que Mercado Pago, con «crédito» en el nombre.
const ES_MC_PROV = sql`(regexp_replace(COALESCE(pr.cuit, ''), '\\D', '', 'g') = '30703088534' AND pr.nombre ~* 'cr[eé]dito')`;

const hoyAR = () => new Date(Date.now() - 3 * 3600_000).toISOString().slice(0, 10);
const r2 = (n) => Math.round((Number(n) || 0) * 100) / 100;

// Filtros por sucursal: undefined = todas, null = principal, número = esa sucursal.
const filtroBranch = (col, sucursal) => (sucursal === undefined ? sql`TRUE`
  : sucursal === null ? sql`${sql.raw(col)} IS NULL` : sql`${sql.raw(col)} = ${Number(sucursal)}`);
const filtroMp = (sucursal) => (sucursal === undefined ? sql`TRUE` : sql`m.sucursal = ${sucursal === null ? 0 : Number(sucursal)}`);

function error(mensaje) { return new ErrorDatos(mensaje); }

async function cargarPrestamos(businessId, sucursal) {
  const [guardados, mp] = await Promise.all([
    db.many(sql`
      SELECT id::int, origen, mp_ref, entidad, to_char(fecha, 'YYYY-MM-DD') AS fecha, monto_recibido::float8 AS recibido,
             total_a_devolver::float8 AS total, cuotas, proveedor_cod, nota, branch_id::int AS sucursal
        FROM gestion_prestamos WHERE business_id = ${businessId} AND ${filtroBranch('branch_id', sucursal)}`),
    db.many(sql`
      SELECT m.raw->>'external_reference' AS ref, to_char(m.fecha, 'YYYY-MM-DD') AS fecha, m.importe::float8 AS recibido,
             NULLIF(m.sucursal, 0)::int AS sucursal
        FROM mp_pagos m
       WHERE m.business_id = ${businessId} AND m.rol = 'cobro' AND ${CREDITS} AND COALESCE(m.estado, 'approved') = 'approved'
         AND ${filtroMp(sucursal)}`),
  ]);
  const porRef = new Map(guardados.filter((g) => g.mp_ref).map((g) => [g.mp_ref, g]));
  const prestamos = [];
  for (const p of mp) {
    const g = porRef.get(p.ref);
    prestamos.push({
      id: g?.id ?? null, origen: 'mp', ref: p.ref, entidad: 'Mercado Pago', fecha: p.fecha, recibido: p.recibido,
      total: g?.total ?? null, cuotas: g?.cuotas ?? null, nota: g?.nota ?? null, sucursal: p.sucursal,
    });
  }
  for (const g of guardados) {
    if (g.origen !== 'manual') continue;
    prestamos.push({ id: g.id, origen: 'manual', ref: `manual:${g.id}`, entidad: g.entidad, fecha: g.fecha, recibido: g.recibido,
      total: g.total, cuotas: g.cuotas, proveedorCod: g.proveedor_cod, nota: g.nota, sucursal: g.sucursal });
  }
  prestamos.sort((a, b) => (a.fecha < b.fecha ? -1 : 1));
  return prestamos.map((p) => ({ ...p, costo: costoTotal(p) }));
}

async function obtener({ businessId, organizationId, sucursal, anio }) {
  const y = Number.isInteger(anio) ? anio : Number(hoyAR().slice(0, 4));
  const desde = `${y}-01-01`;
  const prestamos = await cargarPrestamos(businessId, sucursal);
  const provsManual = [...new Set(prestamos.filter((p) => p.origen === 'manual' && p.proveedorCod).map((p) => p.proveedorCod))];
  // Facturas cargadas dos veces (mismo número a dos proveedores) cuentan una sola vez, como en el Panel.
  const excluidas = await copiasExcluidas({ businessId, organizationId });
  const fechaC = sql`COALESCE(c."fechaManual", c.fecha)`;
  const delAnio = sql`${fechaC} >= ${desde}::date AND ${fechaC} < ${desde}::date + interval '1 year'`;
  const [debitos, detalles, facturas, pagos, intereses] = await Promise.all([
    db.many(sql`
      SELECT m.mp_id::text AS ref, to_char(m.fecha, 'YYYY-MM-DD') AS fecha, m.importe::float8 AS importe
        FROM mp_pagos m
       WHERE m.business_id = ${businessId} AND m.rol = 'pago' AND ${CREDITS} AND COALESCE(m.estado, 'approved') = 'approved'
         AND m.fecha >= ${desde}::date AND m.fecha < ${desde}::date + interval '1 year' AND ${filtroMp(sucursal)}`),
    db.many(sql`SELECT cuota_ref, interes::float8, impuestos::float8 FROM gestion_prestamo_cuotas WHERE business_id = ${businessId}`),
    // Facturas de Mercado Crédito (ya en el económico), por mes.
    db.many(sql`
      SELECT EXTRACT(MONTH FROM COALESCE(c."fechaManual", c.fecha))::int AS mes, SUM(COALESCE(c."importeManual", c.importe))::float8 AS importe
        FROM gestion_compras c
        LEFT JOIN gestion_proveedores pr ON pr.organization_id = ${organizationId} AND pr.codigo = c.codigo
       WHERE c.business_id = ${businessId} AND ${filtroBranch('c.branch_id', sucursal)}
         AND COALESCE(c."fechaManual", c.fecha) >= ${desde}::date AND COALESCE(c."fechaManual", c.fecha) < ${desde}::date + interval '1 year'
         AND (${ES_MC_PROV} OR c.proveedor ~* 'mercado\\s*cr[eé]dito')
         AND NOT (c."rowId" = ANY(${excluidas}::text[]))
       GROUP BY 1`),
    // Pagos ya cargados (Financiera) a Mercado Crédito o al proveedor de un préstamo cargado a mano.
    db.many(sql`
      SELECT EXTRACT(MONTH FROM COALESCE(p."fechaPagoManual", p."fechaPago"))::int AS mes, SUM(p.importe)::float8 AS importe
        FROM gestion_pagos p
        LEFT JOIN gestion_proveedores pr ON pr.organization_id = ${organizationId} AND pr.codigo = p."codPro"
       WHERE p.business_id = ${businessId} AND ${filtroBranch('p.branch_id', sucursal)}
         AND COALESCE(p."fechaPagoManual", p."fechaPago") >= ${desde}::date
         AND COALESCE(p."fechaPagoManual", p."fechaPago") < ${desde}::date + interval '1 year'
         AND (${ES_MC_PROV} OR p.proveedor ~* 'mercado\\s*cr[eé]dito' OR p."codPro" = ANY(${provsManual}::text[]))
       GROUP BY 1`),
    // Intereses de préstamos ya cargados como gasto a otro proveedor (p. ej. «Iva+interes Prestamo Mercado Pago»
    // en gastos varios): ya están en el económico, no se suman de nuevo.
    db.many(sql`
      SELECT EXTRACT(MONTH FROM ${fechaC})::int AS mes, SUM(COALESCE(c."importeManual", c.importe))::float8 AS importe
        FROM gestion_compras c
        LEFT JOIN gestion_proveedores pr ON pr.organization_id = ${organizationId} AND pr.codigo = c.codigo
       WHERE c.business_id = ${businessId} AND ${filtroBranch('c.branch_id', sucursal)} AND ${delAnio}
         AND NOT (${ES_MC_PROV}) AND COALESCE(c.proveedor, '') !~* 'mercado\\s*cr[eé]dito'
         AND NOT (c."rowId" = ANY(${excluidas}::text[]))
         AND (COALESCE(c."observacManual", c.observac, '') || ' ' || COALESCE(c.detalle, '')) ~* 'pr[eé]stamo'
         AND (COALESCE(c."observacManual", c.observac, '') || ' ' || COALESCE(c.detalle, '')) ~* 'inter[eé]s'
       GROUP BY 1`),
  ]);
  const porMes = (filas) => Object.fromEntries(filas.filter((f) => f.mes).map((f) => [f.mes, f.importe]));
  const calc = calcularFinanciacion({
    anio: y,
    prestamos,
    debitosMp: debitos,
    detalles: Object.fromEntries(detalles.map((d) => [d.cuota_ref, d])),
    facturasMC: porMes(facturas),
    pagosCargados: porMes(pagos),
    interesesCargados: porMes(intereses),
  });
  return { ...calc, prestamos };
}

function validarPrestamo(body = {}, { mp = false } = {}) {
  const total = body.total == null || body.total === '' ? null : Number(body.total);
  const cuotas = body.cuotas == null || body.cuotas === '' ? null : Number(body.cuotas);
  if (total != null && (!Number.isFinite(total) || total <= 0)) throw error('El total a devolver tiene que ser un importe mayor a cero.');
  if (cuotas != null && (!Number.isInteger(cuotas) || cuotas < 1 || cuotas > 360)) throw error('La cantidad de cuotas tiene que ser un número entre 1 y 360.');
  if (mp) return { total, cuotas, nota: body.nota ? String(body.nota).slice(0, 500) : null };
  const recibido = Number(body.recibido);
  if (!Number.isFinite(recibido) || recibido <= 0) throw error('El monto recibido tiene que ser un importe mayor a cero.');
  if (total == null || cuotas == null) throw error('Faltan el total a devolver y la cantidad de cuotas.');
  if (total < recibido) throw error('El total a devolver no puede ser menor que lo que entró.');
  const fecha = String(body.fecha || '').slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(fecha) || Number.isNaN(Date.parse(fecha))) throw error('La fecha no es válida.');
  const sucursal = body.sucursal == null || body.sucursal === '' ? null : Number(body.sucursal);
  return {
    recibido: r2(recibido), total: r2(total), cuotas, fecha, sucursal,
    entidad: String(body.entidad || '').trim().slice(0, 120) || null,
    proveedorCod: body.proveedorCod ? String(body.proveedorCod).slice(0, 40) : null,
    nota: body.nota ? String(body.nota).slice(0, 500) : null,
  };
}

async function crear({ businessId, body, actorUserId }) {
  const v = validarPrestamo(body);
  const r = await db.one(sql`
    INSERT INTO gestion_prestamos (business_id, branch_id, origen, entidad, fecha, monto_recibido, total_a_devolver, cuotas, proveedor_cod, nota, creado_por)
    VALUES (${businessId}, ${v.sucursal}, 'manual', ${v.entidad}, ${v.fecha}::date, ${v.recibido}, ${v.total}, ${v.cuotas}, ${v.proveedorCod}, ${v.nota}, ${actorUserId ?? null})
    RETURNING id::int`);
  return { ok: true, id: r.id };
}

async function editar({ businessId, id, body }) {
  const v = validarPrestamo(body);
  const n = await db.execute(sql`
    UPDATE gestion_prestamos SET branch_id = ${v.sucursal}, entidad = ${v.entidad}, fecha = ${v.fecha}::date, monto_recibido = ${v.recibido},
           total_a_devolver = ${v.total}, cuotas = ${v.cuotas}, proveedor_cod = ${v.proveedorCod}, nota = ${v.nota}, actualizado_en = now()
     WHERE id = ${id} AND business_id = ${businessId} AND origen = 'manual'`);
  if (!n) throw error('No encontré ese préstamo.');
  return { ok: true };
}

async function borrar({ businessId, id }) {
  const p = await db.one(sql`SELECT id FROM gestion_prestamos WHERE id = ${id} AND business_id = ${businessId} AND origen = 'manual'`);
  if (!p) throw error('No encontré ese préstamo.');
  await db.transaction(async (tx) => {
    await tx.execute(sql`DELETE FROM gestion_prestamo_cuotas WHERE business_id = ${businessId} AND cuota_ref LIKE ${`manual:${id}:%`}`);
    await tx.execute(sql`DELETE FROM gestion_prestamos WHERE id = ${id} AND business_id = ${businessId}`);
  });
  return { ok: true };
}

// Préstamo de Mercado Pago: lo que entró viene de Mercado Pago; acá se completa el total a devolver.
async function completarMp({ businessId, ref, body, actorUserId }) {
  const p = await db.one(sql`
    SELECT to_char(m.fecha, 'YYYY-MM-DD') AS fecha, m.importe::float8 AS recibido, NULLIF(m.sucursal, 0)::int AS sucursal
      FROM mp_pagos m WHERE m.business_id = ${businessId} AND m.rol = 'cobro' AND ${CREDITS} AND m.raw->>'external_reference' = ${String(ref)}
     LIMIT 1`);
  if (!p) throw error('No encontré ese préstamo de Mercado Pago.');
  const v = validarPrestamo(body, { mp: true });
  if (v.total != null && v.total < p.recibido) throw error('El total a devolver no puede ser menor que lo que entró.');
  if (v.total == null && v.cuotas == null && !v.nota) {
    await db.execute(sql`DELETE FROM gestion_prestamos WHERE business_id = ${businessId} AND mp_ref = ${String(ref)}`);
    return { ok: true };
  }
  await db.execute(sql`
    INSERT INTO gestion_prestamos (business_id, branch_id, origen, mp_ref, entidad, fecha, monto_recibido, total_a_devolver, cuotas, nota, creado_por)
    VALUES (${businessId}, ${p.sucursal}, 'mp', ${String(ref)}, 'Mercado Pago', ${p.fecha}::date, ${p.recibido}, ${v.total}, ${v.cuotas}, ${v.nota}, ${actorUserId ?? null})
    ON CONFLICT (business_id, mp_ref) WHERE mp_ref IS NOT NULL
    DO UPDATE SET total_a_devolver = EXCLUDED.total_a_devolver, cuotas = EXCLUDED.cuotas, nota = EXCLUDED.nota, actualizado_en = now()`);
  return { ok: true };
}

// Detalle de una cuota (interés e impuestos); el capital es el resto. Sin valores, vuelve al reparto parejo.
async function detallarCuota({ businessId, body = {} }) {
  const ref = String(body.ref || '').slice(0, 120);
  if (!/^(manual:\d+:\d+|\d+)$/.test(ref)) throw error('Cuota inválida.');
  const vacio = (x) => x == null || x === '';
  if (vacio(body.interes) && vacio(body.impuestos)) {
    await db.execute(sql`DELETE FROM gestion_prestamo_cuotas WHERE business_id = ${businessId} AND cuota_ref = ${ref}`);
    return { ok: true };
  }
  const interes = vacio(body.interes) ? 0 : Number(body.interes);
  const impuestos = vacio(body.impuestos) ? 0 : Number(body.impuestos);
  if (![interes, impuestos].every((x) => Number.isFinite(x) && x >= 0)) throw error('Interés e impuestos tienen que ser importes de cero o más.');
  await db.execute(sql`
    INSERT INTO gestion_prestamo_cuotas (business_id, cuota_ref, interes, impuestos, nota)
    VALUES (${businessId}, ${ref}, ${r2(interes)}, ${r2(impuestos)}, ${body.nota ? String(body.nota).slice(0, 500) : null})
    ON CONFLICT (business_id, cuota_ref) DO UPDATE SET interes = EXCLUDED.interes, impuestos = EXCLUDED.impuestos, nota = EXCLUDED.nota, actualizado_en = now()`);
  return { ok: true };
}

module.exports = { obtener, crear, editar, borrar, completarMp, detallarCuota, validarPrestamo };
