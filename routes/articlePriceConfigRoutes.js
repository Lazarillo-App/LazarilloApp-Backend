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

// POST / DELETE /api/businesses/:businessId/que-recomendar/excluidos/:articleId
// «Este no» (Diego 16/12/2026): sacar un plato de Estrellas/Recomendá de esta sucursal (entra el que sigue)
// o volver a ponerlo. Solo dueño/admin.
const excluir = (sacar) => async (req, res, next) => {
  try {
    const businessId = Number(req.params.businessId);
    const articleId = Number(req.params.articleId);
    if (!Number.isFinite(articleId)) return res.status(400).json({ ok: false, error: 'articulo_invalido' });
    const pool = require('../config/db');
    const r = sacar
      ? await pool.query(`INSERT INTO recomendar_excluidos (business_id, article_id, user_id) VALUES ($1, $2, $3)
                           ON CONFLICT DO NOTHING`, [businessId, articleId, req.user?.id ?? null])
      : await pool.query('DELETE FROM recomendar_excluidos WHERE business_id = $1 AND article_id = $2', [businessId, articleId]);
    if (r.rowCount) {
      const { rows: [a] } = await pool.query('SELECT nombre FROM maxi_articles WHERE business_id = $1 AND articulo_id = $2', [businessId, articleId]);
      avisarAbm(req, { businessId, type: 'recomendar_excluido',
        title: `${sacar ? 'Sacado de Qué recomendar' : 'Vuelve a Qué recomendar'}: ${a?.nombre || `artículo ${articleId}`}` });
    }
    res.json({ ok: true });
  } catch (e) { next(e); }
};
router.post('/:businessId/que-recomendar/excluidos/:articleId', requireFuncion('recomendar'), blockStaffWrite, excluir(true));
router.delete('/:businessId/que-recomendar/excluidos/:articleId', requireFuncion('recomendar'), blockStaffWrite, excluir(false));

// PUT /api/businesses/:businessId/que-recomendar/rubros  Body: { rubro, tope?, activo? }
// Por rubro y sucursal (Diego 16/12/2026): cuántos platos salen por grupo (− / +) y si se recomienda.
router.put('/:businessId/que-recomendar/rubros', requireFuncion('recomendar'), blockStaffWrite, async (req, res, next) => {
  try {
    const businessId = Number(req.params.businessId);
    const rubro = String(req.body?.rubro || '').trim().slice(0, 120);
    if (!rubro) return res.status(400).json({ ok: false, error: 'rubro_invalido' });
    const { TOPE, TOPE_MAX } = require('../services/queRecomendar');
    const pool = require('../config/db');
    const { rows: [antes] } = await pool.query('SELECT tope, tope_rec, activo, junto_a, titulo FROM recomendar_rubros WHERE business_id = $1 AND rubro = $2', [businessId, rubro]);
    const tope = req.body?.tope != null ? Math.min(TOPE_MAX, Math.max(1, Number(req.body.tope) || TOPE)) : (antes?.tope ?? null);
    const activo = req.body?.activo != null ? !!req.body.activo : (antes ? antes.activo : true);
    const topeRec = req.body?.tope_rec != null ? Math.min(TOPE_MAX, Math.max(1, Number(req.body.tope_rec) || TOPE)) : (antes?.tope_rec ?? null);
    let titulo = antes?.titulo ?? null;
    if (req.body && Object.prototype.hasOwnProperty.call(req.body, 'titulo')) titulo = String(req.body.titulo || '').trim().slice(0, 80) || null;
    // «Juntar con» (Diego 16/12/2026): junto_a = rubro destino; null = separar.
    let juntoA = antes?.junto_a ?? null;
    if (req.body && Object.prototype.hasOwnProperty.call(req.body, 'junto_a')) {
      const d = req.body.junto_a == null ? null : String(req.body.junto_a).trim().slice(0, 120);
      juntoA = d && d !== rubro ? d : null;
    }
    await pool.query(
      `INSERT INTO recomendar_rubros (business_id, rubro, tope, activo, junto_a, updated_by, updated_at, tope_rec, titulo) VALUES ($1, $2, $3, $4, $5, $6, NOW(), $7, $8)
       ON CONFLICT (business_id, rubro) DO UPDATE SET tope = EXCLUDED.tope, activo = EXCLUDED.activo, junto_a = EXCLUDED.junto_a, tope_rec = EXCLUDED.tope_rec, titulo = EXCLUDED.titulo,
         updated_by = EXCLUDED.updated_by, updated_at = NOW()`,
      [businessId, rubro, tope, activo, juntoA, req.user?.id ?? null, topeRec, titulo]);
    // Si se junta X con Y, lo que estaba juntado con X pasa a Y (sin cadenas).
    if (juntoA) await pool.query('UPDATE recomendar_rubros SET junto_a = $3 WHERE business_id = $1 AND junto_a = $2', [businessId, rubro, juntoA]);
    const activoAntes = antes ? antes.activo : true;
    const topeAntes = antes?.tope ?? TOPE;
    if ((antes?.junto_a ?? null) !== juntoA) {
      avisarAbm(req, { businessId, type: 'recomendar_rubro', title: juntoA ? `Qué recomendar: ${rubro} se junta con ${juntoA}` : `Qué recomendar: ${rubro} vuelve a ir solo` });
    } else if ((antes?.titulo ?? null) !== titulo) {
      avisarAbm(req, { businessId, type: 'recomendar_rubro', title: `Qué recomendar: ${rubro} ${titulo ? `se llama «${titulo}»` : 'vuelve a su nombre'}` });
    } else if ((antes?.tope_rec ?? null) !== topeRec) {
      avisarAbm(req, { businessId, type: 'recomendar_rubro', title: `Qué recomendar: ${rubro}, Recomendá hasta ${topeRec}`, clave: `recomendar_toperec_${businessId}_${rubro}` });
    } else if (activoAntes !== activo) {
      avisarAbm(req, { businessId, type: 'recomendar_rubro', title: `Qué recomendar: ${rubro} ${activo ? 'vuelve a recomendarse' : 'deja de recomendarse'}` });
    } else if ((tope ?? TOPE) !== topeAntes) {
      avisarAbm(req, { businessId, type: 'recomendar_rubro', title: `Qué recomendar: ${rubro}, hasta ${topeAntes} → ${tope} por grupo`, clave: `recomendar_tope_${businessId}_${rubro}` });
    }
    res.json({ ok: true, rubro, tope: tope ?? TOPE, tope_rec: topeRec, activo, junto_a: juntoA, titulo });
  } catch (e) { next(e); }
});

