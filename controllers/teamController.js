// controllers/teamController.js
//
// Gestión del equipo: invitaciones, asignaciones, alias, revocaciones.
//
// Reglas:
// - Solo owner/admin del scope pueden invitar/revocar.
// - Admin solo puede invitar role='staff'. Owner puede invitar admin o staff.
// - Admin solo ve los assignments que él creó + el suyo propio.
// - Nadie puede revocar a un owner ni a sí mismo.

const { problemaPassword, rechazarPasswordDebil } = require('../utils/passwordPolicy');
const { SUBROLES } = require('../services/jefeCocina');
const crypto = require('crypto');
const bcrypt = require('bcryptjs');
const pool = require('../config/db');
const { sendEmail } = require('../utils/mailer');
const { signToken } = require('./authController');
const {
    getEffectiveRoleOnScope,
    ROLE_LEVEL,
} = require('../services/auth/accessControl');
const { logAudit } = require('../services/audit/auditLog');
const { avisarAlEquipo } = require('../services/notificationService');
const { limpiarAjustes, cantidadAjustes, getPermisos, getStaffPermisos } = require('../services/auth/permisos');

// ────────────────────────────────────────────────────────────────────
// Helpers
// ────────────────────────────────────────────────────────────────────
const FRONTEND_BASE_URL = (process.env.FRONTEND_BASE_URL || 'http://localhost:5173').replace(/\/+$/, '');
const FRONTEND_BASE_PATH = (process.env.FRONTEND_BASE_PATH || '').replace(/\/+$/, '');
const makeFrontUrl = (p = '') => {
    const path = `/${String(p).replace(/^\/*/, '')}`;
    return `${FRONTEND_BASE_URL}${FRONTEND_BASE_PATH}${path}`.replace(/([^:]\/)\/+/g, '$1');
};

const normEmail = (e = '') => String(e).trim().toLowerCase();

const ROL_TXT = { owner: 'Dueño', admin: 'Administración', staff: 'Staff' };

// Co-dueño (Diego 12/11/2026): ¿la persona es TITULAR (app_businesses.owner_id) del negocio
// del alcance, o de algún negocio de su organización? El titular no se baja ni se quita:
// primero pasa la titularidad a otro dueño.
async function esTitularDe(db, userId, scopeType, scopeId) {
    const { rows } = await db.query(
        scopeType === 'business'
            ? `SELECT 1 FROM app_businesses WHERE id = $2 AND owner_id = $1 LIMIT 1`
            : `SELECT 1 FROM app_businesses WHERE organization_id = $2 AND owner_id = $1 LIMIT 1`,
        [userId, scopeId]
    );
    return rows.length > 0;
}

// Aviso en la campanita (regla «todo ABM queda en Notificaciones»), en un negocio del alcance.
async function avisarEquipo(req, scopeType, scopeId, title, metadata = {}) {
    try {
        let bid = scopeType === 'business' ? Number(scopeId) : null;
        if (!bid) {
            const { rows } = await pool.query(
                `SELECT id FROM app_businesses WHERE organization_id = $1 ORDER BY (id = $2) DESC, id LIMIT 1`,
                [scopeId, Number(req.businessId) || 0]
            );
            bid = rows[0]?.id;
        }
        if (bid) await avisarAlEquipo({ businessId: bid, actorUserId: req.user?.id, type: 'equipo', title, metadata, incluirActor: true });
    } catch (e) { console.warn('[team aviso]', e.message); }
}
async function nombreDe(userId) {
    const { rows } = await pool.query(
        `SELECT COALESCE(NULLIF(display_name, ''), NULLIF(name, ''), split_part(email, '@', 1)) AS n FROM app_users WHERE id = $1`, [userId]);
    return rows[0]?.n || 'alguien';
}

const INVITATION_TTL_DAYS = 7;

function isValidScopeType(t) {
    return t === 'business' || t === 'organization';
}

function isValidRole(r) {
    // owner = co-dueño (Diego 12/11/2026): solo lo da otro dueño. El TITULAR nace con la cuenta.
    return r === 'admin' || r === 'staff' || r === 'owner';
}

/**
 * Garantiza que el caller sea owner o admin del scope. Devuelve el rol efectivo.
 */
async function assertManagerOnScope(userId, scopeType, scopeId, res) {
    const role = await getEffectiveRoleOnScope(userId, scopeType, scopeId);
    if (!role || (ROLE_LEVEL[role] ?? 0) < ROLE_LEVEL.admin) {
        res.status(403).json({ ok: false, error: 'forbidden' });
        return null;
    }
    return role;
}

/**
 * ¿El caller puede gestionar todos los roles del alcance (menos Dueño)?
 * True para Dueño y para Administración del negocio (role='admin' sin rol a medida).
 * Un admin con rol a medida (ej. Encargado/Cajero) queda limitado a gestionar Staff.
 */
async function puedeGestionarRolesEnAlcance(userId, callerRole, scopeType, scopeId) {
    if (callerRole === 'owner') return true;
    if (callerRole !== 'admin') return false;
    const { rows } = await pool.query(
        scopeType === 'organization'
            ? `SELECT 1 FROM user_assignments
                WHERE user_id = $1 AND scope_type = 'organization' AND scope_id = $2
                  AND role = 'admin' AND custom_role_id IS NULL AND revoked_at IS NULL
                LIMIT 1`
            : `SELECT 1 FROM user_assignments ua
                WHERE ua.user_id = $1 AND ua.role = 'admin' AND ua.custom_role_id IS NULL AND ua.revoked_at IS NULL
                  AND ((ua.scope_type = 'business' AND ua.scope_id = $2)
                    OR (ua.scope_type = 'organization' AND ua.scope_id = (SELECT organization_id FROM app_businesses WHERE id = $2)))
                LIMIT 1`,
        [userId, scopeId]
    );
    return rows.length > 0;
}

