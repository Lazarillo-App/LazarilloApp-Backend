-- 200: Reparto por mail de «Qué recomendar» (Diego 16/12/2026). Un solo reparto por sucursal
-- (negocio) para mozos, gerente y marketing. Los contactos no necesitan usuario en Lazarillo:
-- si ese mail después crea cuenta, queda unido solo (se cruza por mail al leer).
-- Se programa por sucursal: por defecto mensual, el día 1. Cada envío queda registrado.
-- Idempotente: segura si corre más de una vez.

CREATE TABLE IF NOT EXISTS reparto_contactos (
  id          SERIAL PRIMARY KEY,
  business_id INTEGER NOT NULL,
  nombre      TEXT,
  email       TEXT NOT NULL,
  rol         TEXT,                       -- mozos | gerente | marketing | otro
  activo      BOOLEAN NOT NULL DEFAULT TRUE,
  created_by  INTEGER,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE UNIQUE INDEX IF NOT EXISTS reparto_contactos_biz_email ON reparto_contactos (business_id, lower(email));

CREATE TABLE IF NOT EXISTS reparto_config (
  business_id INTEGER PRIMARY KEY,
  activo      BOOLEAN NOT NULL DEFAULT FALSE,
  frecuencia  TEXT NOT NULL DEFAULT 'mensual', -- mensual | quincenal | semanal
  dia         INTEGER NOT NULL DEFAULT 1,      -- mensual: día del mes (1–28); semanal: 1 = lunes … 7 = domingo
  updated_by  INTEGER,
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS reparto_envios (
  id           SERIAL PRIMARY KEY,
  business_id  INTEGER NOT NULL,
  enviado_at   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  prueba       BOOLEAN NOT NULL DEFAULT FALSE,
  destinatarios TEXT[] NOT NULL DEFAULT '{}',
  ok           INTEGER NOT NULL DEFAULT 0,
  fallidos     INTEGER NOT NULL DEFAULT 0,
  detalle      TEXT,
  user_id      INTEGER
);
CREATE INDEX IF NOT EXISTS reparto_envios_biz ON reparto_envios (business_id, enviado_at DESC);
