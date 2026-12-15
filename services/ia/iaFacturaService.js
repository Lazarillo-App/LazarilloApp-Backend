// services/ia/iaFacturaService.js
//
// Etapa 3 de IA por cliente (Google Gemini BYOK): lectura de foto o PDF de factura/ticket de proveedor
// para precargar el formulario de Carga de Factura.
// - Usa la API Key propia de Google Gemini del negocio/organización (o vista previa gratis de hasta 2
//   pruebas por negocio, que muestra los datos leídos sin habilitar el botón de precarga).
// - Respeta topes diarios por negocio y sucursal (iaCuotasService).
// - Recalcula y valida importes de forma determinística en el servidor y advierte si el total no cierra.
'use strict';

const pool = require('../../config/db');
const gemini = require('./geminiProvider');
const iaCuotas = require('./iaCuotasService');

const MAX_BYTES = 10 * 1024 * 1024; // 10 MB (fotos o PDF)
const MIME_VALIDOS = new Set([
  'image/jpeg',
  'image/jpg',
  'image/png',
  'image/webp',
  'application/pdf',
]);

const ALICUOTAS_VALIDAS = [0, 10.5, 21, 27];
const TIPOS_CPB = new Set(['FcA', 'FcB', 'FcC', 'Ticket', 'NC-A']);

const SISTEMA_FACTURA = `Sos un asistente contable argentino especializado en lectura de facturas y tickets de proveedores gastronómicos (AFIP / ARCA).
Analizá la imagen o PDF adjunto y extraé los datos reales visibles en el comprobante.
REGLAS ESTRICTAS:
- Nunca inventes números, CUITs ni renglones que no se vean claramente. Si un dato no es legible o no aparece, devolvé null.
- Interpretá los montos en formato argentino (ej. "$ 12.345,67" → 12345.67). Devolvé todos los importes como números decimales JSON (con punto decimal, sin símbolo $).
- En Factura A (FcA) y Nota de Crédito A (NC-A), los precios unitarios y netos de cada renglón van SIN IVA (neto gravado) y la alícuota correspondiente (21, 10.5, 27 o 0).
- En Factura B (FcB), Factura C (FcC) o Ticket que no discriminan IVA, usá el importe tal como figura en el comprobante y alicuota_iva = 0.
- Si hay percepciones (IIBB Buenos Aires/PBA, IIBB CABA, Percepción IVA RG 3337, Percepción Ganancias), incluilas en el array "percepciones".
- Si hay impuestos internos (bebidas, cigarrillos, etc.), cargalos en "imp_int" del renglón o en "impuestos_internos" general.
- La fecha debe ir en formato YYYY-MM-DD.

Devolvé ÚNICAMENTE un JSON con esta estructura exacta:
{
  "proveedor": {
    "nombre": "Nombre comercial o fantasía del emisor o null",
    "razon_social": "Razón social del emisor o null",
    "cuit": "XX-XXXXXXXX-X o null",
    "domicilio": "Dirección del emisor o null",
    "telefono": "Teléfono o null"
  },
  "comprobante": {
    "tipo": "FcA | FcB | FcC | Ticket | NC-A",
    "prefijo": "4 o 5 dígitos del punto de venta (ej. 0004) o null",
    "numero": "8 dígitos del número (ej. 00012345) o null",
    "fecha": "YYYY-MM-DD o null",
    "moneda": "ARS | USD",
    "cae": "número de CAE si figura o null"
  },
  "renglones": [
    {
      "descripcion": "Descripción del producto o servicio",
      "cantidad": 1,
      "unidad": "u | kg | lt | caja | pack | null",
      "precio_unitario": 1000.5,
      "neto": 1000.5,
      "alicuota_iva": 21,
      "imp_int": 0
    }
  ],
  "percepciones": [
    {
      "tipo": "Perc. IIBB PBA | Perc. IIBB CABA | Perc. IVA RG 3337 | Perc. Ganancias",
      "importe": 150.25
    }
  ],
  "impuestos_internos": 0,
  "subtotal_neto": 1000.5,
  "iva_total": 210.11,
  "total": 1360.86,
  "observaciones": "Aclaración breve si algún dato estaba borroso o null"
}`;

