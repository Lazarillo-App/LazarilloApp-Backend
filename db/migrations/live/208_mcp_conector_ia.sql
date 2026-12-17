-- 208_mcp_conector_ia.sql
-- Conector de IA (MCP) · Etapa 1 (#243):
--   1) Permiso «Conectar IA» por usuario y negocio (el dueño lo tiene por defecto;
--      puede otorgarlo o revocarlo a cualquier integrante).
--   2) Conexiones/tokens personales de solo lectura para conectar Claude (y luego ChatGPT/Gemini)
--      al servidor MCP de Lazarillo, con historial de uso y revocación inmediata.

CREATE TABLE IF NOT EXISTS mcp_permisos_usuario (
  business_id BIGINT NOT NULL REFERENCES app_businesses(id) ON DELETE CASCADE,
  user_id     BIGINT NOT NULL REFERENCES app_users(id) ON DELETE CASCADE,
  habilitado  BOOLEAN NOT NULL,
  updated_by  BIGINT REFERENCES app_users(id) ON DELETE SET NULL,
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (business_id, user_id)
);

CREATE INDEX IF NOT EXISTS idx_mcp_permisos_user
  ON mcp_permisos_usuario (user_id, business_id);

CREATE TABLE IF NOT EXISTS mcp_conexiones (
  id           BIGSERIAL PRIMARY KEY,
  user_id      BIGINT NOT NULL REFERENCES app_users(id) ON DELETE CASCADE,
  business_id  BIGINT NOT NULL REFERENCES app_businesses(id) ON DELETE CASCADE,
  nombre       TEXT NOT NULL,
  cliente      TEXT NOT NULL DEFAULT 'claude',
  token_hash   TEXT NOT NULL UNIQUE,
  token_prefix TEXT NOT NULL,
  created_by   BIGINT REFERENCES app_users(id) ON DELETE SET NULL,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  last_used_at TIMESTAMPTZ,
  revoked_at   TIMESTAMPTZ,
  revoked_by   BIGINT REFERENCES app_users(id) ON DELETE SET NULL
);

CREATE INDEX IF NOT EXISTS idx_mcp_conexiones_biz
  ON mcp_conexiones (business_id, revoked_at);

CREATE INDEX IF NOT EXISTS idx_mcp_conexiones_user
  ON mcp_conexiones (user_id, revoked_at);
