// controllers/businessController.js
const path = require('path');
const pool = require('../config/db');
const { decryptSecretCompat, encryptSecret } = require('../utils/cryptoField');
const { rebuildArticleMapFromAppArticles } = require('../services/maxiArticleMapService');
const { getEffectiveRole } = require('../services/auth/accessControl');

// fetch compatible en Node 18+ (usa global)
const fetch = (...args) => globalThis.fetch(...args);

// Sync ventas (servicios)
const { ensureInitialBackfillOnce, runDailyAuto } = require('../services/salesSyncPolicy');
const { fetchSalesRanged, getBearer, fetchInvoiceByDate, extractFacturas } = require('../services/maxiSalesService');
const { upsertSalesBatch } = require('../services/salesStore');

// Artículos
const { fetchArticlesTree } = require('../services/articlesRepo');
const { invalidateCacheForBiz } = require('../middleware/cacheJson');

const MAXI_BASE = (process.env.MAXI_BASE_URL || 'https://api-mconn.maxisistemas.com.ar').replace(/\/+$/, '');
const r2 = (n) => Math.round((Number(n) || 0) * 100) / 100;

/* ───────────────── helpers ───────────────── */
const slugify = (s = '') => {
  const out = String(s)
    .normalize('NFD').replace(/\p{M}/gu, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/(^-|-$)+/g, '')
    .slice(0, 40);
  return out || 'local';
};

function attachBranding(biz) {
  const br = (biz?.props && biz.props.branding) || biz.branding || {};
  return { ...biz, branding: { ...(biz.branding || {}), ...br } };
}

// Fechas (UTC día)
const pad2 = (n) => String(n).padStart(2, '0');
const ymd = (d) => `${d.getUTCFullYear()}-${pad2(d.getUTCMonth() + 1)}-${pad2(d.getUTCDate())}`;
const at00 = (d) => new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
const addDaysUTC = (d, n) => new Date(d.getTime() + n * 86400000);

function clampToYesterday(fromStr, toStr) {
  const today = at00(new Date());
  const AYER = addDaysUTC(today, -1);
  const F = fromStr ? at00(new Date(fromStr)) : AYER;
  const T = toStr ? at00(new Date(toStr)) : AYER;
  const Tc = T > AYER ? AYER : T;
  if (isNaN(+F) || isNaN(+Tc)) throw Object.assign(new Error('invalid_date'), { status: 400 });
  if (F > Tc) throw Object.assign(new Error('from_after_to'), { status: 400 });
  return { from: ymd(F), to: ymd(Tc) };
}

/* ───────────────── Negocios (CRUD + selección) ───────────────── */
// (el exports.listMine real — que cubre también user_assignments — está más abajo
// en este archivo; esta definición vieja quedaba pisada/sin usar, se saca para no
// repetir la confusión de "¿cuál de las dos corre realmente?")

exports.getActive = async (req, res) => {
  try {
    const uid = req.user?.id;
    if (!uid) return res.status(401).json({ error: 'unauthorized' });
    const { rows } = await pool.query(
      `SELECT active_business_id FROM app_users WHERE id = $1`,
      [uid]
    );
    res.json({ activeBusinessId: rows[0]?.active_business_id || null });
  } catch (e) {
    console.error('GET /api/businesses/active error:', e);
    res.status(500).json({ error: 'internal' });
  }
};

exports.setActive = async (req, res) => {
  try {
    const uid = req.user?.id;
    const body = req.body || {};
    const businessId = body.businessId ?? body.activeBusinessId;
    if (!uid) return res.status(401).json({ error: 'unauthorized' });
    if (!businessId) return res.status(400).json({ error: 'businessId requerido' });

    // Mismo fix que maxiStatus/maxiSave/checkOrgAccess: el chequeo legacy (owner_id/
    // user_businesses) no veía a un admin con acceso real vía user_assignments. El
    // front llama esto en "best-effort" (no bloquea el cambio de negocio si falla,
    // usa localStorage igual), pero dejaba active_business_id desactualizado en la DB.
    const effectiveRole = await getEffectiveRole(uid, Number(businessId));
    if (!effectiveRole) return res.status(403).json({ error: 'forbidden' });

    await pool.query(`UPDATE app_users SET active_business_id=$1 WHERE id=$2`, [businessId, uid]);
    res.json({ ok: true, activeBusinessId: Number(businessId) });
  } catch (e) {
    console.error('PATCH /api/businesses/active error:', e);
    res.status(500).json({ error: 'internal' });
  }
};

