// Carga manual del Panel, portada de lazarillo_gestion: facturas (app/api/facturas/*,
// lib/facturas/{guardar,alta,leer-db}), gastos varios, ventas manuales, conceptos y medios de pago.
//
// Tenancy: una factura cargada es del negocio activo. Donde gestion decía PDV acá hay un "lugar"
// del negocio, con un id entero para el payload: negativo = la principal del negocio (-business_id),
// positivo = esa sucursal (branch_id). El reparto entre negocios todavía no se ofrece: pide permisos
// sobre los dos y el motor de apertura.
//
// Después de guardar una factura o un gasto se reaplican las reglas activas sobre esas filas. Va fuera
// de la transacción: la carga ya quedó guardada y un fallo del reparto no la tiene que deshacer.
'use strict';

const { randomUUID } = require('crypto');
const { z } = require('zod');
const { sql, db } = require('./db');
const { armarFactura, comprobanteDe, facturaSchema, facturaSchemaInterna, monedaSchema, CONCEPTO_PERCEPCION, ORIGEN_LAZARILLO, TIPOS_COMPROBANTE } = require('./facturas/armar');
const { facturaDesdeFilas } = require('./facturas/leer');
const { unirInsumos } = require('./facturas/insumos');
const { normalizarComprobante, esTicket } = require('./facturas/saltear-lazarillo');
const { GV_CODIGO, GV_NOMBRE, GV_PREFIJO, siguienteNumeroGV } = require('./gastos-varios/periodo');
const { itemSchema, claveIngreso, PREFIJO_MANUAL, COD_COBRO_MANUAL } = require('./ventas-manuales/carga');
const { conceptoPropioSchema, esPropio, proximoCodigoLazarillo } = require('./conceptos/abm');
const { medioSchema, mismoNombre } = require('./medios-pago/abm');
const { claveFactura, imputarFacturas, combinarPagos, numeroPago } = require('./pagos-proveedor/imputar');
const { leerInsumos, renderConfigurado } = require('./render/db');
const { ErrorDatos } = require('./dashboard/resultados-api');
const { reaplicarReglasActivas } = require('./apertura/motor');
const { pasarFacturaACostos, sacarFacturaDeCostos, sacarMaxirestDeCostos } = require('./facturas/puente-costos');

// Transacción de una carga + reparto de las filas que dejó (el trabajo las anota en `ids`).
async function conReparto(ctx, trabajo) {
  const ids = [];
  const r = await db.transaction((tx) => trabajo(tx, ids));
  await repartirFilas(ctx, ids);
  return r;
}

async function repartirFilas(ctx, rowIds) {
  try {
    const { errores } = await reaplicarReglasActivas(ctx, { rowIds });
    if (errores.length) console.error('[gestion/carga] reparto tras guardar', errores);
    return errores;
  } catch (err) {
    console.error('[gestion/carga] reparto tras guardar', err);
    return [String(err?.message ?? err)];
  }
}

const rechazo = (mensaje, status = 400, extra) => {
  const e = new ErrorDatos(mensaje);
  e.status = status;
  if (extra) e.extra = extra;
  return e;
};
const r2 = (n) => Math.round(n * 100) / 100;
const iso = (d) => (d ? new Date(d).toISOString().slice(0, 10) : null);
const pesos = (n) => `$ ${n.toLocaleString('es-AR', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

// ── Lugares del negocio (principal + sucursales) ────────────────────────────────
const idLugar = (businessId, branchId) => (branchId != null ? Number(branchId) : -Number(businessId));

async function obtenerLugares(cliente, businessId) {
  const negocio = await cliente.one(sql`SELECT id, name FROM app_businesses WHERE id = ${businessId}`);
  // La sucursal marcada is_main es la principal (branch_id NULL en los datos): no va aparte.
  const sucursales = await cliente.many(sql`
    SELECT id, name FROM app_branches
    WHERE business_id = ${businessId} AND NOT COALESCE((props->>'is_main')::boolean, false)
    ORDER BY name`);
  // La principal se llama como su sucursal (la marcada is_main, ej. «FC RAMOS»), igual que en los chips
  // del header; si no tiene, como el negocio (Diego 20/11/2026).
  const main = await cliente.one(sql`
    SELECT name FROM app_branches WHERE business_id = ${businessId} AND COALESCE((props->>'is_main')::boolean, false)
    ORDER BY id LIMIT 1`);
  return [
    { id: idLugar(businessId, null), localId: Number(businessId), branchId: null, nombre: main?.name || negocio?.name || 'Principal' },
    ...sucursales.map((s) => ({ id: Number(s.id), localId: Number(businessId), branchId: Number(s.id), nombre: s.name })),
  ];
}

// ── Actividad ───────────────────────────────────────────────────────────────────
async function registrarActividad(tx, a) {
  await tx.execute(sql`
    INSERT INTO gestion_actividad (organization_id, business_id, tipo, accion, descripcion, "refId", usuario, datos)
    VALUES (${a.organizationId}, ${a.businessId}, ${a.tipo}, ${a.accion}, ${a.descripcion}, ${a.refId ?? null}, ${a.usuario ?? null},
            ${a.datos ? JSON.stringify(a.datos) : null}::jsonb)`);
}

function descripcionFactura(p) {
  const tipo = p.f.tipo === 'Ticket' ? 'Tic' : p.f.tipo;
  const comp = `${tipo} ${p.f.prefijo.padStart(4, '0')}-${p.f.numero.padStart(8, '0')}`;
  return `${p.nombreProv}\n${[comp, p.lugar, pesos(p.total)].filter(Boolean).join(' · ')}`;
}

// ── Preparar y guardar una factura ─────────────────────────────────────────────
async function prepararFactura(cliente, { organizationId, businessId }, body, { ticketConFecha = true, sinConcepto: permitirSinConcepto = false } = {}) {
  const parsed = (permitirSinConcepto ? facturaSchemaInterna : facturaSchema).safeParse(body);
  if (!parsed.success) throw rechazo('Datos inválidos', 400, { detalle: parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`) });
  const f = parsed.data;
  const proveedor = await cliente.one(sql`
    SELECT id, codigo, nombre, razon FROM gestion_proveedores WHERE organization_id = ${organizationId} AND id = ${f.proveedorId}`);
  if (!proveedor) throw rechazo('Proveedor inexistente');
  const lugares = await obtenerLugares(cliente, businessId);
  const usados = new Set(f.registros.flatMap((r) => [r.puntoDeVentaId, ...(r.reparto ?? []).map((x) => x.puntoDeVentaId)]));
  if ([...usados].some((id) => !lugares.some((p) => p.id === id))) throw rechazo('Sucursal inexistente');
  const codigos = [...new Set([...f.registros.map((r) => r.conceptoCodigo).filter(Boolean), ...f.percepciones.map((p) => CONCEPTO_PERCEPCION[p.tipo])])];
  // Insumos sin concepto (Diego 07/11/2026): su fila del 14 va aparte por rubro, para resolverla en Sin rubro.
  const sinConcepto = f.registros.filter((r) => !r.conceptoCodigo && r.insumoCodigo).map((r) => String(r.insumoCodigo).trim().replace(/\.0+$/, ''));
  const rubroDe = new Map(sinConcepto.length ? (await cliente.many(sql`
    SELECT DISTINCT ON (k) k, rubro FROM (
      SELECT regexp_replace(TRIM(i.codigo_maxi::text), '\\.0+$', '') AS k, NULLIF(NULLIF(TRIM(i.rubro), ''), '0') AS rubro,
             (i.business_id = ${businessId}) AS propio, i.activo, i.id
        FROM insumos i
       WHERE i.business_id IN (SELECT id FROM app_businesses WHERE organization_id = ${organizationId})
         AND regexp_replace(TRIM(i.codigo_maxi::text), '\\.0+$', '') = ANY(${sinConcepto}::text[])) x
    ORDER BY k, propio DESC, activo DESC NULLS LAST, id`)).map((x) => [x.k, x.rubro ?? '']) : []);
  const grupoSinConcepto = (r) => rubroDe.get(String(r.insumoCodigo ?? '').trim().replace(/\.0+$/, '')) ?? '';
  const conceptos = await cliente.many(sql`
    SELECT codigo, nombre FROM gestion_conceptos_caja WHERE organization_id = ${organizationId} AND codigo = ANY(${codigos}::text[])`);
  const faltan = codigos.filter((c) => !conceptos.some((x) => x.codigo === c));
  if (faltan.length) throw rechazo(`Concepto de caja inexistente: ${faltan.join(', ')}`);
  let armado;
  try {
    armado = armarFactura(f, { proveedor: { id: proveedor.id, codigo: proveedor.codigo }, pdvs: lugares, conceptos, grupoSinConcepto, ticketConFecha });
  } catch (err) {
    throw rechazo(err instanceof Error ? err.message : 'No se pudo armar la factura');
  }
  if (!armado.filas.length) throw rechazo('La factura no tiene importe');
  const branchDe = new Map(lugares.map((l) => [l.id, l.branchId]));
  return { f, armado, branchDe, lugares, proveedorCodigo: proveedor.codigo, nombreProv: proveedor.nombre ?? proveedor.razon ?? proveedor.codigo };
}

// Período de la factura: solo se guarda si es otro mes que su fecha (si no, la fecha ya lo dice).
const periodoDeFactura = (f) => (f.periodo && f.periodo !== String(f.fecha).slice(0, 7) ? `${f.periodo}-01` : null);

async function insertarArmado(tx, businessId, p) {
  const { armado, nombreProv, branchDe } = p;
  const periodo = periodoDeFactura(p.f);
  await tx.execute(sql`
    INSERT INTO gestion_compras (
      business_id, branch_id, "rowId", comprobante, "codCga", concepto, fecha, codigo, proveedor, detalle, observac,
      importe, "importeTrabajado", "impInt", per1, per2, per3, "proveedorId", "conceptoCodigo", "esBloqueado", origen, periodo
    ) VALUES ${sql.join(armado.filas.map((x) => sql`(
      ${businessId}, ${branchDe.get(x.puntoDeVentaId)}::bigint, ${x.rowId}, ${x.comprobante}, ${x.codCga}, ${x.concepto}, ${x.fecha}::date, ${x.codigo}, ${nombreProv}, ${x.detalle}, ${x.observac},
      ${x.importe}::numeric, ${x.importe}::numeric, ${x.impInt}::numeric, ${x.per1}::numeric, ${x.per2}::numeric, ${x.per3}::numeric,
      ${x.proveedorId}::int, ${x.conceptoCodigo}, ${x.esBloqueado}, ${ORIGEN_LAZARILLO}, ${periodo}::date
    )`))}`);
  if (!armado.lineas.length) return;
  const sucursalDeFila = new Map(armado.filas.map((x) => [x.rowId, branchDe.get(x.puntoDeVentaId)]));
  const principal = branchDe.get(armado.filas[0].puntoDeVentaId);
  await tx.execute(sql`
    INSERT INTO gestion_detalle_compras (
      business_id, branch_id, "rowId", "codPro", "codCpb", numero1, numero2, comprobante, fecha, codigo, nombre, medida,
      cantidad, neto, "totalIns", "ivaTot", "impNtTot", tasa, "codCga", "nomCga", "compraId", "proveedorId", origen
    ) VALUES ${sql.join(armado.lineas.map((l) => sql`(
      ${businessId}, ${(l.compraId ? sucursalDeFila.get(l.compraId) : principal)}::bigint, ${l.rowId}, ${l.codPro}, ${l.codCpb}, ${l.numero1}, ${l.numero2}, ${l.comprobante}, ${l.fecha}::date, ${l.codigo}, ${l.nombre}, ${l.medida},
      ${l.cantidad}::numeric, ${l.neto}::numeric, ${l.totalIns}::numeric, ${l.ivaTot}::numeric, ${l.impNtTot}::numeric, ${l.tasa}::numeric,
      ${l.codCga}, ${l.nomCga}, ${l.compraId}, ${l.proveedorId}::int, ${ORIGEN_LAZARILLO}
    )`))}`);
}

// ¿Ya existe ese comprobante del proveedor en el negocio? (de MaxiRest o de Lazarillo). Las NC se
// comparan sin la letra; los tickets, además, por fecha (su número no es único).
async function yaExiste(cliente, businessId, comprobante, codigo, fecha, excepto) {
  const cpb = normalizarComprobante(comprobante);
  const r = await cliente.one(sql`
    SELECT COUNT(*)::int AS n FROM gestion_compras
    WHERE business_id = ${businessId} AND codigo = ${codigo}
      AND regexp_replace(UPPER(comprobante), '^NC[ABC]?', 'NC') = ${cpb}
      AND (${!esTicket(cpb)}::boolean OR fecha::date = ${fecha}::date)
      AND NOT (${!!excepto}::boolean AND origen IS NOT DISTINCT FROM ${ORIGEN_LAZARILLO} AND comprobante = ${excepto?.comprobante ?? ''}
               AND codigo = ${excepto?.codigo ?? ''}
               -- un ticket excluye solo a sí mismo, no al de igual número de otra fecha
               AND (${!esTicketZ(excepto?.comprobante)}::boolean OR fecha::date = ${iso(excepto?.fecha) || null}::date))`);
  return (r?.n ?? 0) > 0;
}

