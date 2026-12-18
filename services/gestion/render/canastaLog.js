// Deja en el log lo que muestra la Canasta de un lugar después de corregir los avisos de aumento
// (Diego 18/12/2026: «chequearme que ahora la canasta funcione bien»). Solo lee. Misma cuenta que la
// tarjeta del Panel (src/gestion/canasta.js del front: resumirCanasta con el mes en curso).
'use strict';

const pool = require('../../../config/db');
const api = require('../dashboard/resultados-api');
const { canastaMensual, acumulada, ventanaUltimoAumento } = require('../dashboard/canasta');

function extender(d, dEnCurso) {
  const ref = d.meses[d.meses.length - 1];
  const extra = dEnCurso.meses.filter((m) => m > ref);
  if (!extra.length) return null;
  const idx = extra.map((m) => dEnCurso.meses.indexOf(m));
  const porClave = new Map(dEnCurso.componentes.map((c) => [c.clave, c]));
  return {
    meses: [...d.meses, ...extra],
    componentes: d.componentes.map((c) => ({ ...c, variaciones: [...c.variaciones, ...idx.map((i) => porClave.get(c.clave)?.variaciones?.[i] ?? null)] })),
  };
}

const pct = (v) => (v == null ? '—' : `${(v * 100).toFixed(1).replace('.', ',')}%`);

async function registrar(businessId, branchId) {
  const { rows: [b] } = await pool.query('SELECT organization_id FROM app_businesses WHERE id = $1', [businessId]);
  if (!b?.organization_id) return null;
  const { rows: [o] } = await pool.query(
    'SELECT COUNT(*)::int AS n FROM gestion_render_origenes WHERE business_id = $1 AND branch_id IS NOT NULL', [businessId]);
  const sucursal = o.n === 0 ? undefined : branchId; // como el Panel: "todas" si el negocio no tiene otras sucursales
  const ahora = new Date(Date.now() - 3 * 3600 * 1000);
  const anio = ahora.getUTCFullYear(); const mesActual = ahora.getUTCMonth() + 1;
  const ref = mesActual === 1 ? { anio: anio - 1, mes: 12 } : { anio, mes: mesActual - 1 };
  const base = { organizationId: Number(b.organization_id), businessId, sucursal };
  const d = await api.obtenerCanasta({ ...base, ...ref });
  const dc = await api.obtenerCanasta({ ...base, anio, mes: mesActual });
  const serie = canastaMensual(d.componentes, d.meses.length);
  const ult = serie.length - 1;
  const v = ventanaUltimoAumento(d.meses, d.aumentos.map((a) => a.fecha));
  let desde = null; let conEnCurso = false;
  if (v.desdeIdx != null) {
    if (v.desdeIdx <= ult) desde = acumulada(serie, v.desdeIdx, ult);
    else {
      const ext = extender(d, dc);
      const serieExt = ext ? canastaMensual(ext.componentes, ext.meses.length) : null;
      if (serieExt && serieExt.length > v.desdeIdx) { desde = acumulada(serieExt, v.desdeIdx, serieExt.length - 1) ?? 0; conEnCurso = true; } else desde = 0;
    }
  }
  const comps = d.componentes.map((c) => `${c.clave} ${pct(c.variaciones[ult])}`).join(', ');
  const linea = `[aumentos] canasta negocio ${businessId}${branchId != null ? ` sucursal ${branchId}` : ''} a ${d.meses[ult]}: `
    + `mes ${pct(serie[ult])}, 12 meses ${pct(acumulada(serie, 0, ult))}, `
    + `último aumento ${v.base ?? 'ninguno'}${v.posterior ? ` (después: ${v.posterior})` : ''}, desde el aumento ${pct(desde)}${conEnCurso ? ' (con el mes en curso)' : ''}`
    + ` · componentes del mes: ${comps} · aumentos: ${d.aumentos.map((a) => `${a.fecha} ${pct(a.pct)}`).join(' / ')}`;
  console.log(linea);
  return linea;
}

module.exports = { registrar };
