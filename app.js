// app.js
require('dotenv').config();
require('events').defaultMaxListeners = 30;

const express = require('express');
const morgan = require('morgan');
const { randomUUID } = require('crypto');
const path = require('path');
const fs = require('fs');

const { startCron, startGestionCron } = require('./services/cron');
const { runMigrations } = require('./db/migrations');

// Auth middlewares
const { authRequired, loadActiveBusiness } = require('./middleware/authMiddleware');
const requireAppAdmin = require('./middleware/requireAppAdmin');
const maintenanceMode = require('./middleware/maintenanceMode');

// Rutas
const authRoutes = require('./routes/authRoutes');
const devRoutes = require('./routes/devRoutes');
const businessRoutes = require('./routes/businessRoutes');
const adminRoutes = require('./routes/admin.routes');
const adminCronRoutes = require('./routes/adminCronRoutes');
const adminRebuildAgg = require('./routes/adminRebuildAggRoutes');
const agrupacionesRoutes = require('./routes/agrupacionesRoutes');
const articleListsRoutes = require('./routes/articleListsRoutes');
const priceListsRoutes = require('./routes/priceListsRoutes');
const ventasRoutes = require('./routes/ventasRoutes');
const insumosRoutes = require('./routes/insumosRoutes');
const purchasesRoutes = require('./routes/purchasesRoutes');
const salesBatchesRoutes = require('./routes/salesRoutes');          
const { resolveInsumoBusiness } = require('./middleware/resolveInsumoBusiness');
const divisionsRoutes = require('./routes/divisionsRoutes');
const diagnosticRoutes = require('./routes/diagnosticRoutes');
const organizationsRoutes = require('./routes/organizationsRoutes');
const recetasRoutes       = require('./routes/recetasRoutes');
const recetasBulkRoutes   = require('./routes/recetasBulkRoutes');
const promocionesRoutes = require('./routes/promocionesRoutes');
const recetasElaboradosRoutes = require('./routes/recetasElaboradosRoutes');
const recetasImportRoutes        = require('./routes/recetasImportRoutes');
const articlePriceConfigRoutes   = require('./routes/articlePriceConfigRoutes');
const auditLogRoutes             = require('./routes/auditLogRoutes');
const metodosCoccionRoutes       = require('./routes/metodosCoccionRoutes');
const salesImportRoutes = require('./routes/salesImportRoutes');
const insumosImportRoutes   = require('./routes/insumosImportRoutes');
const insumosElaboradosRoutes = require('./routes/insumosElaboradosRoutes');
const onboardingRoutes = require('./routes/onboardingRoutes');
const recetaFotosRoutes = require('./routes/recetaFotosRoutes');
const recetaUploadRoutes = require('./routes/recetaUploadRoutes');
const articulosImportRoutes = require('./routes/articulosImportRoutes');
const ventasCSVRoutes = require('./routes/ventasCSVRoutes');    
const purchasesImportRoutes = require('./routes/purchasesImportRoutes');
const notificationsRoutes = require('./routes/notificationsRoutes');
const accessRoutes         = require('./routes/accessRoutes');
const requireActiveAccount = require('./middleware/requireActiveAccount');
const syncRoutes = require('./routes/syncRoutes');
const dashboardStoreRoutes = require('./routes/dashboardStore');
const rrhhRoutes = require('./routes/rrhhRoutes');
const gestionRoutes = require('./routes/gestionRoutes');
const pulsoRoutes = require('./routes/pulsoRoutes');
const kitRoutes = require('./routes/kitRoutes');
const kitAppRoutes = require('./routes/kitAppRoutes');
const branchesRouter = require("./routes/branchesRoutes");
const sectoresRoutes = require('./routes/sectoresRoutes');
const sectoresByIdRoutes = require('./routes/sectoresByIdRoutes');
const plazasRoutes = require('./routes/plazasRoutes');
const publicPantallaRoutes = require('./routes/publicPantallaRoutes');
const branchAccessRoutes = require('./routes/branchAccessRoutes');
const accessRequestsByIdRoutes = require('./routes/accessRequestsByIdRoutes');
const publicAccessRoutes = require('./routes/publicAccessRoutes');
const publicDemoRoutes = require('./routes/publicDemoRoutes');
const publicLandingRoutes = require('./routes/publicLandingRoutes');
const recetaProposalsRoutes = require('./routes/recetaProposalsRoutes');
const maxiPriceListsRoutes = require('./routes/maxiPriceListsRoutes');
const teamRoutes = require('./routes/teamRoutes');
const rolesRoutes = require('./routes/rolesRoutes');
const { requireSeccion, requireEdicionSeccion } = require('./services/auth/permisos');
const meRoutes = require('./routes/meRoutes');
const superusuarioRoutes = require('./routes/superusuarioRoutes');
const aiRoutes = require('./routes/aiRoutes');
const placesRoutes = require('./routes/placesRoutes');
const exposeProbe = process.env.EXPOSE_MAXI_PROBE === '1';
const devMaxiProbeRoutes = exposeProbe ? require('./routes/devMaxiProbeRoutes') : null;

