-- 212_mcp_etapa2_oauth_vistas.sql
-- Conector de IA (MCP) · Etapa 2 (#244):
--   1) OAuth 2.0 / 2.1 estándar de MCP (Dynamic Client Registration RFC 7591, PKCE S256,
--      authorization codes de un solo uso y refresh tokens con rotación en mcp_conexiones).
--   2) Esquema dedicado `mcp_ro` con vistas de SOLO LECTURA filtradas por
--      current_setting('lazarillo.mcp_business_id', true)::bigint y las capacidades
--      efectivas del usuario (can_see_money, can_see_ventas, can_see_compras,
--      can_see_resultados, can_see_rrhh, can_see_recetas).
--   3) Rol de Postgres de solo lectura `lazarillo_mcp_ro` sin acceso al esquema `public`
--      (solo USAGE + SELECT en `mcp_ro`), cuando el usuario de BD tiene permiso CREATEROLE.
--   4) Índices de soporte para que las consultas del conector MCP no hagan seq scans grandes.
-- Idempotente (puede correr en cada arranque sin romper nada).

-- ============================================================================
-- 1) OAuth 2.0 MCP (clientes dinámicos, códigos efímeros y columnas en mcp_conexiones)
-- ============================================================================
CREATE TABLE IF NOT EXISTS mcp_oauth_clients (
  client_id     TEXT PRIMARY KEY,
  client_secret_hash TEXT,
  client_name   TEXT NOT NULL DEFAULT 'Cliente MCP',
  redirect_uris TEXT[] NOT NULL DEFAULT '{}',
  grant_types   TEXT[] NOT NULL DEFAULT ARRAY['authorization_code', 'refresh_token'],
  scope         TEXT NOT NULL DEFAULT 'mcp:read offline_access',
  created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS mcp_oauth_codes (
  code_hash             TEXT PRIMARY KEY,
  client_id             TEXT NOT NULL REFERENCES mcp_oauth_clients(client_id) ON DELETE CASCADE,
  user_id               BIGINT NOT NULL REFERENCES app_users(id) ON DELETE CASCADE,
  business_id           BIGINT NOT NULL REFERENCES app_businesses(id) ON DELETE CASCADE,
  redirect_uri          TEXT NOT NULL,
  scope                 TEXT NOT NULL DEFAULT 'mcp:read offline_access',
  code_challenge        TEXT NOT NULL,
  code_challenge_method TEXT NOT NULL DEFAULT 'S256',
  expires_at            TIMESTAMPTZ NOT NULL,
  used_at               TIMESTAMPTZ,
  created_at            TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_mcp_oauth_codes_exp
  ON mcp_oauth_codes (expires_at);

ALTER TABLE mcp_conexiones
  ADD COLUMN IF NOT EXISTS auth_type TEXT NOT NULL DEFAULT 'token',
  ADD COLUMN IF NOT EXISTS oauth_client_id TEXT,
  ADD COLUMN IF NOT EXISTS scope TEXT,
  ADD COLUMN IF NOT EXISTS access_expires_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS refresh_token_hash TEXT,
  ADD COLUMN IF NOT EXISTS refresh_expires_at TIMESTAMPTZ;

CREATE UNIQUE INDEX IF NOT EXISTS idx_mcp_conexiones_refresh_hash
  ON mcp_conexiones (refresh_token_hash)
  WHERE refresh_token_hash IS NOT NULL;

-- ============================================================================
-- 2) Índices de soporte para consultas MCP (EXPLAIN ANALYZE)
-- ============================================================================
CREATE INDEX IF NOT EXISTS idx_sales_daily_items_biz_day
  ON sales_daily_items (business_id, day);

CREATE INDEX IF NOT EXISTS idx_recetas_biz_art_active
  ON recetas (business_id, article_id)
  WHERE active = true;

-- ============================================================================
-- 3) Esquema dedicado `mcp_ro` con vistas seguras (RLS lógico por GUCs de sesión)
--    Cada consulta libre corre dentro de BEGIN READ ONLY con SET LOCAL:
--      lazarillo.mcp_business_id          (bigint del negocio autorizado)
--      lazarillo.mcp_articles_business_id (bigint del negocio principal de artículos/recetas)
--      lazarillo.mcp_organization_id      (bigint o vacío)
--      lazarillo.mcp_can_see_money        ('1' | '0')
--      lazarillo.mcp_can_see_ventas       ('1' | '0')
--      lazarillo.mcp_can_see_recetas      ('1' | '0')
--      lazarillo.mcp_can_see_compras      ('1' | '0')
--      lazarillo.mcp_can_see_resultados   ('1' | '0')
--      lazarillo.mcp_can_see_rrhh         ('1' | '0')
--    Si la variable de sesión no está seteada, las vistas devuelven 0 filas (fail-closed).
-- ============================================================================
CREATE SCHEMA IF NOT EXISTS mcp_ro;

