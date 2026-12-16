// routes/businessRoutes.js
const { cacheJson, invalidateCacheForBiz } = require('../middleware/cacheJson');
const blockStaffWrite = require('../middleware/blockStaffWrite');
const express = require('express');
const router = express.Router();
const path = require('path');
const fs = require('fs');

const businesses = require('../controllers/businessController');
const {
  listArticlesFromDB,
  listArticlesTreeFromDB,
  listNuevos,
  salesSummaryFromDB,
  salesSeriesFromDB,
  syncNow,
  maxiArticlesProxy,
} = require('../controllers/syncController');
const { onboardBusiness } = require('../services/businessOnboarding');
const { authRequired } = require('../middleware/authMiddleware');
const loadBusiness = require('../middleware/loadBusiness');
const { requireBusinessAccessParam } = require('../middleware/requireBusinessAccess');
// El negocio de la URL manda sobre el activo al guardar datos y marca de un negocio (16/11/2026).
const negocioDeLaUrl = require('../middleware/negocioDeLaUrl');
const { refreshMenu } = require('../controllers/maxiMenuController');
const viewPrefsCtrl = require('../controllers/viewPrefsController');
const { searchPadrino } = require('../controllers/articulosABMController');
const syncRoutes = require('./syncRoutes');

// 🔴 ÚNICA importación del controlador de ventas
const sales = require('../controllers/salesSyncController');

const multer = require('multer');
const { CloudinaryStorage } = require('multer-storage-cloudinary');
const cloudinary = require('../config/cloudinary');

/* ───────── Cloudinary Storage ───────── */
const storage = new CloudinaryStorage({
  cloudinary: cloudinary,
  params: {
    folder: 'lazarillo/business-logos', // ✅ Carpeta en Cloudinary
    allowed_formats: ['jpg', 'png', 'jpeg', 'webp', 'gif', 'svg'],
    transformation: [{ width: 500, height: 500, crop: 'limit' }], // ✅ Resize automático
    public_id: (req, file) => `biz_${req.params.id}_${Date.now()}`, // ✅ Nombre único
  },
});

const upload = multer({
  storage,
  limits: { fileSize: 5 * 1024 * 1024 }, // 5 MB  
  fileFilter: (req, file, cb) => {
    console.log('🔍 Multer fileFilter:', {
      fieldname: file.fieldname,
      originalname: file.originalname,
      mimetype: file.mimetype,
    });

    const ok = /image\/(png|jpe?g|webp|gif|svg\+xml)/i.test(file.mimetype);

    if (!ok) {
      console.error('❌ Multer rechazó archivo:', file.mimetype);
      return cb(Object.assign(new Error('unsupported_file_type'), { code: 'UNSUPPORTED_TYPE' }));
    }

    console.log('✅ Multer aceptó archivo');
    cb(null, true);
  },
});

/* ───────── Logo: subir archivo ───────── */
// La subida a Cloudinary falla con errores que no siempre traen `message` (llegaba al front como
// «internal_error» sin pista, usuaria 16/11/2026): acá se responde con el motivo real.
function subirLogo(req, res, next) {
  upload.any()(req, res, (err) => {
    if (!err) return next();
    const detalle = err.message || err.error?.message || (typeof err === 'string' ? err : '') || JSON.stringify(err).slice(0, 300);
    console.error('❌ Subida de logo:', detalle, { http_code: err.http_code || err.error?.http_code, code: err.code, name: err.name });
    const status = err.code === 'LIMIT_FILE_SIZE' || err.code === 'UNSUPPORTED_TYPE' ? 400 : 502;
    return res.status(status).json({ error: 'logo_upload_failed', message: detalle, code: err.code || err.http_code || null });
  });
}
router.post('/:id/logo', negocioDeLaUrl, subirLogo, (req, res, next) => {
  // Buscar el archivo en cualquier campo
  const file = req.files?.find(f =>
    f.fieldname === 'file' ||
    f.fieldname === 'logo' ||
    f.fieldname === 'image'
  );

  req.file = file || null;

  console.log('🔍 Multer procesó:', {
    hasFiles: !!req.files,
    filesCount: req.files?.length || 0,
    fileFields: req.files?.map(f => f.fieldname) || [],
    selectedFile: req.file ? {
      fieldname: req.file.fieldname,
      originalname: req.file.originalname,
      size: req.file.size,
      cloudinaryUrl: req.file.path, // ✅ URL de Cloudinary
    } : null,
  });

  if (!req.file && !req.body?.url) {
    return res.status(400).json({
      error: 'missing_file',
      accept: ['png', 'jpg', 'jpeg', 'webp', 'gif', 'svg'],
      max_mb: 5,
    });
  }

  return ensureFn('businesses.uploadLogo', businesses.uploadLogo)(req, res, next);
});

