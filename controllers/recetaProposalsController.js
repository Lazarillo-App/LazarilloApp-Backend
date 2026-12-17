// controllers/recetaProposalsController.js
//
// Vista Operación — Fase 3: "Bandeja de aprobaciones". Un admin/owner revisa
// las propuestas que dejó un Staff (ver services/recetaProposals.js, donde
// se crean) y decide: aprobar (se aplica de verdad, vía services/recetaWrite.js
// — el mismo camino que usa un admin guardando directo), mandar a revisión
// (vuelve editable para quien la propuso, con un comentario) o rechazar.
'use strict';

const pool = require('../config/db');
const { getEffectiveRole } = require('../services/auth/accessControl');
const { writeArticleReceta, writeElaboradoReceta } = require('../services/recetaWrite');
const { crearPropuestaDiscontinuarInsumo } = require('../services/recetaProposals');
const { createSyncNotification, createSyncNotificationForBusinessUsers, avisarAlEquipoSinEsperar } = require('../services/notificationService');
const { SQL_ESPERA_JEFE, sectoresQueConduce, puedeDecidirComoJefe } = require('../services/jefeCocina');
const { logAudit } = require('../services/audit/auditLog');

async function requireAdminOrOwner(uid, bizId) {
  const role = await getEffectiveRole(uid, bizId);
  return role === 'admin' || role === 'owner';
}

/**
 * Costo aproximado de un payload (antes o después) sin tocar la DB — suma
 * cantidad×costoUnitario de los items y divide por el rendimiento. Es una
 * aproximación (no replica el puente porción/peso de calcCosto.js en el
 * front), pero alcanza para que el admin vea el impacto de un vistazo; el
 * costo real definitivo se recalcula en writeArticleReceta/writeElaboradoReceta
 * recién al aprobar.
 */
function computeCostoAprox(payload) {
  if (!payload) return null;
  const items = Array.isArray(payload.items) ? payload.items : [];
  const total = items.reduce((acc, it) => {
    const cant = Number(it.cantidad) || 0;
    const costoU = Number(it.costoUnitario ?? it.costo_unitario) || 0;
    return acc + cant * costoU;
  }, 0);
  const porciones = Math.max(0.001, Number(payload.porciones) || 1);
  const unidad = payload.rendimientoUnidad || payload.rendimiento_unidad || 'u';
  return { total, porUnidad: total / porciones, unidad };
}

/**
 * Marca de revisión sobre el USO de uno o más insumos dentro de una receta
 * (Diego 19/11/2026: «el marcado es sobre cómo se usa el insumo en el artículo,
 * no sobre la elaboración»). La propuesta queda sobre la receta de origen
 * (article_id, o insumo_id si es la receta de un elaborado) con
 * payload_after = { revisar: [insumoId…] } — sin `items` a propósito: sigue siendo
 * una marca sin contenido (no se puede aprobar) y al guardar esa receta se cierra sola.
 * Acá se le suma a cada propuesta el detalle para la bandeja: nombre del insumo,
 * cantidad en esa receta, en cuántas recetas se usa y si tiene receta propia.
 * Dos consultas para todas las propuestas juntas (nada por fila).
 */
function idsRevisar(payload) {
  const arr = Array.isArray(payload?.revisar) ? payload.revisar : [];
  return [...new Set(arr.map(Number).filter((n) => Number.isFinite(n) && n !== 0))];
}

async function detalleRevisar(rows) {
  const out = new Map();
  const conMarca = rows.filter((r) => idsRevisar(r.payload_after).length);
  if (!conMarca.length) return out;
  const bizIds = [...new Set(conMarca.map((r) => Number(r.business_id)))];
  const insumoIds = [...new Set(conMarca.flatMap((r) => idsRevisar(r.payload_after)))];
  const [{ rows: ins }, { rows: usos }] = await Promise.all([
    pool.query(
      `SELECT i.business_id, i.id, i.nombre,
              (SELECT count(DISTINCT r.id) FROM recetas r JOIN receta_items ri ON ri.receta_id = r.id
                WHERE r.business_id = i.business_id AND r.active = TRUE AND ri.insumo_id = i.id) AS usos,
              EXISTS (SELECT 1 FROM recetas r WHERE r.business_id = i.business_id AND r.insumo_id = i.id AND r.active = TRUE) AS tiene_receta
         FROM insumos i
        WHERE i.business_id = ANY($1::bigint[]) AND i.id = ANY($2::int[])`,
      [bizIds, insumoIds]
    ),
    pool.query(
      `SELECT r.business_id, r.article_id, r.insumo_id AS receta_insumo_id, ri.insumo_id, ri.cantidad, ri.unidad
         FROM recetas r JOIN receta_items ri ON ri.receta_id = r.id
        WHERE r.business_id = ANY($1::bigint[]) AND r.active = TRUE AND ri.insumo_id = ANY($2::int[])`,
      [bizIds, insumoIds]
    ),
  ]);
  const insMap = new Map(ins.map((i) => [`${i.business_id}:${i.id}`, i]));
  for (const p of conMarca) {
    const biz = Number(p.business_id);
    out.set(p.id, idsRevisar(p.payload_after).map((iid) => {
      const i = insMap.get(`${biz}:${iid}`);
      const uso = usos.find((u) => Number(u.business_id) === biz && Number(u.insumo_id) === iid
        && (p.article_id ? Number(u.article_id) === Number(p.article_id) : Number(u.receta_insumo_id) === Number(p.insumo_id)));
      return {
        insumo_id: iid,
        nombre: i?.nombre || `Insumo #${iid}`,
        cantidad: uso ? Number(uso.cantidad) : null,
        unidad: uso?.unidad || null,
        usos: i ? Number(i.usos) : null,
        tiene_receta: !!i?.tiene_receta,
      };
    }));
  }
  return out;
}

