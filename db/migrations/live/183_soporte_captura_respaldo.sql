-- 183 · Pedidos de clientes (usuaria 01/12/2026): si la captura no se pudo subir a Cloudinary, queda
-- guardada acá (data URL JPEG achicado) para que el equipo igual la vea; y el motivo del fallo.
-- Idempotente.
ALTER TABLE soporte_mensajes ADD COLUMN IF NOT EXISTS captura_data  TEXT;
ALTER TABLE soporte_mensajes ADD COLUMN IF NOT EXISTS captura_error TEXT;

-- Los pedidos abiertos que todavía no están en el tablero pasan a pendientes (desde ahora cada pedido nuevo
-- entra solo). Solo crea el que falta: correrlo de nuevo no duplica.
INSERT INTO super_tareas (titulo, detalle, estado, prioridad, creado_por, modulo, business_id, pedido_id, solicitante_id)
SELECT left(
         (CASE m.tipo WHEN 'problema' THEN 'Problema' WHEN 'pedido' THEN 'Pedido' ELSE 'Consulta' END)
         || ' #' || m.id || coalesce(' · ' || b.name, '') || ': ' || left(regexp_replace(m.mensaje, '\s+', ' ', 'g'), 90), 200),
       'Pedido #' || m.id || coalesce(' · pantalla ' || m.pantalla, '') || E'.\n\n' || m.mensaje,
       'pendiente', CASE WHEN m.tipo = 'problema' THEN 'alta' ELSE 'normal' END, m.user_id,
       CASE WHEN m.pantalla ~ '^/rrhh' THEN 'rrhh'
            WHEN m.pantalla ~ '^/(menu|insumos|recetas|articulos|agrupaciones)' THEN 'recetas'
            WHEN m.pantalla ~ '^/(gestion|resultados|panel)' THEN 'resultados'
            WHEN m.pantalla ~ '^/(tableros|plaza)' THEN 'tableros'
            WHEN m.pantalla ~ '^/(conciliacion|movimientos)' THEN 'administracion'
            WHEN m.pantalla ~ '^/(produccion|mantenimiento)' THEN 'stock'
            WHEN m.pantalla ~ '^/m(/|$)' THEN 'celular' ELSE 'general' END,
       m.business_id, m.id, m.user_id
  FROM soporte_mensajes m
  LEFT JOIN app_businesses b ON b.id = m.business_id
 WHERE m.estado NOT IN ('resuelto', 'descartado')
   AND coalesce(trim(m.mensaje), '') <> ''
   AND NOT EXISTS (SELECT 1 FROM super_tareas t WHERE t.pedido_id = m.id);
