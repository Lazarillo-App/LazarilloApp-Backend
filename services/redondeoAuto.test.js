// node --test services/redondeoAuto.test.js
const test = require('node:test');
const assert = require('node:assert');
const { elegirRedondeo } = require('./redondeoAuto');

const serie = (n, f) => Array.from({ length: n }, (_, i) => f(i));

test('precios todos múltiplos de 500 → $ 500', () => {
  assert.deepStrictEqual(elegirRedondeo(serie(25, (i) => (i + 1) * 500)), { valor: 500, pct: 100, n: 25 });
});
test('96% múltiplos de 100 → $ 100', () => {
  assert.strictEqual(elegirRedondeo(serie(25, (i) => (i + 1) * 100 + (i === 0 ? 50 : 0))).valor, 100);
});
test('sin patrón (ninguno llega al 90%) → sin redondeo', () => {
  assert.strictEqual(elegirRedondeo(serie(25, (i) => i * 37 + 3)).valor, null);
});
test('menos de 20 artículos → no deduce nada', () => {
  assert.strictEqual(elegirRedondeo([100, 200, 300]), null);
});
test('ignora precios en cero, vacíos o no numéricos', () => {
  assert.strictEqual(elegirRedondeo([...serie(20, (i) => (i + 1) * 1000), 0, null, 'x']).valor, 1000);
});
