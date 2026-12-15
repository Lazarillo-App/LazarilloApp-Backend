// services/ia/iaCuotasService.js
//
// Gestión de configuración IA (Google Gemini BYOK), jerarquía Organización -> Negocio -> Sucursal,
// vista previa gratuita limitada y control de topes diarios anti-mal-uso en servidor.
'use strict';

const pool = require('../../config/db');
const { encryptSecret, decryptSecretCompat } = require('../../utils/cryptoField');
const gemini = require('./geminiProvider');

const TZ = 'America/Argentina/Buenos_Aires';
const PREVIEW_LIMITE_POR_FUNCION = 2;

const FUNCIONES = Object.freeze({
  web_precios: {
    id: 'web_precios',
    nombre: 'Búsqueda web de precios',
    campoTope: 'tope_web_dia',
    unidad: 'búsquedas',
  },
  mejorar_imagen: {
    id: 'mejorar_imagen',
    nombre: 'Mejorar fotos de recetas',
    campoTope: 'tope_imagenes_dia',
    unidad: 'fotos',
  },
  leer_factura: {
    id: 'leer_factura',
    nombre: 'Leer facturas por foto',
    campoTope: 'tope_facturas_dia',
    unidad: 'facturas',
  },
});

// Perfiles orientativos para que el dueño no tenga que calcular tokens a mano.
const PERFILES = Object.freeze({
  basico: {
    id: 'basico',
    nombre: 'Básico (~USD 5/mes)',
    descripcion: 'Ideal para 1 local: protege el presupuesto mensual sin frenar la operación diaria.',
    presupuesto_mensual_usd: 5,
    tope_tokens_dia: 150000,
    tope_web_dia: 15,
    tope_imagenes_dia: 3,
    tope_facturas_dia: 15,
  },
  estandar: {
    id: 'estandar',
    nombre: 'Estándar (~USD 10/mes)',
    descripcion: 'Para negocios con más movimiento diario de compras, facturas y fotos.',
    presupuesto_mensual_usd: 10,
    tope_tokens_dia: 350000,
    tope_web_dia: 35,
    tope_imagenes_dia: 6,
    tope_facturas_dia: 35,
  },
  intensivo: {
    id: 'intensivo',
    nombre: 'Intensivo (~USD 20/mes)',
    descripcion: 'Para varios locales o carga fuerte de carta y comprobantes.',
    presupuesto_mensual_usd: 20,
    tope_tokens_dia: 800000,
    tope_web_dia: 80,
    tope_imagenes_dia: 15,
    tope_facturas_dia: 80,
  },
  personalizado: {
    id: 'personalizado',
    nombre: 'Personalizado',
    descripcion: 'Elegís a mano el tope diario de tokens y de cada herramienta.',
    presupuesto_mensual_usd: 5,
    tope_tokens_dia: 150000,
    tope_web_dia: 15,
    tope_imagenes_dia: 3,
    tope_facturas_dia: 15,
  },
});

function hoyAr() {
  return new Intl.DateTimeFormat('en-CA', { timeZone: TZ }).format(new Date());
}

function primerDiaMesAr(fechaIso = hoyAr()) {
  return `${String(fechaIso).slice(0, 7)}-01`;
}

function acotarEntero(val, fallback, min, max) {
  if (val === null || val === undefined || val === '') return fallback;
  const n = Math.round(Number(val));
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, n));
}

function acotarEnteroNullable(val, min, max) {
  if (val === null || val === undefined || val === '') return null;
  const n = Math.round(Number(val));
  if (!Number.isFinite(n)) return null;
  return Math.max(min, Math.min(max, n));
}

function acotarDecimal(val, fallback, min, max) {
  if (val === null || val === undefined || val === '') return fallback;
  const n = Number(val);
  if (!Number.isFinite(n)) return fallback;
  return Math.round(Math.max(min, Math.min(max, n)) * 100) / 100;
}

function sanearLimites(input = {}, base = PERFILES.basico) {
  const perfilId = PERFILES[input.perfil] ? input.perfil : (base.perfil || 'basico');
  const preset = PERFILES[perfilId] || PERFILES.basico;
  if (perfilId !== 'personalizado' && input.usarPreset !== false && !input.personalizarCampos) {
    return {
      perfil: perfilId,
      presupuesto_mensual_usd: preset.presupuesto_mensual_usd,
      tope_tokens_dia: preset.tope_tokens_dia,
      tope_web_dia: preset.tope_web_dia,
      tope_imagenes_dia: preset.tope_imagenes_dia,
      tope_facturas_dia: preset.tope_facturas_dia,
    };
  }
  return {
    perfil: perfilId,
    presupuesto_mensual_usd: acotarDecimal(input.presupuesto_mensual_usd, base.presupuesto_mensual_usd ?? preset.presupuesto_mensual_usd, 1, 500),
    tope_tokens_dia: acotarEntero(input.tope_tokens_dia, base.tope_tokens_dia ?? preset.tope_tokens_dia, 5000, 10000000),
    tope_web_dia: acotarEntero(input.tope_web_dia, base.tope_web_dia ?? preset.tope_web_dia, 0, 500),
    tope_imagenes_dia: acotarEntero(input.tope_imagenes_dia, base.tope_imagenes_dia ?? preset.tope_imagenes_dia, 0, 200),
    tope_facturas_dia: acotarEntero(input.tope_facturas_dia, base.tope_facturas_dia ?? preset.tope_facturas_dia, 0, 500),
  };
}

