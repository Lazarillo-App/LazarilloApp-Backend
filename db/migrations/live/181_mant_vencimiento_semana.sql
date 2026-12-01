-- 181 · Mantenimiento con el método de «Tareas Operativas» de Diego (usuaria 01/12/2026):
--  - semana_mes (1–5): con frecuencia en meses o años, el mantenimiento cae en esa semana del mes
--    (la semana arranca el domingo), en el primer día permitido. NULL = mismo día del mes.
--  - mes_anio (1–12): con frecuencia en años, en ese mes. NULL = el mismo mes.
--  - Órdenes «vencida»: si una preventiva no se hizo y ya pasó la fecha del ciclo siguiente, queda
--    vencida sola («Vencimiento automático») y se crea la del ciclo que corresponde (no se acumulan).
-- Idempotente.
ALTER TABLE mant_planes ADD COLUMN IF NOT EXISTS semana_mes SMALLINT;
ALTER TABLE mant_planes ADD COLUMN IF NOT EXISTS mes_anio SMALLINT;
CREATE INDEX IF NOT EXISTS ix_mant_ordenes_fecha ON mant_ordenes (business_id, fecha);
