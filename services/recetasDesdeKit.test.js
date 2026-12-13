// services/recetasDesdeKit.test.js
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { evaluarNovedadesPorCarril } = require('./recetasDesdeKit');
const { debeDescartarMatchInsumo } = require('./purchasesStore');

test('evaluarNovedadesPorCarril detecta compras atrasadas aunque ventas ya haya corrido después', () => {
  const r = evaluarNovedadesPorCarril({
    cargaVentas: '2026-12-11T10:55:00Z',
    cargaCompras: '2026-12-11T10:55:00Z',
    cargaStock: '2026-12-11T10:55:00Z',
    pasadaVentas: '2026-12-11T11:20:00Z',
    pasadaCompras: '2026-12-10T11:20:00Z',
    pasadaStock: '2026-12-11T11:20:00Z',
    tieneStock: true,
  });
  assert.equal(r.hay, true);
  assert.equal(r.ventas, false);
  assert.equal(r.compras, true);
  assert.equal(r.stock, false);
});

test('evaluarNovedadesPorCarril detecta primera corrida de compras aunque ventas exista', () => {
  const r = evaluarNovedadesPorCarril({
    cargaVentas: '2026-12-11T10:55:00Z',
    cargaCompras: '2026-12-11T10:55:00Z',
    cargaStock: null,
    pasadaVentas: '2026-12-11T11:20:00Z',
    pasadaCompras: null,
    pasadaStock: null,
    tieneStock: true,
  });
  assert.deepEqual(r, { hay: true, ventas: false, compras: true, stock: false });
});

test('evaluarNovedadesPorCarril devuelve hay=false cuando los 3 carriles están al día', () => {
  const r = evaluarNovedadesPorCarril({
    cargaVentas: '2026-12-11T10:55:00Z',
    cargaCompras: '2026-12-11T10:55:00Z',
    cargaStock: '2026-12-11T10:55:00Z',
    pasadaVentas: '2026-12-11T11:20:00Z',
    pasadaCompras: '2026-12-11T11:21:00Z',
    pasadaStock: '2026-12-11T11:22:00Z',
    tieneStock: true,
  });
  assert.deepEqual(r, { hay: false, ventas: false, compras: false, stock: false });
});

test('debeDescartarMatchInsumo conserva compras reales (ej. Barbacoa 3 kg con m0 coincidente o suba < 10x)', () => {
  // Caso real Comercio 210: Barbacoa 3 kg ($4.501,95 -> $16.003,81, m0 = $16.003,81)
  assert.equal(
    debeDescartarMatchInsumo({ precioUnitario: 16003.81, mediana: 4501.95, precioM0: 16003.81 }),
    false
  );
  // Suba por inflación / cambio de envase sin m0 (< 10x): no debe bloquear compras futuras
  assert.equal(
    debeDescartarMatchInsumo({ precioUnitario: 18000, mediana: 4500, precioM0: null }),
    false
  );
  // Factura cargada en Lazarillo: nunca se descarta
  assert.equal(
    debeDescartarMatchInsumo({ precioUnitario: 500000, mediana: 1000, precioM0: 1000, source: 'lazarillo' }),
    false
  );
});

test('debeDescartarMatchInsumo sigue bloqueando cruces de código con gastos administrativos (>= 10x y lejos de m0)', () => {
  // "Diseño Gráfico" $500.000 chocando por código con "Barril Golden" $1.000 (m0 = $1.000)
  assert.equal(
    debeDescartarMatchInsumo({ precioUnitario: 500000, mediana: 1000, precioM0: 1000 }),
    true
  );
  // Sin m0 y salto >= 10x: bloqueado
  assert.equal(
    debeDescartarMatchInsumo({ precioUnitario: 25000, mediana: 1000, precioM0: null }),
    true
  );
});

test('evaluarNovedadesPorCarril no repite compras ni stock sin fin si ya corrieron en memoria sin dejar filas', () => {
  const yaCorrioVacio = evaluarNovedadesPorCarril({
    cargaVentas: '2026-12-11T10:55:00Z',
    cargaCompras: '2026-12-11T10:55:00Z',
    cargaStock: '2026-12-11T10:55:00Z',
    pasadaVentas: '2026-12-11T11:20:00Z',
    pasadaCompras: null,
    pasadaStock: null,
    corridaComprasMem: '2026-12-11T11:20:30Z',
    corridaStockMem: '2026-12-11T11:20:40Z',
    tieneStock: false,
  });
  assert.deepEqual(yaCorrioVacio, { hay: false, ventas: false, compras: false, stock: false });

  // Si luego entra una carga más nueva del kit, vuelve a quedar pendiente
  const nuevaCarga = evaluarNovedadesPorCarril({
    cargaVentas: '2026-12-11T10:55:00Z',
    cargaCompras: '2026-12-12T10:55:00Z',
    cargaStock: '2026-12-11T10:55:00Z',
    pasadaVentas: '2026-12-11T11:20:00Z',
    pasadaCompras: null,
    pasadaStock: null,
    corridaComprasMem: '2026-12-11T11:20:30Z',
    corridaStockMem: '2026-12-11T11:20:40Z',
    tieneStock: false,
  });
  assert.deepEqual(nuevaCarga, { hay: true, ventas: false, compras: true, stock: false });
});

test('debeDescartarMatchInsumo (prueba Barbacoa sin m0): conserva suba de 5x y descarta suba de 12x', () => {
  assert.equal(
    debeDescartarMatchInsumo({ precioUnitario: 22500, mediana: 4500, precioM0: null }),
    false
  );
  assert.equal(
    debeDescartarMatchInsumo({ precioUnitario: 54000, mediana: 4500, precioM0: null }),
    true
  );
});