/* ════════════════════════════════════════════════════════════════════
   GET /api/team/members?scopeType=...&scopeId=...
   Lista asignaciones activas para un scope.
   - Si caller es owner: ve todos.
   - Si caller es admin: solo ve los que él creó + el suyo.
   - Si no pasás scope, devuelve todos los scopes visibles para el caller.
═════════════════════════════════════════════════════════════════════ */
exports.listMembers = async (req, res, next) => {
    try {
        const uid = req.user?.id;
        const { scopeType, scopeId } = req.query;

        if (scopeType && !isValidScopeType(scopeType)) {
            return res.status(400).json({ ok: false, error: 'invalid_scope_type' });
        }

        // Filtro por scope puntual
        if (scopeType && scopeId) {
            const callerRole = await getEffectiveRoleOnScope(uid, scopeType, Number(scopeId));
            if (!callerRole) return res.status(403).json({ ok: false, error: 'forbidden' });

            const params = [scopeType, Number(scopeId)];
            const esAdminFull = await puedeGestionarRolesEnAlcance(uid, callerRole, scopeType, Number(scopeId));
            let whereCallerScope = '';
            if (callerRole === 'admin' && !esAdminFull) {
                // admin con rol a medida ve todo el Staff del alcance + los suyos + quienes él creó
                params.push(uid);
                whereCallerScope = ` AND (ua.role = 'staff' OR ua.granted_by_user_id = $3 OR ua.user_id = $3)`;
            }

            // El owner del negocio (app_businesses.owner_id) puede no tener fila en
            // user_assignments. Lo sumamos vía UNION para que SIEMPRE aparezca en el equipo,
            // salvo que ya venga como assignment (evitamos duplicado con el NOT EXISTS).
            // Solo aplica a scope 'business'; el admin no ve este owner sintético igual que
            // hoy no ve assignments ajenos.
            const ownerUnion = (scopeType === 'business' && callerRole !== 'admin')
                ? `
        UNION ALL
        SELECT NULL::bigint AS id, b.owner_id AS user_id, 'business'::text AS scope_type,
               b.id AS scope_id, 'owner'::text AS role,
               u.name AS alias, NULL::bigint AS granted_by_user_id, NULL::int[] AS sector_ids,
               NULL::bigint AS custom_role_id, NULL::text AS custom_role_nombre, NULL::text AS subrol, '{}'::jsonb AS ajustes, TRUE AS es_titular,
               u.created_at, u.updated_at,
               u.email, u.name, u.account_status,
               u.invitation_expires_at, u.invitation_accepted_at,
               NULL::text AS granted_by_name, NULL::text AS granted_by_email
          FROM app_businesses b
          JOIN app_users u ON u.id = b.owner_id
         WHERE b.id = $2
           AND b.owner_id IS NOT NULL
           AND NOT EXISTS (
             SELECT 1 FROM user_assignments ua2
              WHERE ua2.scope_type = 'business'
                AND ua2.scope_id = b.id
                AND ua2.user_id = b.owner_id
                AND ua2.revoked_at IS NULL
           )`
                : '';

            const { rows } = await pool.query(
                `
        SELECT * FROM (
          SELECT ua.id, ua.user_id, ua.scope_type, ua.scope_id,
                 ua.role, COALESCE(ua.self_alias, ua.alias) AS alias, ua.granted_by_user_id, ua.sector_ids,
                 ua.custom_role_id, (SELECT cr.nombre FROM app_custom_roles cr WHERE cr.id = ua.custom_role_id AND cr.deleted_at IS NULL) AS custom_role_nombre, ua.subrol, ua.permissions AS ajustes, (ua.role = 'owner' AND EXISTS (SELECT 1 FROM app_businesses bt WHERE bt.owner_id = ua.user_id
                    AND ((ua.scope_type = 'business' AND bt.id = ua.scope_id) OR (ua.scope_type = 'organization' AND bt.organization_id = ua.scope_id)))) AS es_titular,
                 ua.created_at, ua.updated_at,
                 u.email, u.name, u.account_status,
                 u.invitation_expires_at, u.invitation_accepted_at,
                 gb.name AS granted_by_name, gb.email AS granted_by_email
            FROM user_assignments ua
            JOIN app_users u ON u.id = ua.user_id
            LEFT JOIN app_users gb ON gb.id = ua.granted_by_user_id
           WHERE ua.scope_type = $1
             AND ua.scope_id = $2
             AND ua.revoked_at IS NULL
             ${whereCallerScope}
          ${ownerUnion}
        ) t
         ORDER BY
           CASE t.role WHEN 'owner' THEN 0 WHEN 'admin' THEN 1 ELSE 2 END,
           t.created_at ASC
        `,
                params
            );

            return res.json({ ok: true, members: rows });
        }

        // Sin scope: devolver agrupado por scope, solo lo que el caller puede ver
        const { rows } = await pool.query(
            `
      WITH visible_scopes AS (
        -- scopes donde soy owner/admin (por owner_id o por assignment)
        SELECT DISTINCT 'business'::text AS scope_type, b.id AS scope_id
          FROM app_businesses b
         WHERE b.owner_id = $1
        UNION
        SELECT DISTINCT ua.scope_type, ua.scope_id
          FROM user_assignments ua
         WHERE ua.user_id = $1
           AND ua.revoked_at IS NULL
           AND ua.role IN ('owner', 'admin')
        UNION
        -- Organizaciones de los negocios que poseo (mismo criterio que
        -- getEffectiveRoleOnScope: owner de un negocio de la org = owner de la org).
        -- Sin esto, quien invitaba a alguien a nivel organización no lo veía
        -- después en su equipo (Diego 10/11/2026, invitación de Lautaro a CONTENEDORES).
        SELECT DISTINCT 'organization'::text AS scope_type, b.organization_id AS scope_id
          FROM app_businesses b
         WHERE b.owner_id = $1
           AND b.organization_id IS NOT NULL        UNION
        -- Co-dueño a nivel organización (Diego 12/11/2026): ve también a la gente de cada
        -- negocio de esa organización, igual que el titular.
        SELECT DISTINCT 'business'::text AS scope_type, b.id AS scope_id
          FROM user_assignments ua
          JOIN app_businesses b ON b.organization_id = ua.scope_id
         WHERE ua.user_id = $1 AND ua.revoked_at IS NULL
           AND ua.scope_type = 'organization' AND ua.role = 'owner'
      )
      SELECT ua.id, ua.user_id, ua.scope_type, ua.scope_id,
             ua.role, COALESCE(ua.self_alias, ua.alias) AS alias, ua.granted_by_user_id, ua.sector_ids,
             ua.custom_role_id, (SELECT cr.nombre FROM app_custom_roles cr WHERE cr.id = ua.custom_role_id AND cr.deleted_at IS NULL) AS custom_role_nombre, ua.subrol, ua.permissions AS ajustes, (ua.role = 'owner' AND EXISTS (SELECT 1 FROM app_businesses bt WHERE bt.owner_id = ua.user_id
                    AND ((ua.scope_type = 'business' AND bt.id = ua.scope_id) OR (ua.scope_type = 'organization' AND bt.organization_id = ua.scope_id)))) AS es_titular,
             ua.created_at,
             u.email, u.name, u.account_status,
             u.invitation_expires_at, u.invitation_accepted_at
        FROM user_assignments ua
        JOIN app_users u ON u.id = ua.user_id
        JOIN visible_scopes vs
          ON vs.scope_type = ua.scope_type AND vs.scope_id = ua.scope_id
       WHERE ua.revoked_at IS NULL

      UNION ALL

      -- Owner sintético: negocios que POSEO por owner_id pero sin assignment propio.
      -- Sin esto, mis negocios sin fila en user_assignments no aparecen en la vista.
      SELECT NULL::bigint AS id, b.owner_id AS user_id, 'business'::text AS scope_type,
             b.id AS scope_id, 'owner'::text AS role,
             u.name AS alias, NULL::bigint AS granted_by_user_id, NULL::int[] AS sector_ids,
             NULL::bigint AS custom_role_id, NULL::text AS custom_role_nombre, NULL::text AS subrol, '{}'::jsonb AS ajustes, TRUE AS es_titular,
             u.created_at,
             u.email, u.name, u.account_status,
             u.invitation_expires_at, u.invitation_accepted_at
        FROM app_businesses b
        JOIN app_users u ON u.id = b.owner_id
       WHERE (b.owner_id = $1
              -- Co-dueños y admins también ven al titular de los negocios que gestionan.
              OR b.id IN (SELECT scope_id FROM visible_scopes WHERE scope_type = 'business')
              OR b.organization_id IN (SELECT scope_id FROM visible_scopes WHERE scope_type = 'organization'))
         AND NOT EXISTS (
           SELECT 1 FROM user_assignments ua2
            WHERE ua2.scope_type = 'business'
              AND ua2.scope_id = b.id
              AND ua2.user_id = b.owner_id
              AND ua2.revoked_at IS NULL
         )
       ORDER BY scope_type, scope_id, created_at ASC
      `,
            [uid]
        );

        return res.json({ ok: true, members: rows });
    } catch (e) {
        console.error('[listMembers]', e);
        next(e);
    }
};