function r2(n) {
  return Math.round((Number(n) || 0) * 100) / 100;
}

function parseNumero(v) {
  if (v === null || v === undefined || v === '') return null;
  if (typeof v === 'number') return Number.isFinite(v) ? v : null;
  let s = String(v).trim().replace(/[^\d.,-]/g, '');
  if (!s) return null;
  const neg = s.startsWith('-');
  s = s.replace(/-/g, '');
  if (s.includes(',') && s.includes('.')) {
    if (s.lastIndexOf(',') > s.lastIndexOf('.')) {
      s = s.replace(/\./g, '').replace(',', '.');
    } else {
      s = s.replace(/,/g, '');
    }
  } else if (s.includes(',')) {
    const partes = s.split(',');
    s = partes[partes.length - 1].length <= 2
      ? s.replace(/\./g, '').replace(',', '.')
      : s.replace(/,/g, '');
  } else if (/^\d{1,3}(\.\d{3})+$/.test(s)) {
    s = s.replace(/\./g, '');
  }
  const n = Number(s);
  if (!Number.isFinite(n)) return null;
  return neg ? -n : n;
}

function normalizarTipoComprobante(t) {
  const c = String(t || '').trim();
  if (!c) return '';
  if (TIPOS_CPB.has(c)) return c;
  const u = c.toUpperCase().replace(/[^A-Z]/g, '');
  if (u.startsWith('NC') || u.includes('NOTADECREDITO') || u.includes('CREDITO')) return 'NC-A';
  if (u === 'A' || u === 'FCA' || u === 'FA' || u === 'FACTURAA') return 'FcA';
  if (u === 'B' || u === 'FCB' || u === 'FB' || u === 'FACTURAB') return 'FcB';
  if (u === 'C' || u === 'FCC' || u === 'FC' || u === 'FACTURAC') return 'FcC';
  if (u === 'Z' || u === 'T' || u.startsWith('TIC') || u.includes('REMITO')) return 'Ticket';
  return '';
}

function normalizarCuit(v) {
  const d = String(v || '').replace(/\D/g, '');
  if (d.length !== 11) return null;
  return `${d.slice(0, 2)}-${d.slice(2, 10)}-${d.slice(10)}`;
}

