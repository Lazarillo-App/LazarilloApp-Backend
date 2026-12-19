-- 213: Cronogramas · cerrar por turno (Diego 19/12/2026). Un día «cerrado» puede cerrar solo algunos turnos
-- (ids de rrhh_turnos). NULL o vacío = cierra el día entero. La proyección de ventas descuenta lo que suele
-- vender esa franja (services/feriadosService.js › conCierres). Idempotente.
ALTER TABLE rrhh_fechas ADD COLUMN IF NOT EXISTS turnos INTEGER[];