/* ════════════════════════════════════════════════════════════════════
   GET /api/team/invitations?scopeType=...&scopeId=...
   Lista invitaciones pendientes (account_status='invited' y assignment activo).
═════════════════════════════════════════════════════════════════════ */
exports.listPendingInvitations = async (req, res, next) => {
    try {
        const uid = req.user?.id;
        const { scopeType, scopeId } = req.query;

        if (!scopeType || !scopeId) {
            return res.status(400).json({ ok: false, error: 'scope_required' });
        }
        if (!isValidScopeType(scopeType)) {
            return res.status(400).json({ ok: false, error: 'invalid_scope_type' });
        }

        const callerRole = await assertManagerOnScope(uid, scopeType, Number(scopeId), res);
        if (!callerRole) return;

        const params = [scopeType, Number(scopeId)];
        const esAdminFull = await puedeGestionarRolesEnAlcance(uid, callerRole, scopeType, Number(scopeId));
        let whereCallerScope = '';
        if (callerRole === 'admin' && !esAdminFull) {
            params.push(uid);
            whereCallerScope = ` AND (ua.role = 'staff' OR ua.granted_by_user_id = $3)`;
        }

        const { rows } = await pool.query(
            `
      SELECT ua.id AS assignment_id, ua.role, COALESCE(ua.self_alias, ua.alias) AS alias, ua.created_at,
             u.id AS user_id, u.email, u.name, u.account_status,
             u.invitation_expires_at, u.invitation_accepted_at
        FROM user_assignments ua
        JOIN app_users u ON u.id = ua.user_id
       WHERE ua.scope_type = $1
         AND ua.scope_id = $2
         AND ua.revoked_at IS NULL
         AND u.account_status = 'invited'
         ${whereCallerScope}
       ORDER BY ua.created_at DESC
      `,
            params
        );

        return res.json({ ok: true, invitations: rows });
    } catch (e) {
        console.error('[listPendingInvitations]', e);
        next(e);
    }
};

/* ════════════════════════════════════════════════════════════════════
   POST /api/team/invitations
   body: { email, scopeType, scopeId, role, alias }
═════════════════════════════════════════════════════════════════════ */
/* ───────────────────────────────────────────────────────────
   GET /api/team/known-people
   Personas que el caller ya asignó alguna vez (para sugerir al invitar).
   Agrupadas por email, con su alias efectivo. Evita duplicar identidad.
─────────────────────────────────────────────────────────── */
exports.listKnownPeople = async (req, res, next) => {
    try {
        const uid = req.user?.id;
        const { rows } = await pool.query(
            `SELECT DISTINCT ON (u.email)
                    u.id AS user_id, u.email,
                    COALESCE(ua.self_alias, ua.alias) AS alias,
                    u.account_status
               FROM user_assignments ua
               JOIN app_users u ON u.id = ua.user_id
              WHERE ua.granted_by_user_id = $1
                AND ua.revoked_at IS NULL
                AND u.id <> $1
              ORDER BY u.email, ua.updated_at DESC NULLS LAST, ua.created_at DESC`,
            [uid]
        );
        return res.json({ ok: true, people: rows });
    } catch (e) {
        console.error('[listKnownPeople]', e);
        next(e);
    }
};

