// services/mcp/mcpOAuthService.js
//
// Conector de IA (MCP) · Etapa 2 (#244): Login OAuth 2.0 / 2.1 estándar de MCP.
// Implementa:
//   - RFC 9728: /.well-known/oauth-protected-resource (y /mcp)
//   - RFC 8414: /.well-known/oauth-authorization-server
//   - RFC 7591: Dynamic Client Registration (POST /mcp/oauth/register)
//   - OAuth 2.1 Authorization Code + PKCE S256 obligatorio (GET /mcp/oauth/authorize + POST /mcp/oauth/token)
//   - Refresh Token con rotación (offline_access, 90 días) y re-verificación en vivo del permiso «Conectar IA»
//   - Revocación RFC 7009 (POST /mcp/oauth/revoke)
'use strict';

const crypto = require('crypto');
const pool = require('../../config/db');
const { listAccessibleBusinesses } = require('../auth/accessControl');
const { avisarAlEquipoSinEsperar } = require('../notificationService');
const {
  TOKEN_PREFIX,
  hashToken,
  prefixDeToken,
  puedeConectarIa,
  resolverContextoNegocio,
  urlPublicaMcp,
} = require('./mcpAuthService');

const ACCESS_TOKEN_TTL_SEC = 3600; // 1 hora
const REFRESH_TOKEN_TTL_DAYS = 90; // 90 días con rotación
const AUTH_CODE_TTL_SEC = 300; // 5 minutos, un solo uso
const SCOPES_SOPORTADOS = ['mcp:read', 'offline_access'];

function baseOriginDe(req) {
  const mcpUrl = urlPublicaMcp(req);
  try {
    return new URL(mcpUrl).origin;
  } catch {
    return 'https://lazarilloapp-backend.onrender.com';
  }
}

function frontendBaseUrl(req) {
  const envFront = String(process.env.MCP_FRONTEND_URL || process.env.FRONTEND_PUBLIC_URL || '').trim();
  if (envFront) return envFront.replace(/\/+$/, '');
  const origin = baseOriginDe(req);
  if (/testing/i.test(origin)) return 'https://lazarillo-frontend-testing.onrender.com';
  if (/localhost|127\.0\.0\.1/i.test(origin)) return 'http://localhost:5173';
  return 'https://lazarillo.com.ar';
}

function esRedirectUriValida(uri) {
  try {
    const u = new URL(String(uri || '').trim());
    if (u.hash) return false;
    if (u.protocol === 'https:') return Boolean(u.hostname);
    if (u.protocol === 'http:') {
      return u.hostname === 'localhost' || u.hostname === '127.0.0.1' || u.hostname === '[::1]';
    }
    return false;
  } catch {
    return false;
  }
}

function inferirClienteDeNombre(clientName = '', redirectUri = '') {
  const txt = `${clientName} ${redirectUri}`.toLowerCase();
  if (txt.includes('claude') || txt.includes('anthropic')) return 'claude';
  if (txt.includes('chatgpt') || txt.includes('openai')) return 'chatgpt';
  if (txt.includes('gemini') || txt.includes('google')) return 'gemini';
  return 'otro';
}

