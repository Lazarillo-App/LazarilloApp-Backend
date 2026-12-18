// services/gestion/prestamos-calc.js
// Préstamos en el Panel (Diego 17/12/2026, «la opción simple»): de cada préstamo alcanza con
// saber cuánta plata entró y cuánto se devuelve en total. La diferencia es el costo financiero
// (intereses, IVA, sellos, seguros: todo junto por ahora) y se reparte parejo entre las cuotas.
// Cada cuota se puede detallar a mano (interés e impuestos); el detalle reemplaza el reparto parejo.
//
//   · Económico: el costo financiero de cada cuota es gasto, en el mes de la cuota.
//   · Financiera (bloque Financiación): entra el préstamo y sale la cuota entera
//     (capital + costo); lo que ya está cargado como pago en egresos se descuenta.
//
// Mercado Pago: los préstamos (lo que entró) y las cuotas (los débitos) se toman solos.
// Mercado Pago no dice a qué préstamo va cada débito ni cuánto se devuelve en total, así que la
// parte de costo de los débitos sale de los préstamos de Mercado Pago que tengan cargado el total
// a devolver; si ninguno lo tiene, se estima con las facturas de Mercado Crédito del año
// (facturas / débitos de los meses que tienen las dos cosas). Sin nada de eso, «sin separar».
//
// Las facturas de Mercado Crédito ya están en el económico: el gasto financiero que suma el
// bloque es solo lo que esas facturas no cubren (por mes).
// Puro: sin base, para poder probarlo.

const r2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
const num = (v) => (v == null || v === '' ? null : Number(v));

// 'YYYY-MM-DD' + k meses, con el día recortado al último del mes.
function sumarMeses(iso, k) {
  const [y, m, d] = iso.slice(0, 10).split('-').map(Number);
  const base = new Date(Date.UTC(y, m - 1 + k, 1));
  const ultimo = new Date(Date.UTC(base.getUTCFullYear(), base.getUTCMonth() + 1, 0)).getUTCDate();
  base.setUTCDate(Math.min(d, ultimo));
  return base.toISOString().slice(0, 10);
}

const costoTotal = (p) => (num(p.total) != null ? r2(num(p.total) - num(p.recibido)) : null);

// Cuotas de un préstamo cargado a mano: una por mes desde el mes siguiente al que entró.
function cuotasManual(p) {
  const n = Number(p.cuotas) || 0;
  const total = num(p.total);
  if (!n || total == null) return [];
  const importe = total / n;
  const costo = (total - num(p.recibido)) / n;
  const out = [];
  let acum = 0;
  let acumCosto = 0;
  for (let k = 1; k <= n; k++) {
    // La última cuota se lleva los centavos del redondeo.
    const imp = k === n ? r2(total - acum) : r2(importe);
    const cos = k === n ? r2(total - num(p.recibido) - acumCosto) : r2(costo);
    acum = r2(acum + imp);
    acumCosto = r2(acumCosto + cos);
    out.push({ ref: `manual:${p.id}:${k}`, prestamo: p.id, numero: k, fecha: sumarMeses(p.fecha, k), importe: imp, costo: cos });
  }
  return out;
}

// Parte de costo de los débitos de Mercado Pago: { tasa, fuente } o { tasa: null }.
function tasaMercadoPago(prestamosMp, debitosPorMes, facturasPorMes) {
  const conTotal = prestamosMp.filter((p) => num(p.total) != null && num(p.total) > 0);
  if (conTotal.length) {
    const total = conTotal.reduce((s, p) => s + num(p.total), 0);
    const costo = conTotal.reduce((s, p) => s + costoTotal(p), 0);
    return { tasa: Math.min(Math.max(costo / total, 0), 0.95), fuente: 'prestamos' };
  }
  let fac = 0;
  let deb = 0;
  for (let m = 1; m <= 12; m++) {
    const f = facturasPorMes[m] || 0;
    const d = debitosPorMes[m] || 0;
    if (f > 0 && d > 0) { fac += f; deb += d; }
  }
  if (deb > 0) return { tasa: Math.min(fac / deb, 0.95), fuente: 'facturas' };
  return { tasa: null, fuente: null };
}