async function nombreDeDestino(bizId, { articleId = null, insumoId = null }) {
  if (articleId) {
    const { rows } = await pool.query(
      `SELECT COALESCE((SELECT nombre FROM maxi_articles WHERE business_id = $1 AND articulo_id = $2 LIMIT 1),
                       (SELECT nombre FROM recetas WHERE business_id = $1 AND article_id = $2 AND active = TRUE ORDER BY id DESC LIMIT 1)) AS n`,
      [bizId, articleId]
    );
    return rows[0]?.n || `Artículo #${articleId}`;
  }
  if (insumoId) {
    const { rows } = await pool.query(`SELECT nombre FROM insumos WHERE business_id = $1 AND id = $2`, [bizId, insumoId]);
    return rows[0]?.nombre || `Insumo #${insumoId}`;
  }
  return 'una receta';
}

const esMarcaSinContenido = (p) => {
  const pa = p?.payload_after;
  if (pa?.tipo === 'insumo_nuevo' || pa?.tipo === 'discontinuar') return false;
  return !pa || typeof pa !== 'object' || !Object.prototype.hasOwnProperty.call(pa, 'items');
};

/**
 * GET /businesses/:businessId/receta-proposals?status=pending,in_revision
 */
exports.listProposals = async (req, res, next) => {
  try {
    const bizId = Number(req.params.businessId);
    const uid = req.user?.id;
    if (!bizId) return res.status(400).json({ ok: false, error: 'invalid_params' });
    if (!(await requireAdminOrOwner(uid, bizId))) {
      return res.status(403).json({ ok: false, error: 'forbidden' });
    }

    const statusParam = String(req.query.status || 'pending,in_revision')
      .split(',').map(s => s.trim()).filter(Boolean);

    // En un sector con jefe de cocina, el admin la ve recién con el OK del jefe (Diego 11/11/2026).
    const proposals = await consultarPropuestas(`p.business_id = $1 AND p.status = ANY($2::text[]) AND NOT ${SQL_ESPERA_JEFE}`, [bizId, statusParam]);
    return res.json({ ok: true, proposals });
  } catch (e) {
    console.error('[listProposals]', e);
    next(e);
  }
};

async function consultarPropuestas(where, params) {
  const { rows } = await pool.query(
    `SELECT p.*,
            u.name AS created_by_name, u.email AS created_by_email,
            r.nombre AS receta_nombre_actual,
            s.nombre AS sector_nombre,
            i.nombre AS insumo_nombre,
            ma.nombre AS articulo_nombre,
            COALESCE(jo.name, jo.email) AS jefe_ok_por,
            COALESCE(NULLIF(ua.display_name, ''), NULLIF(ua.name, ''), ua.email) AS asignado_a_nombre
       FROM receta_proposals p
       LEFT JOIN app_users u ON u.id = p.created_by_user_id
       LEFT JOIN app_users jo ON jo.id = p.jefe_ok_by
       LEFT JOIN app_users ua ON ua.id = p.asignado_a_user_id
       LEFT JOIN recetas r ON r.id = p.receta_id
       LEFT JOIN sectores s ON s.id = p.sector_id
       LEFT JOIN insumos i ON i.id = p.insumo_id AND i.business_id = p.business_id
       LEFT JOIN maxi_articles ma ON ma.articulo_id = p.article_id AND ma.business_id = p.business_id
      WHERE ${where}
      ORDER BY p.created_at DESC`,
    params
  );

  // Avisar cuando hay más de una propuesta pendiente abierta sobre la misma receta/destino.
  const countByTarget = new Map();
  for (const r of rows) {
    const key = r.receta_id ? `r:${r.receta_id}` : (r.article_id ? `a:${r.article_id}` : `i:${r.insumo_id}`);
    countByTarget.set(key, (countByTarget.get(key) || 0) + 1);
  }
  const revisarDe = await detalleRevisar(rows);
  return rows.map(r => {
    const key = r.receta_id ? `r:${r.receta_id}` : (r.article_id ? `a:${r.article_id}` : `i:${r.insumo_id}`);
    return {
      ...r,
      revisar: revisarDe.get(r.id) || null,
      concurrentes: countByTarget.get(key),
      costo_antes: computeCostoAprox(r.payload_before),
      costo_despues: computeCostoAprox(r.payload_after),
    };
  });
}

/**
 * GET /businesses/:businessId/receta-proposals/equipo
 * Jefe de cocina: lo de su equipo (sus sectores) que espera su OK. 403 si no es jefe.
 */
exports.listEquipo = async (req, res, next) => {
  try {
    const bizId = Number(req.params.businessId);
    const uid = req.user?.id;
    if (!bizId) return res.status(400).json({ ok: false, error: 'invalid_params' });
    const sectores = await sectoresQueConduce(uid, bizId);
    if (!sectores.length) {
      // «Ver como › Jefe de cocina» (dueño/admin): todo lo que espera el OK de algún jefe. Solo lectura
      // del lado del front (la vista previa corta las escrituras).
      if (req.query?.vista === 'jefe' && (await requireAdminOrOwner(uid, bizId))) {
        const proposals = await consultarPropuestas(
          `p.business_id = $1 AND p.status IN ('pending','in_revision') AND ${SQL_ESPERA_JEFE}`, [bizId]);
        return res.json({ ok: true, proposals });
      }
      return res.status(403).json({ ok: false, error: 'forbidden' });
    }
    const proposals = await consultarPropuestas(
      `p.business_id = $1 AND p.status IN ('pending','in_revision') AND p.jefe_ok_at IS NULL
         AND p.sector_id = ANY($2::int[]) AND p.created_by_user_id <> $3`,
      [bizId, sectores, uid]
    );
    return res.json({ ok: true, proposals });
  } catch (e) {
    console.error('[listEquipo]', e);
    next(e);
  }
};

/**
 * POST /businesses/:businessId/receta-proposals/:id/jefe-ok
 * El jefe de cocina da el OK: la propuesta pasa al admin (sigue 'pending', no se aplica nada).
 */
