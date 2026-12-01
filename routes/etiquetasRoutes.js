// routes/etiquetasRoutes.js — formato de etiquetas por negocio y registro de impresiones (usuaria 01/12/2026).
// Monta en: app.use('/api/businesses/:businessId/etiquetas', etiquetasRoutes). Ver services/etiquetas.js.
'use strict';
const router = require('express').Router({ mergeParams: true });
const svc = require('../services/etiquetas');
const { ErrorProduccion } = require('../services/produccion');

const r = (fn) => async (req, res, next) => {
  try {
    res.json({ ok: true, ...(await fn(req)) });
  } catch (e) {
    if (e instanceof ErrorProduccion) return res.status(e.status).json({ ok: false, error: e.code, message: e.message });
    next(e);
  }
};

router.get('/config', r(svc.config));
router.put('/config', r(svc.guardarConfig));
router.post('/impresiones', r(svc.registrar));
router.get('/impresiones', r(svc.historial));

module.exports = router;