function normalizarFechaISO(v) {
  const s = String(v || '').trim();
  if (!s) return null;
  let m = s.match(/^(\d{4})[-/](\d{1,2})[-/](\d{1,2})/);
  if (m) {
    const y = Number(m[1]), mo = Number(m[2]), d = Number(m[3]);
    if (y >= 2000 && y <= 2099 && mo >= 1 && mo <= 12 && d >= 1 && d <= 31) {
      return `${String(y).padStart(4, '0')}-${String(mo).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
    }
  }
  m = s.match(/^(\d{1,2})[-/](\d{1,2})[-/](\d{2,4})/);
  if (m) {
    const d = Number(m[1]), mo = Number(m[2]);
    let y = Number(m[3]);
    if (y < 100) y += 2000;
    if (y >= 2000 && y <= 2099 && mo >= 1 && mo <= 12 && d >= 1 && d <= 31) {
      return `${String(y).padStart(4, '0')}-${String(mo).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
    }
  }
  return null;
}

function normalizarAlicuota(v, tipoCpb) {
  if (tipoCpb === 'Ticket' || tipoCpb === 'FcC') return 0;
  const n = parseNumero(v);
  if (n == null || n < 0) return tipoCpb === 'FcA' || tipoCpb === 'NC-A' ? 21 : 0;
  let mejor = ALICUOTAS_VALIDAS[0];
  let dist = Infinity;
  for (const a of ALICUOTAS_VALIDAS) {
    const d = Math.abs(a - n);
    if (d < dist) { dist = d; mejor = a; }
  }
  return dist <= 2 ? mejor : 21;
}

function normalizarTipoPercepcion(v) {
  const s = String(v || '').trim().toLowerCase();
  if (!s) return 'Perc. IIBB PBA';
  if (s.includes('caba') || s.includes('agip') || s.includes('capital')) return 'Perc. IIBB CABA';
  if (s.includes('iva') || s.includes('3337') || s.includes('2408')) return 'Perc. IVA RG 3337';
  if (s.includes('ganan')) return 'Perc. Ganancias';
  return 'Perc. IIBB PBA';
}

function cleanTxt(v, max = 160) {
  if (v === null || v === undefined) return null;
  const s = String(v).trim().replace(/\s+/g, ' ');
  return s ? s.slice(0, max) : null;
}

function cargarDocumentoFactura({ fileDataUrl, fileBase64, mimeType } = {}) {
  const raw = fileDataUrl || fileBase64;
  if (!raw || typeof raw !== 'string') {
    return { error: 'ia_sin_archivo', message: 'Subí una foto o PDF de la factura para leerla con IA.' };
  }
  const m = raw.match(/^data:([a-z0-9.+/-]+);base64,(.+)$/i);
  const mimeRaw = (m ? m[1] : (mimeType || 'image/jpeg')).toLowerCase().trim();
  const mime = mimeRaw === 'image/jpg' ? 'image/jpeg' : mimeRaw;
  const b64 = (m ? m[2] : raw).replace(/\s+/g, '');

  if (!MIME_VALIDOS.has(mime)) {
    return {
      error: 'ia_archivo_invalido',
      message: 'Formato no soportado. Subí una foto (JPG, PNG, WebP) o un PDF de la factura.',
    };
  }
  const approxBytes = Math.floor((b64.length * 3) / 4);
  if (!b64 || approxBytes > MAX_BYTES) {
    return {
      error: 'ia_archivo_muy_grande',
      message: 'El archivo supera el límite de 10 MB. Probá con una foto más liviana o un PDF comprimido.',
    };
  }
  return { ok: true, dataBase64: b64, mimeType: mime, approxBytes };
}

// Normalización y verificación determinística de montos (pura, testeable sin DB).
function normalizarFacturaIA(raw = {}) {
  const advertencias = [];
  const provRaw = raw?.proveedor || {};
  const compRaw = raw?.comprobante || {};

  const tipo = normalizarTipoComprobante(compRaw.tipo || raw?.tipo);
  const prefDig = String(compRaw.prefijo ?? raw?.prefijo ?? '').replace(/\D/g, '');
  const numDig = String(compRaw.numero ?? raw?.numero ?? '').replace(/\D/g, '');
  const prefijo = prefDig ? prefDig.slice(-5).padStart(prefDig.length > 4 ? 5 : 4, '0') : '';
  const numero = numDig ? numDig.slice(-8).padStart(8, '0') : '';
  const fecha = normalizarFechaISO(compRaw.fecha || raw?.fecha);
  const monedaRaw = String(compRaw.moneda || raw?.moneda || 'ARS').toUpperCase();
  const moneda = monedaRaw.includes('USD') || monedaRaw.includes('DOL') || monedaRaw === 'U$S' ? 'USD' : 'ARS';

  const proveedor = {
    nombre: cleanTxt(provRaw.nombre || provRaw.razon_social, 120),
    razon_social: cleanTxt(provRaw.razon_social || provRaw.nombre, 140),
    cuit: normalizarCuit(provRaw.cuit),
    domicilio: cleanTxt(provRaw.domicilio, 160),
    telefono: cleanTxt(provRaw.telefono, 40),
  };

  const renglonesRaw = Array.isArray(raw?.renglones) ? raw.renglones : [];
  const renglones = [];
  for (const r of renglonesRaw) {
    const desc = cleanTxt(r?.descripcion || r?.nombre || r?.item, 160);
    let cant = parseNumero(r?.cantidad);
    let unit = parseNumero(r?.precio_unitario);
    let neto = parseNumero(r?.neto ?? r?.subtotal);
    const impInt = Math.max(0, r2(parseNumero(r?.imp_int) || 0));

    if (cant == null || cant <= 0) cant = 1;
    if ((neto == null || neto < 0) && unit != null && unit >= 0) {
      neto = r2(cant * unit);
    } else if ((unit == null || unit < 0) && neto != null && neto >= 0 && cant > 0) {
      unit = r2(neto / cant);
    }
    if (!desc && !(neto > 0)) continue;

    const alicuotaIva = normalizarAlicuota(r?.alicuota_iva ?? r?.iva, tipo);
    renglones.push({
      descripcion: desc || 'Ítem sin descripción',
      cantidad: Math.round(cant * 1000) / 1000,
      unidad: cleanTxt(r?.unidad, 24),
      precio_unitario: unit != null ? r2(Math.abs(unit)) : 0,
      neto: neto != null ? r2(Math.abs(neto)) : 0,
      alicuota_iva: alicuotaIva,
      imp_int: impInt,
    });
  }

  const percRaw = Array.isArray(raw?.percepciones) ? raw.percepciones : [];
  const percepciones = [];
  for (const p of percRaw) {
    const imp = parseNumero(p?.importe);
    if (!(imp > 0)) continue;
    percepciones.push({
      tipo: normalizarTipoPercepcion(p?.tipo),
      importe: r2(imp),
    });
  }

  const impIntGeneral = Math.max(0, r2(parseNumero(raw?.impuestos_internos) || 0));
  const totalDeclarado = parseNumero(raw?.total);

  const netoCalculado = r2(renglones.reduce((a, x) => a + x.neto, 0));
  const ivaCalculado = r2(renglones.reduce((a, x) => a + (x.neto * x.alicuota_iva) / 100, 0));
  const percTotal = r2(percepciones.reduce((a, x) => a + x.importe, 0));
  const impIntLineas = r2(renglones.reduce((a, x) => a + x.imp_int, 0));
  const totalCalculado = r2(netoCalculado + ivaCalculado + percTotal + impIntLineas + impIntGeneral);

  const totalFinal = totalDeclarado != null && totalDeclarado > 0 ? r2(totalDeclarado) : totalCalculado;

  if (!proveedor.nombre && !proveedor.cuit) {
    advertencias.push('No se pudo leer con claridad el nombre ni el CUIT del proveedor.');
  }
  if (!tipo) {
    advertencias.push('Elegí el tipo de comprobante (FcA, FcB, FcC o Ticket) antes de guardar.');
  }
  if (!numero) {
    advertencias.push('No se distinguió el número de comprobante; revisalo antes de guardar.');
  }
  if (!fecha) {
    advertencias.push('No se pudo leer la fecha del comprobante.');
  }
  if (!renglones.length) {
    advertencias.push('No se pudieron separar los renglones automáticamente; cargá el detalle a mano.');
  }
  if (totalDeclarado != null && totalDeclarado > 0 && renglones.length > 0) {
    const diff = Math.abs(totalCalculado - totalDeclarado);
    const tol = Math.max(5, totalDeclarado * 0.01);
    if (diff > tol) {
      advertencias.push(
        `La suma de renglones e impuestos ($ ${totalCalculado.toLocaleString('es-AR', { minimumFractionDigits: 2 })}) difiere del total leído ($ ${totalDeclarado.toLocaleString('es-AR', { minimumFractionDigits: 2 })}). Revisá descuentos, IVA o percepciones.`
      );
    }
  }
  if (moneda === 'USD') {
    advertencias.push('El comprobante parece estar en dólares (USD). Verificá la cotización antes de guardar.');
  }

  return {
    factura: {
      proveedor,
      comprobante: {
        tipo,
        prefijo,
        numero,
        fecha,
        moneda,
        cae: cleanTxt(compRaw.cae, 32),
      },
      renglones,
      percepciones,
      impuestos_internos: impIntGeneral,
      subtotal_neto: netoCalculado,
      iva_total: ivaCalculado,
      total: totalFinal,
      total_calculado: totalCalculado,
      observaciones: cleanTxt(raw?.observaciones, 240),
    },
    advertencias,
  };
}

function sinTildes(s) {
  return String(s || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^a-z0-9\s]/g, ' ').replace(/\s+/g, ' ').trim();
}