// Candado por comprobante + proveedor: doble clic o dos personas no pasan los dos el control.
const bloquearComprobante = (tx, businessId, comprobante, codigo) =>
  tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${`factura:${businessId}|${codigo}|${normalizarComprobante(comprobante)}`}))`);

async function guardarCarga(tx, businessId, p, usuario, previa) {
  const a = p.armado;
  await tx.execute(sql`
    INSERT INTO gestion_facturas_movil (business_id, branch_id, comprobante, codigo, "proveedorId", fecha, total, payload, "creadoPor", "actualizadoPor", "creadoEn")
    VALUES (${businessId}, ${p.branchDe.get(a.filas[0].puntoDeVentaId)}::bigint, ${a.filas[0].comprobante}, ${p.proveedorCodigo}, ${p.f.proveedorId},
            ${p.f.fecha}::date, ${a.total}::numeric, ${JSON.stringify(p.f)}::jsonb, ${previa?.creadoPor ?? usuario}, ${usuario},
            COALESCE(${previa?.creadoEn ?? null}::timestamp, CURRENT_TIMESTAMP))`);
}

// Filtro "esta factura": comprobante + proveedor y, si es un ticket, también la fecha (un ticket con
// el mismo número del mismo proveedor puede ser otro, de otro día). colCodigo: "codigo" en compras,
// "codPro" en detalle.
const esTicketZ = (cpb) => /^Z/i.test(String(cpb ?? ''));
const deLaFactura = ({ comprobante, codigo, fecha }, colCodigo = 'codigo') => sql`
  comprobante = ${comprobante} AND ${sql.raw(`"${colCodigo}"`)} = ${codigo}
  AND (${!esTicketZ(comprobante)}::boolean OR fecha::date = ${iso(fecha) || null}::date)`;

// ¿Hay otro ticket con el mismo número y proveedor, de otra fecha? Entonces los pagos del Panel
// (que se guardan por número + proveedor, sin fecha) no se pueden separar entre los dos.
async function tieneTicketHermano(cliente, businessId, { comprobante, codigo, fecha }) {
  if (!esTicketZ(comprobante)) return false;
  const r = await cliente.one(sql`
    SELECT 1 AS si FROM gestion_compras WHERE business_id = ${businessId} AND comprobante = ${comprobante} AND codigo = ${codigo}
      AND fecha::date <> ${iso(fecha)}::date LIMIT 1`);
  return !!r;
}

async function pagosDe(cliente, businessId, comprobante, codigo, rowIds) {
  const r = await cliente.one(sql`
    SELECT
      (SELECT COUNT(*)::int FROM gestion_pagos p WHERE p.business_id = ${businessId} AND p.comprobante = ${comprobante} AND p."codPro" = ${codigo}) AS maxirest,
      (SELECT COUNT(*)::int FROM gestion_aplicaciones_pago_interno a WHERE a.compra_business_id = ${businessId} AND a."compraRowId" = ANY(${rowIds}::text[])) AS internos,
      (SELECT COUNT(*)::int FROM gestion_aplicaciones_pago_proveedor a JOIN gestion_pagos_proveedor pp ON pp.id = a."pagoId" AND pp."anuladoEn" IS NULL
        WHERE a.business_id = ${businessId} AND a.comprobante = ${comprobante} AND a."codPro" = ${codigo}) AS lazarillo`);
  return { ...r, total: r.maxirest + r.internos + r.lazarillo };
}

async function borrarFilas(tx, businessId, factura) {
  await tx.execute(sql`DELETE FROM gestion_detalle_compras WHERE business_id = ${businessId} AND origen = ${ORIGEN_LAZARILLO} AND ${deLaFactura(factura, 'codPro')}`);
  await tx.execute(sql`DELETE FROM gestion_compras WHERE business_id = ${businessId} AND origen = ${ORIGEN_LAZARILLO} AND ${deLaFactura(factura)}`);
  await tx.execute(sql`DELETE FROM gestion_facturas_movil WHERE business_id = ${businessId} AND ${deLaFactura(factura)}`);
}

// La factura a la que pertenece una fila de compras, con lo cargado si es de Lazarillo.
async function facturaDeFila(cliente, businessId, rowId) {
  const c = await cliente.one(sql`
    SELECT comprobante, codigo, branch_id, "proveedorId", origen, proveedor, fecha FROM gestion_compras WHERE business_id = ${businessId} AND "rowId" = ${rowId}`);
  if (!c || !c.comprobante || !c.codigo) return null;
  const esLz = c.origen === ORIGEN_LAZARILLO;
  const cargada = esLz
    ? await cliente.one(sql`SELECT * FROM gestion_facturas_movil WHERE business_id = ${businessId} AND ${deLaFactura(c)}`)
    : null;
  return { c, esLz, cargada };
}

// Una factura con el formato del modal de carga (ver / editar / repetir).
async function leerFactura(cliente, businessId, rowId) {
  const fa = await facturaDeFila(cliente, businessId, rowId);
  if (!fa) return null;
  const { c, esLz, cargada } = fa;
  const filas = await cliente.many(sql`
    SELECT "rowId", comprobante, "codCga", fecha, observac, importe, "importeManual", "impInt", branch_id, "proveedorId", origen
    FROM gestion_compras
    WHERE business_id = ${businessId}
      -- Las de Lazarillo, con fecha si es ticket; las de MaxiRest como siempre (su número de ticket ya
      -- trae la fecha y la fecha del renglón del 25 es la de carga).
      AND ${esLz ? sql`${deLaFactura(c)} AND origen = ${ORIGEN_LAZARILLO}` : sql`comprobante = ${c.comprobante} AND codigo = ${c.codigo} AND origen IS DISTINCT FROM ${ORIGEN_LAZARILLO}`}
    ORDER BY "rowId"`);
  if (!filas.length) return null;
  const totalFilas = r2(filas.reduce((a, f) => a + Number(f.importeManual ?? f.importe ?? 0), 0));
  const proveedorId = c.proveedorId ?? filas.find((f) => f.proveedorId != null)?.proveedorId ?? null;
  if (cargada) {
    return {
      rowId, origen: 'lazarillo', editable: true, estimado: false, proveedorId, totalFilas,
      cargadaPor: cargada.creadoPor, cargadaEn: cargada.creadoEn, editadaEn: cargada.actualizadoEn, factura: cargada.payload,
    };
  }
  const lineas = await cliente.many(sql`
    SELECT codigo, nombre, medida, cantidad, "totalIns", tasa, "impNtTot", "codCga", "compraId"
    FROM gestion_detalle_compras
    WHERE business_id = ${businessId}
      ${esLz ? sql`AND ${deLaFactura(c, 'codPro')} AND origen = ${ORIGEN_LAZARILLO}` : sql`AND comprobante = ${c.comprobante} AND "codPro" = ${c.codigo}`}
    ORDER BY "rowId"`);
  const n = (v) => (v == null ? null : Number(v));
  const leido = facturaDesdeFilas(
    proveedorId ?? 0,
    filas.map((f) => ({ rowId: f.rowId, comprobante: f.comprobante, codCga: f.codCga, fecha: f.fecha, observac: f.observac, importe: Number(f.importe ?? 0), impInt: Number(f.impInt ?? 0), puntoDeVentaId: idLugar(businessId, f.branch_id) })),
    lineas.map((l) => ({ ...l, cantidad: n(l.cantidad), totalIns: n(l.totalIns), tasa: n(l.tasa), impNtTot: n(l.impNtTot) })),
  );
  // Renglones de insumos sin rubro en MaxiRest: suman en Resultados por render/sin-concepto.js.
  const sinConcepto = filas.some((f) => f.origen === 'sin-concepto' && (f.codCga ?? '0') === '0'); // las ya reclasificadas no
  // Las de MaxiRest también se editan (#14): al guardar pasa a mandar la versión de Lazarillo.
  return { rowId, origen: esLz ? 'lazarillo' : 'maxirest', editable: proveedorId != null, estimado: leido.estimado, proveedorId, factura: leido.factura, totalFilas, sinConcepto };
}

// ── Pagos al proveedor ("Registrar el pago ahora") ────────────────────────────
const pagoAhoraSchema = z.object({
  fecha: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  medio: z.string().trim().min(1).max(40),
  referencia: z.string().max(200).optional().nullable(),
  importe: z.number().positive().optional(), // sin importe: salda la factura entera
});

const normalizarReferencia = (raw) => {
  const v = raw.replace(/\s+/g, '').toUpperCase();
  return /^[A-Z0-9]{1,100}$/.test(v) ? v : null;
};

// Paga la factura recién guardada, en la misma transacción: si el pago no se puede registrar, la
// factura tampoco se guarda. Lo paga el negocio activo, en la sucursal de la factura.
async function pagarFactura(tx, ctx, p, pago, usuario) {
  const { organizationId, businessId } = ctx;
  await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${`pagos-proveedor:${organizationId}:${p.proveedorCodigo}`}))`);
  const medio = await tx.one(sql`SELECT activo FROM gestion_medios_pago WHERE business_id = ${businessId} AND nombre = ${pago.medio}`);
  if (!medio?.activo) throw rechazo('No se guardó: ese medio de pago no existe o está desactivado.');
  let referencia = null;
  if (pago.referencia?.trim()) {
    referencia = normalizarReferencia(pago.referencia);
    if (!referencia) throw rechazo('No se guardó: el ID tiene que ser de letras y números.');
    const repetida = await tx.one(sql`
      SELECT 1 AS ok FROM gestion_pagos_proveedor WHERE organization_id = ${organizationId} AND referencia = ${referencia} AND "anuladoEn" IS NULL
      UNION ALL SELECT 1 FROM gestion_pagos_internos WHERE organization_id = ${organizationId} AND referencia = ${referencia} LIMIT 1`);
    if (repetida) throw rechazo('No se guardó: ese ID de transferencia ya está cargado.');
  }
  const comprobante = p.armado.filas[0].comprobante;
  // Una factura con registros en varias sucursales es una factura por sucursal en la cta cte.
  const porLugar = new Map();
  for (const x of p.armado.filas) porLugar.set(x.puntoDeVentaId, r2((porLugar.get(x.puntoDeVentaId) ?? 0) + x.importe));
  const facturas = [...porLugar.entries()].map(([id, saldo]) => ({ key: claveFactura(id, comprobante), fecha: p.f.fecha, saldo }));
  const { aplicaciones, sobrante } = imputarFacturas(facturas, pago.importe);
  const importe = r2(aplicaciones.reduce((s, a) => s + a.importe, 0) + sobrante);
  if (importe <= 0) throw rechazo('No se guardó: la factura no tiene saldo para pagar.');
  const lugarPaga = p.armado.filas[0].puntoDeVentaId;
  const creado = await tx.one(sql`
    INSERT INTO gestion_pagos_proveedor (organization_id, business_id, branch_id, "codPro", fecha, importe, medio, referencia, "creadoPor")
    VALUES (${organizationId}, ${businessId}, ${p.branchDe.get(lugarPaga)}::bigint, ${p.proveedorCodigo}, ${pago.fecha}::date, ${importe}::numeric, ${pago.medio}, ${referencia}, ${usuario})
    RETURNING id`);
  for (const a of aplicaciones) {
    const lugar = Number(a.key.slice(0, a.key.indexOf('|')));
    await tx.execute(sql`
      INSERT INTO gestion_aplicaciones_pago_proveedor ("pagoId", business_id, branch_id, comprobante, "codPro", importe)
      VALUES (${creado.id}, ${businessId}, ${p.branchDe.get(lugar)}::bigint, ${comprobante}, ${p.proveedorCodigo}, ${a.importe}::numeric)`);
  }
  await tx.execute(sql`
    INSERT INTO gestion_eventos_pago_proveedor ("pagoId", tipo, detalle, importe, usuario)
    VALUES (${creado.id}, 'creado', ${`${aplicaciones.length} factura${aplicaciones.length === 1 ? '' : 's'}`}, ${importe}::numeric, ${usuario})`);
  return { id: creado.id, numero: numeroPago(creado.id), aplicado: r2(importe - sobrante), aCuenta: sobrante };
}

