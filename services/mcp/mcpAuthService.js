// services/mcp/mcpAuthService.js
//
// Autenticación, permisos y administración de conexiones del Conector de IA (MCP) · Etapa 1 (#243).
// Reglas de seguridad:
//   - El dueño tiene el permiso «Conectar IA» por defecto; puede dárselo o sacárselo a cualquiera.
//   - Cada token personal se guarda SOLO como hash SHA-256 (nunca texto plano en BD).
//   - En cada consulta MCP se re-verifican acceso al negocio, permiso «Conectar IA», rol efectivo,
//     permisos a medida (permisos.js) y modulos_ocultos (requireFuncion.js): la IA ve exactamente
//     lo mismo que ese usuario ve en la app (sin RRHH → sin sueldos; Staff → sin plata).
//   - Todo alta/baja de conexión o cambio de permiso deja aviso en Notificaciones.
'use strict';

const crypto = require('crypto');
const pool = require('../../config/db');
const { getEffectiveRole, listAccessibleBusinesses } = require('../auth/accessControl');
const { getPermisos, puedeSeccion, estaOculto } = require('../auth/permisos');
const ajustes = require('../ajustesService');
const { todasOcultas } = require('../../middleware/requireFuncion');
const { avisarAlEquipoSinEsperar } = require('../notificationService');

const CLIENTES_VALIDOS = new Set(['claude', 'chatgpt', 'gemini', 'otro']);
const TOKEN_PREFIX = 'lzmcp_';

function normalizarCliente(c) {
  const s = String(c || '').trim().toLowerCase();
  return CLIENTES_VALIDOS.has(s) ? s : 'claude';
}

function hashToken(rawToken) {
  return crypto.createHash('sha256').update(String(rawToken || '')).digest('hex');
}

function prefixDeToken(rawToken) {
  const s = String(rawToken || '');
  if (s.length <= 14) return `${TOKEN_PREFIX}••••`;
  return `${s.slice(0, 10)}…${s.slice(-4)}`;
}

function generarTokenMcp() {
  const raw = `${TOKEN_PREFIX}${crypto.randomBytes(32).toString('base64url')}`;
  return {
    raw,
    hash: hashToken(raw),
    prefix: prefixDeToken(raw),
  };
}

/**
 * Regla del permiso «Conectar IA»:
 *   - Si existe override explícito en mcp_permisos_usuario → manda ese booleano.
 *   - Si no existe override → solo el dueño ('owner') lo tiene habilitado por defecto.
 */
function resolverPermisoConectarIa(role, overrideBool = null) {
  if (!role) return false;
  if (typeof overrideBool === 'boolean') return overrideBool;
  return role === 'owner';
}

/**
 * Calcula qué áreas puede consultar la IA de este usuario en un negocio.
 * Función pura (testeable sin BD).
 */
function construirCapacidades({ role, permisos = null, modulosOcultos = [] }) {
  const isOwner = role === 'owner';
  const isStaff = role === 'staff';
  const ocultos = Array.isArray(modulosOcultos) ? modulosOcultos : [];
  const visible = (modId) => !todasOcultas(ocultos, [modId]);

  const canSeeMoney = !isStaff;
  const canSeeRecetas = visible('recetas') && (isOwner || isStaff || puedeSeccion(permisos, 'recetas'));
  const canSeeFoodCost = canSeeMoney && canSeeRecetas;
  const canSeeVentas = canSeeMoney && (
    isOwner || (
      !estaOculto(permisos, 'tarjeta.ventas')
      && (puedeSeccion(permisos, 'resultados') || puedeSeccion(permisos, 'recetas'))
    )
  );
  const canSeeCompras = canSeeMoney && visible('compras') && (
    isOwner || puedeSeccion(permisos, 'recetas') || puedeSeccion(permisos, 'carga')
  );
  const canSeeResultados = canSeeMoney && visible('resultados') && (
    isOwner || (puedeSeccion(permisos, 'resultados') && !estaOculto(permisos, 'tab.resultados'))
  );
  const canSeeRrhh = canSeeMoney && visible('rrhh') && (
    isOwner || puedeSeccion(permisos, 'rrhh')
  );

  return {
    isOwner,
    isStaff,
    canSeeMoney,
    canSeeVentas,
    canSeeRecetas,
    canSeeFoodCost,
    canSeeCompras,
    canSeeResultados,
    canSeeRrhh,
  };
}

