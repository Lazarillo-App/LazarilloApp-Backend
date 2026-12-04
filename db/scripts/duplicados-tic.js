// db/scripts/duplicados-tic.js — compras de MaxiRest duplicadas por una observación corregida en un Tic
// (usuaria 04/12/2026, Afip Iva: la vista Financiera contaba dos veces los pagos).
// Un Tic no es comprobante confiable (MaxiRest repite números), así que al corregir la OBSERVAC en MaxiRest la
// importación no se animaba a fusionar el renglón nuevo con el viejo y quedaban los dos. Desde Back (este commit)
// la importación los fusiona; este script limpia los que ya quedaron.
//
// Un grupo duplicado = mismo negocio, sucursal, código de concepto, concepto, fecha, proveedor (codigo), importe
// y MISMO detalle Tic; los dos de MaxiRest (origen vacío), sin distribuir, y una observación es la continuación
// de la otra. Queda el de observación más larga (la corrección suele agregar texto); si el otro tenía algo
// corregido a mano en Lazarillo (importe, fecha, concepto, observación, fecha de pago), se le pasa antes.
//
// Uso (Render Shell):
//   node db/scripts/duplicados-tic.js [negocioId]            → solo muestra (no cambia nada)
//   node db/scripts/duplicados-tic.js [negocioId] --aplicar  → borra los duplicados
require('dotenv').config();
const pool = require('../../config/db');

const norm = (s) => String(s ?? '').trim().toLowerCase().replace(/\s+/g, ' ');
const prefijo = (a, b) => { const [c, l] = norm(a).length <= norm(b).length ? [norm(a), norm(b)] : [norm(b), norm(a)]; return l.startsWith(c); };

(async () => {
  const args = process.argv.slice(2);
  const aplicar = args.includes('--aplicar');
  const bid = Number(args.find((x) => /^\d+$/.test(x))) || null;
  const { rows } = await pool.query(
    `SELECT "rowId", business_id, branch_id, "codCga", concepto, to_char(fecha, 'YYYY-MM-DD') AS fecha, codigo, proveedor,
            detalle, observac, importe::text AS importe, "importeManual", "fechaManual", "conceptoCodigoManual", "observacManual", "fechaPagoManual"
       FROM gestion_compras
      WHERE origen IS NULL AND "esDistribuido" = false AND detalle ~* '^tic\\s'
        AND ($1::bigint IS NULL OR business_id = $1)
        AND (business_id, COALESCE(branch_id, 0), "codCga", concepto, fecha, codigo, importe, detalle) IN (
          SELECT business_id, COALESCE(branch_id, 0), "codCga", concepto, fecha, codigo, importe, detalle
            FROM gestion_compras
           WHERE origen IS NULL AND "esDistribuido" = false AND detalle ~* '^tic\\s' AND ($1::bigint IS NULL OR business_id = $1)
           GROUP BY 1, 2, 3, 4, 5, 6, 7, 8 HAVING COUNT(*) > 1)
      ORDER BY business_id, fecha, detalle`, [bid]);
  const grupos = new Map();
  for (const r of rows) {
    const k = [r.business_id, r.branch_id ?? 0, r.codCga, r.concepto, r.fecha, r.codigo, r.importe, norm(r.detalle)].join('|');
    (grupos.get(k) || grupos.set(k, []).get(k)).push(r);
  }
  const plan = [];
  for (const g of grupos.values()) {
    // todas las observaciones encadenadas por prefijo con la más larga
    const orden = g.slice().sort((a, b) => norm(b.observac).length - norm(a.observac).length);
    const queda = orden[0];
    const sobran = orden.slice(1).filter((x) => prefijo(x.observac, queda.observac));
    if (sobran.length) plan.push({ queda, sobran });
  }
  if (!plan.length) { console.log('No hay compras duplicadas por un Tic con la observación corregida.'); process.exit(0); }
  let total = 0, n = 0;
  console.table(plan.flatMap(({ queda, sobran }) => sobran.map((s) => {
    n++; total += Number(s.importe) || 0;
    return { negocio: s.business_id, fecha: s.fecha, proveedor: String(s.proveedor || '').slice(0, 22), tic: s.detalle, importe: Number(s.importe),
      'se borra (obs.)': String(s.observac || '—').slice(0, 28), 'queda (obs.)': String(queda.observac || '—').slice(0, 28) };
  })));
  console.log(`${n} renglón(es) duplicado(s) · $ ${total.toLocaleString('es-AR', { maximumFractionDigits: 2 })} que se contaban dos veces.`);
  if (!aplicar) { console.log('\nNo se cambió nada. Para borrar los duplicados: agregá --aplicar'); process.exit(0); }
  const c = await pool.connect();
  try {
    await c.query('BEGIN');
    for (const { queda, sobran } of plan) {
      for (const s of sobran) {
        // lo corregido a mano en el que se borra pasa al que queda (si el que queda no tiene)
        await c.query(
          `UPDATE gestion_compras SET
             "importeManual" = COALESCE("importeManual", $3), "fechaManual" = COALESCE("fechaManual", $4),
             "conceptoCodigoManual" = COALESCE("conceptoCodigoManual", $5), "observacManual" = COALESCE(NULLIF("observacManual", ''), NULLIF($6, '')),
             "fechaPagoManual" = COALESCE("fechaPagoManual", $7)
           WHERE business_id = $1 AND "rowId" = $2`,
          [queda.business_id, queda.rowId, s.importeManual, s.fechaManual, s.conceptoCodigoManual, s.observacManual, s.fechaPagoManual]);
        await c.query('DELETE FROM gestion_compras WHERE business_id = $1 AND "rowId" = $2', [s.business_id, s.rowId]);
      }
    }
    await c.query('COMMIT');
    console.log(`\nListo: ${n} duplicado(s) borrado(s). Recargá el tablero.`);
  } catch (e) { await c.query('ROLLBACK'); throw e; } finally { c.release(); }
  process.exit(0);
})().catch((e) => { console.error(e.message); process.exit(1); });