// CORS unificado
const corsWithCache = require('./middleware/cors');

const app = express();

/* ----------- básicos ----------- */
app.set('trust proxy', 1);
app.disable('x-powered-by');

/* ----------- CORS (único, arriba de TODO) ----------- */
app.use(corsWithCache);

/* ----------- logging simple por request ----------- */
app.use((req, res, next) => {
  const id = randomUUID().slice(0, 8);
  const t0 = Date.now();
  const hdrs = { ...req.headers, authorization: req.headers.authorization ? '***' : undefined };
  console.log(`➡️ [${id}] ${req.method} ${req.originalUrl}`);
  if (process.env.LOG_REQUEST_HEADERS === '1') console.log(`   [${id}] headers:`, hdrs);
  res.on('finish', () =>
    console.log(`⬅️ [${id}] ${res.statusCode} ${req.method} ${req.originalUrl} (${Date.now() - t0}ms)`)
  );
  next();
});

/* ----------- parsers condicionales + logger HTTP ----------- */
// Skip body parser para upload multipart
app.use((req, res, next) => {
  const isMultipartUpload = 
    req.headers['content-type']?.includes('multipart/form-data') ||
    req.path.includes('/import-csv') ||
    req.path.includes('/purchases/import-csv') ||
    req.path.endsWith('/logo');
    
  if (isMultipartUpload && req.method === 'POST') {
    console.log('⏭️ [Body Parser] Skipping JSON parser para upload:', req.path);
    return next();
  }
  express.json({ limit: '50mb' })(req, res, next);
});

app.use((req, res, next) => {
  const isMultipartUpload = 
    req.headers['content-type']?.includes('multipart/form-data') ||
    req.path.includes('/import-csv') ||
    req.path.endsWith('/logo');
    
  if (isMultipartUpload && req.method === 'POST') {
    console.log('⏭️ [Body Parser] Skipping urlencoded parser para upload:', req.path);
    return next();
  }
  express.urlencoded({ extended: true, limit: '50mb' })(req, res, next);
});

app.use(morgan('➡️ :method :url :status :response-time ms'));

// Tablero #51: todo alta/baja/modificación que sale bien deja su aviso al equipo (agrupado por persona
// y área). Va antes de las rutas: solo escucha el final de la respuesta.
app.use(require('./services/avisosABM').avisosABM);

/* ----------- uploads públicos ----------- */
const uploadsDir = path.join(__dirname, 'uploads');
const logosDir = path.join(uploadsDir, 'logos');
fs.mkdirSync(logosDir, { recursive: true });
app.use('/uploads', express.static(path.join(__dirname, 'uploads')));

/* ----------- Conector de IA (MCP, #243): Streamable HTTP solo lectura ----------- */
// Autentica por token personal Bearer lzmcp_... (independiente del JWT de /api).
require('./services/mcp/mcpServer').montarRutasMcpHttp(app);

/* ----------- modo mantenimiento global (antes que cualquier ruta /api) ----------- */
app.use('/api', maintenanceMode);

/* ----------- rutas públicas ----------- */
app.use('/api/auth', authRoutes);
app.use('/api/dev', devRoutes);
app.use('/api/diagnostic', diagnosticRoutes);
// Kit vinculado (sin Drive): el instalador entra con usuario y contraseña y la corrida con la
// llave de su PC, por eso va antes del authRequired general.
app.use('/api/kit', kitRoutes);

// ✅ AGREGAR ACÁ — antes del guard global de /api
app.use('/api/recetas', recetaUploadRoutes);

if (exposeProbe) {
  app.use('/api/dev', devMaxiProbeRoutes);
}

/* ── Acceso/cupones (status y redeem son semipúblicos) ── */
app.use('/api/access', accessRoutes);

/* ── Vista Operación: alta por QR — pública, sin auth ── */
app.use('/api/public/access', publicAccessRoutes);
// Pedido de demo de la landing (sin auth).
app.use('/api/public/demo', publicDemoRoutes);
app.use('/api/public/landing', publicLandingRoutes); // logos de «Ya lo usan»
// Pantallas de TV de las plazas (sin login: token propio de la TV, solo lectura de su plaza).
app.use('/api/public/pantalla', publicPantallaRoutes);

