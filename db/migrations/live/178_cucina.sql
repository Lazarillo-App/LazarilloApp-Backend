-- 178: conexión con Cucina (cucinago.cloud, usuaria 01/12/2026). POS gastronómico con API REST oficial
-- (https://cucinago.ar/api, header x-api-key). El cliente carga en Configuración › Conexiones su API Key de
-- Empresa (o de Sucursal) y elige qué sucursal de Cucina va a este negocio. SOLO lectura: nada sale de
-- Lazarillo hacia Cucina (la API tiene órdenes y movimientos de stock, que no se usan).
-- Límite de Cucina: 50 consultas por día por empresa → se cuentan acá (consultas_dia / consultas_n).
-- Ver services/cucinaService.js. Idempotente.

CREATE TABLE IF NOT EXISTS integraciones_cucina (
  business_id        integer     PRIMARY KEY REFERENCES public.app_businesses(id) ON DELETE CASCADE,
  branch_id          bigint,                 -- sucursal de Lazarillo a la que van las ventas (null = principal)
  api_key            text        NOT NULL,   -- cifrada
  id_sucursal        integer     NOT NULL,   -- sucursal de Cucina
  sucursal_nombre    text,
  traer              jsonb       NOT NULL DEFAULT '{"ventas":true,"articulos":true}'::jsonb,
  conectado_por      integer,
  conectado_at       timestamptz NOT NULL DEFAULT now(),
  ventas_hasta       date,                   -- último día traído completo
  consultas_dia      date,                   -- día (Argentina) del contador de consultas
  consultas_n        integer     NOT NULL DEFAULT 0,
  ultimo_sync_at     timestamptz,
  ultimo_sync_error  text,
  ultimo_resumen     jsonb,
  updated_at         timestamptz NOT NULL DEFAULT now()
);

-- Productos de la carta de Cucina (y los vendidos que ya no están en la carta), con su artículo en Lazarillo.
CREATE TABLE IF NOT EXISTS cucina_productos (
  business_id  integer       NOT NULL REFERENCES public.app_businesses(id) ON DELETE CASCADE,
  codigo       text          NOT NULL,
  nombre       text,
  familia      text,
  subfamilia   text,
  precio       numeric(14,2),
  costo        numeric(14,2),
  disponible   boolean,
  en_carta     boolean       NOT NULL DEFAULT false,
  articulo_id  integer,
  visto_at     timestamptz   NOT NULL DEFAULT now(),
  PRIMARY KEY (business_id, codigo)
);

-- Ventas por día y producto, tal como salen de Cucina. Se vuelcan a sales_daily_items (source 'cucina').
CREATE TABLE IF NOT EXISTS cucina_ventas_dia (
  business_id  integer       NOT NULL REFERENCES public.app_businesses(id) ON DELETE CASCADE,
  day          date          NOT NULL,
  codigo       text          NOT NULL,
  qty          numeric(14,3) NOT NULL DEFAULT 0,
  amount       numeric(14,2) NOT NULL DEFAULT 0,
  costo        numeric(14,2),
  traida_at    timestamptz   NOT NULL DEFAULT now(),
  PRIMARY KEY (business_id, day, codigo)
);
