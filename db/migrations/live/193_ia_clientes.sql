-- 193_ia_clientes.sql
-- Integración de Inteligencia Artificial (Google Gemini, BYOK por cliente) con jerarquía
-- Organización -> Negocio -> Sucursal, topes diarios anti-mal-uso y registro de vista previa.
-- Migración estrictamente aditiva e idempotente.

CREATE TABLE IF NOT EXISTS ia_config (
  id                     SERIAL PRIMARY KEY,
  organization_id        INTEGER NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  business_id            INTEGER REFERENCES app_businesses(id) ON DELETE CASCADE,
  provider               TEXT NOT NULL DEFAULT 'gemini',
  api_key_enc            TEXT,
  api_key_ult4           TEXT,
  activa                 BOOLEAN NOT NULL DEFAULT TRUE,
  perfil                 TEXT NOT NULL DEFAULT 'basico',
  presupuesto_mensual_usd NUMERIC(8,2) NOT NULL DEFAULT 5.00,
  tope_tokens_dia        INTEGER NOT NULL DEFAULT 150000,
  tope_web_dia           INTEGER NOT NULL DEFAULT 15,
  tope_imagenes_dia      INTEGER NOT NULL DEFAULT 3,
  tope_facturas_dia      INTEGER NOT NULL DEFAULT 15,
  modelo_texto           TEXT,
  modelo_imagen          TEXT,
  updated_by             INTEGER REFERENCES app_users(id) ON DELETE SET NULL,
  created_at             TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at             TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE UNIQUE INDEX IF NOT EXISTS ia_config_org_unico_idx
  ON ia_config (organization_id)
  WHERE business_id IS NULL;

CREATE UNIQUE INDEX IF NOT EXISTS ia_config_biz_unico_idx
  ON ia_config (business_id)
  WHERE business_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS ia_limites_sucursal (
  id                SERIAL PRIMARY KEY,
  business_id       INTEGER NOT NULL REFERENCES app_businesses(id) ON DELETE CASCADE,
  branch_id         INTEGER REFERENCES app_branches(id) ON DELETE CASCADE,
  activa            BOOLEAN NOT NULL DEFAULT TRUE,
  tope_tokens_dia   INTEGER,
  tope_web_dia      INTEGER,
  tope_imagenes_dia INTEGER,
  tope_facturas_dia INTEGER,
  updated_by        INTEGER REFERENCES app_users(id) ON DELETE SET NULL,
  updated_at        TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE UNIQUE INDEX IF NOT EXISTS ia_lim_suc_principal_idx
  ON ia_limites_sucursal (business_id)
  WHERE branch_id IS NULL;

CREATE UNIQUE INDEX IF NOT EXISTS ia_lim_suc_branch_idx
  ON ia_limites_sucursal (business_id, branch_id)
  WHERE branch_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS ia_uso_diario (
  id                 BIGSERIAL PRIMARY KEY,
  fecha              DATE NOT NULL,
  organization_id    INTEGER NOT NULL,
  business_id        INTEGER NOT NULL,
  branch_key         INTEGER NOT NULL DEFAULT 0, -- 0 = Principal, >0 = app_branches.id
  funcion            TEXT NOT NULL,              -- web_precios | mejorar_imagen | leer_factura
  es_preview         BOOLEAN NOT NULL DEFAULT FALSE,
  llamadas           INTEGER NOT NULL DEFAULT 0,
  tokens_in          BIGINT NOT NULL DEFAULT 0,
  tokens_out         BIGINT NOT NULL DEFAULT 0,
  costo_estimado_usd NUMERIC(10,6) NOT NULL DEFAULT 0,
  updated_at         TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (fecha, business_id, branch_key, funcion, es_preview)
);

CREATE INDEX IF NOT EXISTS ia_uso_diario_biz_fecha_idx
  ON ia_uso_diario (business_id, fecha DESC);

CREATE INDEX IF NOT EXISTS ia_uso_diario_org_fecha_idx
  ON ia_uso_diario (organization_id, fecha DESC);

CREATE TABLE IF NOT EXISTS ia_uso_logs (
  id                 BIGSERIAL PRIMARY KEY,
  created_at         TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  fecha              DATE NOT NULL,
  organization_id    INTEGER NOT NULL,
  business_id        INTEGER NOT NULL,
  branch_id          INTEGER,
  user_id            INTEGER,
  funcion            TEXT NOT NULL,
  modelo             TEXT,
  es_preview         BOOLEAN NOT NULL DEFAULT FALSE,
  ok                 BOOLEAN NOT NULL DEFAULT TRUE,
  error_code         TEXT,
  tokens_in          INTEGER NOT NULL DEFAULT 0,
  tokens_out         INTEGER NOT NULL DEFAULT 0,
  costo_estimado_usd NUMERIC(10,6) NOT NULL DEFAULT 0,
  meta               JSONB NOT NULL DEFAULT '{}'::jsonb
);

CREATE INDEX IF NOT EXISTS ia_uso_logs_biz_fecha_idx
  ON ia_uso_logs (business_id, created_at DESC);

CREATE INDEX IF NOT EXISTS ia_uso_logs_preview_idx
  ON ia_uso_logs (business_id, funcion, es_preview)
  WHERE ok = TRUE;