exports.create = async (req, res) => {
  try {
    const uid = req.user?.id;
    if (!uid) return res.status(401).json({ error: 'unauthorized' });

    const {
      name,
      branding = {},
      contact = {},
      address = {},
      social = {},
      lang = 'es-AR',
      currency = 'ARS',
      timezone = '-03:00',
      tax_id = '',
      maxi,
      perfil,
      zonaFeriados
    } = req.body || {};

    if (!name || !name.trim()) return res.status(400).json({ error: 'name_required' });

    // slug único
    let base = slugify(name);
    if (!base) base = 'local';
    let slug = base, i = 1;
    while (true) {
      const { rows } = await pool.query('SELECT 1 FROM app_businesses WHERE slug=$1 LIMIT 1', [slug]);
      if (!rows[0]) break;
      slug = `${base}-${++i}`;
    }

    // props base
    const props = { branding, contact, address, social, lang, currency, timezone, tax_id };
    // Perfil del local que arma el asistente de alta (descripción, horarios,
    // canales, qué sirve, fotos/portada y datos de Google). Solo objetos planos.
    if (perfil && typeof perfil === 'object' && !Array.isArray(perfil)) {
      props.perfil = JSON.parse(JSON.stringify(perfil));
    }

    // MAXI credenciales (cifrar si vienen)
    if (maxi?.email && maxi?.password && maxi?.codcli) {
      props.maxi = { email: maxi.email, codcli: maxi.codcli, pass_enc: encryptSecret(maxi.password) };
    }

    const { rows } = await pool.query(
      `INSERT INTO app_businesses (owner_id,name,slug,props)
       VALUES ($1,$2,$3,$4)
       RETURNING id, owner_id, name, slug, props, created_at`,
      [uid, name.trim(), slug, props]
    );
    const biz = rows[0];

    // Provincia para heredar sus feriados (Diego 20/11/2026: se pide en el alta). Sin zona = solo nacionales.
    if (zonaFeriados && zonaFeriados !== 'AR' && require('../services/feriadosService').zonaValida(zonaFeriados)) {
      await pool.query('UPDATE app_businesses SET zona_feriados=$2 WHERE id=$1', [biz.id, zonaFeriados]);
      biz.zona_feriados = zonaFeriados;
    }

    await pool.query(
      `INSERT INTO user_businesses (user_id, business_id, role)
       VALUES ($1,$2,'owner')
       ON CONFLICT (user_id, business_id) DO NOTHING`,
      [uid, biz.id]
    );
    await pool.query(`UPDATE app_users SET active_business_id=$1 WHERE id=$2`, [biz.id, uid]);
    // Organización propia desde el alta: el Panel de gestión la necesita (Diego, 08/11).
    try {
      const orgId = await require('../services/gestion/organizacion-auto').asegurarOrganizacion(biz.id, uid);
      if (orgId) biz.organization_id = orgId;
    } catch (e) { console.warn('[businesses.create] organización:', e?.message); }


    // Backfill inicial 7 días (no bloqueante)
    setImmediate(async () => {
      try {
        await ensureInitialBackfillOnce({ businessId: biz.id });
        console.log(`[backfill:init] biz=${biz.id} OK`);
      } catch (e) {
        console.error(`[backfill:init] biz=${biz.id} ERROR:`, e?.message);
      }
      try {
        ensureInitialBackfillOnce({ businessId: biz.id, req }).catch(err =>
          console.warn('[init backfill]', biz.id, err.message)
        );
      } catch { } try {
        ensureInitialBackfillOnce({ businessId: biz.id, req }).catch(err =>
          console.warn('[init backfill]', biz.id, err.message)
        );
      } catch { }
    });

    res.status(201).json({ ok: true, business: biz, activeBusinessId: biz.id });
  } catch (e) {
    console.error('POST /api/businesses error:', e);
    res.status(500).json({ error: 'internal' });
  }
};

exports.getOne = async (req, res) => {
  if (!req.business) return res.status(404).json({ error: 'not_found' });
  res.json(attachBranding(req.business));
};

exports.update = async (req, res) => {
  const uid = req.user?.id;
  const businessId = req.businessId || Number(req.params.id) || req.business?.id;
  if (!uid) return res.status(401).json({ error: 'unauthorized' });
  if (!businessId) return res.status(404).json({ error: 'not_found' });

  const body = req.body || {};
  const name = (body.name ?? null);

  const incoming = body.props ? body.props : body;

  const branding = incoming.branding || null;
  const contact = incoming.contact || null;
  const address = incoming.address || null;
  const social = incoming.social || null;
  const description = (incoming.description ?? null);
  const carta = incoming.carta || null;   // diseño de la carta/menú (jsonb libre)
  const foodCostKpis = incoming.food_cost_kpis || null;   // KPI de food cost (jsonb libre, array completo)

  // Keys de configuración que se pueden guardar directamente en props
  const CONFIG_KEYS = [
    'articulos_costo_ideal',
    'insumos_costo_ideal',
    'compras_alerta_semanas',
    'ventas_alerta_dias',      
    'redondeo_precios',        
    'redondeo_mostrar_modal',
    'desperdicio_global_pct',   // ← merma global (%)
    'notificar_alta_articulo_insumo',
  ];
  // Estas dos son booleanas (on/off), no numéricas — el Number(...) de abajo las
  // convertía en 0/1 (Number(false)=0, Number(true)=1), guardando un número donde
  // todo lo demás esperaba un boolean. No rompía las comparaciones existentes
  // (todas usan ?? o coerción truthy), pero era el dato mal tipado de raíz.
  const BOOL_CONFIG_KEYS = new Set(['redondeo_mostrar_modal', 'notificar_alta_articulo_insumo']);
  const configPatch = {};
  for (const key of CONFIG_KEYS) {
    if (incoming[key] !== undefined) {
      configPatch[key] = incoming[key] == null
        ? null
        : (BOOL_CONFIG_KEYS.has(key) ? !!incoming[key] : Number(incoming[key]));
    }
  }
  // Si alguien elige el redondeo, deja de ser el automático (services/redondeoAuto.js no lo vuelve a tocar)
  if (incoming.redondeo_precios !== undefined) configPatch.redondeo_origen = 'usuario';
  // Rubros de insumo que NO generan la alerta de "sin compra" (ej. Especias, que se
  // compran cada muchos meses). Lista de códigos de rubro (insumos.rubro), como texto.
  if (incoming.alertas_rubros_excluidos !== undefined) {
    const lista = Array.isArray(incoming.alertas_rubros_excluidos) ? incoming.alertas_rubros_excluidos : [];
    configPatch.alertas_rubros_excluidos = [...new Set(
      lista.map((v) => String(v ?? '').trim()).filter(Boolean)
    )].slice(0, 300);
  }
  const hasConfigPatch = Object.keys(configPatch).length > 0;

  // Construir patch sin eliminar nulls — necesitamos poder borrar campos (ej: logo_url: null)
  // El branding se mergea a nivel profundo para no perder campos existentes
  const patchParts = [];
  if (branding) patchParts.push({ branding });
  if (contact) patchParts.push({ contact });
  if (address) patchParts.push({ address });
  if (social) patchParts.push({ social });
  if (description !== null) patchParts.push({ description });
  if (carta) patchParts.push({ carta });
  if (foodCostKpis) patchParts.push({ food_cost_kpis: foodCostKpis });
  if (hasConfigPatch) patchParts.push(configPatch);
  const patchIsEmpty = patchParts.length === 0;

  const { rows } = await pool.query(
    `
    UPDATE app_businesses
       SET
         name = COALESCE($2, name),
         props = CASE
                   WHEN $3::jsonb IS NULL THEN props
                   ELSE (
                     -- merge profundo del branding para no perder campos existentes
                     -- otros campos (contact, address, etc) se reemplazan completos
                     COALESCE(props, '{}'::jsonb)
                     || ($3::jsonb - 'branding')
                     || CASE
                          WHEN $3::jsonb ? 'branding'
                          THEN jsonb_build_object(
                            'branding',
                            COALESCE(props->'branding', '{}'::jsonb) || ($3->'branding')
                          )
                          ELSE '{}'::jsonb
                        END
                   )
                 END,
         updated_at = NOW()
     WHERE id = $1
     RETURNING id, name, slug, props, owner_id, created_at, updated_at;
    `,
    [businessId, name, patchIsEmpty ? null : Object.assign({}, ...patchParts)]
  );

  const saved = attachBranding(rows[0]);
  // GET /businesses/:id tiene caché de 60 s: sin esto, lo que se relee enseguida (el tema, la lista
  // de negocios) volvía con el logo y los colores viejos (usuaria 16/11/2026: «vuelve al azul y sin logo»).
  try { invalidateCacheForBiz(businessId); } catch { /* sin caché */ }

  // Cambió el desperdicio global: el costo de cada ingrediente lo lleva adentro, así que se
  // recalculan todas las recetas del negocio (en segundo plano, sin demorar la respuesta).
  if (configPatch.desperdicio_global_pct !== undefined) {
    const { recalcularRecetasDeNegocio } = require('../services/costoRecetaService');
    setImmediate(() => {
      recalcularRecetasDeNegocio(businessId)
        .then(() => { try { invalidateCacheForBiz(businessId); } catch { /* sin caché */ } })
        .catch((e) => console.error('[update] recálculo por desperdicio:', e.message));
    });
  }

  //solo borrar si pisarTodo=true
  if (configPatch.articulos_costo_ideal !== undefined) {
    const pisarTodo = req.body?.pisarTodo === true;
    if (pisarTodo) {
      try {
        await pool.query(
          `DELETE FROM article_price_config WHERE business_id = $1`,
          [businessId]
        );
      } catch (e) {
        console.warn('[update] No se pudieron limpiar overrides:', e.message);
      }
    }
  }
  return res.json({ business: saved });
};

