// Tests de services/hoyEnTuNegocio.js (armarAvisos, sin base).
'use strict';
const { describe, expect, it } = require('./gestion/test-utils/vitest');
const { armarAvisos } = require('./hoyEnTuNegocio');

const p = (id, nombre, antes, ahora, extra = {}) => ({ insumo_id: id, nombre, unidad: 'K', antes, ahora, n0: 3, n1: 3, desde: '2026-10-01', hasta: '2026-11-25', recetas: 4, ...extra });

describe('armarAvisos', () => {
  it('deja afuera cambios chicos y los de pocas compras', () => {
    const r = armarAvisos({ precios: [p(1, 'Tomate', 100, 142), p(2, 'Papa', 100, 105), p(3, 'Pepino', 100, 130, { n1: 1 })] });
    expect(r.cambios.map((c) => c.nombre)).toEqual(['Tomate']);
    expect(r.cambios[0].pct).toBe(42);
  });
  it('un insumo con carga para revisar no sale como cambio de precio', () => {
    const r = armarAvisos({
      precios: [p(5, 'Leche', 1875, 1669)],
      cargas: [{ insumo_id: 5, nombre: 'Leche', total: 68658.63, fecha_a: '2026-11-18', cant_a: 48, fecha_b: '2026-11-07', cant_b: 24 }],
    });
    expect(r.cambios.length).toBe(0);
    expect(r.cargas[0]).toEqual({ tipo: 'carga', insumoId: 5, nombre: 'Leche', total: 68658.63, fechas: ['2026-11-07', '2026-11-18'], cantidades: [24, 48], recetas: 0 });
  });
  it('primero lo que toca el Top 20, después el cambio más grande', () => {
    const r = armarAvisos({
      precios: [p(1, 'Tomate', 100, 120), p(2, 'Lechuga', 100, 60)],
      top: [{ insumo_id: 1, nombre: 'Milanesa', pos: 1 }],
    });
    expect(r.cambios.map((c) => c.nombre)).toEqual(['Tomate', 'Lechuga']);
    expect(r.cambios[0].top).toEqual([{ nombre: 'Milanesa', pos: 1 }]);
  });
  it('sin Top 20, las subas van antes que las bajas', () => {
    const r = armarAvisos({ precios: [p(1, 'Menta', 100, 55), p(2, 'Limón', 100, 118)] });
    expect(r.cambios.map((c) => c.nombre)).toEqual(['Limón', 'Menta']);
  });
  it('una carga por insumo, la más reciente', () => {
    const r = armarAvisos({ cargas: [
      { insumo_id: 7, nombre: 'Guantes', total: 10.5, fecha_a: '2026-11-10', cant_a: 2, fecha_b: '2026-10-01', cant_b: 1 },
      { insumo_id: 7, nombre: 'Guantes', total: 10.5, fecha_a: '2026-11-17', cant_a: 2, fecha_b: '2026-10-14', cant_b: 1 },
    ] });
    expect(r.cargas.length).toBe(1);
    expect(r.cargas[0].fechas).toEqual(['2026-10-14', '2026-11-17']);
  });
});
