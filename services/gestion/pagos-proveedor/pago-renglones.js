// services/gestion/pagos-proveedor/pago-renglones.js
// Qué renglones de una factura cubre cada pago (usuaria 04/12/2026, convenio de pago con ARCA). En MaxiRest el pago
// se carga como un importe contra la factura; acá se tilda qué renglones paga. Un renglón queda asignado a UN pago.
// Lo usa la vista Financiera (dashboard/fuente-compras.js): el pago va solo a los conceptos de sus renglones.
'use strict';

const { sql, db } = require('../db');
const { ErrorDatos } = require('../dashboard/resultados-api');

const rechazo = (mensaje, status = 400) => Object.assign(new ErrorDatos(mensaje), { status });
const texto = (v, max) => String(v ?? '').trim().slice(0, max);

// Lugar de la factura (pdvId: -negocio = la principal, positivo = sucursal), dentro de la organización.
async function lugar(organizationId, pdvId) {
  const id = Number(pdvId);
  if (!Number.isInteger(id) || id === 0) return null;
  if (id < 0) {
    const b = await db.one(sql`SELECT id FROM app_businesses WHERE id = ${-id} AND organization_id = ${organizationId}`);
    return b ? { businessId: Number(b.id), branchId: null } : null;
  }
  const s = await db.one(sql`
    SELECT br.id, br.business_id FROM app_branches br JOIN app_businesses b ON b.id = br.business_id
     WHERE br.id = ${id} AND b.organization_id = ${organizationId}`);
  return s ? { businessId: Number(s.business_id), branchId: Number(s.id) } : null;
}

async function factura(organizationId, q) {
  const comprobante = texto(q?.comprobante, 60);
  const codPro = texto(q?.codPro, 40);
  const l = await lugar(organizationId, q?.lugar ?? q?.pdvId);
  if (!l || !comprobante || !codPro) throw rechazo('Faltan los datos de la factura.');
  return { ...l, comprobante, codPro };
}

// GET /pago-renglones?pdvId&comprobante&codPro → { renglones, pagos }
async function obtener({ organizationId, query }) {
  const f = await factura(organizationId, query);
  const renglones = await db.many(sql`
    SELECT c."rowId" AS "rowId", c.concepto, COALESCE(NULLIF(c."observacManual", ''), c.observac) AS observac,
           TO_CHAR(COALESCE(c."fechaManual", c.fecha), 'YYYY-MM-DD') AS fecha,
           COALESCE(c."importeManual", c.importe)::float8 AS importe, r.pago_ref AS "pagoRef"
      FROM gestion_compras c
      LEFT JOIN gestion_pago_renglones r ON r.business_id = c.business_id AND r.compra_row_id = c."rowId"
     WHERE c.business_id = ${f.businessId} AND c.branch_id IS NOT DISTINCT FROM ${f.branchId}::bigint
       AND c.comprobante = ${f.comprobante} AND c.codigo = ${f.codPro}
     ORDER BY COALESCE(c."fechaManual", c.fecha), c.concepto, c."rowId"`);
  const p80 = await db.many(sql`
    SELECT '80:' || "rowId" AS ref, TO_CHAR(COALESCE("fechaPagoManual", "fechaPago"), 'YYYY-MM-DD') AS fecha,
           importe::float8 AS importe, medio, orden
      FROM gestion_pagos
     WHERE business_id = ${f.businessId} AND branch_id IS NOT DISTINCT FROM ${f.branchId}::bigint
       AND comprobante = ${f.comprobante} AND "codPro" = ${f.codPro} AND importe IS NOT NULL
     ORDER BY COALESCE("fechaPagoManual", "fechaPago"), secuencia`);
  const plz = await db.many(sql`
    SELECT 'lz:' || pp.id AS ref, TO_CHAR(pp.fecha, 'YYYY-MM-DD') AS fecha, SUM(a.importe)::float8 AS importe, pp.medio, NULL AS orden
      FROM gestion_aplicaciones_pago_proveedor a
      JOIN gestion_pagos_proveedor pp ON pp.id = a."pagoId" AND pp."anuladoEn" IS NULL
     WHERE a.business_id = ${f.businessId} AND a.branch_id IS NOT DISTINCT FROM ${f.branchId}::bigint
       AND a.comprobante = ${f.comprobante} AND a."codPro" = ${f.codPro}
     GROUP BY pp.id, pp.fecha, pp.medio
     ORDER BY pp.fecha, pp.id`);
  const pagos = [...p80.map((p) => ({ ...p, origen: 'MaxiRest' })), ...plz.map((p) => ({ ...p, origen: 'Lazarillo' }))]
    .sort((a, b) => String(a.fecha).localeCompare(String(b.fecha)));
  return { renglones, pagos };
}

// PUT /pago-renglones { pdvId, comprobante, codPro, pagoRef, rowIds } → los renglones tildados quedan con ese pago
// (si estaban con otro, pasan a este); los que tenía ese pago y no vienen, quedan pendientes.
async function guardar({ organizationId, usuario, body }) {
  const f = await factura(organizationId, body);
  const pagoRef = texto(body?.pagoRef, 80);
  const rowIds = Array.isArray(body?.rowIds) ? [...new Set(body.rowIds.map((x) => texto(x, 80)).filter(Boolean))] : null;
  if (!/^(80|lz):.+/.test(pagoRef) || !rowIds) throw rechazo('Datos inválidos.');
  const { pagos, renglones } = await obtener({ organizationId, query: body });
  if (!pagos.some((p) => p.ref === pagoRef)) throw rechazo('Ese pago no es de esta factura.');
  const deLaFactura = new Set(renglones.map((r) => r.rowId));
  if (rowIds.some((id) => !deLaFactura.has(id))) throw rechazo('Hay renglones que no son de esta factura.');
  await db.transaction(async (tx) => {
    await tx.execute(sql`
      DELETE FROM gestion_pago_renglones
       WHERE business_id = ${f.businessId} AND comprobante = ${f.comprobante} AND cod_pro = ${f.codPro}
         AND (pago_ref = ${pagoRef} OR compra_row_id = ANY(${rowIds}::text[]))`);
    for (const id of rowIds) {
      await tx.execute(sql`
        INSERT INTO gestion_pago_renglones (business_id, branch_id, comprobante, cod_pro, compra_row_id, pago_ref, creado_por)
        VALUES (${f.businessId}, ${f.branchId}, ${f.comprobante}, ${f.codPro}, ${id}, ${pagoRef}, ${usuario || null})`);
    }
  });
  return obtener({ organizationId, query: body });
}

module.exports = { obtener, guardar };
