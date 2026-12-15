// routes/articlePriceConfigRoutes.js
'use strict';

const express = require('express');
const router  = express.Router({ mergeParams: true });
const ctrl    = require('../controllers/articlePriceConfigController');
const { authRequired }           = require('../middleware/authMiddleware');
const { requireBusinessAccessParam } = require('../middleware/requireBusinessAccess');
const blockStaffWrite = require('../middleware/blockStaffWrite');
const { avisarAbm } = require('../services/notificationService');
const { requireFuncion } = require('../middleware/requireFuncion');

router.use(authRequired);
router.param('businessId', requireBusinessAccessParam);

// GET  /api/businesses/:businessId/recetas-costos
// Devuelve { costos: { [articleId]: { costoTotal, porciones, tieneAlerta, insumosAlerta } } }
router.get('/:businessId/recetas-costos', ctrl.getRecetasCostos);

// GET  /api/businesses/:businessId/recetas-alertas
// Devuelve lista de insumos con compras vencidas usados en recetas
router.get('/:businessId/recetas-alertas', ctrl.getRecetasAlertas);

// GET  /api/businesses/:businessId/article-price-config
// Devuelve byArticle, byRubro, byAgrupacion
router.get('/:businessId/article-price-config', ctrl.getPriceConfig);

// POST /api/businesses/:businessId/article-price-config
// Body: { scope, scopeId, objetivo?, precioManual?, articleIds? }
router.post('/:businessId/article-price-config', blockStaffWrite, ctrl.savePriceConfig);

// DELETE /api/businesses/:businessId/article-price-config
// Body: { scope, scopeId }
router.delete('/:businessId/article-price-config', blockStaffWrite, ctrl.deletePriceConfig);

// POST /api/businesses/:businessId/article-price-config/bulk
// Body: { configs: [ { scope, scopeId, objetivo?, precioManual?, articleIds? } ] }
router.post('/:businessId/article-price-config/bulk', blockStaffWrite, ctrl.bulkSavePriceConfig);

// GET /api/businesses/:businessId/promos-reglas
// Promos atadas al precio de sus artículos (% off y llevás N pagás M) con sus componentes.
router.get('/:businessId/promos-reglas', require('../controllers/promoReglasController').listar);

// GET /api/businesses/:businessId/hoy
// «Hoy en tu negocio» del Inicio (#168): cambios de precio de insumos de recetas y cargas para revisar.
router.get('/:businessId/hoy', async (req, res, next) => {
  try { res.json(await require('../services/hoyEnTuNegocio').avisosDe(Number(req.params.businessId))); } catch (e) { next(e); }
});

// GET /api/businesses/:businessId/que-recomendar
// Estrategia de venta (Diego 15/12/2026): qué mostrar y ofrecer, para mozos y redes. El Staff ve
// los cuadrantes y los ingredientes, sin precios, costos ni lo que deja cada plato.
// Sube oculta (regla del 04/12): solo super usuarios hasta que se habilite en Funciones por negocio.
router.get('/:businessId/que-recomendar', requireFuncion('recomendar'), async (req, res, next) => {
  try {
    res.json(await require('../services/queRecomendar').queRecomendar(Number(req.params.businessId), { staff: req.businessRole === 'staff' }));
  } catch (e) { next(e); }
});

// POST / DELETE /api/businesses/:businessId/hoy/recetas/:articleId/ok
// «No le falta nada» en una receta para revisar (Diego 10/12/2026): su costo % queda como el correcto.
const hoyOk = (borrar) => async (req, res, next) => {
  try {
    const hoy = require('../services/hoyEnTuNegocio');
    const businessId = Number(req.params.businessId);
    const articleId = Number(req.params.articleId);
    if (!Number.isFinite(articleId)) return res.status(400).json({ error: 'articulo_invalido' });
    const r = borrar
      ? await hoy.desconfirmarReceta({ businessId, articleId })
      : await hoy.confirmarReceta({ businessId, articleId, userId: req.user?.id ?? null });
    if (!r) return res.status(404).json({ error: 'receta_no_encontrada' });
    const pct = r.fc != null ? `${(r.fc * 100).toLocaleString('es-AR', { maximumFractionDigits: 1 })} %` : null;
    avisarAbm(req, {
      businessId, type: 'receta_revisada',
      title: borrar ? `Receta para revisar otra vez: ${r.nombre}` : `Receta revisada: ${r.nombre}`,
      message: borrar ? 'Vuelve a aparecer en las noticias' : `No le falta nada · su costo correcto es el ${pct} del precio`,
      metadata: { scope: 'articulo', ids: [articleId] },
    });
    res.json({ ok: true, fc: r.fc ?? null });
  } catch (e) { next(e); }
};
router.post('/:businessId/hoy/recetas/:articleId/ok', blockStaffWrite, hoyOk(false));
router.delete('/:businessId/hoy/recetas/:articleId/ok', blockStaffWrite, hoyOk(true));

module.exports = router;