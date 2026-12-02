// Historial hacia atrás (02/12/2026): base en memoria y un sistema falso con historia desde una fecha.
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const path = require('path');

// Base en memoria con solo lo que usa historialAtras (integraciones_historial).
const filas = new Map();
const k = (s, b) => `${s}|${b}`;
require.cache[require.resolve(path.join(__dirname, '../config/db'))] = { exports: { query: async (sql, p) => {
  if (/^SELECT \* FROM integraciones_historial/.test(sql)) { const r = filas.get(k(p[0], p[1])); return { rows: r ? [{ ...r }] : [] }; }
  if (/^INSERT INTO integraciones_historial/.test(sql)) { if (!filas.has(k(p[0], p[1]))) filas.set(k(p[0], p[1]), { desde: p[2], completo: false, vacios: 0, tramos_n: 0, ultimo_error: null }); return { rows: [] }; }
  if (/SET desde = \$3::date, vacios = \$4/.test(sql)) { Object.assign(filas.get(k(p[0], p[1])), { desde: p[2], vacios: p[3] }); filas.get(k(p[0], p[1])).tramos_n++; return { rows: [] }; }
  if (/SET completo = TRUE/.test(sql)) { filas.get(k(p[0], p[1])).completo = true; return { rows: [] }; }
  if (/SET ultimo_error/.test(sql)) { filas.get(k(p[0], p[1])).ultimo_error = p[2]; return { rows: [] }; }
  if (/^DELETE FROM integraciones_historial/.test(sql)) { filas.delete(k(p[0], p[1])); return { rows: [] }; }
  throw new Error(`SQL no esperado: ${sql}`);
} } };
const h = require('./historialAtras');

test('va hacia atrás de a tramos, de a pocos por noche, y termina tras 3 tramos vacíos', async () => {
  const pedidos = [];
  // El sistema tiene datos desde el 2026-05-01; la primera conexión trajo desde el 2026-09-01.
  const traerTramo = async (a, b) => { pedidos.push([a, b]); return b >= '2026-05-01' ? 10 : 0; };
  const r1 = await h.avanzar({ source: 'x', bid: 1, inicio: '2026-09-01', largo: 31, maxTramos: 2, traerTramo });
  assert.equal(r1.tramos, 2);
  assert.equal(r1.completo, false);
  assert.deepEqual(pedidos[0], ['2026-08-01', '2026-08-31']);   // justo antes de lo ya traído, sin huecos
  assert.equal(pedidos[1][1], '2026-07-31');
  // noches siguientes: sigue donde quedó hasta quedarse sin historia
  let r;
  for (let i = 0; i < 6 && !(r && r.completo); i++) r = await h.avanzar({ source: 'x', bid: 1, inicio: '2099-01-01', largo: 31, maxTramos: 2, traerTramo });
  assert.equal(r.completo, true);
  const vacios = pedidos.filter(([, b]) => b < '2026-05-01');
  assert.equal(vacios.length, 3);                                  // frena tras 3 tramos sin nada
  const n = pedidos.length;
  const r2 = await h.avanzar({ source: 'x', bid: 1, largo: 31, maxTramos: 2, traerTramo });
  assert.equal(r2.completo, true);
  assert.equal(pedidos.length, n);                                 // completo: no pide más
  assert.equal((await h.estado('x', 1)).completo, true);
});

test('sin cupo: corta sin marcar error y sigue la noche siguiente desde el mismo lugar', async () => {
  let cupo = 1;
  const pedidos = [];
  const traerTramo = async (a, b) => {
    if (cupo-- <= 0) { const e = new Error('sin cupo'); e.code = 'sin_cupo'; throw e; }
    pedidos.push([a, b]); return 5;
  };
  const esSinCupo = (e) => e.code === 'sin_cupo';
  const r1 = await h.avanzar({ source: 'y', bid: 2, inicio: '2026-03-01', maxTramos: 5, traerTramo, esSinCupo });
  assert.equal(r1.tramos, 1);
  assert.equal(r1.cortado, 'sin_cupo');
  assert.equal((await h.estado('y', 2)).ultimo_error, null);
  cupo = 1;
  await h.avanzar({ source: 'y', bid: 2, maxTramos: 5, traerTramo, esSinCupo });
  assert.equal(pedidos[1][1], h._sumarDias(pedidos[0][0], -1));   // continúa justo antes del último tramo
});

test('error de verdad: queda anotado y no avanza', async () => {
  const r = await h.avanzar({ source: 'z', bid: 3, inicio: '2026-03-01', traerTramo: async () => { throw new Error('se cayó'); } });
  assert.equal(r.ok, false);
  const st = await h.estado('z', 3);
  assert.equal(st.ultimo_error, 'se cayó');
  assert.equal(st.desde, '2026-03-01');
});