/* ───────── Helper anti-crash ───────── */
function ensureFn(name, fn) {
  if (typeof fn !== 'function') {
    console.warn(`[routes/businesses] Handler faltante: ${name} -> responderá 501`);
    return (_req, res) => res.status(501).json({ error: 'not_implemented', handler: name });
  }
  return fn;
}

/* ───────── /uploads/logos ───────── */
const logosDir = path.join(__dirname, '..', 'uploads', 'logos');
fs.mkdirSync(logosDir, { recursive: true });

/* ───────── Auth + param :id ───────── */
router.use(authRequired);
router.param('id', requireBusinessAccessParam);

router.use('/:id/sync', syncRoutes);

/* ───────── Logo: subir archivo ───────── */
router.post('/:id/logo', upload.any(), (req, res, next) => {
  // Buscar el archivo en cualquier campo
  const file = req.files?.find(f =>
    f.fieldname === 'file' ||
    f.fieldname === 'logo' ||
    f.fieldname === 'image'
  );

  req.file = file || null;

  console.log('🔍 Multer procesó:', {
    hasFiles: !!req.files,
    filesCount: req.files?.length || 0,
    fileFields: req.files?.map(f => f.fieldname) || [],
    selectedFile: req.file ? {
      fieldname: req.file.fieldname,
      originalname: req.file.originalname,
      size: req.file.size
    } : null,
    hasBodyUrl: !!req.body?.url,
  });

  if (!req.file && !req.body?.url) {
    return res.status(400).json({
      error: 'missing_file',
      accept: ['png', 'jpg', 'jpeg', 'webp', 'gif', 'svg'],
      max_mb: 5,
      debug: {
        receivedFields: req.files?.map(f => f.fieldname) || [],
        bodyKeys: Object.keys(req.body || {}),
      }
    });
  }

  return ensureFn('businesses.uploadLogo', businesses.uploadLogo)(req, res, next);
});

/* ───────── Diagnóstico artículos directo desde Maxi ───────── */
router.get('/:id/maxi-articles-proxy', ensureFn('maxiArticlesProxy', maxiArticlesProxy));

/* ───────── Branding URL directa ───────── */
router.patch('/:id/branding-url', negocioDeLaUrl, ensureFn('businesses.setBrandingUrl', businesses.setBrandingUrl));

/* ───────── MAXI: ping (usa sales.maxiPing) ───────── */
router.get('/:id/maxi-ping', ensureFn('sales.maxiPing', sales.maxiPing));

/* ───────── CRUD base ───────── */
router.get('/', ensureFn('businesses.listMine', businesses.listMine));
router.post('/', ensureFn('businesses.create', businesses.create));

/* Negocio activo (¡ojo orden antes de '/:id'!) */
router.get('/active', ensureFn('businesses.getActive', businesses.getActive));
router.patch('/active', ensureFn('businesses.setActive', businesses.setActive));

