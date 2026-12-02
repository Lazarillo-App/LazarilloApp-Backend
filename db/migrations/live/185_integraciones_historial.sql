-- 185 · Historial hacia atrás de los POS conectados (usuaria 02/12/2026): al conectar se traen los últimos
-- 3 meses; después, cada noche, con lo que sobra del cupo, se sigue hacia atrás de a tramos hasta que el
-- sistema no tenga más datos. Una fila por conector y negocio con hasta dónde llegó. Idempotente.
CREATE TABLE IF NOT EXISTS integraciones_historial (
  source        TEXT         NOT NULL,            -- cucina | fudo | wona | …
  business_id   BIGINT       NOT NULL REFERENCES app_businesses(id) ON DELETE CASCADE,
  desde         DATE         NOT NULL,            -- lo más viejo ya traído
  completo      BOOLEAN      NOT NULL DEFAULT FALSE,
  vacios        INT          NOT NULL DEFAULT 0,  -- tramos seguidos sin datos (al llegar al tope, terminó)
  tramos_n      INT          NOT NULL DEFAULT 0,
  ultimo_error  TEXT,
  updated_at    TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  PRIMARY KEY (source, business_id)
);
