// Reconciliación de los avisos de aumento con el historial de precios (sin base de datos, para poder probarla).
'use strict';

const { sumarDias, diasEntre } = require('../../historialPrecios/calculo');

const CERCA = 28;             // un aviso a esta distancia de un aumento es ese aumento
const BLOQUEO = 14;           // un aumento a esta distancia de uno manual o descartado no se agrega

/**
 * Qué hay que cambiar en los avisos de un lugar para que coincidan con los aumentos del historial
 * (sin escribir). filas: las de gestion_aumentos_precio del lugar. Devuelve una lista de acciones:
 *  { accion: 'queda'|'corrige'|'descarta'|'agrega'|'omite', id?, fecha, ... }.
 */
function planificar(eventos, filas, { desde, protegido, hoy }) {
  const piso = desde > protegido ? desde : protegido;
  const activas = filas.filter((f) => f.origen === 'detectado' && !f.descartado && f.fecha >= protegido);
  const usadas = new Set();
  const acciones = [];
  for (const ev of eventos) {
    if (ev.fecha < piso) continue;
    const provisorio = diasEntre(ev.hasta, hoy) < 14; // el aumento puede seguir la semana que viene
    const tramoDesde = sumarDias(ev.desde, -7); const tramoHasta = sumarDias(ev.hasta, 13);
    const candidatas = activas.filter((f) => !usadas.has(f.id)
      && (Math.abs(diasEntre(f.fecha, ev.fecha)) <= CERCA || (f.fecha >= tramoDesde && f.fecha <= tramoHasta)));
    const dentro = (f) => f.fecha >= ev.desde && f.fecha <= sumarDias(ev.hasta, 6);
    // Primero un aviso que ya cae dentro del aumento (su fecha vale); si no, el más cercano.
    candidatas.sort((a, b) => (dentro(b) - dentro(a))
      || (Math.abs(diasEntre(a.fecha, ev.fecha)) - Math.abs(diasEntre(b.fecha, ev.fecha))) || (a.fecha < b.fecha ? -1 : 1));
    const datos = { pct: Number(ev.pct.toFixed(4)), provisorio, desde: ev.desde, hasta: ev.hasta, cambios: ev.cambios, detalle: ev.detalle };
    if (candidatas.length) {
      const f = candidatas[0];
      usadas.add(f.id);
      // Los otros avisos del mismo aumento sobran.
      for (const g of candidatas.slice(1)) {
        if (g.fecha >= tramoDesde && g.fecha <= tramoHasta) {
          usadas.add(g.id);
          if (g.fecha >= piso) acciones.push({ accion: 'descarta', id: g.id, fecha: g.fecha, antes: { pct: g.pct, provisorio: g.provisorio }, motivo: `es el mismo aumento del ${f.fecha}` });
        }
      }
      let fecha = f.fecha;
      if (!dentro(f) && !filas.some((x) => x.fecha === ev.fecha && x.id !== f.id)) fecha = ev.fecha;
      const igual = fecha === f.fecha && f.provisorio === provisorio && f.pct != null && Math.abs(Number(f.pct) - datos.pct) < 0.0005;
      acciones.push({ accion: igual ? 'queda' : 'corrige', id: f.id, fecha, ...datos, antes: { fecha: f.fecha, pct: f.pct, provisorio: f.provisorio, detalle: f.detalle } });
      continue;
    }
    const bloquea = filas.find((x) => (x.origen === 'manual' || x.descartado || x.fecha < protegido)
      && Math.abs(diasEntre(x.fecha, ev.fecha)) <= BLOQUEO);
    if (bloquea) acciones.push({ accion: 'omite', fecha: ev.fecha, ...datos, motivo: `cerca del ${bloquea.fecha} (${bloquea.descartado ? 'descartado' : bloquea.origen})` });
    else acciones.push({ accion: 'agrega', fecha: ev.fecha, ...datos });
  }
  for (const f of activas) {
    if (usadas.has(f.id) || f.fecha < piso) continue;
    acciones.push({ accion: 'descarta', id: f.id, fecha: f.fecha, antes: { pct: f.pct, provisorio: f.provisorio }, motivo: 'no hay cambios de precio en el historial' });
  }
  return acciones.sort((a, b) => (a.fecha < b.fecha ? -1 : 1));
}

module.exports = { planificar, CERCA, BLOQUEO };
