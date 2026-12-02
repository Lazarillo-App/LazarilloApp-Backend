// services/cucinaService.test.js — funciones puras del conector de Cucina (sin red ni base).
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const c = require('./cucinaService');

test('fechas: DD-MM-YYYY ↔ ISO', () => {
  assert.equal(c._aCucina('2026-07-05'), '05-07-2026');
  assert.equal(c._isoDeCucina('01-05-2026 13:15:07'), '2026-05-01');
  assert.equal(c._isoDeCucina('2026-05-01'), '2026-05-01');
  assert.equal(c._isoDeCucina('JULIO'), null);
});

test('tramos de 31 días cubren el rango sin huecos', () => {
  const t = c._tramos('2026-01-01', '2026-03-05', 31);
  assert.deepEqual(t[0], ['2026-01-01', '2026-01-31']);
  assert.equal(t[t.length - 1][1], '2026-03-05');
});

test('Panel: una fila por día y medio de cobro; cubiertos en la fila más grande; día sin cajas usa el resumen', () => {
  const cajas = [
    { fecha_inicio: '01-05-2026 13:15:07', detalle: [
      { tipo_movimiento: 'INICIO DE CAJA', cuenta_destino: 'CAJA', importe: 166410 },
      { tipo_movimiento: 'VENTAS', denominacion: 'VENTAS EN PESOS', cuenta_destino: 'CAJA', importe: 50000 },
      { tipo_movimiento: 'VENTAS', denominacion: 'VENTAS EN PEDIDOS YA ONLINE', cuenta_destino: 'PEDIDOS YA', importe: 141878 },
      { tipo_movimiento: 'SALDO FINAL', cuenta_destino: 'SALDOS DE CAJA', importe: 258110 },
    ] },
    { fecha_inicio: '01-05-2026 19:00:00', detalle: [
      { tipo_movimiento: 'VENTAS', denominacion: 'VENTAS EN PESOS', cuenta_destino: 'CAJA', importe: 20000 },
    ] },
  ];
  const resumen = c._porDiaDeResumen([
    { fecha_caja: '01-05-2026', cantidad_comensales: 42, cantidad_documentos: 30, ventas_totales: 211878 },
    { fecha_caja: '02-05-2026', cantidad_comensales: 10, cantidad_documentos: 8, ventas_totales: 90000 },
  ]);
  const f = c._filasPanel(cajas, resumen, 2013);
  assert.equal(f.length, 3);
  assert.equal(f[0].cobro, 'Pedidos ya online');
  assert.equal(f[0].importe, 141878);
  assert.equal(f[0].cub, '42');
  assert.equal(f[1].cobro, 'Pesos');
  assert.equal(f[1].importe, 70000);
  assert.equal(f[1].cub, null);
  assert.equal(f[2].fecha, '2026-05-02 12:00:00');
  assert.equal(f[2].importe, 90000);
  assert.equal(f[0].rowId, 'cucina-2013-2026-05-01-pedidos-ya-online');
});

test('respuestas reales de la API (02/12/2026): medios, sucursales y páginas', () => {
  assert.equal(c._medioDe({ denominacion: 'VENTAS EN EFECTIVO', cuenta_destino: 'CAJA' }), 'Efectivo');
  assert.equal(c._medioDe({ denominacion: 'VENTAS EN RAPPI', cuenta_destino: 'TRANSFERENCIA' }), 'Rappi');
  assert.equal(c._medioDe({ denominacion: 'VENTAS EN TARJETA (solo en el local)', cuenta_destino: 'TARJETA' }), 'Tarjeta (solo en el local)');
  assert.equal(c._medioDe({ cuenta_destino: 'CAJA' }), 'Efectivo');
  assert.deepEqual(c._sucursalesDe({ Sucursales: [{ ID: 2251, DENOMINACION: 'RENATO', ESTADO: 'S' }, { ID: 9, DENOMINACION: 'VIEJA', ESTADO: 'N' }] }).map((s) => [s.id, s.nombre]), [[2251, 'RENATO']]);
  assert.equal(c._hayMas({ hasMore: 0 }), false);
  assert.equal(c._hayMas({ hasMore: 1 }), true);
  assert.equal(c._hayMas({ has_more: 'true' }), true);
  assert.equal(c._hayMas({ has_more: 'false' }), false);
});

test('ventas por producto y día; artículo = 700000000 + código', () => {
  const v = c._ventasPorProducto([
    { fecha_caja: '02-05-2026', codigo: 56, descripcion: 'FLAT WHITE', cantidad: 142, costo_total: 28400, venta_total: 639000 },
    { fecha_caja: '02-05-2026', codigo: 56, descripcion: 'FLAT WHITE', cantidad: 1, costo_total: 200, venta_total: 4500 },
  ]);
  assert.equal(v.length, 1);
  assert.equal(v[0].qty, 143);
  assert.equal(v[0].amount, 643500);
  assert.equal(c._articuloDe('56'), 700000056);
  assert.equal(c._articuloDe('ABC'), null);
});

test('carta: productos con familia y precio; las opciones no son artículos', () => {
  const p = c._productosDeCarta({ Productos: [
    { Codigo: 186, Denominacion: 'Fatty melt', Familia: 'HAMBURGUESAS', Subfamilia: null, 'Precio Venta': 9000, Disponible: 'Si',
      'Grupos Opciones': [{ Opciones: [{ Codigo: 292, Denominacion: 'Sin cebolla' }] }] },
  ] });
  assert.equal(p.length, 1);
  assert.deepEqual(p[0], { codigo: '186', nombre: 'Fatty melt', familia: 'HAMBURGUESAS', subfamilia: null, precio: 9000, disponible: true });
});
