// routes/iaClienteRoutes.js
//
// Configuración de Inteligencia Artificial (Google Gemini BYOK) por Organización -> Negocio -> Sucursal.
// Montada en /api/businesses/:businessId/ia (authRequired + requireActiveAccount ya corren antes).
//  - GET /estado: cualquier miembro del negocio (Staff solo recibe disponibilidad y cupo de acciones,
//    nunca API keys ni montos USD).
//  - GET /config, PUT /config, POST /probar, DELETE /clave, PUT /sucursales/limite: solo owner/admin.
//  - Errores de API Key de Google devuelven 422 (nunca 401, para no cerrar la sesión de Lazarillo).
'use strict';

const express = require('express');
const router = express.Router({ mergeParams: true });
const { requireBusinessRole } = require('../middleware/authMiddleware');
const { requireEdicionSeccion } = require('../services/auth/permisos');
const negocioDeLaUrl = require('../middleware/negocioDeLaUrl');
const { avisarAbm } = require('../services/notificationService');
const ia = require('../services/ia/iaCuotasService');
const iaImagen = require('../services/ia/iaImagenService');
const iaFactura = require('../services/ia/iaFacturaService');
const iaWebPrecios = require('../services/ia/iaWebPreciosService');

router.use((req, res, next) => {
  req.params.id = req.params.businessId;
  negocioDeLaUrl(req, res, next);
});

router.use((req, res, next) => {
  if (Number(req.params.businessId) !== Number(req.businessId)) {
    return res.status(403).json({ error: 'business_mismatch' });
  }
  next();
});

const bid = (req) => Number(req.businessId);

const STATUS = {
  negocio_no_encontrado: 404,
  sucursal_no_encontrada: 404,
  insumo_no_encontrado: 404,
  insumo_invalido: 400,
  ia_sin_clave: 400,
  ia_sin_imagen: 400,
  ia_imagen_invalida: 400,
  ia_imagen_muy_grande: 413,
  ia_sin_archivo: 400,
  ia_archivo_invalido: 400,
  ia_archivo_muy_grande: 413,
  ia_url_no_permitida: 400,
  ia_imagen_no_descargada: 422,
  ia_sin_imagen_salida: 502,
  ia_clave_invalida: 422,
  ia_clave_corrupta: 422,
  ia_cuota_google_agotada: 429,
  ia_modelo_no_disponible: 422,
  ia_pausada: 403,
  ia_sucursal_pausada: 403,
  sin_clave_cliente: 402,
  preview_agotado: 402,
  tope_diario_funcion: 429,
  tope_diario_tokens: 429,
  tope_diario_sucursal_funcion: 429,
  tope_diario_sucursal_tokens: 429,
  ia_timeout: 504,
  ia_error_red: 502,
  ia_error_proveedor: 502,
  ia_respuesta_invalida: 502,
};

const manejar = (fn) => async (req, res) => {
  try {
    const r = await fn(req);
    if (r && r.error) return res.status(STATUS[r.error] || 400).json(r);
    return res.json(r);
  } catch (e) {
    console.error('[iaCliente]', e.message);
    return res.status(500).json({ error: 'ia_error_interno', message: 'No se pudo procesar la consulta de IA.' });
  }
};

// Estado liviano para pantallas operativas (Recetas, Compras, Facturas): sin claves ni USD.
router.get('/estado', manejar((req) => ia.obtenerEstado(bid(req), {
  branchId: req.query?.branch_id ?? null,
  incluirAdmin: false,
})));

router.get('/estilos-foto', (_req, res) => {
  res.json({ ok: true, estilos: Object.values(iaImagen.ESTILOS_FOTO) });
});

// Etapa 2: mejorar foto de artículo de venta en Modal de Receta (devuelve vista previa Antes/Después).
// Permite dueño, admin o roles con edición de recetas; no guarda ni modifica la receta sola.
router.post('/mejorar-foto', requireEdicionSeccion('recetas'), manejar((req) => iaImagen.mejorarFotoReceta({
  businessId: bid(req),
  branchId: req.body?.branch_id ?? null,
  userId: req.user?.id,
  articuloId: req.body?.articulo_id ?? null,
  nombreProducto: req.body?.nombre_producto || '',
  estilo: req.body?.estilo || 'carta',
  nota: req.body?.nota || '',
  aspectRatio: req.body?.aspect_ratio || '1:1',
  imageDataUrl: req.body?.imageDataUrl || null,
  imageBase64: req.body?.imageBase64 || null,
  mimeType: req.body?.mimeType || null,
  imageUrl: req.body?.imageUrl || null,
})));