// Alta dentro de una transacción: la usan la carga de factura y Gastos Varios.
async function altaEnTx(tx, ctx, p, pagoAhora, usuario, descripcion) {
  const { organizationId, businessId } = ctx;
  const { armado } = p;
  const comprobante = armado.filas[0].comprobante;
  await bloquearComprobante(tx, businessId, comprobante, p.proveedorCodigo);
  if (await yaExiste(tx, businessId, comprobante, p.proveedorCodigo, p.f.fecha)) throw rechazo('Esta factura ya está cargada', 409);
  await insertarArmado(tx, businessId, p);
  await guardarCarga(tx, businessId, p, usuario);
  const pago = pagoAhora ? await pagarFactura(tx, ctx, p, pagoAhora, usuario) : null;
  const lugar = p.lugares.find((l) => l.id === armado.filas[0].puntoDeVentaId)?.nombre ?? null;
  await registrarActividad(tx, { organizationId, businessId, tipo: 'factura', accion: 'creada', descripcion: descripcion(lugar), refId: armado.filas[0].rowId, usuario });
  return pago;
}

// POST factura
async function crearFactura({ organizationId, businessId, usuario, body }) {
  const pagoAhora = body?.pago != null ? pagoAhoraSchema.safeParse(body.pago) : null;
  if (pagoAhora && !pagoAhora.success) throw rechazo('Datos del pago inválidos');
  const ctx = { organizationId, businessId };
  return conReparto(ctx, async (tx, ids) => {
    const p = await prepararFactura(tx, ctx, body);
    const pago = await altaEnTx(tx, ctx, p, pagoAhora?.success ? pagoAhora.data : null, usuario,
      (lugar) => descripcionFactura({ ...p, total: p.armado.total, lugar }));
    const costos = await pasarFacturaACostos(tx, ctx, p);
    const { armado } = p;
    ids.push(...armado.filas.map((x) => x.rowId));
    return { ok: true, comprobante: armado.filas[0].comprobante, total: armado.total, filas: armado.filas.length, lineas: armado.lineas.length, rowId: armado.filas[0].rowId, pago, costos };
  });
}

const obtenerFactura = async ({ businessId, rowId }) => (await leerFactura(db, businessId, rowId)) ?? { noEsFactura: true };

// PUT: se rearman sus filas (nunca se duplica); las correcciones a mano siguen en las filas que quedan.
async function editarFactura({ organizationId, businessId, usuario, rowId, body }) {
  const ctx = { organizationId, businessId };
  return conReparto(ctx, async (tx, ids) => {
    const fa = await facturaDeFila(tx, businessId, rowId);
    if (!fa) throw rechazo('No existe la factura', 404);
    if (!fa.esLz) return editarDeMaxirest(tx, ids, ctx, usuario, fa, body);
    const antes = { comprobante: fa.c.comprobante, codigo: fa.c.codigo, fecha: fa.c.fecha };
    const filasAntes = await tx.many(sql`
      SELECT "rowId" FROM gestion_compras WHERE business_id = ${businessId} AND origen = ${ORIGEN_LAZARILLO} AND ${deLaFactura(antes)}`);
    // Un ticket cargado antes de que la fecha fuera parte de su clave conserva la clave vieja: así sus
    // correcciones y pagos siguen en las mismas filas.
    let p = await prepararFactura(tx, ctx, body);
    if (filasAntes.length && !filasAntes.some((x) => p.armado.filas.some((y) => y.rowId === x.rowId))) {
      const viejo = await prepararFactura(tx, ctx, body, { ticketConFecha: false });
      if (filasAntes.some((x) => viejo.armado.filas.some((y) => y.rowId === x.rowId))) p = viejo;
    }
    const comprobante = p.armado.filas[0].comprobante;
    const nuevos = new Set(p.armado.filas.map((x) => x.rowId));
    const sacadas = filasAntes.map((x) => x.rowId).filter((id) => !nuevos.has(id));
    const cambiaClave = comprobante !== antes.comprobante || p.proveedorCodigo !== antes.codigo;
    const pagos = await pagosDe(tx, businessId, antes.comprobante, antes.codigo, sacadas);
    if ((cambiaClave && pagos.total) || pagos.internos) {
      throw rechazo('La factura tiene pagos: no se puede cambiar el número, el proveedor ni la sucursal / concepto de lo pagado', 409);
    }
    await bloquearComprobante(tx, businessId, comprobante, p.proveedorCodigo);
    if (await yaExiste(tx, businessId, comprobante, p.proveedorCodigo, p.f.fecha, antes)) throw rechazo('Ya hay otra factura con ese proveedor y número', 409);
    const correcciones = await tx.many(sql`
      SELECT "rowId", "importeManual", "fechaManual", "observacManual", "conceptoCodigoManual" FROM gestion_compras
      WHERE business_id = ${businessId} AND origen = ${ORIGEN_LAZARILLO} AND ${deLaFactura(antes)}
        AND ("importeManual" IS NOT NULL OR "fechaManual" IS NOT NULL OR "observacManual" IS NOT NULL OR "conceptoCodigoManual" IS NOT NULL)`);
    await borrarFilas(tx, businessId, antes);
    await insertarArmado(tx, businessId, p);
    ids.push(...p.armado.filas.map((x) => x.rowId));
    let perdidas = 0;
    for (const c of correcciones) {
      if (!nuevos.has(c.rowId)) { perdidas += 1; continue; }
      await tx.execute(sql`
        UPDATE gestion_compras SET "importeManual" = ${c.importeManual}::numeric, "fechaManual" = ${c.fechaManual}::timestamp, "observacManual" = ${c.observacManual}, "conceptoCodigoManual" = ${c.conceptoCodigoManual}
        WHERE business_id = ${businessId} AND "rowId" = ${c.rowId}`);
    }
    await guardarCarga(tx, businessId, p, usuario, fa.cargada);
    const costos = await pasarFacturaACostos(tx, ctx, p, { comprobante: antes.comprobante, codigo: antes.codigo, fecha: iso(fa.c.fecha) });
    const lugar = p.lugares.find((l) => l.id === p.armado.filas[0].puntoDeVentaId)?.nombre ?? null;
    await registrarActividad(tx, {
      organizationId, businessId, tipo: 'factura', accion: 'editada', usuario, refId: p.armado.filas[0].rowId,
      descripcion: descripcionFactura({ ...p, total: p.armado.total, lugar }),
    });
    return { ok: true, comprobante, total: p.armado.total, rowId: p.armado.filas[0].rowId, correccionesPerdidas: perdidas, costos };
  });
}

// Editar una factura que vino de MaxiRest (#14, decidido 10/11/2026: «la versión de Lazarillo pasa a
// mandar, sin duplicar»). Sus filas de MaxiRest (14, 25 y las «sin concepto») se borran, entra la
// versión de Lazarillo y la clave original queda en gestion_maxirest_reemplazadas: los imports y el
// sync de costos no la vuelven a traer aunque se le cambie el número, el proveedor o la fecha.
// Los pagos de MaxiRest (informe 80) van por número + proveedor: con pagos, eso no se puede cambiar.
async function editarDeMaxirest(tx, ids, ctx, usuario, fa, body) {
  const { organizationId, businessId } = ctx;
  const antes = { comprobante: fa.c.comprobante, codigo: fa.c.codigo };
  const deMaxi = sql`business_id = ${businessId} AND origen IS DISTINCT FROM ${ORIGEN_LAZARILLO}`;
  const filasAntes = await tx.many(sql`
    SELECT "rowId", fecha::date::text AS fecha, "importeManual", "fechaManual", "observacManual", "conceptoCodigoManual"
      FROM gestion_compras WHERE ${deMaxi} AND comprobante = ${antes.comprobante} AND codigo = ${antes.codigo}`);
  if (!filasAntes.length) throw rechazo('No existe la factura', 404);
  const fechasDetalle = (await tx.many(sql`
    SELECT DISTINCT fecha::date::text AS fecha FROM gestion_detalle_compras
     WHERE ${deMaxi} AND comprobante = ${antes.comprobante} AND "codPro" = ${antes.codigo} AND fecha IS NOT NULL`)).map((r) => r.fecha);
  const fechasCompras = [...new Set(filasAntes.map((r) => r.fecha).filter(Boolean))];

  const p = await prepararFactura(tx, ctx, body);
  const comprobante = p.armado.filas[0].comprobante;
  const cambiaClave = comprobante !== antes.comprobante || p.proveedorCodigo !== antes.codigo;
  const pagos = await pagosDe(tx, businessId, antes.comprobante, antes.codigo, filasAntes.map((r) => r.rowId));
  if (pagos.internos) throw rechazo('La factura tiene pagos aplicados a sus renglones: anulalos antes de editarla', 409);
  if (cambiaClave && pagos.total) throw rechazo('La factura tiene pagos: no se puede cambiar el número ni el proveedor', 409);

  await bloquearComprobante(tx, businessId, antes.comprobante, antes.codigo);
  if (cambiaClave) await bloquearComprobante(tx, businessId, comprobante, p.proveedorCodigo);
  // Fuera lo de MaxiRest (las correcciones a mano de esas filas se pierden: se avisa cuántas).
  await tx.execute(sql`DELETE FROM gestion_detalle_compras WHERE ${deMaxi} AND comprobante = ${antes.comprobante} AND "codPro" = ${antes.codigo}`);
  await tx.execute(sql`DELETE FROM gestion_compras WHERE ${deMaxi} AND comprobante = ${antes.comprobante} AND codigo = ${antes.codigo}`);
  if (await yaExiste(tx, businessId, comprobante, p.proveedorCodigo, p.f.fecha)) throw rechazo('Ya hay otra factura con ese proveedor y número', 409);
  await insertarArmado(tx, businessId, p);
  ids.push(...p.armado.filas.map((x) => x.rowId));
  await guardarCarga(tx, businessId, p, usuario);

  const costosMaxi = await sacarMaxirestDeCostos(tx.cliente, businessId, {
    comprobante: antes.comprobante, codigo: antes.codigo, fechas: [...new Set([...fechasCompras, ...fechasDetalle])],
  });
  const cpbNorm = normalizarComprobante(antes.comprobante);
  const claves = [
    ...(fechasCompras.length ? fechasCompras : [null]).map((fecha) => ['compras', cpbNorm, antes.codigo, fecha]),
    ...(fechasDetalle.length ? fechasDetalle : [null]).map((fecha) => ['detalle', cpbNorm, antes.codigo, fecha]),
    ...(costosMaxi.base && costosMaxi.proveedorId != null ? [['costos', costosMaxi.base, String(costosMaxi.proveedorId), null]] : []),
  ];
  await tx.execute(sql`
    INSERT INTO gestion_maxirest_reemplazadas (business_id, tabla, comprobante, codigo, fecha, row_id, creado_por)
    VALUES ${sql.join(claves.map(([tabla, cpb, cod, fecha]) => sql`(${businessId}, ${tabla}, ${cpb}, ${cod}, ${fecha}::date, ${p.armado.filas[0].rowId}, ${usuario == null ? null : String(usuario)})`))}
    ON CONFLICT DO NOTHING`);
  const costos = await pasarFacturaACostos(tx, ctx, p, null, { sacadosMaxirest: costosMaxi.insumos });

  const perdidas = filasAntes.filter((c) => c.importeManual != null || c.fechaManual != null || c.observacManual != null || c.conceptoCodigoManual != null).length;
  const lugar = p.lugares.find((l) => l.id === p.armado.filas[0].puntoDeVentaId)?.nombre ?? null;
  await registrarActividad(tx, {
    organizationId, businessId, tipo: 'factura', accion: 'editada', usuario, refId: p.armado.filas[0].rowId,
    descripcion: `${descripcionFactura({ ...p, total: p.armado.total, lugar })}
Era de MaxiRest: ahora manda la versión de Lazarillo`,
  });
  return { ok: true, comprobante, total: p.armado.total, rowId: p.armado.filas[0].rowId, correccionesPerdidas: perdidas, costos, eraDeMaxirest: true };
}