function urlPublicaMcp(req = null) {
  const envUrl = String(process.env.MCP_PUBLIC_URL || '').trim();
  if (envUrl) return envUrl.replace(/\/+$/, '');
  if (req && typeof req.get === 'function') {
    const proto = String(req.get('x-forwarded-proto') || req.protocol || 'https').split(',')[0].trim();
    const host = String(req.get('x-forwarded-host') || req.get('host') || '').split(',')[0].trim();
    if (host) return `${proto}://${host}/mcp`;
  }
  return 'https://lazarilloapp-backend.onrender.com/mcp';
}

async function nombreUsuario(userId, db = pool) {
  const { rows } = await db.query(
    `SELECT COALESCE(NULLIF(display_name, ''), NULLIF(name, ''), split_part(email, '@', 1)) AS nombre, email
       FROM app_users WHERE id = $1 LIMIT 1`,
    [userId]
  );
  return rows[0] || { nombre: `Usuario #${userId}`, email: null };
}

async function puedeConectarIa(userId, businessId, db = pool) {
  const uid = Number(userId);
  const bid = Number(businessId);
  if (!Number.isFinite(uid) || !Number.isFinite(bid)) return { permitido: false, role: null, explicito: null };
  const role = await getEffectiveRole(uid, bid);
  if (!role) return { permitido: false, role: null, explicito: null };

  const { rows } = await db.query(
    `SELECT habilitado FROM mcp_permisos_usuario WHERE business_id = $1 AND user_id = $2 LIMIT 1`,
    [bid, uid]
  ).catch(() => ({ rows: [] }));

  const explicito = rows.length ? Boolean(rows[0].habilitado) : null;
  const permitido = resolverPermisoConectarIa(role, explicito);
  return { permitido, role, explicito };
}

async function resolverContextoNegocio(userId, businessId, db = pool) {
  const uid = Number(userId);
  const bid = Number(businessId);
  const perm = await puedeConectarIa(uid, bid, db);
  if (!perm.role) return { ok: false, error: 'sin_acceso_negocio', message: 'No tenés acceso a ese negocio.' };
  if (!perm.permitido) {
    return {
      ok: false,
      error: 'sin_permiso_conectar_ia',
      message: 'No tenés habilitado el permiso «Conectar IA» en este negocio. Pedile al dueño que te lo habilite en Mi equipo.',
    };
  }

  const { rows: [biz] } = await db.query(
    `SELECT id, name, organization_id, created_from, is_active
       FROM app_businesses WHERE id = $1 LIMIT 1`,
    [bid]
  );
  if (!biz) return { ok: false, error: 'negocio_no_encontrado', message: 'Negocio no encontrado.' };

  const [permisos, ef] = await Promise.all([
    getPermisos(uid, bid),
    ajustes.efectivos(uid, bid).catch(() => ({})),
  ]);
  const modulosOcultos = Array.isArray(ef?.modulos_ocultos) ? ef.modulos_ocultos : [];
  const caps = construirCapacidades({ role: perm.role, permisos, modulosOcultos });

  return {
    ok: true,
    ctx: {
      userId: uid,
      businessId: Number(biz.id),
      businessName: biz.name,
      organizationId: biz.organization_id ? Number(biz.organization_id) : null,
      createdFrom: biz.created_from || null,
      role: perm.role,
      permisos,
      modulosOcultos,
      caps,
    },
  };
}

