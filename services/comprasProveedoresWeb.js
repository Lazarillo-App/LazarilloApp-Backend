// services/comprasProveedoresWeb.js
//
// Compras › ficha del insumo › «Buscar en internet dónde comprarlo» (Diego 10/12/2026: «que una IA
// busque en internet lugares que los tienen más baratos, para sugerir dónde pedir las listas de precios»).
//
// Usa el mismo modelo con búsqueda web que el asistente de alta (aiAssistController: Sonnet +
// web_search de Anthropic, ANTHROPIC_API_KEY del servidor). Devuelve hasta 6 proveedores cerca del
// negocio (mayoristas, distribuidoras, ventas a gastronómicos) con contacto y, si la página lo publica,
// el precio, comparado contra la última compra del negocio por el mismo envase.
// Cuesta tokens y búsquedas: el resultado se guarda 24 h en memoria por organización + insumo.
// Solo lectura: no guarda proveedores (si alguno sirve, se carga a mano), así que no lleva aviso.
'use strict';

const pool = require('../config/db');
const { contexto, envaseDe, responder, IMP_IVA } = require('./comprasPrecios');

const ANTHROPIC_URL = 'https://api.anthropic.com/v1/messages';
const MODELO = 'claude-sonnet-5';
const CACHE_MS = 24 * 60 * 60 * 1000;
const cache = new Map();

const SISTEMA = `Buscás en internet proveedores para un bar/restaurante de Argentina que quiere pedir listas de precios.
Buscá mayoristas, distribuidoras, productores o comercios que vendan el producto pedido a gastronómicos, lo más cerca posible de la localidad indicada (misma zona o que hagan envíos ahí). Priorizá los que publican precios.
Usá solo datos que aparezcan en las páginas que encontraste: no inventes nombres, teléfonos ni precios. Si una página no muestra precio, dejá "precio" en null.
Devolvé SOLO un JSON:
{"proveedores": [{
  "nombre": nombre del comercio,
  "zona": localidad o barrio (o "envíos a ..."),
  "tipo": "mayorista" | "distribuidora" | "productor" | "comercio" | "online",
  "precio": precio publicado en pesos (número) o null,
  "presentacion": a qué presentación corresponde ese precio (ej. "maple x30", "kg", "caja x12") o null,
  "contenido": cuántas unidades base trae esa presentación (maple x30 → 30; caja 12 x 1 kg → 12; kg → 1) o null,
  "iva": true si el precio incluye IVA, false si es + IVA, null si no se sabe,
  "telefono": teléfono o WhatsApp tal como figura, o null,
  "web": url de la página del comercio o null,
  "fuente": url exacta donde viste el dato,
  "nota": una línea útil (mínimo de compra, días de entrega, si vende solo por bulto…) o null
}]}
Hasta 6 proveedores, primero los que tienen precio y están más cerca.`;

function extraerJSON(txt) {
  const t = String(txt || '').replace(/```json/gi, '').replace(/```/g, '').trim();
  const i = t.indexOf('{'); const j = t.lastIndexOf('}');
  if (i < 0 || j <= i) return null;
  try { return JSON.parse(t.slice(i, j + 1)); } catch { return null; }
}
const num = (v) => {
  if (typeof v === 'number') return Number.isFinite(v) && v > 0 ? v : null;
  const s = String(v ?? '').replace(/[^\d.,]/g, '');
  const n = Number(s.includes(',') ? s.replace(/\./g, '').replace(',', '.') : s.replace(/\.(?=\d{3}(\D|$))/g, ''));
  return Number.isFinite(n) && n > 0 ? n : null;
};
const url = (u) => (/^https?:\/\/\S+$/i.test(String(u || '').trim()) ? String(u).trim().slice(0, 300) : null);
const txt = (v, n = 120) => (v == null || v === '' ? null : String(v).trim().slice(0, n) || null);

