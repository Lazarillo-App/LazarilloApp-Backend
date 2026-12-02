// db/scripts/diag-tickets-repetidos.js
//
// Diagnóstico de SOLO LECTURA (usuaria 02/12/2026). En MaxiRest, dos comprobantes de proveedores distintos
// pueden tener el mismo tipo + número (tickets cargados con la fecha como número: Z-1252-24112026 de
// MAS QUE TACOS y de FRIGORIFICO HEREFORD). Hasta el arreglo del 02/12 se juntaban en una compra con el
// proveedor del primero. Este script dice, para todos los negocios con MaxiRest, cuántos números repetidos
// hay y cuántos siguen mezclados en Lazarillo (se separan solos en el próximo sync de compras).
//
// Uso (Render Shell):  node db/scripts/diag-tickets-repetidos.js [negocioId] [--detalle]
//   Sin --detalle: un resumen por negocio. Con --detalle: cada número con sus proveedores y renglones.
'use strict';
require('dotenv').config();
const pool = require('../../config/db');
const { PDV_MAP, refrescarPdvMap } = require('../../services/maxiPdvMap');

const IDENT = /^[a-z_][a-z0-9_]*$/;
const dia = (v) => (v instanceof Date ? v.toISOString() : String(v ?? '')).slice(0, 10);

async function main() {
  const detalle = process.argv.includes('--detalle');
  const solo = Number(process.argv.slice(2).find((a) => /^\d+$/.test(a))) || null;
  await refrescarPdvMap({ forzar: true, db: pool });
  const pdvs = Object.entries(PDV_MAP).map(([pdv, v]) => ({ pdv, ...v })).filter((x) => IDENT.test(x.schema) && (!solo || x.businessId === solo));
  let total = 0;
  let totalMezcladas = 0;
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
    const donde = `${pdv} (negocio ${businessId}${branchId ? `, sucursal ${branchId}` : ''})`;
    if (!repetidas.length) { console.log(`\n${donde}: sin números repetidos`); continue; }
    total += repetidas.length;

    // Nombre de cada proveedor (los de MaxiRest viven en suppliers con el código como id).
    const codigos = [...new Set(repetidas.flatMap(([, l]) => l.map((f) => Number(f.cod_pro))).filter(Number.isFinite))];
    const { rows: provs } = await pool.query(
      `SELECT DISTINCT ON (id) id, COALESCE(nombre, razon_social) AS nombre FROM suppliers WHERE id = ANY($1::bigint[]) ORDER BY id`, [codigos]);
    const nombreProv = new Map(provs.map((r) => [Number(r.id), r.nombre]));

    // ¿Cuáles siguen mezcladas en Lazarillo? (compra de MaxiRest con la clave sin proveedor)
    const { rows: enLz } = await pool.query(
      `SELECT factura_key FROM purchases WHERE business_id = $1 AND branch_id IS NOT DISTINCT FROM $2::bigint
          AND factura_key = ANY($3::text[]) AND source IS DISTINCT FROM 'lazarillo'`,
      [businessId, branchId ?? null, repetidas.map(([b]) => b)]);
    const mezclada = new Set(enLz.map((r) => r.factura_key));
    totalMezcladas += mezclada.size;

    const fechas = repetidas.flatMap(([, l]) => l.map((f) => dia(f.fecha))).filter(Boolean).sort();
    console.log(`\n${donde}: ${repetidas.length} números repetidos · ${mezclada.size} todavía mezclados en Lazarillo · del ${fechas[0]} al ${fechas[fechas.length - 1]}`);

    if (!detalle) {
      const insumos = new Map();
      for (const [, l] of repetidas) for (const f of l) { const k = String(f.nombre || f.codigo).trim(); insumos.set(k, (insumos.get(k) || 0) + 1); }
      console.log(`   insumos que más aparecen (renglones): ${[...insumos].sort((a, b) => b[1] - a[1]).slice(0, 12).map(([n, c]) => `${n} ${c}`).join(' · ')}`);
      continue;
    }
    for (const [base, lineas] of repetidas) {
      console.log(`\n· ${base} — ${mezclada.has(base) ? 'MEZCLADA todavía en Lazarillo (se separa en el próximo sync)' : 'ya separada o no está en Lazarillo'}`);
      console.table(lineas.map((f) => ({ proveedor: `${String(f.cod_pro ?? '').trim()} ${nombreProv.get(Number(f.cod_pro)) || ''}`.trim(),
        codigo: f.codigo, insumo: f.nombre, cantidad: f.cantidad, fecha: dia(f.fecha) })));
    }
  }
  console.log(`\nTotal: ${total} números repetidos con proveedores distintos · ${totalMezcladas} todavía mezclados en Lazarillo.`
    + (detalle ? '' : ' Para ver cada uno: agregá --detalle (y el número de negocio para uno solo).'));
  await pool.end();
}

main().catch(async (e) => { console.error('ERROR', e.message); await pool.end().catch(() => {}); process.exit(1); });
