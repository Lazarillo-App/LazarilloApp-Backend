// services/comprasListaPrecios.js
//
// Compras › «Analizar una lista» (Diego 10/12/2026, pendiente #200): «se adjunta una lista de compras
// o de precios, la analiza y te dice: de todo esto te sirve tal cosa, que está más económico».
//
// 1. Se lee la lista: foto, PDF, Excel/CSV o texto pegado (WhatsApp). La lee el modelo que ya usa el
//    servidor (Haiku, el del lector de comprobantes): devuelve cada renglón con producto, presentación,
//    contenido en unidad base, precio y si el precio incluye IVA. El Excel se pasa a texto antes.
// 2. Cada renglón se empareja con un insumo de la organización que tenga compras (búsqueda tolerante
//    de Compras: «huevo blanco maple x30» → HUEVOS).
// 3. Se compara contra la última compra del negocio activo, por unidad base cuando se puede (maple de
//    30 contra maple de 30, caja de 12 litros contra el litro) y si no, envase contra envase.
//    Precio con IVA contra con IVA; sin IVA (o sin aclarar) contra el neto.
// 4. Ahorro por mes estimado = diferencia × lo que se compró en los últimos 90 días ÷ 3.
//
// Solo lectura: no guarda la lista ni cambia precios (sin aviso a Notificaciones).
'use strict';

const XLSX = require('xlsx');
const pool = require('../config/db');
const { contexto, sinTildes, lejania, sonido, envaseDe, responder, IMP_IVA } = require('./comprasPrecios');

const ANTHROPIC_URL = 'https://api.anthropic.com/v1/messages';
const MODELO = 'claude-haiku-4-5-20251001';
const MAX_BYTES = 8 * 1024 * 1024;
const MAX_TEXTO = 40000;
const MIMES_MODELO = /^(application\/pdf|image\/(png|jpe?g|webp|gif))$/i;
const MIMES_PLANILLA = /(spreadsheet|excel|csv|text\/plain|officedocument)/i;

const SISTEMA = `Leés listas de precios o pedidos de proveedores gastronómicos argentinos (distribuidoras, verdulerías, carnicerías, mayoristas).
Devolvé SOLO un JSON:
{"proveedor": nombre del proveedor o null,
 "items": [{
   "producto": nombre como figura en la lista,
   "buscar": 1 a 3 palabras para encontrarlo en un catálogo, la MÁS distintiva primero (ej. "huevo", "cheddar queso", "girasol aceite", "0000 harina"), en singular y sin marca salvo que la marca sea el producto (ej. "fernet", "coca"),
   "presentacion": envase o presentación tal cual (ej. "maple x30", "caja x12 1L", "kg", "bolsa 25 kg") o null,
   "contenido": cantidad TOTAL de la unidad base en esa presentación (maple de 30 huevos → 30; caja 12 x 1 L → 12; bolsa 25 kg → 25; "x kg" → 1; 500 g → 0.5) o null si no se sabe,
   "unidad": unidad base de "contenido": "u", "kg" o "l" (o null),
   "precio": precio de esa presentación en pesos (número, punto decimal, sin separador de miles),
   "iva": true si el precio ya incluye IVA, false si dice "+IVA" o "sin IVA" o la lista es claramente neta, null si no se sabe
 }]}
Ignorá títulos, totales, fletes y renglones sin precio. Si hay varios precios (contado/lista), usá el más bajo de contado.`;

function extraerJSON(txt) {
  const t = String(txt || '').replace(/```json/gi, '').replace(/```/g, '').trim();
  const i = t.indexOf('{'); const j = t.lastIndexOf('}');
  if (i < 0 || j <= i) return null;
  try { return JSON.parse(t.slice(i, j + 1)); } catch { return null; }
}

const num = (v) => {
  if (typeof v === 'number') return Number.isFinite(v) ? v : null;
  const s = String(v ?? '').replace(/[^\d.,-]/g, '');
  if (!s) return null;
  const n = Number(s.includes(',') ? s.replace(/\./g, '').replace(',', '.') : s);
  return Number.isFinite(n) ? n : null;
};

