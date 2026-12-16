-- 201: Platos que el dueño saca de «Qué recomendar» (Diego 16/12/2026: «poder yo decir este no y entra el
-- que sigue»). Por sucursal. El plato sigue en la matriz, pero no aparece en Estrellas ni en Recomendá (ni
-- en el mail del reparto) y entra el que sigue. Idempotente.
CREATE TABLE IF NOT EXISTS recomendar_excluidos (
  business_id INTEGER NOT NULL,
  article_id  INTEGER NOT NULL,
  user_id     INTEGER,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (business_id, article_id)
);