function ultimos4(apiKey) {
  const s = String(apiKey || '').trim();
  if (s.length <= 4) return s ? '••••' : null;
  return s.slice(-4);
}

function previewKeyServidor() {
  const k = String(process.env.GEMINI_PREVIEW_API_KEY || '').trim();
  return k || null;
}

// GEMINI_PREVIEW_OFF="mejorar_imagen,web_precios" apaga la vista previa de esas funciones
// (Diego 15/12/2026: mientras la clave de Lazarillo esté en el plan gratis de Google, solo
// Leer factura; las demás se muestran como agotadas, no con error).
function previewApagadaPorConfig(funcion) {
  return String(process.env.GEMINI_PREVIEW_OFF || '').split(',').map((x) => x.trim()).filter(Boolean).includes(funcion);
}

function previewHabilitadoParaFuncion(funcion) {
  if (!previewKeyServidor()) return false;
  if (previewApagadaPorConfig(funcion)) return false;
  if (funcion === 'mejorar_imagen') {
    const v = String(process.env.GEMINI_PREVIEW_IMAGENES || '').trim().toLowerCase();
    return v === 'true' || v === '1' || v === 'yes';
  }
  return true;
}

function normalizarBranchId(branchId) {
  if (branchId === null || branchId === undefined || branchId === '' || branchId === 'principal' || Number(branchId) === 0) {
    return null;
  }
  const n = Number(branchId);
  return Number.isInteger(n) && n > 0 ? n : null;
}

function branchKeyDe(branchId) {
  const b = normalizarBranchId(branchId);
  return b == null ? 0 : b;
}

function resolverConfigEfectiva({ orgCfg, bizCfg }) {
  const base = bizCfg || orgCfg || null;
  const bizTieneClave = Boolean(bizCfg?.api_key_enc);
  const orgTieneClave = Boolean(orgCfg?.api_key_enc);
  const origenClave = bizTieneClave ? 'negocio' : (orgTieneClave ? 'organizacion' : 'ninguna');
  const apiKeyEnc = bizTieneClave ? bizCfg.api_key_enc : (orgTieneClave ? orgCfg.api_key_enc : null);
  const apiKeyUlt4 = bizTieneClave ? bizCfg.api_key_ult4 : (orgTieneClave ? orgCfg.api_key_ult4 : null);

  // Activa: si existe config del negocio manda su flag; si no, la de la organización.
  const activa = base ? Boolean(base.activa) : true;
  const perfil = base?.perfil && PERFILES[base.perfil] ? base.perfil : 'basico';
  const preset = PERFILES[perfil];

  return {
    provider: base?.provider || 'gemini',
    activa,
    origenClave,
    tieneClavePropia: origenClave !== 'ninguna',
    apiKeyEnc,
    apiKeyUlt4,
    perfil,
    presupuesto_mensual_usd: Number(base?.presupuesto_mensual_usd ?? preset.presupuesto_mensual_usd),
    tope_tokens_dia: Number(base?.tope_tokens_dia ?? preset.tope_tokens_dia),
    tope_web_dia: Number(base?.tope_web_dia ?? preset.tope_web_dia),
    tope_imagenes_dia: Number(base?.tope_imagenes_dia ?? preset.tope_imagenes_dia),
    tope_facturas_dia: Number(base?.tope_facturas_dia ?? preset.tope_facturas_dia),
    modelo_texto: (!base?.modelo_texto || base.modelo_texto === 'gemini-2.5-flash')
      ? gemini.MODELO_TEXTO_DEFAULT
      : base.modelo_texto,
    modelo_imagen: (!base?.modelo_imagen || base.modelo_imagen === 'gemini-2.5-flash-image')
      ? gemini.MODELO_IMAGEN_DEFAULT
      : base.modelo_imagen,
  };
}

