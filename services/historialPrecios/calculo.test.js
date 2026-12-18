// node --test services/historialPrecios/calculo.test.js
'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const c = require('./calculo');
const { detectarSemanas } = require('../gestion/dashboard/aumentos');

// Ventas diarias de un canal: precio de lista con algún descuento suelto.
function serie(desde, dias, precioDe, { descuento = 0.7, cada = 5 } = {}) {
  const filas = [];
  for (let i = 0; i < dias; i++) {
    const f = c.sumarDias(desde, i);
    const p = precioDe(f);
    filas.push({ f, p, u: 3 });
    if (i % cada === 0) filas.push({ f, p: Math.round(p * descuento), u: 2 });
  }
  return filas;
}

describe('cambiosDelCanal', () => {
  it('encuentra los aumentos y su fecha, sin confundir los descuentos', () => {
    const filas = serie('2026-01-01', 200, (f) => (f < '2026-03-02' ? 1000 : f < '2026-06-15' ? 1200 : 1500));
    const { inicial, cambios } = c.cambiosDelCanal(filas);
    assert.equal(inicial, 1000);
    assert.deepEqual(cambios, [
      { fecha: '2026-03-02', anterior: 1000, nuevo: 1200 },
      { fecha: '2026-06-15', anterior: 1200, nuevo: 1500 },
    ]);
  });

  it('un precio distinto unos pocos días no es un cambio', () => {
    const filas = serie('2026-01-01', 120, () => 1000);
    filas.push({ f: '2026-02-10', p: 1300, u: 2 });
    assert.deepEqual(c.cambiosDelCanal(filas).cambios, []);
  });

  it('dos aumentos seguidos (a las 4 semanas) quedan los dos', () => {
    const filas = serie('2026-01-01', 160, (f) => (f < '2026-03-01' ? 1000 : f < '2026-03-29' ? 1100 : 1300));
    assert.deepEqual(c.cambiosDelCanal(filas).cambios.map((x) => x.nuevo), [1100, 1300]);
  });
});

describe('reconstruirArticulo', () => {
  it('elige el canal cuyo precio de hoy es el actual', () => {
    const filas = [
      ...serie('2026-01-01', 150, (f) => (f < '2026-04-01' ? 2000 : 2200)).map((x) => ({ ...x, k: 'SALON' })),
      ...serie('2026-01-01', 150, (f) => (f < '2026-04-10' ? 1600 : 1760)).map((x) => ({ ...x, k: 'MOSTRADOR' })),
    ];
    const r = c.reconstruirArticulo(filas, 2200, '2026-06-01');
    assert.equal(r.canal, 'SALON');
    assert.equal(r.escala, 1);
    assert.deepEqual(r.cambios, [{ fecha: '2026-04-01', anterior: 2000, nuevo: 2200 }]);
  });

  it('si ningún canal tiene el precio actual, lleva el más parecido a esa escala', () => {
    const filas = serie('2026-01-01', 150, (f) => (f < '2026-04-01' ? 1600 : 1800)).map((x) => ({ ...x, k: 'MOSTRADOR' }));
    const r = c.reconstruirArticulo(filas, 2250, '2026-06-01');
    assert.equal(r.escala, 1.25);
    assert.deepEqual(r.cambios, [{ fecha: '2026-04-01', anterior: 2000, nuevo: 2250 }]);
  });

  it('no arma nada con pocas ventas', () => {
    assert.equal(c.reconstruirArticulo([{ k: 'S', f: '2026-01-01', p: 100, u: 2 }], 100, '2026-06-01'), null);
  });
});