/**
 * Autentica un token Bearer `lzmcp_...` para el servidor MCP.
 * Re-valida en vivo que el usuario siga teniendo acceso y permiso «Conectar IA».
 */
async function autenticarTokenMcp(rawToken, db = pool) {
  const t = String(rawToken || '').trim();
  if (!t || !t.startsWith(TOKEN_PREFIX) || t.length < 24) {
    return { ok: false, error: 'token_invalido', message: 'Token de Conector de IA inválido.' };
  }
  const hash = hashToken(t);
  const { rows } = await db.query(
    `SELECT c.id, c.user_id, c.business_id, c.nombre, c.cliente, c.token_prefix,
            c.created_at, c.last_used_at, c.auth_type, c.access_expires_at,
            u.is_active AS user_active,
            COALESCE(NULLIF(u.display_name, ''), NULLIF(u.name, ''), split_part(u.email, '@', 1)) AS user_name,
            u.email AS user_email
       FROM mcp_conexiones c
       JOIN app_users u ON u.id = c.user_id
      WHERE c.token_hash = $1 AND c.revoked_at IS NULL
      LIMIT 1`,
    [hash]
  );
  const row = rows[0];
  if (!row) {
    return { ok: false, error: 'token_revocado_o_inexistente', message: 'La conexión de IA no existe o fue desconectada.' };
  }
  if (row.access_expires_at && new Date(row.access_expires_at).getTime() <= Date.now()) {
    return { ok: false, error: 'token_expirado', message: 'El token de acceso expiró. Renovalo con refresh_token.' };
  }
  if (row.user_active === false) {
    return { ok: false, error: 'usuario_inactivo', message: 'El usuario está inactivo.' };
  }

  const resCtx = await resolverContextoNegocio(row.user_id, row.business_id, db);
  if (!resCtx.ok) return resCtx;

  // Actualizar último uso en segundo plano (sin frenar la respuesta).
  db.query(`UPDATE mcp_conexiones SET last_used_at = NOW() WHERE id = $1`, [row.id]).catch(() => {});

  return {
    ok: true,
    conexion: {
      id: Number(row.id),
      nombre: row.nombre,
      cliente: row.cliente,
      token_prefix: row.token_prefix,
      user_name: row.user_name,
      user_email: row.user_email,
    },
    ctx: {
      ...resCtx.ctx,
      userName: row.user_name,
      userEmail: row.user_email,
      connectionId: Number(row.id),
      connectionName: row.nombre,
    },
  };
}

/**
 * Lista todos los negocios en los que el usuario tiene permiso «Conectar IA» activo.
 */
async function listarNegociosAutorizadosMcp(userId, db = pool) {
  const accesibles = await listAccessibleBusinesses(userId);
  if (!accesibles.length) return [];

  const bizIds = [...new Set(accesibles.map((a) => Number(a.business_id)).filter(Number.isFinite))];
  const { rows: bizRows } = await db.query(
    `SELECT id, name, organization_id, is_active FROM app_businesses WHERE id = ANY($1::bigint[]) ORDER BY id ASC`,
    [bizIds]
  );
  const { rows: ovRows } = await db.query(
    `SELECT business_id, habilitado FROM mcp_permisos_usuario WHERE user_id = $1 AND business_id = ANY($2::bigint[])`,
    [userId, bizIds]
  ).catch(() => ({ rows: [] }));
  const ovMap = new Map(ovRows.map((r) => [Number(r.business_id), Boolean(r.habilitado)]));

  const rolePorBiz = new Map();
  const LEVEL = { owner: 3, admin: 2, staff: 1 };
  for (const a of accesibles) {
    const id = Number(a.business_id);
    const prev = rolePorBiz.get(id);
    if (!prev || (LEVEL[a.role] || 0) > (LEVEL[prev] || 0)) rolePorBiz.set(id, a.role);
  }

  const out = [];
  for (const b of bizRows) {
    if (b.is_active === false) continue;
    const bid = Number(b.id);
    const role = rolePorBiz.get(bid);
    const ov = ovMap.has(bid) ? ovMap.get(bid) : null;
    if (!resolverPermisoConectarIa(role, ov)) continue;
    out.push({ id: bid, nombre: b.name, organization_id: b.organization_id ? Number(b.organization_id) : null, role });
  }
  return out;
}

