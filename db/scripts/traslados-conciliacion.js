// db/scripts/traslados-conciliacion.js
//
// Traslados de Conciliación (registros mandados a otro PDV o negocio con «Mandar lo tildado a otro PDV»).
// Sin argumentos solo LISTA los últimos (no cambia nada). Con --deshacer=N borra el traslado N de la lista:
// el registro vuelve a su local de origen como si nunca se hubiera mandado (es lo mismo que mandarlo de
// vuelta desde el destino). Usuaria 03/12/2026: uno se mandó a otro negocio por error.
//
// Uso (Render Shell):
//   node db/scripts/traslados-conciliacion.js [negocioId] [--dias=30]        → lista
//   node db/scripts/traslados-conciliacion.js [negocioId] --deshacer=3       → deshace el 3 de esa lista
'use strict';
require('dotenv').config();
const pool = require('../../config/db');

async function main() {
  const negocio = Number(process.argv.slice(2).find((a) => /^\d+$/.test(a))) || null;
  const dias = Number((process.argv.find((a) => a.startsWith('--dias=')) || '').split('=')[1]) || 30;
  const deshacer = Number((process.argv.find((a) => a.startsWith('--deshacer=')) || '').split('=')[1]) || null;

  const { rows } = await pool.query(
    `SELECT t.business_id, t.tipo, t.clave, t.desde_suc, COALESCE(t.hacia_bid, t.business_id) AS hacia_bid, t.hacia_suc,
            t.fecha::text AS fecha, t.importe::float8 AS importe, t.updated_at, t.fila,
            ob.name AS desde_negocio, hb.name AS hacia_negocio,
            ds.name AS desde_sucursal, hs.name AS hacia_sucursal
       FROM conciliacion_traslados t
       JOIN app_businesses ob ON ob.id = t.business_id
       LEFT JOIN app_businesses hb ON hb.id = COALESCE(t.hacia_bid, t.business_id)
       LEFT JOIN app_branches ds ON ds.id = NULLIF(t.desde_suc, 0)
       LEFT JOIN app_branches hs ON hs.id = NULLIF(t.hacia_suc, 0)
      WHERE t.updated_at >= now() - ($1 || ' days')::interval
        AND ($2::int IS NULL OR t.business_id = $2 OR COALESCE(t.hacia_bid, t.business_id) = $2)
      ORDER BY t.updated_at DESC, t.business_id, t.tipo, t.clave`, [String(dias), negocio]);

  const lugar = (neg, suc, nomSuc) => `${neg}${suc ? ` · ${nomSuc || 'sucursal ' + suc}` : ''}`;
  const tipoTxt = { ventas: 'venta', banco: 'mov. banco', pagos: 'cobro cta. cte.' };
  console.log(`${rows.length} traslado(s) en los últimos ${dias} días${negocio ? ` (negocio ${negocio})` : ''}:\n`);
  rows.forEach((r, i) => {
    const f = r.fila || {};
    const detalle = [f.cliente || f.cli, f.comp, f.cobro || f.medio, f.hora].filter(Boolean).join(' · ');
    console.log(`${i + 1}. ${r.fecha || '—'} · $ ${Math.round(r.importe || 0).toLocaleString('es-AR')} · ${tipoTxt[r.tipo] || r.tipo}${detalle ? ` · ${detalle}` : ''}`);
    console.log(`   ${lugar(r.desde_negocio, r.desde_suc, r.desde_sucursal)}  →  ${lugar(r.hacia_negocio, r.hacia_suc, r.hacia_sucursal)}   (mandado ${new Date(r.updated_at).toLocaleString('es-AR', { timeZone: 'America/Argentina/Buenos_Aires' })})`);
  });

  if (!deshacer) {
    console.log('\nNo se cambió nada. Para deshacer uno: agregá --deshacer=N (el número de la lista, con el mismo negocio y días).');
    await pool.end();
    return;
  }
  const r = rows[deshacer - 1];
  if (!r) { console.log(`\nNo hay un traslado ${deshacer} en esta lista.`); await pool.end(); return; }
  const del = await pool.query('DELETE FROM conciliacion_traslados WHERE business_id = $1 AND tipo = $2 AND clave = $3', [r.business_id, r.tipo, r.clave]);
  console.log(del.rowCount
    ? `\nDeshecho el ${deshacer}: el registro de $ ${Math.round(r.importe || 0).toLocaleString('es-AR')} del ${r.fecha} volvió a ${lugar(r.desde_negocio, r.desde_suc, r.desde_sucursal)}. Recargá Conciliación.`
    : '\nNo se encontró (¿ya se había deshecho?). No se cambió nada.');
  await pool.end();
}

main().catch(async (e) => { console.error('ERROR', e.message); await pool.end().catch(() => {}); process.exit(1); });