// PATCH /businesses/:id/onboarding — flags de tours/tutoriales ya vistos
// (mismo patrón que props.maxi: un objeto libre dentro de props, sin migración).
// Body: { key: 'articulo_visto', value: true }
exports.setOnboardingFlag = async (req, res) => {
  const businessId = req.businessId || Number(req.params.id) || req.business?.id;
  if (!businessId) return res.status(404).json({ error: 'not_found' });

  const key = String(req.body?.key || '').trim();
  if (!key || !/^[a-z0-9_]{1,40}$/i.test(key)) return res.status(400).json({ error: 'key_requerida' });
  // Booleano (tours vistos) o texto corto (estado y paso del asistente de alta: alta_estado,
  // alta_paso — pedido de la usuaria 09/11: al volver a entrar se retoma donde quedó).
  const crudo = req.body?.value;
  const value = typeof crudo === 'string' ? crudo.trim().slice(0, 40) : crudo !== false;

  const { rows } = await pool.query(
    `
    UPDATE app_businesses
       SET props = jsonb_set(
             COALESCE(props, '{}'::jsonb),
             '{onboarding}',
             COALESCE(props->'onboarding', '{}'::jsonb) || jsonb_build_object($2::text, $3::jsonb),
             true
           ),
           updated_at = NOW()
     WHERE id = $1
     RETURNING id, props->'onboarding' AS onboarding;
    `,
    [businessId, key, JSON.stringify(value)]
  );

  if (!rows.length) return res.status(404).json({ error: 'not_found' });
  return res.json({ ok: true, onboarding: rows[0].onboarding });
};

exports.select = async (req, res) => {
  try {
    const uid = req.user?.id;
    const id = Number(req.params.id);

    if (!uid) return res.status(401).json({ error: 'unauthorized' });
    if (!id) return res.status(400).json({ error: 'id_required' });

    // Mismo fix que maxiStatus/maxiSave/setActive/checkOrgAccess.
    const effectiveRole = await getEffectiveRole(uid, id);
    if (!effectiveRole) return res.status(404).json({ error: 'not_found' });

    await pool.query(
      `UPDATE app_users SET active_business_id = $1 WHERE id = $2`,
      [id, uid]
    );

    res.json({ ok: true, activeBusinessId: id });
  } catch (e) {
    console.error('POST /businesses/:id/select error:', e);
    res.status(500).json({ error: 'internal' });
  }
};

