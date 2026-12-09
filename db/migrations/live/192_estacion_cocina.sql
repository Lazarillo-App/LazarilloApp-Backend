-- 192_estacion_cocina.sql
-- Estación Cocina (09/12/2026):
--  1. Seguimiento de tareas terminadas y marchadas/revisadas en la compu de cocina (aditivo sobre produccion_tareas).
--  2. Cola de impresión de etiquetas por negocio y sucursal (los cocineros envían desde el celular; la compu de cocina imprime sin interrupciones).

ALTER TABLE produccion_tareas ADD COLUMN IF NOT EXISTS marchada_at TIMESTAMPTZ NULL;
ALTER TABLE produccion_tareas ADD COLUMN IF NOT EXISTS marchada_por BIGINT NULL REFERENCES app_users(id) ON DELETE SET NULL;

CREATE TABLE IF NOT EXISTS etiquetas_cola (
  id BIGSERIAL PRIMARY KEY,
  business_id BIGINT NOT NULL REFERENCES app_businesses(id) ON DELETE CASCADE,
  branch_id BIGINT NULL,
  tipo TEXT NOT NULL DEFAULT 'produccion',
  tarea_id BIGINT NULL REFERENCES produccion_tareas(id) ON DELETE SET NULL,
  titulo TEXT NOT NULL,
  copias INT NOT NULL DEFAULT 1,
  etiqueta_json JSONB NOT NULL,
  datos JSONB NOT NULL DEFAULT '{}'::jsonb,
  estado TEXT NOT NULL DEFAULT 'pendiente' CHECK (estado IN ('pendiente', 'impresa', 'descartada')),
  solicitada_por BIGINT NULL REFERENCES app_users(id) ON DELETE SET NULL,
  solicitada_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  impresa_por BIGINT NULL REFERENCES app_users(id) ON DELETE SET NULL,
  impresa_at TIMESTAMPTZ NULL
);

CREATE INDEX IF NOT EXISTS idx_etiquetas_cola_biz_estado
  ON etiquetas_cola (business_id, COALESCE(branch_id, 0), estado, solicitada_at DESC);
