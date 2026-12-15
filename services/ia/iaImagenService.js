// services/ia/iaImagenService.js
//
// Etapa 2 de IA por cliente (Google Gemini BYOK): mejora fotográfica de platos / artículos de venta
// desde el Modal de Receta. Mantiene fielmente el producto real (sin inventar ingredientes),
// respeta topes diarios por negocio/sucursal y soporta vista previa gratuita limitada.
'use strict';

const gemini = require('./geminiProvider');
const iaCuotas = require('./iaCuotasService');

const MAX_BYTES = 8 * 1024 * 1024;
const MIME_VALIDOS = new Set(['image/jpeg', 'image/jpg', 'image/png', 'image/webp']);
const HOSTS_URL_PERMITIDOS = ['res.cloudinary.com'];

const ESTILOS_FOTO = Object.freeze({
  carta: {
    id: 'carta',
    nombre: 'Carta / Menú profesional',
    descripcion: 'Luz cálida natural de restaurante, mesa prolija y foco nítido en el plato.',
    instruccion: 'Iluminación natural suave y cálida de restaurante profesional, profundidad de campo elegante sobre una superficie gastronómica limpia y neutra (madera cálida o piedra mate), colores apetitosos y naturales.',
  },
  fondo_claro: {
    id: 'fondo_claro',
    nombre: 'Fondo limpio (delivery / catálogo)',
    descripcion: 'Fondo claro y prolijo estilo PedidosYa / Rappi, con sombra suave realista.',
    instruccion: 'Fondo limpio, claro y uniforme estilo catálogo gastronómico / app de delivery, con sombra natural muy suave debajo del plato y máxima nitidez del producto.',
  },
  gourmet: {
    id: 'gourmet',
    nombre: 'Editorial / Nocturno',
    descripcion: 'Luz lateral tipo fotografía gastronómica de autor sobre fondo oscuro elegante.',
    instruccion: 'Iluminación lateral suave estilo fotografía gastronómica editorial, fondo oscuro mate elegante, realzando texturas, frescura y brillo natural de la comida.',
  },
});

function construirPromptFoto({ estilo = 'carta', nombreProducto = '', nota = '' } = {}) {
  const est = ESTILOS_FOTO[estilo] || ESTILOS_FOTO.carta;
  const prod = String(nombreProducto || '').trim().slice(0, 100);
  const extra = String(nota || '').trim().slice(0, 180);

  const partes = [
    'Sos un fotógrafo gastronómico profesional. Mejorá esta fotografía real de un plato o bebida de restaurante.',
    prod ? `Producto fotografiado: "${prod}".` : '',
    `Estilo deseado: ${est.instruccion}`,
    'REGLAS ESTRICTAS:',
    '- Conservá EXACTAMENTE el mismo plato, porción, ingredientes visibles, vajilla principal y formato real del producto.',
    '- NO agregues ingredientes que no estén en la foto original, NO cambies el tipo de comida ni inventes texto, logos o marcas de agua.',
    '- Limpiá elementos molestos del entorno (manos, cables, mesas sucias, objetos desordenados del fondo) y corregí iluminación, balance de blancos, contraste y encuadre.',
    '- Resultado fotográfico realista, listo para carta digital o menú.',
    extra ? `Indicación adicional del dueño: ${extra}` : '',
  ].filter(Boolean);

  return partes.join('\n');
}

function esUrlPermitida(rawUrl) {
  try {
    const u = new URL(String(rawUrl || '').trim());
    if (u.protocol !== 'https:') return false;
    const host = u.hostname.toLowerCase();
    return HOSTS_URL_PERMITIDOS.some((h) => host === h || host.endsWith(`.${h}`));
  } catch {
    return false;
  }
}