function limpiarItems(x) {
  const items = Array.isArray(x?.items) ? x.items : [];
  return items.map((it) => ({
    producto: String(it?.producto || '').trim().slice(0, 120),
    buscar: String(it?.buscar || it?.producto || '').trim().slice(0, 60),
    presentacion: it?.presentacion ? String(it.presentacion).trim().slice(0, 60) : null,
    contenido: num(it?.contenido) > 0 ? num(it.contenido) : null,
    unidad: ['u', 'kg', 'l'].includes(String(it?.unidad || '').toLowerCase()) ? String(it.unidad).toLowerCase() : null,
    precio: num(it?.precio) > 0 ? Math.round(num(it.precio) * 100) / 100 : null,
    iva: typeof it?.iva === 'boolean' ? it.iva : null,
  })).filter((it) => it.producto && it.precio).slice(0, 200);
}

async function leerConModelo(contenidoUsuario) {
  if (!process.env.ANTHROPIC_API_KEY) return { error: 'No pude leer los precios de la lista. Probá pegando el texto (un producto por renglón, con su precio).' };
  const resp = await fetch(ANTHROPIC_URL, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-api-key': process.env.ANTHROPIC_API_KEY, 'anthropic-version': '2023-06-01' },
    body: JSON.stringify({ model: MODELO, max_tokens: 8000, system: SISTEMA, messages: [{ role: 'user', content: contenidoUsuario }] }),
  });
  if (!resp.ok) {
    console.error('[listaPrecios] Anthropic', resp.status, (await resp.text().catch(() => '')).slice(0, 300));
    return { error: 'No se pudo leer la lista. Probá con otra foto o pegá el texto.' };
  }
  const data = await resp.json();
  const texto = (data.content || []).filter((b) => b.type === 'text').map((b) => b.text).join('\n');
  const json = extraerJSON(texto);
  if (!json) return { error: 'No se pudo leer la lista. Probá con otra foto o pegá el texto.' };
  return { proveedor: json.proveedor ? String(json.proveedor).slice(0, 80) : null, items: limpiarItems(json) };
}

// ── Lectura GRATIS por reglas (sin IA) ──
// Sirve para lo que se pega de WhatsApp, Excel/CSV y lo que el navegador saca de un PDF o una foto
// (pdf.js / OCR, como el lector de comprobantes). La IA queda solo para cuando esto no encuentra nada.
const NUM = '\\d+(?:[.,]\\d+)?';
const aNum = (t) => Number(String(t).replace(',', '.'));
const UNI_RX = '(kg|kgs|kilos?|k|grs?|g|gramos?|lts?|litros?|l|cc|ml|u|un|unid(?:ades)?)';
function contenidoDe(t) {
  let m = t.match(new RegExp(`(\\d+)\\s*x\\s*(${NUM})\\s*${UNI_RX}\\b`, 'i')); // 12 x 1 L
  if (m) { const u = UNIDAD(m[3]); if (u) return { contenido: Number(m[1]) * aNum(m[2]) * u.f, unidad: u.base }; }
  m = t.match(new RegExp(`(${NUM})\\s*${UNI_RX}\\b`, 'i')); // 25 kg, 750cc, 3,5 kg
  if (m) { const u = UNIDAD(m[2]); if (u) return { contenido: aNum(m[1]) * u.f, unidad: u.base }; }
  m = t.match(/\bx\s*(\d+)\b/i); // maple x30, x12
  if (m) return { contenido: Number(m[1]), unidad: 'u' };
  if (/\bmaple\b/i.test(t)) return { contenido: 30, unidad: 'u' };
  if (/\bdocena\b/i.test(t)) return { contenido: 12, unidad: 'u' };
  if (/(x|por|el)\s*(kg|kilo)\b/i.test(t)) return { contenido: 1, unidad: 'kg' };
  if (/(x|por|el)\s*(lt|litro)\b/i.test(t)) return { contenido: 1, unidad: 'l' };
  return { contenido: null, unidad: null };
}
const ivaDe = (t) => (/(\+\s*iva|m[aá]s\s*iva|sin\s*iva|\bneto\b)/i.test(t) ? false
  : /(iva\s*incl|c\/\s*iva|con\s*iva|precio\s*final)/i.test(t) ? true : null);

