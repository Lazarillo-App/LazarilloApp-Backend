// routes/waitryRoutes.js
// Waitry (07/12/2026): conexión del negocio con un local de Waitry y sincronización. Se monta bajo
// /api/businesses/:businessId/waitry; el guard global de /api corre antes. Solo owner y admin.
// Las contraseñas, API keys y tokens entran cifrados y nunca vuelven a salir (estado no los devuelve).
// Ver services/waitryService.js.
'use strict';
const express = require('express');
const router = express.Router({ mergeParams: true });
const { requireBusinessRole } = require('../middleware/authMiddleware');
const waitry = require('../services/waitryService');
const negocioDeLaUrl = require('../middleware/negocioDeLaUrl');

router.use((req, res, next) => { req.params.id = req.params.businessId; negocioDeLaUrl(req, res, next); });
router.use(requireBusinessRole('admin'));
router.use((req, res, next) => {
  if (Number(req.params.businessId) !== Number(req.businessId)) return res.status(403).json({ error: 'business_mismatch' });
  next();
});

const bid = (req) => Number(req.businessId);
// 422 y no 401 para credenciales rechazadas: el front toma cualquier 401 como sesión de Lazarillo vencida.
const STATUS = {
  waitry_no_conectado: 404,
  waitry_en_curso: 409,
  waitry_clave_invalida: 422,
  waitry_sin_partner: 400,
  waitry_error_servidor: 502,
  waitry_error: 502,
};
const manejar = (fn) => async (req, res) => {
  try {
    const r = await fn(req);
    if (r && r.error) return res.status(STATUS[r.error] || 400).json(r);
    res.json(r);
  } catch (e) {
    console.error('[waitry]', e.message);
    res.status(502).json({ error: 'waitry_error', message: 'No se pudo hablar con Waitry. Probá de nuevo en unos minutos.' });
  }
};

router.get('/estado', manejar((req) => waitry.estado(bid(req))));
// Locales (places) que ve ese usuario de Waitry (para elegir cuál va a este negocio). No guarda nada.
router.post('/locales', manejar((req) => waitry.locales({
  usuario: req.body?.usuario,
  password: req.body?.password,
  ambiente: req.body?.ambiente,
  clientId: req.body?.clientId,
  clientSecret: req.body?.clientSecret,
})));
router.post('/conectar', manejar((req) => waitry.conectar(bid(req), req.user?.id, {
  usuario: req.body?.usuario,
  password: req.body?.password,
  placeId: req.body?.placeId,
  branchId: req.body?.branchId,
  ambiente: req.body?.ambiente,
  clientId: req.body?.clientId,
  clientSecret: req.body?.clientSecret,
  traer: req.body?.traer,
})));
router.delete('/', manejar((req) => waitry.desconectar(bid(req), req.user?.id)));
router.post('/sincronizar', manejar(async (req) => {
  const est = await waitry.estado(bid(req));
  if (!est.conectado) return { error: 'waitry_no_conectado' };
  if (est.sincronizando) return { error: 'waitry_en_curso' };
  const desde = /^\d{4}-\d{2}-\d{2}$/.test(String(req.body?.desde || '')) ? req.body.desde : null;
  const hasta = /^\d{4}-\d{2}-\d{2}$/.test(String(req.body?.hasta || '')) ? req.body.hasta : null;
  setImmediate(() => waitry.sincronizar(bid(req), { desde, hasta, origen: 'manual' }).catch((e) => console.error('[waitry] sincronizar', bid(req), e.message)));
  return { ok: true, iniciado: true };
}));

module.exports = router;