// ── Reparto por mail de «Qué recomendar» (Diego 16/12/2026) ─────────────────────────────────────
// Un solo reparto por sucursal para mozos, gerente y marketing; contactos sin usuario; programado
// (por defecto mensual, el día 1). Ver services/reparto.js. Solo dueño/admin (el Staff no lo ve).
const reparto = () => require('../services/reparto');
const NOMBRE_FREC = { mensual: 'mensual', quincenal: 'cada 15 días', semanal: 'semanal' };
const descConfig = (c) => (c?.activo ? `${NOMBRE_FREC[c.frecuencia] || c.frecuencia}${c.frecuencia === 'mensual' ? `, día ${c.dia}` : ''}` : 'apagado');

router.get('/:businessId/reparto', requireFuncion('recomendar'), blockStaffWrite, async (req, res, next) => {
  try { res.json({ ok: true, ...(await reparto().estado(Number(req.params.businessId))) }); } catch (e) { next(e); }
});

router.get('/:businessId/reparto/vista-previa', requireFuncion('recomendar'), blockStaffWrite, async (req, res, next) => {
  try {
    const m = await reparto().armarMail(Number(req.params.businessId), {});
    res.json({ ok: true, asunto: m.asunto, html: m.html, platos: m.platos });
  } catch (e) { next(e); }
});

router.put('/:businessId/reparto/config', requireFuncion('recomendar'), blockStaffWrite, async (req, res, next) => {
  try {
    const businessId = Number(req.params.businessId);
    const { antes, despues } = await reparto().guardarConfig(businessId, req.body || {}, req.user?.id);
    if (descConfig(antes) !== descConfig(despues)) {
      avisarAbm(req, { businessId, type: 'reparto_config', title: `Reparto por mail: ${descConfig(antes)} → ${descConfig(despues)}`, clave: `reparto_config_${businessId}` });
    }
    res.json({ ok: true, ...(await reparto().estado(businessId)) });
  } catch (e) { next(e); }
});

router.post('/:businessId/reparto/contactos', requireFuncion('recomendar'), blockStaffWrite, async (req, res, next) => {
  try {
    const businessId = Number(req.params.businessId);
    const r = await reparto().agregarContacto(businessId, req.body || {}, req.user?.id);
    if (r.error) return res.status(400).json({ ok: false, error: r.error });
    avisarAbm(req, { businessId, type: 'reparto_contacto', title: `Contacto de reparto nuevo: ${r.nombre || r.email}`, message: r.email });
    res.json({ ok: true, ...(await reparto().estado(businessId)) });
  } catch (e) { next(e); }
});

router.patch('/:businessId/reparto/contactos/:id', requireFuncion('recomendar'), blockStaffWrite, async (req, res, next) => {
  try {
    const businessId = Number(req.params.businessId);
    const r = await reparto().editarContacto(businessId, Number(req.params.id), req.body || {});
    if (r.error) return res.status(r.error === 'no_encontrado' ? 404 : 400).json({ ok: false, error: r.error });
    const quien = r.despues.nombre || r.despues.email;
    const que = r.antes.activo !== r.despues.activo ? (r.despues.activo ? 'vuelve a recibir' : 'en pausa')
      : r.antes.email !== r.despues.email ? `${r.antes.email} → ${r.despues.email}` : 'datos cambiados';
    avisarAbm(req, { businessId, type: 'reparto_contacto', title: `Contacto de reparto: ${quien} (${que})` });
    res.json({ ok: true, ...(await reparto().estado(businessId)) });
  } catch (e) { next(e); }
});

router.delete('/:businessId/reparto/contactos/:id', requireFuncion('recomendar'), blockStaffWrite, async (req, res, next) => {
  try {
    const businessId = Number(req.params.businessId);
    const r = await reparto().borrarContacto(businessId, Number(req.params.id));
    if (!r) return res.status(404).json({ ok: false, error: 'no_encontrado' });
    avisarAbm(req, { businessId, type: 'reparto_contacto', title: `Baja del reparto: ${r.nombre || r.email}`, message: r.email });
    res.json({ ok: true, ...(await reparto().estado(businessId)) });
  } catch (e) { next(e); }
});

// Mandar prueba: solo al contacto elegido (o a todos si no se elige), con la marca [Prueba].
router.post('/:businessId/reparto/prueba', requireFuncion('recomendar'), blockStaffWrite, async (req, res, next) => {
  try {
    const businessId = Number(req.params.businessId);
    const r = await reparto().enviar(businessId, { contactoId: req.body?.contactoId || null, prueba: true, userId: req.user?.id });
    if (!r.ok) return res.status(400).json({ ok: false, error: r.error || 'no_salio', fallidos: r.fallidos || [] });
    res.json({ ok: true, enviados: r.enviados, fallidos: r.fallidos, ...(await reparto().estado(businessId)) });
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