exports.remove = async (req, res) => {
  const uid = req.user?.id;
  const bizId = Number(req.params?.id);
  if (!uid) return res.status(401).json({ error: 'unauthorized' });
  if (!bizId || Number.isNaN(bizId)) return res.status(400).json({ error: 'invalid_business_id' });

  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    // Borrar un negocio queda exclusivo del owner (a diferencia de crear/editar,
    // que sí comparte el admin) — es la acción más irreversible de todas.
    const owner = await client.query(
      `SELECT id FROM app_businesses WHERE id=$1 AND owner_id=$2`,
      [bizId, uid]
    );
    if (owner.rowCount === 0) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'not_found' });
    }

    // Negocios de la misma org (antes de borrar bizId, para que la subquery lo encuentre):
    // sus catálogos de artículos/agrupaciones quedan viejos en el caché de 5 min
    // (cacheJson) y en el caché de React Query del frontend una vez que este negocio
    // se borre y sus artículos vuelvan a "Sin Agrupación" del principal.
    const { rows: orgBizRows } = await client.query(
      `SELECT id FROM app_businesses
        WHERE organization_id = (SELECT organization_id FROM app_businesses WHERE id = $1)`,
      [bizId]
    );
    const bizIdsToInvalidate = orgBizRows.length ? orgBizRows.map(r => r.id) : [bizId];

    await client.query(
      `UPDATE app_users SET active_business_id = NULL WHERE id=$1 AND active_business_id=$2`,
      [uid, bizId]
    );

    // ✅ ANTES de eliminar el negocio:
    // Eliminar las agrupaciones que estaban movidas a este subnegocio.
    // El FK tiene ON DELETE SET NULL, así que si dejamos que se ejecute el
    // DELETE del negocio, esas agrupaciones quedarían con moved_to_business_id=NULL
    // y volverían a aparecer en el principal. Por eso las borramos primero.
    const delAgrupaciones = await client.query(
      `DELETE FROM agrupaciones
       WHERE moved_to_business_id = $1
       RETURNING id, nombre`,
      [bizId]
    );
    console.log(`[remove biz=${bizId}] eliminadas ${delAgrupaciones.rowCount} agrupaciones movidas:`,
      delAgrupaciones.rows.map(r => r.nombre));

    // Tablas que apuntan al negocio SIN «ON DELETE CASCADE» (15/12/2026: borrar un local nuevo
    // daba server_error por gestion_equilibrio_variables, que se siembra al crearlo).
    // - Si alguna es de DATOS (ventas, compras, pagos, empleados…) y tiene filas: no se borra,
    //   se avisa (borrar plata registrada no se hace en silencio).
    // - Si son solo de CONFIGURACIÓN (plantillas sembradas, ajustes): se borran primero.
    const TABLAS_DE_DATOS = new Set([
      'gestion_ventas', 'gestion_compras', 'gestion_detalle_compras', 'gestion_compras_huerfanas',
      'gestion_pagos', 'gestion_pagos_proveedor', 'gestion_aplicaciones_pago_proveedor',
      'gestion_pagos_internos', 'gestion_aplicaciones_pago_interno', 'gestion_empleados',
      'gestion_liquidaciones_empleado', 'gestion_facturas_movil', 'gestion_flujo_caja_manual',
      'maxi_purchases_staging', 'kit_pcs',
    ]);
    const { rows: fks } = await client.query(
      `SELECT c.conrelid::regclass::text AS tabla, a.attname AS col
         FROM pg_constraint c
         JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = ANY (c.conkey)
        WHERE c.contype = 'f' AND c.confrelid = 'app_businesses'::regclass
          AND c.confdeltype NOT IN ('c', 'n', 'd')`
    );
    const conDatos = [];
    for (const { tabla, col } of fks) {
      if (!TABLAS_DE_DATOS.has(tabla)) continue;
      const { rows: [r] } = await client.query(`SELECT EXISTS (SELECT 1 FROM ${tabla} WHERE ${col} = $1) AS hay`, [bizId]);
      if (r?.hay) conDatos.push(tabla.replace(/^gestion_/, ''));
    }
    if (conDatos.length) {
      await client.query('ROLLBACK');
      return res.status(409).json({
        error: 'Este local ya tiene datos cargados (ventas, compras, pagos o empleados) y no se puede borrar. Si no lo usás más, desactivalo.',
        code: 'negocio_con_datos',
        tablas: [...new Set(conDatos)],
      });
    }
    for (const { tabla, col } of fks) {
      if (TABLAS_DE_DATOS.has(tabla)) continue;
      await client.query(`DELETE FROM ${tabla} WHERE ${col} = $1`, [bizId]);
    }

    // Ahora sí, eliminar el negocio
    // (las agrupaciones con business_id = bizId se borran por ON DELETE CASCADE)
    const del = await client.query(
      `DELETE FROM app_businesses WHERE id=$1 AND owner_id=$2`,
      [bizId, uid]
    );
    if (del.rowCount === 0) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'not_found' });
    }

    await client.query('COMMIT');
    for (const id of bizIdsToInvalidate) invalidateCacheForBiz(id);
    res.status(204).end();
  } catch (e) {
    await client.query('ROLLBACK');
    console.error('DELETE /businesses/:id error', e);
    res.status(500).json({ error: 'server_error' });
  } finally {
    client.release();
  }
};

/* ───────────────── Maxi: estado y credenciales ───────────────── */
exports.maxiStatus = async (req, res) => {
  try {
    const uid = req.user?.id;
    const bizId =
      Number(req.business?.id) ||
      Number(req.params?.id) ||
      Number(req.headers['x-business-id']);

    if (!uid) return res.status(401).json({ error: 'unauthorized' });
    if (!Number.isFinite(bizId)) return res.status(400).json({ error: 'invalid_business_id' });

    // Antes este chequeo solo miraba owner_id/user_businesses (mecanismos LEGACY) —
    // un admin con acceso real vía user_assignments (el owner le "da" el negocio,
    // el camino moderno que usa el resto de la app a través de getEffectiveRole)
    // nunca aparecía acá, así que esto daba 404 y el front mostraba "Maxi no
    // configurado" aunque sí lo estuviera — el admin veía todo igual que el owner
    // EXCEPTO sincronizar, porque esta pantalla de estado fallaba antes de llegar
    // a mirar el POS. Mismo bug en maxiSave, más abajo.
    const effectiveRole = await getEffectiveRole(uid, bizId);
    if (!effectiveRole) return res.status(404).json({ error: 'not_found' });
    const { rows: access } = await pool.query(
      `SELECT props, created_from FROM app_businesses WHERE id = $1 LIMIT 1`,
      [bizId]
    );
    if (!access[0]) return res.status(404).json({ error: 'not_found' });

    const props = access[0].props || {};
    const mx = props.maxi || {};
    const configured = !!(mx.email && mx.codcli && (mx.pass_enc || mx.password));
    res.json({ ok: true, business_id: bizId, configured, created_from: access[0].created_from || null, email: mx.email || null, codcli: mx.codcli || null });
  } catch (e) {
    console.error('GET /:id/maxi-status error:', e);
    res.status(500).json({ error: 'internal' });
  }
};

