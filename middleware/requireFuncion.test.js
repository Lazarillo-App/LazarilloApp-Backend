const test = require('node:test');
const assert = require('node:assert');
const { todasOcultas, AREA_DE } = require('./requireFuncion');
const { IDS_FUNCIONES } = require('../services/ajustesService');

test('corta solo si todas las funciones pedidas (o su área) están ocultas', () => {
  assert.strictEqual(todasOcultas([], ['rrhh']), false);
  assert.strictEqual(todasOcultas(['administracion'], ['conciliacion', 'clientes']), true);
  assert.strictEqual(todasOcultas(['clientes'], ['conciliacion', 'clientes']), false);
  assert.strictEqual(todasOcultas(['clientes'], ['clientes']), true);
  assert.strictEqual(todasOcultas(['operacion'], ['produccion']), true);
  assert.strictEqual(todasOcultas(['operacion'], ['mantenimiento']), true);
  assert.strictEqual(todasOcultas(['operacion'], ['rrhh']), false);
  assert.strictEqual(todasOcultas(['rrhh'], ['rrhh-nomina']), true);
  assert.strictEqual(todasOcultas(['rrhh'], ['rrhh-cronogramas', 'rrhh-liquidacion', 'rrhh-fichaje']), true);
  assert.strictEqual(todasOcultas(['rrhh-nomina'], ['rrhh-cronogramas']), false);
  assert.strictEqual(todasOcultas(['tableros'], ['produccion']), false);
});

test('#189: todas las funciones válidas están en IDS_FUNCIONES y tienen área en AREA_DE', () => {
  const areas = new Set(['operacion', 'rrhh', 'rentabilidad', 'administracion']);
  for (const id of ['produccion', 'mantenimiento', 'rrhh-cronogramas', 'rrhh-nomina', 'rrhh-liquidacion', 'rrhh-fichaje']) {
    assert.ok(IDS_FUNCIONES.includes(id), `falta ${id} en IDS_FUNCIONES`);
    assert.ok(AREA_DE[id], `falta ${id} en AREA_DE`);
  }
  for (const id of IDS_FUNCIONES) {
    if (!areas.has(id)) assert.ok(AREA_DE[id], `función ${id} sin área en AREA_DE`);
  }
});
