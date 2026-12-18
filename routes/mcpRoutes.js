// routes/mcpRoutes.js
//
// API REST para administrar el Conector de IA (MCP) · Etapa 1 (#243) desde Usuarios (Mi equipo):
//   GET    /api/businesses/:businessId/mcp/estado            → permiso propio, integrantes y lista de IAs conectadas
//   POST   /api/businesses/:businessId/mcp/conexiones        → crear token personal (solo si tiene permiso «Conectar IA»)
//   DELETE /api/businesses/:businessId/mcp/conexiones/:id    → desconectar/revocar una IA (dueño cualquiera; usuario la propia)
//   PATCH  /api/businesses/:businessId/mcp/permisos/:userId  → otorgar/quitar permiso «Conectar IA» (solo dueño)
'use strict';

const express = require('express');
const router = express.Router({ mergeParams: true });
const { getEffectiveRole } = require('../services/auth/accessControl');
const mcpAuth = require('../services/mcp/mcpAuthService');

function bizIdDe(req) {
  const n = Number(req.params?.businessId || req.businessId || req.business?.id);
  return Number.isFinite(n) && n > 0 ? n : null;
}

router.get('/estado', async (req, res, next) => {
  try {
    const businessId = bizIdDe(req);
    const userId = Number(req.user?.id);
    if (!businessId || !userId) return res.status(400).json({ ok: false, error: 'parametros_invalidos' });

    const perm = await mcpAuth.puedeConectarIa(userId, businessId);
    if (!perm.role) return res.status(403).json({ ok: false, error: 'sin_acceso_negocio' });

    const soyDueno = perm.role === 'owner';
    const soyGestion = perm.role === 'owner' || perm.role === 'admin';

    const [integrantes, conexiones] = await Promise.all([
      soyGestion ? mcpAuth.listarIntegrantesMcp(businessId) : Promise.resolve([]),
      mcpAuth.listarConexionesNegocio(businessId, { viewerUserId: userId, verTodas: soyGestion }),
    ]);

    return res.json({
      ok: true,
      url_mcp: mcpAuth.urlPublicaMcp(req),
      rol: perm.role,
      soy_dueno: soyDueno,
      puede_conectar_ia: perm.permitido,
      integrantes,
      conexiones,
    });
  } catch (e) {
    return next(e);
  }
});

router.post('/conexiones', async (req, res, next) => {
  try {
    const businessId = bizIdDe(req);
    const userId = Number(req.user?.id);
    if (!businessId || !userId) return res.status(400).json({ ok: false, error: 'parametros_invalidos' });

    const { nombre, cliente } = req.body || {};
    const r = await mcpAuth.crearConexionMcp({
      userId,
      businessId,
      nombre,
      cliente,
      actorUserId: userId,
    });
    if (!r.ok) return res.status(r.status || 400).json(r);
    return res.status(201).json({
      ...r,
      url_mcp: mcpAuth.urlPublicaMcp(req),
    });
  } catch (e) {
    return next(e);
  }
});

router.delete('/conexiones/:id', async (req, res, next) => {
  try {
    const businessId = bizIdDe(req);
    const userId = Number(req.user?.id);
    const connectionId = Number(req.params.id);
    if (!businessId || !userId || !Number.isFinite(connectionId)) {
      return res.status(400).json({ ok: false, error: 'parametros_invalidos' });
    }
    const role = await getEffectiveRole(userId, businessId);
    if (!role) return res.status(403).json({ ok: false, error: 'sin_acceso_negocio' });

    const r = await mcpAuth.revocarConexionMcp({
      connectionId,
      businessId,
      actorUserId: userId,
      actorRole: role,
    });
    if (!r.ok) return res.status(r.status || 400).json(r);
    return res.json(r);
  } catch (e) {
    return next(e);
  }
});

router.patch('/permisos/:userId', async (req, res, next) => {
  try {
    const businessId = bizIdDe(req);
    const actorUserId = Number(req.user?.id);
    const targetUserId = Number(req.params.userId);
    if (!businessId || !actorUserId || !Number.isFinite(targetUserId)) {
      return res.status(400).json({ ok: false, error: 'parametros_invalidos' });
    }
    const { habilitado } = req.body || {};
    if (typeof habilitado !== 'boolean') {
      return res.status(400).json({ ok: false, error: 'falta_habilitado', message: 'Indicá habilitado: true o false.' });
    }

    const r = await mcpAuth.cambiarPermisoConectarIa({
      businessId,
      targetUserId,
      habilitado,
      actorUserId,
    });
    if (!r.ok) return res.status(r.status || 400).json(r);
    return res.json(r);
  } catch (e) {
    return next(e);
  }
});

module.exports = router;