function puntajeSimilitud(a, b) {
  const sa = sinTildes(a);
  const sb = sinTildes(b);
  if (!sa || !sb) return 0;
  if (sa === sb) return 1;
  if (sb.includes(sa) || sa.includes(sb)) return 0.8;
  const ta = new Set(sa.split(' ').filter((w) => w.length >= 3));
  const tb = new Set(sb.split(' ').filter((w) => w.length >= 3));
  if (!ta.size || !tb.size) return 0;
  let inter = 0;
  for (const w of ta) if (tb.has(w)) inter += 1;
  return inter / Math.max(ta.size, tb.size);
}

async function sugerirCoincidenciasDB(organizationId, businessId, factura, dbPool = pool) {
  if (!organizationId && !businessId) return factura;
  try {
    let provMatch = null;
    if (organizationId) {
      const { rows: provs } = await dbPool.query(
        'SELECT id, nombre, razon, cuit FROM gestion_proveedores WHERE organization_id = $1 LIMIT 1500',
        [organizationId]
      );
      const cuitBuscado = String(factura.proveedor?.cuit || '').replace(/\D/g, '');
      if (cuitBuscado.length === 11) {
        provMatch = provs.find((p) => String(p.cuit || '').replace(/\D/g, '') === cuitBuscado) || null;
      }
      if (!provMatch && (factura.proveedor?.nombre || factura.proveedor?.razon_social)) {
        let mejorScore = 0;
        for (const p of provs) {
          const s1 = puntajeSimilitud(factura.proveedor.nombre, p.nombre);
          const s2 = puntajeSimilitud(factura.proveedor.razon_social, p.razon || p.nombre);
          const s = Math.max(s1, s2);
          if (s >= 0.65 && s > mejorScore) {
            mejorScore = s;
            provMatch = p;
          }
        }
      }
    }

    let insumos = [];
    if (businessId && factura.renglones.length) {
      const { rows } = await dbPool.query(
        `SELECT i.id, i.codigo_maxi AS codigo, i.nombre, i.unidad_med AS medida
           FROM insumos i
          WHERE i.business_id = $1
             OR i.business_id = (
               SELECT id FROM app_businesses
                WHERE organization_id = $2
                ORDER BY id ASC LIMIT 1
             )
          LIMIT 3000`,
        [businessId, organizationId]
      );
      insumos = rows || [];
    }

    const renglones = factura.renglones.map((r) => {
      let insMatch = null;
      let best = 0;
      for (const ins of insumos) {
        const sc = puntajeSimilitud(r.descripcion, ins.nombre);
        if (sc >= 0.65 && sc > best) {
          best = sc;
          insMatch = { id: ins.id, codigo: ins.codigo, nombre: ins.nombre, medida: ins.medida };
        }
      }
      return { ...r, insumo_sugerido: insMatch };
    });

    return {
      ...factura,
      proveedor_match: provMatch
        ? { id: provMatch.id, nombre: provMatch.nombre, razon: provMatch.razon, cuit: provMatch.cuit }
        : null,
      renglones,
    };
  } catch (e) {
    // Nunca romper la lectura de factura por un fallo de sugerencias en DB.
    console.warn('[iaFactura] sugerirCoincidenciasDB:', e.message);
    return factura;
  }
}

