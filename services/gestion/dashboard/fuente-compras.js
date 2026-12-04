// Portado de lazarillo_gestion/lib/dashboard/fuente-compras.ts (TypeScript → JavaScript, misma lógica).
'use strict';

const { sql } = require('../db');
const { impagasDesde } = require('../impagas/query');

// Switch Económica / Financiera del panel (punto 4 de Etapa 3, Diego 26/10/2026).
//
// Fecha de pago corregida a mano (Diego 05/11/2026): "fechaPagoManual" de gestion_pagos
// (pagos del 80) manda sobre la del informe; la de gestion_compras (gastos varios y
// sueldos) ya viene resuelta en la vista. La reimportación no la pisa.
//
// Las consultas del panel leen las compras de `v_compras_distribuidas` y ubican
// cada fila en el mes de COALESCE(fechaManual, fecha). Esta función devuelve la
// fuente a usar en lugar de la vista, con las MISMAS columnas (+ "pagoRef"), y
// según el modo cambia qué fecha (e importe) cuenta:
//
// ECONÓMICA (por fecha de factura):
//   - Sueldos (E): el mes que liquidan (PERIODO del 14), no el día que se pagaron.
//   - Una fecha editada en Lazarillo (fechaManual) sigue mandando.
//
// FINANCIERA (por fecha de pago):
//   - Gastos varios y sueldos: FECHA_PAGO del 14 (si la PC todavía no la trae, la fecha del gasto).
//   - Facturas: una fila por cada pago del informe 80, en el mes del pago, por la
//     parte que ese pago cubre (importe de la fila × pago / total del comprobante).
//     Una factura impaga no suma; una parcial suma solo lo pagado.
//   - Sin pagos pero cuentan en su fecha: notas de crédito, proveedores con pago
//     automático y comprobantes anteriores a la cobertura del 80 (IMPAGAS_DESDE).
//   - Los ingresos NO cambian (Diego: todavía no hay detalle de cobros por forma de pago).

function esModoPanel(v) {
  return v === "economica" || v === "financiera";
}

const COLS = (b) => sql.raw(`
  ${b}."rowId", ${b}."distribucionId", ${b}.business_id, ${b}.branch_id,
  ${b}.business_id_origen, ${b}.branch_id_origen,
  ${b}."conceptoCodigo", ${b}."conceptoCodigoManual", ${b}.concepto, ${b}.detalle,
  ${b}.observac, ${b}."observacManual", ${b}.proveedor, ${b}."proveedorId", ${b}.codigo`);

// Renglones tildados de la factura de la fila `b` para un pago (ref = '80:<rowId>' | 'lz:<id del pago>'):
//   hay      → la factura tiene algún renglón tildado (si no, todo como antes)
//   del_pago → este pago tiene renglones tildados;  mio → la fila b es uno de ellos
//   de_otro  → la fila b está tildada en OTRO pago
//   den_pago → suma de los renglones de este pago;   den_pend → suma de los renglones sin tildar
function renglonesDelPago(ref) {
  return sql`(SELECT
      EXISTS (SELECT 1 FROM gestion_pago_renglones r WHERE r.business_id = b.biz_compra AND r.comprobante = b.comp AND r.cod_pro = b.codigo AND r.branch_id IS NOT DISTINCT FROM b.suc_compra) AS hay,
      EXISTS (SELECT 1 FROM gestion_pago_renglones r WHERE r.business_id = b.biz_compra AND r.comprobante = b.comp AND r.cod_pro = b.codigo AND r.branch_id IS NOT DISTINCT FROM b.suc_compra AND r.pago_ref = ${ref}) AS del_pago,
      EXISTS (SELECT 1 FROM gestion_pago_renglones r WHERE r.business_id = b.biz_compra AND r.compra_row_id = b."rowId" AND r.pago_ref = ${ref}) AS mio,
      EXISTS (SELECT 1 FROM gestion_pago_renglones r WHERE r.business_id = b.biz_compra AND r.compra_row_id = b."rowId" AND r.pago_ref <> ${ref}) AS de_otro,
      (SELECT SUM(COALESCE(x."importeManual", x.importe)) FROM gestion_compras x JOIN gestion_pago_renglones r ON r.business_id = x.business_id AND r.compra_row_id = x."rowId"
        WHERE x.business_id = b.biz_compra AND x.branch_id IS NOT DISTINCT FROM b.suc_compra AND x.comprobante = b.comp AND x.codigo = b.codigo AND r.pago_ref = ${ref}) AS den_pago,
      (SELECT SUM(COALESCE(x."importeManual", x.importe)) FROM gestion_compras x
        WHERE x.business_id = b.biz_compra AND x.branch_id IS NOT DISTINCT FROM b.suc_compra AND x.comprobante = b.comp AND x.codigo = b.codigo
          AND NOT EXISTS (SELECT 1 FROM gestion_pago_renglones r WHERE r.business_id = x.business_id AND r.compra_row_id = x."rowId")) AS den_pend
    )`;
}