// Tablero de tareas para Claude: solo lectura, con su propio token (CLAUDE_TOKEN), sin login.
app.use('/api/claude', require('./routes/claudeRoutes'));

/* ----------- CRON sin JWT (X-Cron-Secret) ----------- */
app.use('/api/cron', adminCronRoutes);

/* ----------- rebuild agregados (X-Cron-Secret opcional) ----------- */
app.use('/admin', adminRebuildAgg);

/* ----------- rutas con auth ----------- */
app.use('/api/admin', authRequired, requireAppAdmin, adminRoutes);
// Super usuarios de Lazarillo: no dependen de un negocio activo (van antes del guard global).
app.use('/api/superusuarios', authRequired, superusuarioRoutes);
// Manual de Lazarillo (16/11/2026): lo leen todos los usuarios con sesión.
// Las imágenes del manual van sin sesión (las pide un <img>); no cambian nunca: caché larga.
app.get('/api/manual/imagen/:id', async (req, res, next) => {
  try {
    const img = await require('./services/manualService').leerImagen(req.params.id);
    if (!img) return res.status(404).end();
    res.set('Content-Type', img.mime).set('Cache-Control', 'public, max-age=31536000, immutable').send(img.datos);
  } catch (e) { next(e); }
});
app.use('/api/manual', authRequired, require('./routes/manualRoutes'));

// Guard global de /api (después de /api/cron y /api/admin)
app.use('/api', authRequired, loadActiveBusiness);
// «Ver como» una persona: las lecturas del dueño se resuelven como esa persona (solo GET).
app.use('/api', require('./middleware/verComoPersona'));

// Verificar estado de cuenta activa (después de auth, antes de las rutas de negocio)
app.use('/api', requireActiveAccount);
app.use('/api/me', meRoutes);
app.use('/api/ai', aiRoutes);
app.use('/api/places', placesRoutes);
// Chat de Anthony "Que lo haga Lazarillo" (menú guiado → mensaje por mail al equipo).
app.use('/api/soporte', require('./routes/soporteRoutes'));

// rutas con auth
app.use('/api/team', teamRoutes);
app.use('/api/roles', rolesRoutes);

// Recetas en roles a medida (tablero #45, 16/11/2026): antes el permiso se aplicaba solo en el
// front. Un rol con Recetas «ver» o sin Recetas no puede escribir recetas, fotos, métodos de
// cocción ni tableros (plazas) llamando a la API directo. Las lecturas siguen abiertas porque
// Resultados y otras pantallas leen costos de recetas. Dueño, admin completo y staff: no cambia
// (req.permisos = null; el staff sigue con blockStaffWrite y las propuestas).
// Va ANTES de los routers montados en /api/businesses genérico (imports, métodos de cocción).
const edicionRecetas = requireEdicionSeccion('recetas', { lecturas: ['/insumos-usados'] });
app.use('/api/businesses/:businessId/recetas', edicionRecetas);
app.use('/api/businesses/:businessId/metodos-coccion', edicionRecetas);
app.use('/api/businesses/:businessId/articles/:articleId/receta', edicionRecetas);
app.use('/api/businesses/:businessId/insumos/:insumoId/receta', edicionRecetas);
app.use('/api/businesses/:businessId/plazas', edicionRecetas);
app.use('/api/recetas', edicionRecetas);

// módulos sin :businessId en la URL
app.use('/api/insumos', resolveInsumoBusiness, insumosRoutes);
app.use('/api/ventas', ventasRoutes);
app.use('/api/purchases', authRequired, purchasesRoutes);
app.use('/api/sales', salesBatchesRoutes);                    
app.use('/api/divisions', divisionsRoutes);
app.use('/api/ventas-csv', ventasCSVRoutes);
app.use('/api/insumos', insumosElaboradosRoutes);
app.use("/api/businesses/:bizId/branches", branchesRouter);
app.use('/api/businesses/:businessId/sectores', sectoresRoutes);
app.use('/api/sectores', sectoresByIdRoutes);
app.use('/api/businesses/:businessId/plazas', plazasRoutes);
app.use('/api/businesses/:businessId/receta-proposals', recetaProposalsRoutes);
app.use('/api/businesses/:businessId', branchAccessRoutes);
app.use('/api/access-requests', accessRequestsByIdRoutes);
app.use('/api', maxiPriceListsRoutes);

/* =========================================================
   ✅ ORDEN IMPORTANTE EN /api/businesses
 ========================================================= */