exports.jefeOk = async (req, res, next) => {
  try {
    const bizId = Number(req.params.businessId);
    const id = Number(req.params.id);
    const uid = req.user?.id;
    if (!bizId || !id) return res.status(400).json({ ok: false, error: 'invalid_params' });
    const proposal = await loadPendingProposal(id, bizId);
    if (!proposal) return res.status(404).json({ ok: false, error: 'proposal_not_found' });
    if (!(await puedeDecidirComoJefe(uid, bizId, proposal))) return res.status(403).json({ ok: false, error: 'forbidden' });
    if (proposal.status !== 'pending') return res.status(409).json({ ok: false, error: 'proposal_not_pending' });

    const { rows } = await pool.query(
      `UPDATE receta_proposals SET jefe_ok_at = NOW(), jefe_ok_by = $1, updated_at = NOW()
        WHERE id = $2 AND jefe_ok_at IS NULL RETURNING *`,
      [uid, id]
    );
    if (!rows.length) return res.status(409).json({ ok: false, error: 'ya_tiene_ok' });

    createSyncNotificationForBusinessUsers({
      businessId: bizId,
      type: 'ui_action',
      title: 'Receta propuesta para revisar',
      message: `${req.user?.name || req.user?.email || 'El jefe de cocina'} dio el OK a un cambio de su equipo. Andá a Configuración > Aprobaciones para revisarlo.`,
      metadata: { kind: 'receta_proposal', proposal_id: id },
      onlyAdmins: true,
    }).catch(() => {});

    logAudit(null, {
      userId: uid, businessId: bizId, entityType: 'receta_proposal', entityId: id, action: 'update',
      diff: { before: { estado: 'pendiente' }, after: { estado: 'pendiente', ok_jefe: true } },
      metadata: { decision: 'jefe_ok', propuestoPorUserId: proposal.created_by_user_id },
    }).catch((e) => console.error('[jefeOk] audit log:', e?.message));

    return res.json({ ok: true, proposal: rows[0] });
  } catch (e) {
    console.error('[jefeOk]', e);
    next(e);
  }
};

/**
 * GET /businesses/:businessId/receta-proposals/:id
 */
exports.getProposal = async (req, res, next) => {
  try {
    const bizId = Number(req.params.businessId);
    const id = Number(req.params.id);
    const uid = req.user?.id;
    if (!bizId || !id) return res.status(400).json({ ok: false, error: 'invalid_params' });
    if (!(await requireAdminOrOwner(uid, bizId))) {
      return res.status(403).json({ ok: false, error: 'forbidden' });
    }

    const { rows } = await pool.query(
      `SELECT p.*, u.name AS created_by_name, u.email AS created_by_email
         FROM receta_proposals p
         LEFT JOIN app_users u ON u.id = p.created_by_user_id
        WHERE p.id = $1 AND p.business_id = $2
        LIMIT 1`,
      [id, bizId]
    );
    if (!rows.length) return res.status(404).json({ ok: false, error: 'proposal_not_found' });

    return res.json({ ok: true, proposal: rows[0] });
  } catch (e) {
    console.error('[getProposal]', e);
    next(e);
  }
};

async function loadPendingProposal(id, bizId) {
  const { rows } = await pool.query(
    `SELECT * FROM receta_proposals WHERE id = $1 AND business_id = $2 LIMIT 1`,
    [id, bizId]
  );
  return rows[0] || null;
}

/**
 * POST /businesses/:businessId/receta-proposals/:id/approve
 */
