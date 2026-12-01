// routes/articlePriceConfigRoutes.js
'use strict';

const express = require('express');
const router  = express.Router({ mergeParams: true });
const ctrl    = require('../controllers/articlePriceConfigController');
const { authRequired }           = require('../middleware/authMiddleware');
const { requireBusinessAccessParam } = require('../middleware/requireBusinessAccess');
const blockStaffWrite = require('../middleware/blockStaffWrite');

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

module.exports = router;