// De acá para abajo: solo Dueño o Administración.
router.use(requireBusinessRole('admin'));

// Etapa 3: leer foto o PDF de factura/ticket para precargar el formulario de Carga de Factura.
// Solo lectura (no guarda el gasto sola; el usuario revisa y guarda en ModalCargaFactura).
router.post('/leer-factura', manejar((req) => iaFactura.leerFactura({
  businessId: bid(req),
  branchId: req.body?.branch_id ?? null,
  userId: req.user?.id,
  fileDataUrl: req.body?.fileDataUrl || null,
  fileBase64: req.body?.fileBase64 || null,
  mimeType: req.body?.mimeType || null,
  nota: req.body?.nota || '',
})));

// Etapa 4: búsqueda web de precios y proveedores en Compras usando Google Gemini BYOK + Google Search Grounding.
// Solo lectura (no guarda proveedores ni modifica costos).
router.post('/buscar-precios-web', manejar((req) => iaWebPrecios.buscarPreciosWeb({
  businessId: bid(req),
  branchId: req.body?.branch_id ?? null,
  userId: req.user?.id,
  insumoId: req.body?.insumo_id ?? req.body?.insumoId,
  zona: req.body?.zona || '',
  presentacion: req.body?.presentacion || '',
  marca: req.body?.marca || '',
  otraVez: Boolean(req.body?.otraVez),
})));

router.get('/config', manejar((req) => ia.obtenerEstado(bid(req), {
  branchId: req.query?.branch_id ?? null,
  incluirAdmin: true,
})));

router.post('/probar', manejar((req) => ia.probarConexion(bid(req), {
  apiKey: req.body?.apiKey,
})));

router.put('/config', manejar(async (req) => {
  const r = await ia.guardarConfig(bid(req), req.user?.id, req.body || {});
  if (r.error) return r;
  const alcanceTxt = r.alcance === 'negocio' ? 'este negocio' : 'toda la organización';
  const accion = r.claveActualizada ? 'IA (Google Gemini) conectada' : 'Topes diarios de IA actualizados';
  avisarAbm(req, {
    businessId: bid(req),
    type: 'ia_config',
    title: accion,
    message: `Alcance: ${alcanceTxt}. Tope diario: ${Number(r.config?.tope_tokens_dia || 0).toLocaleString('es-AR')} tokens.`,
    clave: `ia_config_${bid(req)}`,
  });
  return r;
}));

router.delete('/clave', manejar(async (req) => {
  const alcance = req.query?.alcance || req.body?.alcance || 'auto';
  const r = await ia.desconectarClave(bid(req), req.user?.id, { alcance });
  if (r.error) return r;
  avisarAbm(req, {
    businessId: bid(req),
    type: 'ia_config',
    title: 'Clave de IA desconectada',
    message: `Se quitó la API Key de Google Gemini (${r.desconectadoDe === 'negocio' ? 'negocio' : 'organización'}).`,
    clave: `ia_clave_${bid(req)}`,
  });
  return r;
}));

router.put('/sucursales/limite', manejar(async (req) => {
  const r = await ia.guardarLimiteSucursal(bid(req), req.user?.id, req.body || {});
  if (r.error) return r;
  const sucNombre = (r.sucursales || []).find((s) => (s.branch_id ?? null) === (req.body?.branch_id ? Number(req.body.branch_id) : null))?.nombre || 'Principal';
  avisarAbm(req, {
    businessId: bid(req),
    type: 'ia_config',
    title: `Tope de IA actualizado (${sucNombre})`,
    message: req.body?.activa === false ? `IA pausada en ${sucNombre}.` : `Se actualizaron los límites diarios de ${sucNombre}.`,
    clave: `ia_suc_${bid(req)}_${req.body?.branch_id || 0}`,
  });
  return r;
}));

module.exports = router;
