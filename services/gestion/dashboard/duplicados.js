// Registros duplicados (Diego 18/12/2026: "el estado de resultado debería tener un sector que diga
// registros duplicados"). Caso que lo originó: en Comercio la factura A 0022-03755773 del 8/10/2026
// quedó cargada dos veces, a Mercado Pago y a Mercado Crédito, con los mismos importes.
//
// Regla: dos cargas son la misma factura si son del mismo negocio, con el mismo número de
// comprobante, la misma fecha efectiva y el mismo total, y están cargadas a proveedores (o
// sucursales) distintos. De cada factura repetida cuenta UNA copia: la del proveedor de código más
// bajo (el más antiguo, en el caso de Comercio Mercado Pago). Las demás no suman en el Panel.
// No se borra ni se modifica nada cargado: solo se deja de sumar al leer.
'use strict';

const { sql, db } = require('../db');

const TTL_MS = 2 * 60 * 1000;
const cache = new Map(); // organizationId → { hasta, grupos }

// Una fila por carga (negocio + sucursal + comprobante + código de proveedor) de los comprobantes que
// aparecen en más de una carga. Se calcula para toda la organización porque el Panel muestra compras
// repartidas desde otros negocios de la misma organización (apertura).
async function leerCargas(organizationId) {
  return db.many(sql`
    WITH org AS (SELECT id FROM app_businesses WHERE organization_id = ${organizationId}),
    cand AS (
      SELECT business_id, comprobante FROM gestion_compras
      WHERE business_id IN (SELECT id FROM org) AND comprobante ~ '[1-9]' AND importe IS NOT NULL
      GROUP BY 1, 2
      HAVING COUNT(DISTINCT COALESCE(codigo, '') || '|' || COALESCE(branch_id::text, '')) > 1)
    SELECT c.business_id AS "businessId", c.branch_id AS "branchId", c.comprobante, c.codigo,
      MIN(COALESCE(c."fechaManual", c.fecha))::date AS fecha,
      ROUND(SUM(COALESCE(c."importeManual", c.importe)), 2)::float8 AS total,
      COUNT(*)::int AS lineas,
      ARRAY_AGG(c."rowId" ORDER BY c."rowId") AS "rowIds",
      COALESCE(MAX(p.nombre), MAX(c.proveedor)) AS proveedor
    FROM gestion_compras c
    JOIN cand ON cand.business_id = c.business_id AND cand.comprobante = c.comprobante
    LEFT JOIN gestion_proveedores p ON p.id = c."proveedorId"
    WHERE c.importe IS NOT NULL
    GROUP BY c.business_id, c.branch_id, c.comprobante, c.codigo`);
}

const ordenCodigo = (c) => `${String(c.codigo ?? '').padStart(12, '0')}|${String(c.branchId ?? 0).padStart(12, '0')}`;
const fechaIso = (f) => (f instanceof Date ? f.toISOString().slice(0, 10) : String(f).slice(0, 10));

// Puro (para los tests): agrupa las cargas que son la misma factura y marca cuál cuenta.
function agruparDuplicados(cargas) {
  const porFactura = new Map();
  for (const c of cargas) {
    if (!c.fecha || !Number(c.total)) continue;
    const clave = `${c.businessId}|${c.comprobante}|${fechaIso(c.fecha)}|${Number(c.total).toFixed(2)}`;
    if (!porFactura.has(clave)) porFactura.set(clave, []);
    porFactura.get(clave).push(c);
  }
  const grupos = [];
  for (const copias of porFactura.values()) {
    if (copias.length < 2) continue;
    copias.sort((a, b) => (ordenCodigo(a) < ordenCodigo(b) ? -1 : ordenCodigo(a) > ordenCodigo(b) ? 1 : 0));
    const [primera] = copias;
    grupos.push({
      businessId: primera.businessId,
      comprobante: primera.comprobante,
      fecha: fechaIso(primera.fecha),
      total: Number(primera.total),
      copias: copias.map((c, i) => ({
        proveedor: c.proveedor, codigo: c.codigo, branchId: c.branchId, total: Number(c.total),
        lineas: c.lineas, rowId: c.rowIds[0], rowIds: c.rowIds, cuenta: i === 0,
      })),
    });
  }
  grupos.sort((a, b) => (a.fecha < b.fecha ? 1 : a.fecha > b.fecha ? -1 : 0));
  return grupos;
}

async function organizacionDe(businessId) {
  const r = await db.one(sql`SELECT organization_id AS id FROM app_businesses WHERE id = ${businessId}`);
  return r?.id ?? null;
}

async function gruposDeOrganizacion(organizationId) {
  const hit = cache.get(organizationId);
  if (hit && hit.hasta > Date.now()) return hit.grupos;
  const grupos = agruparDuplicados(await leerCargas(organizationId));
  cache.set(organizationId, { hasta: Date.now() + TTL_MS, grupos });
  return grupos;
}

// rowId de las copias que NO cuentan, en toda la organización del negocio. Si algo falla, no excluye
// nada (el Panel sigue andando como antes) y lo deja en el log.
async function copiasExcluidas({ businessId, organizationId } = {}) {
  try {
    const org = organizationId ?? (await organizacionDe(businessId));
    if (org == null) return [];
    const grupos = await gruposDeOrganizacion(org);
    return grupos.flatMap((g) => g.copias.filter((c) => !c.cuenta).flatMap((c) => c.rowIds));
  } catch (err) {
    console.error('[gestion/duplicados] no se pudieron calcular las copias', err.message);
    return [];
  }
}

// Lo que muestra el sector "Registros duplicados" del estado de resultados: las facturas repetidas
// del negocio (y la sucursal, si hay filtro) en el año.
async function obtenerDuplicados({ businessId, organizationId, sucursal, year }) {
  const org = organizationId ?? (await organizacionDe(businessId));
  if (org == null) return { grupos: [] };
  const grupos = (await gruposDeOrganizacion(org)).filter((g) => {
    if (g.businessId !== Number(businessId)) return false;
    if (year != null && Number(g.fecha.slice(0, 4)) !== Number(year)) return false;
    if (sucursal !== undefined && !g.copias.some((c) => (sucursal === null ? c.branchId == null : c.branchId === Number(sucursal)))) return false;
    return true;
  });
  return {
    grupos: grupos.map((g) => ({
      comprobante: g.comprobante, fecha: g.fecha, mes: Number(g.fecha.slice(5, 7)), total: g.total,
      excluido: g.copias.filter((c) => !c.cuenta).reduce((s, c) => s + c.total, 0),
      copias: g.copias.map(({ rowIds, ...c }) => c),
    })),
  };
}

function _limpiarCache() { cache.clear(); }

module.exports = { agruparDuplicados, copiasExcluidas, obtenerDuplicados, _limpiarCache };
