-- 207: Saca el renglón que hace que una receta se contenga a sí misma, en las 6 recetas que lo tenían
-- al 17/12/2026. Diego lo pidió el 17/12/2026 («el ítem que está adentro, sacalo»).
-- Desde el back #417 la app ya no deja guardar esto; acá se limpian las que habían quedado de antes:
--   receta 1327  Barril IRISH                 (elaborado, negocio 147, inactiva)  renglón 2178
--   receta 2119  Tortilla De Maiz 28 Cm       (elaborado, negocio 210, inactiva)  renglón 16802
--   receta 2121  Lechuga francesa             (elaborado, negocio 210, inactiva)  renglón 4910
--   receta 4739  Coca-Cola                    (artículo 17, negocio 190)          renglón 19199
--   receta 6726  colorante verde liquido15gr  (elaborado, negocio 147)            renglón 31481
--   receta 6883  Cubierto                     (elaborado, negocio 210)            renglón 32575
-- Solo se borra el renglón si sigue apuntando al mismo producto que la receta; nada más cambia.
-- Cada renglón borrado queda entero en receta_items_respaldo (para poder volverlo a insertar) y en
-- Notificaciones (audit_log), a nombre de Claude (51).
-- Las migraciones corren en cada arranque: si los renglones ya no están, no hace nada.
CREATE TABLE IF NOT EXISTS receta_items_respaldo (
  receta_item_id bigint PRIMARY KEY,
  receta_id      bigint NOT NULL,
  fila           jsonb  NOT NULL,
  motivo         text,
  borrado_en     timestamptz NOT NULL DEFAULT now()
);

WITH objetivo AS (
  SELECT ri.id AS item_id, r.id AS receta_id, r.business_id, r.insumo_id, r.article_id, r.nombre,
         to_jsonb(ri) AS fila
    FROM receta_items ri
    JOIN recetas r ON r.id = ri.receta_id
   WHERE ri.id IN (2178, 16802, 4910, 19199, 31481, 32575)
     AND (   (r.insumo_id IS NOT NULL AND ri.insumo_id = r.insumo_id)
          OR (r.insumo_id IS NULL AND r.article_id IS NOT NULL AND ri.article_ref_id = r.article_id))
),
respaldo AS (
  INSERT INTO receta_items_respaldo (receta_item_id, receta_id, fila, motivo)
  SELECT item_id, receta_id, fila, 'La receta se contenía a sí misma (207, pedido de Diego 17/12/2026)'
    FROM objetivo
  ON CONFLICT (receta_item_id) DO NOTHING
  RETURNING receta_item_id
),
borrados AS (
  DELETE FROM receta_items ri
   USING objetivo o
   WHERE ri.id = o.item_id
  RETURNING ri.id
)
INSERT INTO audit_log (business_id, organization_id, user_id, user_alias_snapshot,
                       entity_type, entity_id, action, diff, metadata)
SELECT o.business_id,
       (SELECT organization_id FROM app_businesses WHERE id = o.business_id),
       51, 'Claude',
       CASE WHEN o.insumo_id IS NOT NULL THEN 'receta_elaborado' ELSE 'receta' END,
       COALESCE(o.insumo_id, o.article_id)::text,
       'update',
       jsonb_build_object('before', jsonb_build_object('item', o.fila),
                          'after',  jsonb_build_object('item', NULL)),
       jsonb_build_object('motivo', 'Se sacó el renglón que contenía a la misma receta',
                          'receta', o.nombre, 'receta_id', o.receta_id, 'migracion', '207')
  FROM objetivo o
  JOIN borrados b ON b.id = o.item_id;
