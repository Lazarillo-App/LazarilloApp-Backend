// routes/conciliacionRoutes.js
// Módulo de conciliación bancaria (14/11/2026). Se monta bajo
// /api/businesses/:businessId/conciliacion. El guard global de /api (authRequired +
// loadActiveBusiness) corre antes. Solo owner y admin: es todo plata (el staff no ve montos).
// Todo va por sucursal: ?sucursal= (0 o vacío = la principal; si no, una sucursal del negocio).
const express = require('express');
const router = express.Router({ mergeParams: true });
const { requireBusinessRole } = require('../middleware/authMiddleware');
const svc = require('../services/conciliacionService');
const maxi = require('../services/conciliacionMaxiService');

router.use(requireBusinessRole('admin'));
router.use(async (req, res, next) => {
  if (Number(req.params.businessId) !== Number(req.businessId)) {
    return res.status(403).json({ error: 'business_mismatch' });
  }
  try {
    const s = await svc.validarSucursal(Number(req.businessId), req.query.sucursal);
    if (s === null) return res.status(400).json({ error: 'sucursal_invalida' });
    req.sucursal = s;
    next();
  } catch (e) {
    next(e);
  }
});

const bid = (req) => Number(req.businessId);
const manejar = (fn) => async (req, res) => {
  try {
    const r = await fn(req);
    if (r && r.error) return res.status(400).json(r);
    res.json(r);
  } catch (e) {
    console.error('[conciliacion]', e);
    res.status(500).json({ error: 'conciliacion_error' });
  }
};

router.get('/', manejar((req) => svc.cargar(bid(req), req.sucursal)));

router.put('/fuentes/:tipo', manejar(async (req) => {
  const v = svc.validarFuente(req.params.tipo, req.body);
  if (v.error) return v;
  return svc.guardarFuente(bid(req), req.sucursal, req.user?.id, v.fila);
}));

router.delete('/fuentes/:tipo', manejar((req) => svc.borrarFuente(bid(req), req.sucursal, req.params.tipo)));

router.get('/estado', manejar(async (req) => {
  const periodo = svc.validarPeriodo(String(req.query.periodo || ''));
  if (!periodo) return { error: 'periodo_invalido' };
  return svc.leerEstado(bid(req), req.sucursal, periodo);
}));

router.put('/estado', manejar(async (req) => {
  const periodo = svc.validarPeriodo(String(req.body?.periodo || ''));
  if (!periodo) return { error: 'periodo_invalido' };
  const estado = req.body?.estado;
  if (!estado || typeof estado !== 'object' || Array.isArray(estado)) return { error: 'estado_invalido' };
  return svc.guardarEstado(bid(req), req.sucursal, req.user?.id, periodo, estado);
}));

// Ventas y cobranzas de cuenta corriente desde las tablas de MaxiRest en Render (sin subir Excel).
router.get('/maxi', manejar((req) => (req.query.desde
  ? maxi.traer(bid(req), req.sucursal, String(req.query.desde), String(req.query.hasta || ''))
  : maxi.estado(bid(req), req.sucursal))));

router.put('/pagadores', manejar(async (req) => {
  const mapa = req.body?.mapa;
  if (!mapa || typeof mapa !== 'object' || Array.isArray(mapa)) return { error: 'mapa_invalido' };
  const r = await svc.guardarPagadores(bid(req), req.sucursal, mapa);
  // Lo que cambió una persona en la ficha del cliente (Diego 18/12/2026: quitar, reemplazar o agregar un pagador
  // conocido) queda en Notificaciones. Lo que la conciliación aprende sola no avisa.
  const acciones = Array.isArray(req.body?.acciones) ? req.body.acciones.slice(0, 20) : [];
  if (acciones.length) {
    const ns = require('../services/notificationService');
    const t = (x) => String(x || '').trim().slice(0, 60);
    acciones.forEach((a) => {
      const cli = t(a?.cliente); const pag = t(a?.pagador); const nuevo = t(a?.nuevo);
      const title = a?.tipo === 'quitar' ? `Pagador quitado: ${pag} de ${cli}`
        : a?.tipo === 'reemplazar' ? `Pagador de ${cli}: ${pag} → ${nuevo}`
        : a?.tipo === 'agregar' ? `Pagador agregado a ${cli}: ${nuevo}` : null;
      if (!title || !cli) return;
      ns.avisarAbm(req, { businessId: bid(req), type: 'conciliacion_pagador', title,
        message: 'La conciliación lo usa para reconocer los pagos de este cliente.', metadata: { link: '/conciliacion', cliente: cli } });
    });
  }
  return r;
}));