exports.approveProposal = async (req, res, next) => {
  try {
    const bizId = Number(req.params.businessId);
    const id = Number(req.params.id);
    const uid = req.user?.id;
    if (!bizId || !id) return res.status(400).json({ ok: false, error: 'invalid_params' });
    if (!(await requireAdminOrOwner(uid, bizId))) {
      return res.status(403).json({ ok: false, error: 'forbidden' });
    }

    const proposal = await loadPendingProposal(id, bizId);
    if (!proposal) return res.status(404).json({ ok: false, error: 'proposal_not_found' });
    if (proposal.status === 'approved') {
      return res.status(409).json({ ok: false, error: 'already_approved' });
    }

    // BUG CRÍTICO (encontrado tras borrado real de recetas): "marcar a revisión"
    // (ver marcarRevision más abajo) inserta la propuesta con payload_after = '{}' a
    // propósito — es solo un flag de "revisar esto", sin ningún contenido todavía.
    // Aprobar ESA propuesta como si fuera una real (de un staff que guardó cambios)
    // llamaba a writeArticleReceta/writeElaboradoReceta con un body vacío, que
    // BORRA la receta entera (nombre a null, costo a 0, DELETE de receta_items, sin
    // volver a insertar nada porque items también venía vacío). Una propuesta real
    // SIEMPRE trae `items` (el payload que arma RecetaModal al guardar, aunque sea un
    // array vacío a propósito) — una marcada a revisión nunca lo trae. Se bloquea acá.
    const tieneContenidoReal = proposal.payload_after
      && typeof proposal.payload_after === 'object'
      && Object.prototype.hasOwnProperty.call(proposal.payload_after, 'items');
    const tipoEspecial = proposal.payload_after?.tipo;
    // 'discontinuar' (Vista Operación, Fase 4) es, como 'insumo_nuevo', una acción
    // directa sin payload de receta — nunca va a traer `items`, así que se excluye
    // del mismo chequeo que bloquea aprobar una "marcada a revisión" vacía.
    const tiposSinContenidoEsperado = ['insumo_nuevo', 'discontinuar'];
    if (!tiposSinContenidoEsperado.includes(tipoEspecial) && !tieneContenidoReal) {
      const msg = 'Esta propuesta fue marcada a revisión sin ningún cambio cargado todavía — no hay nada que aprobar. Quien la tiene asignada tiene que abrir la receta, cargar el cambio y guardarlo primero.';
      return res.status(409).json({ ok: false, error: 'sin_contenido_para_aplicar', detail: msg, message: msg });
    }

    if (tipoEspecial === 'discontinuar' && proposal.insumo_id) {
      const { rows: discRows } = await pool.query(
        `SELECT id FROM insumo_groups WHERE business_id = $1 AND lower(nombre) IN ('discontinuados','descontinuados') LIMIT 1`,
        [bizId]
      );
      let discGroupId = discRows[0]?.id;
      if (!discGroupId) {
        const { rows: created } = await pool.query(
          `INSERT INTO insumo_groups (business_id, nombre, descripcion) VALUES ($1, 'Discontinuados', 'Insumos discontinuados') RETURNING id`,
          [bizId]
        );
        discGroupId = created[0].id;
      }
      await pool.query(
        `INSERT INTO insumo_group_items (group_id, insumo_id) VALUES ($1, $2) ON CONFLICT DO NOTHING`,
        [discGroupId, proposal.insumo_id]
      );

      const { rows: ap } = await pool.query(
        `UPDATE receta_proposals SET status = 'approved', admin_comment = $1, decided_at = NOW(), decided_by = $2, updated_at = NOW() WHERE id = $3 RETURNING *`,
        [(req.body?.comment || '').trim() || null, uid, id]
      );

      createSyncNotification({
        businessId: bizId,
        userId: proposal.created_by_user_id,
        type: 'ui_action',
        title: 'Tu propuesta fue aprobada',
        message: 'Se discontinuó el insumo que propusiste.',
        metadata: { kind: 'receta_proposal_approved', proposal_id: id },
      }).catch(() => {});

      logAudit(null, {
        userId: uid, businessId: bizId, entityType: 'receta_proposal', entityId: id, action: 'update',
        diff: { before: { estado: 'pendiente' }, after: { estado: 'aprobada' } },
        metadata: { decision: 'approved', tipo: 'discontinuar', propuestoPorUserId: proposal.created_by_user_id },
      }).catch((e) => console.error('[approveProposal] audit log:', e?.message));

      return res.json({ ok: true, proposal: ap[0] });
    }

    if (tipoEspecial === 'insumo_nuevo') {
      await pool.query(`UPDATE insumos SET estado = 'activo', updated_at = NOW() WHERE id = $1 AND business_id = $2`, [proposal.insumo_id, bizId]);
      const { rows: ap } = await pool.query(
        `UPDATE receta_proposals SET status = 'approved', admin_comment = $1, decided_at = NOW(), decided_by = $2, updated_at = NOW() WHERE id = $3 RETURNING *`,
        [(req.body?.comment || '').trim() || null, uid, id]
      );
      logAudit(null, {
        userId: uid, businessId: bizId, entityType: 'receta_proposal', entityId: id, action: 'update',
        diff: { before: { estado: 'pendiente' }, after: { estado: 'aprobada' } },
        metadata: { decision: 'approved', nombre: proposal.payload_after?.nombre || null, propuestoPorUserId: proposal.created_by_user_id },
      }).catch((e) => console.error('[approveProposal] audit log:', e?.message));
      return res.json({ ok: true, proposal: ap[0] });
    }

    let result;
    if (proposal.article_id) {
      result = await writeArticleReceta({
        bizId, articleId: proposal.article_id, uid, body: proposal.payload_after,
      });
    } else if (proposal.insumo_id) {
      const { rows: insumoRows } = await pool.query(
        `SELECT id, nombre, unidad_med, es_elaborado, es_elaborado_manual
           FROM insumos WHERE id = $1 AND business_id = $2`,
        [proposal.insumo_id, bizId]
      );
      if (!insumoRows.length) return res.status(404).json({ ok: false, error: 'insumo_not_found' });
      result = await writeElaboradoReceta({
        bizId, insumoId: proposal.insumo_id, uid, body: proposal.payload_after, insumo: insumoRows[0],
      });
    } else {
      return res.status(400).json({ ok: false, error: 'proposal_without_target' });
    }

    const { rows: updatedRows } = await pool.query(
      `UPDATE receta_proposals
          SET status = 'approved', receta_id = $1, admin_comment = $2,
              decided_at = NOW(), decided_by = $3, updated_at = NOW()
        WHERE id = $4
        RETURNING *`,
      [result.receta.id, (req.body?.comment || '').trim() || null, uid, id]
    );

    // Cualquier otra propuesta pendiente/en revisión sobre la MISMA receta queda
    // marcada como rechazada automáticamente — ya no tiene sentido aplicarla sobre
    // la base vieja (mismo criterio que pide el plan: "marca las demás como
    // pendientes de decisión").
    await pool.query(
      `UPDATE receta_proposals
          SET status = 'rejected', admin_comment = COALESCE(admin_comment, 'Reemplazada por otra propuesta aprobada'),
              decided_at = NOW(), decided_by = $1, updated_at = NOW()
        WHERE business_id = $2 AND id <> $3 AND status IN ('pending','in_revision')
          AND ((article_id IS NOT NULL AND article_id = $4) OR (insumo_id IS NOT NULL AND insumo_id = $5))`,
      [uid, bizId, id, proposal.article_id, proposal.insumo_id]
    );

    // Solo a quien la propuso (no a todo el negocio) — quiere saber que su
    // cambio se aplicó, el resto del equipo no necesita enterarse de cada uno.
    createSyncNotification({
      businessId: bizId,
      userId: proposal.created_by_user_id,
      type: 'ui_action',
      title: 'Tu propuesta fue aprobada',
      message: 'Se aplicó el cambio que propusiste en la receta.',
      metadata: { kind: 'receta_proposal_approved', proposal_id: id },
    }).catch(() => {});

    logAudit(null, {
      userId: uid, businessId: bizId, entityType: 'receta_proposal', entityId: id, action: 'update',
      diff: { before: { estado: 'pendiente' }, after: { estado: 'aprobada' } },
      metadata: { decision: 'approved', nombre: result.receta?.nombre || null, propuestoPorUserId: proposal.created_by_user_id },
    }).catch((e) => console.error('[approveProposal] audit log:', e?.message));

    return res.json({ ok: true, proposal: updatedRows[0], receta: result.receta });
  } catch (e) {
    console.error('[approveProposal]', e);
    if (e.code === 'receta_contiene_si_misma') return res.status(400).json({ ok: false, error: e.code, message: e.message });
    next(e);
  }
};