exports.createInvitation = async (req, res, next) => {
    const client = await pool.connect();
    try {
        const uid = req.user?.id;
        const { email, role, alias } = req.body || {};

        // Sector (Vista Operación) — solo aplica a invitaciones de Staff, y solo
        // a los scopes de tipo 'business' (un sector vive adentro de un negocio,
        // nunca cruza a otro). Formato nuevo: cada scope trae su propio
        // sectorIds (invitar a la vez a 2+ negocios, sector distinto en cada
        // uno). Compat vieja: un sectorIds plano en el body, válido solo
        // cuando hay un único scope de negocio en la invitación.
        const legacySectorIds = role === 'staff' && Array.isArray(req.body?.sectorIds)
            ? [...new Set(req.body.sectorIds.map(Number).filter(Number.isFinite))]
            : null;

        // Uno o varios scopes de una sola vez: `scopes: [{scopeType, scopeId}, ...]`.
        // Compat hacia atrás: si viene el formato viejo (scopeType/scopeId sueltos en
        // el body), se arma un array de 1 elemento con eso.
        const rawScopes = Array.isArray(req.body?.scopes) && req.body.scopes.length
            ? req.body.scopes
            : (req.body?.scopeType && req.body?.scopeId != null
                ? [{ scopeType: req.body.scopeType, scopeId: req.body.scopeId }]
                : []);

        if (!email || !rawScopes.length || !role || !alias?.trim()) {
            return res.status(400).json({ ok: false, error: 'missing_fields' });
        }
        // Email bien formado: algo@dominio.tld (Diego 10/11/2026, invitaciones a «...@gmail» sin .com).
        if (!/^[^\s@]+@[^\s@]+\.[a-z]{2,}$/i.test(String(email).trim())) {
            return res.status(400).json({ ok: false, error: 'invalid_email' });
        }
        if (!isValidRole(role)) {
            return res.status(400).json({ ok: false, error: 'invalid_role' });
        }

        // Rol a medida (Diego 10/11/2026: «Agregar a otro negocio» tiene que ofrecer
        // los roles como Gerente). Igual que en updateAssignment: solo con rol admin,
        // solo lo asigna el dueño y tiene que ser un rol de ese negocio u organización.
        const tocaRolMedida = Object.prototype.hasOwnProperty.call(req.body || {}, 'customRoleId');
        const customRoleId = tocaRolMedida && req.body.customRoleId != null ? Number(req.body.customRoleId) : null;
        // También subroles de Staff (Diego 11/11/2026): el rol a medida tiene que ser de la misma base.
        if (customRoleId != null && (!['admin', 'staff'].includes(role) || !Number.isFinite(customRoleId))) {
            return res.status(400).json({ ok: false, error: 'custom_role_requires_admin' });
        }

        // Normalizar + validar cada scope, sin duplicados
        const scopesSeen = new Set();
        const scopes = [];
        for (const s of rawScopes) {
            const scopeType = s?.scopeType;
            const scopeId = Number(s?.scopeId);
            if (!isValidScopeType(scopeType) || !Number.isFinite(scopeId)) {
                return res.status(400).json({ ok: false, error: 'invalid_scope_type' });
            }
            const key = `${scopeType}:${scopeId}`;
            if (scopesSeen.has(key)) continue;
            scopesSeen.add(key);
            const ownSectorIds = role === 'staff' && Array.isArray(s?.sectorIds)
                ? [...new Set(s.sectorIds.map(Number).filter(Number.isFinite))]
                : null;
            scopes.push({ scopeType, scopeId, sectorIds: ownSectorIds });
        }
        if (!scopes.length) {
            return res.status(400).json({ ok: false, error: 'missing_fields' });
        }

        // Compat: sectorIds plano solo se aplica cuando hay un único scope de
        // negocio y ese scope no trajo ya su propio sectorIds.
        if (legacySectorIds?.length) {
            const bizScopes = scopes.filter((s) => s.scopeType === 'business');
            if (bizScopes.length === 1 && !bizScopes[0].sectorIds) {
                bizScopes[0].sectorIds = legacySectorIds;
            }
        }

        // Validar que los sectores elegidos existan y sean DE ESE negocio puntual
        // (un sector nunca cruza de negocio, ni siquiera dentro de la misma invitación).
        for (const s of scopes) {
            if (s.scopeType !== 'business' || !s.sectorIds?.length) continue;
            const { rows: secRows } = await pool.query(
                `SELECT id FROM sectores WHERE id = ANY($1::int[]) AND business_id = $2`,
                [s.sectorIds, s.scopeId]
            );
            const validSectorIds = new Set(secRows.map((r) => Number(r.id)));
            if (s.sectorIds.some((id) => !validSectorIds.has(id))) {
                return res.status(400).json({ ok: false, error: 'invalid_sector' });
            }
        }

        // Autorización del caller en TODOS los scopes elegidos (si falla en alguno,
        // assertManagerOnScope ya respondió 403 y cortamos acá).
        if (role === 'owner' && customRoleId != null) {
            return res.status(400).json({ ok: false, error: 'invalid_custom_role' });
        }
        for (const s of scopes) {
            const r = await assertManagerOnScope(uid, s.scopeType, s.scopeId, res);
            if (!r) return;
            const puedeRoles = await puedeGestionarRolesEnAlcance(uid, r, s.scopeType, s.scopeId);
            // Co-dueño: solo lo da otro dueño (Diego 12/11/2026).
            if (role === 'owner' && r !== 'owner') {
                return res.status(403).json({ ok: false, error: 'only_owner_assigns_owner' });
            }
            if (tocaRolMedida && !puedeRoles && role !== 'staff') {
                return res.status(403).json({ ok: false, error: 'only_owner_assigns_roles' });
            }
            if (customRoleId != null) {
                const { rows: rr } = await pool.query(
                    `SELECT cr.id, cr.base_role FROM app_custom_roles cr
                      WHERE cr.id = $1 AND cr.deleted_at IS NULL AND NOT cr.es_administracion
                        AND (
                          (cr.organization_id IS NOT NULL AND cr.organization_id = CASE WHEN $2 = 'organization' THEN $3::bigint
                             ELSE (SELECT organization_id FROM app_businesses WHERE id = $3::bigint) END)
                          OR (cr.business_id IS NOT NULL AND $2 = 'business' AND cr.business_id = $3::bigint)
                        )`,
                    [customRoleId, s.scopeType, s.scopeId]
                );
                if (!rr.length || (rr[0].base_role || 'admin') !== role) return res.status(400).json({ ok: false, error: 'invalid_custom_role' });
            }
        }

        const rawEmail = normEmail(email);
        const rawToken = crypto.randomBytes(32).toString('hex');
        const tokenHash = crypto.createHash('sha256').update(rawToken).digest('hex');
        const expiresAt = new Date(Date.now() + INVITATION_TTL_DAYS * 24 * 60 * 60 * 1000);

        await client.query('BEGIN');

        // ¿El email ya existe?
        const { rows: existing } = await client.query(
            `SELECT id, account_status FROM app_users WHERE email = $1 LIMIT 1`,
            [rawEmail]
        );

        let userId;
        let isNewUser = false;
        // Alias efectivo: por defecto el que mandó el front, pero si la persona ya existe
        // y tiene alias en otro assignment activo (mismo owner), se hereda para no divergir.
        // El alias es identidad de la persona, no del assignment.
        let aliasEfectivo = alias.trim();

        if (existing.length) {
            userId = existing[0].id;
            const { rows: aliasPrevio } = await client.query(
                `SELECT COALESCE(self_alias, alias) AS alias
                   FROM user_assignments
                  WHERE user_id = $1
                    AND granted_by_user_id = $2
                    AND revoked_at IS NULL
                    AND COALESCE(self_alias, alias) IS NOT NULL
                  ORDER BY updated_at DESC NULLS LAST, created_at DESC
                  LIMIT 1`,
                [userId, uid]
            );
            if (aliasPrevio.length && aliasPrevio[0].alias) {
                aliasEfectivo = aliasPrevio[0].alias;
            }
            // Si está 'invited' aún, reseteamos su token para reenvío implícito.
            // Si está activo, no le tocamos el password — solo agregamos assignment.
            if (existing[0].account_status === 'invited') {
                await client.query(
                    `UPDATE app_users
              SET invitation_token_hash = $1,
                  invitation_expires_at = $2,
                  invited_by_user_id    = $3
            WHERE id = $4`,
                    [tokenHash, expiresAt, uid, userId]
                );
            }
        } else {
            isNewUser = true;
            const { rows: inserted } = await client.query(
                `INSERT INTO app_users
                    (name, email, password_hash, account_status,
                    invited_by_user_id, invitation_token_hash, invitation_expires_at, role)
                    VALUES ($1, $2, NULL, 'invited', $3, $4, $5, 'staff')
                RETURNING id`,
                [alias.trim(), rawEmail, uid, tokenHash, expiresAt]
            );
            userId = inserted[0].id;
        }

        // Crear (o reactivar) UN assignment por cada scope elegido
        const assignmentIds = [];
        for (const s of scopes) {
            // El sector solo aplica al scope de negocio (nunca a 'organization').
            const scopeSectorIds = (s.scopeType === 'business' && s.sectorIds?.length) ? s.sectorIds : null;

            const { rows: existingAssign } = await client.query(
                `SELECT id, revoked_at FROM user_assignments
            WHERE user_id = $1 AND scope_type = $2 AND scope_id = $3 AND role = $4
            LIMIT 1`,
                [userId, s.scopeType, s.scopeId, role]
            );

            let assignmentId;
            if (existingAssign.length) {
                assignmentId = existingAssign[0].id;
                if (existingAssign[0].revoked_at) {
                    // Reactivar
                    await client.query(
                        `UPDATE user_assignments
                  SET revoked_at = NULL,
                      alias = $1,
                      granted_by_user_id = $2,
                      sector_ids = $3,
                      custom_role_id = CASE WHEN $5 THEN $6::bigint ELSE custom_role_id END,
                      updated_at = NOW()
                WHERE id = $4`,
                        [aliasEfectivo, uid, scopeSectorIds, assignmentId, tocaRolMedida, customRoleId]
                    );
                } else {
                    // Ya estaba activo: actualizar alias y sector por las dudas
                    await client.query(
                        `UPDATE user_assignments
                  SET alias = $1, sector_ids = $2,
                      custom_role_id = CASE WHEN $4 THEN $5::bigint ELSE custom_role_id END,
                      updated_at = NOW()
                WHERE id = $3`,
                        [aliasEfectivo, scopeSectorIds, assignmentId, tocaRolMedida, customRoleId]
                    );
                }
            } else {
                const { rows: newAssign } = await client.query(
                    `INSERT INTO user_assignments
               (user_id, scope_type, scope_id, role, alias, granted_by_user_id, sector_ids, custom_role_id)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
             RETURNING id`,
                    [userId, s.scopeType, s.scopeId, role, aliasEfectivo, uid, scopeSectorIds, customRoleId]
                );
                assignmentId = newAssign[0].id;
            }
            assignmentIds.push(assignmentId);

            // Audit (uno por scope, para que quede el detalle de cada alcance tocado)
            await logAudit(client, {
                userId: uid,
                businessId: s.scopeType === 'business' ? s.scopeId : null,
                organizationId: s.scopeType === 'organization' ? s.scopeId : null,
                entityType: 'team_member',
                entityId: assignmentId,
                action: 'create',
                diff: { after: { email: rawEmail, role, alias: alias.trim(), scopeType: s.scopeType, scopeId: s.scopeId, ...(customRoleId != null ? { customRoleId } : {}) } },
                metadata: { is_new_user: isNewUser },
            });
        }

        await client.query('COMMIT');
        for (const s of scopes) {
            await avisarEquipo(req, s.scopeType, s.scopeId, `Acceso nuevo: ${aliasEfectivo} (${ROL_TXT[role] || role})`, { email: rawEmail, role });
        }

        // Enviar mail (fuera de la transacción)
        const link = makeFrontUrl(
            `/aceptar-invitacion?token=${rawToken}&email=${encodeURIComponent(rawEmail)}`
        );

        const html = isNewUser
            ? `
        <p>Hola${alias?.trim() ? ' ' + alias.trim() : ''},</p>
        <p>Fuiste invitado/a a colaborar en Lazarillo como <strong>${role === 'owner' ? 'dueño/a' : role === 'admin' ? 'administrador/a' : 'colaborador/a'}</strong>.</p>
        <p>Para activar tu cuenta y definir tu contraseña, abrí este enlace (válido por ${INVITATION_TTL_DAYS} días):</p>
        <p><a href="${link}">${link}</a></p>
        <p>Si no esperabas esta invitación, ignorá este mensaje.</p>
      `
            : `
        <p>Hola${alias?.trim() ? ' ' + alias.trim() : ''},</p>
        <p>Te dieron un nuevo acceso en Lazarillo como <strong>${role === 'owner' ? 'dueño/a' : role === 'admin' ? 'administrador/a' : 'colaborador/a'}</strong>.</p>
        <p>Iniciá sesión con tu cuenta existente para empezar a trabajar.</p>
        <p>Si no tenés acceso, podés usar este enlace para definir/restablecer tu contraseña:</p>
        <p><a href="${link}">${link}</a></p>
      `;

        let delivered = false;
        try {
            const { accepted = [], simulated } = await sendEmail(rawEmail, 'Invitación a Lazarillo', html);
            // `simulated` (mailer sin SMTP configurado) también devuelve `accepted` con el
            // destinatario para no romper el resto del código — pero acá SÍ hay que
            // distinguirlo: si no, delivered daba true aunque el mail nunca se mandó
            // (quedaba simulado/logueado por consola), y el admin no tenía forma de saberlo.
            delivered = !simulated && Array.isArray(accepted) &&
                accepted.some(v => String(v).toLowerCase() === rawEmail);
        } catch (eMail) {
            console.error('[createInvitation] sendEmail failed:', eMail.message);
        }

        return res.status(201).json({
            ok: true,
            assignment_ids: assignmentIds,
            assignment_id: assignmentIds[0], // compat: primer scope, para quien lea el campo viejo
            user_id: userId,
            is_new_user: isNewUser,
            delivered,
            // Siempre disponible para que el admin pueda copiarlo/compartirlo a mano,
            // sobre todo cuando `delivered` da false.
            link,
        });
    } catch (e) {
        try { await client.query('ROLLBACK'); } catch { }
        console.error('[createInvitation]', e);
        next(e);
    } finally {
        client.release();
    }
};

