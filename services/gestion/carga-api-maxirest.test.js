// Editar una factura de MaxiRest desde «Ver factura» (#14): pasa a mandar la versión de Lazarillo,
// se borran las filas de MaxiRest y la clave original queda para que los imports no la traigan de nuevo.
// Base simulada: un cliente falso que responde según el SQL y anota lo que se ejecutó.
'use strict';

const test = require('node:test');
const assert = require('node:assert');
const path = require('path');

// El puente a costos se prueba aparte (abajo, sacarMaxirestDeCostos): acá se anota qué se le pidió.
const llamadasCostos = [];
const puentePath = path.join(__dirname, 'facturas', 'puente-costos.js');
const puenteReal = require(puentePath);
require.cache[puentePath].exports = {
  ...puenteReal,
  pasarFacturaACostos: async (...a) => { llamadasCostos.push(['pasar', ...a.slice(2)]); return { aplicada: true, precios: 0, sinVincular: [], descartados: 0 }; },
  sacarMaxirestDeCostos: async (_c, _b, arg) => { llamadasCostos.push(['sacarMaxi', arg]); return { base: 'A-2-69930', proveedorId: 150, insumos: [7, 8] }; },
};
const motorPath = path.join(__dirname, 'apertura', 'motor.js');
require(motorPath);
require.cache[motorPath].exports.reaplicarReglasActivas = async () => ({ errores: [] });

const gdb = require('./db');
const carga = require('./carga-api');

function base({ pagos = { maxirest: 0, internos: 0, lazarillo: 0 } } = {}) {
  const ejecutadas = [];
  const cliente = {
    async query(q) {
      const t = typeof q === 'string' ? q : q.text;
      const v = typeof q === 'string' ? [] : q.values;
      const rows = (r) => ({ rows: r, rowCount: r.length });
      if (/^\s*(DELETE|INSERT|UPDATE)/i.test(t) || /pg_advisory_xact_lock/.test(t)) { ejecutadas.push({ t, v }); return { rows: [], rowCount: 1 }; }
      if (/SELECT comprobante, codigo, branch_id, "proveedorId", origen/.test(t)) {
        return rows([{ comprobante: 'A000200069930', codigo: '150', branch_id: null, proveedorId: 5, origen: null, proveedor: 'FRIGORIFICO', fecha: new Date('2026-11-20T00:00:00Z') }]);
      }
      if (/FROM gestion_compras WHERE business_id = .* AND origen IS DISTINCT FROM/.test(t) && /"importeManual"/.test(t)) {
        return rows([{ rowId: 'mx1', fecha: '2026-11-20', importeManual: null }, { rowId: 'mx2', fecha: '2026-11-20', importeManual: 100 }]);
      }
      if (/SELECT DISTINCT fecha::date::text AS fecha FROM gestion_detalle_compras/.test(t)) return rows([{ fecha: '2026-11-21' }]);
      if (/FROM gestion_proveedores WHERE organization_id/.test(t)) return rows([{ id: 5, codigo: '150', nombre: 'FRIGORIFICO', razon: null }]);
      if (/FROM app_businesses WHERE id/.test(t)) return rows([{ id: 147, name: 'Bar' }]);
      if (/FROM app_branches/.test(t)) return rows([]);
      if (/FROM gestion_conceptos_caja/.test(t)) return rows([{ codigo: '101', nombre: 'Carnes' }]);
      if (/gestion_aplicaciones_pago_interno/.test(t) && /AS maxirest/.test(t)) return rows([pagos]);
      if (/COUNT\(\*\)::int AS n FROM gestion_compras/.test(t)) return rows([{ n: 0 }]);
      throw new Error(`SQL sin respuesta en la prueba: ${t.slice(0, 120)}`);
    },
  };
  const tx = gdb.crearDb(cliente);
  return { tx, ejecutadas };
}

const body = (cambios = {}) => ({
  proveedorId: 5, tipo: 'FcA', prefijo: '2', numero: '69930', fecha: '2026-11-20',
  registros: [{ tipo: 'concepto', conceptoCodigo: '101', nombre: 'Carne', neto: 1000, alicuota: 21, puntoDeVentaId: -147 }],
  ...cambios,
});

async function editar(b, opciones) {
  const { tx, ejecutadas } = base(opciones);
  const original = gdb.db.transaction;
  gdb.db.transaction = async (fn) => fn(tx);
  llamadasCostos.length = 0;
  try {
    const r = await carga.editarFactura({ organizationId: 1, businessId: 147, usuario: 'ana', rowId: 'mx1', body: b });
    return { r, ejecutadas };
  } finally {
    gdb.db.transaction = original;
  }
}