/**
 * POST /businesses/:businessId/receta-proposals/:id/reject   body: { comment }
 */
exports.rejectProposal = async (req, res, next) => {
  try {
    const bizId = Number(req.params.businessId);
    const id = Number(req.params.id);
    const uid = req.user?.id;
    if (!bizId || !id) return res.status(400).json({ ok: false, error: 'invalid_params' });
    const proposal = await loadPendingProposal(id, bizId);
    if (!proposal) return res.status(404).json({ ok: false, error: 'proposal_not_found' });
    // También el jefe de cocina, sobre lo de su equipo que todavía no tiene su OK.
    if (!(await requireAdminOrOwner(uid, bizId)) && !(await puedeDecidirComoJefe(uid, bizId, proposal))) {
      return res.status(403).json({ ok: false, error: 'forbidden' });
    }
    if (proposal.payload_after?.tipo === 'insumo_nuevo') {
      await pool.query(`UPDATE insumos SET estado = 'rechazado', updated_at = NOW() WHERE id = $1 AND business_id = $2`, [proposal.insumo_id, bizId]);
    }

    const { rows } = await pool.query(
      `UPDATE receta_proposals
          SET status = 'rejected', admin_comment = $1, decided_at = NOW(), decided_by = $2, updated_at = NOW()
        WHERE id = $3
        RETURNING *`,
      [(req.body?.comment || '').trim() || null, uid, id]
    );

    if (proposal.receta_id) {
      const { rows: stillPending } = await pool.query(
        `SELECT 1 FROM receta_proposals WHERE receta_id = $1 AND status IN ('pending','in_revision') LIMIT 1`,
        [proposal.receta_id]
      );
      if (!stillPending.length) {
        await pool.query(`UPDATE recetas SET has_pending_proposal = FALSE WHERE id = $1`, [proposal.receta_id]);
      }
    }

    // Una marca de revisión (sin cambio cargado) no se «rechaza»: se finaliza.
    const esMarca = esMarcaSinContenido(proposal);
    const nombreRec = await nombreDeDestino(bizId, { articleId: proposal.article_id, insumoId: proposal.insumo_id }).catch(() => 'una receta');
    const motivo = (req.body?.comment || '').trim();
    if (Number(proposal.created_by_user_id) !== Number(uid)) {
      createSyncNotification({
        businessId: bizId,
        userId: proposal.created_by_user_id,
        type: 'ui_action',
        title: esMarca ? `Revisión finalizada: ${nombreRec}` : 'Tu propuesta fue rechazada',
        message: motivo ? (esMarca ? motivo : `Motivo: ${motivo}`) : (esMarca ? 'Se revisó y no hizo falta cambiar la receta.' : 'Se rechazó el cambio que propusiste en la receta.'),
        metadata: { kind: esMarca ? 'receta_revision_finalizada' : 'receta_proposal_rejected', proposal_id: id },
      }).catch(() => {});
    }
    avisarAlEquipoSinEsperar({
      businessId: bizId, actorUserId: uid, type: 'recetas', incluirActor: true,
      title: esMarca ? `Revisión finalizada: ${nombreRec}` : `Propuesta rechazada: ${nombreRec}`,
      message: motivo || null,
      metadata: { kind: esMarca ? 'receta_revision_finalizada' : 'receta_proposal_rejected', proposal_id: id },
    });

    logAudit(null, {
      userId: uid, businessId: bizId, entityType: 'receta_proposal', entityId: id, action: 'update',
      diff: { before: { estado: 'pendiente' }, after: { estado: 'rechazada' } },
      metadata: { decision: 'rejected', comment: req.body?.comment || null, propuestoPorUserId: proposal.created_by_user_id },
    }).catch((e) => console.error('[rejectProposal] audit log:', e?.message));

    return res.json({ ok: true, proposal: rows[0] });
  } catch (e) {
    console.error('[rejectProposal]', e);
    next(e);
  }
};

/**
 * POST /businesses/:businessId/receta-proposals/:id/revision   body: { comment }
 * Vuelve editable para quien la propuso, con un motivo — no es un rechazo final.
 */
exports.requestRevision = async (req, res, next) => {
  try {
    const bizId = Number(req.params.businessId);
    const id = Number(req.params.id);
    const uid = req.user?.id;
    if (!bizId || !id) return res.status(400).json({ ok: false, error: 'invalid_params' });
    const comment = (req.body?.comment || '').trim();
    if (!comment) return res.status(400).json({ ok: false, error: 'comment_requerido' });

    const proposal = await loadPendingProposal(id, bizId);
    if (!proposal) return res.status(404).json({ ok: false, error: 'proposal_not_found' });
    // También el jefe de cocina, sobre lo de su equipo que todavía no tiene su OK.
    if (!(await requireAdminOrOwner(uid, bizId)) && !(await puedeDecidirComoJefe(uid, bizId, proposal))) {
      return res.status(403).json({ ok: false, error: 'forbidden' });
    }

    const { rows } = await pool.query(
      `UPDATE receta_proposals
          SET status = 'in_revision', admin_comment = $1, updated_at = NOW()
        WHERE id = $2
        RETURNING *`,
      [comment, id]
    );

    createSyncNotification({
      businessId: bizId,
      userId: proposal.created_by_user_id,
      type: 'ui_action',
      title: 'Tu propuesta necesita un ajuste',
      message: comment,
      metadata: { kind: 'receta_proposal_revision', proposal_id: id },
    }).catch(() => {});

    logAudit(null, {
      userId: uid, businessId: bizId, entityType: 'receta_proposal', entityId: id, action: 'update',
      diff: { before: { estado: 'pendiente' }, after: { estado: 'en_revision' } },
      metadata: { decision: 'revision', comment, propuestoPorUserId: proposal.created_by_user_id },
    }).catch((e) => console.error('[requestRevision] audit log:', e?.message));

    return res.json({ ok: true, proposal: rows[0] });
  } catch (e) {
    console.error('[requestRevision]', e);
    next(e);
  }
};