// Lógica pura de decisión de cuota: fácil de testear sin DB.
function evaluarDisponibilidad({
  efectiva,
  limiteSucursal = null,
  funcion,
  usoHoyNegocio = { tokens: 0, llamadasFuncion: 0 },
  usoHoySucursal = { tokens: 0, llamadasFuncion: 0 },
  previewsUsadosFuncion = 0,
  hayPreviewKey = false,
  previewApagado = false,
}) {
  const metaFunc = FUNCIONES[funcion];
  if (!metaFunc) return { permitido: false, motivo: 'funcion_invalida', message: 'Función de IA no reconocida.' };

  if (efectiva.tieneClavePropia) {
    if (!efectiva.activa) {
      return {
        permitido: false,
        modo: 'propia',
        motivo: 'ia_pausada',
        message: 'La IA está pausada para este negocio. Un administrador puede activarla en Configuración › Conexiones.',
      };
    }
    if (limiteSucursal && limiteSucursal.activa === false) {
      return {
        permitido: false,
        modo: 'propia',
        motivo: 'ia_sucursal_pausada',
        message: 'La IA está pausada para esta sucursal. Un administrador puede habilitarla en Configuración › Conexiones.',
      };
    }

    const topeFuncNegocio = Number(efectiva[metaFunc.campoTope] ?? 0);
    if (topeFuncNegocio <= 0 || usoHoyNegocio.llamadasFuncion >= topeFuncNegocio) {
      return {
        permitido: false,
        modo: 'propia',
        motivo: 'tope_diario_funcion',
        message: `Alcanzaste el tope diario de ${metaFunc.nombre.toLowerCase()} (${usoHoyNegocio.llamadasFuncion}/${topeFuncNegocio}). Se renueva a las 00:00 hs o un administrador puede ampliarlo.`,
        restantesFuncion: 0,
      };
    }

    const topeTokensNegocio = Number(efectiva.tope_tokens_dia ?? 0);
    if (topeTokensNegocio <= 0 || usoHoyNegocio.tokens >= topeTokensNegocio) {
      return {
        permitido: false,
        modo: 'propia',
        motivo: 'tope_diario_tokens',
        message: 'Este negocio alcanzó el tope diario de tokens configurado para cuidar el presupuesto mensual. Se renueva a las 00:00 hs.',
        restantesTokens: 0,
      };
    }

    if (limiteSucursal) {
      const topeFuncSuc = limiteSucursal[metaFunc.campoTope];
      if (topeFuncSuc != null && usoHoySucursal.llamadasFuncion >= Number(topeFuncSuc)) {
        return {
          permitido: false,
          modo: 'propia',
          motivo: 'tope_diario_sucursal_funcion',
          message: `Esta sucursal alcanzó su tope diario de ${metaFunc.nombre.toLowerCase()} (${usoHoySucursal.llamadasFuncion}/${topeFuncSuc}). Se renueva a las 00:00 hs.`,
          restantesFuncion: 0,
        };
      }
      if (limiteSucursal.tope_tokens_dia != null && usoHoySucursal.tokens >= Number(limiteSucursal.tope_tokens_dia)) {
        return {
          permitido: false,
          modo: 'propia',
          motivo: 'tope_diario_sucursal_tokens',
          message: 'Esta sucursal alcanzó su tope diario de tokens. Se renueva a las 00:00 hs.',
          restantesTokens: 0,
        };
      }
    }

    const restFuncNeg = Math.max(0, topeFuncNegocio - usoHoyNegocio.llamadasFuncion);
    const restFuncSuc = limiteSucursal?.[metaFunc.campoTope] != null
      ? Math.max(0, Number(limiteSucursal[metaFunc.campoTope]) - usoHoySucursal.llamadasFuncion)
      : restFuncNeg;
    const restTokNeg = Math.max(0, topeTokensNegocio - usoHoyNegocio.tokens);
    const restTokSuc = limiteSucursal?.tope_tokens_dia != null
      ? Math.max(0, Number(limiteSucursal.tope_tokens_dia) - usoHoySucursal.tokens)
      : restTokNeg;

    return {
      permitido: true,
      modo: 'propia',
      restantesFuncion: Math.min(restFuncNeg, restFuncSuc),
      restantesTokens: Math.min(restTokNeg, restTokSuc),
    };
  }

  // Sin clave propia: modo vista previa gratuita
  const restantesPreview = Math.max(0, PREVIEW_LIMITE_POR_FUNCION - Number(previewsUsadosFuncion || 0));
  if (!hayPreviewKey && previewApagado) {
    return {
      permitido: false,
      modo: 'preview',
      motivo: 'preview_agotado',
      message: `Las vistas previas gratis de ${metaFunc.nombre.toLowerCase()} están agotadas. Conectá tu cuenta de Google Gemini en Configuración › Conexiones para usarla.`,
      restantesPreview: 0,
    };
  }
  if (!hayPreviewKey) {
    return {
      permitido: false,
      modo: 'sin_configurar',
      motivo: 'sin_clave_cliente',
      message: 'Conectá tu cuenta de Google Gemini en Configuración › Conexiones para usar esta herramienta.',
      restantesPreview: 0,
    };
  }
  if (restantesPreview <= 0) {
    return {
      permitido: false,
      modo: 'preview',
      motivo: 'preview_agotado',
      message: `Ya usaste tus ${PREVIEW_LIMITE_POR_FUNCION} vistas previas gratis de ${metaFunc.nombre.toLowerCase()}. Conectá tu cuenta de Google Gemini en Configuración › Conexiones para seguir usándola.`,
      restantesPreview: 0,
    };
  }

  return {
    permitido: true,
    modo: 'preview',
    restantesPreview,
    restantesFuncion: restantesPreview,
  };
}