CREATE OR REPLACE VIEW mcp_ro.v_sucursales AS
SELECT b.id AS sucursal_id,
       b.name AS nombre
  FROM public.app_branches b
 WHERE b.business_id = NULLIF(current_setting('lazarillo.mcp_business_id', true), '')::bigint;

CREATE OR REPLACE VIEW mcp_ro.v_articulos AS
SELECT ma.articulo_id,
       COALESCE(NULLIF(TRIM(ma.raw->>'codigo'), ''), ma.articulo_id::text) AS codigo_pos,
       ma.nombre,
       COALESCE(NULLIF(TRIM(ma.subrubro), ''), 'Sin rubro') AS rubro,
       COALESCE(NULLIF(TRIM(ma.categoria), ''), 'Sin subrubro') AS subrubro,
       CASE WHEN current_setting('lazarillo.mcp_can_see_money', true) = '1'
            THEN ma.precio ELSE NULL END AS precio_lista,
       CASE WHEN current_setting('lazarillo.mcp_can_see_money', true) = '1'
            THEN ma.costo ELSE NULL END AS costo_pos,
       COALESCE(ma.is_active, true) AS activo
  FROM public.maxi_articles ma
 WHERE current_setting('lazarillo.mcp_can_see_recetas', true) = '1'
   AND ma.business_id = NULLIF(current_setting('lazarillo.mcp_articles_business_id', true), '')::bigint;

CREATE OR REPLACE VIEW mcp_ro.v_recetas AS
SELECT r.id AS receta_id,
       r.article_id AS articulo_id,
       r.nombre,
       r.porciones,
       CASE WHEN current_setting('lazarillo.mcp_can_see_money', true) = '1'
            THEN r.costo_total ELSE NULL END AS costo_total,
       CASE WHEN current_setting('lazarillo.mcp_can_see_money', true) = '1'
            THEN (CASE WHEN COALESCE(r.porciones, 1) > 1 THEN r.costo_total / r.porciones ELSE r.costo_total END)
            ELSE NULL END AS costo_unitario,
       CASE WHEN current_setting('lazarillo.mcp_can_see_money', true) = '1'
            THEN r.porcentaje_venta ELSE NULL END AS objetivo_food_cost_pct
  FROM public.recetas r
 WHERE current_setting('lazarillo.mcp_can_see_recetas', true) = '1'
   AND r.active = true
   AND r.business_id = NULLIF(current_setting('lazarillo.mcp_articles_business_id', true), '')::bigint;

CREATE OR REPLACE VIEW mcp_ro.v_receta_ingredientes AS
SELECT r.id AS receta_id,
       r.article_id AS articulo_id,
       r.nombre AS receta_nombre,
       COALESCE(i.nombre, NULLIF(TRIM(ri.nombre_insumo_maxi), ''), 'Ingrediente') AS ingrediente,
       ri.cantidad,
       COALESCE(ri.unidad, 'u') AS unidad,
       CASE WHEN current_setting('lazarillo.mcp_can_see_money', true) = '1'
            THEN ri.costo_unitario ELSE NULL END AS costo_unitario,
       CASE WHEN current_setting('lazarillo.mcp_can_see_money', true) = '1'
            THEN (ri.cantidad * ri.costo_unitario) ELSE NULL END AS costo_renglon
  FROM public.receta_items ri
  JOIN public.recetas r ON r.id = ri.receta_id
  LEFT JOIN public.insumos i ON i.id = ri.insumo_id
 WHERE current_setting('lazarillo.mcp_can_see_recetas', true) = '1'
   AND r.active = true
   AND r.business_id = NULLIF(current_setting('lazarillo.mcp_articles_business_id', true), '')::bigint;

