// services/ia/iaWebPreciosService.js
//
// Etapa 4 de IA por cliente (Google Gemini BYOK): búsqueda web de precios y proveedores
// para Compras usando Google Search Grounding de Gemini + cálculos determinísticos en servidor.
// - Cada cliente usa su propia API Key de Google Gemini (o hasta 2 vistas previas gratis).
// - Respeta topes diarios por negocio y sucursal (iaCuotasService).
// - Caché de 24 h en memoria para resultados con clave propia (no consume cuota al reabrir).
// - Todos los cálculos (unitario base, por envase, neto sin IVA, % diferencia, mínimo/promedio/máximo
//   y ahorro estimado) se hacen determinísticamente en Node, nunca delegados al modelo.
'use strict';

const pool = require('../../config/db');
const gemini = require('./geminiProvider');
const iaCuotas = require('./iaCuotasService');
const { envaseDe, IMP_IVA } = require('../comprasPrecios');
const { leerFactoresEnvase } = require('../gestion/facturas/puente-costos');

const CACHE_MS = 24 * 60 * 60 * 1000;
const cache = new Map();

const SISTEMA_WEB_PRECIOS = `Sos un asistente de compras para restaurantes y bares en Argentina.
Tu tarea es buscar en internet proveedores reales en Argentina (mayoristas, distribuidoras, productores o comercios que vendan a gastronómicos) cerca de la localidad indicada o con envíos a esa zona, para el insumo solicitado.

REGLAS ESTRICTAS:
- Buscá con Google Search datos REALES y actuales de comercios en Argentina.
- Priorizá mayoristas y distribuidoras que publiquen precio y presentación clara (kg, litro, caja, bulto, maple, pack).
- NO inventes nombres, teléfonos, sitios web ni precios. Si un comercio no publica precio, devolvé "precio": null.
- Usá pesos argentinos (ARS) como número decimal sin símbolo $.
- Devolvé ÚNICAMENTE un JSON válido con esta estructura:
{
  "proveedores": [
    {
      "nombre": "Nombre del proveedor o comercio",
      "zona": "Localidad o barrio (o 'Envíos a ...')",
      "tipo": "mayorista | distribuidora | productor | comercio | online",
      "precio": 12500.5,
      "presentacion": "ej. 'caja x12 kg', 'maple x30', 'bidón 5 lt', 'kg'",
      "contenido": 12,
      "iva": true,
      "telefono": "teléfono o WhatsApp publicado o null",
      "web": "https://... o null",
      "fuente": "URL exacta donde figura el precio o contacto",
      "nota": "Mínimo de compra, entrega o aclaración útil (máx 140 caracteres) o null"
    }
  ]
}
Devolvé hasta 6 proveedores, ordenando primero los que tienen precio publicado y están más cerca.`;

function r2(n) {
  return Math.round((Number(n) || 0) * 100) / 100;
}

function parseNumPositivo(v) {
  if (typeof v === 'number') return Number.isFinite(v) && v > 0 ? v : null;
  const s = String(v ?? '').replace(/[^\d.,]/g, '');
  if (!s) return null;
  let norm = s;
  if (s.includes(',') && s.includes('.')) {
    norm = s.lastIndexOf(',') > s.lastIndexOf('.')
      ? s.replace(/\./g, '').replace(',', '.')
      : s.replace(/,/g, '');
  } else if (s.includes(',')) {
    const p = s.split(',');
    norm = p[p.length - 1].length <= 2 ? s.replace(/\./g, '').replace(',', '.') : s.replace(/,/g, '');
  } else if (/^\d{1,3}(\.\d{3})+$/.test(s)) {
    norm = s.replace(/\./g, '');
  }
  const n = Number(norm);
  return Number.isFinite(n) && n > 0 ? n : null;
}

function cleanUrl(u) {
  const s = String(u || '').trim();
  return /^https?:\/\/\S+$/i.test(s) ? s.slice(0, 320) : null;
}

function cleanTxt(v, max = 120) {
  if (v === null || v === undefined || v === '') return null;
  const s = String(v).trim().replace(/\s+/g, ' ');
  return s ? s.slice(0, max) : null;
}