async function obtenerNegocioYOrg(businessId, db = pool) {
  const { rows } = await db.query(
    `SELECT b.id, b.name, b.organization_id, o.name AS organization_name
       FROM app_businesses b
       LEFT JOIN organizations o ON o.id = b.organization_id
      WHERE b.id = $1`,
    [Number(businessId)]
  );
  return rows[0] || null;
}

async function leerConfigs(businessId, db = pool) {
  const biz = await obtenerNegocioYOrg(businessId, db);
  if (!biz || !biz.organization_id) return null;
  const { rows } = await db.query(
    `SELECT * FROM ia_config
      WHERE (organization_id = $1 AND business_id IS NULL)
         OR business_id = $2`,
    [biz.organization_id, biz.id]
  );
  const orgCfg = rows.find((r) => r.business_id == null) || null;
  const bizCfg = rows.find((r) => Number(r.business_id) === Number(biz.id)) || null;
  const efectiva = resolverConfigEfectiva({ orgCfg, bizCfg });
  return { biz, orgCfg, bizCfg, efectiva };
}

async function verificarDisponibilidad({ businessId, branchId = null, funcion, db = pool }) {
  const ctx = await leerConfigs(businessId, db);
  if (!ctx) return { permitido: false, motivo: 'negocio_no_encontrado', message: 'Negocio no encontrado.' };

  const bId = normalizarBranchId(branchId);
  const bKey = branchKeyDe(bId);
  const hoy = hoyAr();

  const [limSucRes, usoHoyRes, prevRes] = await Promise.all([
    db.query(
      `SELECT * FROM ia_limites_sucursal
        WHERE business_id = $1
          AND (($2::int IS NULL AND branch_id IS NULL) OR branch_id = $2::int)
        LIMIT 1`,
      [ctx.biz.id, bId]
    ),
    db.query(
      `SELECT branch_key, funcion, SUM(llamadas)::int AS llamadas, SUM(tokens_in + tokens_out)::bigint AS tokens
         FROM ia_uso_diario
        WHERE business_id = $1 AND fecha = $2 AND es_preview = FALSE
        GROUP BY branch_key, funcion`,
      [ctx.biz.id, hoy]
    ),
    ctx.efectiva.tieneClavePropia
      ? Promise.resolve({ rows: [{ n: 0 }] })
      : db.query(
        `SELECT COUNT(*)::int AS n FROM ia_uso_logs
          WHERE business_id = $1 AND funcion = $2 AND es_preview = TRUE AND ok = TRUE`,
        [ctx.biz.id, funcion]
      ),
  ]);

  let tokNeg = 0, llamFuncNeg = 0, tokSuc = 0, llamFuncSuc = 0;
  for (const r of usoHoyRes.rows) {
    const t = Number(r.tokens) || 0;
    const l = Number(r.llamadas) || 0;
    tokNeg += t;
    if (r.funcion === funcion) llamFuncNeg += l;
    if (Number(r.branch_key) === bKey) {
      tokSuc += t;
      if (r.funcion === funcion) llamFuncSuc += l;
    }
  }

  const previewKey = previewKeyServidor();
  const decision = evaluarDisponibilidad({
    efectiva: ctx.efectiva,
    limiteSucursal: limSucRes.rows[0] || null,
    funcion,
    usoHoyNegocio: { tokens: tokNeg, llamadasFuncion: llamFuncNeg },
    usoHoySucursal: { tokens: tokSuc, llamadasFuncion: llamFuncSuc },
    previewsUsadosFuncion: Number(prevRes.rows[0]?.n || 0),
    hayPreviewKey: previewHabilitadoParaFuncion(funcion),
    previewApagado: !!previewKey && !previewHabilitadoParaFuncion(funcion),
  });

  if (!decision.permitido) return decision;

  let apiKey = null;
  if (decision.modo === 'propia') {
    apiKey = decryptSecretCompat(ctx.efectiva.apiKeyEnc);
    if (!apiKey) {
      return {
        permitido: false,
        modo: 'propia',
        motivo: 'ia_clave_corrupta',
        message: 'No pudimos leer la API Key guardada. Volvé a cargarla en Configuración › Conexiones.',
      };
    }
  } else {
    apiKey = previewKey;
  }

  return {
    ...decision,
    organizationId: Number(ctx.biz.organization_id),
    businessId: Number(ctx.biz.id),
    branchId: bId,
    apiKey,
    modeloTexto: ctx.efectiva.modelo_texto,
    modeloImagen: ctx.efectiva.modelo_imagen,
  };
}

