// Tests de services/hoyEnTuNegocio.js (armarAvisos, sin base).
'use strict';
const { describe, expect, it } = require('./gestion/test-utils/vitest');
const { armarAvisos, armarVentas } = require('./hoyEnTuNegocio');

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
    expect(r.cargas[0]).toEqual({ tipo: 'carga', insumoId: 5, nombre: 'Leche', total: 68658.63, fechas: ['2026-11-07', '2026-11-18'], cantidades: [24, 48], recetas: 0, area: 'compras' });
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

describe('armarVentas', () => {
  const v = (id, nombre, q0, q1, m0, m1, extra = {}) => ({ article_id: id, nombre, pos: 3, q0, q1, m0, m1, desde: '2026-11-23', hasta: '2026-11-29', foto: null, ...extra });
  it('solo cambios de 20% o más con al menos 20 unidades', () => {
    const r = armarVentas([v(1, 'Milanesa', 25, 31, 100, 124), v(2, 'Combo', 11, 34, 160, 500), v(3, 'Agua', 5, 12, 10, 24)]);
    expect(r.map((x) => x.nombre)).toEqual(['Combo', 'Milanesa']);
    expect(r[0].pct).toBe(209.1);
  });
  it('ordena por el cambio en pesos y deja como mucho 3', () => {
    const r = armarVentas([v(1, 'A', 30, 10, 300, 100), v(2, 'B', 30, 50, 300, 900), v(3, 'C', 40, 20, 400, 200), v(4, 'D', 40, 60, 400, 500)]);
    expect(r.map((x) => x.nombre)).toEqual(['B', 'A', 'C']);
  });
  it('una semana sin ventas es −100% y la foto solo viaja si es un link', () => {
    const r = armarVentas([v(1, 'Menú Mila', 25, 0, 500, 0, { foto: 'data:image/jpeg;base64,xx' }), v(2, 'Pinta', 36, 19, 200, 100, { foto: 'https://x/y.jpg' })]);
    expect(r[0]).toMatchObject({ nombre: 'Menú Mila', pct: -100, foto: null, area: 'ventas' });
    expect(r[1].foto).toBe('https://x/y.jpg');
  });
});