// Lógica determinística pura de normalización y cálculo comparativo (testeable sin DB ni red).
function calcularComparativaWeb({
  proveedoresRaw = [],
  factorEnvase = 1,
  nuestroNetoUnit = null,
  nuestroConIvaUnit = null,
  fuentesGrounding = [],
} = {}) {
  const f = factorEnvase > 0 ? Number(factorEnvase) : 1;
  const nuestroNeto = nuestroNetoUnit > 0 ? Number(nuestroNetoUnit) : null;
  const nuestroConIva = nuestroConIvaUnit > 0 ? Number(nuestroConIvaUnit) : null;

  // Alícuota real que paga el negocio por este insumo (o 21% por defecto si no hay historial).
  const alic = (nuestroNeto > 0 && nuestroConIva > 0 && (nuestroConIva / nuestroNeto - 1) > 0.005)
    ? (nuestroConIva / nuestroNeto - 1)
    : 0.21;

  const nuestroEnvaseNeto = nuestroNeto != null ? r2(nuestroNeto * f) : null;

  const lista = (Array.isArray(proveedoresRaw) ? proveedoresRaw : []).map((p) => {
    const nombre = cleanTxt(p?.nombre, 90);
    const precio = parseNumPositivo(p?.precio);
    const contenido = parseNumPositivo(p?.contenido);
    const iva = typeof p?.iva === 'boolean' ? p.iva : null;

    const porUnidadBase = precio && contenido ? r2(precio / contenido) : null;
    const porEnvase = precio && contenido ? r2((precio / contenido) * f) : null;
    const netoPorEnvase = porEnvase != null
      ? r2(iva === false ? porEnvase : porEnvase / (1 + alic))
      : null;

    const diferencia = (netoPorEnvase != null && nuestroEnvaseNeto > 0)
      ? Math.round(((netoPorEnvase / nuestroEnvaseNeto) - 1) * 10000) / 10000
      : null;

    const ahorroPorEnvase = (netoPorEnvase != null && nuestroEnvaseNeto > 0)
      ? r2(nuestroEnvaseNeto - netoPorEnvase)
      : null;

    const web = cleanUrl(p?.web);
    const fuente = cleanUrl(p?.fuente) || web;

    return {
      nombre,
      zona: cleanTxt(p?.zona, 80),
      tipo: cleanTxt(p?.tipo, 24),
      precio: precio != null ? r2(precio) : null,
      presentacion: cleanTxt(p?.presentacion, 50),
      contenido,
      iva,
      porUnidadBase,
      porEnvase,
      netoPorEnvase,
      diferencia,
      ahorroPorEnvase,
      telefono: cleanTxt(p?.telefono, 40),
      web,
      fuente,
      nota: cleanTxt(p?.nota, 160),
    };
  })
    .filter((p) => p.nombre && (p.fuente || p.web || p.telefono))
    .sort((a, b) => {
      if (a.netoPorEnvase != null && b.netoPorEnvase != null) return a.netoPorEnvase - b.netoPorEnvase;
      if (a.netoPorEnvase != null) return -1;
      if (b.netoPorEnvase != null) return 1;
      return 0;
    })
    .slice(0, 6);

  const conPrecio = lista.filter((p) => p.netoPorEnvase != null);
  let resumen = null;
  if (conPrecio.length > 0) {
    const netos = conPrecio.map((p) => p.netoPorEnvase);
    const min = Math.min(...netos);
    const max = Math.max(...netos);
    const prom = r2(netos.reduce((a, x) => a + x, 0) / netos.length);
    const mejorDiff = nuestroEnvaseNeto > 0
      ? Math.round(((min / nuestroEnvaseNeto) - 1) * 10000) / 10000
      : null;
    const mejorAhorro = nuestroEnvaseNeto > 0 ? r2(nuestroEnvaseNeto - min) : null;
    resumen = {
      cantidad_con_precio: conPrecio.length,
      minimo_neto_envase: r2(min),
      promedio_neto_envase: prom,
      maximo_neto_envase: r2(max),
      mejor_diferencia: mejorDiff,
      mejor_ahorro_envase: mejorAhorro,
      alicuota_aplicada: Math.round(alic * 1000) / 10,
    };
  }

  const fuentesWeb = (Array.isArray(fuentesGrounding) ? fuentesGrounding : [])
    .map((x) => ({ titulo: cleanTxt(x?.titulo, 90) || '', url: cleanUrl(x?.url) }))
    .filter((x) => x.url)
    .slice(0, 8);

  return { proveedores: lista, resumen, fuentes_web: fuentesWeb };
}

function claveCache({ businessId, insumoId, zona, presentacion, marca }) {
  return [
    businessId,
    insumoId,
    String(zona || '').trim().toLowerCase(),
    String(presentacion || '').trim().toLowerCase(),
    String(marca || '').trim().toLowerCase(),
  ].join('|');
}

