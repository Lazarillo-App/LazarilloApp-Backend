const test = require('node:test');
const assert = require('node:assert/strict');
const { calcularFinanciacion, cuotasManual, sumarMeses } = require('./prestamos-calc');

test('sumarMeses recorta al último día del mes', () => {
  assert.equal(sumarMeses('2026-01-31', 1), '2026-02-28');
  assert.equal(sumarMeses('2026-11-15', 2), '2027-01-15');
});

test('préstamo a mano: el costo se reparte parejo y la última cuota cierra los centavos', () => {
  const c = cuotasManual({ id: 7, fecha: '2026-03-10', recibido: 1000, total: 1300, cuotas: 3 });
  assert.equal(c.length, 3);
  assert.deepEqual(c.map((x) => x.fecha), ['2026-04-10', '2026-05-10', '2026-06-10']);
  assert.equal(c.reduce((s, x) => s + x.importe, 0), 1300);
  assert.equal(Math.round(c.reduce((s, x) => s + x.costo, 0) * 100) / 100, 300);
});

test('préstamo a mano: económico suma el costo, financiera suma lo que entró y resta la cuota', () => {
  const r = calcularFinanciacion({ anio: 2026, prestamos: [{ id: 1, origen: 'manual', fecha: '2026-01-05', recibido: 1000, total: 1200, cuotas: 2 }] });
  assert.equal(r.meses[1].recibido, 1000);
  assert.equal(r.meses[2].cuotas, 600);
  assert.equal(r.meses[2].costo, 100);
  assert.equal(r.meses[2].capital, 500);
  assert.equal(r.meses[2].costoEconomico, 100);
});

test('Mercado Pago con total cargado: la tasa sale de los préstamos', () => {
  const r = calcularFinanciacion({
    anio: 2026,
    prestamos: [{ origen: 'mp', ref: 'loan-1', fecha: '2026-01-10', recibido: 800, total: 1000 }],
    debitosMp: [{ ref: '11', fecha: '2026-02-01', importe: 100 }],
  });
  assert.equal(r.fuenteTasaMp, 'prestamos');
  assert.equal(r.meses[2].costo, 20);
  assert.equal(r.meses[2].capital, 80);
});

test('Mercado Pago sin total: se estima con las facturas de Mercado Crédito y no se duplica en el económico', () => {
  const r = calcularFinanciacion({
    anio: 2026,
    prestamos: [{ origen: 'mp', ref: 'loan-1', fecha: '2026-01-10', recibido: 800 }],
    debitosMp: [{ ref: '11', fecha: '2026-02-01', importe: 100 }, { ref: '12', fecha: '2026-09-01', importe: 200 }],
    facturasMC: { 9: 50 },
  });
  assert.equal(r.fuenteTasaMp, 'facturas');
  assert.equal(r.meses[2].costo, 25);
  assert.equal(r.meses[2].costoEconomico, 25); // febrero no tiene factura
  assert.equal(r.meses[9].costo, 50);
  assert.equal(r.meses[9].costoEconomico, 0); // la factura ya lo cubre
});

test('Mercado Pago sin total ni facturas: la cuota queda sin separar', () => {
  const r = calcularFinanciacion({ anio: 2026, prestamos: [{ origen: 'mp', ref: 'loan-1', fecha: '2026-01-10', recibido: 800 }], debitosMp: [{ ref: '11', fecha: '2026-02-01', importe: 100 }] });
  assert.equal(r.meses[2].sinSeparar, 100);
  assert.equal(r.meses[2].costoEconomico, 0);
});

test('una cuota detallada a mano reemplaza el reparto parejo', () => {
  const r = calcularFinanciacion({
    anio: 2026,
    prestamos: [{ id: 1, origen: 'manual', fecha: '2026-01-05', recibido: 1000, total: 1200, cuotas: 2 }],
    detalles: { 'manual:1:1': { interes: 70, impuestos: 15 } },
  });
  assert.equal(r.meses[2].costo, 85);
  assert.equal(r.meses[2].capital, 515);
  assert.equal(r.cuotas[0].detallada, true);
});

test('los pagos ya cargados en egresos no se restan dos veces', () => {
  const r = calcularFinanciacion({ anio: 2026, debitosMp: [{ ref: '11', fecha: '2026-10-01', importe: 100 }], pagosCargados: { 10: 250 } });
  assert.equal(r.meses[10].yaEnEgresos, 100);
});

test('los intereses ya cargados como gasto no se suman dos veces al económico, ni cambian la tasa', () => {
  const base = {
    anio: 2026,
    prestamos: [{ origen: 'mp', ref: 'loan-1', fecha: '2026-01-10', recibido: 800 }],
    debitosMp: [{ ref: '11', fecha: '2026-03-01', importe: 100 }, { ref: '12', fecha: '2026-04-01', importe: 100 }, { ref: '13', fecha: '2026-09-01', importe: 100 }],
    facturasMC: { 9: 50 },
  };
  const r = calcularFinanciacion({ ...base, interesesCargados: { 3: 20, 4: 80 } });
  assert.equal(r.tasaMp, calcularFinanciacion(base).tasaMp);
  assert.equal(r.meses[3].costo, 50);
  assert.equal(r.meses[3].interesesCargados, 20);
  assert.equal(r.meses[3].costoEconomico, 30);
  assert.equal(r.meses[4].costoEconomico, 0); // lo cargado cubre más que lo estimado: nunca negativo
});