/* ───────── Maxi credenciales / estado ───────── */
router.get('/:id/maxi-status', ensureFn('businesses.maxiStatus', businesses.maxiStatus));
router.post('/:id/maxi-credentials', ensureFn('businesses.maxiSave', businesses.maxiSave));
router.post('/:id/maxi-refresh-menu', ensureFn('refreshMenu', refreshMenu));

/* ───────── Catálogo (lecturas legacy) ───────── */
router.get('/:id/articles', cacheJson(300), ensureFn('listArticlesFromDB', listArticlesFromDB));
router.get('/:id/articles/tree', cacheJson(300), ensureFn('listArticlesTreeFromDB', listArticlesTreeFromDB));
// «Nuevos» de Artículos e Insumos (Diego 07/12/2026): los últimos dados de alta, sin la carga inicial.
router.get('/:id/nuevos', ensureFn('listNuevos', listNuevos));

/* ───────── Ventas: export CSV ───────── */
router.get(
  '/:id/sales/export',
  ensureFn('sales.exportSalesCsv', sales.exportSalesCsv)
);

/* ───────── Ventas: items agregados por día ───────── */
router.get(
  '/:id/sales/items',
  ensureFn('sales.listDailyItems', sales.listDailyItems)
);

/* ───────── Ventas: servicios del POS (salón, take away…) del período ───────── */
router.get(
  '/:id/sales/servicios',
  ensureFn('sales.salesServicios', sales.salesServicios)
);

/* ───────── Ventas: resumen por artículo ───────── */
router.get(
  '/:id/sales/summary',
  ensureFn('sales.salesSummary', sales.salesSummary)
);

/* ───────── Ventas: total del negocio por mes (sin desglose por artículo) ───────── */
router.get(
  '/:id/sales/monthly',
  ensureFn('sales.salesMonthly', sales.salesMonthly)
);

/* ───────── Ventas: primera fecha con datos (para Histórico) ───────── */
router.get(
  '/:id/sales/first-date',
  ensureFn('sales.getFirstSaleDate', sales.getFirstSaleDate)
);

/* ───────── Ventas legacy lectura (serie por artículo) ───────── */
function requireNumericParam(paramName) {
  return (req, res, next) => {
    const v = String(req.params[paramName] || '');
    if (!/^\d+$/.test(v)) return res.status(404).json({ error: 'not_found' });
    next();
  };
}

router.get(
  '/:id/sales/:articuloId',
  cacheJson(300),
  requireNumericParam('articuloId'),
  ensureFn('salesSeriesFromDB', salesSeriesFromDB)
);

/* ───────── Ventas: probes (diagnóstico) ───────── */
router.get('/:id/maxi-sales-probe', ensureFn('sales.maxiSalesProbe', sales.maxiSalesProbe));
router.get('/:id/maxi-sales-probe-v2', ensureFn('sales.maxiSalesProbeV2', sales.maxiSalesProbeV2));

router.get('/:id/sync-sales/diagnostic-raw', ensureFn('sales.diagnosticRaw', sales.diagnosticRaw));

/* ───────── Ventas V2 (estables) ───────── */
router.post('/:id/sync-sales/window', ensureFn('sales.syncWindow', sales.syncWindow));
router.post('/:id/sync-sales/backfill-once', ensureFn('sales.backfillOnce', sales.backfillOnce));
router.post('/:id/sync-sales/daily-auto', ensureFn('sales.dailyAuto', sales.dailyAuto));
router.post('/:id/sync-sales/rebuild-aggregates', ensureFn('sales.rebuildAggregates', sales.rebuildAggregates));

/* ───────── Adapter legacy para sync por body/query ───────── */
function adaptSyncSalesQueryToBody(req, _res, next) {
  const qMode = String(req.query.mode || '').toLowerCase();
  let mode = req.body?.mode || qMode || 'auto';
  if (qMode === 'backfill') mode = 'backfill_30d';

  const patch = { mode };
  if (req.query.windowDays && !req.body?.windowDays) {
    patch.windowDays = parseInt(String(req.query.windowDays), 10);
  }
  const cut = (s) => String(s || '').slice(0, 10);
  if (req.query.from && !req.body?.from) patch.from = cut(req.query.from);
  if (req.query.to && !req.body?.to) patch.to = cut(req.query.to);

  if ((req.query.dryrun === '1' || String(req.query.dryrun).toLowerCase() === 'true') && !req.body?.dryrun) {
    patch.dryrun = true;
  }
  req.body = { ...(req.body || {}), ...patch };
  next();
}

