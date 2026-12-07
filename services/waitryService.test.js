// services/waitryService.test.js — funciones puras del conector de Waitry (sin red ni base).
const test = require('node:test');
const assert = require('node:assert/strict');
const w = require('./waitryService');

test('fechas y tramos de Waitry', () => {
  assert.deepEqual(w._fechaHoraAr({ date: '2026-12-01 21:15:30.000000', timezone: 'America/Argentina/Buenos_Aires' }), { day: '2026-12-01', hora: '21:15' });
  assert.deepEqual(w._fechaHoraAr('2026-12-02T01:30:00Z'), { day: '2026-12-01', hora: '22:30' });
  assert.equal(w._fechaHoraAr('invalida'), null);
  assert.deepEqual(w._tramos('2026-12-01', '2026-12-10', 7), [['2026-12-01', '2026-12-07'], ['2026-12-08', '2026-12-10']]);
  assert.equal(w._baseUrl('sandbox'), 'https://api.waitry.net/dev');
  assert.equal(w._baseUrl('prod'), 'https://api.waitry.net/1');
});

test('locales devueltos por login (places[] y defaultPlace)', () => {
  const ls = w._placesDeLogin({
    places: [
      { placeId: 101, name: 'Bar Palermo', address: 'Honduras 4500', published: true },
      { placeId: 101, name: 'Duplicado' },
      { placeId: 202, name: 'Bar Belgrano' },
    ],
  });
  assert.equal(ls.length, 2);
  assert.deepEqual(ls[0], { id: 101, nombre: 'Bar Palermo', direccion: 'Honduras 4500', publicado: true });
  assert.equal(ls[1].id, 202);

  const def = w._placesDeLogin({ defaultPlace: { placeId: 77, name: 'Local Único' } });
  assert.equal(def.length, 1);
  assert.equal(def[0].id, 77);
});

test('transformarOrdenes: agrupa Panel, ventas por artículo, productos y clientes; saltea canceladas y borrados', () => {
  const ordenes = [
    {
      orderId: 5001,
      timestamp: { date: '2026-12-01 20:10:00.000000', timezone: 'America/Argentina/Buenos_Aires' },
      paid: true,
      serviceChargeCount: 2,
      totalAmount: 19500,
      canceled: null,
      table: { name: 'Mesa 4', layout: { layoutId: 1, name: 'Salón', paymentElectronic: false } },
      orderUsers: [{ user: { email: 'ana@test.com', cellphone: '1155550000', person: { name: 'Ana', lastName: 'Gomez' } } }],
      orderItems: [
        { orderItemId: 1, count: 2, price: 8000, discount: 500, subtotal: 15500, deletedAt: null, item: { itemId: 12, name: 'Hamburguesa', price: 8000, externalCode: 'BUR-1' } },
        { orderItemId: 2, count: 1, price: 4000, discount: 0, subtotal: 4000, deletedAt: null, item: { itemId: 15, name: 'Pinta IPA', price: 4000 } },
        { orderItemId: 3, count: 1, price: 3000, discount: 0, subtotal: 3000, deletedAt: '2026-12-01 20:11:00', item: { itemId: 99, name: 'Borrado' } },
      ],
    },
    {
      orderId: 5002,
      timestamp: { date: '2026-12-01 21:30:00.000000', timezone: 'America/Argentina/Buenos_Aires' },
      paid: true,
      serviceChargeCount: 0,
      totalAmount: 8000,
      canceled: null,
      table: { name: 'Retirar', layout: { layoutId: 2, name: 'Take Away', paymentElectronic: true } },
      orderItems: [
        { orderItemId: 4, count: 1, price: 8000, discount: 0, subtotal: 8000, deletedAt: null, item: { itemId: 12, name: 'Hamburguesa', price: 8000, externalCode: 'BUR-1' } },
      ],
    },
    {
      orderId: 5003,
      timestamp: { date: '2026-12-01 22:00:00.000000', timezone: 'America/Argentina/Buenos_Aires' },
      paid: false,
      totalAmount: 50000,
      canceled: true,
      orderItems: [{ orderItemId: 5, count: 5, price: 10000, subtotal: 50000, item: { itemId: 12, name: 'Hamburguesa' } }],
    },
  ];

  const r = w._transformarOrdenes(ordenes, 101);
  // Panel: 2 filas (Salón + Take Away Pago electrónico), cancelada ignorada
  assert.equal(r.filasPanel.length, 2);
  assert.equal(r.filasPanel[0].rowId, 'waitry-101-2026-12-01-salon');
  assert.equal(r.filasPanel[0].importe, 19500);
  assert.equal(r.filasPanel[0].descuento, 500);
  assert.equal(r.filasPanel[0].cub, '2');
  assert.equal(r.filasPanel[1].rowId, 'waitry-101-2026-12-01-take-away-pago-electronico');
  assert.equal(r.filasPanel[1].cobro, 'Pago electrónico');
  assert.equal(r.filasPanel[1].importe, 8000);

  // Ventas por producto: Hamburguesa sumó 2 + 1 = 3 unidades ($ 23.500), borrado 99 ignorado
  const byId = new Map(r.ventasProducto.map((x) => [x.itemId, x]));
  assert.equal(byId.size, 2);
  assert.deepEqual(byId.get(12), { day: '2026-12-01', itemId: 12, qty: 3, amount: 23500 });
  assert.deepEqual(byId.get(15), { day: '2026-12-01', itemId: 15, qty: 1, amount: 4000 });
  assert.equal(w._articuloDe(12), 600000012);

  // Órdenes resumidas con datos del cliente
  assert.equal(r.ordenes.length, 2);
  assert.equal(r.ordenes[0].clienteNombre, 'Ana Gomez');
  assert.equal(r.ordenes[0].clienteEmail, 'ana@test.com');
  assert.equal(r.ordenes[0].clienteTelefono, '1155550000');
});

test('pedirOrdenesAdaptativo parte un tramo grande en mitades ante 5xx del servidor', async () => {
  const llamados = [];
  const res = await w._pedirOrdenesAdaptativo({
    desde: '2026-12-01',
    hasta: '2026-12-04',
    pedir: async (d, h) => {
      llamados.push(`${d}..${h}`);
      if (d === '2026-12-01' && h === '2026-12-04') {
        const err = new Error('500'); err.code = 'waitry_error_servidor'; throw err;
      }
      return [{ id: `${d}..${h}` }];
    },
  });
  assert.deepEqual(llamados, ['2026-12-01..2026-12-04', '2026-12-01..2026-12-02', '2026-12-03..2026-12-04']);
  assert.equal(res.length, 2);
});