/**
 * POST /businesses/:businessId/receta-proposals/insumo/:insumoId/discontinuar
 * Vista Operación, Fase 4: Staff propone discontinuar un insumo (elaborado o
 * no) desde el menú de 3 puntos de la tabla de Insumos. No se aplica directo
 * — queda pendiente en la Bandeja hasta que un admin/owner la apruebe.
 */
exports.proponerDiscontinuarInsumo = async (req, res, next) => {
  try {
    const bizId = Number(req.params.businessId);
    const insumoId = Number(req.params.insumoId);
    const uid = req.user?.id;
    if (!bizId || !insumoId || !uid) return res.status(400).json({ ok: false, error: 'invalid_params' });

    const { rows } = await pool.query(
      `SELECT id, nombre FROM insumos WHERE id = $1 AND business_id = $2`,
      [insumoId, bizId]
    );
    if (!rows.length) return res.status(404).json({ ok: false, error: 'insumo_not_found' });

    const row = await crearPropuestaDiscontinuarInsumo({ bizId, insumoId, uid, insumoNombre: rows[0].nombre });
    return res.json({ ok: true, proposal: row });
  } catch (e) {
    if (e?.code === 'duplicate_proposal') {
      return res.status(409).json({ ok: false, error: 'duplicate_proposal', message: e.message });
    }
    console.error('[proponerDiscontinuarInsumo]', e);
    next(e);
  }
};

/**
 * GET /businesses/:businessId/receta-proposals/mine — propuestas que creó el usuario actual
 * (cualquier estado), para que el staff vea qué pasó con sus cambios.
 */
exports.listMyProposals = async (req, res, next) => {
  try {
    const bizId = Number(req.params.businessId);
    const uid = req.user?.id;
    if (!bizId || !uid) return res.status(400).json({ ok: false, error: 'invalid_params' });
    const { rows } = await pool.query(
      `SELECT p.id, p.status, p.created_at, p.decided_at, p.admin_comment,
              p.receta_id, p.article_id, p.insumo_id,
              r.nombre AS receta_nombre_actual,
              i.nombre AS insumo_nombre,
              ma.nombre AS articulo_nombre
         FROM receta_proposals p
         LEFT JOIN recetas r ON r.id = p.receta_id
         LEFT JOIN insumos i ON i.id = p.insumo_id AND i.business_id = p.business_id
         LEFT JOIN maxi_articles ma ON ma.articulo_id = p.article_id AND ma.business_id = p.business_id
        WHERE p.business_id = $1 AND (p.created_by_user_id = $2 OR p.asignado_a_user_id = $2)
        ORDER BY p.created_at DESC
        LIMIT 100`,
      [bizId, uid]
    );
    return res.json({ ok: true, proposals: rows });
  } catch (e) { next(e); }
};

/**
 * POST /businesses/:businessId/receta-proposals/marcar-revision
 * Body: { items: [{ tipo: 'articulo'|'insumo', id }], comment }
 * Admin/owner marca una o más recetas/insumos para que alguien los revise, con una nota.
 */
