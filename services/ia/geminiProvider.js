// services/ia/geminiProvider.js
//
// Cliente REST liviano y desacoplado para Google Gemini API (generativelanguage.googleapis.com).
// Centraliza:
//  - Prueba de API Key del cliente (sin depender de SDK externo).
//  - Generación de texto / visión / PDF / JSON estructurado + Google Search Grounding.
//  - Edición / mejora de imágenes de platos (responseModalities: ['IMAGE', 'TEXT']).
//  - Estimación transparente de costo en USD según uso de tokens / imágenes / búsquedas.
'use strict';

const API_BASE = 'https://generativelanguage.googleapis.com/v1beta/models';
const MODELO_TEXTO_DEFAULT = String(process.env.GEMINI_MODEL_TEXT || 'gemini-3.5-flash-lite').trim();
const MODELO_IMAGEN_DEFAULT = String(process.env.GEMINI_MODEL_IMAGE || 'gemini-3.1-flash-image').trim();
const MODELOS_TEXTO_FALLBACK = [MODELO_TEXTO_DEFAULT, 'gemini-3.5-flash-lite', 'gemini-3.8-flash', 'gemini-2.5-flash'];
const MODELOS_IMAGEN_FALLBACK = [MODELO_IMAGEN_DEFAULT, 'gemini-3.1-flash-image', 'gemini-3.1-flash-lite-image', 'gemini-2.5-flash-image'];
const TIMEOUT_DEFAULT_MS = 45000;

// Tarifas orientativas en USD para mostrar consumo estimado al dueño (no es facturación oficial).
const TARIFAS_USD = {
  input_por_millon: 0.75,
  output_por_millon: 3.75,
  imagen_salida_unidad: 0.035,
  busqueda_web_unidad: 0.014,
};

function extractJSON(txt) {
  const t = String(txt || '').replace(/```json/gi, '').replace(/```/g, '').trim();
  const tryParse = (s) => { try { return JSON.parse(s); } catch { return undefined; } };
  const direct = tryParse(t);
  if (direct !== undefined) return direct;

  const close = { '{': '}', '[': ']' };
  for (let i = 0; i < t.length; i++) {
    const o = t[i];
    if (o !== '{' && o !== '[') continue;
    let depth = 0, inStr = false, esc = false;
    for (let j = i; j < t.length; j++) {
      const ch = t[j];
      if (inStr) {
        if (esc) esc = false;
        else if (ch === '\\') esc = true;
        else if (ch === '"') inStr = false;
        continue;
      }
      if (ch === '"') inStr = true;
      else if (ch === o) depth++;
      else if (ch === close[o]) {
        depth--;
        if (depth === 0) {
          const p = tryParse(t.slice(i, j + 1));
          if (p !== undefined) return p;
          break;
        }
      }
    }
  }
  return null;
}

function extraerUso(data) {
  const u = data?.usageMetadata || {};
  const tokensIn = Number(u.promptTokenCount) || 0;
  const tokensOut = (Number(u.candidatesTokenCount) || 0) + (Number(u.thoughtsTokenCount) || 0);
  const totalTokens = Number(u.totalTokenCount) || (tokensIn + tokensOut);
  return { tokensIn, tokensOut, totalTokens };
}

function extraerFuentesGrounding(data) {
  const chunks = data?.candidates?.[0]?.groundingMetadata?.groundingChunks || [];
  const vistas = new Set();
  const fuentes = [];
  for (const ch of chunks) {
    const uri = ch?.web?.uri;
    const titulo = ch?.web?.title || '';
    if (!uri || vistas.has(uri)) continue;
    vistas.add(uri);
    fuentes.push({ titulo: String(titulo).trim(), url: String(uri).trim() });
  }
  const queries = data?.candidates?.[0]?.groundingMetadata?.webSearchQueries || [];
  return { fuentes, busquedasWeb: Array.isArray(queries) ? queries.length : 0 };
}

function estimarCostoUsd({ tokensIn = 0, tokensOut = 0, imagenesSalida = 0, busquedasWeb = 0 } = {}) {
  const inUsd = (Math.max(0, Number(tokensIn) || 0) / 1_000_000) * TARIFAS_USD.input_por_millon;
  const outUsd = (Math.max(0, Number(tokensOut) || 0) / 1_000_000) * TARIFAS_USD.output_por_millon;
  const imgUsd = Math.max(0, Number(imagenesSalida) || 0) * TARIFAS_USD.imagen_salida_unidad;
  const webUsd = Math.max(0, Number(busquedasWeb) || 0) * TARIFAS_USD.busqueda_web_unidad;
  return Math.round((inUsd + outUsd + imgUsd + webUsd) * 1_000_000) / 1_000_000;
}

