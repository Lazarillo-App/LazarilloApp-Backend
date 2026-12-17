-- 206: Anula el TIC 0001-20102974 de FC San Justo (business 204, sucursal 15, 11/12/2026, $65.000) y cierra
-- el pedido #16 de Lautaro («pasaron 2 veces la misma cancha»). Diego 17/12/2026 lo aprobó («Sí, por favor»).
-- Hace lo mismo que el botón «Anular comprobante» (services/ventasAnuladas.anular): fila en ventas_anuladas
-- con previo = importes manuales que tenía cada fila, y gestion_ventas."importeManual" = 0 en sus filas.
-- Lo hace Claude (51), motivo «Cargado dos veces». El pedido pasa a «Resuelto» como en el panel super
-- (soporteService.actualizarPedido): sin respuesta ni mail al cliente (Diego: «él ya está notificado»).
-- Las migraciones corren en cada arranque: esto actúa UNA sola vez. Si ya existe cualquier fila de
-- ventas_anuladas para ese comprobante (vigente o deshecha), no hace nada, así un «Deshacer» posterior
-- en la app no se pisa. Y solo anula si el comprobante sigue siendo lo verificado: 2 filas, $65.000.
DO $$
DECLARE
  v_filas   int;
  v_importe numeric;
  v_previo  jsonb;
BEGIN
  IF EXISTS (SELECT 1 FROM ventas_anuladas
              WHERE business_id = 204 AND sucursal = 15
                AND comprobante = 'TIC 0001-20102974' AND fecha = DATE '2026-12-11') THEN
    RETURN;
  END IF;

  SELECT COUNT(*)::int, SUM(importe),
         COALESCE(jsonb_object_agg("rowId", "importeManual") FILTER (WHERE "importeManual" IS NOT NULL), '{}'::jsonb)
    INTO v_filas, v_importe, v_previo
    FROM gestion_ventas
   WHERE business_id = 204 AND branch_id IS NOT DISTINCT FROM 15::bigint
     AND TRIM(comprobant) = 'TIC 0001-20102974'
     AND fecha >= DATE '2026-12-11' AND fecha < DATE '2026-12-11' + 1;

  IF v_filas <> 2 OR v_importe IS DISTINCT FROM 65000 THEN
    RAISE NOTICE '206: el TIC 0001-20102974 no coincide (filas %, importe %): no se anula', v_filas, v_importe;
    RETURN;
  END IF;

  INSERT INTO ventas_anuladas (business_id, sucursal, comprobante, fecha, importe, motivo, creado_por, previo)
  VALUES (204, 15, 'TIC 0001-20102974', DATE '2026-12-11', v_importe, 'Cargado dos veces', 51, v_previo)
  ON CONFLICT (business_id, sucursal, comprobante, fecha) WHERE deshecho_en IS NULL DO NOTHING;

  UPDATE gestion_ventas SET "importeManual" = 0
   WHERE business_id = 204 AND branch_id IS NOT DISTINCT FROM 15::bigint
     AND TRIM(comprobant) = 'TIC 0001-20102974'
     AND fecha >= DATE '2026-12-11' AND fecha < DATE '2026-12-11' + 1;

  UPDATE soporte_mensajes
     SET estado = 'resuelto', cerrado_at = COALESCE(cerrado_at, now()), updated_at = now()
   WHERE id = 16 AND estado NOT IN ('resuelto', 'descartado');
END $$;