exports.marcarRevision = async (req, res, next) => {
  try {
    const bizId = Number(req.params.businessId);
    const uid = req.user?.id;
    if (!bizId || !uid) return res.status(400).json({ ok: false, error: 'invalid_params' });
    if (!(await requireAdminOrOwner(uid, bizId))) return res.status(403).json({ ok: false, error: 'forbidden' });
    const comment = String(req.body?.comment || '').trim();
    if (!comment) return res.status(400).json({ ok: false, error: 'comment_required' });
    const asignadoA = Number(req.body?.asignadoA) || null;
    const items = (Array.isArray(req.body?.items) ? req.body.items : [])
      .map((it) => ({ tipo: it?.tipo === 'insumo' ? 'insumo' : 'articulo', id: Number(it?.id) }))
      .filter((it) => Number.isFinite(it.id) && it.id !== 0)
      .slice(0, 500);
    if (!items.length) return res.status(400).json({ ok: false, error: 'items_required' });

    // Ingredientes marcados DENTRO de una receta: la marca va sobre esa receta
    // (la de origen), no sobre la receta propia del insumo. Ver detalleRevisar.
    const oTipo = req.body?.origen?.tipo === 'insumo' ? 'insumo' : (req.body?.origen?.tipo === 'articulo' ? 'articulo' : null);
    const oId = Number(req.body?.origen?.id);
    const insumosMarcados = [...new Set(items.filter((it) => it.tipo === 'insumo').map((it) => it.id))];
    if (oTipo && Number.isFinite(oId) && oId !== 0 && insumosMarcados.length) {
      const r = await marcarUsoEnReceta({ bizId, uid, oTipo, oId, insumoIds: insumosMarcados, comment, asignadoA });
      if (r.error) return res.status(409).json({ ok: false, error: r.error, message: r.message, detail: r.message });
      return res.json({ ok: true, marcados: insumosMarcados.length, propuestaId: r.id, sumadaAExistente: r.sumada });
    }

    let marcados = 0;
    for (const it of items) {
      const col = it.tipo === 'insumo' ? 'insumo_id' : 'article_id';
      const { rows: ya } = await pool.query(
        `SELECT 1 FROM receta_proposals WHERE business_id = $1 AND ${col} = $2 AND status = ANY($3::text[]) LIMIT 1`,
        [bizId, it.id, ['pending', 'in_revision']]
      );
      if (ya.length) continue;
      let recetaId = null;
      if (it.tipo === 'articulo') {
        const { rows: rr } = await pool.query(
          `SELECT id FROM recetas WHERE business_id = $1 AND article_id = $2 AND active = TRUE ORDER BY id DESC LIMIT 1`,
          [bizId, it.id]
        );
        recetaId = rr[0]?.id || null;
      }
      const { rows: ins } = await pool.query(
        `INSERT INTO receta_proposals (business_id, receta_id, article_id, insumo_id, created_by_user_id, status, payload_before, payload_after, admin_comment, asignado_a_user_id)
         VALUES ($1, $2, $3, $4, $5, 'in_revision', NULL, '{}'::jsonb, $6, $7)
         RETURNING id`,
        [bizId, recetaId, it.tipo === 'articulo' ? it.id : null, it.tipo === 'insumo' ? it.id : null, uid, comment, asignadoA]
      );
      if (recetaId) await pool.query(`UPDATE recetas SET has_pending_proposal = TRUE WHERE id = $1`, [recetaId]);
      logAudit(null, {
        userId: uid, businessId: bizId, entityType: 'receta_proposal', entityId: ins[0].id, action: 'create',
        diff: { after: { estado: 'en_revision' } },
        metadata: { decision: 'marcada_revision', comment, asignadoAUserId: asignadoA, target: it.tipo, targetId: it.id },
      }).catch((e) => console.error('[marcarRevision] audit log:', e?.message));
      marcados++;
    }
    if (marcados) {
      avisarAlEquipoSinEsperar({
        businessId: bizId, actorUserId: uid, type: 'recetas', incluirActor: true,
        title: marcados === 1
          ? `A revisión: ${await nombreDeDestino(bizId, { articleId: items[0].tipo === 'articulo' ? items[0].id : null, insumoId: items[0].tipo === 'insumo' ? items[0].id : null }).catch(() => '1 receta')}`
          : `A revisión: ${marcados} recetas`,
        message: comment,
        metadata: { kind: 'receta_marcada_revision', cantidad: marcados },
      });
      avisarAsignado({ bizId, uid, asignadoA, titulo: marcados === 1 ? 'Te asignaron una revisión de receta' : `Te asignaron ${marcados} revisiones de recetas`, comment });
    }
    return res.json({ ok: true, marcados });
  } catch (e) { next(e); }
};

function avisarAsignado({ bizId, uid, asignadoA, titulo, comment }) {
  if (!asignadoA || Number(asignadoA) === Number(uid)) return;
  createSyncNotification({
    businessId: bizId, userId: asignadoA, type: 'ui_action',
    title: titulo, message: comment || null,
    metadata: { kind: 'receta_revision_asignada' },
  }).catch(() => {});
}

async function marcarUsoEnReceta({ bizId, uid, oTipo, oId, insumoIds, comment, asignadoA }) {
  const col = oTipo === 'insumo' ? 'insumo_id' : 'article_id';
  const nombreRec = await nombreDeDestino(bizId, oTipo === 'insumo' ? { insumoId: oId } : { articleId: oId });
  const { rows: abiertas } = await pool.query(
    `SELECT * FROM receta_proposals WHERE business_id = $1 AND ${col} = $2 AND status = ANY($3::text[])
      ORDER BY created_at DESC LIMIT 1`,
    [bizId, oId, ['pending', 'in_revision']]
  );
  const ab = abiertas[0];
  let id; let sumada = false;
  if (ab && !esMarcaSinContenido(ab)) {
    return { error: 'ya_tiene_propuesta', message: `${nombreRec} ya tiene un cambio esperando aprobación. Revisalo en Configuración › Aprobaciones.` };
  }
  if (ab) {
    // Ya estaba marcada: se suman los insumos y la nota a la misma marca.
    const revisar = [...new Set([...idsRevisar(ab.payload_after), ...insumoIds])];
    const nota = ab.admin_comment && ab.admin_comment !== comment ? `${ab.admin_comment} · ${comment}` : comment;
    await pool.query(
      `UPDATE receta_proposals SET payload_after = $1::jsonb, admin_comment = $2,
              asignado_a_user_id = COALESCE($3, asignado_a_user_id), updated_at = NOW()
        WHERE id = $4`,
      [JSON.stringify({ revisar }), nota, asignadoA, ab.id]
    );
    id = ab.id; sumada = true;
  } else {
    const { rows: rr } = await pool.query(
      `SELECT id FROM recetas WHERE business_id = $1 AND ${col} = $2 AND active = TRUE ORDER BY id DESC LIMIT 1`,
      [bizId, oId]
    );
    const recetaId = rr[0]?.id || null;
    const { rows: ins } = await pool.query(
      `INSERT INTO receta_proposals (business_id, receta_id, article_id, insumo_id, created_by_user_id, status, payload_before, payload_after, admin_comment, asignado_a_user_id)
       VALUES ($1, $2, $3, $4, $5, 'in_revision', NULL, $6::jsonb, $7, $8)
       RETURNING id`,
      [bizId, recetaId, oTipo === 'articulo' ? oId : null, oTipo === 'insumo' ? oId : null, uid, JSON.stringify({ revisar: insumoIds }), comment, asignadoA]
    );
    id = ins[0].id;
    if (recetaId) await pool.query(`UPDATE recetas SET has_pending_proposal = TRUE WHERE id = $1`, [recetaId]);
  }
  const { rows: nombres } = await pool.query(`SELECT nombre FROM insumos WHERE business_id = $1 AND id = ANY($2::int[])`, [bizId, insumoIds]);
  const queInsumos = nombres.map((n) => n.nombre).join(', ') || `${insumoIds.length} insumo(s)`;
  logAudit(null, {
    userId: uid, businessId: bizId, entityType: 'receta_proposal', entityId: id, action: sumada ? 'update' : 'create',
    diff: { after: { estado: 'en_revision', revisar: insumoIds } },
    metadata: { decision: 'marcada_revision_uso', comment, asignadoAUserId: asignadoA, target: oTipo, targetId: oId },
  }).catch((e) => console.error('[marcarUsoEnReceta] audit log:', e?.message));
  avisarAlEquipoSinEsperar({
    businessId: bizId, actorUserId: uid, type: 'recetas', incluirActor: true,
    title: `A revisión: ${queInsumos} en ${nombreRec}`,
    message: comment,
    metadata: { kind: 'receta_marcada_revision', proposal_id: id },
  });
  avisarAsignado({ bizId, uid, asignadoA, titulo: `Te asignaron revisar ${queInsumos} en ${nombreRec}`, comment });
  return { id, sumada };
}