async function registrarUso({
  organizationId,
  businessId,
  branchId = null,
  userId = null,
  funcion,
  modelo = null,
  esPreview = false,
  ok = true,
  errorCode = null,
  tokensIn = 0,
  tokensOut = 0,
  costoEstimadoUsd = 0,
  meta = {},
}, db = pool) {
  const fecha = hoyAr();
  const bId = normalizarBranchId(branchId);
  const bKey = branchKeyDe(bId);
  const tIn = Math.max(0, Math.round(Number(tokensIn) || 0));
  const tOut = Math.max(0, Math.round(Number(tokensOut) || 0));
  const costo = Math.max(0, Number(costoEstimadoUsd) || 0);

  await db.query(
    `INSERT INTO ia_uso_logs
       (fecha, organization_id, business_id, branch_id, user_id, funcion, modelo, es_preview, ok, error_code, tokens_in, tokens_out, costo_estimado_usd, meta)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14::jsonb)`,
    [fecha, Number(organizationId), Number(businessId), bId, userId ? Number(userId) : null, funcion, modelo, Boolean(esPreview), Boolean(ok), errorCode, tIn, tOut, costo, JSON.stringify(meta || {})]
  );

  if (ok) {
    await db.query(
      `INSERT INTO ia_uso_diario
         (fecha, organization_id, business_id, branch_key, funcion, es_preview, llamadas, tokens_in, tokens_out, costo_estimado_usd, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6, 1, $7, $8, $9, NOW())
       ON CONFLICT (fecha, business_id, branch_key, funcion, es_preview)
       DO UPDATE SET
         llamadas = ia_uso_diario.llamadas + 1,
         tokens_in = ia_uso_diario.tokens_in + EXCLUDED.tokens_in,
         tokens_out = ia_uso_diario.tokens_out + EXCLUDED.tokens_out,
         costo_estimado_usd = ia_uso_diario.costo_estimado_usd + EXCLUDED.costo_estimado_usd,
         updated_at = NOW()`,
      [fecha, Number(organizationId), Number(businessId), bKey, funcion, Boolean(esPreview), tIn, tOut, costo]
    );
  }
}