function verificarPkceS256(codeVerifier, codeChallenge) {
  const v = String(codeVerifier || '');
  const c = String(codeChallenge || '');
  if (v.length < 43 || v.length > 128 || !c) return false;
  const esperado = crypto.createHash('sha256').update(v, 'ascii').digest('base64url');
  const bufA = Buffer.from(esperado);
  const bufB = Buffer.from(c);
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function generarAccessTokenOAuth() {
  const raw = `${TOKEN_PREFIX}oa_${crypto.randomBytes(32).toString('base64url')}`;
  return { raw, hash: hashToken(raw), prefix: prefixDeToken(raw) };
}

function generarRefreshTokenOAuth() {
  const raw = `${TOKEN_PREFIX}rf_${crypto.randomBytes(32).toString('base64url')}`;
  return { raw, hash: hashToken(raw) };
}

function metadataRecursoProtegido(req) {
  const resource = urlPublicaMcp(req);
  const origin = baseOriginDe(req);
  const front = frontendBaseUrl(req);
  return {
    resource,
    authorization_servers: [origin],
    bearer_methods_supported: ['header'],
    scopes_supported: SCOPES_SOPORTADOS,
    resource_name: 'Lazarillo (ERP gastronómico)',
    resource_documentation: `${front}/integraciones/conector-ia`,
    policy_uri: `${front}/privacidad`,
  };
}

function metadataServidorOAuth(req) {
  const origin = baseOriginDe(req);
  const front = frontendBaseUrl(req);
  return {
    issuer: origin,
    authorization_endpoint: `${origin}/mcp/oauth/authorize`,
    token_endpoint: `${origin}/mcp/oauth/token`,
    registration_endpoint: `${origin}/mcp/oauth/register`,
    revocation_endpoint: `${origin}/mcp/oauth/revoke`,
    response_types_supported: ['code'],
    response_modes_supported: ['query'],
    grant_types_supported: ['authorization_code', 'refresh_token'],
    code_challenge_methods_supported: ['S256'],
    token_endpoint_auth_methods_supported: ['none', 'client_secret_post'],
    scopes_supported: SCOPES_SOPORTADOS,
    service_documentation: `${front}/integraciones/conector-ia`,
    op_policy_uri: `${front}/privacidad`,
    policy_uri: `${front}/privacidad`,
  };
}

/**
 * RFC 7591 Dynamic Client Registration (Claude / ChatGPT / clientes MCP).
 */
async function registrarClienteOAuth(body = {}, db = pool) {
  const rawUris = Array.isArray(body.redirect_uris) ? body.redirect_uris : [];
  const redirectUris = [...new Set(rawUris.map((u) => String(u || '').trim()).filter(esRedirectUriValida))];
  if (!redirectUris.length) {
    return {
      ok: false,
      status: 400,
      error: 'invalid_redirect_uri',
      error_description: 'Tenés que indicar al menos una redirect_uri HTTPS (o localhost).',
    };
  }

  const clientName = String(body.client_name || 'Cliente MCP').trim().slice(0, 100) || 'Cliente MCP';
  const clientId = `lzmcp_cli_${crypto.randomBytes(16).toString('base64url')}`;
  const grantTypes = ['authorization_code', 'refresh_token'];
  const scope = SCOPES_SOPORTADOS.join(' ');

  await db.query(
    `INSERT INTO mcp_oauth_clients (client_id, client_name, redirect_uris, grant_types, scope)
     VALUES ($1, $2, $3, $4, $5)`,
    [clientId, clientName, redirectUris, grantTypes, scope]
  );

  return {
    ok: true,
    status: 201,
    body: {
      client_id: clientId,
      client_id_issued_at: Math.floor(Date.now() / 1000),
      client_name: clientName,
      redirect_uris: redirectUris,
      grant_types: grantTypes,
      response_types: ['code'],
      token_endpoint_auth_method: 'none',
      scope,
    },
  };
}

async function validarSolicitudAuthorize(query = {}, db = pool) {
  const clientId = String(query.client_id || '').trim();
  const redirectUri = String(query.redirect_uri || '').trim();
  const responseType = String(query.response_type || 'code').trim();
  const codeChallenge = String(query.code_challenge || '').trim();
  const codeChallengeMethod = String(query.code_challenge_method || 'S256').trim();
  const state = String(query.state || '').trim();
  const scope = String(query.scope || 'mcp:read offline_access').trim();

  if (responseType !== 'code') {
    return { ok: false, error: 'unsupported_response_type', message: 'Solo se soporta response_type=code.' };
  }
  if (!clientId) {
    return { ok: false, error: 'invalid_request', message: 'Falta el parámetro client_id.' };
  }
  if (!redirectUri || !esRedirectUriValida(redirectUri)) {
    return { ok: false, error: 'invalid_request', message: 'redirect_uri inválida.' };
  }
  if (!codeChallenge || codeChallengeMethod !== 'S256') {
    return { ok: false, error: 'invalid_request', message: 'PKCE con code_challenge_method=S256 es obligatorio.' };
  }

  const { rows } = await db.query(
    `SELECT client_id, client_name, redirect_uris FROM mcp_oauth_clients WHERE client_id = $1 LIMIT 1`,
    [clientId]
  );
  const cli = rows[0];
  if (!cli) {
    return { ok: false, error: 'invalid_client', message: 'El cliente MCP no está registrado.' };
  }
  if (!Array.isArray(cli.redirect_uris) || !cli.redirect_uris.includes(redirectUri)) {
    return { ok: false, error: 'invalid_redirect_uri', message: 'La redirect_uri no coincide con la registrada para este cliente.' };
  }

  return {
    ok: true,
    client: cli,
    params: { clientId, redirectUri, responseType, codeChallenge, codeChallengeMethod, state, scope },
  };
}

/**
 * Datos para la pantalla de autorización del Frontend (/mcp/autorizar):
 * muestra la app que solicita acceso y los negocios del usuario indicando en cuáles
 * tiene habilitado el permiso «Conectar IA».
 */
async function contextoAutorizacionUsuario(userId, query = {}, db = pool) {
  const val = await validarSolicitudAuthorize(query, db);
  if (!val.ok) return { ok: false, status: 400, error: val.error, message: val.message };

  const accesibles = await listAccessibleBusinesses(userId);
  const bizIds = [...new Set(accesibles.map((a) => Number(a.business_id)).filter(Number.isFinite))];
  if (!bizIds.length) {
    return {
      ok: true,
      client: { client_id: val.client.client_id, nombre: val.client.client_name },
      negocios: [],
    };
  }

  const { rows: bizRows } = await db.query(
    `SELECT id, name, is_active FROM app_businesses WHERE id = ANY($1::bigint[]) ORDER BY LOWER(name) ASC`,
    [bizIds]
  );

  const negocios = [];
  for (const b of bizRows) {
    if (b.is_active === false) continue;
    const bid = Number(b.id);
    const perm = await puedeConectarIa(userId, bid, db);
    if (!perm.role) continue;
    let areas = null;
    if (perm.permitido) {
      const ctxRes = await resolverContextoNegocio(userId, bid, db);
      if (ctxRes.ok) {
        const c = ctxRes.ctx.caps;
        areas = {
          ventas: Boolean(c.canSeeVentas),
          recetas_y_food_cost: Boolean(c.canSeeFoodCost),
          compras: Boolean(c.canSeeCompras),
          gastos_y_resultados: Boolean(c.canSeeResultados),
          rrhh_y_sueldos: Boolean(c.canSeeRrhh),
        };
      }
    }
    negocios.push({
      id: bid,
      nombre: b.name,
      rol: perm.role,
      puede_conectar_ia: perm.permitido,
      areas_habilitadas: areas,
    });
  }

  return {
    ok: true,
    client: {
      client_id: val.client.client_id,
      nombre: val.client.client_name,
      cliente_tipo: inferirClienteDeNombre(val.client.client_name, val.params.redirectUri),
    },
    negocios,
  };
}

/**
 * El usuario aprobó en la UI de Lazarillo: valida permiso «Conectar IA», emite authorization_code
 * de 5 minutos (un solo uso) y devuelve la redirect_url hacia Claude/ChatGPT.
 */
async function aprobarAutorizacionUsuario({ userId, businessId, query = {} }, db = pool) {
  const val = await validarSolicitudAuthorize(query, db);
  if (!val.ok) return { ok: false, status: 400, error: val.error, message: val.message };

  const bid = Number(businessId);
  if (!Number.isInteger(bid) || bid <= 0) {
    return { ok: false, status: 400, error: 'negocio_invalido', message: 'Elegí un negocio válido.' };
  }

  const perm = await puedeConectarIa(userId, bid, db);
  if (!perm.role) {
    return { ok: false, status: 403, error: 'sin_acceso_negocio', message: 'No tenés acceso a ese negocio.' };
  }
  if (!perm.permitido) {
    return {
      ok: false,
      status: 403,
      error: 'sin_permiso_conectar_ia',
      message: 'No tenés el permiso «Conectar IA» activo en ese negocio. Pedile al dueño que lo habilite en Mi equipo.',
    };
  }

  const rawCode = `lzmcp_code_${crypto.randomBytes(32).toString('base64url')}`;
  const codeHash = hashToken(rawCode);
  const expiresAt = new Date(Date.now() + AUTH_CODE_TTL_SEC * 1000);

  await db.query(
    `INSERT INTO mcp_oauth_codes (
       code_hash, client_id, user_id, business_id, redirect_uri, scope,
       code_challenge, code_challenge_method, expires_at
     ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
    [
      codeHash,
      val.params.clientId,
      Number(userId),
      bid,
      val.params.redirectUri,
      val.params.scope,
      val.params.codeChallenge,
      val.params.codeChallengeMethod,
      expiresAt,
    ]
  );

  const destino = new URL(val.params.redirectUri);
  destino.searchParams.set('code', rawCode);
  if (val.params.state) destino.searchParams.set('state', val.params.state);

  return { ok: true, redirect_url: destino.toString() };
}

/**
 * POST /mcp/oauth/token (authorization_code + refresh_token con rotación).
 */
async function intercambiarTokenOAuth(body = {}, db = pool) {
  const grantType = String(body.grant_type || '').trim();

  if (grantType === 'authorization_code') {
    const code = String(body.code || '').trim();
    const clientId = String(body.client_id || '').trim();
    const redirectUri = String(body.redirect_uri || '').trim();
    const codeVerifier = String(body.code_verifier || '').trim();

    if (!code || !clientId || !redirectUri || !codeVerifier) {
      return { ok: false, status: 400, error: 'invalid_request', error_description: 'Faltan parámetros requeridos (code, client_id, redirect_uri, code_verifier).' };
    }

    const codeHash = hashToken(code);
    const { rows } = await db.query(
      `UPDATE mcp_oauth_codes
          SET used_at = NOW()
        WHERE code_hash = $1
          AND client_id = $2
          AND redirect_uri = $3
          AND used_at IS NULL
          AND expires_at > NOW()
      RETURNING user_id, business_id, scope, code_challenge, code_challenge_method`,
      [codeHash, clientId, redirectUri]
    );
    const row = rows[0];
    if (!row) {
      return { ok: false, status: 400, error: 'invalid_grant', error_description: 'El código de autorización es inválido, ya fue usado o expiró.' };
    }
    if (!verificarPkceS256(codeVerifier, row.code_challenge)) {
      return { ok: false, status: 400, error: 'invalid_grant', error_description: 'Verificación PKCE S256 fallida.' };
    }

    const perm = await puedeConectarIa(row.user_id, row.business_id, db);
    if (!perm.permitido) {
      return { ok: false, status: 403, error: 'access_denied', error_description: 'El usuario ya no tiene el permiso «Conectar IA» en este negocio.' };
    }

    const { rows: [cli] } = await db.query(
      `SELECT client_name FROM mcp_oauth_clients WHERE client_id = $1 LIMIT 1`,
      [clientId]
    );
    const { rows: [uInfo] } = await db.query(
      `SELECT COALESCE(NULLIF(display_name, ''), NULLIF(name, ''), split_part(email, '@', 1)) AS nombre
         FROM app_users WHERE id = $1 LIMIT 1`,
      [row.user_id]
    );

    const clienteTipo = inferirClienteDeNombre(cli?.client_name || '', redirectUri);
    const nombreCon = `${cli?.client_name || 'IA'} (${uInfo?.nombre || `Usuario #${row.user_id}`})`.slice(0, 80);
    const access = generarAccessTokenOAuth();
    const refresh = generarRefreshTokenOAuth();
    const accessExp = new Date(Date.now() + ACCESS_TOKEN_TTL_SEC * 1000);
    const refreshExp = new Date(Date.now() + REFRESH_TOKEN_TTL_DAYS * 86400 * 1000);

    const { rows: [creada] } = await db.query(
      `INSERT INTO mcp_conexiones (
         user_id, business_id, nombre, cliente, token_hash, token_prefix,
         created_by, auth_type, oauth_client_id, scope,
         access_expires_at, refresh_token_hash, refresh_expires_at
       ) VALUES ($1, $2, $3, $4, $5, $6, $1, 'oauth', $7, $8, $9, $10, $11)
       RETURNING id`,
      [
        row.user_id,
        row.business_id,
        nombreCon,
        clienteTipo,
        access.hash,
        access.prefix,
        clientId,
        row.scope || 'mcp:read offline_access',
        accessExp,
        refresh.hash,
        refreshExp,
      ]
    );

    avisarAlEquipoSinEsperar({
      businessId: Number(row.business_id),
      actorUserId: Number(row.user_id),
      type: 'mcp_ia_conectada',
      title: `IA conectada (OAuth): ${nombreCon}`,
      message: `${uInfo?.nombre || 'Un integrante'} autorizó ${cli?.client_name || 'una IA'} por OAuth en modo solo lectura.`,
      metadata: { kind: 'mcp_ia_conectada', authType: 'oauth', connectionId: Number(creada.id), userId: Number(row.user_id) },
      incluirActor: true,
    });

    return {
      ok: true,
      status: 200,
      body: {
        access_token: access.raw,
        token_type: 'Bearer',
        expires_in: ACCESS_TOKEN_TTL_SEC,
        refresh_token: refresh.raw,
        scope: row.scope || 'mcp:read offline_access',
      },
    };
  }

  if (grantType === 'refresh_token') {
    const rawRefresh = String(body.refresh_token || '').trim();
    const clientId = String(body.client_id || '').trim();
    if (!rawRefresh) {
      return { ok: false, status: 400, error: 'invalid_request', error_description: 'Falta refresh_token.' };
    }
    const rHash = hashToken(rawRefresh);
    const { rows } = await db.query(
      `SELECT id, user_id, business_id, oauth_client_id, scope, refresh_expires_at
         FROM mcp_conexiones
        WHERE refresh_token_hash = $1 AND revoked_at IS NULL
        LIMIT 1`,
      [rHash]
    );
    const con = rows[0];
    if (!con || (con.refresh_expires_at && new Date(con.refresh_expires_at).getTime() <= Date.now())) {
      return { ok: false, status: 400, error: 'invalid_grant', error_description: 'Refresh token inválido, revocado o expirado.' };
    }
    if (clientId && con.oauth_client_id && clientId !== con.oauth_client_id) {
      return { ok: false, status: 400, error: 'invalid_grant', error_description: 'client_id no coincide con la sesión.' };
    }

    const perm = await puedeConectarIa(con.user_id, con.business_id, db);
    if (!perm.permitido) {
      await db.query(`UPDATE mcp_conexiones SET revoked_at = NOW() WHERE id = $1`, [con.id]).catch(() => {});
      return { ok: false, status: 400, error: 'invalid_grant', error_description: 'El permiso «Conectar IA» fue revocado para este usuario.' };
    }

    const access = generarAccessTokenOAuth();
    const refresh = generarRefreshTokenOAuth();
    const accessExp = new Date(Date.now() + ACCESS_TOKEN_TTL_SEC * 1000);
    const refreshExp = new Date(Date.now() + REFRESH_TOKEN_TTL_DAYS * 86400 * 1000);

    await db.query(
      `UPDATE mcp_conexiones
          SET token_hash = $2,
              token_prefix = $3,
              access_expires_at = $4,
              refresh_token_hash = $5,
              refresh_expires_at = $6,
              last_used_at = NOW()
        WHERE id = $1 AND revoked_at IS NULL`,
      [con.id, access.hash, access.prefix, accessExp, refresh.hash, refreshExp]
    );

    return {
      ok: true,
      status: 200,
      body: {
        access_token: access.raw,
        token_type: 'Bearer',
        expires_in: ACCESS_TOKEN_TTL_SEC,
        refresh_token: refresh.raw,
        scope: con.scope || 'mcp:read offline_access',
      },
    };
  }

  return { ok: false, status: 400, error: 'unsupported_grant_type', error_description: 'Solo se soportan authorization_code y refresh_token.' };
}

/**
 * POST /mcp/oauth/revoke (RFC 7009).
 */
async function revocarTokenOAuth(body = {}, db = pool) {
  const token = String(body.token || '').trim();
  if (!token) return { ok: true };
  const h = hashToken(token);
  const { rows } = await db.query(
    `UPDATE mcp_conexiones
        SET revoked_at = NOW()
      WHERE (token_hash = $1 OR refresh_token_hash = $1)
        AND revoked_at IS NULL
      RETURNING id, business_id, user_id, nombre`,
    [h]
  );
  const rev = rows[0];
  if (rev) {
    avisarAlEquipoSinEsperar({
      businessId: Number(rev.business_id),
      actorUserId: Number(rev.user_id),
      type: 'mcp_ia_desconectada',
      title: `IA desconectada: ${rev.nombre}`,
      message: 'La sesión OAuth fue revocada por el cliente.',
      metadata: { kind: 'mcp_ia_desconectada', connectionId: Number(rev.id), via: 'oauth_revoke' },
      incluirActor: true,
    });
  }
  return { ok: true };
}

module.exports = {
  ACCESS_TOKEN_TTL_SEC,
  REFRESH_TOKEN_TTL_DAYS,
  SCOPES_SOPORTADOS,
  baseOriginDe,
  frontendBaseUrl,
  esRedirectUriValida,
  inferirClienteDeNombre,
  verificarPkceS256,
  metadataRecursoProtegido,
  metadataServidorOAuth,
  registrarClienteOAuth,
  validarSolicitudAuthorize,
  contextoAutorizacionUsuario,
  aprobarAutorizacionUsuario,
  intercambiarTokenOAuth,
  revocarTokenOAuth,
};
