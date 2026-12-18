-- Corrección de los avisos de aumento de la Canasta con el historial de precios (Diego 18/12/2026:
-- «corregime todos los avisos»). Una fila por lugar (negocio + sucursal) ya corregido: qué se cambió en
-- gestion_aumentos_precio y cómo estaba antes, para poder revisarlo o volverlo atrás.
CREATE TABLE IF NOT EXISTS gestion_aumentos_correccion (
  business_id bigint NOT NULL,
  branch_id   bigint,
  version     int NOT NULL,
  hecho_en    timestamptz NOT NULL DEFAULT now(),
  cambios     jsonb NOT NULL DEFAULT '[]'::jsonb
);
CREATE UNIQUE INDEX IF NOT EXISTS gestion_aumentos_correccion_key
  ON gestion_aumentos_correccion (business_id, branch_id) NULLS NOT DISTINCT;
