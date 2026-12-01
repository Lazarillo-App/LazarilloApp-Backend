// routes/cucinaRoutes.js
// Cucina (01/12/2026): conexión del negocio con una sucursal de Cucina y sincronización. Se monta bajo
// /api/businesses/:businessId/cucina; el guard global de /api corre antes. Solo owner y admin. La API Key
// entra y nunca vuelve a salir (estado no la devuelve). Ver services/cucinaService.js.
const express = require('express');
const router = express.Router({ mergeParams: true });
const { requireBusinessRole } = require('../middleware/authMiddleware');
const cucina = require('../services/cucinaService');
const negocioDeLaUrl = require('../middleware/negocioDeLaUrl');

router.use((req, res, next) => { req.params.id = req.params.businessId; negocioDeLaUrl(req, res, next); });
router.use(requireBusinessRole('admin'));
router.use((req, res, next) => {
  if (Number(req.params.businessId) !== Number(req.businessId)) return res.status(403).json({ error: 'business_mismatch' });
  next();
});

const bid = (req) => Number(req.businessId);
// 422 y no 401 para la clave rechazada: el front toma cualquier 401 como sesión de Lazarillo vencida.
const STATUS = { cucina_no_conectado: 404, cucina_en_curso: 409, cucina_clave_invalida: 422, cucina_sin_cupo: 429, cucina_error: 502 };
const manejar = (fn) => async (req, res) => {
  try {
    const r = await fn(req);
    if (r && r.error) return res.status(STATUS[r.error] || 400).json(r);
    res.json(r);
  } catch (e) {
    console.error('[cucina]', e.message);
    res.status(502).json({ error: 'cucina_error', message: 'No se pudo hablar con Cucina. Probá de nuevo en unos minutos.' });
  }
};

router.get('/estado', manejar((req) => cucina.estado(bid(req))));
// Sucursales que ve esa API Key (para elegir cuál va a este negocio). No guarda nada.
router.post('/sucursales', manejar((req) => cucina.sucursales({ apiKey: req.body?.apiKey })));
router.post('/conectar', manejar((req) => cucina.conectar(bid(req), req.user?.id, {
  apiKey: req.body?.apiKey, idSucursal: req.body?.idSucursal, branchId: req.body?.branchId, traer: req.body?.traer,
})));
router.delete('/', manejar((req) => cucina.desconectar(bid(req), req.user?.id)));
router.post('/sincronizar', manejar(async (req) => {
  const est = await cucina.estado(bid(req));
  if (!est.conectado) return { error: 'cucina_no_conectado' };
  if (est.sincronizando) return { error: 'cucina_en_curso' };
  setImmediate(() => cucina.sincronizar(bid(req), { origen: 'manual' }).catch((e) => console.error('[cucina] sincronizar', bid(req), e.message)));
  return { ok: true, iniciado: true };
}));

module.exports = router;
