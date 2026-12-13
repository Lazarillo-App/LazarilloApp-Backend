'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { calcularObjetivos } = require('./gastos-estacional');

// Arma meses 'YYYY-MM' → { rubro: {...} } desde una función (t = año*12 + mes-1).
function armar(desde, hasta, f) {
  const meses = {};
  for (let t = desde; t < hasta; t++) meses[`${Math.floor(t / 12)}-${String((t % 12) + 1).padStart(2, '0')}`] = f(t);
  return meses;
}
const T = (a, m) => a * 12 + m - 1;
const personal = (sueldo, sac = 0, carga = 0) => ({ 'Gastos en Personal': { total: sueldo + sac + carga, sueldo, sac, carga, empleados: { 10: sueldo / 2, 20: sueldo / 2 } } });
const de = (r, rubro) => r.find((x) => x.rubro === rubro);

test('diciembre: piso legal = lo normal + medio sueldo de cada empleado + sus cargas', () => {
  const meses = armar(T(2026, 1), T(2026, 12), () => personal(100, 0, 25));
  const p = de(calcularObjetivos({ meses, anio: 2026, mes: 12 }), 'Gastos en Personal');
  assert.strictEqual(p.base, 125);
  assert.deepStrictEqual(p.sac, { monto: 50, cargas: 12.5, ratio: 0.25 });
  assert.strictEqual(p.objetivo, 187.5);
  assert.strictEqual(p.manda, 'piso');
});

test('sin cargas cargadas no se inventa un porcentaje', () => {
  const meses = armar(T(2026, 1), T(2026, 6), () => personal(100));
  const p = de(calcularObjetivos({ meses, anio: 2026, mes: 6 }), 'Gastos en Personal');
  assert.strictEqual(p.sac.cargas, 0);
  assert.strictEqual(p.objetivo, 150);
});

test('un empleado que ya no cobra no suma aguinaldo', () => {
  const meses = armar(T(2026, 7), T(2026, 12), (t) => ({ 'Gastos en Personal': { total: 100, sueldo: 100, sac: 0, carga: 0, empleados: t < T(2026, 10) ? { 10: 50, 20: 50 } : { 10: 100 } } }));
  const p = de(calcularObjetivos({ meses, anio: 2026, mes: 12 }), 'Gastos en Personal');
  assert.strictEqual(p.sac.monto, 25); // mediana de 10: (50,50,50,100,100) → 50
});

test('el mes siguiente al aguinaldo no queda inflado', () => {
  const meses = armar(T(2026, 3), T(2026, 7), (t) => personal(100, t === T(2026, 6) ? 50 : 0, t === T(2026, 6) ? 30 : 20));
  const p = de(calcularObjetivos({ meses, anio: 2026, mes: 7 }), 'Gastos en Personal');
  assert.strictEqual(Math.round(p.base), 120); // 120, sin los 50 de SAC ni sus 10 de cargas
});

test('enero mira octubre–diciembre del año anterior', () => {
  const meses = armar(T(2025, 10), T(2026, 1), () => ({ Servicios: { total: 30, sueldo: 0, sac: 0, carga: 0, empleados: {} } }));
  assert.strictEqual(de(calcularObjetivos({ meses, anio: 2026, mes: 1 }), 'Servicios').objetivo, 30);
});

test('suba de temporada: entra solo si se repite en los dos años anteriores', () => {
  const gas = (t, dosAnios) => ({ Servicios: { total: t % 12 === 6 && (dosAnios || t >= T(2025, 1)) ? 20 : 10, sueldo: 0, sac: 0, carga: 0, empleados: {} } });
  const con2 = calcularObjetivos({ meses: armar(T(2023, 12), T(2026, 7), (t) => gas(t, true)), anio: 2026, mes: 7 });
  assert.strictEqual(de(con2, 'Servicios').objetivo, 20);
  assert.strictEqual(de(con2, 'Servicios').ref.mes, 7);
  const con1 = calcularObjetivos({ meses: armar(T(2023, 12), T(2026, 7), (t) => gas(t, false)), anio: 2026, mes: 7 });
  assert.strictEqual(de(con1, 'Servicios').objetivo, 10);
});

test('un mes anterior a medio cargar no baja lo normal', () => {
  const meses = armar(T(2026, 5), T(2026, 12), (t) => ({ Servicios: { total: t === T(2026, 11) ? 3 : 10, sueldo: 0, sac: 0, carga: 0, empleados: {} } }));
  assert.strictEqual(de(calcularObjetivos({ meses, anio: 2026, mes: 12 }), 'Servicios').base, 10);
});

test('sin meses anteriores no proyecta', () => {
  assert.strictEqual(calcularObjetivos({ meses: {}, anio: 2026, mes: 12 }), null);
});