async function leerFactura({
  businessId,
  branchId = null,
  userId = null,
  fileDataUrl = null,
  fileBase64 = null,
  mimeType = null,
  nota = '',
}, deps = {}) {
  const cuotas = deps.iaCuotas || iaCuotas;
  const prov = deps.gemini || gemini;
  const dbPool = deps.pool || pool;

  const doc = cargarDocumentoFactura({ fileDataUrl, fileBase64, mimeType });
  if (doc.error) return doc;

  const disp = await cuotas.verificarDisponibilidad({
    businessId,
    branchId,
    funcion: 'leer_factura',
  });
  if (!disp.permitido) {
    return {
      error: disp.motivo || 'ia_no_disponible',
      message: disp.message,
      modo: disp.modo,
      restantesPreview: disp.restantesPreview ?? 0,
      restantesFuncion: disp.restantesFuncion ?? 0,
    };
  }

  const extra = cleanTxt(nota, 180);
  const pedido = [
    'Leé esta factura o ticket argentino y devolvé el JSON estructurado completo.',
    extra ? `Nota del usuario: ${extra}` : '',
  ].filter(Boolean).join('\n');

  const res = await prov.generarTexto({
    apiKey: disp.apiKey,
    modelo: disp.modeloTexto,
    system: SISTEMA_FACTURA,
    parts: [
      { inlineData: { mimeType: doc.mimeType, data: doc.dataBase64 } },
      { text: pedido },
    ],
    json: true,
    maxOutputTokens: 3200,
    temperature: 0.1,
    timeoutMs: 65000,
    ...(deps.fetchImpl ? { fetchImpl: deps.fetchImpl } : {}),
  });

  const esPreview = disp.modo === 'preview';
  if (res.error || !res.json || typeof res.json !== 'object') {
    const errCode = res.error || 'ia_respuesta_invalida';
    await cuotas.registrarUso({
      organizationId: disp.organizationId,
      businessId: disp.businessId,
      branchId: disp.branchId,
      userId,
      funcion: 'leer_factura',
      modelo: disp.modeloTexto,
      esPreview,
      ok: false,
      errorCode: errCode,
      meta: { mimeType: doc.mimeType },
    }).catch(() => {});
    if (esPreview && (res.error === 'ia_cuota_google_agotada' || res.error === 'ia_clave_invalida')) {
      return {
        ...res,
        message: 'La vista previa gratuita alcanzó su límite en este momento. Conectá tu propia API Key de Google Gemini en Configuración › Conexiones.',
      };
    }
    return res.error
      ? res
      : { error: 'ia_respuesta_invalida', message: 'La IA no pudo interpretar la factura. Probá con una foto más nítida y bien iluminada.' };
  }

  const { factura: factNorm, advertencias } = normalizarFacturaIA(res.json);
  const facturaEnriquecida = await sugerirCoincidenciasDB(
    disp.organizationId,
    disp.businessId,
    factNorm,
    dbPool
  );

  await cuotas.registrarUso({
    organizationId: disp.organizationId,
    businessId: disp.businessId,
    branchId: disp.branchId,
    userId,
    funcion: 'leer_factura',
    modelo: res.modelo,
    esPreview,
    ok: true,
    tokensIn: res.usage?.tokensIn || 0,
    tokensOut: res.usage?.tokensOut || 0,
    costoEstimadoUsd: res.costoEstimadoUsd || 0,
    meta: { mimeType: doc.mimeType, renglones: facturaEnriquecida.renglones.length },
  }).catch((e) => console.error('[iaFactura] registrarUso:', e.message));

  const restantesDespues = Math.max(0, Number(disp.restantesFuncion || 1) - 1);
  return {
    ok: true,
    modo: disp.modo,
    es_preview: esPreview,
    puede_aplicar: !esPreview,
    modelo: res.modelo,
    factura: facturaEnriquecida,
    advertencias,
    restantes_hoy: esPreview ? 0 : restantesDespues,
    preview_restantes: esPreview ? restantesDespues : 0,
  };
}

module.exports = {
  cargarDocumentoFactura,
  normalizarFacturaIA,
  normalizarTipoComprobante,
  normalizarCuit,
  normalizarFechaISO,
  leerFactura,
};
