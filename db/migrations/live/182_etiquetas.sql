-- 182 · Etiquetas configurables por negocio (usuaria 01/12/2026). Cada negocio (o sucursal) elige el formato de
-- su impresora (Brother 62 mm, 29×62, térmica 50×25, hoja A4…, o a medida) y si lleva el logo. Se imprime desde
-- el navegador, con cualquier impresora. Cada impresión queda registrada (como «aux_etiqueta» de la planilla de
-- Tareas Operativas). Idempotente.
CREATE TABLE IF NOT EXISTS etiquetas_config (
  id           BIGSERIAL PRIMARY KEY,
  business_id  BIGINT       NOT NULL REFERENCES app_businesses(id) ON DELETE CASCADE,
  branch_id    BIGINT,
  formato      TEXT         NOT NULL DEFAULT 'a4',
  ancho_mm     NUMERIC(6,1),
  alto_mm      NUMERIC(6,1),
  con_logo     BOOLEAN      NOT NULL DEFAULT FALSE,
  updated_by   BIGINT,
  updated_at   TIMESTAMPTZ  NOT NULL DEFAULT NOW()
);
CREATE UNIQUE INDEX IF NOT EXISTS ux_etiquetas_config ON etiquetas_config (business_id, COALESCE(branch_id, 0));

CREATE TABLE IF NOT EXISTS etiquetas_impresas (
  id           BIGSERIAL PRIMARY KEY,
  business_id  BIGINT       NOT NULL REFERENCES app_businesses(id) ON DELETE CASCADE,
  branch_id    BIGINT,
  tipo         TEXT         NOT NULL,          -- produccion | insumo | personalizada | mantenimiento | prueba
  titulo       TEXT,
  datos        JSONB        NOT NULL DEFAULT '{}'::jsonb,
  copias       INT          NOT NULL DEFAULT 1,
  user_id      BIGINT,
  created_at   TIMESTAMPTZ  NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS ix_etiquetas_impresas_biz ON etiquetas_impresas (business_id, created_at DESC);