async function buscar(req) {
  const ctx = await contexto(req);
  if (ctx.error) return { status: ctx.error === 'sin_acceso' ? 403 : 400, body: { ok: false, error: ctx.error } };
  const insumoId = Number(req.params.id);
  if (!Number.isInteger(insumoId) || insumoId <= 0) return { status: 400, body: { ok: false, error: 'insumo_invalido' } };
  const { rows: ins } = await pool.query(
    'SELECT id, nombre, unidad_med, codigo_maxi FROM insumos WHERE id = $1 AND business_id = $2', [insumoId, ctx.principalId]);
  if (!ins[0]) return { status: 404, body: { ok: false, error: 'insumo_no_encontrado' } };
  if (!process.env.ANTHROPIC_API_KEY) {
    return { status: 503, body: { ok: false, error: 'La búsqueda en internet todavía no está activada en este servidor.' } };
  }
  const org = ctx.negocios[0].organization_id;
  const clave = `${org}:${insumoId}`;
  const guardado = cache.get(clave);
  if (guardado && Date.now() - guardado.t < CACHE_MS && !req.body?.otraVez) return { status: 200, body: { ...guardado.body, guardado: true } };

  // Dónde está el negocio: la dirección del activo o, si no tiene, la de otro de la organización.
  const { rows: dir } = await pool.query(
    `SELECT props->'address'->>'city' AS ciudad, props->'address'->>'state' AS provincia FROM app_businesses
      WHERE organization_id = $1 AND NULLIF(props->'address'->>'city', '') IS NOT NULL
      ORDER BY (id = $2) DESC LIMIT 1`, [org, ctx.activoId]);
  const lugar = [dir[0]?.ciudad, dir[0]?.provincia].filter(Boolean).join(', ') || 'Buenos Aires';

  // Lo que paga hoy el negocio, por el envase con el que compra.
  const env = envaseDe(ctx.factores, ins[0].codigo_maxi);
  const f = env?.factor || 1;
  const { rows: ult } = await pool.query(
    `SELECT pi.fecha, pi.precio_total / pi.cantidad AS neto, ${IMP_IVA} / pi.cantidad AS con_iva
       FROM purchase_items pi
      WHERE pi.insumo_id = $1 AND pi.business_id = $2 AND pi.precio > 0 AND pi.cantidad > 0 AND pi.precio_total > 0
      ORDER BY pi.fecha DESC, pi.id DESC LIMIT 1`, [insumoId, ctx.activoId]);
  const unidad = ins[0].unidad_med || 'unidad';
  const presentacion = env ? `${env.nombre} de ${env.factor} ${unidad}` : unidad;
  const pedido = `Producto: ${ins[0].nombre} (se compra por ${presentacion}).
Localidad del negocio: ${lugar}, Argentina.
${ult[0] ? `Hoy lo paga $ ${Math.round(Number(ult[0].con_iva) * f)} por ${env ? env.nombre : unidad} (con IVA).` : ''}
Buscá dónde comprarlo más barato o dónde pedir lista de precios. Solo el JSON.`;

  const resp = await fetch(ANTHROPIC_URL, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-api-key': process.env.ANTHROPIC_API_KEY, 'anthropic-version': '2023-06-01' },
    body: JSON.stringify({
      model: MODELO, max_tokens: 2500, system: SISTEMA,
      tools: [{ type: 'web_search_20250305', name: 'web_search', max_uses: 5, user_location: { type: 'approximate', country: 'AR', city: dir[0]?.ciudad || 'Buenos Aires' } }],
      messages: [{ role: 'user', content: pedido }],
    }),
  });
  if (!resp.ok) {
    console.error('[proveedoresWeb] Anthropic', resp.status, (await resp.text().catch(() => '')).slice(0, 300));
    return { status: 502, body: { ok: false, error: 'No se pudo buscar en internet. Probá de nuevo en un rato.' } };
  }
  const data = await resp.json();
  const texto = (data.content || []).filter((b) => b.type === 'text').map((b) => b.text).join('\n');
  const json = extraerJSON(texto);
  const nuestroUnit = ult[0] ? Number(ult[0].con_iva) : null;
  const nuestroNetoUnit = ult[0] ? Number(ult[0].neto) : null;
  const proveedores = (Array.isArray(json?.proveedores) ? json.proveedores : []).map((p) => {
    const precio = num(p?.precio);
    const contenido = num(p?.contenido);
    // Por unidad base y llevado al envase del negocio, para comparar con lo que paga.
    const porEnvase = precio && contenido ? (precio / contenido) * f : null;
    // Sin impuestos los dos (Diego 11/12/2026): si la web publica con IVA, se le saca con nuestra alícuota.
    const alic = nuestroNetoUnit > 0 && nuestroUnit / nuestroNetoUnit - 1 > 0.005 ? nuestroUnit / nuestroNetoUnit - 1 : 0.21;
    const contra = nuestroNetoUnit;
    return {
      nombre: txt(p?.nombre, 80), zona: txt(p?.zona, 80), tipo: txt(p?.tipo, 20),
      precio, presentacion: txt(p?.presentacion, 40), iva: typeof p?.iva === 'boolean' ? p.iva : null,
      porEnvase, diferencia: porEnvase && contra ? (p?.iva === false ? porEnvase : porEnvase / (1 + alic)) / (contra * f) - 1 : null,
      telefono: txt(p?.telefono, 40), web: url(p?.web), fuente: url(p?.fuente), nota: txt(p?.nota, 160),
    };
  }).filter((p) => p.nombre && (p.fuente || p.web)).slice(0, 6);
  const body = {
    ok: true, lugar, envase: env ? env.nombre : unidad,
    nuestro: ult[0] ? { fecha: ult[0].fecha, precio: nuestroNetoUnit * f } : null,
    proveedores, buscadoEl: new Date().toISOString(),
  };
  cache.set(clave, { t: Date.now(), body });
  return { status: 200, body };
}

module.exports = { buscar: responder(buscar) };