// DELETE: con pagos avisa primero; si se confirma, los del Panel vuelven a quedar a cuenta (los
// del informe 80 vienen de MaxiRest). Lo cargado queda en la actividad.
async function borrarFactura({ organizationId, businessId, usuario, rowId, conPagos }) {
  return db.transaction(async (tx) => {
    const fa = await facturaDeFila(tx, businessId, rowId);
    if (!fa) throw rechazo('No existe la factura', 404);
    if (!fa.esLz) throw rechazo('Es de MaxiRest: se borra en MaxiRest', 403);
    const filas = await tx.many(sql`
      SELECT "rowId", importe FROM gestion_compras WHERE business_id = ${businessId} AND origen = ${ORIGEN_LAZARILLO} AND ${deLaFactura(fa.c)}`);
    const ids = filas.map((x) => x.rowId);
    const pagos = await pagosDe(tx, businessId, fa.c.comprobante, fa.c.codigo, ids);
    if (pagos.total && !conPagos) throw rechazo('La factura tiene pagos', 409, { tienePagos: pagos });
    // Los pagos del Panel se guardan por número + proveedor: si hay otro ticket con el mismo número, no
    // se sabe cuáles son de este. Mejor anular el pago a mano que borrar los del otro ticket.
    if (pagos.lazarillo && await tieneTicketHermano(tx, businessId, fa.c)) {
      throw rechazo('Hay otro ticket con el mismo número y proveedor, de otra fecha, y los pagos no se pueden separar: anulá el pago desde Pagos a proveedores y después borrá el ticket.', 409);
    }
    const total = filas.reduce((a, f) => a + Number(f.importe ?? 0), 0);
    if (pagos.internos) await tx.execute(sql`DELETE FROM gestion_aplicaciones_pago_interno WHERE compra_business_id = ${businessId} AND "compraRowId" = ANY(${ids}::text[])`);
    if (pagos.lazarillo) await tx.execute(sql`DELETE FROM gestion_aplicaciones_pago_proveedor WHERE business_id = ${businessId} AND comprobante = ${fa.c.comprobante} AND "codPro" = ${fa.c.codigo}`);
    await borrarFilas(tx, businessId, fa.c);
    await sacarFacturaDeCostos(tx, { businessId }, { comprobante: fa.c.comprobante, codigo: fa.c.codigo, fecha: iso(fa.c.fecha) });
    await registrarActividad(tx, {
      organizationId, businessId, tipo: 'factura', accion: 'eliminada', usuario,
      descripcion: `${fa.c.proveedor?.trim() || fa.c.codigo}\n${[fa.c.comprobante, pesos(total)].join(' · ')}`,
      datos: fa.cargada ? { payload: fa.cargada.payload, pagos } : null,
    });
    return { ok: true, filas: filas.length };
  });
}

// Restaurar una factura eliminada: se vuelve a cargar tal cual estaba (lo guardado en la actividad).
// Nunca duplica: si ese comprobante ya volvió a estar, no se restaura.
async function restaurarFacturaEliminada({ organizationId, businessId, usuario, id }) {
  if (!Number.isInteger(id) || id <= 0) throw rechazo('Datos inválidos');
  const ctx = { organizationId, businessId };
  return conReparto(ctx, async (tx, ids) => {
    const act = await tx.one(sql`
      SELECT tipo, accion, datos FROM gestion_actividad WHERE id = ${id} AND organization_id = ${organizationId} AND business_id = ${businessId} FOR UPDATE`);
    if (!act || act.tipo !== 'factura' || act.accion !== 'eliminada' || !act.datos?.payload) throw rechazo('No hay nada para restaurar', 404);
    if (act.datos.restauradaEn) throw rechazo('Ya se restauró', 409);
    const p = await prepararFactura(tx, ctx, act.datos.payload);
    const comprobante = p.armado.filas[0].comprobante;
    await bloquearComprobante(tx, businessId, comprobante, p.proveedorCodigo);
    if (await yaExiste(tx, businessId, comprobante, p.proveedorCodigo, p.f.fecha)) {
      throw rechazo('Ese comprobante ya está cargado otra vez: no se restaura para no duplicarlo', 409);
    }
    await insertarArmado(tx, businessId, p);
    await guardarCarga(tx, businessId, p, usuario);
    await pasarFacturaACostos(tx, ctx, p);
    await tx.execute(sql`UPDATE gestion_actividad SET datos = ${JSON.stringify({ ...act.datos, restauradaEn: new Date().toISOString() })}::jsonb WHERE id = ${id}`);
    const lugar = p.lugares.find((l) => l.id === p.armado.filas[0].puntoDeVentaId)?.nombre ?? null;
    await registrarActividad(tx, {
      organizationId, businessId, tipo: 'factura', accion: 'restaurada', usuario, refId: p.armado.filas[0].rowId,
      descripcion: descripcionFactura({ ...p, total: p.armado.total, lugar }),
    });
    ids.push(...p.armado.filas.map((x) => x.rowId));
    return { ok: true, rowId: p.armado.filas[0].rowId, comprobante, total: p.armado.total };
  });
}

// Una fila de esa factura, para abrirla desde Impagas en el celular.
async function buscarFilaFactura({ businessId, sp }) {
  const pdvId = Number(sp.get('pdvId'));
  const comprobante = sp.get('comprobante')?.trim();
  const codPro = sp.get('codPro')?.trim();
  const fecha = /^\d{4}-\d{2}-\d{2}$/.test(sp.get('fecha') ?? '') ? sp.get('fecha') : null;
  if (!Number.isInteger(pdvId) || !comprobante || !codPro) throw rechazo('Datos inválidos');
  const lugar = (await obtenerLugares(db, businessId)).find((l) => l.id === pdvId);
  if (!lugar) throw rechazo('Datos inválidos');
  const c = await db.one(sql`
    SELECT "rowId" FROM gestion_compras
    WHERE business_id = ${businessId} AND branch_id IS NOT DISTINCT FROM ${lugar.branchId}::bigint AND comprobante = ${comprobante} AND codigo = ${codPro}
      -- Un ticket repetido de otro día: con ?fecha= el de esa fecha; si no, el más reciente.
      AND (${!fecha}::boolean OR ${!esTicketZ(comprobante)}::boolean OR fecha::date = ${fecha}::date)
    ORDER BY fecha DESC NULLS LAST, "rowId" LIMIT 1`);
  if (!c) throw rechazo('No encontré la factura', 404);
  return { rowId: c.rowId };
}

// Factura (fila del Panel) de una compra de Recetas (tabla purchases), para abrirla con el formato de
// la carga desde el modal de compras de Recetas (Diego 05/11/2026). Mismo negocio, sucursal y
// proveedor, y el mismo comprobante: "A-1-1593", "A  0001-00001593" y "A000100001593" son el mismo
// (punto de venta a 4 dígitos + número a 8). La fecha de la compra puede ser la de carga: se toma
// la más cercana dentro de ±120 días.
const digitosCpb = (txt) => {
  const grupos = String(txt || '').split('~')[0].match(/\d+/g) || [];
  if (grupos.length >= 2) return grupos[grupos.length - 2].padStart(4, '0').slice(-4) + grupos[grupos.length - 1].padStart(8, '0').slice(-8);
  return grupos.length ? grupos[0].padStart(12, '0').slice(-12) : '';
};
async function facturaDeCompra({ organizationId, businessId, sp }) {
  const pid = Number(sp.get('purchaseId'));
  if (!Number.isInteger(pid) || pid <= 0) throw rechazo('Datos inválidos');
  const p = await db.one(sql`
    SELECT business_id, branch_id, proveedor_id, fecha::date AS fecha, factura_key
    FROM purchases WHERE id = ${pid}`);
  if (!p) throw rechazo('No encontré la compra', 404);
  if (Number(p.business_id) !== Number(businessId)) throw rechazo('La compra es de otro negocio: abrila desde ese negocio.', 409);
  const buscada = digitosCpb(p.factura_key);
  const filas = await db.many(sql`
    SELECT "rowId", COALESCE(comprobante, '') AS comprobante, ABS(fecha::date - ${p.fecha}::date) AS dist
    FROM gestion_compras
    WHERE business_id = ${businessId} AND branch_id IS NOT DISTINCT FROM ${p.branch_id}::bigint
      AND codigo = ${String(p.proveedor_id)} AND fecha::date BETWEEN ${p.fecha}::date - 120 AND ${p.fecha}::date + 120
    ORDER BY ABS(fecha::date - ${p.fecha}::date), "rowId"`);
  const f = buscada ? filas.find((x) => x.comprobante && digitosCpb(x.comprobante) === buscada) : null;
  if (f) return { rowId: f.rowId };
  // Sin fila en el Panel pero sí en el detalle de compras (informe 25): igual es una factura cargada,
  // se muestra como factura con sus renglones (Diego 06/11/2026, tickets de FLORA en Comercio: el
  // insumo no tiene concepto de caja asociado). Desde 2026 esto ya no pasa: render/sin-concepto.js
  // le arma su fila; queda para lo anterior.
  const lineas = buscada ? (await db.many(sql`
    SELECT comprobante, fecha, codigo, nombre, medida, cantidad::float8 AS cantidad, "totalIns"::float8 AS "totalIns", neto::float8 AS neto,
           tasa::float8 AS tasa, "impNtTot"::float8 AS "impNtTot", NULLIF(NULLIF(TRIM("codCga"), ''), '0') AS "codCga"
    FROM gestion_detalle_compras
    WHERE business_id = ${businessId} AND branch_id IS NOT DISTINCT FROM ${p.branch_id}::bigint AND "codPro" = ${String(p.proveedor_id)}
      AND fecha::date BETWEEN ${p.fecha}::date - 120 AND ${p.fecha}::date + 120
    ORDER BY ABS(fecha::date - ${p.fecha}::date), "rowId"`)).filter((l) => l.comprobante && digitosCpb(l.comprobante) === buscada) : [];
  if (!lineas.length) throw rechazo('No encontré la factura de esta compra en el Panel', 404);
  const prov = await db.one(sql`SELECT id FROM gestion_proveedores WHERE organization_id = ${organizationId} AND codigo = ${String(p.proveedor_id)} LIMIT 1`);
  const fila = { rowId: null, comprobante: lineas[0].comprobante, codCga: null, fecha: lineas[0].fecha, observac: null, importe: 0, impInt: 0,
    puntoDeVentaId: idLugar(businessId, p.branch_id) };
  const leido = facturaDesdeFilas(prov?.id ?? 0, [fila], lineas.map((l) => ({
    ...l, compraId: null, totalIns: l.totalIns ?? (l.neto ?? 0) * (l.cantidad ?? 0),
  })));
  return { soloDetalle: true, rowId: null, origen: 'maxirest', editable: false, estimado: false, proveedorId: prov?.id ?? null, factura: leido.factura, totalFilas: 0 };
}

// Detección de factura ya cargada en el modal.
async function facturaExiste({ organizationId, businessId, sp }) {
  const proveedorId = Number(sp.get('proveedorId'));
  const tipo = sp.get('tipo');
  const prefijo = sp.get('prefijo') ?? '';
  const numero = sp.get('numero') ?? '';
  const fecha = /^\d{4}-\d{2}-\d{2}$/.test(sp.get('fecha') ?? '') ? sp.get('fecha') : null;
  if (!Number.isInteger(proveedorId) || !(tipo in TIPOS_COMPROBANTE) || !/^\d{1,4}$/.test(prefijo) || !/^\d{1,8}$/.test(numero)) return { existe: false };
  const prov = await db.one(sql`SELECT codigo FROM gestion_proveedores WHERE organization_id = ${organizationId} AND id = ${proveedorId}`);
  if (!prov) return { existe: false };
  const { comprobante } = comprobanteDe(tipo, prefijo, numero);
  const f = await db.one(sql`
    SELECT MIN(fecha) AS fecha, SUM(COALESCE("importeManual", importe))::float8 AS total, MAX(origen) AS origen
    FROM gestion_compras
    WHERE business_id = ${businessId} AND codigo = ${prov.codigo}
      AND regexp_replace(UPPER(comprobante), '^NC[ABC]?', 'NC') = ${normalizarComprobante(comprobante)}
      AND (${!esTicket(comprobante)}::boolean OR ${fecha}::date IS NULL OR fecha::date = ${fecha}::date)
    HAVING COUNT(*) > 0`);
  if (!f) return { existe: false };
  return { existe: true, origen: f.origen === 'lazarillo' ? 'lazarillo' : 'maxirest', fecha: iso(f.fecha), total: f.total };
}

// La última factura del proveedor en el negocio: "Precargar esa estructura" (Repetir).
async function ultimaFactura({ businessId, sp }) {
  const proveedorId = Number(sp.get('proveedorId'));
  if (!Number.isInteger(proveedorId)) return { ultima: null };
  const orden = await db.many(sql`
    SELECT MIN("rowId") AS "rowId" FROM gestion_compras
    WHERE business_id = ${businessId} AND "proveedorId" = ${proveedorId}
      AND comprobante IS NOT NULL AND UPPER(LEFT(comprobante, 1)) NOT IN ('N', 'E', 'G')
    GROUP BY comprobante
    -- Primero la última FACTURA de los últimos 6 meses: un ticket suelto no es la estructura habitual.
    ORDER BY (UPPER(LEFT(comprobante, 1)) = 'Z' OR MAX(fecha) < CURRENT_DATE - 180), MAX(fecha) DESC NULLS LAST
    LIMIT 3`);
  for (const o of orden) {
    const leida = await leerFactura(db, businessId, o.rowId);
    if (leida && leida.factura.registros.length) return { ultima: leida };
  }
  return { ultima: null };
}

