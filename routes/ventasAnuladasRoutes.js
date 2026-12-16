// routes/ventasAnuladasRoutes.js
// Anular un comprobante de venta (Diego 15/12/2026, pedido #16 · pendiente #227): sale de la
// facturación, la conciliación y las ventas por artículo. Ver services/ventasAnuladas.js.
// Se monta bajo /api/businesses/:businessId/ventas-anuladas. Solo dueño y admin (es plata).
//   GET  /?sucursal=&desde=&hasta=            → { anuladas }  (sin sucursal: todas)
//   GET  /detalle?sucursal=&comprobante=&fecha= → qué se baja de cada lado (vista previa)
//   POST /?sucursal=  { comprobante, fecha, motivo }
//   POST /:id/deshacer
'use strict';
const express = require('express');
const router = express.Router({ mergeParams: true });
const { requireBusinessRole } = require('../middleware/authMiddleware');
const { validarSucursal } = require('../services/conciliacionService');
const svc = require('../services/ventasAnuladas');

router.use(requireBusinessRole('admin'));
router.use(async (req, res, next) => {
  if (Number(req.params.businessId) !== Number(req.businessId)) return res.status(403).json({ error: 'business_mismatch' });
  try {
    if (req.query.sucursal !== undefined && req.query.sucursal !== '') {
      const s = await validarSucursal(Number(req.businessId), req.query.sucursal);
      if (s === null) return res.status(400).json({ error: 'sucursal_invalida' });
      req.sucursal = s;
    }
    next();
  } catch (e) { next(e); }
});

const bid = (req) => Number(req.businessId);
const manejar = (fn) => async (req, res) => {
  try {
    const r = await fn(req);
    if (r && r.error) return res.status(r.error === 'no_encontrado' || r.error === 'comprobante_no_encontrado' ? 404 : 400).json(r);
    res.json(r);
  } catch (e) {
    console.error('[ventas-anuladas]', e);
    res.status(500).json({ error: 'ventas_anuladas_error' });
  }
};
const fecha = (x) => (/^\d{4}-\d{2}-\d{2}$/.test(String(x || '')) ? String(x) : null);

router.get('/', manejar(async (req) => ({
  anuladas: await svc.listar(bid(req), { sucursal: req.sucursal ?? null, desde: fecha(req.query.desde), hasta: fecha(req.query.hasta) }),
})));
router.get('/detalle', manejar((req) => svc.detalle(bid(req), req.sucursal ?? 0, req.query.comprobante, req.query.fecha)));
router.post('/', manejar((req) => svc.anular({
  businessId: bid(req), sucursal: req.sucursal ?? 0, comprobante: req.body?.comprobante, fecha: req.body?.fecha,
  motivo: req.body?.motivo, userId: req.user?.id,
})));
router.post('/:id/deshacer', manejar((req) => svc.deshacer({ businessId: bid(req), id: Number(req.params.id), userId: req.user?.id })));

module.exports = router;