async function cargarImagenDesdeEntrada({ imageDataUrl, imageBase64, mimeType, imageUrl }, { fetchImpl = fetch } = {}) {
  const rawData = imageDataUrl || imageBase64;
  if (rawData && typeof rawData === 'string') {
    const m = rawData.match(/^data:(image\/[a-z0-9.+-]+);base64,(.+)$/i);
    const mime = (m ? m[1] : (mimeType || 'image/jpeg')).toLowerCase().replace('image/jpg', 'image/jpeg');
    const b64 = (m ? m[2] : rawData).replace(/\s+/g, '');
    if (!MIME_VALIDOS.has(mime)) {
      return { error: 'ia_imagen_invalida', message: 'Formato de imagen no soportado. Usá JPG, PNG o WebP.' };
    }
    const approxBytes = Math.floor((b64.length * 3) / 4);
    if (!b64 || approxBytes > MAX_BYTES) {
      return { error: 'ia_imagen_muy_grande', message: 'La imagen supera el límite de 8 MB.' };
    }
    return { ok: true, imageBase64: b64, mimeType: mime };
  }

  if (imageUrl && typeof imageUrl === 'string') {
    if (!esUrlPermitida(imageUrl)) {
      return { error: 'ia_url_no_permitida', message: 'Solo se pueden procesar imágenes subidas en Lazarillo.' };
    }
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort('timeout'), 15000);
    try {
      const resp = await fetchImpl(imageUrl, { signal: ctrl.signal });
      if (!resp.ok) {
        return { error: 'ia_imagen_no_descargada', message: 'No se pudo leer la foto original para mejorarla.' };
      }
      const ct = String(resp.headers?.get?.('content-type') || 'image/jpeg').split(';')[0].trim().toLowerCase().replace('image/jpg', 'image/jpeg');
      const mime = MIME_VALIDOS.has(ct) ? ct : 'image/jpeg';
      const buf = Buffer.from(await resp.arrayBuffer());
      if (!buf.length || buf.length > MAX_BYTES) {
        return { error: 'ia_imagen_muy_grande', message: 'La imagen supera el límite de 8 MB.' };
      }
      return { ok: true, imageBase64: buf.toString('base64'), mimeType: mime };
    } catch {
      return { error: 'ia_imagen_no_descargada', message: 'No se pudo descargar la foto original.' };
    } finally {
      clearTimeout(timer);
    }
  }

  return { error: 'ia_sin_imagen', message: 'Seleccioná una foto para mejorar con IA.' };
}

async function mejorarFotoReceta({
  businessId,
  branchId = null,
  userId = null,
  articuloId = null,
  nombreProducto = '',
  estilo = 'carta',
  nota = '',
  aspectRatio = '1:1',
  imageDataUrl = null,
  imageBase64 = null,
  mimeType = null,
  imageUrl = null,
}, deps = {}) {
  const cuotas = deps.iaCuotas || iaCuotas;
  const prov = deps.gemini || gemini;

  const img = await cargarImagenDesdeEntrada(
    { imageDataUrl, imageBase64, mimeType, imageUrl },
    { fetchImpl: deps.fetchImpl || fetch }
  );
  if (img.error) return img;

  const disp = await cuotas.verificarDisponibilidad({
    businessId,
    branchId,
    funcion: 'mejorar_imagen',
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

  const prompt = construirPromptFoto({ estilo, nombreProducto, nota });
  const res = await prov.editarImagen({
    apiKey: disp.apiKey,
    modelo: disp.modeloImagen,
    imageBase64: img.imageBase64,
    mimeType: img.mimeType,
    prompt,
    aspectRatio,
    ...(deps.fetchImpl ? { fetchImpl: deps.fetchImpl } : {}),
  });

  const esPreview = disp.modo === 'preview';
  if (res.error) {
    await cuotas.registrarUso({
      organizationId: disp.organizationId,
      businessId: disp.businessId,
      branchId: disp.branchId,
      userId,
      funcion: 'mejorar_imagen',
      modelo: disp.modeloImagen,
      esPreview,
      ok: false,
      errorCode: res.error,
      meta: { estilo, articuloId },
    }).catch(() => {});
    if (esPreview && (res.error === 'ia_cuota_google_agotada' || res.error === 'ia_clave_invalida')) {
      return {
        ...res,
        message: 'La vista previa gratuita de fotos no está disponible en este momento (requiere facturación activa en Google). Conectá tu propia API Key de Google Gemini en Configuración › Conexiones.',
      };
    }
    return res;
  }

  await cuotas.registrarUso({
    organizationId: disp.organizationId,
    businessId: disp.businessId,
    branchId: disp.branchId,
    userId,
    funcion: 'mejorar_imagen',
    modelo: res.modelo,
    esPreview,
    ok: true,
    tokensIn: res.usage?.tokensIn || 0,
    tokensOut: res.usage?.tokensOut || 0,
    costoEstimadoUsd: res.costoEstimadoUsd || 0,
    meta: { estilo, articuloId },
  }).catch((e) => console.error('[iaImagen] registrarUso:', e.message));

  const restantesDespues = Math.max(0, Number(disp.restantesFuncion || 1) - 1);
  return {
    ok: true,
    modo: disp.modo,
    es_preview: esPreview,
    puede_guardar: !esPreview,
    modelo: res.modelo,
    estilo: ESTILOS_FOTO[estilo]?.id || 'carta',
    imageDataUrl: `data:${res.mimeType};base64,${res.imageBase64}`,
    mimeType: res.mimeType,
    restantes_hoy: esPreview ? 0 : restantesDespues,
    preview_restantes: esPreview ? restantesDespues : 0,
  };
}

module.exports = {
  ESTILOS_FOTO,
  construirPromptFoto,
  esUrlPermitida,
  cargarImagenDesdeEntrada,
  mejorarFotoReceta,
};
