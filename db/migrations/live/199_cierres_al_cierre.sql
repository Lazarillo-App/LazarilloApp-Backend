-- 199: Cierres mensuales — los datos son vivos (Diego 15/12/2026: «pueden cambiar incluso a verlos
-- varios meses vencido»). Los números de cierres_mensuales se recalculan con los datos de hoy; lo único
-- fijo es el costo de receta de cada artículo al cerrar el mes (detalle.costoUnit). al_cierre guarda
-- cómo se vio el mes el día del cierre, solo para mostrar «cambió desde el cierre».
-- Idempotente: segura si corre más de una vez.

ALTER TABLE cierres_mensuales ADD COLUMN IF NOT EXISTS al_cierre JSONB;
