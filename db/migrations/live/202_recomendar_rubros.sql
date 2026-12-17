-- 202: Qué recomendar por rubro/tipo y por sucursal (Diego 16/12/2026): cuántos platos salen por grupo
-- (tope, con − / +) y si el rubro se recomienda o no (sale en el mail y lo ven los mozos). Sin fila =
-- se recomienda con el tope por defecto. Idempotente.
CREATE TABLE IF NOT EXISTS recomendar_rubros (
  business_id INTEGER NOT NULL,
  rubro       TEXT NOT NULL,
  tope        INTEGER,
  activo      BOOLEAN NOT NULL DEFAULT TRUE,
  updated_by  INTEGER,
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (business_id, rubro)
);
