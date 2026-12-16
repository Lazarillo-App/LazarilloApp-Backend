-- 204: Qué recomendar (Diego 16/12/2026): tope propio para Recomendá (tope = Estrellas) y nombre editable
-- del rubro (útil al juntar dos: «Entradas y acompañamientos»). Idempotente.
ALTER TABLE recomendar_rubros ADD COLUMN IF NOT EXISTS tope_rec INTEGER;
ALTER TABLE recomendar_rubros ADD COLUMN IF NOT EXISTS titulo TEXT;