/**
 * Lista los integrantes del negocio con su estado de permiso «Conectar IA» (para Mi equipo).
 */
async function listarIntegrantesMcp(businessId, db = pool) {
  const bid = Number(businessId);
  const { rows: [biz] } = await db.query(
    `SELECT id, owner_id, organization_id FROM app_businesses WHERE id = $1 LIMIT 1`,
    [bid]
  );
  if (!biz) return [];

  const { rows: personas } = await db.query(
    `WITH raw_members AS (
       SELECT b.owner_id AS user_id, 'owner'::text AS role, TRUE AS es_titular
         FROM app_businesses b WHERE b.id = $1 AND b.owner_id IS NOT NULL
       UNION ALL
       SELECT ua.user_id, ua.role, FALSE AS es_titular
         FROM user_assignments ua
        WHERE ua.revoked_at IS NULL
          AND ((ua.scope_type = 'business' AND ua.scope_id = $1)
            OR ($2::bigint IS NOT NULL AND ua.scope_type = 'organization' AND ua.scope_id = $2))
     ),
     ranked AS (
       SELECT user_id,
              BOOL_OR(es_titular) AS es_titular,
              CASE MAX(CASE role WHEN 'owner' THEN 3 WHEN 'admin' THEN 2 ELSE 1 END)
                WHEN 3 THEN 'owner'
                WHEN 2 THEN 'admin'
                ELSE 'staff'
              END AS role
         FROM raw_members
        GROUP BY user_id
     )
     SELECT r.user_id, r.role, r.es_titular,
            COALESCE(NULLIF(u.display_name, ''), NULLIF(u.name, ''), split_part(u.email, '@', 1)) AS nombre,
            u.email,
            p.habilitado AS permiso_explicito,
            (SELECT COUNT(*)::int FROM mcp_conexiones c
              WHERE c.business_id = $1 AND c.user_id = r.user_id AND c.revoked_at IS NULL) AS conexiones_activas
       FROM ranked r
       JOIN app_users u ON u.id = r.user_id AND u.is_active IS NOT FALSE
       LEFT JOIN mcp_permisos_usuario p ON p.business_id = $1 AND p.user_id = r.user_id
      ORDER BY r.es_titular DESC,
               CASE r.role WHEN 'owner' THEN 1 WHEN 'admin' THEN 2 ELSE 3 END,
               LOWER(COALESCE(u.display_name, u.name, u.email))`,
    [bid, biz.organization_id || null]
  );

  return personas.map((p) => {
    const explicito = p.permiso_explicito == null ? null : Boolean(p.permiso_explicito);
    return {
      user_id: Number(p.user_id),
      nombre: p.nombre,
      email: p.email,
      role: p.role,
      es_titular: Boolean(p.es_titular),
      permiso_explicito: explicito,
      puede_conectar_ia: resolverPermisoConectarIa(p.role, explicito),
      conexiones_activas: Number(p.conexiones_activas) || 0,
    };
  });
}