async function obtenerEstado(businessId, { branchId = null, incluirAdmin = false } = {}, db = pool) {
  const ctx = await leerConfigs(businessId, db);
  if (!ctx) return { error: 'negocio_no_encontrado' };

  const hoy = hoyAr();
  const inicioMes = primerDiaMesAr(hoy);
  const bId = normalizarBranchId(branchId);
  const hayPreview = Boolean(previewKeyServidor());

  const [usoHoyRes, previewsRes] = await Promise.all([
    db.query(
      `SELECT branch_key, funcion, SUM(llamadas)::int AS llamadas,
              SUM(tokens_in)::bigint AS tokens_in, SUM(tokens_out)::bigint AS tokens_out,
              SUM(costo_estimado_usd)::numeric AS costo_usd
         FROM ia_uso_diario
        WHERE business_id = $1 AND fecha = $2 AND es_preview = FALSE
        GROUP BY branch_key, funcion`,
      [ctx.biz.id, hoy]
    ),
    db.query(
      `SELECT funcion, COUNT(*)::int AS usadas
         FROM ia_uso_logs
        WHERE business_id = $1 AND es_preview = TRUE AND ok = TRUE
        GROUP BY funcion`,
      [ctx.biz.id]
    ),
  ]);

  const hoyPorFuncion = { web_precios: 0, mejorar_imagen: 0, leer_factura: 0 };
  let tokensHoy = 0, costoHoy = 0;
  for (const r of usoHoyRes.rows) {
    if (r.funcion in hoyPorFuncion) hoyPorFuncion[r.funcion] += Number(r.llamadas) || 0;
    tokensHoy += (Number(r.tokens_in) || 0) + (Number(r.tokens_out) || 0);
    costoHoy += Number(r.costo_usd) || 0;
  }

  const prevUsadas = { web_precios: 0, mejorar_imagen: 0, leer_factura: 0 };
  for (const r of previewsRes.rows) {
    if (r.funcion in prevUsadas) prevUsadas[r.funcion] = Number(r.usadas) || 0;
  }

  const modo = ctx.efectiva.tieneClavePropia
    ? (ctx.efectiva.activa ? 'propia' : 'pausada')
    : (hayPreview ? 'preview' : 'sin_configurar');

  const funcionesResumen = {};
  for (const key of Object.keys(FUNCIONES)) {
    const f = FUNCIONES[key];
    const tope = Number(ctx.efectiva[f.campoTope] ?? 0);
    const usadasHoy = hoyPorFuncion[key] || 0;
    const prevFunc = previewHabilitadoParaFuncion(key);
    const prevRest = prevFunc ? Math.max(0, PREVIEW_LIMITE_POR_FUNCION - (prevUsadas[key] || 0)) : 0;
    funcionesResumen[key] = {
      id: f.id,
      nombre: f.nombre,
      unidad: f.unidad,
      usadas_hoy: usadasHoy,
      tope_dia: tope,
      restantes_hoy: ctx.efectiva.tieneClavePropia ? Math.max(0, tope - usadasHoy) : prevRest,
      preview_disponible: prevFunc && prevRest > 0,
      preview_usadas: prevUsadas[key] || 0,
      preview_limite: PREVIEW_LIMITE_POR_FUNCION,
      preview_restantes: prevRest,
    };
  }

  const salidaBase = {
    ok: true,
    provider: 'gemini',
    modo,
    activa: ctx.efectiva.activa,
    tiene_clave: ctx.efectiva.tieneClavePropia,
    preview_disponible: hayPreview,
    fecha_ar: hoy,
    branch_id: bId,
    funciones: funcionesResumen,
  };

  // Staff nunca ve claves, costos USD ni configuración de presupuesto.
  if (!incluirAdmin) return salidaBase;

  const [branchesRes, limSucRes, usoMesRes, usoOrgMesRes] = await Promise.all([
    db.query(
      `SELECT id, name FROM app_branches
        WHERE business_id = $1 AND COALESCE((props->>'is_main')::boolean, false) = false
        ORDER BY lower(name)`,
      [ctx.biz.id]
    ),
    db.query(`SELECT * FROM ia_limites_sucursal WHERE business_id = $1`, [ctx.biz.id]),
    db.query(
      `SELECT branch_key, funcion, SUM(llamadas)::int AS llamadas,
              SUM(tokens_in)::bigint AS tokens_in, SUM(tokens_out)::bigint AS tokens_out,
              SUM(costo_estimado_usd)::numeric AS costo_usd
         FROM ia_uso_diario
        WHERE business_id = $1 AND fecha >= $2 AND es_preview = FALSE
        GROUP BY branch_key, funcion`,
      [ctx.biz.id, inicioMes]
    ),
    db.query(
      `SELECT b.id AS business_id, b.name AS business_name,
              COALESCE(SUM(u.llamadas), 0)::int AS llamadas,
              COALESCE(SUM(u.tokens_in + u.tokens_out), 0)::bigint AS tokens,
              COALESCE(SUM(u.costo_estimado_usd), 0)::numeric AS costo_usd
         FROM app_businesses b
         LEFT JOIN ia_uso_diario u
           ON u.business_id = b.id AND u.fecha >= $2 AND u.es_preview = FALSE
        WHERE b.organization_id = $1
        GROUP BY b.id, b.name
        ORDER BY (b.id = $3) DESC, lower(b.name)`,
      [ctx.biz.organization_id, inicioMes, ctx.biz.id]
    ),
  ]);

  let tokensMes = 0, llamadasMes = 0, costoMes = 0;
  const mesPorFuncion = { web_precios: 0, mejorar_imagen: 0, leer_factura: 0 };
  const mesPorSucursal = new Map();
  const hoyPorSucursal = new Map();

  for (const r of usoHoyRes.rows) {
    const k = Number(r.branch_key) || 0;
    const prev = hoyPorSucursal.get(k) || { tokens: 0, llamadas: 0, web_precios: 0, mejorar_imagen: 0, leer_factura: 0 };
    prev.tokens += (Number(r.tokens_in) || 0) + (Number(r.tokens_out) || 0);
    prev.llamadas += Number(r.llamadas) || 0;
    if (r.funcion in prev) prev[r.funcion] += Number(r.llamadas) || 0;
    hoyPorSucursal.set(k, prev);
  }
  for (const r of usoMesRes.rows) {
    const k = Number(r.branch_key) || 0;
    const tok = (Number(r.tokens_in) || 0) + (Number(r.tokens_out) || 0);
    const ll = Number(r.llamadas) || 0;
    const c = Number(r.costo_usd) || 0;
    tokensMes += tok;
    llamadasMes += ll;
    costoMes += c;
    if (r.funcion in mesPorFuncion) mesPorFuncion[r.funcion] += ll;
    const prev = mesPorSucursal.get(k) || { tokens: 0, llamadas: 0, costo_usd: 0 };
    prev.tokens += tok;
    prev.llamadas += ll;
    prev.costo_usd += c;
    mesPorSucursal.set(k, prev);
  }

  const limMap = new Map();
  for (const l of limSucRes.rows) limMap.set(l.branch_id == null ? 0 : Number(l.branch_id), l);

  const sucursalesLista = [
    { branch_id: null, branch_key: 0, nombre: 'Principal' },
    ...branchesRes.rows.map((b) => ({ branch_id: Number(b.id), branch_key: Number(b.id), nombre: b.name })),
  ].map((s) => {
    const lim = limMap.get(s.branch_key) || null;
    const uHoy = hoyPorSucursal.get(s.branch_key) || { tokens: 0, llamadas: 0, web_precios: 0, mejorar_imagen: 0, leer_factura: 0 };
    const uMes = mesPorSucursal.get(s.branch_key) || { tokens: 0, llamadas: 0, costo_usd: 0 };
    return {
      branch_id: s.branch_id,
      nombre: s.nombre,
      activa: lim ? Boolean(lim.activa) : true,
      tope_tokens_dia: lim?.tope_tokens_dia ?? null,
      tope_web_dia: lim?.tope_web_dia ?? null,
      tope_imagenes_dia: lim?.tope_imagenes_dia ?? null,
      tope_facturas_dia: lim?.tope_facturas_dia ?? null,
      uso_hoy: uHoy,
      uso_mes: { ...uMes, costo_usd: Math.round(uMes.costo_usd * 10000) / 10000 },
    };
  });

  return {
    ...salidaBase,
    organizacion: { id: Number(ctx.biz.organization_id), nombre: ctx.biz.organization_name || 'Organización' },
    negocio: { id: Number(ctx.biz.id), nombre: ctx.biz.name },
    origen_clave: ctx.efectiva.origenClave,
    api_key_ult4: ctx.efectiva.apiKeyUlt4,
    tiene_clave_org: Boolean(ctx.orgCfg?.api_key_enc),
    tiene_clave_negocio: Boolean(ctx.bizCfg?.api_key_enc),
    config: {
      alcance_guardado: ctx.bizCfg ? 'negocio' : (ctx.orgCfg ? 'organizacion' : 'organizacion'),
      activa: ctx.efectiva.activa,
      perfil: ctx.efectiva.perfil,
      presupuesto_mensual_usd: ctx.efectiva.presupuesto_mensual_usd,
      tope_tokens_dia: ctx.efectiva.tope_tokens_dia,
      tope_web_dia: ctx.efectiva.tope_web_dia,
      tope_imagenes_dia: ctx.efectiva.tope_imagenes_dia,
      tope_facturas_dia: ctx.efectiva.tope_facturas_dia,
      modelo_texto: ctx.efectiva.modelo_texto,
      modelo_imagen: ctx.efectiva.modelo_imagen,
    },
    resumen_hoy: {
      tokens: tokensHoy,
      tope_tokens_dia: ctx.efectiva.tope_tokens_dia,
      llamadas: hoyPorFuncion.web_precios + hoyPorFuncion.mejorar_imagen + hoyPorFuncion.leer_factura,
      costo_estimado_usd: Math.round(costoHoy * 10000) / 10000,
    },
    resumen_mes: {
      desde: inicioMes,
      tokens: tokensMes,
      llamadas: llamadasMes,
      por_funcion: mesPorFuncion,
      costo_estimado_usd: Math.round(costoMes * 10000) / 10000,
      presupuesto_mensual_usd: ctx.efectiva.presupuesto_mensual_usd,
    },
    sucursales: sucursalesLista,
    negocios_org_mes: usoOrgMesRes.rows.map((r) => ({
      business_id: Number(r.business_id),
      nombre: r.business_name,
      llamadas: Number(r.llamadas) || 0,
      tokens: Number(r.tokens) || 0,
      costo_estimado_usd: Math.round((Number(r.costo_usd) || 0) * 10000) / 10000,
    })),
    perfiles: Object.values(PERFILES),
  };
}