/* ════════════════════════════════════════════════════════════════════
   POST /api/team/invitations/:assignmentId/resend
═════════════════════════════════════════════════════════════════════ */
exports.resendInvitation = async (req, res, next) => {
    try {
        const uid = req.user?.id;
        const assignmentId = Number(req.params.assignmentId);
        if (!assignmentId) return res.status(400).json({ ok: false, error: 'invalid_id' });

        const { rows } = await pool.query(
            `SELECT ua.*, u.email, u.account_status
         FROM user_assignments ua
         JOIN app_users u ON u.id = ua.user_id
        WHERE ua.id = $1 LIMIT 1`,
            [assignmentId]
        );
        if (!rows.length) return res.status(404).json({ ok: false, error: 'not_found' });

        const a = rows[0];
        const callerRole = await assertManagerOnScope(uid, a.scope_type, a.scope_id, res);
        if (!callerRole) return;

        const puedeRoles = await puedeGestionarRolesEnAlcance(uid, callerRole, a.scope_type, a.scope_id);
        // Administración completa puede reenviar a cualquiera (no dueño); rol a medida solo Staff o propios.
        if (callerRole === 'admin' && !puedeRoles && a.role !== 'staff' && Number(a.granted_by_user_id) !== Number(uid)) {
            return res.status(403).json({ ok: false, error: 'forbidden' });
        }

        if (a.account_status !== 'invited') {
            return res.status(409).json({ ok: false, error: 'user_already_active' });
        }

        const rawToken = crypto.randomBytes(32).toString('hex');
        const tokenHash = crypto.createHash('sha256').update(rawToken).digest('hex');
        const expiresAt = new Date(Date.now() + INVITATION_TTL_DAYS * 24 * 60 * 60 * 1000);

        await pool.query(
            `UPDATE app_users
          SET invitation_token_hash = $1,
              invitation_expires_at = $2
        WHERE id = $3`,
            [tokenHash, expiresAt, a.user_id]
        );

        const link = makeFrontUrl(
            `/aceptar-invitacion?token=${rawToken}&email=${encodeURIComponent(a.email)}`
        );
        const html = `
      <p>Hola${a.alias ? ' ' + a.alias : ''},</p>
      <p>Te reenviamos la invitación a Lazarillo. Activala con este enlace (válido por ${INVITATION_TTL_DAYS} días):</p>
      <p><a href="${link}">${link}</a></p>
    `;

        let delivered = false;
        try {
            const { accepted = [], simulated } = await sendEmail(a.email, 'Invitación a Lazarillo (reenvío)', html);
            // Ver comentario equivalente en createInvitation: sin este chequeo, un mailer
            // sin SMTP configurado (modo simulado) reportaba delivered=true igual.
            delivered = !simulated && Array.isArray(accepted) &&
                accepted.some(v => String(v).toLowerCase() === String(a.email).toLowerCase());
        } catch (eMail) {
            console.error('[resendInvitation] sendEmail failed:', eMail.message);
        }

        return res.json({ ok: true, delivered, link });
    } catch (e) {
        console.error('[resendInvitation]', e);
        next(e);
    }
};

