-- 198: Comprobantes de venta anulados en Lazarillo (Diego 15/12/2026, pedido #16 / pendiente #227).
-- Un ticket que se cargó de más en el POS (ej. la misma cancha cobrada dos veces) se anula en
-- Lazarillo y sale de TODOS lados: facturación del Panel (gestion_ventas.importeManual = 0),
-- conciliación (no aparece como venta a conciliar) y ventas por artículo (se restan sus líneas,
-- que sube el kit en i22i_items_por_comprobante_<año>). El POS no se toca (solo leemos).
-- sucursal: 0 = la principal; si no, el id de app_branches (igual que conciliación).
-- comprobante: el texto del POS tal cual llega al Panel («TIC 0001-20102974»).
-- Se puede deshacer: deshecho_en marca que dejó de valer (queda el historial).
-- Idempotente: segura si corre más de una vez.

CREATE TABLE IF NOT EXISTS ventas_anuladas (
  id                 BIGSERIAL PRIMARY KEY,
  business_id        BIGINT  NOT NULL,
  sucursal           BIGINT  NOT NULL DEFAULT 0,
  comprobante        TEXT    NOT NULL,
  fecha              DATE    NOT NULL,
  importe            NUMERIC,
  motivo             TEXT    NOT NULL,
  previo             JSONB,                  -- importeManual que tenía cada fila ("rowId" → importe) antes de anular
  creado_por         INTEGER,
  creado_en          TIMESTAMPTZ NOT NULL DEFAULT now(),
  deshecho_por       INTEGER,
  deshecho_en        TIMESTAMPTZ
);

CREATE UNIQUE INDEX IF NOT EXISTS ventas_anuladas_vigente_uq
  ON ventas_anuladas (business_id, sucursal, comprobante, fecha) WHERE deshecho_en IS NULL;
CREATE INDEX IF NOT EXISTS ventas_anuladas_negocio_idx ON ventas_anuladas (business_id, fecha);