function leerPorReglas(texto, esPlanilla = false) {
  const lineas = String(texto || '').split(/\r?\n/).map((l) => (esPlanilla ? l.replace(/,/g, ' | ') : l)).filter((l) => l.trim());
  const ivaGeneral = lineas.slice(0, 5).map(ivaDe).find((v) => v != null) ?? null;
  const items = [];
  for (const l of lineas) {
    if (/\b(total|subtotal|flete|env[ií]o|descuento|saldo)\b/i.test(l)) continue;
    // Precio: el último número con $; si no hay $, el último número de 50 o más que no sea un contenido.
    const conPeso = [...l.matchAll(/\$\s*(\d{1,3}(?:[.\s]\d{3})+(?:,\d{1,2})?|\d+(?:[.,]\d{1,2})?)/g)];
    let crudo = conPeso.length ? conPeso[conPeso.length - 1][1] : null;
    if (!crudo) {
      const nums = [...l.matchAll(/(\d{1,3}(?:\.\d{3})+(?:,\d{1,2})?|\d+(?:[.,]\d{1,2})?)(?!\s*(kg|kgs|k|g|gr|grs|l|lt|lts|cc|ml|u|un|x|%)\b)/gi)];
      const ult = nums.reverse().find((m) => num(m[1].replace(/\.(?=\d{3}(\D|$))/g, '')) >= 50);
      crudo = ult ? ult[1] : null;
    }
    if (!crudo) continue;
    // «5.400» y «5 400» son miles; «5,40» o «5.40» es decimal.
    const limpio = crudo.replace(/\s/g, '').replace(/\.(?=\d{3}(\D|$))/g, '');
    const precio = num(limpio);
    if (!precio || precio < 10) continue;
    const sinPrecio = l.replace(crudo, ' ').replace(/\$/g, ' ');
    const producto = sinPrecio.replace(/[|.…_*·:;]+/g, ' ').replace(/\+\s*iva/ig, ' ').replace(/\s+/g, ' ').trim().slice(0, 120);
    if ((producto.match(/[a-záéíóúñ]/gi) || []).length < 3) continue;
    const c = contenidoDe(sinPrecio);
    const iva = ivaDe(l) ?? ivaGeneral;
    items.push({ producto, buscar: '', presentacion: null, contenido: c.contenido, unidad: c.unidad, precio: Math.round(precio * 100) / 100, iva });
  }
  return items.slice(0, 200);
}

// Excel/CSV → texto (cada hoja como CSV), para que el modelo lea columnas sin importar el formato.
function planillaATexto(buf) {
  const wb = XLSX.read(buf, { type: 'buffer' });
  return wb.SheetNames.slice(0, 5).map((n) => `# ${n}\n${XLSX.utils.sheet_to_csv(wb.Sheets[n], { blankrows: false })}`).join('\n\n');
}