CREATE OR REPLACE VIEW mcp_ro.v_ventas_articulos AS
SELECT s.day AS fecha,
       s.article_id AS articulo_id,
       COALESCE(NULLIF(TRIM(ma.nombre), ''), s.article_name, 'Artículo ' || s.article_id) AS articulo,
       COALESCE(NULLIF(TRIM(ma.subrubro), ''), 'Sin rubro') AS rubro,
       COALESCE(NULLIF(TRIM(ma.categoria), ''), 'Sin subrubro') AS subrubro,
       s.qty AS unidades,
       CASE WHEN current_setting('lazarillo.mcp_can_see_money', true) = '1'
            THEN s.amount ELSE NULL END AS venta_total
  FROM public.sales_daily_items s
  LEFT JOIN public.maxi_articles ma
         ON ma.business_id = NULLIF(current_setting('lazarillo.mcp_articles_business_id', true), '')::bigint
        AND ma.articulo_id = s.article_id
 WHERE (current_setting('lazarillo.mcp_can_see_ventas', true) = '1'
        OR current_setting('lazarillo.mcp_can_see_recetas', true) = '1')
   AND s.business_id = NULLIF(current_setting('lazarillo.mcp_business_id', true), '')::bigint;

CREATE OR REPLACE VIEW mcp_ro.v_compras AS
SELECT pi.fecha,
       split_part(COALESCE(pu.factura_key, ''), '~', 1) AS comprobante,
       COALESCE(NULLIF(TRIM(sup.nombre), ''), NULLIF(TRIM(sup.razon_social), ''), 'Proveedor #' || COALESCE(pu.proveedor_id::text, '?')) AS proveedor,
       COALESCE(i.nombre, NULLIF(TRIM(pi.referencia), ''), 'Insumo') AS insumo,
       i.unidad_med AS unidad,
       pi.cantidad,
       pi.precio AS precio_unitario,
       pi.precio_total AS neto_total,
       (COALESCE(pi.precio_total, 0) + COALESCE(pi.iva_total_item, 0) + COALESCE(pi.imp_int_total, 0)) AS total_con_impuestos
  FROM public.purchase_items pi
  LEFT JOIN public.purchases pu
         ON pu.id = pi.purchase_id AND pu.business_id = pi.business_id
  LEFT JOIN public.suppliers sup
         ON sup.business_id = pu.business_id AND sup.id = pu.proveedor_id
  LEFT JOIN public.insumos i
         ON i.id = pi.insumo_id
 WHERE current_setting('lazarillo.mcp_can_see_compras', true) = '1'
   AND current_setting('lazarillo.mcp_can_see_money', true) = '1'
   AND pi.business_id = NULLIF(current_setting('lazarillo.mcp_business_id', true), '')::bigint;

