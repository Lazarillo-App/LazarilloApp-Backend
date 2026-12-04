-- 188 · Archivo de la factura (usuaria 04/12/2026: «poder cargar la imagen o PDF de una factura, aunque ya esté paga»).
-- Una o varias fotos/PDF por factura de proveedor, de MaxiRest o de Lazarillo. Se identifica la factura como en la
-- cuenta corriente: lugar (pdv_id: -negocio = la principal, positivo = sucursal) + comprobante + código de proveedor,
-- dentro de la organización (así se ve igual desde cualquier negocio de la org).
CREATE TABLE IF NOT EXISTS gestion_facturas_adjuntos (
  id              BIGSERIAL PRIMARY KEY,
  organization_id BIGINT NOT NULL,
  business_id     BIGINT NOT NULL,
  pdv_id          BIGINT NOT NULL,
  comprobante     TEXT NOT NULL,
  cod_pro         TEXT NOT NULL,
  nombre          TEXT NOT NULL,
  mime            TEXT NOT NULL,
  bytes           INTEGER NOT NULL,
  datos           BYTEA NOT NULL,
  "creadoPor"     TEXT,
  "creadoEn"      TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS gestion_facturas_adjuntos_fact_idx ON gestion_facturas_adjuntos (organization_id, cod_pro, comprobante);
