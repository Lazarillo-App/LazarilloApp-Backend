// Detalle de «según recetas» por receta (Diego 17/12/2026): la suma por receta tiene que dar
// exactamente lo que muestra la fila de «A revisar». Corre sin base: se reemplaza el pool.
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const path = require('node:path');

const dbPath = require.resolve(path.join(__dirname, '../config/db'));
const costoPath = path.join(__dirname, 'costoRecetaService.js');

const datos = {
  recetas: [
    { id: 1, article_id: 10, insumo_id: null, business_id: 7, porciones: 1, costo_total: 400 },   // Hamburguesa con papas
    { id: 2, article_id: 11, insumo_id: null, business_id: 7, porciones: 1, costo_total: 250 },   // Porción de papas
    { id: 3, article_id: null, insumo_id: 2, business_id: 7, porciones: 2, costo_total: 600 },    // Elaborado: papas fritas (rinde 2)
    { id: 4, article_id: 12, insumo_id: null, business_id: 7, porciones: 1, costo_total: 200 },   // Guarnición (va a $ 0)
  ],
  lineas: [
    { receta_id: 1, insumo_id: 2, article_ref_id: null, costo: 300 },   // 1 porción de papas fritas
    { receta_id: 1, insumo_id: 3, article_ref_id: null, costo: 100 },   // pan
    { receta_id: 2, insumo_id: 1, article_ref_id: null, costo: 250 },   // 0,25 kg de papa
    { receta_id: 3, insumo_id: 1, article_ref_id: null, costo: 600 },   // 0,6 kg de papa → 2 porciones
    { receta_id: 4, insumo_id: 1, article_ref_id: null, costo: 200 },
  ],
  insumos: [
    { id: 1, nombre: 'Papa', unidad_med: 'KG', rubro: 'Verdura', precio: 1000 },
    { id: 2, nombre: 'Papas fritas', unidad_med: 'U', rubro: 'Elaborados', precio: 300 },
    { id: 3, nombre: 'Pan', unidad_med: 'U', rubro: 'Panadería', precio: 100 },
  ],
  fechas: ['2026-11-17', '2026-11-24', '2026-12-01', '2026-12-08'].flatMap((f) => [
    { insumo_id: 1, fecha: f, proveedor_id: 5 }, { insumo_id: 3, fecha: f, proveedor_id: 5 }]),
  compras: ['2026-11-17', '2026-11-24', '2026-12-01', '2026-12-08'].flatMap((f) => [
    { insumo_id: 1, fecha: f, cant: 20, pesos: 20000 }, { insumo_id: 3, fecha: f, cant: 50, pesos: 5000 }]),
  ventas: [
    { article_id: 10, day: '2026-11-25', nombre: 'Hamburguesa con papas', u: 30, imp: 300000 },
    { article_id: 10, day: '2026-12-05', nombre: 'Hamburguesa con papas', u: 10, imp: 100000 },
    { article_id: 11, day: '2026-11-30', nombre: 'Porción de papas', u: 12, imp: 60000 },
    { article_id: 11, day: '2026-10-01', nombre: 'Porción de papas', u: 99, imp: 1 },          // fuera de la ventana
    { article_id: 12, day: '2026-11-30', nombre: 'Guarnición', u: 40, imp: 0 },               // sin precio: no suma
    { article_id: 11, day: '2026-12-09', nombre: 'Porción de papas', u: 5, imp: 25000 },       // después de lo cargado
  ],
  salidas: [{ article_id: 10, day: '2026-12-02', u: 3 }],
};

const pool = {
  query: async (sql) => {
    if (/FROM recetas WHERE/.test(sql)) return { rows: datos.recetas };
    if (/FROM receta_items/.test(sql)) return { rows: datos.lineas };
    if (/FROM insumos i/.test(sql)) return { rows: datos.insumos };
    if (/LEFT JOIN purchases/.test(sql)) return { rows: datos.fechas };
    if (/FROM purchase_items/.test(sql)) return { rows: datos.compras };
    if (/FROM sales_daily_items/.test(sql)) return { rows: datos.ventas };
    if (/FROM stock_salidas/.test(sql)) return { rows: datos.salidas };
    if (/FROM insumo_equivalencias/.test(sql)) return { rows: [{ nombre: 'Porción', contenido: 300, unidad: 'gr' }] };
    if (/FROM insumos WHERE id/.test(sql)) return { rows: [{ unidad_med: 'K', contenido_envase: null, unidad_envase: null }] };
    throw new Error(`consulta no esperada: ${sql}`);
  },
};
require.cache[dbPath] = { id: dbPath, filename: dbPath, loaded: true, exports: pool };
require.cache[costoPath] = { id: costoPath, filename: costoPath, loaded: true, exports: { getOrgBizIds: async () => [7] } };

const { consumoInsumos } = require('./consumoInsumos');

test('la suma por receta da lo mismo que «según recetas»', async () => {
  const todo = await consumoInsumos({ businessId: 7, hasta: '2026-12-10' });
  const papa = todo.insumos.find((r) => r.insumo_id === 1);
  assert.strictEqual(papa.estado, 'ok');
  const det = await consumoInsumos({ businessId: 7, hasta: '2026-12-10', detalleInsumoId: 1 });
  assert.strictEqual(det.desde, papa.desde);
  assert.strictEqual(det.hasta, papa.hasta);
  assert.ok(Math.abs(det.suma_unidades - papa.segun_recetas) < 1e-9, `${det.suma_unidades} vs ${papa.segun_recetas}`);
  // «Porción» = 300 gr = 0,3 kg de papa: el detalle la traduce a la unidad de compra.
  assert.strictEqual(det.insumo.equivalencia.nombre, 'Porción');
  assert.ok(Math.abs(det.insumo.equivalencia.en_unidad - 0.3) < 1e-9);

  const hamb = det.recetas.find((r) => r.article_id === 10);
  // 30 + 10 vendidas + 3 salidas, 0,3 kg cada una (media receta de papas fritas de 0,6 kg).
  assert.strictEqual(hamb.vendidas, 40);
  assert.strictEqual(hamb.salidas, 3);
  assert.ok(Math.abs(hamb.por_unidad - 0.3) < 1e-9);
  assert.ok(Math.abs(hamb.unidades - 12.9) < 1e-9);
  assert.deepStrictEqual(hamb.via.map((v) => v.camino), [['Papas fritas']]);

  const porcion = det.recetas.find((r) => r.article_id === 11);
  assert.strictEqual(porcion.vendidas, 12);   // ni la de octubre ni la posterior a lo cargado
  assert.ok(Math.abs(porcion.unidades - 3) < 1e-9);

  const guarn = det.recetas.find((r) => r.article_id === 12);
  assert.strictEqual(guarn.vendidas, 0);
  assert.strictEqual(guarn.sin_precio, 40);
  assert.strictEqual(guarn.unidades, 0);
  assert.strictEqual(det.recetas[0].article_id, 10);   // de mayor a menor
});