// Maestros del modal: proveedores y conceptos de la organización, lugares del negocio, e insumos.
// Con MaxiRest, el maestro m0 del kit más lo comprado; sin MaxiRest, lo que ya se compró y el
// catálogo de insumos del negocio en Lazarillo.
async function insumosMaxirest(organizationId) {
  if (!renderConfigurado()) return [];
  try {
    const origen = await db.one(sql`
      SELECT o.esquema FROM gestion_render_origenes o JOIN app_businesses b ON b.id = o.business_id
      WHERE o.activo AND b.organization_id = ${organizationId} LIMIT 1`);
    return origen ? await leerInsumos(origen.esquema) : [];
  } catch (err) {
    console.error('[gestion/facturas/maestros] kit', err);
    return [];
  }
}

// Envases propios sobre los de MaxiRest: mismo nombre = corrección (pisa el factor), borrado = se saca.
// Cada envase queda marcado con su origen para mostrarlo en la ficha.
function aplicarEnvasesPropios(insumos, propios) {
  if (!propios.length) return insumos.map((i) => ({ ...i, envases: (i.envases || []).map((e) => ({ ...e, origen: e.origen || 'maxirest' })) }));
  const porCodigo = new Map();
  for (const e of propios) {
    if (!porCodigo.has(e.codigo)) porCodigo.set(e.codigo, []);
    porCodigo.get(e.codigo).push(e);
  }
  return insumos.map((i) => {
    const base = (i.envases || []).map((e) => ({ ...e, origen: e.origen || 'maxirest' }));
    const mios = porCodigo.get(String(i.codigo).trim());
    if (!mios) return { ...i, envases: base };
    const nombres = new Set(mios.map((e) => e.envase.toUpperCase()));
    const envases = [
      ...base.filter((e) => !nombres.has(String(e.envase).trim().toUpperCase())),
      ...mios.filter((e) => !e.borrado).map((e) => ({ envase: e.envase, factor: e.factor, origen: 'lazarillo',
        corrige: base.some((b) => String(b.envase).trim().toUpperCase() === e.envase.toUpperCase()) })),
    ];
    return { ...i, envases };
  });
}

// Alta o corrección de un envase de compra de un insumo (desde la carga o la ficha del insumo).
const envaseSchema = z.object({
  codigo: z.string().trim().min(1).max(40),
  envase: z.string().trim().min(1, 'Poné el nombre del envase').max(20),
  factor: z.number().positive('Poné cuántas unidades trae').max(100000),
});
async function guardarEnvase({ organizationId, body }) {
  const parsed = envaseSchema.safeParse(body);
  if (!parsed.success) throw rechazo(parsed.error.issues[0]?.message ?? 'Datos inválidos', 422);
  const d = parsed.data;
  await db.execute(sql`
    INSERT INTO gestion_envases_insumo (organization_id, insumo_codigo, envase, factor, borrado)
    VALUES (${organizationId}, ${d.codigo}, ${d.envase}, ${d.factor}, false)
    ON CONFLICT (organization_id, insumo_codigo, UPPER(envase))
    DO UPDATE SET envase = EXCLUDED.envase, factor = EXCLUDED.factor, borrado = false, actualizado_en = now()`);
  return { ok: true };
}
// Sacar un envase: queda marcado como borrado (si es de MaxiRest, la importación no lo vuelve a traer acá).
async function borrarEnvase({ organizationId, sp }) {
  const codigo = String(sp.get('codigo') || '').trim();
  const envase = String(sp.get('envase') || '').trim();
  if (!codigo || !envase) throw rechazo('Datos inválidos');
  await db.execute(sql`
    INSERT INTO gestion_envases_insumo (organization_id, insumo_codigo, envase, factor, borrado)
    VALUES (${organizationId}, ${codigo}, ${envase}, 1, true)
    ON CONFLICT (organization_id, insumo_codigo, UPPER(envase))
    DO UPDATE SET borrado = true, actualizado_en = now()`);
  return { ok: true };
}

// Último descuento de cada proveedor × insumo, para sugerirlo en la próxima carga (Diego 06/11/2026).
// Valor 0 = ya no trae descuento: se olvida.
const descuentosSchema = z.object({
  proveedorId: z.number().int().positive(),
  items: z.array(z.object({
    codigo: z.string().trim().min(1).max(40),
    tipo: z.enum(['%', 'u', 't']),
    valor: z.number().min(0).max(1e10),
  })).max(500),
});
async function guardarDescuentos({ organizationId, body }) {
  const parsed = descuentosSchema.safeParse(body);
  if (!parsed.success) throw rechazo(parsed.error.issues[0]?.message ?? 'Datos inválidos', 422);
  const { proveedorId, items } = parsed.data;
  const prov = await db.one(sql`SELECT id FROM gestion_proveedores WHERE organization_id = ${organizationId} AND id = ${proveedorId}`);
  if (!prov) throw rechazo('Proveedor no encontrado', 404);
  for (const it of items) {
    if (it.valor > 0) {
      await db.execute(sql`
        INSERT INTO gestion_descuentos_recordados (organization_id, proveedor_id, insumo_codigo, tipo, valor)
        VALUES (${organizationId}, ${proveedorId}, ${it.codigo}, ${it.tipo}, ${it.valor})
        ON CONFLICT (organization_id, proveedor_id, insumo_codigo)
        DO UPDATE SET tipo = EXCLUDED.tipo, valor = EXCLUDED.valor, actualizado_en = now()`);
    } else {
      await db.execute(sql`DELETE FROM gestion_descuentos_recordados
        WHERE organization_id = ${organizationId} AND proveedor_id = ${proveedorId} AND insumo_codigo = ${it.codigo}`);
    }
  }
  return { ok: true, n: items.length };
}

// IVA e II de la última carga por insumo / concepto (Diego 06/11/2026). ii: por unidad base; null = no se toca.
const recordadosSchema = z.object({
  items: z.array(z.object({
    tipo: z.enum(['insumo', 'concepto']),
    codigo: z.string().trim().min(1).max(40),
    alic: z.number().min(0).max(100).nullable().optional(),
    ii: z.number().min(0).max(1e10).nullable().optional(),
  })).max(500),
});
async function guardarRecordados({ organizationId, body }) {
  const parsed = recordadosSchema.safeParse(body);
  if (!parsed.success) throw rechazo(parsed.error.issues[0]?.message ?? 'Datos inválidos', 422);
  for (const it of parsed.data.items) {
    await db.execute(sql`
      INSERT INTO gestion_items_recordados (organization_id, tipo, codigo, alic, ii)
      VALUES (${organizationId}, ${it.tipo}, ${it.codigo}, ${it.alic ?? null}, ${it.ii ?? null})
      ON CONFLICT (organization_id, tipo, codigo) DO UPDATE SET
        alic = COALESCE(EXCLUDED.alic, gestion_items_recordados.alic),
        ii = COALESCE(EXCLUDED.ii, gestion_items_recordados.ii), actualizado_en = now()`);
  }
  return { ok: true, n: parsed.data.items.length };
}

async function obtenerMaestrosFactura({ organizationId, businessId }) {
  const [proveedores, conceptos, comprados, lugares, deMaxirest, tipos, historialConceptos, manuales, envasesPropios, descuentos, recordados, porRubro] = await Promise.all([
    db.many(sql`SELECT id, codigo, nombre, razon, cuit, "medioPago" FROM gestion_proveedores WHERE organization_id = ${organizationId} ORDER BY nombre`),
    db.many(sql`
      SELECT TRIM(cc.codigo) AS codigo, TRIM(cc.nombre) AS nombre, COALESCE(TRIM(rc.nombre), 'Sin Rubro') AS rubro,
             -- Discontinuado en este negocio (el concepto o su rubro): no se ofrece al cargar, pero el nombre
             -- sigue disponible para mostrar lo ya cargado (Diego 24/11/2026).
             EXISTS (SELECT 1 FROM gestion_conceptos_discontinuados d
                      WHERE d.organization_id = ${organizationId} AND (d.business_id IS NULL OR d.business_id = ${businessId})
                        AND ((d.tipo = 'concepto' AND TRIM(d.codigo) = TRIM(cc.codigo)) OR (d.tipo = 'rubro' AND TRIM(d.codigo) = TRIM(cc."codRga")))) AS discontinuado
      FROM gestion_conceptos_caja cc
      LEFT JOIN gestion_rubros_concepto_caja rc ON rc.organization_id = ${organizationId} AND rc.codigo = cc."codRga"
      WHERE cc.organization_id = ${organizationId} ORDER BY cc.nombre`),
    db.many(sql`
      SELECT DISTINCT ON (codigo) codigo, TRIM(nombre) AS nombre, TRIM(medida) AS medida, "codCga", neto::float8 AS unit, tasa::float8 AS alic, "impInt"::float8 AS ii
      FROM gestion_detalle_compras
      WHERE business_id IN (SELECT id FROM app_businesses WHERE organization_id = ${organizationId})
        AND NULLIF(TRIM(medida), '') IS NOT NULL AND codigo IS NOT NULL AND nombre IS NOT NULL
      ORDER BY codigo, fecha DESC NULLS LAST`),
    obtenerLugares(db, businessId),
    insumosMaxirest(organizationId),
    // Qué carga habitualmente cada proveedor en el negocio (últimos 18 meses): si alguna vez trajo
    // insumos → la línea nueva arranca en Insumo; si solo conceptos → en Concepto (Diego 05/11/2026).
    db.many(sql`
      SELECT c."proveedorId" AS id,
        COUNT(*) FILTER (WHERE EXISTS (SELECT 1 FROM gestion_detalle_compras d
          WHERE d.business_id = c.business_id AND d."compraId" = c."rowId" AND NULLIF(TRIM(d.medida), '') IS NOT NULL))::int AS ins
      FROM gestion_compras c
      WHERE c.business_id = ${businessId} AND c."proveedorId" IS NOT NULL AND COALESCE(c."fechaManual", c.fecha) >= CURRENT_DATE - 540
      GROUP BY 1`),
    // Importe habitual de cada proveedor × concepto (mediana de las últimas 6 cargas del año), para
    // avisar de un 0 de más al cargar un concepto. proveedor null = gastos varios sin proveedor.
    db.many(sql`
      WITH h AS (
        SELECT c."proveedorId" AS p, COALESCE(c."conceptoCodigoManual", c."conceptoCodigo") AS k,
               COALESCE(c."importeManual", c.importe) AS imp,
               row_number() OVER (PARTITION BY c."proveedorId", COALESCE(c."conceptoCodigoManual", c."conceptoCodigo")
                                  ORDER BY COALESCE(c."fechaManual", c.fecha) DESC) AS rn
        FROM gestion_compras c
        WHERE c.business_id = ${businessId} AND COALESCE(c."importeManual", c.importe) > 0
          AND COALESCE(c."fechaManual", c.fecha) >= CURRENT_DATE - 365
          AND COALESCE(c."conceptoCodigoManual", c."conceptoCodigo") IS NOT NULL)
      SELECT p, TRIM(k) AS k, percentile_cont(0.5) WITHIN GROUP (ORDER BY imp)::float8 AS mediana, COUNT(*)::int AS n
      -- Solo conceptos ESTABLES (Diego 12/11/2026): 3 cargas o más y la mayor no pasa el doble de la
      -- menor. Si el concepto tiene altibajos abruptos no hay un «habitual» y no se sugiere nada.
      FROM h WHERE rn <= 6 GROUP BY p, k HAVING COUNT(*) >= 3 AND MAX(imp) <= 2 * MIN(imp)`),
    // Insumos creados en Lazarillo (Recetas o «Crear insumo» desde la carga, códigos L1, L2…): el mismo
    // maestro que Recetas, así un insumo nuevo no se duplica (Diego 05/11/2026).
    db.many(sql`
      SELECT TRIM(codigo_maxi) AS codigo, TRIM(nombre) AS nombre, NULLIF(TRIM(unidad_med), '') AS medida, precio_ref::float8 AS precio
      FROM insumos
      WHERE business_id = ${businessId} AND origen = 'manual' AND estado = 'activo' AND codigo_maxi ~ '^L[0-9]+$'`),
    // Envases cargados o corregidos en Lazarillo y el último descuento de cada proveedor × insumo (Diego 06/11/2026).
    db.many(sql`SELECT TRIM(insumo_codigo) AS codigo, TRIM(envase) AS envase, factor::float8 AS factor, borrado
      FROM gestion_envases_insumo WHERE organization_id = ${organizationId}`),
    db.many(sql`SELECT proveedor_id AS p, TRIM(insumo_codigo) AS k, tipo, valor::float8 AS valor
      FROM gestion_descuentos_recordados WHERE organization_id = ${organizationId}`),
    db.many(sql`SELECT tipo AS t, TRIM(codigo) AS k, alic::float8 AS alic, ii::float8 AS ii
      FROM gestion_items_recordados WHERE organization_id = ${organizationId}`),
    conceptoPorRubroLazarillo(organizationId, businessId),
  ]);
  const conPropios = (lista) => aplicarEnvasesPropios(lista, envasesPropios);
  const maestroIns = conPropios([...deMaxirest, ...manuales.map((m) => ({ codigo: m.codigo, nombre: m.nombre, medida: m.medida, rubro: null, codCga: null,
    precio: m.precio > 0 ? m.precio : null, discontinuado: false, envases: [] }))]);
  const tipoDe = new Map(tipos.map((t) => [t.id, t.ins > 0 ? 'insumo' : 'concepto']));
  return {
    proveedores: proveedores.map((p) => ({ ...p, tipoHabitual: tipoDe.get(p.id) ?? null })),
    conceptos, insumos: conRubroLazarillo(conPropios(unirInsumos(maestroIns, comprados)), porRubro), lugares, historialConceptos, descuentos, recordados,
  };
}