async function leerLista(body) {
  const texto = String(body?.texto || '').trim();
  // Primero gratis: reglas sobre el texto (pegado, o sacado de la foto/PDF en el navegador).
  if (texto) {
    const items = leerPorReglas(texto);
    if (items.length) return { proveedor: null, items, como: 'reglas' };
  }
  if (texto && !body?.archivo) return leerConModelo([{ type: 'text', text: `Lista:\n${texto.slice(0, MAX_TEXTO)}\n\nSolo el JSON.` }]);
  const mime = String(body?.mime || '').toLowerCase();
  const nombre = String(body?.nombre || '').toLowerCase();
  const b64 = String(body?.archivo || '').replace(/^data:[^,]*,/, '');
  const buf = Buffer.from(b64, 'base64');
  if (!buf.length) return { error: 'Adjuntá una foto, un PDF, un Excel o pegá el texto de la lista.' };
  if (buf.length > MAX_BYTES) return { error: 'El archivo pasa los 8 MB.' };
  if (MIMES_MODELO.test(mime)) {
    const bloque = mime === 'application/pdf'
      ? { type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: b64 } }
      : { type: 'image', source: { type: 'base64', media_type: mime.replace('jpg', 'jpeg'), data: b64 } };
    return leerConModelo([bloque, { type: 'text', text: 'Leé esta lista de precios. Solo el JSON.' }]);
  }
  if (MIMES_PLANILLA.test(mime) || /\.(xlsx?|csv|txt)$/.test(nombre)) {
    let t;
    let csv = true;
    try { t = planillaATexto(buf); } catch { t = buf.toString('utf8'); csv = /\.csv$/.test(nombre); }
    const items = leerPorReglas(t, csv);
    if (items.length) return { proveedor: null, items, como: 'reglas' };
    return leerConModelo([{ type: 'text', text: `Lista (planilla):\n${t.slice(0, MAX_TEXTO)}\n\nSolo el JSON.` }]);
  }
  return { error: 'Ese tipo de archivo no se puede leer. Subí una foto, un PDF, un Excel o pegá el texto.' };
}

// ── Emparejar con los insumos ──
const UNIDAD = (u) => {
  const s = sinTildes(u).replace(/[^a-z]/g, '');
  if (['u', 'un', 'uni', 'unid', 'unidad', 'unidades', 'ud'].includes(s)) return { base: 'u', f: 1 };
  if (['k', 'kg', 'kgs', 'kilo', 'kilos'].includes(s)) return { base: 'kg', f: 1 };
  if (['g', 'gr', 'grs', 'gramo', 'gramos'].includes(s)) return { base: 'kg', f: 0.001 };
  if (['l', 'lt', 'lts', 'litro', 'litros'].includes(s)) return { base: 'l', f: 1 };
  if (['ml', 'cc', 'cm'].includes(s)) return { base: 'l', f: 0.001 };
  return null;
};

const VACIAS = new Set(['del', 'los', 'las', 'por', 'con', 'sin', 'para', 'kgs', 'kilo', 'kilos', 'grs', 'lts', 'litro', 'litros', 'unid', 'unidad', 'unidades',
  'bolsa', 'caja', 'bidon', 'pack', 'paquete', 'fardo', 'botella', 'lata', 'pote', 'balde', 'maple', 'docena', 'bulto', 'precio', 'iva', 'mas', 'neto', 'final', 'blanco', 'blanca']);
function mejorInsumo(item, insumos) {
  const deModelo = !!item.buscar;
  const principales = sinTildes(item.buscar || item.producto).split(/[^a-z0-9ñ]+/)
    .filter((w) => w.length >= 3 && !/\d/.test(w) && !VACIAS.has(w)).slice(0, deModelo ? 3 : 5);
  if (!principales.length) return null;
  // Las palabras del producto tal como vino (marca, variedad) suman poco, solo para desempatar.
  const extras = sinTildes(item.producto).split(/[^a-z0-9ñ]+/).filter((w) => w.length >= 3 && !principales.includes(w));
  const palabras = [...principales, ...extras];
  const factor = palabras.map((_, i) => (i === 0 && deModelo ? 1.5 : i < principales.length ? 1 : 0.3));
  const tokens = insumos.map((ins) => sinTildes(ins.nombre).split(/[^a-z0-9ñ]+/).filter(Boolean));
  const literal = (w, ts) => ts.some((t) => t.startsWith(w) || (w.length >= 4 && t.length >= 4 && w.startsWith(t)));
  // Una palabra que está en muchos insumos («queso», «aceite») pesa menos que una que está en pocos
  // («cheddar», «girasol»): así «queso cheddar» encuentra CHEDDAR aunque no diga queso.
  // Una palabra que no está tal cual en ningún insumo («perita», «roja» o un error de tipeo) pesa poco:
  // si no, un parecido lejano («perita» ~ «porta») le gana al insumo correcto (TOMATE).
  const peso = palabras.map((w) => { const df = tokens.filter((ts) => literal(w, ts)).length; return df ? 1 / (1 + df) : 0.15; });
  // Una palabra que no está en ningún insumo («perita», «roja») no cuenta en contra.
  const pesoTotal = peso.slice(0, principales.length).filter((p) => p !== 0.15).reduce((a, b) => a + b, 0);
  let mejor = null;
  insumos.forEach((ins, k) => {
    let puntos = 0; let ok = 0; let okP = 0; let pesoOk = 0;
    palabras.forEach((w, i) => {
      const d = literal(w, tokens[k]) ? 0 : lejania(w, ins.nombre);
      if (d != null) { ok += 1; puntos += factor[i] * (peso[i] * (1 - d * 0.25) + 0.05 + (tokens[k].includes(w) ? 0.1 : 0)); if (i < principales.length) { okP += 1; pesoOk += peso[i]; } }
    });
    if (!okP) return;
    const puntaje = puntos - tokens[k].length * 0.003;
    if (!mejor || puntaje > mejor.puntaje) mejor = { ins, puntaje, completo: okP === principales.length || (!deModelo && pesoOk >= 0.6 * pesoTotal) };
  });
  return mejor;
}