test('editar una de MaxiRest: borra sus filas, carga la de Lazarillo y anota la clave original', async () => {
  const { r, ejecutadas } = await editar(body());
  assert.strictEqual(r.ok, true);
  assert.strictEqual(r.eraDeMaxirest, true);
  assert.strictEqual(r.comprobante, 'A000200069930');
  assert.strictEqual(r.correccionesPerdidas, 1, 'mx2 tenía un importe a mano');
  const textos = ejecutadas.map((e) => e.t.replace(/\s+/g, ' '));
  const i = (re) => textos.findIndex((t) => re.test(t));
  const borraDetalle = i(/DELETE FROM gestion_detalle_compras WHERE business_id = \$1 AND origen IS DISTINCT FROM/);
  const borraCompras = i(/DELETE FROM gestion_compras WHERE business_id = \$1 AND origen IS DISTINCT FROM/);
  const altaCompras = i(/INSERT INTO gestion_compras/);
  const altaCarga = i(/INSERT INTO gestion_facturas_movil/);
  const reemplazo = i(/INSERT INTO gestion_maxirest_reemplazadas/);
  assert.ok(borraDetalle >= 0 && borraCompras >= 0, 'borra lo de MaxiRest');
  assert.ok(altaCompras > borraCompras, 'carga la versión de Lazarillo después de borrar');
  assert.ok(altaCarga > altaCompras);
  assert.ok(reemplazo > 0);
  // Claves: compras (fecha del 14), detalle (fecha del 25) y costos.
  const v = ejecutadas[reemplazo].v;
  assert.deepStrictEqual(
    [[v[1], v[2], v[3], v[4]], [v[8], v[9], v[10], v[11]], [v[15], v[16], v[17], v[18]]],
    [['compras', 'A000200069930', '150', '2026-11-20'], ['detalle', 'A000200069930', '150', '2026-11-21'], ['costos', 'A-2-69930', '150', null]]);
  // Costos: sale la compra de MaxiRest (con las fechas del 14 y del 25) y entra esta, recalculando sus insumos.
  assert.deepStrictEqual(llamadasCostos[0], ['sacarMaxi', { comprobante: 'A000200069930', codigo: '150', fechas: ['2026-11-20', '2026-11-21'] }]);
  assert.strictEqual(llamadasCostos[1][0], 'pasar');
  assert.strictEqual(llamadasCostos[1][2], null, 'sin factura anterior de Lazarillo');
  assert.deepStrictEqual(llamadasCostos[1][3], { sacadosMaxirest: [7, 8] });
  assert.ok(textos.some((t) => /INSERT INTO gestion_actividad/.test(t)));
});

test('con pagos no se puede cambiar el número', async () => {
  await assert.rejects(editar(body({ numero: '69931' }), { pagos: { maxirest: 1, internos: 0, lazarillo: 0, total: 1 } }), /tiene pagos/);
});

test('con pagos y el mismo número, se edita igual', async () => {
  const { r } = await editar(body({ registros: [{ tipo: 'concepto', conceptoCodigo: '101', nombre: 'Carne', neto: 2000, alicuota: 21, puntoDeVentaId: -147 }] }),
    { pagos: { maxirest: 1, internos: 0, lazarillo: 0, total: 1 } });
  assert.strictEqual(r.ok, true);
});

test('pagos internos aplicados a sus renglones: no se edita', async () => {
  await assert.rejects(editar(body(), { pagos: { maxirest: 0, internos: 1, lazarillo: 0, total: 1 } }), /pagos aplicados/);
});

test('sacarMaxirestDeCostos: busca por número y proveedor, borra renglones y compra, devuelve insumos', async () => {
  const consultas = [];
  const cliente = {
    async query(text, values) {
      consultas.push({ text, values });
      if (/SELECT id FROM purchases/.test(text)) return { rows: [{ id: 11 }, { id: 12 }] };
      if (/SELECT DISTINCT insumo_id/.test(text)) return { rows: [{ insumo_id: '7' }, { insumo_id: 8 }] };
      return { rows: [], rowCount: 1 };
    },
  };
  const r = await puenteReal.sacarMaxirestDeCostos(cliente, 147, { comprobante: 'A000200069930', codigo: '150', fechas: ['2026-11-20'] });
  assert.deepStrictEqual(r, { base: 'A-2-69930', proveedorId: 150, insumos: [7, 8] });
  assert.deepStrictEqual(consultas[0].values, [147, 150, 'A-2-69930', true, ['2026-11-20']]);
  assert.ok(/DELETE FROM purchase_items/.test(consultas[2].text));
  assert.ok(/DELETE FROM purchases/.test(consultas[3].text));
  // Un ticket: además tiene que coincidir alguna fecha.
  consultas.length = 0;
  await puenteReal.sacarMaxirestDeCostos(cliente, 147, { comprobante: 'Z125224112026', codigo: '150', fechas: ['2026-11-24'] });
  assert.strictEqual(consultas[0].values[3], false);
});