// Lo que se corrige en Lazarillo sobre el rubro del insumo manda sobre MaxiRest (Diego 06-07/11/2026):
// concepto del rubro (cpto_caja_lazarillo) o varios conceptos posibles (se pregunta al cargar).
async function conceptoPorRubroLazarillo(organizationId, businessId) {
  return db.many(sql`
    SELECT DISTINCT ON (k) k, lr.cpto_caja_lazarillo::text AS concepto, al.alts AS alternativas
      FROM (SELECT i.*, regexp_replace(TRIM(i.codigo_maxi::text), '\\.0+$', '') AS k FROM insumos i
             WHERE i.business_id IN (SELECT id FROM app_businesses WHERE organization_id = ${organizationId})
               AND NULLIF(NULLIF(TRIM(i.rubro), ''), '0') IS NOT NULL) i
      JOIN insumo_rubros lr ON lr.business_id = i.business_id AND lr.codigo_maxi::text = TRIM(i.rubro)
      LEFT JOIN LATERAL (
        SELECT jsonb_agg(jsonb_build_object('etiqueta', a.etiqueta, 'codigo', a.concepto) ORDER BY a.orden, a.id) AS alts
          FROM insumo_rubro_conceptos a WHERE a.organization_id = ${organizationId} AND a.rubro_codigo = lr.codigo_maxi::text) al ON true
     WHERE lr.cpto_caja_lazarillo IS NOT NULL OR al.alts IS NOT NULL
     ORDER BY k, (i.business_id = ${businessId}) DESC, i.activo DESC NULLS LAST, i.id`);
}
function conRubroLazarillo(insumos, porRubro) {
  if (!porRubro.length) return insumos;
  const de = new Map(porRubro.map((r) => [r.k, r]));
  return insumos.map((i) => {
    const r = de.get(String(i.codigo ?? '').trim().replace(/\.0+$/, ''));
    if (!r) return i;
    return r.alternativas ? { ...i, codCga: null, alternativas: r.alternativas } : { ...i, codCga: r.concepto };
  });
}

// Alta de un proveedor propio (negocios sin MaxiRest, o uno nuevo que todavía no está en el maestro).
// Código "L" + número: no choca con los de MaxiRest, que son numéricos.
const opc = (n) => z.string().trim().max(n).optional().nullable().transform((v) => (v ? v : null));
const proveedorSchema = z.object({
  nombre: z.string().trim().min(1, 'Poné un nombre').max(120),
  razon: opc(120),
  cuit: opc(20),
  telefono: opc(60),
  direccion: opc(160),
});
// Ficha del proveedor (Diego 05/11/2026: desde la factura se abre y se modifica). Los de MaxiRest
// quedan marcados "editadoEnLazarillo": la reimportación ya no pisa estos campos.
const fichaSchema = z.object({
  nombre: z.string().trim().min(1, 'Poné un nombre').max(120),
  razon: opc(120), cuit: opc(20), telefono: opc(60), celular: opc(60), email: opc(120),
  direccion: opc(160), localidad: opc(80), contacto: opc(120), cbu: opc(40), aliasCbu: opc(60),
  // Forma de pago habitual (Diego 15/11/2026): sale elegida al pagarle; la usa la carga de Mercado Pago.
  medioPago: opc(40),
});
const CAMPOS_FICHA = ['nombre', 'razon', 'cuit', 'telefono', 'celular', 'email', 'direccion', 'localidad', 'contacto', 'cbu', 'aliasCbu', 'medioPago'];

async function obtenerProveedor({ organizationId, id }) {
  const p = await db.one(sql`
    SELECT id, codigo, nombre, razon, cuit, telefono, celular, email, direccion, localidad, contacto, cbu, "aliasCbu", "medioPago",
           "editadoEnLazarillo", (codigo !~ '^L[0-9]+$') AS "deMaxirest"
    FROM gestion_proveedores WHERE organization_id = ${organizationId} AND id = ${id}`);
  if (!p) throw rechazo('Proveedor no encontrado', 404);
  return p;
}

async function editarProveedor({ organizationId, id, body }) {
  const parsed = fichaSchema.safeParse(body);
  if (!parsed.success) throw rechazo(parsed.error.issues[0]?.message ?? 'Datos inválidos', 422);
  const d = parsed.data;
  return db.transaction(async (tx) => {
    const igual = await tx.one(sql`SELECT id FROM gestion_proveedores WHERE organization_id = ${organizationId} AND id <> ${id} AND LOWER(TRIM(nombre)) = LOWER(${d.nombre})`);
    if (igual) throw rechazo(`Ya existe otro proveedor "${d.nombre}".`, 409);
    // medioPago solo si vino (una ficha vieja que no lo manda no lo borra).
    const sets = CAMPOS_FICHA.filter((c) => c !== 'medioPago' || body?.medioPago !== undefined).map((c) => sql`${sql.raw(`"${c}"`)} = ${d[c] ?? null}`);
    const r = await tx.one(sql`
      UPDATE gestion_proveedores SET ${sql.join(sets, ', ')},
        "editadoEnLazarillo" = (codigo !~ '^L[0-9]+$')
      WHERE organization_id = ${organizationId} AND id = ${id}
      RETURNING id, codigo, nombre, razon, cuit`);
    if (!r) throw rechazo('Proveedor no encontrado', 404);
    return r;
  });
}

