'use strict';

const { describe, it, expect } = require('../test-utils/vitest');
const { agruparDuplicados } = require('./duplicados');
const { buildPivotConditions } = require('./query-builders');
const { buildDetalleConditions } = require('./detalle-api');

const carga = (o) => ({ businessId: 210, branchId: null, comprobante: 'A002203755773', fecha: '2026-10-08', total: 1337501.71, lineas: 4, ...o });

describe('agruparDuplicados', () => {
  it('la factura de Comercio cargada a Mercado Pago y a Mercado Crédito: cuenta Mercado Pago', () => {
    const grupos = agruparDuplicados([
      carga({ codigo: '3172', proveedor: 'Mercado Credito', rowIds: ['b1', 'b2', 'b3', 'b4'] }),
      carga({ codigo: '214', proveedor: 'Mercado Pago', rowIds: ['a1', 'a2', 'a3', 'a4'] }),
    ]);
    expect(grupos.length).toBe(1);
    const [g] = grupos;
    expect(g.copias.map((c) => [c.proveedor, c.cuenta])).toEqual([['Mercado Pago', true], ['Mercado Credito', false]]);
    expect(g.copias[1].rowIds).toEqual(['b1', 'b2', 'b3', 'b4']);
  });

  it('mismo número con otra fecha u otro total no es la misma factura', () => {
    expect(agruparDuplicados([
      carga({ codigo: '214', rowIds: ['a'] }),
      carga({ codigo: '3172', fecha: '2026-11-08', rowIds: ['b'] }),
      carga({ codigo: '99', total: 10, rowIds: ['c'] }),
    ])).toEqual([]);
  });

  it('otro negocio con el mismo número no se mezcla', () => {
    expect(agruparDuplicados([carga({ codigo: '214', rowIds: ['a'] }), carga({ codigo: '3172', businessId: 147, rowIds: ['b'] })])).toEqual([]);
  });

  it('total en cero no cuenta como factura repetida', () => {
    expect(agruparDuplicados([carga({ codigo: '1', total: 0, rowIds: ['a'] }), carga({ codigo: '2', total: 0, rowIds: ['b'] })])).toEqual([]);
  });
});

describe('exclusión de copias en las consultas', () => {
  it('buildPivotConditions excluye los rowId pedidos', () => {
    const conds = buildPivotConditions({ businessId: 210, tableAlias: 'c', excluirRowIds: ['b1', 'b2'] });
    const ultima = conds[conds.length - 1];
    expect(ultima.sql).toContain('NOT (c."rowId" = ANY(?::text[]))');
    expect(ultima.values).toEqual([['b1', 'b2']]);
  });

  it('sin copias no agrega condición', () => {
    const sin = buildPivotConditions({ businessId: 210, tableAlias: 'c' }).map((c) => c.sql).join(' AND ');
    const vacio = buildPivotConditions({ businessId: 210, tableAlias: 'c', excluirRowIds: [] }).map((c) => c.sql).join(' AND ');
    expect(vacio).toBe(sin);
    expect(sin).not.toContain('ANY(');
  });

  it('el detalle excluye las mismas copias que el pivot', () => {
    const conds = buildDetalleConditions({ businessId: 210, year: 2026, excluirRowIds: ['b1'] });
    expect(conds.map((c) => c.sql).join(' AND ')).toContain('NOT (c."rowId" = ANY(?::text[]))');
  });
});
