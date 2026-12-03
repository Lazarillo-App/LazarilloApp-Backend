-- 187: Mantenimiento · fotos (usuaria 03/12/2026: «que se le pueda subir imagen a la máquina, y por algún
-- reporte, falla, avería o mantenimiento se suba foto, que se guarde y al abrir su historial tener todo»).
--   · mant_equipos.foto_*       → la foto del equipo (su ficha y su tarjeta).
--   · mant_ordenes.foto_hecha_* → la foto o el certificado al cerrar una orden (el «después» de un arreglo o
--     el comprobante del service). La de la falla sigue en foto_url: quedan las dos.
ALTER TABLE mant_equipos ADD COLUMN IF NOT EXISTS foto_url TEXT;
ALTER TABLE mant_equipos ADD COLUMN IF NOT EXISTS foto_public_id TEXT;
ALTER TABLE mant_ordenes ADD COLUMN IF NOT EXISTS foto_hecha_url TEXT;
ALTER TABLE mant_ordenes ADD COLUMN IF NOT EXISTS foto_hecha_public_id TEXT;
