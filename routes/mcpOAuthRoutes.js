// routes/mcpOAuthRoutes.js
//
// Endpoints autenticados con el JWT de Lazarillo para la pantalla de autorización OAuth 2.0
// del Frontend (/mcp/autorizar):
//   GET  /api/mcp/oauth/contexto  → info de la app cliente + negocios del usuario con permiso Conectar IA
//   POST /api/mcp/oauth/aprobar   → valida permiso Conectar IA, genera authorization_code y devuelve redirect_url
'use strict';

const express = require('express');
const router = express.Router();
const oauth = require('../services/mcp/mcpOAuthService');

router.get('/contexto', async (req, res, next) => {
  try {
    const userId = Number(req.user?.id);
    if (!userId) return res.status(401).json({ ok: false, error: 'no_autenticado' });
    const r = await oauth.contextoAutorizacionUsuario(userId, req.query || {});
    if (!r.ok) return res.status(r.status || 400).json(r);
    return res.json(r);
  } catch (e) {
    return next(e);
  }
});

router.post('/aprobar', async (req, res, next) => {
  try {
    const userId = Number(req.user?.id);
    if (!userId) return res.status(401).json({ ok: false, error: 'no_autenticado' });
    const { business_id, ...oauthParams } = req.body || {};
    const r = await oauth.aprobarAutorizacionUsuario({
      userId,
      businessId: business_id,
      query: oauthParams,
    });
    if (!r.ok) return res.status(r.status || 400).json(r);
    return res.json(r);
  } catch (e) {
    return next(e);
  }
});

module.exports = router;