async function analizar(req) {
  const ctx = await contexto(req);
  if (ctx.error) return { status: ctx.error === 'sin_acceso' ? 403 : 400, body: { ok: false, error: ctx.error } };
  const leido = await leerLista(req.body);
  if (leido.error) return { status: 422, body: { ok: false, error: leido.error } };
  if (!leido.items.length) return { status: 422, body: { ok: false, error: 'No encontré productos con precio en la lista.' } };

  // Insumos con compras en el último año en este negocio: última compra (neto y con IVA, por unidad base)
  // y lo comprado en los últimos 90 días.
  const { rows } = await pool.query(
    `WITH c AS (
       SELECT pi.insumo_id, pi.fecha, pi.id, pi.cantidad, pi.precio_total / pi.cantidad AS neto,
              ${IMP_IVA} / pi.cantidad AS con_iva, p.proveedor_id
         FROM purchase_items pi
         LEFT JOIN purchases p ON p.id = pi.purchase_id AND p.business_id = pi.business_id
        WHERE pi.business_id = $2 AND pi.precio > 0 AND pi.cantidad > 0 AND pi.precio_total > 0
          AND pi.fecha >= CURRENT_DATE - 400
     ), ult AS (
       SELECT DISTINCT ON (insumo_id) insumo_id, fecha, neto, con_iva, proveedor_id FROM c ORDER BY insumo_id, fecha DESC, id DESC
     ), vol AS (
       SELECT insumo_id, SUM(cantidad) / 3.0 AS por_mes FROM c WHERE fecha >= CURRENT_DATE - 90 GROUP BY 1
     )
     SELECT i.id, i.nombre, i.unidad_med, i.codigo_maxi, ult.fecha, ult.neto, ult.con_iva, ult.proveedor_id, vol.por_mes
       FROM insumos i JOIN ult ON ult.insumo_id = i.id LEFT JOIN vol ON vol.insumo_id = i.id
      WHERE i.business_id = $1 AND COALESCE(i.estado, 'activo') <> 'discontinuado'`,
    [ctx.principalId, ctx.activoId]
  );
  const prov = new Map();
  const codigos = [...new Set(rows.map((r) => r.proveedor_id).filter((v) => v != null && Number(v) < 9e9).map(String))];
  if (codigos.length) {
    const { rows: pv } = await pool.query(
      `SELECT codigo::text AS codigo, nombre FROM gestion_proveedores WHERE organization_id = $1 AND codigo::text = ANY($2::text[])`,
      [ctx.negocios[0].organization_id, codigos]);
    for (const p of pv) prov.set(p.codigo, p.nombre);
  }

  const items = leido.items.map((it) => {
    const m = mejorInsumo(it, rows);
    const base = { producto: it.producto, presentacion: it.presentacion, precio: it.precio, iva: it.iva };
    if (!m) return { ...base, estado: 'sin_insumo' };
    const ins = m.ins;
    const env = envaseDe(ctx.factores, ins.codigo_maxi);
    const uIns = UNIDAD(ins.unidad_med || '');
    const uList = it.unidad ? UNIDAD(it.unidad) : null;
    // Contra qué precio nuestro: con IVA si la lista lo incluye; si no, el neto.
    // Siempre sin impuestos (Diego 11/12/2026): lo nuestro, el neto (con Z, B o C es lo pagado); un precio de
    // lista «con IVA» se pasa a neto con la alícuota de nuestra última compra (o 21 % si nunca vino con IVA).
    const contraIva = false;
    const alic = Number(ins.neto) > 0 && Number(ins.con_iva) / Number(ins.neto) - 1 > 0.005 ? Number(ins.con_iva) / Number(ins.neto) - 1 : null;
    const ivaLista = it.iva === true ? (alic ?? 0.21) : 0;
    const nuestroUnit = Number(ins.neto);
    let listaUnit = null; let como = null;
    // Unidades que no cierran (la lista vende por kg y el insumo es por litro o por unidad, sin envase):
    // casi siempre es otro producto (manzana fruta ≠ SABORIZADA MANZANA 500CC). No se compara.
    if (uIns && uList && uIns.base !== uList.base && !(env && uList.base === 'u')) {
      return { ...base, estado: 'sin_insumo', parecido: ins.nombre };
    }
    if (it.contenido && uIns && uList && uIns.base === uList.base) {
      listaUnit = it.precio / (it.contenido * uList.f / uIns.f);
      como = 'unidad';
    } else if (env) {
      listaUnit = it.precio / env.factor; // se supone el mismo envase que compra el negocio
      como = 'envase';
    } else {
      listaUnit = it.precio; // misma unidad que la del insumo
      como = 'supuesto';
    }
    const factor = env?.factor || 1;
    listaUnit /= 1 + ivaLista;
    const dif = nuestroUnit > 0 ? listaUnit / nuestroUnit - 1 : null;
    // Diferencias absurdas (×3 o ÷3) casi siempre son otra presentación: no se recomienda nada.
    const raro = dif != null && (dif > 2 || dif < -0.67);
    const ahorroMes = dif != null && !raro && dif < 0 && ins.por_mes ? (nuestroUnit - listaUnit) * Number(ins.por_mes) : 0;
    return {
      ...base,
      estado: raro ? 'revisar' : dif == null ? 'sin_precio' : dif < -0.01 ? 'conviene' : dif > 0.01 ? 'mas_caro' : 'igual',
      insumo: { id: Number(ins.id), nombre: ins.nombre, unidad: ins.unidad_med, envase: env },
      seguro: m.completo,
      como,
      contraIva, ivaSupuesto: it.iva === true && alic == null,
      // Precio por el envase con el que compra el negocio (o la unidad si no tiene envase).
      listaPorEnvase: listaUnit * factor,
      nuestroPorEnvase: nuestroUnit * factor,
      nuestraFecha: ins.fecha,
      nuestroProveedor: ins.proveedor_id != null ? prov.get(String(ins.proveedor_id)) || null : null,
      diferencia: dif,
      ahorroMes: Math.round(ahorroMes),
    };
  });
  const orden = { conviene: 0, revisar: 1, mas_caro: 2, igual: 3, sin_precio: 4, sin_insumo: 5 };
  items.sort((a, b) => (orden[a.estado] - orden[b.estado]) || ((a.diferencia ?? 0) - (b.diferencia ?? 0)));
  const conviene = items.filter((i) => i.estado === 'conviene');
  return {
    status: 200,
    body: {
      ok: true,
      proveedor: leido.proveedor,
      resumen: {
        renglones: items.length,
        emparejados: items.filter((i) => i.insumo).length,
        conviene: conviene.length,
        ahorroMes: conviene.reduce((s, i) => s + (i.ahorroMes || 0), 0),
      },
      items,
    },
  };
}

module.exports = { analizar: responder(analizar), mejorInsumo, limpiarItems, leerPorReglas, UNIDAD, sonido };
