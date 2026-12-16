-- 203: Juntar rubros en Qué recomendar (Diego 16/12/2026: «quiero juntar acompañamientos con entradas y
-- picoteo»). junto_a = el rubro con el que se compara y se muestra; NULL = va solo. Por sucursal. Idempotente.
ALTER TABLE recomendar_rubros ADD COLUMN IF NOT EXISTS junto_a TEXT;
