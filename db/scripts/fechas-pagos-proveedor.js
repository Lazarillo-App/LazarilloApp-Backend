// db/scripts/fechas-pagos-proveedor.js — SOLO LECTURA (usuaria 04/12/2026).
// En la vista Financiera, los pagos de MaxiRest (informe 80) caen en el mes de «fechaPago» (la fecha de la
// orden de pago). El 80 trae además «fechaVal» (la fecha del valor: transferencia, cheque), que hoy no se usa.
// Este script muestra las dos fechas de los pagos de un proveedor para ver cuál es la que se especificó al cargar.
// Uso (Render Shell):  node db/scripts/fechas-pagos-proveedor.js <negocioId> "<parte del nombre del proveedor>"
// Ej.:                 node db/scripts/fechas-pagos-proveedor.js 210 "afip iva"
require('dotenv').config();
const pool = require('../../config/db');

(async () => {
  const bid = Number(process.argv[2]);
  const prov = String(process.argv[3] || '').trim();
  if (!bid || !prov) { console.log('Uso: node db/scripts/fechas-pagos-proveedor.js <negocioId> "<proveedor>"'); process.exit(1); }
  const { rows } = await pool.query(
    `SELECT orden, comprobante, proveedor, medio, banco, importe,
            to_char(fecha, 'YYYY-MM-DD') AS fecha_comprobante,
            to_char("fechaPago", 'YYYY-MM-DD') AS fecha_pago_op,
            to_char("fechaVal", 'YYYY-MM-DD') AS fecha_valor,
            to_char("fechaPagoManual", 'YYYY-MM-DD') AS fecha_manual
       FROM gestion_pagos
      WHERE business_id = $1 AND proveedor ILIKE '%' || $2 || '%'
      ORDER BY "fechaPago" DESC NULLS LAST, orden DESC
      LIMIT 60`, [bid, prov]);
  if (!rows.length) { console.log('No hay pagos de ese proveedor en ese negocio.'); process.exit(0); }
  console.table(rows.map((r) => ({
    OP: r.orden, comprobante: r.comprobante, medio: r.medio || '', importe: Number(r.importe),
    'fecha comprobante': r.fecha_comprobante, 'fecha de la OP': r.fecha_pago_op, 'fecha del valor': r.fecha_valor || '—', 'a mano': r.fecha_manual || '',
  })));
  const conVal = rows.filter((r) => r.fecha_valor && r.fecha_valor !== r.fecha_pago_op).length;
  console.log(`${rows.length} pagos · ${conVal} con «fecha del valor» distinta de la fecha de la OP.`);
  process.exit(0);
})().catch((e) => { console.error(e.message); process.exit(1); });
