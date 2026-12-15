-- 196: Producción · soporte para programar Artículos con receta (eventos / producciones puntuales).
-- Permite programar un artículo de carta que ya tiene receta (ej. Pan Bao x 80 para un evento)
-- sin crear elaborados falsos ni alterar la receta del artículo, y marcar tareas como puntuales
-- de evento (es_evento / evento_nombre) para que «Repetir semana anterior» no las copie solas.
-- Idempotente: segura si corre más de una vez.

ALTER TABLE produccion_tareas ADD COLUMN IF NOT EXISTS articulo_id BIGINT;
ALTER TABLE produccion_tareas ADD COLUMN IF NOT EXISTS es_evento BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE produccion_tareas ADD COLUMN IF NOT EXISTS evento_nombre TEXT;

CREATE INDEX IF NOT EXISTS ix_produccion_tareas_articulo
  ON produccion_tareas (business_id, articulo_id)
  WHERE articulo_id IS NOT NULL AND deleted_at IS NULL;
