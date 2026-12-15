-- 197: Cierres mensuales (Diego 15/12/2026, pendiente #229).
-- Foto de cada mes cerrado, por negocio y sucursal: lo que mostraba la app ese mes no puede
-- cambiar después porque se corrigió una compra o porque subió el costo de una receta.
--   · food cost por compras del KPI General (el mismo que se configura en Artículos) y de cada sub-KPI;
--   · food cost TEÓRICO (el mix: unidades vendidas × costo de la receta EN ESE MES) — es el único
--     número que no se puede reconstruir después, porque las recetas solo guardan el costo de hoy;
--   · ventas, tickets y cubiertos del Balance y el gasto de cada rubro (personal = rubro 3).
-- sucursal: 'todas', 'principal' (sin sucursal) o el id de la sucursal.
-- origen: 'cierre' (grabado el mes siguiente) o 'relleno' (reconstruido hacia atrás: sin teórico).
-- Idempotente: segura si corre más de una vez.

CREATE TABLE IF NOT EXISTS cierres_mensuales (
  id             BIGSERIAL PRIMARY KEY,
  business_id    BIGINT NOT NULL,
  sucursal       TEXT   NOT NULL DEFAULT 'todas',
  mes            DATE   NOT NULL,              -- primer día del mes
  origen         TEXT   NOT NULL DEFAULT 'cierre',
  ventas         NUMERIC,                      -- Balance (gestion_ventas)
  tickets        INTEGER,
  cubiertos      INTEGER,
  gastos         NUMERIC,
  rubros         JSONB  NOT NULL DEFAULT '[]', -- [{codigo, rubro, total}]
  personal       NUMERIC,                      -- rubro 3 «Gastos en personal»
  personal_pct   NUMERIC,
  mercaderias    NUMERIC,                      -- rubro 1
  fc_ventas      NUMERIC,                      -- KPI General: ventas que mira
  fc_compras     NUMERIC,                      -- KPI General: compras que mira
  fc_pct         NUMERIC,
  fc_teo_pct     NUMERIC,                      -- teórico (mix) del KPI General
  fc_teo_consumo NUMERIC,
  fc_teo_cobertura NUMERIC,                    -- % de lo vendido que tiene receta con costo
  kpis           JSONB  NOT NULL DEFAULT '[]', -- [{id, nombre, general, ventas, compras, pct, teorico}]
  detalle        JSONB  NOT NULL DEFAULT '{}', -- costo unitario usado por artículo (para auditar)
  grabado_at     TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  actualizado_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (business_id, sucursal, mes)
);

CREATE INDEX IF NOT EXISTS ix_cierres_mensuales_biz_mes ON cierres_mensuales (business_id, mes DESC);