/* ════════════════════════════════════════════════════════════════════
   PATCH /api/team/assignments/:assignmentId
   body: { alias?, role? }
═════════════════════════════════════════════════════════════════════ */
exports.updateAssignment = async (req, res, next) => {
    const client = await pool.connect();
    try {
        const uid = req.user?.id;
        const assignmentId = Number(req.params.assignmentId);
        const { alias, role } = req.body || {};
        // customRoleId: número = rol a medida (solo admin); null = Administración completa.
        const tocaRolMedida = Object.prototype.hasOwnProperty.call(req.body || {}, 'customRoleId');
        const customRoleId = tocaRolMedida && req.body.customRoleId != null ? Number(req.body.customRoleId) : null;
        const sectorIds = Array.isArray(req.body?.sectorIds)
            ? [...new Set(req.body.sectorIds.map(Number).filter(Number.isFinite))]
            : undefined;
        // subrol de Staff: 'jefe' (jefe de cocina) o null (staff común). Diego 11/11/2026.
        const tocaSubrol = Object.prototype.hasOwnProperty.call(req.body || {}, 'subrol');
        const subrol = tocaSubrol && req.body.subrol ? String(req.body.subrol) : null;
        if (subrol && !SUBROLES.includes(subrol)) return res.status(400).json({ ok: false, error: 'invalid_subrol' });

        if (!assignmentId) return res.status(400).json({ ok: false, error: 'invalid_id' });
        // Ajustes solo para esta persona (Diego 14/11/2026): excepciones sobre el rol; null o {} = sin ajustes.
        const tocaAjustes = Object.prototype.hasOwnProperty.call(req.body || {}, 'ajustes');
        const ajustes = tocaAjustes ? limpiarAjustes(req.body.ajustes) : null;
        if (alias == null && role == null && sectorIds === undefined && !tocaRolMedida && !tocaSubrol && !tocaAjustes) {
            return res.status(400).json({ ok: false, error: 'nothing_to_update' });
        }
        if (role && !isValidRole(role)) {
            return res.status(400).json({ ok: false, error: 'invalid_role' });
        }

        const { rows } = await client.query(
            `SELECT * FROM user_assignments WHERE id = $1 LIMIT 1`,
            [assignmentId]
        );
        if (!rows.length) return res.status(404).json({ ok: false, error: 'not_found' });
        const a = rows[0];

        const callerRole = await assertManagerOnScope(uid, a.scope_type, a.scope_id, res);
        if (!callerRole) return;

        const puedeRoles = await puedeGestionarRolesEnAlcance(uid, callerRole, a.scope_type, a.scope_id);

        // Dueños (Diego 12/11/2026): a un dueño solo lo toca otro dueño; el titular no se baja
        // (primero pasa la titularidad); dar el rol de dueño, solo un dueño.
        if (a.role === 'owner' && callerRole !== 'owner') {
            return res.status(403).json({ ok: false, error: 'cannot_modify_owner' });
        }
        if (a.role === 'owner' && role != null && role !== 'owner' && await esTitularDe(pool, a.user_id, a.scope_type, a.scope_id)) {
            return res.status(409).json({ ok: false, error: 'titular_pasa_primero' });
        }
        if (role === 'owner' && a.role !== 'owner' && callerRole !== 'owner') {
            return res.status(403).json({ ok: false, error: 'only_owner_assigns_owner' });
        }
        // Ajustes de un admin: Dueño o Administración completa; de un staff, también cualquier admin.
        const rolParaAjustes = role != null ? role : a.role;
        if (tocaAjustes && rolParaAjustes !== 'staff' && !puedeRoles) {
            return res.status(403).json({ ok: false, error: 'only_owner_assigns_roles' });
        }
        // Administración completa puede gestionar a cualquier integrante (no dueño) del negocio.
        // Un admin con rol a medida puede gestionar Staff y a quienes él creó (BIGINT viene como string).
        const mismoCreador = a.granted_by_user_id != null && Number(a.granted_by_user_id) === Number(uid);
        if (callerRole === 'admin' && !puedeRoles && a.role !== 'staff' && !mismoCreador) {
            return res.status(403).json({ ok: false, error: 'forbidden' });
        }

        // Sector (Vista Operación) — solo tiene sentido para Staff dentro de un
        // negocio puntual, mismo criterio de validación que createInvitation.
        const finalRole = role != null ? role : a.role;
        if (finalRole === 'owner' && tocaRolMedida && customRoleId != null) {
            return res.status(400).json({ ok: false, error: 'invalid_custom_role' });
        }
        if (sectorIds !== undefined && sectorIds.length) {
            if (finalRole !== 'staff' || a.scope_type !== 'business') {
                return res.status(400).json({ ok: false, error: 'sector_requires_staff_business' });
            }
            const { rows: secRows } = await pool.query(
                `SELECT id FROM sectores WHERE id = ANY($1::int[]) AND business_id = $2`,
                [sectorIds, a.scope_id]
            );
            const validSectorIds = new Set(secRows.map((r) => Number(r.id)));
            if (sectorIds.some((id) => !validSectorIds.has(id))) {
                return res.status(400).json({ ok: false, error: 'invalid_sector' });
            }
        }

        // Roles a medida de Administración: Dueño o Administración completa. Subroles de Staff: también cualquier admin.
        if (tocaRolMedida && !puedeRoles && finalRole !== 'staff') {
            return res.status(403).json({ ok: false, error: 'only_owner_assigns_roles' });
        }
        // Un admin con rol a medida no puede ascender a Administración completa a alguien que tiene rol a medida.
        if (!tocaRolMedida && !puedeRoles && a.custom_role_id && role != null && role !== a.role) {
            return res.status(403).json({ ok: false, error: 'only_owner_assigns_roles' });
        }
        if (tocaRolMedida && customRoleId != null) {
            if (!['admin', 'staff'].includes(finalRole)) {
                return res.status(400).json({ ok: false, error: 'custom_role_requires_admin' });
            }
            const { rows: rr } = await pool.query(
                `SELECT cr.id, cr.base_role FROM app_custom_roles cr
                  WHERE cr.id = $1 AND cr.deleted_at IS NULL AND NOT cr.es_administracion
                    AND (
                      (cr.organization_id IS NOT NULL AND cr.organization_id = CASE WHEN $2 = 'organization' THEN $3::bigint
                         ELSE (SELECT organization_id FROM app_businesses WHERE id = $3::bigint) END)
                      OR (cr.business_id IS NOT NULL AND $2 = 'business' AND cr.business_id = $3::bigint)
                    )`,
                [customRoleId, a.scope_type, a.scope_id]
            );
            if (!rr.length || (rr[0].base_role || 'admin') !== finalRole) return res.status(400).json({ ok: false, error: 'invalid_custom_role' });
        }

        await client.query('BEGIN');

        const sets = [];
        const params = [];
        let i = 1;
        const esPropio = Number(a.user_id) === Number(uid);
        if (alias != null) {
            // Si el usuario edita SU PROPIO alias → self_alias (permanente, no lo pisa el owner).
            // Si un manager edita a OTRO miembro → alias (el sugerido por el owner).
            const col = esPropio ? 'self_alias' : 'alias';
            sets.push(`${col} = $${i++}`);
            params.push(String(alias).trim() || null);
        }
        if (role != null) {
            sets.push(`role = $${i++}`);
            params.push(role);
        }
        if (tocaRolMedida || (role != null && role !== a.role)) {
            // Al cambiar de rol se suelta el rol a medida (salvo que venga uno nuevo de esa base).
            sets.push(`custom_role_id = $${i++}`);
            params.push(tocaRolMedida ? customRoleId : null);
        }
        if (sectorIds !== undefined) {
            sets.push(`sector_ids = $${i++}`);
            params.push(sectorIds.length ? sectorIds : null);
        }
        if (tocaAjustes || (finalRole === 'owner' && a.role !== 'owner')) {
            // El dueño no tiene ajustes: ve todo.
            sets.push(`permissions = $${i++}::jsonb`);
            params.push(JSON.stringify(finalRole === 'owner' ? {} : (ajustes || {})));
        }
        if (tocaSubrol || (role != null && role !== 'staff') || (tocaRolMedida && finalRole === 'staff')) {
            // El subrol solo existe en Staff: al pasar a otro rol se suelta.
            if (subrol && finalRole !== 'staff') {
                await client.query('ROLLBACK');
                return res.status(400).json({ ok: false, error: 'subrol_requires_staff' });
            }
            sets.push(`subrol = $${i++}`);
            params.push(finalRole === 'staff' ? subrol : null);
        }
        sets.push(`updated_at = NOW()`);
        params.push(assignmentId);

        const { rows: updated } = await client.query(
            `UPDATE user_assignments SET ${sets.join(', ')} WHERE id = $${i} RETURNING *`,
            params
        );

        await logAudit(client, {
            userId: uid,
            businessId: a.scope_type === 'business' ? a.scope_id : null,
            organizationId: a.scope_type === 'organization' ? a.scope_id : null,
            entityType: 'team_member',
            entityId: assignmentId,
            action: 'update',
            diff: {
                before: { alias: a.alias, role: a.role, custom_role_id: a.custom_role_id ?? null, subrol: a.subrol ?? null, ajustes: a.permissions ?? {} },
                after: { alias: updated[0].alias, role: updated[0].role, custom_role_id: updated[0].custom_role_id ?? null, subrol: updated[0].subrol ?? null, ajustes: updated[0].permissions ?? {} },
            },
        });

        await client.query('COMMIT');
        if (role != null || tocaRolMedida || tocaSubrol || tocaAjustes) {
            const quien = await nombreDe(a.user_id);
            const antes = ROL_TXT[a.role] || a.role;
            const despues = ROL_TXT[updated[0].role] || updated[0].role;
            const n = cantidadAjustes(updated[0].permissions);
            await avisarEquipo(req, a.scope_type, a.scope_id,
                antes !== despues ? `Rol de ${quien}: ${antes} → ${despues}` : `Acceso de ${quien} modificado${n ? ` (${n} ajuste${n !== 1 ? 's' : ''} propio${n !== 1 ? 's' : ''})` : ''}`,
                { assignment_id: assignmentId, user_id: a.user_id });
        }
        return res.json({ ok: true, assignment: updated[0] });
    } catch (e) {
        try { await client.query('ROLLBACK'); } catch { }
        console.error('[updateAssignment]', e);
        next(e);
    } finally {
        client.release();
    }
};