router.post(
  '/:id/sync-sales',
  adaptSyncSalesQueryToBody,
  async (req, res, next) => {
    try {
      const biz = req.business;
      const out = await sales.syncSalesForBusiness(biz, req.body, req);
      res.json({ ok: true, business_id: biz.id, sales: out });
    } catch (e) { next(e); }
  }
);

/* ───────── Sync catálogo (manual) ───────── */
router.post('/:id/sync', ensureFn('syncNow', syncNow));

/* ───────── Reconciliación manual ↔ Maxi (sin pasar por sync de Maxi) ───────── */
router.post('/:id/reconcile-manuals', async (req, res) => {
  const bizId = Number(req.params.id);
  if (!Number.isFinite(bizId)) return res.status(400).json({ error: 'invalid_business_id' });
  try {
    const { reconcileManualsAfterSync } = require('../services/manualReconciliation');
    const summary = await reconcileManualsAfterSync(bizId);
    return res.json({ ok: true, summary });
  } catch (e) {
    console.error('[reconcile-manuals] error:', e);
    return res.status(500).json({ ok: false, error: e.message });
  }
});

/* ───────── Restaurar valores originales de MaxiRest (formateo de nombre/rubro/subrubro) ───────── */
router.post('/:id/restore-maxi', async (req, res) => {
  const bizId = Number(req.params.id);
  if (!Number.isFinite(bizId)) return res.status(400).json({ error: 'invalid_business_id' });
  try {
    const pool = require('../config/db');
    const { rowCount } = await pool.query(
      `UPDATE maxi_articles
          SET nombre    = nombre_maxi,
              categoria = categoria_maxi,
              subrubro  = subrubro_maxi,
              precio    = COALESCE(precio_maxi, precio),
              updated_at = NOW()
        WHERE business_id = $1
          AND origen = 'maxi'
          AND nombre_maxi IS NOT NULL`,
      [bizId]
    );
    invalidateCacheForBiz(bizId);
    return res.json({ ok: true, restored: rowCount });
  } catch (e) {
    console.error('[restore-maxi] error:', e);
    return res.status(500).json({ ok: false, error: e.message });
  }
});

/* Default group helpers */
router.get('/:id/default-group', (req, res) => {
  const biz = req.business;
  const defaultId = biz?.props?.default_group_id ?? null;
  res.json({ ok: true, business_id: biz.id, default_group_id: defaultId });
});

router.patch('/:id/default-group', async (req, res, next) => {
  try {
    const biz = req.business;
    const groupId = (req.body?.groupId === null) ? null : Number(req.body?.groupId);
    if (groupId !== null && !Number.isFinite(groupId)) {
      return res.status(400).json({ error: 'invalid_group_id' });
    }
    await require('../config/db').query(
      `UPDATE app_businesses
         SET props = COALESCE(props,'{}'::jsonb) || jsonb_build_object('default_group_id', $2::int)
       WHERE id = $1`,
      [biz.id, groupId]
    );
    res.json({ ok: true, business_id: biz.id, default_group_id: groupId });
  } catch (e) { next(e); }
});

router.post('/:id/sync-sales/reconcile-and-rebuild',
  ensureFn('sales.reconcileAndRebuild', sales.reconcileAndRebuild));

router.get('/:id/view-prefs', viewPrefsCtrl.getViewPrefs);
router.post('/:id/view-prefs', viewPrefsCtrl.saveViewPref);
router.get('/:id/fav-group', viewPrefsCtrl.getFavoriteGroup);
router.post('/:id/fav-group', viewPrefsCtrl.saveFavoriteGroup);

