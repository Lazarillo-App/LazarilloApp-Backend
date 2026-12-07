-- 190: conexión con Waitry (apidoc.waitry.net, 07/12/2026). POS gastronómico con API REST oficial
-- (https://api.waitry.net/1/ en producción y https://api.waitry.net/dev/ en sandbox).
-- Autenticación: partner client_id + client_secret (env WAITRY_CLIENT_ID / WAITRY_CLIENT_SECRET o por negocio)
-- + usuario con perfil «interface» y contraseña del cliente (POST /user/login/login → bearer token válido 14 días).
-- SOLO lectura: nunca llama endpoints de escritura (setLayout, update, cancelexternal, etc.).
-- Trae órdenes con detalle de ítems y comensales (POST /analytics/analytics/getordersdetails/) y las vuelca a
-- gestion_ventas, maxi_articles (origen 'waitry', articulo_id = 600000000 + itemId) y sales_daily_items (source 'waitry').
-- Ver services/waitryService.js. Idempotente.

CREATE TABLE IF NOT EXISTS integraciones_waitry (
  business_id        integer     PRIMARY KEY REFERENCES public.app_businesses(id) ON DELETE CASCADE,
  branch_id          bigint,                 -- sucursal de Lazarillo a la que van las ventas (null = principal)
  ambiente           text        NOT NULL DEFAULT 'prod', -- 'prod' | 'sandbox'
  usuario            text        NOT NULL,   -- usuario Waitry (perfil interface)
  password           text        NOT NULL,   -- cifrada
  client_id          text,                   -- opcional por negocio (cifrado); si es NULL usa env WAITRY_CLIENT_ID
  client_secret      text,                   -- opcional por negocio (cifrado); si es NULL usa env WAITRY_CLIENT_SECRET
  access_token       text,                   -- token bearer cifrado (dura 14 días, se renueva solo)
  token_expira_at    timestamptz,
  place_id           integer     NOT NULL,   -- local de Waitry (Place.placeId)
  place_nombre       text,
  traer              jsonb       NOT NULL DEFAULT '{"ventas":true,"articulos":true}'::jsonb,
  conectado_por      integer,
  conectado_at       timestamptz NOT NULL DEFAULT now(),
  ventas_hasta       date,                   -- último día traído completo
  ultimo_sync_at     timestamptz,
  ultimo_sync_error  text,
  ultimo_resumen     jsonb,
  updated_at         timestamptz NOT NULL DEFAULT now()
);

-- Artículos vistos en las órdenes de Waitry, mapeados a maxi_articles (articulo_id = 600000000 + item_id).
CREATE TABLE IF NOT EXISTS waitry_productos (
  business_id     integer       NOT NULL REFERENCES public.app_businesses(id) ON DELETE CASCADE,
  item_id         integer       NOT NULL,
  codigo_externo  text,
  nombre          text,
  precio          numeric(14,2),
  articulo_id     integer,
  visto_at        timestamptz   NOT NULL DEFAULT now(),
  PRIMARY KEY (business_id, item_id)
);

-- Ventas por día y artículo tal como salen de Waitry. Se vuelcan a sales_daily_items (source 'waitry').
CREATE TABLE IF NOT EXISTS waitry_ventas_dia (
  business_id  integer       NOT NULL REFERENCES public.app_businesses(id) ON DELETE CASCADE,
  day          date          NOT NULL,
  item_id      integer       NOT NULL,
  qty          numeric(14,3) NOT NULL DEFAULT 0,
  amount       numeric(14,2) NOT NULL DEFAULT 0,
  traida_at    timestamptz   NOT NULL DEFAULT now(),
  PRIMARY KEY (business_id, day, item_id)
);

-- Resumen de órdenes de Waitry (canal, mesa, cubiertos, cliente/comensal) para auditoría y Clientes.
CREATE TABLE IF NOT EXISTS waitry_ordenes (
  business_id       integer       NOT NULL REFERENCES public.app_businesses(id) ON DELETE CASCADE,
  order_id          bigint        NOT NULL,
  day               date          NOT NULL,
  hora              text,
  canal             text,
  mesa              text,
  total             numeric(14,2) NOT NULL DEFAULT 0,
  descuento         numeric(14,2) NOT NULL DEFAULT 0,
  cubiertos         integer       NOT NULL DEFAULT 0,
  pagado            boolean       NOT NULL DEFAULT false,
  pago_electronico  boolean       NOT NULL DEFAULT false,
  medio_pago        text,
  cliente_nombre    text,
  cliente_email     text,
  cliente_telefono  text,
  traida_at         timestamptz   NOT NULL DEFAULT now(),
  PRIMARY KEY (business_id, order_id)
);

CREATE INDEX IF NOT EXISTS idx_waitry_ordenes_biz_day ON waitry_ordenes (business_id, day);