exports.maxiSave = async (req, res) => {
  const uid = req.user?.id;
  const bizId = Number(req.params?.id);

  if (!uid) return res.status(401).json({ error: 'unauthorized' });
  if (!bizId || Number.isNaN(bizId)) {
    return res.status(400).json({ error: 'invalid_business_id' });
  }

  const { email, codcli } = req.body || {};
  const password = (req.body?.password ?? req.body?.pass)?.toString().trim() || '';

  console.log('🔐 [maxiSave] Request:', {
    bizId,
    hasEmail: !!email,
    hasCodcli: !!codcli,
    hasPassword: !!password,
    bodyKeys: Object.keys(req.body || {}),
  });

  // ✅ Validar permisos — mismo fix que maxiStatus: el chequeo legacy (owner_id/
  // user_businesses) no veía a un admin con acceso real vía user_assignments.
  // Guardar las credenciales de Maxi queda para owner/admin (no para roles más
  // bajos como staff), igual que el resto de la configuración del negocio.
  const effectiveRole = await getEffectiveRole(uid, bizId);
  if (!effectiveRole || !['owner', 'admin'].includes(effectiveRole)) {
    return res.status(404).json({ error: 'not_found' });
  }

  // ✅ Obtener maxi actual
  const { rows: [biz] } = await pool.query(
    'SELECT props FROM app_businesses WHERE id = $1',
    [bizId]
  );

  const currentMaxi = biz?.props?.maxi || {};

  // ✅ Construir objeto maxi
  const maxi = {
    email: email ? String(email).trim() : currentMaxi.email,
    codcli: codcli ? String(codcli).trim() : currentMaxi.codcli,
  };

  // ✅ Password: nueva o preservar existente
  if (password && password.length > 0) {
    maxi.pass_enc = encryptSecret(password);
  } else if (currentMaxi.pass_enc) {
    maxi.pass_enc = currentMaxi.pass_enc;
  }

  // ✅ Validación final: debe tener al menos email Y codcli
  if (!maxi.email || !maxi.codcli) {
    return res.status(400).json({
      error: 'missing_fields',
      required: ['email', 'codcli'],
      current: {
        hasEmail: !!maxi.email,
        hasCodcli: !!maxi.codcli,
        hasPassword: !!maxi.pass_enc,
      },
    });
  }

  console.log('💾 [maxiSave] Guardando:', {
    email: maxi.email,
    codcli: maxi.codcli,
    hasPassword: !!maxi.pass_enc,
    passwordUpdated: !!password,
  });

  // ✅ Actualizar en DB
  await pool.query(
    `UPDATE app_businesses
        SET props = jsonb_set(COALESCE(props,'{}'::jsonb), '{maxi}', $2::jsonb, true),
            updated_at = NOW()
      WHERE id = $1`,
    [bizId, maxi]
  );

  res.json({
    ok: true,
    maxi: {
      email: maxi.email,
      codcli: maxi.codcli,
      configured: true,
      password_updated: !!password,
    }
  });
};