// Mandar registros a otro PDV (Diego 20/11/2026: «lo tildo y aprieto el PDV donde lo quiero mandar»;
// «otro PDV puede ser cualquiera de la organización, incluso el Bar»).
router.get('/destinos', manejar(async (req) => ({ destinos: await svc.destinosOrg(bid(req)) })));

// «Deshacer el día» (usuaria 03/12/2026): body { fecha: 'YYYY-MM-DD' } → los traslados de esa fecha vuelven a su
// PDV de origen. El resto del trabajo del día (conciliaciones a mano, formas, saldadas) lo limpia el front.
router.post('/traslados/deshacer-dia', manejar(async (req) => {
  const r = await svc.deshacerTrasladosDelDia(bid(req), req.sucursal, req.body?.fecha);
  if (r.error) return r;
  if (r.devueltos) {
    const ns = require('../services/notificationService');
    ns.avisarAbm(req, { businessId: bid(req), type: 'conciliacion_traslado',
      title: `Conciliación: se deshizo el ${String(req.body.fecha).split('-').reverse().join('/')}`,
      message: `${r.devueltos} registro${r.devueltos === 1 ? '' : 's'} mandado${r.devueltos === 1 ? '' : 's'} a otro PDV o negocio volvi${r.devueltos === 1 ? 'ó' : 'eron'} a su origen.`,
      metadata: { link: '/conciliacion', desde: req.sucursal } });
  }
  return { ...r, traslados: await svc.trasladosDe(bid(req), req.sucursal) };
}));

// body: { haciaBid?: negocio destino (de la misma organización; por defecto este), hacia: sucursal destino,
//         items: [{ tipo: 'ventas'|'banco'|'pagos', clave, fila }] }
router.post('/traslados', manejar(async (req) => {
  const destinos = await svc.destinosOrg(bid(req));
  const haciaBid = req.body?.haciaBid == null ? bid(req) : Number(req.body.haciaBid);
  const hacia = Number(req.body?.hacia) || 0;
  const dest = destinos.find((d) => d.bid === haciaBid && d.suc === hacia);
  if (!dest) return { error: 'destino_invalido' };
  if (haciaBid === bid(req) && hacia === req.sucursal) return { error: 'misma_sucursal' };
  const v = svc.validarTraslado(req.body);
  if (v.error) return v;
  const r = await svc.trasladar(bid(req), req.sucursal, haciaBid, hacia, req.user?.id, v.items);
  const orig = destinos.find((d) => d.bid === bid(req) && d.suc === req.sucursal);
  const de = orig ? (orig.bid === haciaBid ? orig.nombre : `${orig.negocio} · ${orig.nombre}`) : await svc.nombreSucursal(bid(req), req.sucursal);
  const a = dest.bid === bid(req) ? dest.nombre : `${dest.negocio} · ${dest.nombre}`;
  const n = v.items.length;
  const pesos = (x) => '$ ' + Math.round(x).toLocaleString('es-AR');
  const title = n === 1 ? `Conciliación: registro de ${pesos(r.total)} de ${de} a ${a}` : `Conciliación: ${n} registros (${pesos(r.total)}) de ${de} a ${a}`;
  const message = r.devueltos ? `${r.devueltos} volvi${r.devueltos === 1 ? 'ó' : 'eron'} a su PDV de origen.` : null;
  const ns = require('../services/notificationService');
  ns.avisarAbm(req, { businessId: bid(req), type: 'conciliacion_traslado', title, message, metadata: { link: '/conciliacion', desde: req.sucursal, haciaBid, hacia } });
  // si va a otro negocio, el equipo de ese negocio también se entera
  if (haciaBid !== bid(req)) {
    ns.avisarAlEquipoSinEsperar({ businessId: haciaBid, actorUserId: req.user?.id || null, type: 'conciliacion_traslado', title, message,
      metadata: { kind: 'conciliacion_traslado', link: '/conciliacion', desdeBid: bid(req), desde: req.sucursal, hacia } });
  }
  return { ...r, traslados: await svc.trasladosDe(bid(req), req.sucursal) };
}));

module.exports = router;
