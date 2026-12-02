// db/scripts/diag-tickets-repetidos.js
//
// Diagnóstico de SOLO LECTURA (usuaria 02/12/2026). En MaxiRest, dos comprobantes de proveedores distintos
// pueden tener el mismo tipo + número (tickets cargados con la fecha como número: Z-1252-24112026 de
// MAS QUE TACOS y de FRIGORIFICO HEREFORD). Hasta el arreglo del 02/12 se juntaban en una compra con el
// proveedor del primero. Este script lista, para todos los negocios con MaxiRest, cada número repetido con
// sus proveedores y sus renglones, y dice si en Lazarillo todavía está la compra mezclada (se borra sola en
// el próximo sync de compras) o ya quedó separada.
//
// Uso (Render Shell):  node db/scripts/diag-tickets-repetidos.js [negocioId]
'use strict';
require('dotenv').config();
const pool = require('../../config/db');
const { PDV_MAP, refrescarPdvMap } = require('../../services/maxiPdvMap');

const IDENT = /^[a-z_][a-z0-9_]*$/;

async function main() {
  const solo = Number(process.argv[2]) || null;
  await refrescarPdvMap({ forzar: true, db: pool });
  const pdvs = Object.entries(PDV_MAP).map(([pdv, v]) => ({ pdv, ...v })).filter((x) => IDENT.test(x.schema) && (!solo || x.businessId === solo));
  let total = 0;
  for (const { pdv, schema, businessId, branchId } of pdvs) {
    const { rows: tablas } = await pool.query(
      `SELECT table_name FROM information_schema.tables WHERE table_schema = $1 AND table_name ~ '^i25_compras_detalle_de_compras_[0-9]{4}$'`, [schema]);
    let filas = [];
    for (const { table_name: t } of tablas) {
      const { rows } = await pool.query(`SELECT * FROM "${schema}"."${t}" WHERE pdv = $1`, [pdv]);
      filas = filas.concat(rows);
    }
    const porBase = new Map();
    for (const f of filas) {
      const base = `${String(f.cod_cpb ?? '').trim()}-${f.numero1}-${f.numero2}`;
      if (!porBase.has(base)) porBase.set(base, []);
      porBase.get(base).push(f);
    }
    const repetidas = [...porBase].filter(([, l]) => new Set(l.map((f) => String(f.cod_pro ?? '').trim())).size > 1);
    if (!repetidas.length) { console.log(`\n${pdv} (negocio ${businessId}): sin números repetidos`); continue; }
    // Nombre de cada proveedor (los de MaxiRest viven en suppliers con el código como id).
    const codigos = [...new Set(repetidas.flatMap(([, l]) => l.map((f) => Number(f.cod_pro))).filter(Number.isFinite))];
    const { rows: provs } = await pool.query(
      `SELECT DISTINCT ON (id) id, COALESCE(nombre, razon_social) AS nombre FROM suppliers WHERE id = ANY($1::bigint[]) ORDER BY id`, [codigos]);
    const nombreProv = new Map(provs.map((r) => [Number(r.id), r.nombre]));
    total += repetidas.length;
    console.log(`\n=== ${pdv} (negocio ${businessId}${branchId ? `, sucursal ${branchId}` : ''}): ${repetidas.length} número(s) repetido(s) ===`);
    for (const [base, lineas] of repetidas) {
      const { rows: enLz } = await pool.query(
        `SELECT factura_key, proveedor_id FROM purchases WHERE business_id = $1 AND branch_id IS NOT DISTINCT FROM $2::bigint
            AND split_part(factura_key, '~', 1) = $3 AND source IS DISTINCT FROM 'lazarillo'`, [businessId, branchId ?? null, base]);
      const mezclada = enLz.some((r) => !r.factura_key.includes('~'));
      console.log(`\n· ${base} — ${mezclada ? 'MEZCLADA todavía en Lazarillo (se separa en el próximo sync)' : enLz.length ? 'ya separada' : 'no está en Lazarillo'}`);
      console.table(lineas.map((f) => ({ proveedor: `${String(f.cod_pro ?? '').trim()} ${nombreProv.get(Number(f.cod_pro)) || ''}`.trim(), codigo: f.codigo, insumo: f.nombre, cantidad: f.cantidad,
        fecha: f.fecha instanceof Date ? f.fecha.toISOString().slice(0, 10) : String(f.fecha ?? '').slice(0, 10) })));
    }
  }
  console.log(`\nTotal: ${total} número(s) repetido(s) con proveedores distintos.`);
  await pool.end();
}

main().catch(async (e) => { console.error('ERROR', e.message); await pool.end().catch(() => {}); process.exit(1); });
