'use strict';
// Una receta no puede contenerse a sí misma (Diego 17/12/2026).
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

// recetaWrite requiere la conexión real; acá solo se prueban los validadores con una db falsa.
for (const [rel, exp] of [
  ['../config/db', {}],
  ['./linkPropagation', { propagateRecipe: async () => {} }],
  ['./costoRecetaService', { recalcularCostoReceta: async () => {}, propagarCostoInsumo: async () => {} }],
  ['./unidades', { normalizarCantidadUnidad: (c, u, k) => ({ cantidad: c, unidad: u, costoUnitario: k }) }],
  ['./audit/auditLog', { logAudit: async () => {} }],
]) {
  const file = require.resolve(path.join(__dirname, rel));
  require.cache[file] = { id: file, filename: file, loaded: true, exports: exp };
}
const { validarElaboradoSinSiMismo, validarArticuloSinSiMismo } = require('./recetaWrite');

// db falsa: `ciclo` = origen que el CTE recursivo devolvería (o null si no hay ciclo).
const dbFalsa = ({ ciclo = null } = {}) => {
  const llamadas = [];
  return {
    llamadas,
    query: async (sql) => {
      llamadas.push(sql);
      if (/WITH RECURSIVE/.test(sql)) return { rows: ciclo != null ? [{ origen: ciclo }] : [] };
      if (/FROM insumos/.test(sql) || /FROM maxi_articles/.test(sql) || /FROM app_articles/.test(sql)) return { rows: [{ nombre: 'Cubierto' }] };
      return { rows: [] };
    },
  };
};

test('elaborado: rechaza llevarse a sí mismo', async () => {
  await assert.rejects(
    validarElaboradoSinSiMismo({ bizId: 210, insumoId: 320517, items: [{ supplyId: 320517, cantidad: 1 }], db: dbFalsa() }),
    (e) => e.status === 400 && e.code === 'receta_contiene_si_misma' && /Cubierto/.test(e.message));
});

test('elaborado: un renglón en cantidad 0 no cuenta (no se guarda)', async () => {
  const db = dbFalsa();
  await validarElaboradoSinSiMismo({ bizId: 210, insumoId: 5, items: [{ supplyId: 5, cantidad: 0 }], db });
  assert.equal(db.llamadas.length, 0);
});

test('elaborado: rechaza el ciclo indirecto (A lleva B y B lleva A)', async () => {
  await assert.rejects(
    validarElaboradoSinSiMismo({ bizId: 1, insumoId: 10, items: [{ supplyId: 20, cantidad: 2 }], db: dbFalsa({ ciclo: 20 }) }),
    (e) => e.code === 'receta_contiene_si_misma' && /ya lleva/.test(e.message));
});

test('elaborado: sin ciclo, pasa', async () => {
  await validarElaboradoSinSiMismo({ bizId: 1, insumoId: 10, items: [{ supplyId: 20, cantidad: 2 }], db: dbFalsa() });
});

test('artículo: rechaza la promo que se incluye a sí misma', async () => {
  await assert.rejects(
    validarArticuloSinSiMismo({ bizId: 190, articleId: 17, items: [{ articleRefId: 17, cantidad: 1 }], db: dbFalsa() }),
    (e) => e.code === 'receta_contiene_si_misma');
});

test('artículo: un insumo con el mismo nombre (reventa) no es él mismo', async () => {
  const db = dbFalsa();
  await validarArticuloSinSiMismo({ bizId: 190, articleId: 17, items: [{ supplyId: 17, cantidad: 1 }], db });
  assert.equal(db.llamadas.length, 0);
});
