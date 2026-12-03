-- 187 · Plazas fuera de «Todos» (Diego 03/12/2026). «Todos» es el sector fijo de cada negocio (todo el
-- negocio, alcance de Staff), no un puesto de cocina. Las plazas que quedaron ahí (COMERCIO: Ensaladas,
-- Principal y Minutas, creadas antes de que existiera «Cocina») pasan al sector «Cocina» del negocio
-- (se crea si no existe). Corre UNA sola vez (marca en lz_migraciones_unicas).
CREATE TABLE IF NOT EXISTS lz_migraciones_unicas (clave TEXT PRIMARY KEY, aplicada_at TIMESTAMPTZ NOT NULL DEFAULT now());
DO $$
DECLARE
  r RECORD;
  cocina INT;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM lz_migraciones_unicas WHERE clave = '187_plazas_fuera_de_todos') THEN
    FOR r IN
      SELECT DISTINCT p.business_id
        FROM plazas p JOIN sectores s ON s.id = p.sector_id
       WHERE p.deleted_at IS NULL AND COALESCE(s.es_fijo, FALSE) = TRUE
    LOOP
      SELECT id INTO cocina FROM sectores
       WHERE business_id = r.business_id AND COALESCE(es_fijo, FALSE) = FALSE AND lower(nombre) = 'cocina'
       ORDER BY id LIMIT 1;
      IF cocina IS NULL THEN
        INSERT INTO sectores (business_id, nombre, color, es_fijo) VALUES (r.business_id, 'Cocina', NULL, FALSE)
        RETURNING id INTO cocina;
      END IF;
      UPDATE plazas p SET sector_id = cocina, updated_at = now()
        FROM sectores s
       WHERE s.id = p.sector_id AND p.business_id = r.business_id
         AND p.deleted_at IS NULL AND COALESCE(s.es_fijo, FALSE) = TRUE;
    END LOOP;
    INSERT INTO lz_migraciones_unicas (clave) VALUES ('187_plazas_fuera_de_todos');
  END IF;
END $$;
