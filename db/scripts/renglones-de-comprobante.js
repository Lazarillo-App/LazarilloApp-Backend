// db/scripts/renglones-de-comprobante.js — SOLO LECTURA (usuaria 04/12/2026).
// En la vista Financiera los pagos del 80 de Afip Iva salen DOS veces (un renglón «Periodo-julio Plan V466218» y
// otro «Periodo-julio»). Cada pago se reparte entre los renglones de compra de su factura en proporción a su importe:
// si la factura tiene dos renglones por el total, el pago se cuenta dos veces. Este script muestra, para un
// comprobante, sus renglones en gestion_compras, cómo los ve la vista del tablero y sus pagos del 80.
// Uso (Render Shell):  node db/scripts/renglones-de-comprobante.js <negocioId> <comprobante o parte>
// Ej.:                 node db/scripts/renglones-de-comprobante.js 210 Z110828102025
require('dotenv').config();
const pool = require('../../config/db');

(async () => {
  const bid = Number(process.argv[2]);
  const comp = String(process.argv[3] || '').trim();
  if (!bid || !comp) { console.log('Uso: node db/scripts/renglones-de-comprobante.js <negocioId> <comprobante>'); process.exit(1); }
  const compras = await pool.query(
    `SELECT "rowId", business_id AS negocio, branch_id AS suc, origen, comprobante, codigo, proveedor,
            to_char(fecha, 'YYYY-MM-DD') AS fecha, importe::float8 AS importe, "importeManual"::float8 AS imp_manual,
            observac, "observacManual" AS obs_manual, "esDistribuido" AS distribuido, concepto
       FROM gestion_compras
      WHERE comprobante ILIKE '%' || $2 || '%'
        AND (business_id = $1 OR business_id IN (SELECT id FROM app_businesses WHERE organization_id = (SELECT organization_id FROM app_businesses WHERE id = $1)))
      ORDER BY comprobante, fecha, "rowId"`, [bid, comp]);
  console.log(`\nRenglones en gestion_compras (${compras.rows.length}):`);
  console.table(compras.rows.map((r) => ({ rowId: String(r.rowId).slice(0, 10), negocio: r.negocio, suc: r.suc, origen: r.origen, comprobante: r.comprobante, codigo: r.codigo,
    fecha: r.fecha, importe: r.importe, 'imp. a mano': r.imp_manual, observac: String(r.observac || '').slice(0, 30), 'obs. a mano': String(r.obs_manual || '').slice(0, 30), distrib: r.distribuido })));
  const vista = await pool.query(
    `SELECT "rowId", "distribucionId", business_id AS negocio, branch_id AS suc, business_id_origen AS origen_neg, importe::float8 AS importe, observac
       FROM gestion_v_compras_distribuidas WHERE comprobante ILIKE '%' || $2 || '%'
        AND (business_id = $1 OR business_id_origen = $1)`, [bid, comp]);
  console.log(`\nEn la vista del tablero (gestion_v_compras_distribuidas): ${vista.rows.length} renglón(es)`);
  console.table(vista.rows.map((r) => ({ rowId: String(r.rowId).slice(0, 10), distribucion: r.distribucionId, negocio: r.negocio, suc: r.suc, 'negocio origen': r.origen_neg, importe: r.importe, observac: String(r.observac || '').slice(0, 30) })));
  const pagos = await pool.query(
    `SELECT orden, business_id AS negocio, branch_id AS suc, comprobante, "codPro", importe::float8 AS importe, total::float8 AS total,
            to_char(COALESCE("fechaPagoManual", "fechaPago"), 'YYYY-MM-DD') AS fecha
       FROM gestion_pagos WHERE comprobante ILIKE '%' || $2 || '%'
        AND (business_id = $1 OR business_id IN (SELECT id FROM app_businesses WHERE organization_id = (SELECT organization_id FROM app_businesses WHERE id = $1)))
      ORDER BY orden`, [bid, comp]);
  console.log(`\nPagos del 80 (${pagos.rows.length}):`);
  console.table(pagos.rows);
  process.exit(0);
})().catch((e) => { console.error(e.message); process.exit(1); });