// 1) IMPORTS CSV (más específico) primero
app.use('/api/businesses', salesImportRoutes);
app.use('/api/businesses', purchasesImportRoutes);
app.use('/api/businesses', insumosImportRoutes);
app.use('/api/businesses', articulosImportRoutes);
app.use('/api/businesses', recetasImportRoutes);
app.use('/api/businesses', onboardingRoutes);
app.use('/api/businesses', articlePriceConfigRoutes);
app.use('/api/businesses', auditLogRoutes);
app.use('/api/businesses', metodosCoccionRoutes);

// 2) rutas específicas por businessId
app.use('/api/businesses/:businessId/notifications', notificationsRoutes);
app.use('/api/businesses/:businessId/sync', syncRoutes);
app.use('/api/businesses/:businessId/dashboard-store', dashboardStoreRoutes);
// Funciones por negocio (Diego 17/11/2026): lo oculto para el negocio también se corta acá.
const { requireFuncion } = require('./middleware/requireFuncion');
const funcionAdministracion = requireFuncion('conciliacion', 'movimientos-bancarios', 'clientes');
const funcionClientes = requireFuncion('clientes');
app.use('/api/businesses/:businessId/rrhh', requireFuncion('rrhh'), requireSeccion('rrhh'), rrhhRoutes);
app.use('/api/businesses/:businessId/gestion', gestionRoutes);
app.use('/api/businesses/:businessId/conciliacion', funcionAdministracion, require('./routes/conciliacionRoutes'));
// Anular un comprobante de venta (Diego 15/12/2026): facturación, conciliación y ventas por artículo.
app.use('/api/businesses/:businessId/ventas-anuladas', require('./routes/ventasAnuladasRoutes'));
// Mercado Pago: la conexión y los cargos (los usa el Panel) quedan siempre; lo que alimenta la
// conciliación y los clientes se corta si esas funciones están ocultas.
app.use('/api/businesses/:businessId/mercadopago', (req, res, next) => {
  if (/^\/(sincronizar|reporte)(\/|$)/.test(req.path)) return funcionAdministracion(req, res, next);
  if (/^\/clientes(\/|$)/.test(req.path)) return funcionClientes(req, res, next);
  return next();
}, require('./routes/mercadopagoRoutes'));
app.use('/api/businesses/:businessId/mercadolibre', require('./routes/mercadolibreRoutes'));
app.use('/api/businesses/:businessId/fudo', require('./routes/fudoRoutes'));
app.use('/api/businesses/:businessId/wona', require('./routes/wonaRoutes'));
// Cucina (01/12/2026): API oficial, solo lectura (services/cucinaService.js).
app.use('/api/businesses/:businessId/cucina', require('./routes/cucinaRoutes'));
// Waitry (07/12/2026): API oficial, solo lectura (services/waitryService.js).
app.use('/api/businesses/:businessId/waitry', require('./routes/waitryRoutes'));
// Inteligencia Artificial BYOK (Google Gemini, 10/12/2026): config, cuotas diarias y herramientas IA.
app.use('/api/businesses/:businessId/ia', require('./routes/iaClienteRoutes'));
// Conector de IA (MCP, #243/#244): permisos «Conectar IA», conexiones activas y autorización OAuth.
app.use('/api/businesses/:businessId/mcp', require('./routes/mcpRoutes'));
app.use('/api/mcp/oauth', require('./routes/mcpOAuthRoutes'));
app.use('/api/businesses/:businessId/arca', require('./routes/arcaRoutes'));
app.use('/api/businesses/:businessId/produccion', requireFuncion('produccion'), require('./routes/produccionRoutes'));
app.use('/api/businesses/:businessId/mantenimiento', requireFuncion('mantenimiento'), require('./routes/mantenimientoRoutes'));
// Etiquetas: formato por negocio (cualquier impresora, desde el navegador) y registro de impresiones (01/12/2026).
app.use('/api/businesses/:businessId/etiquetas', requireFuncion('produccion', 'mantenimiento'), require('./routes/etiquetasRoutes'));
app.use('/api/businesses/:businessId/pulso', pulsoRoutes);
app.use('/api/businesses/:businessId/kit', kitAppRoutes);

// organizaciones y recetas
app.use('/api', organizationsRoutes);
app.use('/api/businesses/:businessId/articles/:articleId/receta', recetasRoutes);
app.use('/api/businesses/:businessId/promociones', promocionesRoutes);
app.use('/api/businesses/:businessId/servicios', require('./routes/serviciosRoutes'));
app.use('/api/businesses/:businessId/recetas', recetasBulkRoutes);
const { getRecetasElaboradosMapa } = require('./controllers/recetasElaboradosController');
app.use('/api/businesses/:businessId/recetas-elaborados', authRequired, getRecetasElaboradosMapa);
app.use('/api/businesses/:businessId/insumos/:insumoId/receta', recetasElaboradosRoutes);
app.use('/api/recetas', recetaFotosRoutes);