async function cargarContextoInsumo({ businessId, insumoId, dbPool = pool }) {
  const { rows: bizRows } = await dbPool.query(
    'SELECT id, organization_id, props FROM app_businesses WHERE id = $1 LIMIT 1',
    [businessId]
  );
  if (!bizRows[0]) return { error: 'negocio_no_encontrado', message: 'Negocio no encontrado.' };
  const orgId = bizRows[0].organization_id;

  // El insumo puede vivir en el negocio activo o en el principal de la organización.
  const { rows: insRows } = await dbPool.query(
    `SELECT i.id, i.business_id, i.nombre, i.unidad_med, i.codigo_maxi
       FROM insumos i
       JOIN app_businesses b ON b.id = i.business_id
      WHERE i.id = $1 AND (i.business_id = $2 OR b.organization_id = $3)
      ORDER BY (i.business_id = $2) DESC
      LIMIT 1`,
    [insumoId, businessId, orgId]
  );
  if (!insRows[0]) return { error: 'insumo_no_encontrado', message: 'Insumo no encontrado en este negocio.' };
  const insumo = insRows[0];

  const { rows: dirRows } = await dbPool.query(
    `SELECT props->'address'->>'city' AS ciudad, props->'address'->>'state' AS provincia
       FROM app_businesses
      WHERE organization_id = $1 AND NULLIF(props->'address'->>'city', '') IS NOT NULL
      ORDER BY (id = $2) DESC
      LIMIT 1`,
    [orgId, businessId]
  );
  const lugarDefault = [dirRows[0]?.ciudad, dirRows[0]?.provincia].filter(Boolean).join(', ') || 'Buenos Aires';

  let factores = new Map();
  if (typeof dbPool.connect === 'function') {
    const client = await dbPool.connect();
    try { factores = await leerFactoresEnvase(client, businessId, orgId); }
    catch { factores = new Map(); }
    finally { client.release(); }
  }
  const env = envaseDe(factores, insumo.codigo_maxi);

  const { rows: ultRows } = await dbPool.query(
    `SELECT pi.fecha,
            pi.precio_total / pi.cantidad AS neto,
            ${IMP_IVA} / pi.cantidad AS con_iva
       FROM purchase_items pi
      WHERE pi.insumo_id = $1 AND pi.business_id = $2
        AND pi.precio > 0 AND pi.cantidad > 0 AND pi.precio_total > 0
      ORDER BY pi.fecha DESC, pi.id DESC
      LIMIT 1`,
    [insumoId, businessId]
  );

  return {
    ok: true,
    organizationId: orgId,
    insumo,
    lugarDefault,
    env,
    ultimaCompra: ultRows[0] || null,
  };
}