/* ───────────────── Subida de logo (POST /:id/logo) ───────────────── */
/* ───────────────── Subida de logo (POST /:id/logo) ───────────────── */
exports.uploadLogo = async (req, res, next) => {
  try {
    const biz = req.business;
    if (!biz?.id) return res.status(404).json({ error: 'not_found' });

    const urlFromBody = (req.body?.url || '').trim();
    let publicUrl = urlFromBody || null;

    // ✅ Cloudinary devuelve la URL en req.file.path
    if (req.file && req.file.path) {
      publicUrl = req.file.path; // ✅ URL completa de Cloudinary
      console.log('✅ Logo subido a Cloudinary:', publicUrl);
    }

    if (!publicUrl) {
      return res.status(400).json({ error: 'missing_file_or_url' });
    }

    // ✅ Opcional: Borrar logo anterior de Cloudinary
    try {
      const { rows: prevRows } = await pool.query(
        `SELECT props->'branding'->>'logo_url' AS prev_logo 
         FROM app_businesses WHERE id = $1`,
        [biz.id]
      );

      const prevLogo = prevRows[0]?.prev_logo;

      if (prevLogo && prevLogo.includes('cloudinary.com')) {
        // Extraer public_id de la URL de Cloudinary
        const matches = prevLogo.match(/\/([^\/]+)\.[^.]+$/);
        if (matches && matches[1]) {
          const publicId = `lazarillo/business-logos/${matches[1]}`;
          await cloudinary.uploader.destroy(publicId);
          console.log('🗑️ Logo anterior borrado:', publicId);
        }
      }
    } catch (err) {
      console.warn('⚠️ Error borrando logo anterior:', err);
    }

    await pool.query(`
      UPDATE app_businesses
         SET props = COALESCE(props,'{}'::jsonb)
                    || jsonb_build_object(
                         'branding',
                         COALESCE((props->'branding')::jsonb,'{}'::jsonb)
                         || jsonb_build_object('logo_url',$2::text)
                       ),
             updated_at = now()
       WHERE id=$1
    `, [biz.id, publicUrl]);
    try { invalidateCacheForBiz(biz.id); } catch { /* sin caché */ }

    res.json({ ok: true, business_id: biz.id, logo_url: publicUrl });
  } catch (e) {
    console.error('❌ Error uploadLogo:', e);
    return res.status(500).json({ error: 'logo_save_failed', message: e?.message || e?.error?.message || String(e).slice(0, 300) });
  }
};
/* ───────────────── Maxi: helpers para endpoints públicos de prueba ───────────────── */
async function maxiLogin({ email, pass, codcli }) {
  const res = await fetch(`${MAXI_BASE}/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Accept': 'application/json' },
    body: JSON.stringify({ email, pass, cod_cli: String(codcli) }),
  });
  const j = await res.json().catch(() => ({}));
  if (!(j?.resultCode === 'SUCCESS' && j?.content?.tokenAccess)) {
    const msg = j?.resultDescription || `login_failed_${res.status}`;
    const err = new Error(msg); err.status = 502; throw err;
  }
  return j.content.tokenAccess;
}

async function maxiInvoiceByDate({ token, from, to }) {
  const u = new URL(`${MAXI_BASE}/estadisticas/invoicebydate`);
  u.searchParams.set('from', from);
  u.searchParams.set('to', to);
  const res = await fetch(u, { headers: { Authorization: `Bearer ${token}` } });
  const j = await res.json().catch(() => ({}));
  if (j?.resultCode !== 'SUCCESS') {
    const msg = j?.resultDescription || `fetch_failed_${res.status}`;
    const err = new Error(msg); err.status = 502; throw err;
  }
  const inner = j?.content?.content || j?.content || {};
  const arr = Array.isArray(inner?.facturas) ? inner.facturas : [];
  return arr.map(x => x?.factura).filter(Boolean);
}

// Divide un rango en ventanas de 7 días [from..to] (fechas en UTC)
function chunkRange7d(from, to) {
  const out = [];
  const d0 = new Date(from + 'T00:00:00Z'); // UTC
  const d1 = new Date(to + 'T00:00:00Z');
  if (!(+d0) || !(+d1) || d0 > d1) return out;
  let cur = new Date(d0);
  while (cur <= d1) {
    const end = new Date(cur);
    end.setUTCDate(end.getUTCDate() + 6);
    if (end > d1) end.setTime(d1.getTime());
    const f = ymd(cur);
    const t = ymd(end);
    out.push({ from: f, to: t });
    cur.setUTCDate(cur.getUTCDate() + 7);
  }
  return out;
}

/* ───────────────── Maxi: endpoints públicos de prueba/diagnóstico ───────────────── */
exports.maxiItemsByDate = async (req, res, next) => {
  try {
    const biz = req.business;
    if (!biz) return res.status(404).json({ error: 'not_found' });

    const from = String(req.query?.from || '').slice(0, 10);
    const to = String(req.query?.to || '').slice(0, 10);
    if (!from || !to) return res.status(400).json({ error: 'missing_dates', hint: 'use ?from=YYYY-MM-DD&to=YYYY-MM-DD' });

    const { rows } = await pool.query(`SELECT props FROM app_businesses WHERE id=$1`, [biz.id]);
    const mx = (rows[0]?.props || {}).maxi || {};
    const pass = mx.pass_enc ? decryptSecretCompat(mx.pass_enc) : mx.password;
    if (!(mx.email && pass && mx.codcli)) return res.status(400).json({ error: 'maxi_not_configured' });

    const token = await maxiLogin({ email: mx.email, pass, codcli: mx.codcli });

    const windows = chunkRange7d(from, to);
    const agg = new Map(); // cod_art -> { cod_art, nombre_art, cantidad, total }
    let docs = 0;

    for (const w of windows) {
      const facturas = await maxiInvoiceByDate({ token, from: w.from, to: w.to });
      docs += facturas.length;

      for (const f of facturas) {
        const items = Array.isArray(f.items) ? f.items : [];
        for (const it of items) {
          const cod = Number(it.cod_art ?? it.codigo ?? it.id ?? 0);
          if (!cod) continue;
          const nombre = String(it.nombre_art ?? it.nombre ?? '').trim();
          const q = Number(it.cantidad ?? it.cant ?? 0) || 0;
          const p = Number(it.precio ?? 0) || 0;
          const key = String(cod);
          const cur = agg.get(key) || { cod_art: cod, nombre_art: nombre, cantidad: 0, total: 0 };
          cur.cantidad += q;
          cur.total += q * p;
          if (!cur.nombre_art && nombre) cur.nombre_art = nombre;
          agg.set(key, cur);
        }
      }
    }

    const items = Array.from(agg.values())
      .sort((a, b) => (b.cantidad - a.cantidad) || String(a.nombre_art).localeCompare(String(b.nombre_art)))
      .map(x => ({ ...x, total: r2(x.total) }));

    res.json({
      ok: true,
      range: { from, to },
      windows: windows.length,
      documents: docs,
      items,
      top20: items.slice(0, 20)
    });
  } catch (e) { next(e); }
};

function summarizeInvoices(invoices = []) {
  // Helpers
  const r2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
  const toISODate = (dmy) => {
    // admite 'DD/MM/YYYY' o 'YYYY-MM-DD'
    if (!dmy) return '';
    if (/^\d{4}-\d{2}-\d{2}$/.test(dmy)) return dmy;
    const m = String(dmy).match(/^(\d{2})\/(\d{2})\/(\d{4})$/);
    if (m) {
      const [_, dd, mm, yyyy] = m;
      return `${yyyy}-${mm}-${dd}`;
    }
    return '';
  };

  // Preview (primeros 25), detectando ambos shapes
  const preview = invoices.slice(0, 25).map((row) => {
    // fullinvoicebydate → { factura: {...} }
    if (row?.factura) {
      const f = row.factura;
      return {
        numero: f.numero ?? null,
        fecha: toISODate(f.fecha || f.cabecera?.fecha),
        hora: f.cabecera?.hora ?? null,
        tipo: f.cabecera?.nombre_cpb ?? null,
        cod_cpb: f.cabecera?.cod_cpb ?? null,
        total: Number(f.total ?? f.cabecera?.total ?? 0),
        neto1: Number(f.cabecera?.neto1 ?? 0),
        iva1: Number(f.cabecera?.iva1 ?? 0),
        forma: f.cobro?.forma_cobro_tipo || f.cobro?.nombre || null,
        suc: f.cabecera?.prefijo ?? null,
        anulado: false
      };
    }

    // invoicebydate → { order: { orderData, orderItems } }
    const od = row?.order?.orderData || row?.orderData || null;
    if (od) {
      return {
        numero: od.orderId ?? null,
        fecha: toISODate(od.orderDate),
        hora: od.timeClose || od.timeOpen || null,
        tipo: null,
        cod_cpb: null,
        total: Number(od.totalSales ?? 0),
        neto1: 0,
        iva1: 0,
        forma: null,
        suc: null,
        anulado: false
      };
    }

    // Desconocido → generamos algo estable
    return {
      numero: null,
      fecha: '',
      hora: null,
      tipo: null,
      cod_cpb: null,
      total: 0,
      neto1: 0,
      iva1: 0,
      forma: null,
      suc: null,
      anulado: false
    };
  });

  // Totales por día
  const totalsByDay = {};
  let totalPeriodo = 0;
  let docs = 0;

  for (const row of invoices) {
    let fechaISO = '';
    let totalNum = 0;

    if (row?.factura) {
      const f = row.factura;
      fechaISO = toISODate(f.fecha || f.cabecera?.fecha);
      totalNum = Number(f.total ?? f.cabecera?.total ?? 0) || 0;
    } else if (row?.order?.orderData || row?.orderData) {
      const od = row.order?.orderData || row.orderData;
      fechaISO = toISODate(od.orderDate);
      totalNum = Number(od.totalSales ?? 0) || 0;
    }

    if (fechaISO) {
      totalsByDay[fechaISO] = r2((totalsByDay[fechaISO] || 0) + totalNum);
    }
    totalPeriodo += totalNum;
    docs += 1;
  }

  const byDay = Object.entries(totalsByDay)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([dia, total]) => ({ dia, total }));

  return {
    documents: docs,
    total_periodo: r2(totalPeriodo),
    totals_by_day: byDay,
    sample: preview,
  };
}

exports.maxiRawInvoices = async (req, res, next) => {
  try {
    const biz = req.business;
    if (!biz) return res.status(404).json({ error: 'not_found' });

    const from = String(req.query?.from || '').slice(0, 10);
    const to = String(req.query?.to || '').slice(0, 10);
    if (!from || !to) {
      return res.status(400).json({
        error: 'missing_dates',
        hint: 'use ?from=YYYY-MM-DD&to=YYYY-MM-DD (rango máx. 7 días)'
      });
    }

    // 🔐 Usa el mismo flujo que el probe: bearer cacheado + endpoint correcto
    const bearer = await getBearer(biz.id, req);
    const payload = await fetchInvoiceByDate(from, to, bearer);

    // 🧩 Normaliza a un array de "factura" (sirve para el summarize)
    const invoices = extractFacturas(payload) || [];

    return res.json({
      ok: true,
      range: { from, to },
      raw_count: invoices.length,
      summary: summarizeInvoices(invoices),
      // raw: invoices // <-- habilitar solo para debug puntual
    });
  } catch (e) {
    next(e);
  }
};

/* ───────────────── Árbol de artículos (desde DB propia) ───────────────── */
exports.getArticlesTree = async (req, res, next) => {
  try {
    const businessId = Number(req.params.businessId);
    const tree = await fetchArticlesTree(businessId);
    res.json({ ok: true, tree });
  } catch (e) { next(e); }
};

/* ───────────────── Branding: setear URL directa ───────────────── */
exports.setBrandingUrl = async (req, res, next) => {
  try {
    const biz = req.business;
    const { logo_url } = req.body || {};
    const val = (typeof logo_url === 'string' && logo_url.trim()) ? logo_url.trim() : null;

    await require('../config/db').query(`
      UPDATE app_businesses
         SET props = COALESCE(props,'{}'::jsonb)
                   || jsonb_build_object('branding',
                        COALESCE((props->'branding')::jsonb, '{}'::jsonb)
                        || jsonb_build_object('logo_url', $2)
                      )
       WHERE id = $1
    `, [biz.id, val]);
    try { invalidateCacheForBiz(biz.id); } catch { /* sin caché */ }

    res.json({ ok: true, url: val, business_id: biz.id });
  } catch (e) { next(e); }
};

// ⬇️ ya los tenés arriba importados, los reutilizamos:
// const { ensureInitialBackfillOnce, runDailyAuto } = require('../services/salesSyncPolicy');
// const { fetchSalesRanged } = require('../services/maxiSalesService');
// const { upsertSalesBatch } = require('../services/salesStore');

/**
 * POST /api/businesses/:id/sync-sales-7d
 * Backfill inicial (7 días hasta AYER). Útil para forzar primer llenado.
 */
exports.syncSalesLast7d = async (req, res, next) => {
  try {
    const biz = req.business;
    const out = await require('../services/salesSyncPolicy')
      .ensureInitialBackfillOnce({ businessId: biz.id, req });
    res.json({ ok: true, mode: 'initial_backfill_7d', ...out });
  } catch (e) { next(e); }
};


/**
 * POST /api/businesses/:id/sync-sales?mode=auto|range|backfill_30d&from=YYYY-MM-DD&to=YYYY-MM-DD
 * - auto: incremental desde el último día hasta AYER
 * - range: fuerza un rango arbitrario (clamp a AYER), guarda en DB y recalcula agregados
 * - backfill_30d: igual a auto, pero si no hay datos hace backfill de 30 días
 */
exports.syncSales = async (req, res, next) => {
  try {
    const biz = req.business;
    if (!biz?.id) return res.status(404).json({ error: 'not_found' });

    const mode = String(req.query.mode || 'auto').toLowerCase();

    // Modo incremental diario: desde el último día sincronizado +1 hasta AYER (idempotente)
    if (mode === 'auto') {
      const out = await runDailyAuto({ businessId: biz.id, req });
      return res.json({ ok: true, business_id: biz.id, mode, ...out });
    }

    // Alias de “backfill_30d”: delega en la misma política que resuelve el primer backfill y luego incremental
    if (mode === 'backfill_30d') {
      const out = await runDailyAuto({ businessId: biz.id, req });
      return res.json({ ok: true, business_id: biz.id, mode, ...out });
    }

    // Rango arbitrario: trae crudo desde Maxi (clamp interno a AYER), normaliza y hace UPSERT
    if (mode === 'range') {
      const from = String(req.query.from || '').slice(0, 10);
      const to = String(req.query.to || '').slice(0, 10);
      if (!from || !to) {
        return res.status(400).json({ error: 'invalid_range', hint: 'use from=YYYY-MM-DD&to=YYYY-MM-DD' });
      }

      const rawFacturas = await fetchSalesRanged({ businessId: biz.id, from, to, req });
      const upsertOut = await upsertSalesBatch(biz.id, rawFacturas);

      return res.json({
        ok: true,
        business_id: biz.id,
        mode,
        from,
        to,
        fetched: rawFacturas.length,
        ...upsertOut, // { upserted, updated, minDay, maxDay, touchedDays? }
      });
    }

    return res.status(400).json({ error: 'invalid_mode', allowed: ['auto', 'range', 'backfill_30d'] });
  } catch (e) {
    next(e);
  }
};

exports.rebuildForBusiness = async (req, res, next) => {
  try {
    const businessId = Number(req.params.businessId || req.params.id);
    if (!businessId) {
      return res.status(400).json({
        error: 'bad_request',
        message: 'businessId inválido',
      });
    }

    await rebuildArticleMapFromAppArticles(businessId);

    res.json({
      ok: true,
      business_id: businessId,
    });
  } catch (err) {
    next(err);
  }
};

// controllers/businessController.js

exports.saveMaxiCredentials = async (req, res, next) => {
  try {
    const businessId = Number(req.params.id);
    if (!Number.isFinite(businessId)) {
      return res.status(400).json({ error: 'invalid_business_id' });
    }

    console.log('[maxi-credentials] body recibido:', req.body);

    let { email, password, codcli } = req.body || {};

    email = (email || '').trim();
    codcli = (codcli || '').trim();
    password = (password || '').trim();

    // Traemos el negocio para ver si ya tiene pass
    const { rows } = await pool.query(
      'SELECT props FROM app_businesses WHERE id = $1',   // 👈 asegurate que ya esté app_businesses acá
      [businessId]
    );
    if (!rows.length) {
      return res.status(404).json({ error: 'business_not_found' });
    }

    const props = rows[0].props || {};
    const maxiPrev = props.maxi || {};
    const hadPrevPass = !!maxiPrev.pass_enc;             // 👈 usamos pass_enc

    // Validaciones mínimas
    if (!email || !codcli) {
      return res
        .status(400)
        .json({ error: 'missing_fields', detail: 'email y codcli son requeridos' });
    }

    // Password:
    // - si ya había una guardada y ahora viene vacío → mantenemos la anterior
    // - si NO había ninguna y viene vacío → error
    let passEnc = maxiPrev.pass_enc || null;
    if (password) {
      passEnc = encryptSecret(password);                // 👈 CAMBIO IMPORTANTE
    } else if (!hadPrevPass) {
      return res.status(400).json({
        error: 'missing_fields',
        detail: 'password requerida la primera vez que configurás Maxi',
      });
    }

    const newMaxiCfg = {
      ...maxiPrev,
      email,
      codcli,
      pass_enc: passEnc,                                 // 👈 mismo nombre que usa todo el resto del código
    };

    const newProps = {
      ...props,
      maxi: newMaxiCfg,
    };

    await pool.query(
      'UPDATE app_businesses SET props = $2, updated_at = NOW() WHERE id = $1',
      [businessId, newProps]
    );

    return res.json({ ok: true, business_id: businessId });
  } catch (e) {
    console.error('saveMaxiCredentials error', e);
    next(e);
  }
};

exports.listMine = async (req, res) => {
  try {
    const uid = req.user?.id;
    if (!uid) return res.status(401).json({ error: 'unauthorized' });

    // Negocios accesibles via:
    //  1) owner_id (legacy)
    //  2) user_businesses (legacy)
    //  3) user_assignments scope='business'
    //  4) user_assignments scope='organization' → expandido a todos sus negocios
    const { rows } = await pool.query(`
      WITH propios AS (
        SELECT b.id
          FROM app_businesses b
         WHERE b.owner_id = $1

        UNION
        SELECT ub.business_id AS id
          FROM user_businesses ub
         WHERE ub.user_id = $1

        UNION
        SELECT ua.scope_id AS id
          FROM user_assignments ua
         WHERE ua.user_id = $1
           AND ua.scope_type = 'business'
           AND ua.revoked_at IS NULL

        UNION
        SELECT b.id
          FROM user_assignments ua
          JOIN app_businesses b ON b.organization_id = ua.scope_id
         WHERE ua.user_id = $1
           AND ua.scope_type = 'organization'
           AND ua.revoked_at IS NULL
      ),
      -- 5) Soporte Lazarillo: los super usuarios ven las cuentas con soporte activo (Diego 16/11/2026)
      soporte AS (
        SELECT b.id
          FROM app_businesses b
          JOIN organizations o ON o.id = b.organization_id AND o.soporte_activo
          JOIN app_users u ON u.id = $1 AND u.es_superusuario
      ),
      accessible AS (SELECT id FROM propios UNION SELECT id FROM soporte)
      SELECT DISTINCT
             b.id, b.name, b.slug, b.props, b.owner_id,
             b.organization_id, b.created_from, b.created_at,
             o.name AS organization_name,
             (b.id NOT IN (SELECT id FROM propios)) AS soporte,
             coalesce(ow.display_name, ow.name, ow.email) AS owner_nombre
        FROM app_businesses b
        JOIN accessible a ON a.id = b.id
        LEFT JOIN organizations o ON o.id = b.organization_id
        LEFT JOIN app_users ow ON ow.id = b.owner_id
       -- Los negocios pausados (dados de baja) no aparecen en el selector: nadie los puede usar
       -- y se reactivan desde Panel super › Funciones por negocio (Diego 16/12/2026).
       WHERE b.paused_at IS NULL
       ORDER BY b.created_at ASC
    `, [uid]);

    res.json({ items: rows.map(attachBranding) });
  } catch (e) {
    console.error('GET /api/businesses error:', e);
    res.status(500).json({ error: 'internal' });
  }
};
