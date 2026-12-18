-- Comercio (organización 20): "Canon" (105) y "Buffet Canon" (27) pasan del rubro Servicios (2) al de
-- Alquiler (21), para que la Canasta los cuente como alquiler (Diego 18/12/2026: «me parece bien que
-- lo pases el canon alquiler»). Como la edición desde Conceptos: el rubro de MaxiRest queda en
-- "codRgaMaxirest" (se puede restaurar) y editadoEnLazarillo evita que la sincronización lo pise.
-- Solo si siguen en Servicios: no vuelve a tocar nada si alguien los cambió después.
UPDATE gestion_conceptos_caja
   SET "nombreMaxirest" = COALESCE("nombreMaxirest", nombre),
       "tipoMaxirest" = COALESCE("tipoMaxirest", tipo),
       "codRgaMaxirest" = COALESCE("codRgaMaxirest", "codRga"),
       "codRga" = '21',
       "editadoEnLazarillo" = true
 WHERE organization_id = 20 AND codigo IN ('105', '27') AND "codRga" = '2'
   AND EXISTS (SELECT 1 FROM gestion_rubros_concepto_caja r WHERE r.organization_id = 20 AND r.codigo::text = '21');