async function crearProveedor({ organizationId, body }) {
  const parsed = proveedorSchema.safeParse(body);
  if (!parsed.success) throw rechazo(parsed.error.issues[0]?.message ?? 'Datos inválidos', 422);
  const { nombre, razon, cuit, telefono, direccion } = parsed.data;
  return db.transaction(async (tx) => {
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${`proveedores:${organizationId}`}))`);
    const igual = await tx.one(sql`SELECT id FROM gestion_proveedores WHERE organization_id = ${organizationId} AND LOWER(TRIM(nombre)) = LOWER(${nombre})`);
    if (igual) throw rechazo(`Ya existe un proveedor "${nombre}".`, 409);
    const mayor = await tx.one(sql`SELECT MAX(SUBSTRING(codigo FROM 2)::int) AS n FROM gestion_proveedores WHERE organization_id = ${organizationId} AND codigo ~ '^L[0-9]+$'`);
    const codigo = `L${(mayor?.n ?? 0) + 1}`;
    return tx.one(sql`
      INSERT INTO gestion_proveedores (organization_id, codigo, nombre, razon, cuit, telefono, direccion)
      VALUES (${organizationId}, ${codigo}, ${nombre}, ${razon || nombre}, ${cuit || null}, ${telefono || null}, ${direccion || null})
      RETURNING id, codigo, nombre, razon, cuit`);
  });
}

// Historial de un concepto en un lugar (últimos 12 meses), para verlo a la derecha al cargar un gasto
// vario (Diego 05/11/2026). Una fila por comprobante; de MaxiRest o de Lazarillo.
async function historialConcepto({ businessId, sp }) {
  const pdvId = Number(sp.get('pdvId'));
  const cod = String(sp.get('conceptoCodigo') || '').trim();
  if (!Number.isInteger(pdvId) || !cod) throw rechazo('Datos inválidos');
  const lugar = (await obtenerLugares(db, businessId)).find((l) => l.id === pdvId);
  if (!lugar) throw rechazo('Datos inválidos');
  const filas = await db.many(sql`
    SELECT to_char(COALESCE(c.periodo, COALESCE(c."fechaManual", c.fecha)), 'YYYY-MM') AS periodo,
           to_char(MIN(COALESCE(c."fechaManual", c.fecha)), 'YYYY-MM-DD') AS fecha,
           MAX(TRIM(COALESCE(c."observacManual", c.observac, c.detalle, ''))) AS detalle,
           MAX(TRIM(COALESCE(c.proveedor, ''))) AS proveedor,
           MAX(TRIM(COALESCE(c."cajaPago", ''))) AS medio,
           SUM(COALESCE(c."importeManual", c.importe))::float8 AS importe,
           COALESCE(BOOL_OR(c.origen = 'lazarillo'), false) AS lazarillo,
           MIN(c."rowId") AS "rowId", -- para eliminarla desde «Últimas cargas» (Diego 12/11/2026)
           -- Cuántos registros junta la fila: con 1 se corrige fecha/importe desde ahí (Diego 20/11/2026).
           COUNT(*)::int AS n,
           -- En US$ (Diego 19/11/2026): la próxima carga del concepto arranca igual.
           (array_agg(fm.moneda) FILTER (WHERE fm.moneda IS NOT NULL))[1] AS moneda
    FROM gestion_compras c
    -- LATERAL con LIMIT 1: nunca multiplica las filas de la suma.
    LEFT JOIN LATERAL (
      SELECT x.payload->'moneda' AS moneda FROM gestion_facturas_movil x
      WHERE c.origen = 'lazarillo' AND x.business_id = c.business_id AND x.comprobante = c.comprobante
        AND x.codigo = c.codigo AND x.fecha::date = c.fecha::date AND jsonb_typeof(x.payload->'moneda') = 'object'
      LIMIT 1) fm ON true
    WHERE c.business_id = ${businessId} AND c.branch_id IS NOT DISTINCT FROM ${lugar.branchId}::bigint
      AND TRIM(COALESCE(c."conceptoCodigoManual", c."conceptoCodigo")) = ${cod}
      AND COALESCE(c.periodo, COALESCE(c."fechaManual", c.fecha)) >= date_trunc('month', CURRENT_DATE) - interval '12 months'
      AND COALESCE(c."importeManual", c.importe) <> 0
    GROUP BY 1, COALESCE(c.comprobante, c."rowId"), c.codigo
    ORDER BY 2 DESC
    LIMIT 40`);
  return { filas };
}

// ── Gastos varios ───────────────────────────────────────────────────────────────
// Un Ticket interno del proveedor "Gastos Varios" (9999-NNNNNNNN), sin IVA. Con pago, se registra
// en la misma transacción; sin pago queda impago.
const gastoSchema = z.object({
  lugarId: z.number().int(),
  conceptoCodigo: z.string().trim().min(1).max(20),
  detalle: z.string().trim().max(200).optional().nullable(),
  importe: z.number().positive().max(1e12),
  fecha: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  pago: pagoAhoraSchema.omit({ importe: true }).optional().nullable(),
  forzar: z.boolean().optional(), // ya se avisó que hay uno parecido
  // Apertura por PDV (Diego 06/11/2026), igual que un registro de factura. Sin reparto = la regla del concepto.
  reparto: z.array(z.object({ puntoDeVentaId: z.number().int(), pct: z.number().min(0).max(100) })).max(20).nullish(),
  // En dólares (Diego 19/11/2026): el importe en pesos sale de monto × cotización.
  moneda: monedaSchema.nullish(),
  // Desde la vista Proveedor del Panel (Diego 20/11/2026, el alquiler): el ticket interno va a nombre de
  // ese proveedor (su fila y su cta cte), no de «Gastos Varios».
  proveedorId: z.number().int().positive().nullish(),
});

// «US$ 2.500 a $ 1.480 (blue)»: se suma al detalle para que se vea en Detalle de compras.
const NOMBRE_DOLAR = { blue: 'blue', oficial: 'oficial', mep: 'MEP', manual: 'a mano' };
const textoMoneda = (m) => `US$ ${m.monto.toLocaleString('es-AR', { maximumFractionDigits: 2 })} a $ ${m.cotizacion.toLocaleString('es-AR', { maximumFractionDigits: 2 })} (${NOMBRE_DOLAR[m.tipo]})`;

async function crearGastoVario({ organizationId, businessId, usuario, body }) {
  const parsed = gastoSchema.safeParse(body);
  if (!parsed.success) throw rechazo('Datos inválidos', 400, { detalle: parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`) });
  const g = parsed.data;
  const importe = g.moneda ? r2(g.moneda.monto * g.moneda.cotizacion) : r2(g.importe);
  const observacion = [g.detalle?.trim(), g.moneda ? textoMoneda(g.moneda) : null].filter(Boolean).join(' · ').slice(0, 200) || null;
  const ctx = { organizationId, businessId };
  const lugares = await obtenerLugares(db, businessId);
  const lugar = lugares.find((l) => l.id === g.lugarId);
  if (!lugar) throw rechazo('Sucursal inexistente');

  // Nunca duplicar: el mismo gasto (sucursal + concepto + importe ±1 en el mismo mes) → se avisa.
  if (!g.forzar) {
    const parecido = await db.one(sql`
      SELECT TO_CHAR(COALESCE(c."fechaManual", c.fecha), 'YYYY-MM-DD') AS fecha, COALESCE(c."importeManual", c.importe)::float8 AS importe,
             c.origen, COALESCE(c."observacManual", c.observac) AS observac
      FROM gestion_compras c
      WHERE c.business_id = ${businessId} AND c.branch_id IS NOT DISTINCT FROM ${lugar.branchId}::bigint
        AND COALESCE(c."conceptoCodigoManual", c."conceptoCodigo") = ${g.conceptoCodigo}
        AND ABS(COALESCE(c."importeManual", c.importe) - ${importe}::numeric) <= 1
        AND DATE_TRUNC('month', COALESCE(c."fechaManual", c.fecha)) = DATE_TRUNC('month', ${g.fecha}::date)
        AND (c.comprobante IS NULL OR UPPER(LEFT(c.comprobante, 1)) IN ('E', 'G') OR c.codigo = ${GV_CODIGO}
             OR c.comprobante ~ ${`^Z${GV_PREFIJO}[0-9]{8}$`})
      LIMIT 1`);
    if (parecido) throw rechazo('Ya hay un gasto parecido', 409, { parecido });
  }

  return conReparto({ organizationId, businessId }, async (tx, ids) => {
    // El proveedor "Gastos Varios" se crea la primera vez.
    await tx.execute(sql`
      INSERT INTO gestion_proveedores (organization_id, codigo, nombre, razon) VALUES (${organizationId}, ${GV_CODIGO}, ${GV_NOMBRE}, ${GV_NOMBRE})
      ON CONFLICT (organization_id, codigo) DO NOTHING`);
    const gv = g.proveedorId
      ? await tx.one(sql`SELECT id FROM gestion_proveedores WHERE organization_id = ${organizationId} AND id = ${g.proveedorId}`)
      : await tx.one(sql`SELECT id FROM gestion_proveedores WHERE organization_id = ${organizationId} AND codigo = ${GV_CODIGO}`);
    if (!gv) throw rechazo('Ese proveedor no existe.');
    // Numeración interna correlativa por negocio.
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${`gastos-varios:${businessId}`}))`);
    const mayor = await tx.one(sql`
      SELECT MAX(comprobante) AS m FROM gestion_compras
      WHERE business_id = ${businessId} AND comprobante ~ ${`^Z${GV_PREFIJO}[0-9]{8}$`}`);
    const numero = siguienteNumeroGV(mayor?.m);
    const concepto = await tx.one(sql`SELECT nombre FROM gestion_conceptos_caja WHERE organization_id = ${organizationId} AND codigo = ${g.conceptoCodigo}`);
    if (!concepto) throw rechazo('Ese concepto no existe.');
    const p = await prepararFactura(tx, ctx, {
      proveedorId: gv.id, tipo: 'Ticket', prefijo: GV_PREFIJO, numero, fecha: g.fecha, observacion, moneda: g.moneda ?? null,
      registros: [{ tipo: 'concepto', conceptoCodigo: g.conceptoCodigo, nombre: concepto.nombre.trim(), neto: importe, alicuota: 0, impInt: 0, puntoDeVentaId: g.lugarId, reparto: g.reparto ?? null }],
      percepciones: [], impIntGeneral: 0,
    });
    const total = p.armado.total;
    const pago = await altaEnTx(tx, ctx, p, g.pago ?? null, usuario, (nombre) =>
      `${GV_NOMBRE}\n${[concepto.nombre.trim(), g.detalle?.trim(), nombre, pesos(total)].filter(Boolean).join(' · ')}`);
    ids.push(...p.armado.filas.map((x) => x.rowId));
    return { ok: true, comprobante: p.armado.filas[0].comprobante, numero: `${GV_PREFIJO}-${numero}`, total, rowId: p.armado.filas[0].rowId, pago };
  });
}

// ── Ventas manuales ─────────────────────────────────────────────────────────────
const MAN = `${PREFIJO_MANUAL}%`;
const ventasAltaSchema = z.object({ items: z.array(itemSchema).min(1).max(400), forzar: z.boolean().optional() });
const exigirSucursal = (sucursal) => { if (sucursal === undefined) throw rechazo('Elegí una sucursal'); };

async function obtenerVentasManuales({ businessId, sucursal }) {
  exigirSucursal(sucursal);
  const lugar = sql`business_id = ${businessId} AND branch_id IS NOT DISTINCT FROM ${sucursal}::bigint`;
  const [items, solapadas, tipos, cobros] = await Promise.all([
    db.many(sql`
      SELECT "rowId", TO_CHAR(fecha, 'YYYY-MM-DD') AS fecha, tipo, cobro, importe::float8 AS importe, comprobant AS detalle, "cliRazon" AS cliente
      FROM gestion_ventas WHERE ${lugar} AND "rowId" LIKE ${MAN}
      ORDER BY fecha DESC, tipo NULLS LAST LIMIT 400`),
    db.many(sql`
      SELECT TO_CHAR(m.dia, 'YYYY-MM-DD') AS fecha, m.total::float8 AS manual, r.total::float8 AS real
      FROM (SELECT fecha::date AS dia, SUM(importe) AS total FROM gestion_ventas WHERE ${lugar} AND "rowId" LIKE ${MAN} GROUP BY 1) m
      JOIN (SELECT fecha::date AS dia, SUM(importe) AS total FROM gestion_ventas WHERE ${lugar} AND "rowId" NOT LIKE ${MAN}
              AND fecha >= (SELECT MIN(fecha) FROM gestion_ventas WHERE ${lugar} AND "rowId" LIKE ${MAN}) GROUP BY 1) r ON r.dia = m.dia
      ORDER BY 1`),
    db.many(sql`
      SELECT DISTINCT TRIM(tipo) AS v FROM gestion_ventas WHERE ${lugar} AND fecha >= NOW() - INTERVAL '400 days'
        AND tipo IS NOT NULL AND TRIM(tipo) <> '' ORDER BY 1 LIMIT 20`),
    db.many(sql`
      SELECT DISTINCT TRIM(cobro) AS v FROM gestion_ventas WHERE ${lugar} AND fecha >= NOW() - INTERVAL '400 days'
        AND cobro IS NOT NULL AND TRIM(cobro) <> '' AND "codCobro" IS DISTINCT FROM ${COD_COBRO_MANUAL}
        AND cobro !~ '^(FC|NC|ND)[ABC] ' ORDER BY 1 LIMIT 30`),
  ]);
  return { items, solapadas, tipos: tipos.map((t) => t.v), cobros: cobros.map((c) => c.v) };
}

// Nunca duplica: si un ingreso igual (día, tipo, cobro e importe) ya está cargado, avisa y no guarda nada.
async function crearVentasManuales({ businessId, sucursal, body }) {
  exigirSucursal(sucursal);
  const parsed = ventasAltaSchema.safeParse(body);
  if (!parsed.success) throw rechazo('Datos inválidos', 400, { detalle: parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`) });
  const { items, forzar } = parsed.data;
  const vistos = new Set();
  for (const it of items) {
    const k = claveIngreso(it);
    if (vistos.has(k)) throw rechazo(`El ingreso del ${it.fecha} por ${it.importe} está dos veces.`);
    vistos.add(k);
  }
  if (!forzar) {
    const fechas = items.map((i) => i.fecha).sort();
    const ya = await db.many(sql`
      SELECT TO_CHAR(fecha, 'YYYY-MM-DD') AS fecha, tipo, cobro, importe::float8 AS importe FROM gestion_ventas
      WHERE business_id = ${businessId} AND branch_id IS NOT DISTINCT FROM ${sucursal}::bigint AND "rowId" LIKE ${MAN}
        AND fecha >= ${fechas[0]}::date AND fecha < ${fechas[fechas.length - 1]}::date + 1`);
    const existentes = new Set(ya.map(claveIngreso));
    const repetidos = items.filter((i) => existentes.has(claveIngreso(i)));
    if (repetidos.length) throw rechazo('Ya cargados', 409, { repetidos });
  }
  await db.execute(sql`
    INSERT INTO gestion_ventas (business_id, branch_id, "rowId", comprobant, tipo, cobro, "codCobro", importe, "importeTrabajado", total, descuento, "cliRazon", fecha)
    VALUES ${sql.join(items.map((it) => sql`(
      ${businessId}, ${sucursal}::bigint, ${PREFIJO_MANUAL + randomUUID().replace(/-/g, '').slice(0, 20)}, ${it.detalle}, ${it.tipo}, ${it.cobro}, ${COD_COBRO_MANUAL},
      ${it.importe}::numeric, ${it.importe}::numeric, ${it.importe}::numeric, 0, ${it.cliente}, ${it.fecha}::timestamp)`))}`);
  return { ok: true, cargados: items.length, total: items.reduce((s, i) => s + i.importe, 0) };
}

// Solo borra cargas manuales del negocio.
async function borrarVentasManuales({ businessId, ids: idsCrudos }) {
  const ids = String(idsCrudos ?? '').split(',').map((s) => s.trim()).filter((s) => s.startsWith(PREFIJO_MANUAL));
  if (!ids.length) throw rechazo('Nada para borrar');
  const n = await db.execute(sql`DELETE FROM gestion_ventas WHERE business_id = ${businessId} AND "rowId" = ANY(${ids}::text[]) AND "rowId" LIKE ${MAN}`);
  return { ok: true, borrados: n };
}

// ── Conceptos de caja (maestro de la organización) ─────────────────────────────
async function obtenerConceptos({ organizationId }) {
  const [filas, rubros, uso, discontinuados, negocios] = await Promise.all([
    db.many(sql`
      SELECT c.codigo, TRIM(c.nombre) AS nombre, c.tipo, c."codRga", c."codImp", TRIM(r.nombre) AS rubro, c."editadoEnLazarillo",
             TRIM(c."nombreMaxirest") AS "nombreMx", c."tipoMaxirest" AS "tipoMx", c."codRgaMaxirest" AS "codRgaMx", TRIM(rm.nombre) AS "rubroMx"
      FROM gestion_conceptos_caja c
      LEFT JOIN gestion_rubros_concepto_caja r  ON r.organization_id = ${organizationId} AND r.codigo = c."codRga"
      LEFT JOIN gestion_rubros_concepto_caja rm ON rm.organization_id = ${organizationId} AND rm.codigo = c."codRgaMaxirest"
      WHERE c.organization_id = ${organizationId}`),
    db.many(sql`SELECT codigo, nombre FROM gestion_rubros_concepto_caja WHERE organization_id = ${organizationId}`),
    // Uso por concepto y negocio: último registro y cantidad en los últimos 12 meses (Diego 20/11/2026:
    // «primero me gustaría tener la data de si se usa o no»). ~90 ms en Container (74 mil compras).
    db.many(sql`
      SELECT TRIM(COALESCE("conceptoCodigoManual", "codCga")) AS c, business_id AS b,
             TO_CHAR(MAX(COALESCE("fechaManual", fecha)), 'YYYY-MM-DD') AS ultimo,
             COUNT(*) FILTER (WHERE COALESCE("fechaManual", fecha) > now() - interval '12 months')::int AS n12
        FROM gestion_compras
       WHERE COALESCE("conceptoCodigoManual", "codCga") IS NOT NULL
         AND business_id IN (SELECT id FROM app_businesses WHERE organization_id = ${organizationId})
       GROUP BY 1, 2`),
    require('./conceptos/discontinuados').listar({ organizationId }),
    db.many(sql`SELECT id, TRIM(name) AS nombre FROM app_businesses WHERE organization_id = ${organizationId} ORDER BY id`),
  ]);
  const conceptos = filas
    .map((c) => ({
      codigo: Number(c.codigo), nombre: c.nombre, tipo: c.tipo, codRubro: c.codRga != null ? Number(c.codRga) : null, rubro: c.rubro ?? null, imputacion: c.codImp,
      ...(c.editadoEnLazarillo ? { editado: true, original: { nombre: c.nombreMx ?? c.nombre, tipo: c.tipoMx, codRubro: c.codRgaMx != null ? Number(c.codRgaMx) : null, rubro: c.rubroMx ?? null } } : {}),
    }))
    .filter((c) => Number.isFinite(c.codigo))
    .sort((a, b) => a.codigo - b.codigo);
  return {
    fuente: 'panel', conceptos,
    conRegistros: [...new Set(uso.map((f) => f.c))],
    uso: uso.map((f) => ({ c: f.c, b: Number(f.b), ultimo: f.ultimo, n12: f.n12 })),
    discontinuados,
    negocios: negocios.map((n) => ({ id: Number(n.id), nombre: n.nombre })),
    rubros: rubros.sort((a, b) => Number(a.codigo) - Number(b.codigo)),
  };
}