async function listarConexionesNegocio(businessId, { viewerUserId, verTodas = false } = {}, db = pool) {
  const bid = Number(businessId);
  const filtroUsuario = verTodas ? '' : 'AND c.user_id = $2';
  const params = verTodas ? [bid] : [bid, Number(viewerUserId)];
  const { rows } = await db.query(
    `SELECT c.id, c.user_id, c.business_id, c.nombre, c.cliente, c.token_prefix,
            COALESCE(c.auth_type, 'token') AS auth_type,
            c.created_at, c.last_used_at, c.revoked_at,
            COALESCE(NULLIF(u.display_name, ''), NULLIF(u.name, ''), split_part(u.email, '@', 1)) AS usuario_nombre,
            u.email AS usuario_email
       FROM mcp_conexiones c
       JOIN app_users u ON u.id = c.user_id
      WHERE c.business_id = $1 AND c.revoked_at IS NULL ${filtroUsuario}
      ORDER BY c.created_at DESC`,
    params
  );
  return rows.map((r) => ({
    id: Number(r.id),
    user_id: Number(r.user_id),
    business_id: Number(r.business_id),
    nombre: r.nombre,
    cliente: r.cliente,
    auth_type: r.auth_type || 'token',
    token_prefix: r.token_prefix,
    usuario_nombre: r.usuario_nombre,
    usuario_email: r.usuario_email,
    created_at: r.created_at,
    last_used_at: r.last_used_at,
  }));
}

async function crearConexionMcp({ userId, businessId, nombre, cliente = 'claude', actorUserId = userId }, db = pool) {
  const uid = Number(userId);
  const bid = Number(businessId);
  const perm = await puedeConectarIa(uid, bid, db);
  if (!perm.permitido) {
    return {
      ok: false,
      status: 403,
      error: 'sin_permiso_conectar_ia',
      message: 'No tenés permiso «Conectar IA» en este negocio. Pedile al dueño que lo active en Mi equipo.',
    };
  }

  const cli = normalizarCliente(cliente);
  const uInfo = await nombreUsuario(uid, db);
  const etiquetaCliente = cli === 'claude' ? 'Claude' : cli === 'chatgpt' ? 'ChatGPT' : cli === 'gemini' ? 'Gemini' : 'IA';
  const nombreLimpio = String(nombre || '').trim().slice(0, 80) || `${etiquetaCliente} de ${uInfo.nombre}`;
  const tok = generarTokenMcp();

  const { rows: [creada] } = await db.query(
    `INSERT INTO mcp_conexiones (user_id, business_id, nombre, cliente, token_hash, token_prefix, created_by)
     VALUES ($1, $2, $3, $4, $5, $6, $7)
     RETURNING id, user_id, business_id, nombre, cliente, token_prefix, created_at, last_used_at`,
    [uid, bid, nombreLimpio, cli, tok.hash, tok.prefix, actorUserId || uid]
  );

  avisarAlEquipoSinEsperar({
    businessId: bid,
    actorUserId: actorUserId || uid,
    type: 'mcp_ia_conectada',
    title: `IA conectada: ${nombreLimpio}`,
    message: `${uInfo.nombre} conectó ${etiquetaCliente} en modo solo lectura (${tok.prefix}).`,
    metadata: { kind: 'mcp_ia_conectada', connectionId: Number(creada.id), userId: uid, cliente: cli },
    incluirActor: true,
  });

  return {
    ok: true,
    conexion: {
      ...creada,
      id: Number(creada.id),
      user_id: Number(creada.user_id),
      business_id: Number(creada.business_id),
      usuario_nombre: uInfo.nombre,
      usuario_email: uInfo.email,
    },
    token: tok.raw,
  };
}