async function buscarPreciosWeb({
  businessId,
  branchId = null,
  userId = null,
  insumoId,
  zona = '',
  presentacion = '',
  marca = '',
  otraVez = false,
}, deps = {}) {
  const idNum = Number(insumoId);
  if (!Number.isInteger(idNum) || idNum <= 0) {
    return { error: 'insumo_invalido', message: 'Insumo inválido para buscar precios.' };
  }

  const cuotas = deps.iaCuotas || iaCuotas;
  const prov = deps.gemini || gemini;
  const dbPool = deps.pool || pool;
  const cargarCtx = deps.cargarContextoInsumo || cargarContextoInsumo;

  const zonaClean = cleanTxt(zona, 80) || '';
  const presClean = cleanTxt(presentacion, 60) || '';
  const marcaClean = cleanTxt(marca, 60) || '';

  const cKey = claveCache({
    businessId,
    insumoId: idNum,
    zona: zonaClean,
    presentacion: presClean,
    marca: marcaClean,
  });

  // 1) Verificamos disponibilidad antes de usar caché para respetar pausas / permisos,
  //    pero si hay caché vigente de clave propia no consumimos cuota ni llamamos a Google.
  const disp = await cuotas.verificarDisponibilidad({
    businessId,
    branchId,
    funcion: 'web_precios',
  });

  if (disp.permitido && disp.modo === 'propia' && !otraVez) {
    const hit = cache.get(cKey);
    if (hit && Date.now() - hit.t < CACHE_MS) {
      return {
        ...hit.body,
        guardado: true,
        restantes_hoy: disp.restantesFuncion,
      };
    }
  }

  if (!disp.permitido) {
    return {
      error: disp.motivo || 'ia_no_disponible',
      message: disp.message,
      modo: disp.modo,
      restantesPreview: disp.restantesPreview ?? 0,
      restantesFuncion: disp.restantesFuncion ?? 0,
    };
  }

  const ctx = await cargarCtx({ businessId, insumoId: idNum, dbPool });
  if (ctx.error) return ctx;

  const lugar = zonaClean || ctx.lugarDefault;
  const unidad = ctx.insumo.unidad_med || 'unidad';
  const f = ctx.env?.factor || 1;
  const nombreEnvase = ctx.env ? ctx.env.nombre : unidad;
  const presPedido = presClean || (ctx.env ? `${ctx.env.nombre} de ${ctx.env.factor} ${unidad}` : unidad);

  const nuestroNetoUnit = ctx.ultimaCompra ? Number(ctx.ultimaCompra.neto) : null;
  const nuestroConIvaUnit = ctx.ultimaCompra ? Number(ctx.ultimaCompra.con_iva) : null;

  const lineasPedido = [
    `Producto: ${ctx.insumo.nombre}${marcaClean ? ` (marca preferida: ${marcaClean})` : ''}.`,
    `Presentación habitual de compra: ${presPedido} (unidad base: ${unidad}).`,
    `Localidad del negocio: ${lugar}, Argentina.`,
    nuestroConIvaUnit > 0
      ? `Precio actual de referencia: $ ${Math.round(nuestroConIvaUnit * f)} por ${nombreEnvase} (con IVA).`
      : '',
    'Buscá proveedores mayoristas/distribuidoras en Argentina con precio publicado o contacto real para pedir lista. Respondé SOLO el JSON.',
  ].filter(Boolean);

  const res = await prov.generarTexto({
    apiKey: disp.apiKey,
    modelo: disp.modeloTexto,
    system: SISTEMA_WEB_PRECIOS,
    parts: [{ text: lineasPedido.join('\n') }],
    json: true,
    webSearch: true,
    maxOutputTokens: 2800,
    temperature: 0.2,
    timeoutMs: 90000,
    ...(deps.fetchImpl ? { fetchImpl: deps.fetchImpl } : {}),
  });

  const esPreview = disp.modo === 'preview';
  if (res.error) {
    await cuotas.registrarUso({
      organizationId: disp.organizationId,
      businessId: disp.businessId,
      branchId: disp.branchId,
      userId,
      funcion: 'web_precios',
      modelo: disp.modeloTexto,
      esPreview,
      ok: false,
      errorCode: res.error,
      meta: { insumoId: idNum, lugar },
    }).catch(() => {});
    if (esPreview && (res.error === 'ia_cuota_google_agotada' || res.error === 'ia_clave_invalida')) {
      return {
        ...res,
        message: 'La vista previa gratuita alcanzó su límite en este momento. Conectá tu propia API Key de Google Gemini en Configuración › Conexiones.',
      };
    }
    return res;
  }

  const comparativa = calcularComparativaWeb({
    proveedoresRaw: res.json?.proveedores || [],
    factorEnvase: f,
    nuestroNetoUnit,
    nuestroConIvaUnit,
    fuentesGrounding: res.fuentes || [],
  });

  await cuotas.registrarUso({
    organizationId: disp.organizationId,
    businessId: disp.businessId,
    branchId: disp.branchId,
    userId,
    funcion: 'web_precios',
    modelo: res.modelo,
    esPreview,
    ok: true,
    tokensIn: res.usage?.tokensIn || 0,
    tokensOut: res.usage?.tokensOut || 0,
    costoEstimadoUsd: res.costoEstimadoUsd || 0,
    meta: { insumoId: idNum, lugar, encontrados: comparativa.proveedores.length },
  }).catch((e) => console.error('[iaWebPrecios] registrarUso:', e.message));

  const restantesDespues = Math.max(0, Number(disp.restantesFuncion || 1) - 1);
  const body = {
    ok: true,
    modo: disp.modo,
    es_preview: esPreview,
    modelo: res.modelo,
    lugar,
    envase: nombreEnvase,
    unidad,
    parametros: { zona: zonaClean, presentacion: presClean, marca: marcaClean },
    nuestro: nuestroNetoUnit != null
      ? { fecha: ctx.ultimaCompra.fecha, precio: r2(nuestroNetoUnit * f), precio_con_iva: r2((nuestroConIvaUnit || nuestroNetoUnit) * f) }
      : null,
    resumen: comparativa.resumen,
    proveedores: comparativa.proveedores,
    fuentes_web: comparativa.fuentes_web,
    buscadoEl: new Date().toISOString(),
    guardado: false,
    restantes_hoy: esPreview ? 0 : restantesDespues,
    preview_restantes: esPreview ? restantesDespues : 0,
  };

  if (!esPreview) {
    cache.set(cKey, { t: Date.now(), body });
  }

  return body;
}

function limpiarCache() {
  cache.clear();
}

module.exports = {
  calcularComparativaWeb,
  buscarPreciosWeb,
  limpiarCache,
};
