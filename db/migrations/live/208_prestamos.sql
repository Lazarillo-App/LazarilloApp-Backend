-- 208: Préstamos en el Panel (Diego 17/12/2026, «la opción simple»). Solo tablas nuevas; no toca datos.
--   gestion_prestamos: préstamos de otros bancos cargados a mano (origen 'manual') y, para los de
--   Mercado Pago (origen 'mp', mp_ref = external_reference «loan-…» del cobro), el total a devolver
--   si alguien lo completa. Lo que entró de Mercado Pago se lee de mp_pagos.
--   gestion_prestamo_cuotas: el detalle a mano de una cuota (interés e impuestos; el capital es el
--   resto). cuota_ref = mp_id del débito de Mercado Pago, o 'manual:<préstamo>:<número de cuota>'.
-- Idempotente (corre en cada arranque).
CREATE TABLE IF NOT EXISTS gestion_prestamos (
  id               bigserial PRIMARY KEY,
  business_id      bigint NOT NULL,
  branch_id        bigint,
  origen           text NOT NULL DEFAULT 'manual' CHECK (origen IN ('manual', 'mp')),
  mp_ref           text,
  entidad          text,
  fecha            date NOT NULL,
  monto_recibido   numeric(16,2) NOT NULL CHECK (monto_recibido > 0),
  total_a_devolver numeric(16,2) CHECK (total_a_devolver IS NULL OR total_a_devolver > 0),
  cuotas           integer CHECK (cuotas IS NULL OR cuotas BETWEEN 1 AND 360),
  proveedor_cod    text,
  nota             text,
  creado_por       bigint,
  creado_en        timestamptz NOT NULL DEFAULT now(),
  actualizado_en   timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS gestion_prestamos_business ON gestion_prestamos (business_id);
CREATE UNIQUE INDEX IF NOT EXISTS gestion_prestamos_mp_ref ON gestion_prestamos (business_id, mp_ref) WHERE mp_ref IS NOT NULL;

CREATE TABLE IF NOT EXISTS gestion_prestamo_cuotas (
  business_id    bigint NOT NULL,
  cuota_ref      text NOT NULL,
  interes        numeric(16,2) NOT NULL DEFAULT 0,
  impuestos      numeric(16,2) NOT NULL DEFAULT 0,
  nota           text,
  actualizado_en timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (business_id, cuota_ref)
);