function clasificarErrorHttp(status, rawText = '') {
  const msg = String(rawText || '').toLowerCase();
  if (status === 401 || status === 403 || (status === 400 && /api[_ ]?key|invalid.*key|permission|unauthenticated/i.test(msg))) {
    return {
      error: 'ia_clave_invalida',
      message: 'Google rechazó esa API Key. Revisá que la hayas copiado completa y que esté activa en Google AI Studio.',
    };
  }
  if (status === 429 || /quota|rate.?limit|resource_exhausted/i.test(msg)) {
    return {
      error: 'ia_cuota_google_agotada',
      message: 'Tu cuenta de Google Gemini alcanzó su límite o todavía no tiene facturación activa.',
    };
  }
  if (status === 404 && /model/i.test(msg)) {
    return {
      error: 'ia_modelo_no_disponible',
      message: 'El modelo de Gemini configurado no está disponible para esa cuenta.',
    };
  }
  return {
    error: 'ia_error_proveedor',
    message: 'Google Gemini no respondió bien en este momento. Probá de nuevo en unos segundos.',
  };
}

async function fetchGemini({ apiKey, modelo, body, timeoutMs = TIMEOUT_DEFAULT_MS, fetchImpl = fetch }) {
  const key = String(apiKey || '').trim();
  if (!key) return { error: 'ia_sin_clave', message: 'Falta la API Key de Google Gemini.' };
  const m = String(modelo || MODELO_TEXTO_DEFAULT).trim().replace(/^models\//, '');
  const url = `${API_BASE}/${encodeURIComponent(m)}:generateContent`;

  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort('timeout'), timeoutMs);
  try {
    const resp = await fetchImpl(url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-goog-api-key': key,
      },
      body: JSON.stringify(body),
      signal: ctrl.signal,
    });
    const text = await resp.text().catch(() => '');
    if (!resp.ok) {
      return { ...clasificarErrorHttp(resp.status, text), httpStatus: resp.status, detail: text.slice(0, 400) };
    }
    let data;
    try { data = JSON.parse(text); } catch { data = null; }
    if (!data) return { error: 'ia_respuesta_invalida', message: 'Respuesta inesperada de Google Gemini.' };
    return { ok: true, modelo: m, data };
  } catch (err) {
    const isTimeout = err?.name === 'AbortError' || String(err).includes('timeout');
    return {
      error: isTimeout ? 'ia_timeout' : 'ia_error_red',
      message: isTimeout
        ? 'Google Gemini tardó demasiado en responder. Probá de nuevo.'
        : 'No se pudo conectar con Google Gemini.',
    };
  } finally {
    clearTimeout(timer);
  }
}

