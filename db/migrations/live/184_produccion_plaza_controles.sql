-- 184 · Producción (usuaria 02/12/2026): el cocinero marca su plaza como completa (todo lo del mise en
-- place está ok) al empezar o al terminar el turno. Queda registrado con quién, cuándo, en qué turno y lo
-- que faltaba (si algo no estaba). Se ve en su reporte y el jefe lo ve por persona. Idempotente.
CREATE TABLE IF NOT EXISTS produccion_plaza_controles (
  id           BIGSERIAL PRIMARY KEY,
  business_id  BIGINT       NOT NULL REFERENCES app_businesses(id) ON DELETE CASCADE,
  branch_id    BIGINT,
  plaza_id     INT          NOT NULL,
  fecha        DATE         NOT NULL,
  turno_id     BIGINT,
  momento      TEXT         NOT NULL,            -- inicio | fin
  completa     BOOLEAN      NOT NULL DEFAULT TRUE,
  faltantes    JSONB        NOT NULL DEFAULT '[]'::jsonb,   -- nombres de lo que no estaba
  items        INT          NOT NULL DEFAULT 0,             -- cuántos tenía el mise en place
  nota         TEXT,
  user_id      BIGINT,
  created_at   TIMESTAMPTZ  NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS ix_plaza_controles_biz ON produccion_plaza_controles (business_id, fecha DESC);
CREATE INDEX IF NOT EXISTS ix_plaza_controles_user ON produccion_plaza_controles (business_id, user_id, fecha DESC);