-- Vistas que dependen de tablas del Panel de Gestión (si existen en la instancia):
DO $$
BEGIN
  IF to_regclass('public.gestion_ventas') IS NOT NULL THEN
    EXECUTE $v$
      CREATE OR REPLACE VIEW mcp_ro.v_ventas_diarias AS
      SELECT v.fecha::date AS fecha,
             v.branch_id AS sucursal_id,
             COALESCE(b.name, 'Principal') AS sucursal,
             COALESCE(v."importeManual", v.importe) AS venta_total,
             CASE WHEN v.cub ~ '^\s*\d+(\.\d+)?\s*$' THEN TRIM(v.cub)::numeric ELSE 0 END AS cubiertos
        FROM public.gestion_ventas v
        LEFT JOIN public.app_branches b ON b.id = v.branch_id
       WHERE current_setting('lazarillo.mcp_can_see_ventas', true) = '1'
         AND current_setting('lazarillo.mcp_can_see_money', true) = '1'
         AND v.business_id = NULLIF(current_setting('lazarillo.mcp_business_id', true), '')::bigint;
    $v$;
  END IF;

  IF to_regclass('public.gestion_v_compras_distribuidas') IS NOT NULL
     AND to_regclass('public.gestion_conceptos_caja') IS NOT NULL
     AND to_regclass('public.gestion_rubros_concepto_caja') IS NOT NULL THEN
    EXECUTE $v$
      CREATE OR REPLACE VIEW mcp_ro.v_gastos AS
      SELECT COALESCE(c."fechaManual", c.fecha)::date AS fecha,
             c.branch_id AS sucursal_id,
             COALESCE(b.name, 'Principal') AS sucursal,
             COALESCE(rc.codigo, '__sin_rubro') AS rubro_codigo,
             COALESCE(rc.nombre, 'Sin rubro') AS rubro,
             COALESCE(cc.codigo, '__sin_concepto') AS concepto_codigo,
             COALESCE(cc.nombre, NULLIF(TRIM(c.concepto), ''), 'Sin concepto') AS concepto,
             COALESCE(NULLIF(TRIM(c.proveedor), ''), 'Sin proveedor') AS proveedor,
             c.comprobante,
             COALESCE(c."importeManual", c.importe) AS importe,
             COALESCE(c."observacManual", c.observac) AS observacion
        FROM public.gestion_v_compras_distribuidas c
        LEFT JOIN public.app_branches b ON b.id = c.branch_id
        LEFT JOIN public.gestion_conceptos_caja cc
               ON cc.organization_id = NULLIF(current_setting('lazarillo.mcp_organization_id', true), '')::bigint
              AND COALESCE(c."conceptoCodigoManual", c."conceptoCodigo") = cc.codigo
        LEFT JOIN public.gestion_rubros_concepto_caja rc
               ON rc.organization_id = NULLIF(current_setting('lazarillo.mcp_organization_id', true), '')::bigint
              AND cc."codRga" = rc.codigo
       WHERE current_setting('lazarillo.mcp_can_see_resultados', true) = '1'
         AND current_setting('lazarillo.mcp_can_see_money', true) = '1'
         AND c.business_id = NULLIF(current_setting('lazarillo.mcp_business_id', true), '')::bigint
         AND COALESCE(c."importeManual", c.importe) IS NOT NULL
         AND COALESCE(c."importeManual", c.importe) <> 0
         AND (
           current_setting('lazarillo.mcp_can_see_rrhh', true) = '1'
           OR (
             COALESCE(rc.codigo, '') <> '3'
             AND COALESCE(rc.nombre, '') !~* '(gastos?\s+en\s+personal|sueldos?|rr\.?hh\.?|recursos\s+humanos|salarios?|jornales?)'
             AND COALESCE(cc.nombre, '') !~* '(sueldos?|salarios?|jornales?|aguinaldo|cargas\s+sociales|adelanto\s+de\s+sueldo)'
           )
         );
    $v$;
  END IF;
END $$;

-- ============================================================================
-- 4) Rol de Postgres de solo lectura `lazarillo_mcp_ro` (si el usuario tiene permiso)
--    Sin ningún permiso en `public`, solo SELECT en `mcp_ro`.
--    Al usar SET LOCAL ROLE lazarillo_mcp_ro dentro de BEGIN READ ONLY, Postgres
--    garantiza a nivel de motor que la consulta NUNCA pueda leer tablas crudas
--    ni ejecutar escrituras.
-- ============================================================================
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'lazarillo_mcp_ro') THEN
    CREATE ROLE lazarillo_mcp_ro NOLOGIN NOINHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION;
  END IF;
  REVOKE ALL ON SCHEMA public FROM lazarillo_mcp_ro;
  REVOKE ALL ON ALL TABLES IN SCHEMA public FROM lazarillo_mcp_ro;
  GRANT USAGE ON SCHEMA mcp_ro TO lazarillo_mcp_ro;
  GRANT SELECT ON ALL TABLES IN SCHEMA mcp_ro TO lazarillo_mcp_ro;
  EXECUTE format('GRANT lazarillo_mcp_ro TO %I', current_user);
EXCEPTION
  WHEN insufficient_privilege THEN
    RAISE NOTICE '[mcp] sin permiso CREATEROLE para crear lazarillo_mcp_ro; usando barrera de vistas + transacción READ ONLY + validador SQL.';
END $$;
