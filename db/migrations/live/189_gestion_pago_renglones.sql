-- 189 · Qué renglones de una factura cubre cada pago (usuaria 04/12/2026, convenio de pago con ARCA: «en MaxiRest el
-- pago se carga como un importe y listo, no deja especificar qué se paga; hay que tildar los ítems de la factura y
-- poner cuál se paga y cuál aún no»). Un renglón (gestion_compras.rowId) queda asignado a UN pago:
--   pago_ref = '80:<rowId de gestion_pagos>' (pago de MaxiRest) | 'lz:<id de gestion_pagos_proveedor>' (pago de Lazarillo).
-- La vista Financiera pone ese pago solo en los conceptos de sus renglones (ver dashboard/fuente-compras.js).
-- La factura va repetida (branch_id, comprobante, cod_pro) para no tener que cruzar compras en cada consulta.
CREATE TABLE IF NOT EXISTS gestion_pago_renglones (
  id             BIGSERIAL PRIMARY KEY,
  business_id    BIGINT NOT NULL,
  branch_id      BIGINT,
  comprobante    TEXT NOT NULL,
  cod_pro        TEXT NOT NULL,
  compra_row_id  TEXT NOT NULL,
  pago_ref       TEXT NOT NULL,
  creado_por     TEXT,
  creado_en      TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS gestion_pago_renglones_renglon_uq ON gestion_pago_renglones (business_id, compra_row_id);
CREATE INDEX IF NOT EXISTS gestion_pago_renglones_factura_idx ON gestion_pago_renglones (business_id, comprobante, cod_pro);