async function revocarConexionMcp({ connectionId, businessId, actorUserId, actorRole }, db = pool) {
  const cid = Number(connectionId);
  const bid = Number(businessId);
  const { rows: [con] } = await db.query(
    `SELECT c.id, c.user_id, c.business_id, c.nombre, c.cliente, c.token_prefix,
            COALESCE(NULLIF(u.display_name, ''), NULLIF(u.name, ''), split_part(u.email, '@', 1)) AS usuario_nombre
       FROM mcp_conexiones c
       JOIN app_users u ON u.id = c.user_id
      WHERE c.id = $1 AND c.business_id = $2 AND c.revoked_at IS NULL
      LIMIT 1`,
    [cid, bid]
  );
  if (!con) return { ok: false, status: 404, error: 'conexion_no_encontrada', message: 'Conexión no encontrada o ya desconectada.' };

  const esPropia = Number(con.user_id) === Number(actorUserId);
  if (!esPropia && actorRole !== 'owner') {
    return { ok: false, status: 403, error: 'solo_dueno', message: 'Solo el dueño puede desconectar la IA de otro usuario.' };
  }

  await db.query(
    `UPDATE mcp_conexiones SET revoked_at = NOW(), revoked_by = $2 WHERE id = $1`,
    [cid, actorUserId]
  );

  avisarAlEquipoSinEsperar({
    businessId: bid,
    actorUserId,
    type: 'mcp_ia_desconectada',
    title: `IA desconectada: ${con.nombre}`,
    message: `Se revocó el acceso de ${con.usuario_nombre} (${con.token_prefix}).`,
    metadata: { kind: 'mcp_ia_desconectada', connectionId: cid, userId: Number(con.user_id) },
    incluirActor: true,
  });

  return { ok: true, id: cid };
}

async function cambiarPermisoConectarIa({ businessId, targetUserId, habilitado, actorUserId }, db = pool) {
  const bid = Number(businessId);
  const tid = Number(targetUserId);
  const actorRole = await getEffectiveRole(actorUserId, bid);
  if (actorRole !== 'owner') {
    return { ok: false, status: 403, error: 'solo_dueno', message: 'Solo el dueño puede otorgar o quitar el permiso «Conectar IA».' };
  }
  const targetRole = await getEffectiveRole(tid, bid);
  if (!targetRole) {
    return { ok: false, status: 404, error: 'usuario_no_en_negocio', message: 'Ese usuario no pertenece a este negocio.' };
  }

  const val = Boolean(habilitado);
  await db.query(
    `INSERT INTO mcp_permisos_usuario (business_id, user_id, habilitado, updated_by, updated_at)
     VALUES ($1, $2, $3, $4, NOW())
     ON CONFLICT (business_id, user_id) DO UPDATE SET
       habilitado = EXCLUDED.habilitado,
       updated_by = EXCLUDED.updated_by,
       updated_at = NOW()`,
    [bid, tid, val, actorUserId]
  );

  let revocadas = 0;
  if (!val) {
    const r = await db.query(
      `UPDATE mcp_conexiones
          SET revoked_at = NOW(), revoked_by = $3
        WHERE business_id = $1 AND user_id = $2 AND revoked_at IS NULL`,
      [bid, tid, actorUserId]
    );
    revocadas = r.rowCount || 0;
  }

  const uTarget = await nombreUsuario(tid, db);
  avisarAlEquipoSinEsperar({
    businessId: bid,
    actorUserId,
    type: 'mcp_permiso_ia',
    title: val ? `Permiso Conectar IA activado: ${uTarget.nombre}` : `Permiso Conectar IA quitado: ${uTarget.nombre}`,
    message: val
      ? `${uTarget.nombre} ahora puede conectar su IA en modo solo lectura.`
      : `${uTarget.nombre} ya no puede conectar su IA${revocadas ? ` (se desconectaron ${revocadas} sesión/es activas)` : ''}.`,
    metadata: { kind: 'mcp_permiso_ia', targetUserId: tid, habilitado: val, revocadas },
    incluirActor: true,
  });

  return { ok: true, user_id: tid, puede_conectar_ia: val, conexiones_revocadas: revocadas };
}

module.exports = {
  CLIENTES_VALIDOS,
  TOKEN_PREFIX,
  normalizarCliente,
  hashToken,
  prefixDeToken,
  generarTokenMcp,
  resolverPermisoConectarIa,
  construirCapacidades,
  urlPublicaMcp,
  puedeConectarIa,
  resolverContextoNegocio,
  autenticarTokenMcp,
  listarNegociosAutorizadosMcp,
  listarIntegrantesMcp,
  listarConexionesNegocio,
  crearConexionMcp,
  revocarConexionMcp,
  cambiarPermisoConectarIa,
};