router.post('/:businessId/rebuild-article-map', businesses.rebuildForBusiness);

router.post('/:id/onboard', async (req, res, next) => {
  try {
    const businessId = Number(req.params.id);
    const daysBack = Number(req.query.daysBack || 7);

    const result = await onboardBusiness(businessId, { daysBack });

    res.json(result);
  } catch (err) {
    next(err);
  }
});

/* Config del negocio — props públicas para el front */
router.get('/:id/config', async (req, res, next) => {
  try {
    // Leer SIEMPRE directo de DB — no usar req.business que puede estar cacheado
    const pool = require('../config/db');
    const bizId = Number(req.params.id);
    if (!Number.isFinite(bizId)) return res.status(400).json({ ok: false, error: 'ID inválido' });
    const { rows } = await pool.query(
      'SELECT props FROM app_businesses WHERE id = $1 LIMIT 1',
      [bizId]
    );
    // Redondeo por defecto según los precios del negocio, si nadie eligió uno (Diego 15/12/2026)
    const redondeoAuto = require('../services/redondeoAuto');
    const props = await redondeoAuto.completarRedondeo(pool, bizId, rows[0]?.props || {});
    res.json({
      ok: true,
            config: {
        articulos_costo_ideal: Number(props.articulos_costo_ideal ?? 30),
        insumos_costo_ideal: Number(props.insumos_costo_ideal ?? 30),
        compras_alerta_semanas: Number(props.compras_alerta_semanas ?? 4),
        ventas_alerta_dias: Number(props.ventas_alerta_dias ?? 30),
        precio_costeo_insumos: props.precio_costeo_insumos || 'ultima_compra',
        costo_con_impuestos: props.costo_con_impuestos !== false,
        redondeo_precios: redondeoAuto.redondeoEfectivo(props),
        redondeo_mostrar_modal: props.redondeo_mostrar_modal ?? true,
        // 'auto' = lo eligió Lazarillo según los precios (redondeo_auto: { valor, pct, n }); 'usuario' = lo eligió alguien
        redondeo_origen: redondeoAuto.eligioUsuario(props) ? 'usuario' : (props.redondeo_auto ? 'auto' : null),
        redondeo_auto: props.redondeo_auto || null,
        desperdicio_global_pct: Number(props.desperdicio_global_pct ?? 5),
        divisa: props.divisa || 'ARS',
        notificar_alta_articulo_insumo: props.notificar_alta_articulo_insumo ?? true,
        alertas_rubros_excluidos: Array.isArray(props.alertas_rubros_excluidos) ? props.alertas_rubros_excluidos.map(String) : [],
      },
    });
  } catch (e) { next(e); }
});

/* KPI de Food Cost — array completo, separado de /config para no engordar ese
   payload (se consulta en cada carga de ConfigContext). Se guarda con el
   PATCH /:id genérico de arriba, mandando { props: { food_cost_kpis: [...] } }. */
router.get('/:id/food-cost-kpis', async (req, res, next) => {
  try {
    const pool = require('../config/db');
    const bizId = Number(req.params.id);
    if (!Number.isFinite(bizId)) return res.status(400).json({ ok: false, error: 'ID inválido' });
    const { rows } = await pool.query(
      'SELECT props FROM app_businesses WHERE id = $1 LIMIT 1',
      [bizId]
    );
    const kpis = rows[0]?.props?.food_cost_kpis;
    res.json({ ok: true, kpis: Array.isArray(kpis) ? kpis : [] });
  } catch (e) { next(e); }
});

/* ───────── Import CSV de insumos (alias para UploadInsumosModal) ───────── */
const multerInsumos = require('multer')({ storage: require('multer').memoryStorage() });
const insumosCtrl = require('../controllers/insumosController');