/* ════════════════════════════════════════════════════════════════════
   DELETE /api/team/assignments/:assignmentId
   Soft-delete: marca revoked_at.
═════════════════════════════════════════════════════════════════════ */
exports.revokeAssignment = async (req, res, next) => {
    const client = await pool.connect();
    try {
        const uid = req.user?.id;
        const assignmentId = Number(req.params.assignmentId);
        if (!assignmentId) return res.status(400).json({ ok: false, error: 'invalid_id' });

        const { rows } = await client.query(
            `SELECT * FROM user_assignments WHERE id = $1 LIMIT 1`,
            [assignmentId]
        );
        if (!rows.length) return res.status(404).json({ ok: false, error: 'not_found' });
        const a = rows[0];

        // A un co-dueño lo puede quitar otro dueño; al titular, nadie (primero pasa la titularidad).
        if (a.role === 'owner' && await esTitularDe(pool, a.user_id, a.scope_type, a.scope_id)) {
            return res.status(403).json({ ok: false, error: 'cannot_revoke_owner' });
        }
        if (Number(a.user_id) === Number(uid)) {
            return res.status(403).json({ ok: false, error: 'cannot_revoke_self' });
        }

        const callerRole = await assertManagerOnScope(uid, a.scope_type, a.scope_id, res);
        if (!callerRole) return;

        const puedeRoles = await puedeGestionarRolesEnAlcance(uid, callerRole, a.scope_type, a.scope_id);
        if (callerRole === 'admin' && !puedeRoles && a.role !== 'staff' && Number(a.granted_by_user_id) !== Number(uid)) {
            return res.status(403).json({ ok: false, error: 'forbidden' });
        }
        if (a.role === 'owner' && callerRole !== 'owner') {
            return res.status(403).json({ ok: false, error: 'cannot_revoke_owner' });
        }

        await client.query('BEGIN');

        await client.query(
            `UPDATE user_assignments SET revoked_at = NOW(), updated_at = NOW() WHERE id = $1`,
            [assignmentId]
        );

        await logAudit(client, {
            userId: uid,
            businessId: a.scope_type === 'business' ? a.scope_id : null,
            organizationId: a.scope_type === 'organization' ? a.scope_id : null,
            entityType: 'team_member',
            entityId: assignmentId,
            action: 'delete',
            diff: { before: { alias: a.alias, role: a.role, user_id: a.user_id } },
        });

        await client.query('COMMIT');
        await avisarEquipo(req, a.scope_type, a.scope_id, `Acceso quitado: ${await nombreDe(a.user_id)} (${ROL_TXT[a.role] || a.role})`,
            { assignment_id: assignmentId, user_id: a.user_id });
        return res.json({ ok: true });
    } catch (e) {
        try { await client.query('ROLLBACK'); } catch { }
        console.error('[revokeAssignment]', e);
        next(e);
    } finally {
        client.release();
    }
};

/* ════════════════════════════════════════════════════════════════════
   POST /api/auth/accept-invitation
   body: { token, email, password }
   Endpoint PÚBLICO: activa la cuenta de un invitado y autoasigna
   active_business_id si tiene un solo negocio accesible.
═════════════════════════════════════════════════════════════════════ */
exports.acceptInvitation = async (req, res, next) => {
    const client = await pool.connect();
    try {
        const { token = '', email = '', password = '', displayName = '' } = req.body || {};
        if (!token || !email || !password) {
            return res.status(400).json({ ok: false, error: 'missing_fields' });
        }
        const displayNameClean = String(displayName || '').trim() || null;
        if (rechazarPasswordDebil(res, password)) return;

        const rawEmail = normEmail(email);
        const tokenHash = crypto.createHash('sha256').update(token).digest('hex');

        await client.query('BEGIN');

        const { rows } = await client.query(
            `SELECT id, name, email, role, invitation_expires_at, account_status,
                    trial_ends_at, subscription_ends_at
         FROM app_users
        WHERE email = $1 AND invitation_token_hash = $2
        LIMIT 1`,
            [rawEmail, tokenHash]
        );
        if (!rows.length) {
            await client.query('ROLLBACK');
            return res.status(400).json({ ok: false, error: 'invalid_token' });
        }

        const user = rows[0];
        if (user.invitation_expires_at && new Date(user.invitation_expires_at) < new Date()) {
            await client.query('ROLLBACK');
            return res.status(400).json({ ok: false, error: 'expired_token' });
        }

        const hash = await bcrypt.hash(password, 10);

        // Resolver active_business_id: primer assignment activo del usuario
        const { rows: firstBiz } = await client.query(
            `
      WITH first_biz AS (
        SELECT ua.scope_id AS biz_id, ua.created_at
          FROM user_assignments ua
         WHERE ua.user_id = $1
           AND ua.scope_type = 'business'
           AND ua.revoked_at IS NULL
         ORDER BY ua.created_at ASC LIMIT 1
      ),
      first_org_biz AS (
        SELECT b.id AS biz_id, b.created_at
          FROM user_assignments ua
          JOIN app_businesses b ON b.organization_id = ua.scope_id
         WHERE ua.user_id = $1
           AND ua.scope_type = 'organization'
           AND ua.revoked_at IS NULL
         ORDER BY b.created_at ASC LIMIT 1
      )
      SELECT biz_id FROM first_biz
      UNION ALL
      SELECT biz_id FROM first_org_biz
      LIMIT 1
      `,
            [user.id]
        );
        const activeBizId = firstBiz[0]?.biz_id || null;

        await client.query(
            `UPDATE app_users
          SET password_hash          = $1,
              account_status         = 'active',
              invitation_token_hash  = NULL,
              invitation_expires_at  = NULL,
              invitation_accepted_at = NOW(),
              active_business_id     = COALESCE($2, active_business_id),
              display_name           = COALESCE($4, display_name)
        WHERE id = $3`,
            [hash, activeBizId, user.id, displayNameClean]
        );

        await client.query('COMMIT');

        // Devolver token + user (mismo shape que /auth/login) para loguear directo:
        // antes solo activaba la cuenta y el frontend tenía que mandar a la persona
        // a una pantalla de login aparte a escribir de nuevo el mail/contraseña
        // que recién acababa de definir acá mismo.
        const jwtToken = signToken({ id: user.id, email: user.email, role: user.role });
        return res.json({
            ok: true,
            active_business_id: activeBizId,
            token: jwtToken,
            user: {
                id: user.id,
                name: user.name,
                display_name: displayNameClean,
                email: user.email,
                active_business_id: activeBizId,
                role: user.role === 'app_admin' ? 'app_admin' : null,
                account_status: 'active',
                trial_ends_at: user.trial_ends_at || null,
                subscription_ends_at: user.subscription_ends_at || null,
            },
        });
    } catch (e) {
        try { await client.query('ROLLBACK'); } catch { }
        console.error('[acceptInvitation]', e);
        next(e);
    } finally {
        client.release();
    }
};