const exigirRubro = async (organizationId, codigo) => {
  const r = await db.one(sql`SELECT 1 AS ok FROM gestion_rubros_concepto_caja WHERE organization_id = ${organizationId} AND codigo = ${codigo}`);
  if (!r) throw rechazo('El rubro no existe', 422);
};

// Alta de un concepto propio (código desde 1000: MaxiRest llega al 999).
async function crearConcepto({ organizationId, body }) {
  const parsed = conceptoPropioSchema.safeParse(body);
  if (!parsed.success) throw rechazo(parsed.error.issues[0]?.message ?? 'Datos inválidos', 422);
  const d = parsed.data;
  await exigirRubro(organizationId, d.codRubro);
  const existentes = await db.many(sql`SELECT codigo FROM gestion_conceptos_caja WHERE organization_id = ${organizationId}`);
  const codigo = d.codigo ?? proximoCodigoLazarillo(existentes.map((c) => c.codigo));
  if (existentes.some((c) => Number(c.codigo) === codigo)) throw rechazo(`El código ${codigo} ya existe`, 409);
  await db.execute(sql`
    INSERT INTO gestion_conceptos_caja (organization_id, codigo, nombre, tipo, "codRga", "codImp")
    VALUES (${organizationId}, ${String(codigo)}, ${d.nombre}, ${d.tipo}, ${d.codRubro}, ${d.imputacion || null})`);
  return { codigo, reglasCopiadas: 0 };
}

const edicionMaxirestSchema = z.union([
  z.object({ restaurar: z.literal(true) }),
  conceptoPropioSchema.pick({ nombre: true, tipo: true, codRubro: true }),
]);

// Propios: se modifican. De MaxiRest: nombre, tipo y rubro; el original queda en *Maxirest y la
// sincronización no pisa lo editado. { restaurar: true } vuelve al de MaxiRest.
async function editarConcepto({ organizationId, codigo: crudo, body }) {
  const n = Number(crudo);
  if (!Number.isInteger(n) || n <= 0) throw rechazo('Código inválido');
  const codigo = String(n);
  if (esPropio(n)) {
    const parsed = conceptoPropioSchema.omit({ codigo: true }).safeParse(body);
    if (!parsed.success) throw rechazo(parsed.error.issues[0]?.message ?? 'Datos inválidos', 422);
    const d = parsed.data;
    await exigirRubro(organizationId, d.codRubro);
    const r = await db.execute(sql`
      UPDATE gestion_conceptos_caja SET nombre = ${d.nombre}, tipo = ${d.tipo}, "codRga" = ${d.codRubro}
        ${d.imputacion !== undefined ? sql`, "codImp" = ${d.imputacion || null}` : sql``}
      WHERE organization_id = ${organizationId} AND codigo = ${codigo}`);
    if (!r) throw rechazo('No existe', 404);
    return { ok: true };
  }
  const parsed = edicionMaxirestSchema.safeParse(body);
  if (!parsed.success) throw rechazo(parsed.error.issues[0]?.message ?? 'Datos inválidos', 422);
  const d = parsed.data;
  if ('restaurar' in d) {
    const r = await db.execute(sql`
      UPDATE gestion_conceptos_caja SET nombre = COALESCE("nombreMaxirest", nombre), tipo = COALESCE("tipoMaxirest", tipo),
        "codRga" = COALESCE("codRgaMaxirest", "codRga"), "editadoEnLazarillo" = false
      WHERE organization_id = ${organizationId} AND codigo = ${codigo}`);
    if (!r) throw rechazo('No existe', 404);
    return { ok: true };
  }
  await exigirRubro(organizationId, d.codRubro);
  const r = await db.execute(sql`
    UPDATE gestion_conceptos_caja SET
      "nombreMaxirest" = COALESCE("nombreMaxirest", nombre), "tipoMaxirest" = COALESCE("tipoMaxirest", tipo),
      "codRgaMaxirest" = COALESCE("codRgaMaxirest", "codRga"),
      nombre = ${d.nombre}, tipo = ${d.tipo}, "codRga" = ${d.codRubro}, "editadoEnLazarillo" = true
    WHERE organization_id = ${organizationId} AND codigo = ${codigo}`);
  if (!r) throw rechazo('Ese concepto todavía no está en el Panel.', 404);
  return { ok: true };
}

async function borrarConcepto({ organizationId, codigo: crudo }) {
  const n = Number(crudo);
  if (!Number.isInteger(n) || !esPropio(n)) throw rechazo('Solo se dan de baja los conceptos de Lazarillo (desde 1000)', 403);
  const codigo = String(n);
  const negocios = sql`(SELECT id FROM app_businesses WHERE organization_id = ${organizationId})`;
  const u = await db.one(sql`
    SELECT (SELECT COUNT(*)::int FROM gestion_compras WHERE business_id IN ${negocios} AND ("codCga" = ${codigo} OR "conceptoCodigo" = ${codigo} OR "conceptoCodigoManual" = ${codigo}))
         + (SELECT COUNT(*)::int FROM gestion_detalle_compras WHERE business_id IN ${negocios} AND "codCga" = ${codigo}) AS n`);
  if (u.n > 0) throw rechazo(`Tiene ${u.n} registro${u.n === 1 ? '' : 's'}: no se puede dar de baja`, 409);
  await db.execute(sql`DELETE FROM gestion_conceptos_caja WHERE organization_id = ${organizationId} AND codigo = ${codigo}`);
  return { ok: true };
}

// ── Medios de pago (del negocio) ───────────────────────────────────────────────
async function obtenerMedios({ businessId }) {
  // «Descuento» viene en todos los negocios (Diego 12/11/2026): si falta, se agrega una sola vez.
  // Si ya hay uno con ese nombre (de cualquier tipo) no se toca.
  await db.execute(sql`
    INSERT INTO gestion_medios_pago (business_id, nombre, tipo, "pideId", activo, orden)
    SELECT ${businessId}, 'Descuento', 'descuento', false, true, COALESCE(MAX(orden), 0) + 1
      FROM gestion_medios_pago WHERE business_id = ${businessId}
    HAVING NOT bool_or(tipo = 'descuento' OR lower(trim(nombre)) = 'descuento') OR COUNT(*) = 0
    ON CONFLICT (business_id, nombre) DO NOTHING`);
  const [medios, usos] = await Promise.all([
    db.many(sql`SELECT id, nombre, tipo, "pideId", activo, orden FROM gestion_medios_pago WHERE business_id = ${businessId} ORDER BY orden, nombre`),
    db.many(sql`
      SELECT medio, SUM(n)::int AS n FROM (
        SELECT medio, COUNT(*) AS n FROM gestion_pagos_proveedor WHERE business_id = ${businessId} GROUP BY 1
        UNION ALL SELECT medio, COUNT(*) FROM gestion_pagos_internos WHERE origen_business_id = ${businessId} GROUP BY 1
      ) t GROUP BY 1`),
  ]);
  const cuenta = new Map(usos.map((u) => [u.medio, u.n]));
  return medios.map((m) => ({ ...m, usos: cuenta.get(m.nombre) ?? 0 }));
}

async function crearMedio({ businessId, body }) {
  const parsed = medioSchema.safeParse(body);
  if (!parsed.success) throw rechazo(parsed.error.issues[0]?.message ?? 'Datos inválidos');
  const b = parsed.data;
  const todos = await db.many(sql`SELECT nombre, orden FROM gestion_medios_pago WHERE business_id = ${businessId}`);
  if (todos.some((m) => mismoNombre(m.nombre, b.nombre))) throw rechazo(`Ya existe un medio "${b.nombre}".`, 409);
  const orden = todos.reduce((a, m) => Math.max(a, m.orden), 0) + 1;
  const m = await db.one(sql`
    INSERT INTO gestion_medios_pago (business_id, nombre, tipo, "pideId", activo, orden)
    VALUES (${businessId}, ${b.nombre}, ${b.tipo}, ${b.pideId}, ${b.activo ?? true}, ${orden}) RETURNING id`);
  return { id: m.id };
}

// Si cambia el nombre, los pagos que lo usaban pasan al nombre nuevo en la misma transacción.
async function editarMedio({ businessId, id, body }) {
  const parsed = medioSchema.safeParse(body);
  if (!parsed.success) throw rechazo(parsed.error.issues[0]?.message ?? 'Datos inválidos');
  const b = parsed.data;
  return db.transaction(async (tx) => {
    const actual = await tx.one(sql`SELECT * FROM gestion_medios_pago WHERE business_id = ${businessId} AND id = ${id}`);
    if (!actual) throw rechazo('Ese medio ya no existe.', 404);
    const otros = await tx.many(sql`SELECT nombre FROM gestion_medios_pago WHERE business_id = ${businessId} AND id <> ${id}`);
    if (otros.some((m) => mismoNombre(m.nombre, b.nombre))) throw rechazo(`Ya existe un medio "${b.nombre}".`, 409);
    await tx.execute(sql`
      UPDATE gestion_medios_pago SET nombre = ${b.nombre}, tipo = ${b.tipo}, "pideId" = ${b.pideId}, activo = ${b.activo ?? actual.activo}
      WHERE id = ${id}`);
    if (b.nombre !== actual.nombre) {
      await tx.execute(sql`UPDATE gestion_pagos_proveedor SET medio = ${b.nombre} WHERE business_id = ${businessId} AND medio = ${actual.nombre}`);
      await tx.execute(sql`UPDATE gestion_pagos_internos SET medio = ${b.nombre} WHERE origen_business_id = ${businessId} AND medio = ${actual.nombre}`);
    }
    return { ok: true };
  });
}

// Solo si ningún pago lo usa; si tiene pagos, se desactiva.
async function borrarMedio({ businessId, id }) {
  const actual = await db.one(sql`SELECT nombre, tipo FROM gestion_medios_pago WHERE business_id = ${businessId} AND id = ${id}`);
  if (!actual) throw rechazo('Ese medio ya no existe.', 404);
  if (actual.tipo === 'descuento') throw rechazo('Descuento viene fijo en todos los negocios: si no lo usás, desactivalo.', 409);
  const u = await db.one(sql`
    SELECT (SELECT COUNT(*)::int FROM gestion_pagos_proveedor WHERE business_id = ${businessId} AND medio = ${actual.nombre})
         + (SELECT COUNT(*)::int FROM gestion_pagos_internos WHERE origen_business_id = ${businessId} AND medio = ${actual.nombre}) AS n`);
  if (u.n > 0) throw rechazo(`Lo usan ${u.n} pago${u.n === 1 ? '' : 's'}: desactivalo en vez de borrarlo.`, 409);
  await db.execute(sql`DELETE FROM gestion_medios_pago WHERE business_id = ${businessId} AND id = ${id}`);
  return { ok: true };
}

module.exports = {
  aplicarEnvasesPropios, guardarEnvase, borrarEnvase, guardarDescuentos, guardarRecordados,
  historialConcepto,
  facturaDeCompra, digitosCpb,
  idLugar, obtenerLugares, combinarPagos,
  // Para la carga automática de Mercado Pago (services/mpCargos.js): mismo alta que un gasto vario.
  conReparto, prepararFactura, altaEnTx, registrarActividad, restaurarFacturaEliminada, buscarFilaFactura,
  crearFactura, obtenerFactura, editarFactura, borrarFactura, facturaExiste, ultimaFactura, obtenerMaestrosFactura, crearProveedor, obtenerProveedor, editarProveedor,
  crearGastoVario, obtenerVentasManuales, crearVentasManuales, borrarVentasManuales,
  obtenerConceptos, crearConcepto, editarConcepto, borrarConcepto,
  obtenerMedios, crearMedio, editarMedio, borrarMedio,
};
