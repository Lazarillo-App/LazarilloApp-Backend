-- Diego 07/12/2026: al vincular L-1284 «Brioche Ribswich» con el 1565 del POS, el 1565 quedó con su
-- nombre y su rubro en mayúsculas («SANDWICHES-BURRITOS») y salía en otro grupo de la tabla.
-- Desde ahora la vinculación le pasa al del POS el nombre, rubro y subrubro cargados en Lazarillo
-- (services/manualReconciliation.js). Esto arregla las vinculaciones de ese día. Solo toca filas que
-- siguen como vinieron del POS, así que corre una vez y después no hace nada.
UPDATE maxi_articles p
   SET nombre    = COALESCE(NULLIF(btrim(r.nombre), ''), p.nombre),
       categoria = COALESCE(NULLIF(btrim(r.rubro), ''), p.categoria),
       subrubro  = COALESCE(NULLIF(btrim(r.subrubro), ''), p.subrubro),
       updated_at = NOW()
  FROM manual_reconciliations r
 WHERE r.status = 'done'
   AND r.resolved_at >= '2026-12-07' AND r.resolved_at < '2026-12-08'
   AND p.business_id = r.business_id AND p.articulo_id = r.maxi_id_new
   AND p.nombre IS NOT DISTINCT FROM p.nombre_maxi
   AND p.subrubro IS NOT DISTINCT FROM p.subrubro_maxi
   AND p.categoria IS NOT DISTINCT FROM p.categoria_maxi;