/* ════════════════════════════════════════════════════════════════════
   POST /api/team/titularidad  { businessId, userId, yoQuedo: 'owner'|'admin' }
   Co-dueño (Diego 12/11/2026): la cuenta tiene un solo TITULAR (app_businesses.owner_id).
   Solo el titular la pasa, y solo a alguien que ya es Dueño ahí. Si el negocio es de una
   organización, pasan todos los negocios de la organización de los que es titular.
   El que la deja sigue como Dueño (co-dueño) o pasa a Administración.
═════════════════════════════════════════════════════════════════════ */
exports.pasarTitularidad = async (req, res, next) => {
    const client = await pool.connect();
    try {
        const uid = Number(req.user?.id);
        const businessId = Number(req.body?.businessId);
        const nuevo = Number(req.body?.userId);
        let yoQuedo = req.body?.yoQuedo === 'admin' ? 'admin' : req.body?.yoQuedo === 'soporte' ? 'soporte' : 'owner';
        // 'soporte' (Diego 15/12/2026, alta de un local para un cliente): solo un super usuario.
        // Deja la cuenta sin acceso propio y entra por Soporte Lazarillo (organizations.soporte_activo).
        if (yoQuedo === 'soporte') {
            const { rows: su } = await pool.query(`SELECT es_superusuario FROM app_users WHERE id = $1`, [uid]);
            if (su[0]?.es_superusuario !== true) return res.status(403).json({ ok: false, error: 'solo_superusuario' });
        }
        if (!businessId || !nuevo || nuevo === uid) return res.status(400).json({ ok: false, error: 'invalid_fields' });

        const { rows: biz } = await pool.query(`SELECT id, owner_id, organization_id FROM app_businesses WHERE id = $1`, [businessId]);
        if (!biz.length) return res.status(404).json({ ok: false, error: 'not_found' });
        if (Number(biz[0].owner_id) !== uid) return res.status(403).json({ ok: false, error: 'only_titular' });
        const orgId = biz[0].organization_id ? Number(biz[0].organization_id) : null;

        // Negocios que pasan: los de la organización de los que soy titular (o solo este).
        const { rows: negocios } = await pool.query(
            orgId
                ? `SELECT id FROM app_businesses WHERE organization_id = $1 AND owner_id = $2`
                : `SELECT id FROM app_businesses WHERE id = $1 AND owner_id = $2`,
            [orgId || businessId, uid]
        );
        const ids = negocios.map((r) => Number(r.id));
        // Soporte necesita una organización (por ahí entra el super usuario); sin ella queda como Dueño.
        if (yoQuedo === 'soporte' && !orgId) yoQuedo = 'owner';
        // El nuevo titular tiene que ser Dueño en todos.
        for (const id of ids) {
            const { rows: r } = await pool.query(
                `SELECT 1 FROM user_assignments ua
                  WHERE ua.user_id = $1 AND ua.revoked_at IS NULL AND ua.role = 'owner'
                    AND ((ua.scope_type = 'business' AND ua.scope_id = $2)
                      OR (ua.scope_type = 'organization' AND ua.scope_id = (SELECT organization_id FROM app_businesses WHERE id = $2)))
                  LIMIT 1`, [nuevo, id]);
            if (!r.length) return res.status(409).json({ ok: false, error: 'nuevo_no_es_duenio', businessId: id });
        }

        await client.query('BEGIN');
        await client.query(`UPDATE app_businesses SET owner_id = $1 WHERE id = ANY($2::bigint[])`, [nuevo, ids]);
        // El que la deja queda con una asignación propia (Dueño o Administración) en el mismo alcance.
        const scopeType = orgId ? 'organization' : 'business';
        const scopeId = orgId || businessId;
        const { rows: mia } = await client.query(
            `SELECT id FROM user_assignments WHERE user_id = $1 AND scope_type = $2 AND scope_id = $3 AND revoked_at IS NULL LIMIT 1`,
            [uid, scopeType, scopeId]);
        if (yoQuedo === 'soporte') {
            // Sin acceso propio en la cuenta (el cliente no lo ve en su Equipo) y con soporte prendido.
            await client.query(
                `UPDATE user_assignments SET revoked_at = NOW(), updated_at = NOW()
                  WHERE user_id = $1 AND revoked_at IS NULL
                    AND ((scope_type = 'organization' AND scope_id = $2)
                      OR (scope_type = 'business' AND scope_id = ANY($3::bigint[])))`,
                [uid, orgId, ids]);
            // El acceso viejo (user_businesses) también se va: si no, el local le seguiría figurando como propio.
            await client.query(`DELETE FROM user_businesses WHERE user_id = $1 AND business_id = ANY($2::bigint[])`, [uid, ids]);
            await client.query(`UPDATE organizations SET soporte_activo = true, updated_at = now() WHERE id = $1`, [orgId]);
        } else if (mia.length) {
            await client.query(
                `UPDATE user_assignments SET role = $1, custom_role_id = NULL, subrol = NULL, sector_ids = NULL, permissions = '{}'::jsonb, updated_at = NOW() WHERE id = $2`,
                [yoQuedo, mia[0].id]);
        } else {
            await client.query(
                `INSERT INTO user_assignments (user_id, scope_type, scope_id, role, granted_by_user_id, created_at, updated_at)
                 VALUES ($1, $2, $3, $4, $5, NOW(), NOW())`,
                [uid, scopeType, scopeId, yoQuedo, nuevo]);
        }
        await logAudit(client, {
            userId: uid,
            businessId: orgId ? null : businessId,
            organizationId: orgId,
            entityType: 'team_member',
            entityId: nuevo,
            action: 'update',
            diff: { before: { titular: uid }, after: { titular: nuevo, anterior_queda: yoQuedo } },
            metadata: { tipo: 'titularidad', negocios: ids },
        });
        await client.query('COMMIT');
        await avisarEquipo(req, scopeType, scopeId,
            `Titular de la cuenta: ${await nombreDe(uid)} → ${await nombreDe(nuevo)}`, { negocios: ids, anterior_queda: yoQuedo });
        return res.json({ ok: true, negocios: ids, yoQuedo });
    } catch (e) {
        try { await client.query('ROLLBACK'); } catch { }
        console.error('[pasarTitularidad]', e);
        next(e);
    } finally {
        client.release();
    }
};

/* ════════════════════════════════════════════════════════════════════
   GET /api/team/assignments/:assignmentId/efectivos
   Qué ve hoy esa persona (rol + sus ajustes), para «Crear un rol igual a…» (Diego 14/11/2026).
═════════════════════════════════════════════════════════════════════ */
exports.permisosEfectivos = async (req, res, next) => {
    try {
        const uid = req.user?.id;
        const { rows } = await pool.query(`SELECT * FROM user_assignments WHERE id = $1 AND revoked_at IS NULL`, [Number(req.params.assignmentId)]);
        if (!rows.length) return res.status(404).json({ ok: false, error: 'not_found' });
        const a = rows[0];
        const callerRole = await assertManagerOnScope(uid, a.scope_type, a.scope_id, res);
        if (!callerRole) return;
        let bid = a.scope_type === 'business' ? Number(a.scope_id) : null;
        if (!bid) {
            const { rows: b } = await pool.query(
                `SELECT id FROM app_businesses WHERE organization_id = $1 ORDER BY (id = $2) DESC, id LIMIT 1`,
                [a.scope_id, Number(req.businessId) || 0]);
            bid = b[0]?.id;
        }
        // efectivo = lo que ve hoy (rol + ajustes); base = solo el rol; ajustes = sus excepciones.
        const ajustes = limpiarAjustes(a.permissions);
        if (a.role === 'staff') {
            const sp = bid ? await getStaffPermisos(a.user_id, bid) : null;
            const sb = bid ? await getStaffPermisos(a.user_id, bid, { sinAjustes: true }) : null;
            return res.json({ ok: true, tipo: 'staff', permisos: sp?.permisos || {}, base: { permisos: sb?.permisos || {} }, ajustes });
        }
        if (a.role === 'owner') return res.json({ ok: true, tipo: 'owner' });
        const p = bid ? await getPermisos(a.user_id, bid) : null;
        const pb = bid ? await getPermisos(a.user_id, bid, { sinAjustes: true }) : null;
        return res.json({
            ok: true, tipo: 'admin', secciones: p?.secciones || {}, ocultos: p?.ocultos || [],
            base: { secciones: pb?.secciones || {}, ocultos: pb?.ocultos || [] }, ajustes,
        });
    } catch (e) {
        console.error('[permisosEfectivos]', e);
        next(e);
    }
};
