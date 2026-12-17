-- 205: Cronogramas · semana BORRADOR (Diego 17/12/2026). Una semana que Lazarillo precargó copiando la anterior
-- queda en estado 'borrador' hasta que una persona la toca o la confirma ('armada'). origen = semana copiada (AAAASS).
-- Idempotente.
ALTER TABLE rrhh_semanas ADD COLUMN IF NOT EXISTS estado TEXT NOT NULL DEFAULT 'armada';
ALTER TABLE rrhh_semanas ADD COLUMN IF NOT EXISTS origen INTEGER;
