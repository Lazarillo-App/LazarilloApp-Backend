// routes/publicLandingRoutes.js
// Monta en: app.use('/api/public/landing', publicLandingRoutes) — SIN auth.
// Logos de «Ya lo usan» (Diego 07/12/2026): solo nombre y logo en gris de los negocios aprobados
// en el Panel super (en testing, con LANDING_LOGOS_TODOS=1, todos los que tienen logo).
'use strict';

const router = require('express').Router();
const logos = require('../services/landingLogosService');

router.get('/logos', async (_req, res) => {
  try {
    const out = await logos.listarPublico();
    res.set('Cache-Control', 'public, max-age=300');
    res.json({ ok: true, ...out });
  } catch (e) {
    console.error('[landing/logos]', e.message);
    res.json({ ok: true, logos: [], ocultos: [] }); // la landing sigue con sus logos fijos
  }
});

module.exports = router;