describe('precioEnFecha', () => {
  const h = [
    { fecha: '2026-03-01', precio_anterior: 1000, precio_nuevo: 1200 },
    { fecha: '2026-06-01', precio_anterior: 1200, precio_nuevo: 1500 },
  ];
  it('lee el precio vigente cada día', () => {
    assert.equal(c.precioEnFecha(h, '2026-01-15', 1500), 1000);
    assert.equal(c.precioEnFecha(h, '2026-03-01', 1500), 1200);
    assert.equal(c.precioEnFecha(h, '2026-05-31', 1500), 1200);
    assert.equal(c.precioEnFecha(h, '2026-12-01', 1500), 1500);
    assert.equal(c.precioEnFecha([], '2026-12-01', 900), 900);
  });
});

describe('detección de aumentos con el historial', () => {
  // 30 artículos: todos suben 10% el miércoles 11/11/2026; nada más cambia.
  const articulos = Array.from({ length: 30 }, (_, i) => ({
    codigo: String(i), grupo: i < 20 ? 'comidas' : 'bebidas', actual: 1100,
    historial: [{ fecha: '2026-11-11', precio_anterior: 1000, precio_nuevo: 1100 }],
    peso: () => 100 + i, cubierto: () => true,
  }));
  it('marca la semana del aumento y no las de alrededor', () => {
    const semanas = ['2026-11-02', '2026-11-09', '2026-11-30', '2026-12-07'];
    const { ventanas, subenSemanal } = c.ventanasDesdeHistorial(semanas, articulos);
    assert.deepEqual(detectarSemanas(ventanas, subenSemanal), ['2026-11-09']);
  });
  it('mide el aumento en total y por agrupación', () => {
    const { pct, detalle } = c.medirDesdeHistorial('2026-11-09', articulos);
    assert.ok(Math.abs(pct - 0.1) < 1e-9);
    assert.ok(Math.abs(detalle.comidas - 0.1) < 1e-9);
  });
  it('si solo sube un artículo no hay aumento', () => {
    const uno = articulos.map((a, i) => (i === 0 ? a : { ...a, actual: 1000, historial: [] }));
    const { ventanas, subenSemanal } = c.ventanasDesdeHistorial(['2026-11-09'], uno);
    assert.deepEqual(detectarSemanas(ventanas, subenSemanal), []);
  });
});

// Artículos con precio fijo salvo un aumento en una fecha (todos pesan lo mismo).
function articulos(n, cambios) {
  return Array.from({ length: n }, (_, k) => ({
    codigo: String(k), grupo: 'Comida', actual: 1000,
    historial: cambios.filter((x) => k < x.cuantos).map((x) => ({ fecha: x.fecha, precio_anterior: 1000, precio_nuevo: 1000 })),
    peso: () => 1, cubierto: () => true,
  }));
}

describe('aumentosPorSemana', () => {
  it('junta las semanas seguidas de un mismo aumento y no inventa uno donde no hay cambios', () => {
    // 30 artículos: 20 suben 5% la semana del 2/11 y 10 más la del 9/11; nada en diciembre.
    const arts = Array.from({ length: 30 }, (_, k) => {
      const fecha = k < 20 ? '2026-11-03' : '2026-11-10';
      return { codigo: String(k), grupo: 'Comida', actual: 1050,
        historial: [{ fecha, precio_anterior: 1000, precio_nuevo: 1050 }], peso: () => 1, cubierto: () => true };
    });
    const ev = c.aumentosPorSemana(['2026-11-02', '2026-11-09', '2026-12-07'], arts);
    assert.equal(ev.length, 1);
    assert.equal(ev[0].desde, '2026-11-02');
    assert.equal(ev[0].hasta, '2026-11-09');
    assert.equal(ev[0].fecha, '2026-11-02');
    assert.ok(Math.abs(ev[0].pct - 0.05) < 0.002);
  });
  it('un cambio chico de pocos artículos no es un aumento', () => {
    const arts = articulos(40, []);
    arts[0].historial = [{ fecha: '2026-12-08', precio_anterior: 1000, precio_nuevo: 1100 }];
    arts[0].actual = 1100;
    assert.deepEqual(c.aumentosPorSemana(['2026-12-07'], arts), []);
  });
});