const vacio = () => ({ recibido: 0, cuotas: 0, costo: 0, capital: 0, sinSeparar: 0, yaEnEgresos: 0, facturasMC: 0, interesesCargados: 0, costoEconomico: 0 });

// prestamos: [{ id, origen: 'manual'|'mp', ref, fecha, recibido, total, cuotas, entidad }] (todos los años)
// debitosMp: [{ ref, fecha, importe }] del año
// detalles: { [ref]: { interes, impuestos } }
// facturasMC: { [mes]: importe } — facturas de Mercado Crédito del año (ya en el económico)
// pagosCargados: { [mes]: importe } — pagos a Mercado Crédito o al proveedor de un préstamo, ya en egresos de la Financiera
// interesesCargados: { [mes]: importe } — intereses de préstamos ya cargados como gasto (p. ej. «gastos varios»);
//   ya están en el económico, así que se descuentan del costo estimado. No entran en la tasa.
function calcularFinanciacion({ anio, prestamos = [], debitosMp = [], detalles = {}, facturasMC = {}, pagosCargados = {}, interesesCargados = {} }) {
  const y = String(anio);
  const meses = {};
  for (let m = 1; m <= 12; m++) meses[m] = vacio();
  const mesDe = (iso) => (iso.slice(0, 4) === y ? Number(iso.slice(5, 7)) : null);

  const debitosPorMes = {};
  for (const d of debitosMp) {
    const m = mesDe(d.fecha);
    if (m) debitosPorMes[m] = (debitosPorMes[m] || 0) + Number(d.importe);
  }
  const mp = prestamos.filter((p) => p.origen === 'mp');
  const { tasa, fuente } = tasaMercadoPago(mp, debitosPorMes, facturasMC);

  const cuotas = [];
  for (const p of prestamos) {
    const m = mesDe(p.fecha);
    if (m) meses[m].recibido = r2(meses[m].recibido + Number(p.recibido));
    if (p.origen !== 'mp') for (const c of cuotasManual(p)) if (mesDe(c.fecha)) cuotas.push({ ...c, origen: 'manual' });
  }
  for (const d of debitosMp) {
    const importe = r2(d.importe);
    cuotas.push({ ref: d.ref, origen: 'mp', fecha: d.fecha, importe, costo: tasa == null ? null : r2(importe * tasa) });
  }

  let costoMpMes = {};
  for (const c of cuotas) {
    const det = detalles[c.ref];
    if (det) {
      c.interes = r2(det.interes);
      c.impuestos = r2(det.impuestos);
      c.costo = r2(c.interes + c.impuestos);
      c.detallada = true;
    }
    c.capital = c.costo == null ? null : r2(c.importe - c.costo);
    const m = mesDe(c.fecha);
    const mm = meses[m];
    mm.cuotas = r2(mm.cuotas + c.importe);
    if (c.costo == null) mm.sinSeparar = r2(mm.sinSeparar + c.importe);
    else {
      mm.costo = r2(mm.costo + c.costo);
      mm.capital = r2(mm.capital + c.capital);
      if (c.origen === 'mp') costoMpMes[m] = (costoMpMes[m] || 0) + c.costo;
    }
  }
  for (let m = 1; m <= 12; m++) {
    const mm = meses[m];
    mm.facturasMC = r2(facturasMC[m] || 0);
    // Lo que el bloque suma al económico: el costo de las cuotas menos lo que ya está por facturas.
    const costoMp = costoMpMes[m] || 0;
    const costoOtros = mm.costo - costoMp;
    mm.interesesCargados = r2(interesesCargados[m] || 0);
    mm.costoEconomico = r2(Math.max(0, costoOtros + Math.max(0, costoMp - mm.facturasMC) - mm.interesesCargados));
    // Lo ya cargado como pago no se vuelve a restar en la Financiera (nunca más que las cuotas).
    mm.yaEnEgresos = r2(Math.min(pagosCargados[m] || 0, mm.cuotas));
  }
  cuotas.sort((a, b) => (a.fecha < b.fecha ? -1 : a.fecha > b.fecha ? 1 : 0));
  return { anio: Number(anio), meses, cuotas, tasaMp: tasa == null ? null : Math.round(tasa * 10000) / 10000, fuenteTasaMp: fuente };
}

module.exports = { calcularFinanciacion, cuotasManual, sumarMeses, tasaMercadoPago, costoTotal };
