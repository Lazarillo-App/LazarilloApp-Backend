// db/scripts/diag-compras-de-insumo.js
//
// Diagnóstico de SOLO LECTURA (usuaria 01/12/2026: «bondiola tiene 2 proveedores, el frigorífico y
// Chisco, y se metió Mas Que Tacos»). Para un insumo lista sus compras con el origen (MaxiRest o
// Lazarillo/Panel) y, para las de MaxiRest, el renglón crudo del informe 25 (código, nombre y rubro
// con que vino de MaxiRest). Así se ve si el renglón ya venía mal codificado en MaxiRest o si es un
// código que coincide por casualidad con el de otro insumo.
//
// Uso (Render Shell):  node db/scripts/diag-compras-de-insumo.js <insumoId> [dias=120]
'use strict';
require('dotenv').config();
const pool = require('../../config/db');
const { pdvsDeNegocio } = require('../../services/maxiPdvMap');

const IDENT = /^[a-z_][a-z0-9_]*$/;

async function tablasI25(schema) {
  const { rows } = await pool.query(
    `SELECT table_name FROM information_schema.tables WHERE table_schema = $1 AND table_name ~ '^i25_compras_detalle_de_compras_[0-9]{4}$'
      ORDER BY table_name DESC`, [schema]);
  return rows.map((r) => r.table_name);
}

async function main() {
  const insumoId = Number(process.argv[2]);
  const dias = Number(process.argv[3]) || 120;
  if (!insumoId) { console.log('Uso: node db/scripts/diag-compras-de-insumo.js <insumoId> [dias]'); process.exit(1); }

  const { rows: ins } = await pool.query('SELECT id, nombre, codigo_maxi, business_id FROM insumos WHERE id = $1', [insumoId]);
  if (!ins[0]) { console.log('No existe el insumo', insumoId); return; }
  console.log('=== Insumo ===');
  console.table(ins);

  const { rows: compras } = await pool.query(
    `SELECT pi.id AS item, p.business_id AS negocio, p.branch_id AS suc, p.source, split_part(p.factura_key, '~', 1) AS factura,
            p.proveedor_id, COALESCE(s.nombre, s.razon_social) AS proveedor, pi.fecha::date::text AS fecha,
            pi.cantidad::float8 AS cant, pi.precio::float8 AS precio, pi.cpto_caja, NULLIF(pi.referencia, '') AS referencia
       FROM purchase_items pi
       JOIN purchases p ON p.id = pi.purchase_id
       LEFT JOIN suppliers s ON s.id = p.proveedor_id AND s.business_id IN (p.business_id, $3)
      WHERE pi.insumo_id = $1 AND pi.fecha >= now() - ($2 || ' days')::interval
      ORDER BY pi.fecha DESC, pi.id DESC`, [insumoId, String(dias), ins[0].business_id]);
  console.log(`\n=== Compras de los últimos ${dias} días (${compras.length}) ===`);
  console.table(compras);

  // Renglón crudo de MaxiRest (informe 25) de cada factura que vino de Maxi.
  const maxi = compras.filter((c) => c.source !== 'lazarillo');
  const porNegocio = new Map();
  for (const c of maxi) {
    if (!porNegocio.has(c.negocio)) porNegocio.set(c.negocio, []);
    porNegocio.get(c.negocio).push(c);
  }
  const crudos = [];
  for (const [negocio, lista] of porNegocio) {
    const esquemas = [...new Set(pdvsDeNegocio(negocio).map((x) => x.schema))].filter((s) => IDENT.test(s));
    for (const schema of esquemas) {
      for (const tabla of await tablasI25(schema)) {
        for (const c of lista) {
          const [cpb, n1, n2] = String(c.factura).split('-');
          if (!cpb || !n1 || !n2) continue;
          const { rows } = await pool.query(
            `SELECT * FROM "${schema}"."${tabla}" WHERE TRIM(cod_cpb) = $1 AND numero1::text = $2 AND numero2::text = $3`, [cpb, n1, n2]);
          for (const r of rows) {
            crudos.push({ factura: c.factura, schema, pdv: r.pdv, codigo: r.codigo, nombre_en_maxi: r.nombre, rubro_maxi: r.nom_cga,
              es_este_codigo: String(r.codigo).trim() === String(ins[0].codigo_maxi).trim() ? 'SÍ' : '', cantidad: r.cantidad, proveedor_maxi: r.proveedor ?? r.cod_pro ?? null });
          }
        }
      }
    }
  }
  console.log('\n=== Renglones crudos de MaxiRest (informe 25) de esas facturas ===');
  console.log('(«es_este_codigo = SÍ» es el renglón que se vinculó al insumo: si nombre_en_maxi no es este insumo, vino mal desde MaxiRest o es un código que coincide)');
  console.table(crudos);

  await pool.end();
}

main().catch(async (e) => { console.error('ERROR', e.message); await pool.end().catch(() => {}); process.exit(1); });
