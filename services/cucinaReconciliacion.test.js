'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  codigoPosDe,
  esIdConOffset,
  candidatosIdDesdeCodigoPos,
} = require('../utils/codigoPosArticulo');
const { clasificarDuplicadosCucina } = require('./cucinaReconciliacion');
const { _resolverArticuloIdImportado } = require('./csvArticulosImportService');

test('codigoPosDe devuelve el código corto del POS para Cucina, Waitry y Wona', () => {
  assert.equal(codigoPosDe(700000227, { codigo: '227' }, 'cucina'), '227');
  assert.equal(codigoPosDe(700000227), '227');
  assert.equal(codigoPosDe(600000042), '42');
  assert.equal(codigoPosDe(800000105), '105');
  assert.equal(codigoPosDe(1565), '1565');
  assert.equal(codigoPosDe(-12), null);
  assert.equal(esIdConOffset(700000227), true);
  assert.equal(esIdConOffset(1565), false);
});

test('candidatosIdDesdeCodigoPos arma los IDs posibles desde un código corto', () => {
  assert.deepEqual(candidatosIdDesdeCodigoPos('227'), [227, 700000227, 600000227, 800000227]);
  assert.deepEqual(candidatosIdDesdeCodigoPos('700000227'), [700000227]);
  assert.deepEqual(candidatosIdDesdeCodigoPos('abc'), []);
});

test('clasificarDuplicadosCucina separa exactos, mismo nombre, mismo código distinto nombre y sin par', () => {
  const filas = [
    // Exacto (código 50 + mismo nombre normalizado, con tildes/espacios)
    { articulo_id: 50, nombre: 'Lomo Completo Tradicional', origen: 'csv', categoria: 'Sandwiches', subrubro: 'Cocina', precio: 12000 },
    { articulo_id: 700000050, nombre: 'LOMO  COMPLETO TRADICIONAL', nombre_maxi: 'LOMO COMPLETO TRADICIONAL', origen: 'cucina', raw: { codigo: '50' }, precio: 12500 },
    // Mismo nombre con otro código (revisión manual)
    { articulo_id: 12, nombre: 'Empanada de Carne', origen: 'csv', precio: 1800 },
    { articulo_id: 700000412, nombre: 'EMPANADA DE CARNE', origen: 'cucina', raw: { codigo: '412' }, precio: 2000 },
    // Mismo código con distinto nombre (NO se une automáticamente)
    { articulo_id: 99, nombre: 'Coca Cola Chica', origen: 'csv', precio: 2500 },
    { articulo_id: 700000099, nombre: 'AGUA CON GAS', origen: 'cucina', raw: { codigo: '99' }, precio: 2100 },
    // Sin par en Cucina
    { articulo_id: 300, nombre: 'Plato Descontinuado', origen: 'csv', precio: 9000 },
    // Manual (id negativo: se ignora acá, lo maneja manualReconciliation)
    { articulo_id: -5, nombre: 'Promo Interna', origen: 'manual', precio: 5000 },
    // Artículo solo de Cucina (no cuenta como importado)
    { articulo_id: 700000227, nombre: 'MENU DEL DIA', origen: 'cucina', raw: { codigo: '227' }, precio: 15000 },
  ];

  const res = clasificarDuplicadosCucina(filas, { recetasSet: new Set([50, 12, 300]) });

  assert.equal(res.resumen.total_importados, 4);
  assert.equal(res.resumen.total_cucina, 4);
  assert.equal(res.resumen.exactos, 1);
  assert.equal(res.resumen.mismo_nombre_distinto_codigo, 1);
  assert.equal(res.resumen.mismo_codigo_distinto_nombre, 1);
  assert.equal(res.resumen.sin_par, 1);
  assert.equal(res.resumen.sin_gemelo_exacto, 3);

  assert.equal(res.exactos[0].oldId, 50);
  assert.equal(res.exactos[0].newId, 700000050);
  assert.equal(res.exactos[0].tiene_receta, true);

  assert.equal(res.mismo_nombre_distinto_codigo[0].oldId, 12);
  assert.equal(res.mismo_nombre_distinto_codigo[0].candidatos_cucina[0].newId, 700000412);
  assert.equal(res.mismo_nombre_distinto_codigo[0].candidatos_cucina[0].codigo_pos, '412');

  assert.equal(res.mismo_codigo_distinto_nombre[0].oldId, 99);
  assert.equal(res.mismo_codigo_distinto_nombre[0].newId, 700000099);

  assert.equal(res.sin_par[0].oldId, 300);
});

test('resolverArticuloIdImportado evita duplicar cuando el negocio usa Cucina', () => {
  // Negocio con Cucina conectado: código 227 del CSV va directo a 700000227
  const r1 = _resolverArticuloIdImportado(227, { posOffset: 700_000_000, existingIds: new Set([700000227]) });
  assert.equal(r1.articulo_id, 700000227);
  assert.equal(r1.raw.codigo, '227');

  // Producto nuevo en CSV para negocio con Cucina: también nace en 700000350
  const r2 = _resolverArticuloIdImportado(350, { posOffset: 700_000_000, existingIds: new Set([700000227]) });
  assert.equal(r2.articulo_id, 700000350);
  assert.equal(r2.raw.codigo, '350');

  // Negocio sin offset (MaxiRest): conserva el código tal cual
  const r3 = _resolverArticuloIdImportado(227, { posOffset: 0, existingIds: new Set() });
  assert.equal(r3.articulo_id, 227);

  // Manual (negativo): nunca se desplaza
  const r4 = _resolverArticuloIdImportado(-3, { posOffset: 700_000_000, existingIds: new Set() });
  assert.equal(r4.articulo_id, -3);
});
