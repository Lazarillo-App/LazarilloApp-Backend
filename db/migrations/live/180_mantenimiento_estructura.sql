-- 180 · Mantenimiento con la estructura de «Tareas Operativas» de Diego (usuaria 01/12/2026):
--  - Equipos: alias y rubro a gusto (categoria: Maquinarias, Equipos de frío, Punto de venta…). El «tipo»
--    fijo (heladera, freidora…) sigue: define qué registros rápidos se ofrecen.
--  - Mantenimientos y órdenes: responsable por PUESTO (subrol de Staff, p. ej. «Mantenimiento general»),
--    además de por persona. La orden la puede hacer cualquiera con ese puesto.
--  - La frecuencia en años no necesita columna (unidad = 'anios').
-- Idempotente.
ALTER TABLE mant_equipos ADD COLUMN IF NOT EXISTS alias TEXT;
ALTER TABLE mant_equipos ADD COLUMN IF NOT EXISTS categoria TEXT;
ALTER TABLE mant_planes ADD COLUMN IF NOT EXISTS responsable_puesto_id BIGINT;
ALTER TABLE mant_ordenes ADD COLUMN IF NOT EXISTS responsable_puesto_id BIGINT;
