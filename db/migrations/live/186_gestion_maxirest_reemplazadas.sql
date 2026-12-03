-- 186: facturas de MaxiRest que se editaron en Lazarillo (#14, Diego 10/11/2026: «la versión de
-- Lazarillo pasa a mandar, sin duplicar»).
--
-- Al editar desde «Ver factura» una factura que vino de MaxiRest, sus filas de MaxiRest se borran y
-- queda la versión de Lazarillo. Acá se anota la clave ORIGINAL de MaxiRest para que los imports no la
-- vuelvan a traer aunque en Lazarillo se le haya cambiado el número, el proveedor o la fecha:
--   tabla 'compras' → import del informe 14 (gestion_compras)       · clave: comprobante + código + fecha
--   tabla 'detalle' → import del informe 25 (gestion_detalle_compras) · clave: comprobante + código + fecha
--   tabla 'costos'  → sync de compras para costos (purchases)        · clave: «A-2-69930» + proveedor_id
-- El comprobante va normalizado (NC sin letra), como lo compara saltear-lazarillo.js.
CREATE TABLE IF NOT EXISTS gestion_maxirest_reemplazadas (
  id          BIGSERIAL PRIMARY KEY,
  business_id BIGINT NOT NULL,
  tabla       TEXT NOT NULL CHECK (tabla IN ('compras', 'detalle', 'costos')),
  comprobante TEXT NOT NULL,
  codigo      TEXT NOT NULL,
  fecha       DATE,
  row_id      TEXT,          -- primera fila de la versión de Lazarillo (para rastrear)
  creado_por  TEXT,
  creado_en   TIMESTAMP NOT NULL DEFAULT NOW()
);

CREATE UNIQUE INDEX IF NOT EXISTS gestion_maxirest_reemplazadas_clave
  ON gestion_maxirest_reemplazadas (business_id, tabla, comprobante, codigo, COALESCE(fecha, DATE '1900-01-01'));