async function fetchGeminiConFallback({ apiKey, modelo, fallbacks = [], body, timeoutMs = TIMEOUT_DEFAULT_MS, fetchImpl = fetch }) {
  const lista = [...new Set([modelo, ...fallbacks].map((m) => String(m || '').trim().replace(/^models\//, '')).filter(Boolean))];
  let ultimo = null;
  for (const m of lista) {
    const r = await fetchGemini({ apiKey, modelo: m, body, timeoutMs, fetchImpl });
    if (!r.error || r.error !== 'ia_modelo_no_disponible') return r;
    ultimo = r;
  }
  return ultimo || { error: 'ia_modelo_no_disponible', message: 'El modelo de Gemini configurado no está disponible para esa cuenta.' };
}

async function probarClave(apiKey, { modelo, fetchImpl = fetch } = {}) {
  const m = String(modelo || MODELO_TEXTO_DEFAULT).trim();
  const r = await fetchGeminiConFallback({
    apiKey,
    modelo: m,
    fallbacks: MODELOS_TEXTO_FALLBACK,
    timeoutMs: 18000,
    fetchImpl,
    body: {
      contents: [{ role: 'user', parts: [{ text: 'Respondé únicamente OK.' }] }],
      generationConfig: { maxOutputTokens: 16, temperature: 0 },
    },
  });
  if (r.error) return r;
  const usage = extraerUso(r.data);
  return {
    ok: true,
    modelo: r.modelo,
    usage,
    costoEstimadoUsd: estimarCostoUsd(usage),
  };
}

async function generarTexto({
  apiKey,
  modelo = MODELO_TEXTO_DEFAULT,
  system,
  parts,
  json = false,
  webSearch = false,
  maxOutputTokens = 2048,
  temperature = 0.2,
  timeoutMs = TIMEOUT_DEFAULT_MS,
  fetchImpl = fetch,
}) {
  const normParts = Array.isArray(parts)
    ? parts
    : [{ text: String(parts || '') }];

  const body = {
    contents: [{ role: 'user', parts: normParts }],
    generationConfig: {
      maxOutputTokens,
      temperature,
      ...(json && !webSearch ? { responseMimeType: 'application/json' } : {}),
    },
  };
  if (system) {
    const sysText = json
      ? `${system}\n\nRespondé SIEMPRE con JSON válido (sin texto extra fuera del JSON).`
      : system;
    body.systemInstruction = { parts: [{ text: sysText }] };
  }
  if (webSearch) {
    body.tools = [{ google_search: {} }];
  }

  const r = await fetchGeminiConFallback({
    apiKey,
    modelo,
    fallbacks: MODELOS_TEXTO_FALLBACK,
    body,
    timeoutMs,
    fetchImpl,
  });
  if (r.error) return r;

  const candParts = r.data?.candidates?.[0]?.content?.parts || [];
  const texto = candParts
    .filter((p) => typeof p?.text === 'string')
    .map((p) => p.text)
    .join('\n')
    .trim();

  const usage = extraerUso(r.data);
  const { fuentes, busquedasWeb } = extraerFuentesGrounding(r.data);
  const parsed = json ? extractJSON(texto) : undefined;
  const costoEstimadoUsd = estimarCostoUsd({
    tokensIn: usage.tokensIn,
    tokensOut: usage.tokensOut,
    busquedasWeb: webSearch ? Math.max(1, busquedasWeb) : 0,
  });

  return {
    ok: true,
    modelo: r.modelo,
    texto,
    json: parsed,
    fuentes,
    busquedasWeb,
    usage,
    costoEstimadoUsd,
  };
}

async function editarImagen({
  apiKey,
  modelo = MODELO_IMAGEN_DEFAULT,
  imageBase64,
  mimeType = 'image/jpeg',
  prompt,
  aspectRatio,
  timeoutMs = 60000,
  fetchImpl = fetch,
}) {
  if (!imageBase64) return { error: 'ia_sin_imagen', message: 'Falta la imagen para procesar.' };
  const cleanB64 = String(imageBase64).replace(/^data:[^;]+;base64,/, '').trim();
  const body = {
    contents: [{
      role: 'user',
      parts: [
        { inlineData: { mimeType: mimeType || 'image/jpeg', data: cleanB64 } },
        { text: String(prompt || 'Mejorá la iluminación y el fondo manteniendo fielmente el plato real.') },
      ],
    }],
    generationConfig: {
      responseModalities: ['IMAGE', 'TEXT'],
      ...(aspectRatio ? { imageConfig: { aspectRatio } } : {}),
    },
  };

  const r = await fetchGeminiConFallback({
    apiKey,
    modelo,
    fallbacks: MODELOS_IMAGEN_FALLBACK,
    body,
    timeoutMs,
    fetchImpl,
  });
  if (r.error) return r;

  const candParts = r.data?.candidates?.[0]?.content?.parts || [];
  const imgPart = candParts.find((p) => p?.inlineData?.data);
  const texto = candParts
    .filter((p) => typeof p?.text === 'string')
    .map((p) => p.text)
    .join('\n')
    .trim();

  if (!imgPart) {
    return {
      error: 'ia_sin_imagen_salida',
      message: 'Google Gemini no devolvió una imagen mejorada para esta foto. Probá con otra toma o más iluminada.',
      texto,
    };
  }

  const usage = extraerUso(r.data);
  const costoEstimadoUsd = estimarCostoUsd({
    tokensIn: usage.tokensIn,
    tokensOut: usage.tokensOut,
    imagenesSalida: 1,
  });

  return {
    ok: true,
    modelo: r.modelo,
    imageBase64: imgPart.inlineData.data,
    mimeType: imgPart.inlineData.mimeType || 'image/png',
    texto,
    usage,
    costoEstimadoUsd,
  };
}

module.exports = {
  API_BASE,
  MODELO_TEXTO_DEFAULT,
  MODELO_IMAGEN_DEFAULT,
  TARIFAS_USD,
  extractJSON,
  extraerUso,
  extraerFuentesGrounding,
  estimarCostoUsd,
  clasificarErrorHttp,
  probarClave,
  generarTexto,
  editarImagen,
};