async function guardarConfig(businessId, userId, body = {}, db = pool) {
  const ctx = await leerConfigs(businessId, db);
  if (!ctx) return { error: 'negocio_no_encontrado' };

  const alcance = body.alcance === 'negocio' ? 'negocio' : 'organizacion';
  const targetBusinessId = alcance === 'negocio' ? ctx.biz.id : null;
  const existente = alcance === 'negocio' ? ctx.bizCfg : ctx.orgCfg;

  const nuevaKeyPlana = typeof body.apiKey === 'string' ? body.apiKey.trim() : '';
  let apiKeyEnc = existente?.api_key_enc || null;
  let apiKeyUlt4 = existente?.api_key_ult4 || null;

  if (nuevaKeyPlana) {
    if (nuevaKeyPlana.length < 20) {
      return { error: 'ia_clave_invalida', message: 'La API Key parece incompleta. Copiala entera desde Google AI Studio.' };
    }
    if (body.validarClave !== false) {
      const check = await gemini.probarClave(nuevaKeyPlana);
      if (check.error) return check;
    }
    apiKeyEnc = encryptSecret(nuevaKeyPlana);
    apiKeyUlt4 = ultimos4(nuevaKeyPlana);
  }

  const limites = sanearLimites(body, existente || ctx.efectiva);
  const activa = body.activa === undefined ? (existente ? Boolean(existente.activa) : true) : Boolean(body.activa);

  if (existente) {
    await db.query(
      `UPDATE ia_config
          SET api_key_enc = $2,
              api_key_ult4 = $3,
              activa = $4,
              perfil = $5,
              presupuesto_mensual_usd = $6,
              tope_tokens_dia = $7,
              tope_web_dia = $8,
              tope_imagenes_dia = $9,
              tope_facturas_dia = $10,
              updated_by = $11,
              updated_at = NOW()
        WHERE id = $1`,
      [
        existente.id, apiKeyEnc, apiKeyUlt4, activa,
        limites.perfil, limites.presupuesto_mensual_usd,
        limites.tope_tokens_dia, limites.tope_web_dia, limites.tope_imagenes_dia, limites.tope_facturas_dia,
        userId ? Number(userId) : null,
      ]
    );
  } else {
    await db.query(
      `INSERT INTO ia_config
         (organization_id, business_id, provider, api_key_enc, api_key_ult4, activa, perfil,
          presupuesto_mensual_usd, tope_tokens_dia, tope_web_dia, tope_imagenes_dia, tope_facturas_dia, updated_by)
       VALUES ($1, $2, 'gemini', $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)`,
      [
        ctx.biz.organization_id, targetBusinessId, apiKeyEnc, apiKeyUlt4, activa,
        limites.perfil, limites.presupuesto_mensual_usd,
        limites.tope_tokens_dia, limites.tope_web_dia, limites.tope_imagenes_dia, limites.tope_facturas_dia,
        userId ? Number(userId) : null,
      ]
    );
  }

  const estado = await obtenerEstado(businessId, { incluirAdmin: true }, db);
  return { ...estado, claveActualizada: Boolean(nuevaKeyPlana), alcance };
}