// 3) businesses base después
app.use('/api/businesses', businessRoutes);
app.use('/api/businesses', priceListsRoutes);
app.use('/api/businesses', articleListsRoutes);

// 4) genérica al final
app.use('/api/businesses/:businessId', agrupacionesRoutes);

/* util debug */
app.get('/api/_debug/whoami', authRequired, (req, res) => {
  res.json({
    uid: req.user?.id,
    role: req.user?.role,
    active_business_id: req.user?.active_business_id,
    headers_x_business_id: req.header('X-Business-Id'),
  });
});

/* health */
app.get('/health', (_req, res) => res.json({ ok: true }));

/* 404 + errores */
app.use((req, res) => res.status(404).json({ error: 'not_found', path: req.originalUrl }));

app.use((err, req, res, _next) => {
  console.error('Unhandled error:', err.stack || err);
  const status = err.status || 500;
  res.status(status).json({
    error: status === 401 ? 'unauthorized' : 'internal',
    message: err.message || 'internal_error',
  });
});

/* ----------- cron en prod ----------- */
if (process.env.CRON_ENABLED === '1') {
  startCron();
}
// Ingesta de gestion: decide sola si corre en este servicio (ver services/cron.js).
startGestionCron();

console.log('📂 Usando base de datos PG:', process.env.PGDATABASE);

const PORT = process.env.PORT || 4000;
(async () => {
  try {
    await runMigrations();
    console.log('✅ Migraciones ejecutadas');
    app.listen(PORT, () => console.log(`🚀 http://localhost:${PORT}`));
    // Recalcular una sola vez los costos con impuestos (10/11/2026). Corre en un solo servicio.
    require('./services/tareasUnicas/recalculoCostoConImpuestos').programar();
    // Recetas al día con el desperdicio global guardado (una sola vez, 11/11/2026).
    require('./services/tareasUnicas/recalculoDesperdicio').programar();
    // Unificar el costo de tabla y modal (desperdicio + mermas, recetas de todas las sucursales). 10/11/2026.
    require('./services/tareasUnicas/unificarCostosRecetas').programar();
    // Costo por local (insumo_costos_local). 10/11/2026.
    require('./services/tareasUnicas/costosPorLocal').programar();
    // Costo de las promos = costo de la receta de sus artículos, no su precio de venta. 11/11/2026.
    require('./services/tareasUnicas/costoPromosComponentes').programar();
    require('./services/tareasUnicas/promosDuplicadas').programar();
    // Promos con costo por unidad desfasado (la edición solo tocaba costo_total). 01/12/2026.
    require('./services/tareasUnicas/costoUnitarioPromos').programar();
    // Promos armadas con otras promos: el componente-promo quedaba en $ 0. 04/12/2026.
    require('./services/tareasUnicas/promosDePromos').programar();
    // Pendientes de desarrollo que deja Claude en claude/sync.json (sin login, Diego 15/11/2026).
    require('./services/claudeSync').programar();
    // Calendario de feriados único (lz_feriados): caché de los nacionales para «Sin carga». 20/11/2026.
    { const fer = require('./services/feriadosService'); fer.refrescarNacionales(); setInterval(fer.refrescarNacionales, 6 * 3600 * 1000).unref(); }
    // Primera carga de salidas de stock sin venta (informe 27) — pendiente #109, 17/11/2026.
    require('./services/tareasUnicas/salidasStockInicial').programar();
    // Primera carga de los cierres mensuales (food cost, teórico, personal) — #229, 15/12/2026.
    require('./services/tareasUnicas/cierresRelleno').programar();
    // Unir duplicados CSV ↔ Cucina en Renato (negocio 231) — 15/12/2026.
    require('./services/tareasUnicas/renatoCucinaDuplicados').programar();
    // Historial de precios de venta: carga hacia atrás con las ventas del kit, una vez por negocio (17/12/2026).
    require('./services/historialPrecios/reconstruccion').programar();
    // Avisos de aumento de la Canasta corregidos con el historial de precios, una vez por lugar (18/12/2026).
    require('./services/gestion/render/aumentosHistorial').programar();
  } catch (err) {
    console.error('❌ Error ejecutando migraciones:', err);
    process.exit(1);
  }
})();