// Rendimiento (revisión 27/10/2026): la vista ya trae periodo, comprobante y
// fechaPago (no se vuelve a juntar con compras), y en Financiera la base es NOT
// MATERIALIZED para que el filtro de PDV / local / año llegue hasta las tablas en
// vez de armar las ~80 mil filas en cada consulta; los pagos se cruzan por índice y
// el total del 14 solo se calcula cuando el 80 no lo trae. Mismas filas que antes.
function fuenteCompras(modo, desde = impagasDesde(null, process.env.IMPAGAS_DESDE)) {
  if (modo !== "financiera") {
    return sql`(
      SELECT ${COLS("v")},
        v.importe, v."importeManual",
        COALESCE(v.periodo, v.fecha) AS fecha, v."fechaManual",
        NULL::text AS "pagoRef"
      FROM gestion_v_compras_distribuidas v
    )`;
  }
  return sql`(
    WITH base AS NOT MATERIALIZED (
      SELECT v.*,
        v.comprobante                           AS comp,
        v."fechaPago"                           AS fpago,
        -- PDV donde se cargó la compra = negocio + sucursal de origen en Lazarillo
        v.business_id_origen                    AS biz_compra,
        v.branch_id_origen                      AS suc_compra,
        (v.comprobante IS NULL OR v.codigo IS NULL
          OR UPPER(LEFT(v.comprobante, 1)) IN ('E', 'G'))  AS es_gv,
        COALESCE(pr."pagoAutomatico", false)    AS auto
      FROM gestion_v_compras_distribuidas v
      LEFT JOIN gestion_proveedores pr  ON pr.id = v."proveedorId"
    )
    -- Gastos varios y sueldos: por su fecha de pago.
    SELECT ${COLS("b")},
      b.importe, b."importeManual",
      COALESCE(b.fpago, b."fechaManual", b.fecha) AS fecha, NULL::timestamp(3) AS "fechaManual",
      NULL::text AS "pagoRef"
    FROM base b
    WHERE b.es_gv
    UNION ALL
    -- Facturas con pagos en el 80: una fila por pago, por la parte que cubre.
    -- Con renglones tildados (gestion_pago_renglones, convenio con ARCA 04/12/2026): el pago va solo a SUS renglones
    -- (en proporción entre ellos); un pago sin tildes va a los renglones que siguen pendientes. Sin ningún tilde en
    -- la factura, como siempre (proporcional a todos).
    SELECT * FROM (
    SELECT ${COLS("b")},
      CASE WHEN NOT rp.hay THEN pr.prop
           WHEN rp.del_pago THEN CASE WHEN rp.mio THEN COALESCE(b."importeManual", b.importe) * pg.importe / NULLIF(rp.den_pago, 0) ELSE 0 END
           WHEN COALESCE(rp.den_pend, 0) = 0 THEN pr.prop
           WHEN rp.de_otro THEN 0
           ELSE COALESCE(b."importeManual", b.importe) * pg.importe / rp.den_pend
      END AS importe,
      NULL::numeric AS "importeManual",
      COALESCE(pg."fechaPagoManual", pg."fechaPago")::timestamp(3) AS fecha, NULL::timestamp(3) AS "fechaManual",
      pg."rowId" AS "pagoRef"
    FROM base b
    JOIN gestion_pagos pg ON pg.business_id = b.biz_compra AND pg.branch_id IS NOT DISTINCT FROM b.suc_compra AND pg.comprobante = b.comp AND pg."codPro" = b.codigo
      AND COALESCE(pg."fechaPagoManual", pg."fechaPago") IS NOT NULL AND pg.importe IS NOT NULL
    CROSS JOIN LATERAL (SELECT COALESCE(b."importeManual", b.importe) * pg.importe
        / COALESCE(NULLIF(pg.total, 0), NULLIF((
            SELECT SUM(COALESCE(x."importeManual", x.importe)) FROM gestion_compras x
            WHERE x.business_id = b.biz_compra AND x.branch_id IS NOT DISTINCT FROM b.suc_compra AND x.comprobante = b.comp AND x.codigo = b.codigo
          ), 0)) AS prop) pr
    CROSS JOIN LATERAL ${renglonesDelPago(sql`'80:' || pg."rowId"`)} rp
    WHERE NOT b.es_gv
    ) q80 WHERE q80.importe IS DISTINCT FROM 0
    UNION ALL
    -- Pagos cargados en Lazarillo (Etapa 4): una fila por imputación, por la parte que
    -- cubre. El mismo pago que ya trae el 80 (importe ±1 peso, fecha ±10 días) no se repite.
    SELECT * FROM (
    SELECT ${COLS("b")},
      CASE WHEN NOT rp.hay THEN pr.prop
           WHEN rp.del_pago THEN CASE WHEN rp.mio THEN COALESCE(b."importeManual", b.importe) * a.importe / NULLIF(rp.den_pago, 0) ELSE 0 END
           WHEN COALESCE(rp.den_pend, 0) = 0 THEN pr.prop
           WHEN rp.de_otro THEN 0
           ELSE COALESCE(b."importeManual", b.importe) * a.importe / rp.den_pend
      END AS importe,
      NULL::numeric AS "importeManual",
      pp.fecha::timestamp(3) AS fecha, NULL::timestamp(3) AS "fechaManual",
      ('lz:' || a.id)::text AS "pagoRef"
    FROM base b
    JOIN gestion_aplicaciones_pago_proveedor a ON a.business_id = b.biz_compra AND a.branch_id IS NOT DISTINCT FROM b.suc_compra AND a.comprobante = b.comp AND a."codPro" = b.codigo
    JOIN gestion_pagos_proveedor pp ON pp.id = a."pagoId" AND pp."anuladoEn" IS NULL
    CROSS JOIN LATERAL (SELECT COALESCE(b."importeManual", b.importe) * a.importe
        / COALESCE(NULLIF((
            SELECT MAX(x.total) FROM gestion_pagos x
            WHERE x.business_id = b.biz_compra AND x.branch_id IS NOT DISTINCT FROM b.suc_compra AND x.comprobante = b.comp AND x."codPro" = b.codigo
          ), 0), NULLIF((
            SELECT SUM(COALESCE(x."importeManual", x.importe)) FROM gestion_compras x
            WHERE x.business_id = b.biz_compra AND x.branch_id IS NOT DISTINCT FROM b.suc_compra AND x.comprobante = b.comp AND x.codigo = b.codigo
          ), 0)) AS prop) pr
    CROSS JOIN LATERAL ${renglonesDelPago(sql`'lz:' || pp.id`)} rp
    WHERE NOT b.es_gv
      AND NOT EXISTS (
        SELECT 1 FROM gestion_pagos pg
        WHERE pg.business_id = b.biz_compra AND pg.branch_id IS NOT DISTINCT FROM b.suc_compra AND pg.comprobante = b.comp AND pg."codPro" = b.codigo
          AND COALESCE(pg."fechaPagoManual", pg."fechaPago") IS NOT NULL AND ABS(pg.importe - a.importe) <= 1 AND ABS(COALESCE(pg."fechaPagoManual", pg."fechaPago")::date - pp.fecha) <= 10
      )
    ) qlz WHERE qlz.importe IS DISTINCT FROM 0
    UNION ALL
    -- Sin pagos en el 80 ni en Lazarillo pero cuentan en su fecha (NC, pago automático, antes de la cobertura).
    SELECT ${COLS("b")},
      b.importe, b."importeManual",
      b.fecha, b."fechaManual",
      NULL::text AS "pagoRef"
    FROM base b
    WHERE NOT b.es_gv
      AND NOT EXISTS (
        SELECT 1 FROM gestion_pagos pg
        WHERE pg.business_id = b.biz_compra AND pg.branch_id IS NOT DISTINCT FROM b.suc_compra AND pg.comprobante = b.comp AND pg."codPro" = b.codigo
          AND COALESCE(pg."fechaPagoManual", pg."fechaPago") IS NOT NULL AND pg.importe IS NOT NULL
      )
      AND NOT EXISTS (
        SELECT 1 FROM gestion_aplicaciones_pago_proveedor a JOIN gestion_pagos_proveedor pp ON pp.id = a."pagoId" AND pp."anuladoEn" IS NULL
        WHERE a.business_id = b.biz_compra AND a.branch_id IS NOT DISTINCT FROM b.suc_compra AND a.comprobante = b.comp AND a."codPro" = b.codigo
      )
      AND (UPPER(LEFT(b.comp, 1)) = 'N' OR b.auto OR COALESCE(b."fechaManual", b.fecha) < ${desde}::date)
  )`;
}

module.exports = { esModoPanel, fuenteCompras };