async function desconectarClave(businessId, userId, { alcance = 'auto' } = {}, db = pool) {
  const ctx = await leerConfigs(businessId, db);
  if (!ctx) return { error: 'negocio_no_encontrado' };

  const objetivo = alcance === 'negocio'
    ? 'negocio'
    : (alcance === 'organizacion' ? 'organizacion' : (ctx.bizCfg?.api_key_enc ? 'negocio' : 'organizacion'));

  const fila = objetivo === 'negocio' ? ctx.bizCfg : ctx.orgCfg;
  if (fila) {
    await db.query(
      `UPDATE ia_config SET api_key_enc = NULL, api_key_ult4 = NULL, updated_by = $2, updated_at = NOW() WHERE id = $1`,
      [fila.id, userId ? Number(userId) : null]
    );
  }
  const estado = await obtenerEstado(businessId, { incluirAdmin: true }, db);
  return { ...estado, desconectadoDe: objetivo };
}

async function probarConexion(businessId, { apiKey } = {}, db = pool) {
  const plana = typeof apiKey === 'string' ? apiKey.trim() : '';
  if (plana) return gemini.probarClave(plana);

  const ctx = await leerConfigs(businessId, db);
  if (!ctx) return { error: 'negocio_no_encontrado' };
  if (!ctx.efectiva.tieneClavePropia) {
    return { error: 'ia_sin_clave', message: 'Todavía no hay una API Key guardada para probar.' };
  }
  const key = decryptSecretCompat(ctx.efectiva.apiKeyEnc);
  if (!key) return { error: 'ia_clave_corrupta', message: 'No pudimos leer la API Key guardada. Volvé a pegarla.' };
  return gemini.probarClave(key, { modelo: ctx.efectiva.modelo_texto });
}

async function guardarLimiteSucursal(businessId, userId, body = {}, db = pool) {
  const ctx = await leerConfigs(businessId, db);
  if (!ctx) return { error: 'negocio_no_encontrado' };

  const branchId = normalizarBranchId(body.branch_id);
  if (branchId != null) {
    const { rows } = await db.query(
      `SELECT id FROM app_branches WHERE id = $1 AND business_id = $2`,
      [branchId, ctx.biz.id]
    );
    if (!rows[0]) return { error: 'sucursal_no_encontrada', message: 'La sucursal no pertenece a este negocio.' };
  }

  const activa = body.activa === undefined ? true : Boolean(body.activa);
  const topeTokens = acotarEnteroNullable(body.tope_tokens_dia, 1000, 10000000);
  const topeWeb = acotarEnteroNullable(body.tope_web_dia, 0, 500);
  const topeImg = acotarEnteroNullable(body.tope_imagenes_dia, 0, 200);
  const topeFac = acotarEnteroNullable(body.tope_facturas_dia, 0, 500);

  const { rows: ex } = await db.query(
    `SELECT id FROM ia_limites_sucursal
      WHERE business_id = $1 AND (($2::int IS NULL AND branch_id IS NULL) OR branch_id = $2::int)
      LIMIT 1`,
    [ctx.biz.id, branchId]
  );

  if (ex[0]) {
    await db.query(
      `UPDATE ia_limites_sucursal
          SET activa = $2, tope_tokens_dia = $3, tope_web_dia = $4, tope_imagenes_dia = $5, tope_facturas_dia = $6,
              updated_by = $7, updated_at = NOW()
        WHERE id = $1`,
      [ex[0].id, activa, topeTokens, topeWeb, topeImg, topeFac, userId ? Number(userId) : null]
    );
  } else {
    await db.query(
      `INSERT INTO ia_limites_sucursal
         (business_id, branch_id, activa, tope_tokens_dia, tope_web_dia, tope_imagenes_dia, tope_facturas_dia, updated_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
      [ctx.biz.id, branchId, activa, topeTokens, topeWeb, topeImg, topeFac, userId ? Number(userId) : null]
    );
  }

  return obtenerEstado(businessId, { incluirAdmin: true }, db);
}

module.exports = {
  FUNCIONES,
  PERFILES,
  PREVIEW_LIMITE_POR_FUNCION,
  hoyAr,
  primerDiaMesAr,
  sanearLimites,
  resolverConfigEfectiva,
  evaluarDisponibilidad,
  verificarDisponibilidad,
  registrarUso,
  obtenerEstado,
  guardarConfig,
  desconectarClave,
  probarConexion,
  guardarLimiteSucursal,
};
