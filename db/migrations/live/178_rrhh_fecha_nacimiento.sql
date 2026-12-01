-- 178 · RRHH: fecha de nacimiento del empleado (Diego 30/11/2026, idea de Martín).
-- La usa «Hoy en tu negocio» para la noticia «Hoy cumple años X» (área Equipo). Opcional. Idempotente.
ALTER TABLE rrhh_empleados ADD COLUMN IF NOT EXISTS fecha_nacimiento DATE;
