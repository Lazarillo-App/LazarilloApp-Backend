-- 193 · Plazas de despacho: tamaño de la plaza (Diego 10/12/2026: «el zoom lo cambié desde el celu y no aplica
-- en la pantalla»). El A− / A+ del tablero se guarda en la plaza y la TV lo usa:
--   1 = el tamaño más grande que entra en la pantalla; > 1 = más grande, lo que no entra pasa en páginas que rotan.
ALTER TABLE plazas ADD COLUMN IF NOT EXISTS zoom NUMERIC(4,2) NOT NULL DEFAULT 1;