// El front llama a /businesses/:id/insumos/import-csv — lo redirigimos al controller
router.post(
  '/:id/insumos/import-csv',
  multerInsumos.single('file'),
  async (req, res, next) => {
    // Inyectar businessId para que getBusinessId() lo tome
    req.params.businessId = req.params.id;
    req.businessId = Number(req.params.id);
    if (!req.business) req.business = { id: Number(req.params.id) };
    return insumosCtrl.bulkUpsertCSV(req, res, next);
  }
);

/* ───────── Preview de headers de un archivo (CSV o Excel) ───────── */
const multerPreview = require('multer')({ storage: require('multer').memoryStorage() });
router.post(
  '/upload/preview-headers',
  multerPreview.single('file'),
  async (req, res) => {
    try {
      if (!req.file) return res.status(400).json({ ok: false, error: 'Sin archivo' });
      const { buffer, originalname } = req.file;
      const ext = (originalname || '').split('.').pop().toLowerCase();

      let headers = [];
      let rows = [];

      if (ext === 'csv') {
        const text = buffer.toString('utf-8');
        const lines = text.split(/\r?\n/).filter(l => l.trim());
        const sep = lines[0]?.includes(';') ? ';' : ',';
        headers = (lines[0] || '').split(sep).map(h => h.trim().replace(/^["']|["']$/g, ''));
        rows = lines.slice(1, 6).map(line => {
          const vals = line.split(sep).map(v => v.trim().replace(/^["']|["']$/g, ''));
          const obj = {};
          headers.forEach((h, i) => { obj[h] = vals[i] ?? ''; });
          return obj;
        });
      } else if (ext === 'xlsx' || ext === 'xls' || ext === 'ods') {
        const XLSX = require('xlsx');
        const wb = XLSX.read(buffer, { type: 'buffer' });
        // Primera hoja no vacía
        const sheetName = wb.SheetNames.find(n => {
          const ws = wb.Sheets[n];
          if (!ws['!ref']) return false;
          const range = XLSX.utils.decode_range(ws['!ref']);
          return range.e.c > 0 || range.e.r > 0;
        }) || wb.SheetNames[0];
        const ws = wb.Sheets[sheetName];
        const data = XLSX.utils.sheet_to_json(ws, { header: 1, defval: '' });
        headers = (data[0] || []).map(h => String(h || '').trim()).filter(Boolean);
        rows = data.slice(1, 6).map(row => {
          const obj = {};
          headers.forEach((h, i) => { obj[h] = String(row[i] ?? ''); });
          return obj;
        });
      }

      return res.json({ ok: true, headers, rows });
    } catch (e) {
      console.error('[preview-headers]', e.message);
      return res.status(500).json({ ok: false, error: e.message });
    }
  }
);

/* ───────── ABM Manual de artículos ───────── */
const artABM = require('../controllers/articulosABMController');

// Rubros/categorías del negocio (para formulario de alta)
router.get('/:id/rubros', ensureFn('artABM.getRubros', artABM.getRubros));

// Artículos: sin-equivalencia (para detectar qué falta mapear)
router.get('/:id/articles/sin-equivalencia', ensureFn('artABM.listSinEquivalencia', artABM.listSinEquivalencia));

router.get('/:id/articles/sin-equivalencia', ensureFn('artABM.listSinEquivalencia', artABM.listSinEquivalencia));

// ← agregar acá
router.get('/:id/articles/search', async (req, res, next) => {
  try {
    const bizId = Number(req.params.id);
    const q = String(req.query.q || '').trim();
    if (!q) return res.json({ items: [] });

    const pool = require('../config/db');
    const { rows } = await pool.query(
      `SELECT 
         ma.articulo_id AS id,
         ma.nombre,
         ma.precio,
         EXISTS(
           SELECT 1 FROM recetas r 
           WHERE r.article_id = ma.articulo_id 
             AND r.business_id = $1 
             AND r.active = TRUE
         ) AS tiene_receta
       FROM maxi_articles ma
       WHERE ma.business_id = $1
         AND (
           ma.nombre ILIKE $2
           OR ma.articulo_id::text LIKE $3
         )
       ORDER BY ma.nombre
       LIMIT 20`,
      [bizId, `%${q}%`, `${q}%`]
    );
    return res.json({ items: rows });
  } catch (e) { next(e); }
});

// Lotes de artículos importados manualmente
router.get('/:id/articles/batches', ensureFn('artABM.listBatchesArticulos', artABM.listBatchesArticulos));
router.get('/:id/articles/batches/:batchId/preview', ensureFn('artABM.previewBatchArticulos', artABM.previewBatchArticulos));
router.delete('/:id/articles/batches/:batchId', blockStaffWrite, ensureFn('artABM.deleteBatchArticulos', artABM.deleteBatchArticulos));

// Alta manual de artículo
router.post('/:id/articles/manual', blockStaffWrite, ensureFn('artABM.crearArticulo', artABM.crearArticulo));

// Normalizar nombres de TODOS los artículos del negocio (mayúscula / título)
router.post('/:id/articles/normalizar-nombres', blockStaffWrite, ensureFn('artABM.normalizarNombresArticulos', artABM.normalizarNombresArticulos));

// Padrino de Articulo: buscar artículo en Maxi para mapear (sin crear manual)
router.get('/:id/articles/search-padrino', searchPadrino);

// Artículos del POS sin vincular (para el código del POS de un artículo creado en Lazarillo)
router.get('/:id/articles/pos-libres', ensureFn('artABM.posLibres', artABM.posLibres));

// Datos completos de un artículo para el modal de edición (código, nombre_original)
router.get('/:id/articles/:articleId', ensureFn('artABM.obtenerArticulo', artABM.obtenerArticulo));

// Editar artículo (manual o agregar equivalencia externa)
router.patch('/:id/articles/:articleId', blockStaffWrite, ensureFn('artABM.actualizarArticulo', artABM.actualizarArticulo));
router.post('/:id/articles/:articleId/vinculo', blockStaffWrite, ensureFn('artABM.cambiarVinculo', artABM.cambiarVinculo));

// Editar Insumo (manual o agregar equivalencia externa)
router.put('/:id/articles/clasificacion', blockStaffWrite, ensureFn('artABM.asignarClasificacion', artABM.asignarClasificacion));
router.put('/:id/articles/rubros/rename', blockStaffWrite, ensureFn('artABM.renombrarRubro', artABM.renombrarRubro));
router.put('/:id/articles/subrubros/rename', blockStaffWrite, ensureFn('artABM.renombrarSubrubro', artABM.renombrarSubrubro));

// Eliminar artículo manual (solo id < 0)
router.delete('/:id/articles/:articleId', blockStaffWrite, ensureFn('artABM.eliminarArticulo', artABM.eliminarArticulo));

// Alerta de ventas (última fecha con datos)
router.get('/:id/articles-alertas-ventas', ensureFn('artABM.alertasVentas', artABM.alertasVentas));

/* ───────── Config de precio de costeo de insumos ───────── */
router.get('/:id/config-costeo', ensureFn('artABM.getConfigCosteo', artABM.getConfigCosteo));
router.patch('/:id/config-costeo', ensureFn('artABM.saveConfigCosteo', artABM.saveConfigCosteo));

/* ───────── Config endpoint — agregar campos que faltaban ───────── */

/* Por :id */
router.get('/:id', cacheJson(60), ensureFn('businesses.getOne', businesses.getOne));
router.patch('/:id', negocioDeLaUrl, ensureFn('businesses.update', businesses.update));
router.patch('/:id/onboarding', negocioDeLaUrl, ensureFn('businesses.setOnboardingFlag', businesses.setOnboardingFlag));
router.delete('/:id', ensureFn('businesses.remove', businesses.remove));
router.post('/:id/select', ensureFn('businesses.select', businesses.select));

module.exports = router;