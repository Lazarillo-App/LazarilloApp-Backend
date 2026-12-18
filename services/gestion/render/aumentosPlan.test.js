// node --test services/gestion/render/aumentosPlan.test.js
'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { planificar } = require('./aumentosPlan');

const ev = (fecha, desde, hasta, pct) => ({ fecha, desde, hasta, pct, cambios: 10, detalle: {} });
const fila = (id, fecha, extra = {}) => ({ id, fecha, origen: 'detectado', pct: 0.03, provisorio: false, descartado: false, detalle: {}, ...extra });
const opc = { desde: '2026-01-01', protegido: '2026-01-01', hoy: '2026-12-18' };
const por = (acciones) => Object.fromEntries(acciones.filter((a) => a.id).map((a) => [a.id, a]));

describe('planificar', () => {
  it('deja el aviso que cae en el aumento, descarta el repetido y el que no tiene cambios (caso Comercio)', () => {
    const a = planificar([ev('2026-11-09', '2026-11-09', '2026-11-16', 0.0791)],
      [fila(107, '2026-11-02', { provisorio: true }), fila(108, '2026-11-16'), fila(109, '2026-12-07', { provisorio: true })], opc);
    const p = por(a);
    assert.equal(p[108].accion, 'corrige');
    assert.equal(p[108].fecha, '2026-11-16');
    assert.equal(p[108].pct, 0.0791);
    assert.equal(p[107].accion, 'descarta');
    assert.equal(p[109].accion, 'descarta');
    assert.match(p[109].motivo, /no hay cambios/);
  });
  it('agrega el aumento que falta, pero no cerca de uno manual o descartado', () => {
    const a = planificar([ev('2026-06-08', '2026-06-08', '2026-06-08', 0.03), ev('2026-09-07', '2026-09-07', '2026-09-07', 0.04)],
      [fila(1, '2026-09-14', { origen: 'manual' })], opc);
    assert.deepEqual(a.map((x) => x.accion), ['agrega', 'omite']);
  });
  it('mueve a la fecha del aumento un aviso cercano que cae fuera', () => {
    const a = planificar([ev('2026-03-09', '2026-03-02', '2026-03-09', 0.06)], [fila(5, '2026-03-30')], opc);
    assert.equal(a[0].accion, 'corrige');
    assert.equal(a[0].fecha, '2026-03-09');
  });
  it('no toca los avisos de antes del comienzo del historial ni los manuales', () => {
    const a = planificar([], [fila(1, '2025-12-01'), fila(2, '2026-05-04', { origen: 'manual' })], opc);
    assert.deepEqual(a, []);
  });
});