/**
 * POST /businesses/:businessId/receta-proposals/:id/asignar   body: { asignadoA }
 * Cambia a quién le toca revisar una propuesta/marca abierta. Solo admin/owner.
 */
exports.reasignar = async (req, res, next) => {
  try {
    const bizId = Number(req.params.businessId);
    const id = Number(req.params.id);
    const uid = req.user?.id;
    if (!bizId || !id || !uid) return res.status(400).json({ ok: false, error: 'invalid_params' });
    if (!(await requireAdminOrOwner(uid, bizId))) return res.status(403).json({ ok: false, error: 'forbidden' });
    const asignadoA = Number(req.body?.asignadoA) || null;
    const p = await loadPendingProposal(id, bizId);
    if (!p || !['pending', 'in_revision'].includes(p.status)) return res.status(404).json({ ok: false, error: 'proposal_not_found' });
    const { rows } = await pool.query(
      `UPDATE receta_proposals SET asignado_a_user_id = $1, updated_at = NOW() WHERE id = $2
        RETURNING id, asignado_a_user_id,
                  (SELECT COALESCE(NULLIF(display_name, ''), NULLIF(name, ''), email) FROM app_users WHERE id = $1) AS asignado_a_nombre`,
      [asignadoA, id]
    );
    const antes = p.asignado_a_user_id
      ? (await pool.query(`SELECT COALESCE(NULLIF(display_name, ''), NULLIF(name, ''), email) AS n FROM app_users WHERE id = $1`, [p.asignado_a_user_id])).rows[0]?.n
      : null;
    const nombreRec = await nombreDeDestino(bizId, { articleId: p.article_id, insumoId: p.insumo_id }).catch(() => 'una receta');
    const despues = rows[0]?.asignado_a_nombre || 'nadie';
    logAudit(null, {
      userId: uid, businessId: bizId, entityType: 'receta_proposal', entityId: id, action: 'update',
      diff: { before: { asignado: antes }, after: { asignado: despues } },
      metadata: { decision: 'reasignada' },
    }).catch((e) => console.error('[reasignar] audit log:', e?.message));
    avisarAlEquipoSinEsperar({
      businessId: bizId, actorUserId: uid, type: 'recetas', incluirActor: true,
      title: `Revisión de ${nombreRec}: ${antes || 'sin asignar'} → ${despues}`,
      metadata: { kind: 'receta_revision_reasignada', proposal_id: id },
    });
    avisarAsignado({ bizId, uid, asignadoA, titulo: `Te asignaron revisar ${nombreRec}`, comment: p.admin_comment });
    return res.json({ ok: true, proposal: rows[0] });
  } catch (e) { next(e); }
};

/**
 * GET /businesses/:businessId/receta-proposals/revisores
 * A quién se le puede asignar una revisión: TODO el staff del PDV (asignado al
 * negocio o a su organización), lo haya invitado quien sea. Diego 19/11/2026: el
 * selector usaba /team/members, que a un admin le muestra solo la gente que invitó
 * él (regla de Mi equipo, que sigue igual), y desde un admin no aparecían Cocina ni
 * Barra. Solo lectura; solo admin/dueño (son los que marcan y reasignan).
 */
exports.listRevisores = async (req, res, next) => {
  try {
    const bizId = Number(req.params.businessId);
    const uid = req.user?.id;
    if (!bizId) return res.status(400).json({ ok: false, error: 'invalid_params' });
    if (!(await requireAdminOrOwner(uid, bizId))) return res.status(403).json({ ok: false, error: 'forbidden' });
    const { rows } = await pool.query(
      `SELECT DISTINCT ON (ua.user_id)
              ua.user_id,
              COALESCE(NULLIF(ua.self_alias, ''), NULLIF(ua.alias, ''), NULLIF(u.display_name, ''), NULLIF(u.name, ''), u.email) AS nombre,
              (SELECT string_agg(s.nombre, ' · ' ORDER BY s.nombre) FROM sectores s
                WHERE s.id = ANY(COALESCE(ua.sector_ids, '{}'::int[]))) AS sectores
         FROM user_assignments ua
         JOIN app_users u ON u.id = ua.user_id
         JOIN app_businesses b ON b.id = $1
        WHERE ua.revoked_at IS NULL AND ua.role = 'staff'
          AND ((ua.scope_type = 'business' AND ua.scope_id = b.id)
            OR (ua.scope_type = 'organization' AND b.organization_id IS NOT NULL AND ua.scope_id = b.organization_id))
        ORDER BY ua.user_id, (ua.scope_type = 'business') DESC`,
      [bizId]
    );
    rows.sort((a, b) => String(a.nombre).localeCompare(String(b.nombre), 'es'));
    return res.json({ ok: true, revisores: rows.map((r) => ({ user_id: Number(r.user_id), nombre: r.nombre, sectores: r.sectores || null })) });
  } catch (e) { next(e); }
};
