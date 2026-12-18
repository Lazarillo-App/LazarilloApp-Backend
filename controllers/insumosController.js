// controllers/insumosController.js
const pool = require('../config/db');
const { parse } = require('csv-parse/sync');
const getBusinessId = require('../utils/getBusinessId');
const {
  fetchMaxiInsumos,
  normalizarInsumosMaxi,
  fetchMaxiInsumosRubros,
  normalizarInsumosRubros,
} = require('../services/maxiSuppliesService');
const { recalcularCostoRecetas, propagarCostoInsumo } = require('../services/costoRecetaService');
const { getConImpuestos, importeSql } = require('../services/precioCosteoInsumos');
const { upsertFromMaxi } = require('../repos/insumosRepo');
const insumosRubrosRepo = require('../repos/insumosRubrosRepo');
const { autoAssignNewInsumos } = require('../services/autoAssignNewInsumos');
const { notifyAutoAssign } = require('../services/notificationService');
const {
  createSyncNotificationForBusinessUsers,
  avisarAlEquipoSinEsperar,
} = require('../services/notificationService');
const { logAudit, computeDiff } = require('../services/audit/auditLog');

// ===================== HELPERS COMPARTIDOS ====================
const num = (v) => (v === null || v === undefined || v === '' ? null : Number(v));

const ALLOWED_ORDER_BY = ['nombre', 'codigo_maxi', 'rubro', 'unidad_med', 'precio_ref', 'created_at'];

function sendError(res, status, message) {
  return res.status(status).json({ ok: false, error: message });
}

// La agrupación puede ser de cualquier negocio de la MISMA organización: los insumos viven en
// el negocio principal y «Mover a VARIOS» desde un subnegocio (ej. Container FC → VARIOS de
// Container Bar) daba 404 «No se pudo mover el rubro» (Diego 11/11/2026).
async function assertGroup(executor, bizId, groupId) {
  const orgIds = await getOrgBizIds(bizId, executor);
  const ids = (orgIds && orgIds.length ? orgIds : [bizId]).map(Number);
  const r = await executor.query(
    'SELECT 1 FROM insumo_groups WHERE id = $1 AND business_id = ANY($2::int[])',
    [groupId, ids]
  );
  return (r.rowCount || 0) > 0;
}

if (process.env.NODE_ENV !== 'production') {
  console.log('💡 insumosController.js cargado (es_elaborado como fuente de verdad)');
}

// Conversión de unidad para recálculo de costo (espejo básico del front)
function factorConversion(from, to) {
  const norm = (u) => {
    const n = String(u || 'u').toLowerCase().trim();
    return { k: 'kg', g: 'gr', l: 'lt', cc: 'ml' }[n] || n;
  };
  // "oz" acá es SIEMPRE onza fluida (volumen) — nunca onza de peso. No va en PESO.
  const PESO = { gr: 1, kg: 1000, lb: 453.59 };
  const VOLUM = { ml: 1, lt: 1000, oz: 30 };
  const f = norm(from), t = norm(to);
  if (f === t) return 1;
  if (PESO[f] !== undefined && PESO[t] !== undefined) return PESO[f] / PESO[t];
  if (VOLUM[f] !== undefined && VOLUM[t] !== undefined) return VOLUM[f] / VOLUM[t];
  // cruce peso↔volumen (densidad 1)
  const baseF = PESO[f] !== undefined ? PESO[f] : VOLUM[f];
  const baseT = PESO[t] !== undefined ? PESO[t] : VOLUM[t];
  if (baseF !== undefined && baseT !== undefined) return baseF / baseT;
  return 1;
}

// Resuelve todos los business_id de la organización a la que pertenece un negocio.
// Las compras son per-business pero el costo de reposición es org-wide:
// el "último comprobante" se busca entre todos los negocios de la org.
async function getOrgBizIds(bizId, db = pool) {
  const { rows } = await db.query(
    `SELECT id FROM app_businesses
      WHERE organization_id = (
        SELECT organization_id FROM app_businesses WHERE id = $1
      )`,
    [bizId]
  );
  const ids = rows.map((r) => Number(r.id)).filter(Boolean);
  return ids.length ? ids : [Number(bizId)];  // fallback: el propio negocio (independiente sin org)
}

// ===================== INSUMOS: LISTAR =====================
exports.listar = async (req, res) => {
  try {
    const {
      page = 1,
      limit = 500000,
      search = '',
      rubro,
      unidadMed,
      origen,
      orderBy = 'nombre',
      order = 'ASC',
      elaborados,
      estado,
      sinAgrupacion,
      groupId,
    } = req.query;

    const businessId = getBusinessId(req);
    if (!businessId) {
      return res.status(400).json({ ok: false, error: 'Negocio activo requerido' });
    }

    const where = [];
    const params = [];

    params.push(businessId);
    where.push(`i.business_id = $${params.length}`);

    if (search) {
      params.push(`%${search}%`, `%${search}%`);
      where.push(
        `(i.nombre ILIKE $${params.length - 1} OR i.codigo_maxi ILIKE $${params.length})`
      );
    }

    if (rubro) {
      params.push(String(rubro));
      where.push(`i.rubro = $${params.length}`);
    }

    if (unidadMed) {
      params.push(unidadMed);
      where.push(`i.unidad_med = $${params.length}`);
    }

    if (origen) {
      params.push(origen);
      where.push(`i.origen = $${params.length}`);
    }

    if (estado === 'activo') {
      where.push(`i.estado IN ('activo','pendiente_aprobacion')`);
    } else if (estado && estado !== 'all') {
      params.push(estado);
      where.push(`i.estado = $${params.length}`);
    }

    if (groupId) {
      params.push(Number(groupId));
      where.push(`
        EXISTS (
          SELECT 1
          FROM insumo_group_items gi2
          JOIN insumo_groups g2 ON g2.id = gi2.group_id
          WHERE gi2.insumo_id = i.id
            AND g2.id = $${params.length}
            AND g2.business_id = i.business_id
        )
      `);
    }

    if (sinAgrupacion === 'true') {
      where.push(`
        NOT EXISTS (
          SELECT 1
          FROM insumo_group_items gi3
          JOIN insumo_groups g3 ON g3.id = gi3.group_id
          WHERE gi3.insumo_id = i.id
            AND g3.business_id = i.business_id
        )
      `);
    }

    // Elaborado = tiene receta activa. Única fuente de verdad.
    const tieneRecetaSQL = `EXISTS (
      SELECT 1 FROM recetas r_el
      WHERE r_el.insumo_id = i.id
        AND r_el.business_id = i.business_id
        AND r_el.active = TRUE
    )`;

    if (elaborados === 'true') where.push(tieneRecetaSQL);
    if (elaborados === 'false') where.push(`NOT ${tieneRecetaSQL}`);

    const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : '';
    const hardLimit = Math.min(Math.max(Number(limit), 1), 500000);
    const offset = (Number(page) - 1) * hardLimit;

    const safeOrderBy = ALLOWED_ORDER_BY.includes(orderBy) ? orderBy : 'nombre';
    const safeOrder = order === 'DESC' ? 'DESC' : 'ASC';
    const orderBySql = safeOrderBy.includes('.') ? safeOrderBy : `i.${safeOrderBy}`;

    // Compras org-wide: los insumos viven en el negocio raíz, pero las compras se
    // registran por sucursal/subnegocio (`purchase_items.business_id` real de la
    // transacción) — igual criterio que getOrgBizIds documenta y ya usa costeo de
    // reposición. Filtrar acá solo por `i.business_id` (el raíz) hacía que un insumo
    // comprado nada más en un subnegocio (ej. "Ramos") apareciera siempre con
    // cantidad_compras=0 y fecha_ultima_compra=null, aunque sí tuviera compras.
    // OJO: no empujar a `params` acá — ese array también lo usa countRes (con un
    // whereSql que no referencia este placeholder); agregarlo ahí desalinea la
    // cantidad de binds vs. los "$n" de esa consulta ("bind message supplies N
    // parameters, but prepared statement requires N-1"). orgBizIds va SOLO en los
    // values de dataRes, calculado sobre su propio array.
    const orgBizIds = await getOrgBizIds(businessId);
    const orgIdx = params.length + 1;
    const importeUlt = importeSql('pi_ult', await getConImpuestos(businessId));

    const [dataRes, countRes] = await Promise.all([
      pool.query(
        `
        SELECT 
          i.*,
          ir.nombre as rubro_nombre,
          ir.es_elaborador,
          lc.precio_promedio,
          lc.precio_ultima_compra,
          lc.fecha_ultima_compra,
          lc.cantidad_compras,
          rc.receta_updated_at,
          rc.receta_rend_unidad,
          rc.receta_rend_peso,
          rc.receta_unidad_peso,
          rc.receta_porciones,
          rc.receta_costo_unitario,
          -- Costo por local (insumo_costos_local): { "<business_id>": precio }. El modal de receta
          -- costea con el del local de la receta, igual que el servidor (propagarCostoInsumo).
          (SELECT json_object_agg(icl.business_id, icl.precio)
             FROM insumo_costos_local icl
            WHERE icl.insumo_id = i.id) AS costos_locales,
          CASE
            WHEN i.costo_preferido IS NOT NULL THEN i.costo_preferido
            WHEN rc.receta_updated_at IS NULL THEN 'compra'
            WHEN lc.fecha_ultima_compra IS NULL THEN 'elaboracion'
            WHEN lc.fecha_ultima_compra > rc.receta_updated_at THEN 'compra'
            ELSE 'elaboracion'
          END AS costo_efectivo_origen,
          COALESCE(
            json_agg(
              DISTINCT jsonb_build_object(
                'id', g.id,
                'nombre', g.nombre
              )
            ) FILTER (WHERE g.id IS NOT NULL),
            '[]'::json
          ) as grupos,
          (SELECT COUNT(DISTINCT ri.receta_id)::int
             FROM receta_items ri
             JOIN recetas r2 ON r2.id = ri.receta_id
            WHERE ri.insumo_id = i.id
              AND r2.business_id = i.business_id
              AND r2.active = TRUE) AS en_recetas
        FROM insumos i
        LEFT JOIN insumo_rubros ir 
          ON ir.business_id = i.business_id 
          AND ir.codigo::text = i.rubro
        LEFT JOIN insumo_group_items gi ON gi.insumo_id = i.id
        LEFT JOIN insumo_groups g ON g.id = gi.group_id AND g.business_id = i.business_id
        LEFT JOIN LATERAL (
          SELECT
            ROUND(AVG(CASE WHEN pi_all.fecha >= CURRENT_DATE - INTERVAL '90 days' THEN pi_all.precio END)::numeric, 4) AS precio_promedio,
            -- Costo REAL del último comprobante (mismo criterio que estadoBonificacion /
            -- recalcularBonificaciones): importe total del comprobante ÷ unidades
            -- recibidas (facturadas + bonificadas). Antes tomaba solo pi_ult.precio de la
            -- última línea facturada, ignorando las unidades en $0 de esa misma compra —
            -- con una promo 2x1, eso daba el precio de lista completo en vez del costo
            -- promediado real, e "última compra (auto)" terminaba costeando la receta más
            -- caro que la compra que le dio origen.
            (SELECT CASE WHEN SUM(pi_ult.cantidad) > 0
                     THEN ROUND((SUM(${importeUlt}) / SUM(pi_ult.cantidad))::numeric, 4)
                     ELSE NULL END
             FROM purchase_items pi_ult
             JOIN purchases p_ult ON p_ult.id = pi_ult.purchase_id
             WHERE pi_ult.insumo_id = i.id AND pi_ult.business_id = ANY($${orgIdx}::int[])
             GROUP BY p_ult.factura_key, p_ult.proveedor_id
             ORDER BY MAX(p_ult.fecha) DESC, MAX(p_ult.id) DESC
             LIMIT 1) AS precio_ultima_compra,
            MAX(pi_all.fecha) AS fecha_ultima_compra,
            COUNT(*)::int AS cantidad_compras
          FROM purchase_items pi_all
          WHERE pi_all.insumo_id = i.id
            AND pi_all.business_id = ANY($${orgIdx}::int[])
            AND pi_all.precio > 0
        ) lc ON true
        LEFT JOIN LATERAL (
          SELECT
            r.updated_at         AS receta_updated_at,
            r.rendimiento_unidad AS receta_rend_unidad,
            r.rendimiento_peso   AS receta_rend_peso,
            r.unidad_peso        AS receta_unidad_peso,
            r.porciones          AS receta_porciones,
            r.costo_unitario     AS receta_costo_unitario
          FROM recetas r
          WHERE r.insumo_id = i.id
            AND r.business_id = i.business_id
            AND r.active = TRUE
          ORDER BY r.updated_at DESC
          LIMIT 1
        ) rc ON true
        ${whereSql}
        GROUP BY i.id, ir.nombre, ir.es_elaborador, lc.precio_promedio, lc.precio_ultima_compra, lc.fecha_ultima_compra, lc.cantidad_compras, rc.receta_updated_at, rc.receta_rend_unidad, rc.receta_rend_peso, rc.receta_unidad_peso, rc.receta_porciones, rc.receta_costo_unitario
        ORDER BY ${orderBySql} ${safeOrder}
        LIMIT $${orgIdx + 1}
        OFFSET $${orgIdx + 2}
        `,
        [...params, orgBizIds, hardLimit, offset]
      ),
      pool.query(
        `
        SELECT COUNT(DISTINCT i.id)::int AS total 
        FROM insumos i
        LEFT JOIN insumo_rubros ir 
          ON ir.business_id = i.business_id 
          AND ir.codigo::text = i.rubro
        ${whereSql}
        `,
        params
      ),
    ]);

    res.json({
      ok: true,
      data: dataRes.rows,
      pagination: {
        page: Number(page),
        limit: hardLimit,
        total: countRes.rows[0].total,
      },
    });
  } catch (e) {
    console.error('listar error:', e);
    res.status(500).json({ ok: false, error: e.message });
  }
};

// ===================== VISTA DE ÁRBOL (RUBROS) =====================
exports.getTreeView = async (req, res) => {
  try {
    const businessId = getBusinessId(req);
    if (!businessId) {
      return res.status(400).json({ ok: false, error: 'Negocio activo requerido' });
    }

    const { rows: rubros } = await pool.query(
      `
      SELECT 
        ir.codigo,
        ir.nombre,
        ir.es_elaborador,
        COUNT(i.id) FILTER (WHERE i.es_elaborado = true)::int            AS count_elaborados,
        COUNT(i.id) FILTER (WHERE i.es_elaborado = false OR i.es_elaborado IS NULL)::int AS count_no_elaborados
      FROM insumo_rubros ir
      LEFT JOIN insumos i 
        ON i.business_id = ir.business_id 
        AND i.rubro = ir.codigo::text
        AND i.estado = 'activo'
      WHERE ir.business_id = $1
      GROUP BY ir.codigo, ir.nombre, ir.es_elaborador
      ORDER BY ir.nombre ASC
      `,
      [businessId]
    );

    const { rows: sinAgrupar } = await pool.query(
      `
      SELECT COUNT(*)::int as count
      FROM insumos i
      WHERE i.business_id = $1
        AND i.estado = 'activo'
        AND NOT EXISTS (
          SELECT 1
          FROM insumo_group_items gi
          JOIN insumo_groups g ON g.id = gi.group_id
          WHERE gi.insumo_id = i.id
            AND g.business_id = i.business_id
        )
      `,
      [businessId]
    );

    const totalElaborados = rubros.reduce((sum, r) => sum + (r.count_elaborados || 0), 0);
    const totalNoElaborados = rubros.reduce((sum, r) => sum + (r.count_no_elaborados || 0), 0);

    const rubrosConElaborados = rubros
      .filter(r => r.count_elaborados > 0)
      .map(r => ({ ...r, count_insumos: r.count_elaborados }));

    const rubrosConNoElaborados = rubros
      .filter(r => r.count_no_elaborados > 0)
      .map(r => ({ ...r, count_insumos: r.count_no_elaborados }));

    res.json({
      ok: true,
      data: {
        elaborados: {
          count: totalElaborados,
          rubros: rubrosConElaborados,
        },
        no_elaborados: {
          count: totalNoElaborados,
          rubros: rubrosConNoElaborados,
        },
        sin_agrupar: {
          count: sinAgrupar[0].count,
        },
      },
    });
  } catch (e) {
    console.error('getTreeView error:', e);
    res.status(500).json({ ok: false, error: e.message });
  }
};

// ===================== ESTADÍSTICAS DEL SIDEBAR =====================
exports.getStats = async (req, res) => {
  try {
    const businessId = getBusinessId(req);
    if (!businessId) {
      return res.status(400).json({ ok: false, error: 'Negocio activo requerido' });
    }

    const { rows } = await pool.query(
      `
      SELECT
        COUNT(*)::int                                                        AS total,
        COUNT(*) FILTER (WHERE estado = 'activo')::int                      AS activos,
        COUNT(*) FILTER (WHERE estado = 'discontinuado')::int               AS discontinuados,
        COUNT(*) FILTER (WHERE origen = 'maxi')::int                        AS de_maxi,
        COUNT(*) FILTER (WHERE origen = 'manual')::int                      AS manuales,
        COUNT(*) FILTER (WHERE es_elaborado = true)::int                    AS elaborados,
        COUNT(*) FILTER (WHERE es_elaborado = false OR es_elaborado IS NULL)::int AS no_elaborados,
        COUNT(*) FILTER (WHERE es_elaborado_manual = true)::int             AS sobrescritos_manualmente,
        COUNT(*) FILTER (
          WHERE NOT EXISTS (
            SELECT 1 FROM insumo_group_items gi
            JOIN insumo_groups g ON g.id = gi.group_id
            WHERE gi.insumo_id = insumos.id
              AND g.business_id = insumos.business_id
          )
        )::int AS sin_agrupar
      FROM insumos
      WHERE business_id = $1
      `,
      [businessId]
    );

    res.json({
      ok: true,
      data: rows[0],
    });
  } catch (e) {
    console.error('getStats error:', e);
    res.status(500).json({ ok: false, error: e.message });
  }
};

// ===================== TOGGLE ELABORADO =====================
exports.toggleElaborado = async (req, res) => {
  try {
    const { id } = req.params;
    const businessId = getBusinessId(req);
    if (!businessId) {
      return res.status(400).json({ ok: false, error: 'Negocio activo requerido' });
    }

    const { es_elaborado } = req.body;
    if (typeof es_elaborado !== 'boolean') {
      return res.status(400).json({ ok: false, error: 'es_elaborado debe ser boolean' });
    }

    const { rows } = await pool.query(
      `
      UPDATE insumos
      SET
        es_elaborado        = $1,
        es_elaborado_manual = true,
        updated_at          = NOW()
      WHERE id = $2 AND business_id = $3
      RETURNING *
      `,
      [es_elaborado, id, businessId]
    );

    if (!rows.length) {
      return res.status(404).json({ ok: false, error: 'Insumo no encontrado' });
    }

    res.json({
      ok: true,
      data: rows[0],
      message: es_elaborado ? 'Insumo marcado como elaborado' : 'Insumo marcado como no elaborado',
    });
  } catch (e) {
    console.error('toggleElaborado error:', e);
    res.status(500).json({ ok: false, error: e.message });
  }
};

exports.toggleElaboradoBulk = async (req, res) => {
  try {
    const businessId = getBusinessId(req);
    if (!businessId) {
      return res.status(400).json({ ok: false, error: 'Negocio activo requerido' });
    }

    const { insumo_ids, es_elaborado } = req.body;
    if (!Array.isArray(insumo_ids) || !insumo_ids.length) {
      return res.status(400).json({ ok: false, error: 'insumo_ids debe ser un array no vacío' });
    }
    if (typeof es_elaborado !== 'boolean') {
      return res.status(400).json({ ok: false, error: 'es_elaborado debe ser boolean' });
    }

    const { rowCount } = await pool.query(
      `
      UPDATE insumos
      SET
        es_elaborado        = $1,
        es_elaborado_manual = true,
        updated_at          = NOW()
      WHERE id = ANY($2::int[]) AND business_id = $3
      `,
      [es_elaborado, insumo_ids, businessId]
    );

    res.json({
      ok: true,
      updated: rowCount,
      message: `${rowCount} insumo(s) actualizado(s)`,
    });
  } catch (e) {
    console.error('toggleElaboradoBulk error:', e);
    res.status(500).json({ ok: false, error: e.message });
  }
};

// 'mayuscula' → TODO MAYÚSCULA. 'titulo' → solo la primera letra del nombre en
// mayúscula, el resto en minúscula (pedido explícito, no "Title Case" por
// palabra). Misma función que articulosABMController — no compartida en un
// helper común a propósito, para no acoplar los dos controllers por esto.
function normalizarNombreFn(formato) {
  return (s) => {
    const t = String(s || '').trim();
    if (!t) return t;
    if (formato === 'mayuscula') return t.toUpperCase();
    return t.charAt(0).toUpperCase() + t.slice(1).toLowerCase();
  };
}

// POST /insumos/normalizar-nombres — Body: { formato: 'mayuscula' | 'titulo' }
// La sync de insumos es aditiva (nunca vuelve a tocar el nombre de un insumo
// ya existente — ver upsertFromMaxi), así que acá no hace falta ningún truco
// de protección: se actualiza el nombre directo y queda así para siempre.
exports.normalizarNombres = async (req, res) => {
  try {
    const businessId = getBusinessId(req);
    if (!businessId) return res.status(400).json({ ok: false, error: 'Negocio activo requerido' });
    const formato = req.body?.formato === 'mayuscula' ? 'mayuscula' : 'titulo';
    const transform = normalizarNombreFn(formato);

    const { rows } = await pool.query(
      `SELECT id, nombre FROM insumos WHERE business_id = $1`,
      [businessId]
    );

    let cambiados = 0;
    for (const r of rows) {
      const nuevo = transform(r.nombre);
      if (nuevo && nuevo !== r.nombre) {
        await pool.query(`UPDATE insumos SET nombre = $1, updated_at = NOW() WHERE id = $2`, [nuevo, r.id]);
        cambiados++;
      }
    }

    // Rubros del catálogo (insumo_rubros.nombre — la mayoría de los insumos
    // referencian el rubro por código, así que alcanza con renombrar acá).
    const { rows: rubroRows } = await pool.query(
      `SELECT id, nombre FROM insumo_rubros WHERE business_id = $1`,
      [businessId]
    );
    for (const r of rubroRows) {
      const nuevo = transform(r.nombre);
      if (nuevo && nuevo !== r.nombre) {
        await pool.query(`UPDATE insumo_rubros SET nombre = $1, updated_at = NOW() WHERE id = $2`, [nuevo, r.id]);
        cambiados++;
      }
    }

    // Rubros "huérfanos": insumos.rubro guarda el nombre tal cual cuando no
    // matcheó ningún código del catálogo (ver crearManual).
    const { rows: rubroHuerfanoRows } = await pool.query(
      `SELECT DISTINCT rubro FROM insumos
        WHERE business_id = $1 AND rubro IS NOT NULL AND rubro != ''
          AND rubro NOT IN (SELECT codigo::text FROM insumo_rubros WHERE business_id = $1)`,
      [businessId]
    );
    for (const { rubro } of rubroHuerfanoRows) {
      const nuevo = transform(rubro);
      if (nuevo && nuevo !== rubro) {
        await pool.query(
          `UPDATE insumos SET rubro = $1, updated_at = NOW() WHERE business_id = $2 AND rubro = $3`,
          [nuevo, businessId, rubro]
        );
        cambiados++;
      }
    }

    await logAudit(null, {
      userId: req.user?.id || null, businessId,
      entityType: 'insumo', entityId: 0,
      action: 'update',
      diff: { after: { normalizarNombres: formato, cambiados } },
      metadata: { formato, cambiados, bulk: true },
    });

    const { invalidateCacheForBiz } = require('../middleware/cacheJson');
    invalidateCacheForBiz(businessId);

    return res.json({ ok: true, cambiados });
  } catch (e) {
    console.error('normalizarNombres error:', e);
    res.status(500).json({ ok: false, error: e.message });
  }
};

// ===================== INSUMOS: CRUD BÁSICO =====================
exports.crearManual = async (req, res) => {
  try {
    const businessId = getBusinessId(req);
    if (!businessId) {
      return res.status(400).json({ ok: false, error: 'Negocio activo requerido' });
    }

    const b = req.body || {};
    if (!b.nombre?.trim()) {
      return res.status(400).json({ ok: false, error: 'Nombre requerido' });
    }

    // SKU externo del PDV si viene; sino queda null y se genera provisorio post-insert
    const skuExterno = (b.skuExterno && String(b.skuExterno).trim()) || null;

    // Si el usuario puso un SKU externo, verificar que no exista ya ese código.
    // El codigo_maxi es la llave de fusión con MaxiRest: si ya existe, no se puede
    // duplicar — el usuario debe editar el insumo existente. La fusión con Maxi
    // ocurre automáticamente en el sync cuando llega ese código.
    if (b.skuExterno && String(b.skuExterno).trim()) {
      const codigo = String(b.skuExterno).trim();
      const { rows: dupCodigo } = await pool.query(
        `SELECT id, nombre, origen FROM insumos
          WHERE business_id = $1 AND codigo_maxi = $2
          LIMIT 1`,
        [businessId, codigo]
      );
      if (dupCodigo.length) {
        const ex = dupCodigo[0];
        return res.status(409).json({
          ok: false,
          error: `Ya existe un insumo con el código ${codigo}: "${ex.nombre}"${ex.origen === 'maxi' ? ' (sincronizado de Maxi)' : ''}. Editá ese insumo en lugar de crear uno nuevo.`,
          existing: { id: ex.id, codigo_maxi: codigo, origen: ex.origen },
        });
      }
    }

    // Resolver el rubro: si viene como NOMBRE, convertirlo a CÓDIGO para
    // que quede consistente con los insumos de Maxi (que guardan código).
    // Así el JOIN ir.codigo::text = i.rubro los agrupa en el mismo rubro.
    // Se resuelve ANTES del chequeo de duplicados para que la comparación
    // por rubro también use el código, igual que los insumos ya existentes.
    let rubroFinal = b.rubro ?? null;
    if (rubroFinal) {
      const { rows: rubroRows } = await pool.query(
        `SELECT codigo FROM insumo_rubros
          WHERE business_id = $1 AND lower(trim(nombre)) = lower(trim($2))
          LIMIT 1`,
        [businessId, rubroFinal]
      );
      if (rubroRows.length) {
        rubroFinal = String(rubroRows[0].codigo);   // guardar el código
      } else {
        // Rubro nuevo: se registra en insumo_rubros con el siguiente código libre, así
        // aparece en la lista de rubros y la tabla lo agrupa (sino el insumo queda fuera de vista)
        const { rows: maxRows } = await pool.query(
          `SELECT GREATEST(COALESCE(MAX(codigo), 0) + 1, 9000) AS siguiente FROM insumo_rubros WHERE business_id = $1`,
          [businessId]
        );
        const codigoNuevo = Number(maxRows[0].siguiente);
        await pool.query(
          `INSERT INTO insumo_rubros (business_id, codigo, codigo_maxi, nombre, es_elaborador, activo)
           VALUES ($1, $2, $2, $3, FALSE, TRUE)`,
          [businessId, codigoNuevo, rubroFinal.trim()]
        );
        rubroFinal = String(codigoNuevo);
      }
    }

    const { rows: existing } = await pool.query(
      `SELECT id, codigo_maxi, origen FROM insumos
        WHERE business_id = $1
          AND lower(trim(nombre)) = lower(trim($2))
          AND ($3::text IS NULL OR lower(trim(rubro)) = lower(trim($3)))
        LIMIT 1`,
      [businessId, b.nombre.trim(), rubroFinal]
    );

    if (existing.length) {
      const ex = existing[0];
      return res.status(409).json({
        ok: false,
        error: `Ya existe un insumo con ese nombre${b.rubro ? ' y rubro' : ''}.`,
        existing: { id: ex.id, codigo_maxi: ex.codigo_maxi, origen: ex.origen },
      });
    }

    const { rows } = await pool.query(
      `INSERT INTO insumos
         (business_id, codigo_maxi, nombre, unidad_med, precio_ref, rubro,
          origen, estado, es_elaborado, es_elaborado_manual,
          sin_equivalencia, upload_batch_id)
       VALUES ($1,$2,$3,$4,$5,$6,$7,'activo',$8,$9,$10,$11)
       RETURNING *`,
      [
        businessId,
        skuExterno,
        b.nombre.trim(),
        b.unidadMed ?? null,
        num(b.precioRef),
        rubroFinal,
        b.origen ?? 'manual',
        b.es_elaborado ?? false,
        b.es_elaborado !== undefined,
        !skuExterno,
        `manual-abm-${new Date().toISOString().slice(0, 10)}`,
      ]
    );

    // Staff: el insumo queda pendiente de aprobación (no activo) y genera una propuesta
    const { getEffectiveRole } = require('../services/auth/accessControl');
    if ((await getEffectiveRole(req.user?.id, businessId)) === 'staff') {
      await pool.query(`UPDATE insumos SET estado = 'pendiente_aprobacion' WHERE id = $1`, [rows[0].id]);
      rows[0].estado = 'pendiente_aprobacion';
      await pool.query(
        `INSERT INTO receta_proposals (business_id, insumo_id, created_by_user_id, status, payload_before, payload_after)
         VALUES ($1, $2, $3, 'pending', NULL, $4::jsonb)`,
        [businessId, rows[0].id, req.user?.id, JSON.stringify({ tipo: 'insumo_nuevo', nombre: rows[0].nombre })]
      );
    }

    // Si no vino SKU externo, generar correlativo L1, L2, L3... por negocio
    let skuFinal = skuExterno;
    if (!skuExterno) {
      const { rows: seqRows } = await pool.query(
        `SELECT codigo_maxi FROM insumos
          WHERE business_id = $1 AND codigo_maxi ~ '^L[0-9]+$'
          ORDER BY (substring(codigo_maxi from 2))::int DESC
          LIMIT 1`,
        [businessId]
      );
      const ultimo = seqRows[0]?.codigo_maxi ? parseInt(seqRows[0].codigo_maxi.slice(1), 10) : 0;
      skuFinal = `L${ultimo + 1}`;
      await pool.query(
        `UPDATE insumos SET codigo_maxi = $1 WHERE id = $2`,
        [skuFinal, rows[0].id]
      );
      rows[0].codigo_maxi = skuFinal;
    }

    // Persistir agrupación heredada del padrino (o elegida manualmente)
    const agrupacionId = Number(b.agrupacionId) || null;
    if (agrupacionId) {
      await pool.query(
        `INSERT INTO insumo_group_items (group_id, insumo_id)
         VALUES ($1, $2)
         ON CONFLICT (group_id, insumo_id) DO NOTHING`,
        [agrupacionId, rows[0].id]
      );
    }

    const { invalidateCacheForBiz } = require('../middleware/cacheJson');
    invalidateCacheForBiz(businessId);

    await logAudit(null, {
      userId: req.user?.id || null, businessId,
      entityType: 'insumo', entityId: rows[0].id,
      action: 'create',
      diff: { after: { nombre: rows[0].nombre, unidadMed: rows[0].unidad_med, precioRef: rows[0].precio_ref, rubro: rows[0].rubro } },
    });

    // Aviso al equipo de gestión (antes solo si lo creaba el staff, y sin decir quién en el
    // panel): ahora siempre, con el autor en metadata para separar «Mías» / «Del equipo».
    avisarAlEquipoSinEsperar({
      businessId, actorUserId: req.user?.id, type: 'insumo_create',
      title: `Insumo nuevo: ${rows[0].nombre}`,
      message: [rows[0].rubro, skuFinal].filter(Boolean).join(' · ') || null,
      metadata: { kind: 'insumo_create', scope: 'insumo', ids: [rows[0].id] },
    });

    res.status(201).json({ ok: true, data: rows[0], sku: skuFinal });
  } catch (e) {
    console.error('crearManual error:', e);
    res.status(500).json({ ok: false, error: e.message });
  }
};

exports.actualizar = async (req, res) => {
  try {
    const { id } = req.params;
    const businessId = getBusinessId(req);
    if (!businessId) {
      return res.status(400).json({ ok: false, error: 'Negocio activo requerido' });
    }

    const b = req.body || {};
    // Los insumos son org-wide (viven en el principal). Desde un subnegocio hay que
    // resolver el scope a toda la org, si no el update no encuentra el insumo → 404.
    const orgBizIds = await getOrgBizIds(businessId);

    const { rows: beforeRows } = await pool.query(
      `SELECT nombre, nombre_original, unidad_med, precio_ref, rubro, estado, nota,
              costo_preferido, es_elaborado, codigo_maxi, origen, precio_manual_at,
              contenido_envase, unidad_envase
         FROM insumos WHERE id = $1 AND business_id = ANY($2::int[])`,
      [id, orgBizIds]
    );
    if (!beforeRows.length) {
      return res.status(404).json({ ok: false, error: 'Insumo no encontrado' });
    }
    const before = beforeRows[0];

    const sets = [];
    const vals = [];

    const push = (c, v) => {
      vals.push(v);
      sets.push(`${c} = $${vals.length}`);
    };

    if (b.nombre !== undefined && b.nombre !== before.nombre) {
      push('nombre', b.nombre);
      // Se congela el nombre_original la primera vez que se renombra desde
      // Lazarillo (mismo criterio que artículos, ver actualizarArticulo) — si ya
      // tenía uno guardado de una edición anterior, no se vuelve a tocar.
      if (!before.nombre_original) push('nombre_original', before.nombre);
    }
    if (b.unidadMed !== undefined) push('unidad_med', b.unidadMed);
    // Costo manual como excepción (Diego 19/11/2026): vale para todos los locales hasta que entra
    // una compra nueva de este insumo (aplicarPreciosCosteo lo pisa y vuelve precio_manual_at a NULL).
    const precioManual = b.precioRef !== undefined && num(b.precioRef) > 0
      && Math.abs(num(b.precioRef) - Number(before.precio_ref || 0)) > 0.0001;
    if (b.precioRef !== undefined) push('precio_ref', num(b.precioRef));
    if (precioManual) {
      push('precio_manual_at', new Date());
      // Para poder deshacerlo: el precio de antes del PRIMER cambio manual (si ya era manual, se conserva).
      if (!before.precio_manual_at) push('precio_previo_manual', before.precio_ref);
    }
    if (b.contenidoEnvase !== undefined) push('contenido_envase', b.contenidoEnvase === null || b.contenidoEnvase === '' ? null : num(b.contenidoEnvase));
    if (b.unidadEnvase !== undefined) push('unidad_envase', b.unidadEnvase || null);
    if (b.rubro !== undefined) {
      // El rubro se guarda como CÓDIGO (igual que crearManual), no como nombre —
      // así el JOIN con insumo_rubros sigue agrupando bien. Sin esto, editar el
      // rubro desde el modal guardaba el nombre crudo y rompía el agrupamiento.
      let rubroFinal = b.rubro;
      if (rubroFinal) {
        const { rows: rubroRows } = await pool.query(
          `SELECT codigo FROM insumo_rubros
            WHERE business_id = $1 AND lower(trim(nombre)) = lower(trim($2))
            LIMIT 1`,
          [businessId, rubroFinal]
        );
        if (rubroRows.length) rubroFinal = String(rubroRows[0].codigo);
      }
      push('rubro', rubroFinal);
    }
    if (b.estado !== undefined) push('estado', b.estado);
    if (b.nota !== undefined) push('nota', b.nota);
    if (b.costoPreferido !== undefined) push('costo_preferido', b.costoPreferido || null);
    // Código Maxi: solo editable mientras el insumo sigue siendo manual (no
    // sincronizado todavía) — mismo criterio que el SKU de artículos manuales.
    if (b.codigoMaxi !== undefined && before.origen === 'manual') {
      const nuevoCodigo = (b.codigoMaxi && String(b.codigoMaxi).trim()) || null;
      if (nuevoCodigo && nuevoCodigo !== before.codigo_maxi) {
        const { rows: dupCodigo } = await pool.query(
          `SELECT id FROM insumos WHERE business_id = $1 AND codigo_maxi = $2 AND id != $3 LIMIT 1`,
          [businessId, nuevoCodigo, id]
        );
        if (dupCodigo.length) {
          return res.status(409).json({ ok: false, error: `Ya existe un insumo con el código ${nuevoCodigo}.` });
        }
      }
      push('codigo_maxi', nuevoCodigo);
    }

    if (b.es_elaborado !== undefined) {
      push('es_elaborado', b.es_elaborado);
      push('es_elaborado_manual', true);
    }

    if (!sets.length) return res.json({ ok: true });

    vals.push(id, orgBizIds);
    const { rows } = await pool.query(
      `
      UPDATE insumos
      SET ${sets.join(', ')}, updated_at = NOW()
      WHERE id = $${vals.length - 1}
        AND business_id = ANY($${vals.length}::int[])
      RETURNING *
      `,
      vals
    );
    if (!rows.length) {
      return res.status(404).json({ ok: false, error: 'Insumo no encontrado' });
    }
    const { invalidateCacheForBiz } = require('../middleware/cacheJson');
    invalidateCacheForBiz(businessId);

    if (precioManual && !rows[0].es_elaborado) {
      // El costo por local (de las compras de cada local) dejaría las recetas con el precio viejo:
      // mientras rija el manual, todos los locales usan este. La próxima compra los vuelve a armar.
      await pool.query(`DELETE FROM insumo_costos_local WHERE insumo_id = $1`, [id]);
      await propagarCostoInsumo(Number(id), Number(rows[0].business_id), pool);
      const fmt = (v) => `$${Number(v || 0).toLocaleString('es-AR', { maximumFractionDigits: 2 })}`;
      avisarAlEquipoSinEsperar({
        businessId, actorUserId: req.user?.id, type: 'insumo_update',
        title: `Costo manual: ${rows[0].nombre} ${fmt(before.precio_ref)} → ${fmt(rows[0].precio_ref)}`,
        message: 'Vale hasta la próxima compra de este insumo.',
        metadata: { kind: 'insumo_update', scope: 'insumo', ids: [Number(id)], costo_manual: true },
      });
    } else if (cambioDatoDeCosteo(before, rows[0])) {
      // Unidad o envase (Diego 18/12/2026): las recetas que lo usan se recalculan solas, igual que
      // con un cambio de precio, sin tener que abrirlas y guardarlas. Llega también a los elaborados.
      await propagarCostoInsumo(Number(id), Number(rows[0].business_id), pool);
    }

    await logAudit(null, {
      userId: req.user?.id || null, businessId,
      entityType: 'insumo', entityId: id,
      action: 'update',
      diff: computeDiff(beforeRows[0], {
        nombre: rows[0].nombre, unidad_med: rows[0].unidad_med, precio_ref: rows[0].precio_ref,
        rubro: rows[0].rubro, estado: rows[0].estado, nota: rows[0].nota,
        costo_preferido: rows[0].costo_preferido, es_elaborado: rows[0].es_elaborado,
      }),
    });

    res.json({ ok: true, data: rows[0] });
  } catch (e) {
    console.error('actualizar error:', e);
    res.status(500).json({ ok: false, error: e.message });
  }
};

// ¿Cambió algo del insumo que entra en el costo de sus recetas (unidad, envase o precio)?
function cambioDatoDeCosteo(antes, despues) {
  const txt = (v) => String(v ?? '').trim().toLowerCase();
  const n = (v) => (v == null || v === '' ? null : Number(v));
  return txt(antes.unidad_med) !== txt(despues.unidad_med)
    || txt(antes.unidad_envase) !== txt(despues.unidad_envase)
    || n(antes.contenido_envase) !== n(despues.contenido_envase)
    || n(antes.precio_ref) !== n(despues.precio_ref);
}

// Recalcula las recetas que usan el insumo después de tocar sus equivalencias.
async function recalcularRecetasDeInsumo(insumoId) {
  try {
    const { rows } = await pool.query('SELECT business_id FROM insumos WHERE id = $1', [insumoId]);
    if (rows.length) await propagarCostoInsumo(insumoId, Number(rows[0].business_id), pool);
  } catch (e) {
    console.warn('[equivalencias] recalcular recetas', insumoId, e.message);
  }
}

// GET /insumos/:id/compras — historial de compras de un insumo
// GET /insumos/:id/compras — historial de compras de un insumo
// POST /insumos/:id/costo-manual/deshacer — saca el costo cargado a mano (Diego 19/11/2026: desde el
// cuadrito de la receta y desde la campanita). Si el insumo tiene compras, vuelve al costo que dan las
// compras (mismo cálculo que cuando entra una); si no, al precio que tenía antes del cambio manual.
exports.deshacerCostoManual = async (req, res) => {
  const id = Number(req.params.id);
  const businessId = getBusinessId(req);
  if (!businessId || !Number.isFinite(id)) return res.status(400).json({ ok: false, error: 'Parámetros inválidos' });
  const orgBizIds = await getOrgBizIds(businessId);
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const { rows } = await client.query(
      `SELECT id, business_id, nombre, precio_ref, precio_manual_at, precio_previo_manual
         FROM insumos WHERE id = $1 AND business_id = ANY($2::int[]) FOR UPDATE`, [id, orgBizIds]);
    const ins = rows[0];
    if (!ins) { await client.query('ROLLBACK'); return res.status(404).json({ ok: false, error: 'Insumo no encontrado' }); }
    if (!ins.precio_manual_at) { await client.query('ROLLBACK'); return res.status(409).json({ ok: false, error: 'Este insumo no tiene un costo manual para deshacer' }); }
    await client.query(
      `UPDATE insumos SET precio_manual_at = NULL, precio_ref = COALESCE(precio_previo_manual, precio_ref),
              precio_previo_manual = NULL, updated_at = NOW() WHERE id = $1`, [id]);
    const { rows: locales } = await client.query(
      `SELECT DISTINCT business_id FROM purchase_items WHERE insumo_id = $1 AND precio > 0`, [id]);
    const { actualizarPreciosDeInsumos } = require('../services/purchasesStore');
    for (const l of locales) {
      await actualizarPreciosDeInsumos(client, { businessId: Number(l.business_id), insumosBizId: Number(ins.business_id), insumoIds: [id] });
    }
    if (!locales.length) await propagarCostoInsumo(id, Number(ins.business_id), client);
    const { rows: fin } = await client.query(`SELECT precio_ref FROM insumos WHERE id = $1`, [id]);
    await client.query('COMMIT');
    const { invalidateCacheForBiz } = require('../middleware/cacheJson');
    invalidateCacheForBiz(businessId);
    if (Number(ins.business_id) !== Number(businessId)) invalidateCacheForBiz(Number(ins.business_id));
    const fmt = (v) => `$${Number(v || 0).toLocaleString('es-AR', { maximumFractionDigits: 2 })}`;
    avisarAlEquipoSinEsperar({
      businessId, actorUserId: req.user?.id, type: 'insumo_update',
      title: `Costo manual deshecho: ${ins.nombre} ${fmt(ins.precio_ref)} → ${fmt(fin[0]?.precio_ref)}`,
      message: locales.length ? 'Vuelve al costo de sus compras.'
        : (ins.precio_previo_manual == null ? 'Ya no es manual. No había un precio anterior guardado: queda el mismo.' : 'Vuelve al precio que tenía antes.'),
      metadata: { kind: 'insumo_update', scope: 'insumo', ids: [id] },
    });
    return res.json({ ok: true, precio_ref: Number(fin[0]?.precio_ref) || 0, deCompras: locales.length > 0,
      sinPrevio: !locales.length && ins.precio_previo_manual == null });
  } catch (e) {
    try { await client.query('ROLLBACK'); } catch { /* nada */ }
    console.error('deshacerCostoManual error:', e);
    return res.status(500).json({ ok: false, error: 'No se pudo deshacer el costo manual' });
  } finally {
    client.release();
  }
};

exports.getCompras = async (req, res) => {
  try {
    const { id } = req.params;
    const businessId = getBusinessId(req);
    if (!businessId) {
      return res.status(400).json({ ok: false, error: 'business_id requerido' });
    }
    const { rows } = await pool.query(
      `SELECT
         pi.id,
         pi.fecha,
         pi.cantidad,
         pi.precio,
         pi.precio_total,
         pi.referencia,
         pi.source,
         pi.branch_id,
         split_part(p.factura_key, '~', 1) AS factura_key,
         p.proveedor_id
       FROM purchase_items pi
       LEFT JOIN purchases p ON p.id = pi.purchase_id AND p.business_id = pi.business_id
       WHERE pi.insumo_id = $1
         AND pi.business_id = $2
         AND pi.precio > 0
       ORDER BY pi.fecha DESC, pi.id DESC
       LIMIT 100`,
      [id, businessId]
    );
    return res.json({ ok: true, data: rows });
  } catch (e) {
    console.error('getCompras error:', e);
    return res.status(500).json({ ok: false, error: 'Error al obtener compras del insumo' });
  }
};

exports.eliminar = async (req, res) => {
  try {
    const { id } = req.params;
    const businessId = getBusinessId(req);
    if (!businessId) {
      return res.status(400).json({ ok: false, error: 'Negocio activo requerido' });
    }

    const r = await pool.query(
      `UPDATE insumos SET estado = 'discontinuado', updated_at = NOW()
       WHERE id = $1 AND business_id = $2`,
      [id, businessId]
    );

    if (!r.rowCount) {
      return res.status(404).json({ ok: false, error: 'Insumo no encontrado' });
    }

    await logAudit(null, {
      userId: req.user?.id || null, businessId,
      entityType: 'insumo', entityId: id,
      action: 'update',
      diff: { after: { estado: 'discontinuado' } },
    });

    res.json({ ok: true });
  } catch (e) {
    console.error('eliminar error:', e);
    res.status(500).json({ ok: false, error: e.message });
  }
};

// ===================== INSUMOS: BULK =====================
exports.bulkUpsert = async (req, res) => {
  try {
    const businessId = getBusinessId(req);
    if (!businessId) {
      return res.status(400).json({ ok: false, error: 'Negocio activo requerido' });
    }

    const items = Array.isArray(req.body) ? req.body : [];
    if (!items.length) {
      return res.status(400).json({ ok: false, error: 'Body debe ser un array de insumos' });
    }

    const batchId = req._batchId || `manual-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;

    const client = await pool.connect();
    let inserted = 0, updated = 0, skipped = 0;

    try {
      await client.query('BEGIN');

      for (const it of items) {
        const nombre = (it.nombre ?? '').trim();
        if (!nombre) { skipped++; continue; }

        const codigo = it.codigoMaxi ?? it.codigo_maxi ?? it.codigo ?? null;
        const unidad_med = it.unidadMed ?? it.unidad_med ?? null;
        const precio_ref = it.precioRef ?? it.precio_ref ?? null;
        const rubro = it.rubro ?? null;
        const origen = it.origen ?? 'manual';
        const esElaborado = it.esElaborado ?? it.es_elaborado ?? false;
        const sinEquiv = !codigo;

        if (codigo) {
          const r = await client.query(
            `INSERT INTO insumos
               (business_id, codigo_maxi, nombre, unidad_med, precio_ref, rubro,
                origen, estado, upload_batch_id, sin_equivalencia, es_elaborado)
             VALUES ($1,$2,$3,$4,$5,$6,$7,'activo',$8,$9,$10)
             ON CONFLICT (business_id, codigo_maxi) DO UPDATE SET
               nombre          = EXCLUDED.nombre,
               unidad_med      = EXCLUDED.unidad_med,
               precio_ref      = COALESCE(EXCLUDED.precio_ref, insumos.precio_ref),
               rubro           = EXCLUDED.rubro,
               origen          = EXCLUDED.origen,
               upload_batch_id = EXCLUDED.upload_batch_id,
               sin_equivalencia = FALSE,
               updated_at      = NOW()
             RETURNING (xmax = 0) AS inserted`,
            [businessId, String(codigo).trim(), nombre, unidad_med,
              precio_ref == null ? null : Number(precio_ref),
              rubro, origen, batchId, sinEquiv, esElaborado]
          );
          if (r.rows?.[0]?.inserted) inserted++;
          else updated++;
        } else {
          const { rows: existing } = await client.query(
            `SELECT id FROM insumos
              WHERE business_id = $1
                AND lower(trim(nombre)) = lower(trim($2))
                AND origen IN ('manual','csv')
              LIMIT 1`,
            [businessId, nombre]
          );

          if (existing.length) {
            await client.query(
              `UPDATE insumos SET
                 unidad_med      = COALESCE($1, unidad_med),
                 precio_ref      = COALESCE($2, precio_ref),
                 rubro           = COALESCE($3, rubro),
                 upload_batch_id = $4,
                 updated_at      = NOW()
               WHERE id = $5`,
              [unidad_med, precio_ref == null ? null : Number(precio_ref), rubro, batchId, existing[0].id]
            );
            updated++;
          } else {
            await client.query(
              `INSERT INTO insumos
                 (business_id, nombre, unidad_med, precio_ref, rubro,
                  origen, estado, upload_batch_id, sin_equivalencia, es_elaborado)
               VALUES ($1,$2,$3,$4,$5,$6,'activo',$7,TRUE,$8)`,
              [businessId, nombre, unidad_med,
                precio_ref == null ? null : Number(precio_ref),
                rubro, origen, batchId, esElaborado]
            );
            inserted++;
          }
        }
      }

      await client.query('COMMIT');
    } catch (e) {
      await client.query('ROLLBACK');
      throw e;
    } finally {
      client.release();
    }

    return res.json({
      ok: true,
      batchId,
      summary: { inserted, updated, skipped, total: inserted + updated + skipped },
    });
  } catch (e) {
    console.error('bulkUpsert error:', e.message);
    return res.status(500).json({ ok: false, error: e.message });
  }
};

exports.bulkUpsertCSV = async (req, res) => {
  try {
    if (!req.file) {
      return res.status(400).json({ ok: false, error: 'Subí un CSV en el campo "file"' });
    }

    const businessId = getBusinessId(req);
    if (!businessId) {
      return res.status(400).json({ ok: false, error: 'Negocio activo requerido' });
    }

    const batchId = req._batchId || `csv-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
    const fileName = req.file.originalname || 'archivo.csv';
    const ext = fileName.toLowerCase().split('.').pop();

    let rows;
    if (ext === 'csv') {
      const text = req.file.buffer.toString('utf8');
      rows = parse(text, { columns: true, skip_empty_lines: true, trim: true });
    } else if (ext === 'xlsx' || ext === 'xls') {
      try {
        const XLSX = require('xlsx');
        const wb = XLSX.read(req.file.buffer, { type: 'buffer' });
        const ws = wb.Sheets[wb.SheetNames[0]];
        rows = XLSX.utils.sheet_to_json(ws, { defval: '' });
      } catch {
        return res.status(400).json({ ok: false, error: 'No se pudo leer el Excel. Instalá el paquete xlsx.' });
      }
    } else {
      return res.status(400).json({ ok: false, error: 'Formato no soportado. Usá CSV, XLS o XLSX.' });
    }

    if (!rows?.length) {
      return res.status(400).json({ ok: false, error: 'El archivo está vacío o no tiene filas válidas' });
    }

    const normalize = (key) => String(key || '').toLowerCase().replace(/[\s_\-]/g, '');
    const colMap = {};
    Object.keys(rows[0] || {}).forEach(k => { colMap[normalize(k)] = k; });

    const getCol = (row, ...aliases) => {
      for (const alias of aliases) {
        const key = colMap[normalize(alias)];
        if (key !== undefined && row[key] !== undefined && String(row[key]).trim() !== '') {
          return String(row[key]).trim();
        }
      }
      return null;
    };

    let mapeoCustom = {};
    if (req.body?.mapeo) {
      try { mapeoCustom = JSON.parse(req.body.mapeo); } catch { /* ignorar */ }
    }

    if (Object.keys(mapeoCustom).length > 0) {
      rows = rows.map(r => {
        const nueva = {};
        Object.entries(mapeoCustom).forEach(([campoInterno, colArchivo]) => {
          if (colArchivo && r[colArchivo] !== undefined) {
            nueva[campoInterno] = r[colArchivo];
          }
        });
        return { ...r, ...nueva };
      });
    }

    req.body = rows.map(r => ({
      codigoMaxi: getCol(r, 'codigo', 'CODIGO', 'codigoMaxi', 'codigo_maxi', 'cod', 'SKU', 'sku', 'id'),
      nombre: getCol(r, 'nombre', 'NOMBRE', 'descripcion', 'DESCRIPCION', 'name', 'producto') ?? '',
      unidadMed: getCol(r, 'unidad', 'UNIDAD', 'medida', 'MEDIDA', 'unidadMed', 'unidad_med', 'um', 'UM'),
      precioRef: getCol(r, 'precio', 'PRECIO', 'precioRef', 'precio_ref', 'costo', 'COSTO'),
      rubro: getCol(r, 'rubro', 'RUBRO', 'categoria', 'CATEGORIA', 'tipo', 'group'),
      esElaborado: ['si', 'sí', 'yes', '1', 'true', 'elaborado'].includes(
        String(getCol(r, 'elaborado', 'ELABORADO', 'esElaborado') || '').toLowerCase()
      ),
      origen: 'csv',
    })).filter(r => r.nombre);

    if (!req.body.length) {
      return res.status(400).json({
        ok: false,
        error: 'No se encontraron filas válidas. El archivo debe tener columna NOMBRE o DESCRIPCION.',
        columnas_detectadas: Object.keys(rows[0] || {}),
      });
    }

    req._batchId = batchId;
    req._fileName = fileName;
    return exports.bulkUpsert(req, res);
  } catch (e) {
    console.error('bulkUpsertCSV error:', e.message);
    return res.status(500).json({ ok: false, error: e.message });
  }
};

/* ── Listar lotes ── */
exports.listBatchesInsumos = async (req, res, next) => {
  try {
    const bizId = getBusinessId(req);
    if (!bizId) return res.status(400).json({ ok: false, error: 'businessId requerido' });

    const { rows } = await pool.query(
      `SELECT
         COALESCE(upload_batch_id, 'sin-batch-' || origen)  AS batch_id,
         MIN(created_at)                                      AS created_at,
         COUNT(*)::int                                        AS total_items,
         COUNT(*) FILTER (WHERE sin_equivalencia)::int       AS sin_equivalencia,
         COUNT(*) FILTER (WHERE codigo_maxi IS NOT NULL)::int AS con_codigo,
         string_agg(DISTINCT origen, ', ')                   AS origenes
       FROM insumos
       WHERE business_id = $1
         AND origen IN ('csv', 'manual')
       GROUP BY COALESCE(upload_batch_id, 'sin-batch-' || origen)
       ORDER BY MIN(created_at) DESC`,
      [bizId]
    );
    return res.json({ ok: true, data: rows });
  } catch (e) { next(e); }
};

/* ── Eliminar lote ── */
exports.deleteBatchInsumos = async (req, res, next) => {
  try {
    const bizId = getBusinessId(req);
    const batchId = req.params.batchId;
    if (!bizId || !batchId) return res.status(400).json({ ok: false, error: 'Parámetros inválidos' });

    let result;
    if (batchId.startsWith('sin-batch-')) {
      const origen = batchId.replace('sin-batch-', '');
      result = await pool.query(
        `DELETE FROM insumos
          WHERE business_id = $1
            AND upload_batch_id IS NULL
            AND origen = $2`,
        [bizId, origen]
      );
    } else {
      result = await pool.query(
        `DELETE FROM insumos
          WHERE business_id = $1
            AND upload_batch_id = $2
            AND origen IN ('manual', 'csv')`,
        [bizId, batchId]
      );
    }
    return res.json({ ok: true, deleted: result.rowCount, batchId });
  } catch (e) { next(e); }
};

/* ── Vista previa de lote ── */
exports.previewBatchInsumos = async (req, res, next) => {
  try {
    const bizId = getBusinessId(req);
    const batchId = req.params.batchId;
    if (!bizId || !batchId) return res.status(400).json({ ok: false, error: 'Parámetros inválidos' });

    const { rows } = await pool.query(
      `SELECT id, nombre, codigo_maxi, unidad_med, precio_ref, rubro,
              origen, sin_equivalencia, es_elaborado, created_at
         FROM insumos
        WHERE business_id = $1 AND upload_batch_id = $2
        ORDER BY nombre ASC LIMIT 200`,
      [bizId, batchId]
    );
    return res.json({ ok: true, data: rows, total: rows.length });
  } catch (e) { next(e); }
};

// ===================== INSUMOS: MAXI SYNC (DB-FIRST) =====================
exports.listarMaxi = async (req, res) => {
  try {
    const businessId = getBusinessId(req);
    if (!businessId) {
      return res.status(400).json({ ok: false, error: 'Negocio activo requerido' });
    }

    const { rows } = await pool.query(
      `SELECT * FROM insumos WHERE business_id = $1 AND origen = 'maxi' ORDER BY nombre ASC`,
      [businessId]
    );

    return res.json({ ok: true, business_id: businessId, items: rows });
  } catch (e) {
    console.error('listarMaxi error:', e);
    return res.status(500).json({ ok: false, error: e.message });
  }
};

/**
 * syncFromMaxi — DB-FIRST
 * Si MaxiRest no está disponible, responde con datos de DB sin error.
 * Solo actualiza cuando MaxiRest devuelve datos válidos.
 */
exports.syncFromMaxi = async (req, res) => {
  try {
    const businessId = getBusinessId(req);
    const userId = req.user?.id || null;

    // ── 1. Intentar fetch de MaxiRest ──
    let normItems = [];
    let maxiAvailable = true;
    let maxiWarning = null;

    try {
      const raw = await fetchMaxiInsumos({ businessId, req });
      normItems = normalizarInsumosMaxi(raw);
    } catch (fetchErr) {
      maxiAvailable = false;
      maxiWarning = `MaxiRest no disponible: ${fetchErr.message}`;
      console.warn(`[syncFromMaxi] MaxiRest caído, usando DB como fuente: ${fetchErr.message}`);
    }

    // ── 2. Si MaxiRest no está disponible → responder con datos de DB ──
    if (!maxiAvailable) {
      const { rows: dbStats } = await pool.query(
        `SELECT COUNT(*)::int as total FROM insumos WHERE business_id = $1 AND estado = 'activo'`,
        [businessId]
      );
      return res.json({
        ok: true,
        scope: 'insumos',
        fromCache: true,
        warning: maxiWarning,
        inserted: 0,
        updated: 0,
        unchanged: dbStats[0]?.total || 0,
        auto_assigned: 0,
        message: 'Lazarillo funcionando con datos locales — MaxiRest temporalmente no disponible',
      });
    }

    // ── 2.5. Guardas defensivas contra respuestas raras de MaxiRest ──
    // Si la API responde OK pero con array vacío o con muy pocos items
    // comparado con lo que ya tenemos, abortamos para no romper la DB.
    if (normItems.length === 0) {
      console.warn(`[syncFromMaxi] MaxiRest devolvió 0 insumos. Sync abortada.`);
      return res.json({
        ok: true,
        scope: 'insumos',
        skipped: true,
        message: 'MaxiRest devolvió 0 items — sync saltada para proteger datos',
        inserted: 0,
        updated: 0,
        unchanged: 0,
        auto_assigned: 0,
      });
    }

    const { rows: [{ total: totalEnDb }] } = await pool.query(
      `SELECT COUNT(*)::int AS total FROM insumos
       WHERE business_id = $1 AND origen = 'maxi' AND estado = 'activo'`,
      [businessId]
    );

    if (totalEnDb > 50 && normItems.length < totalEnDb * 0.5) {
      console.warn(`[syncFromMaxi] ⚠ MaxiRest devolvió ${normItems.length} insumos pero en DB hay ${totalEnDb}. Sync abortada.`);
      return res.json({
        ok: true,
        scope: 'insumos',
        skipped: true,
        warning: `MaxiRest devolvió ${normItems.length} insumos (DB tiene ${totalEnDb}). Sync abortada — posible problema en MaxiRest.`,
        inserted: 0,
        updated: 0,
        unchanged: totalEnDb,
        auto_assigned: 0,
      });
    }

    // ── 3. Upsert con detección de cambios ──
    const summary = await upsertFromMaxi(businessId, normItems, { useIncomingEstado: true });

    // ── 5. Notificación de resumen ──
    const changedCount = (summary.inserted || 0) + (summary.updated || 0);
    if (changedCount > 0) {
      await createSyncNotificationForBusinessUsers({
        businessId,
        type: 'sync_insumos',
        title: 'Sincronización de insumos completada',
        message: `Insertados: ${summary.inserted || 0}, Actualizados: ${summary.updated || 0}, Sin cambios: ${summary.unchanged || 0}.`,
        metadata: { scope: 'insumos', source: 'maxi', inserted: summary.inserted || 0, updated: summary.updated || 0, unchanged: summary.unchanged || 0 },
        actorUserId: userId,
      }).catch(e => console.warn('[syncFromMaxi] notif error:', e.message));
    }

    // ── 6. Notificaciones por ítem (solo review) ──
    for (const ch of summary.changes || []) {
      const reviewDiffs = (ch.diffs || []).filter(d => d.policy === 'review');
      if (!reviewDiffs.length) continue;
      await createSyncNotificationForBusinessUsers({
        businessId,
        type: 'sync_insumos',
        title: `Cambio en insumo ${ch.codigo_maxi} requiere revisión`,
        message: reviewDiffs.map(d => `• ${d.field}: "${d.before ?? ''}" → "${d.after ?? ''}"`).join('\n'),
        metadata: { scope: 'insumos', source: 'maxi', policy: 'review', insumo_id: ch.insumo_id, codigo_maxi: ch.codigo_maxi, diffs: reviewDiffs },
        actorUserId: userId,
      }).catch(() => { });
    }

    // ── 7. Auto-assign ──
    let auto = { assigned: 0, details: [] };
    try {
      auto = await autoAssignNewInsumos(businessId);
      if (auto.assigned > 0 && userId) {
        await notifyAutoAssign({ businessId, userId, result: auto, entity: 'insumos' });
      }
    } catch (e) {
      console.error('[syncFromMaxi] autoAssign error:', e.message);
    }

    const { invalidateCacheForBiz } = require('../middleware/cacheJson');
    invalidateCacheForBiz(businessId);

    res.json({ ok: true, scope: 'insumos', ...summary, auto_assigned: auto.assigned });
  } catch (e) {
    console.error('syncFromMaxi error:', e);
    res.status(500).json({ ok: false, error: e.message });
  }
};

/* ── Rubros de insumos (para ABM) ── */
exports.getRubrosInsumos = async (req, res, next) => {
  try {
    const bizId = getBusinessId(req);
    if (!bizId) return res.status(400).json({ ok: false, error: 'businessId requerido' });

    const { rows } = await pool.query(
      `SELECT rubro, COUNT(*)::int AS cantidad
         FROM insumos
        WHERE business_id = $1
          AND rubro IS NOT NULL AND rubro != ''
          AND estado = 'activo'
        GROUP BY rubro
        ORDER BY rubro ASC`,
      [bizId]
    );

    return res.json({ ok: true, rubros: rows.map(r => ({ nombre: r.rubro, cantidad: r.cantidad })) });
  } catch (e) { next(e); }
};

exports.listarRubrosMaxi = async (req, res) => {
  try {
    const businessId = getBusinessId(req);
    if (!businessId) {
      return res.status(400).json({ ok: false, error: 'Negocio activo requerido' });
    }

    const maxiItems = await insumosRubrosRepo.listRubrosForBusiness(businessId);

    const maxiRubroNames = new Set(maxiItems.map(r => (r.nombre || '').trim().toLowerCase()));

    const { rows: manualRubros } = await pool.query(
      `SELECT DISTINCT rubro AS nombre, BOOL_OR(es_elaborado) AS es_elaborador
         FROM insumos
        WHERE business_id = $1
          AND rubro IS NOT NULL AND rubro != ''
          AND estado = 'activo'
        GROUP BY rubro
        ORDER BY rubro ASC`,
      [businessId]
    );

    const syntheticItems = manualRubros
      .filter(r => !maxiRubroNames.has((r.nombre || '').trim().toLowerCase()))
      .map((r, i) => ({
        id: null,
        codigo: `manual_${i}`,
        nombre: r.nombre,
        es_elaborador: r.es_elaborador === true,
        activo: true,
        origen: 'manual',
      }));

    const items = [...maxiItems, ...syntheticItems];
    return res.json({ ok: true, business_id: businessId, items });
  } catch (e) {
    console.error('listarRubrosMaxi error:', e);
    return res.status(500).json({ ok: false, error: e.message });
  }
};

/**
 * syncRubrosFromMaxi — DB-FIRST
 * Si MaxiRest no está disponible, responde con datos de DB sin error.
 */
exports.syncRubrosFromMaxi = async (req, res) => {
  try {
    const businessId = getBusinessId(req);
    if (!businessId) {
      return res.status(400).json({ ok: false, error: 'Negocio activo requerido' });
    }

    // ── 1. Intentar fetch de MaxiRest ──
    let raw = [];
    let maxiAvailable = true;
    let maxiWarning = null;

    try {
      raw = await fetchMaxiInsumosRubros({ businessId, req });
    } catch (fetchErr) {
      maxiAvailable = false;
      maxiWarning = `MaxiRest no disponible: ${fetchErr.message}`;
      console.warn(`[syncRubrosFromMaxi] MaxiRest caído, usando DB: ${fetchErr.message}`);
    }

    // ── 2. Si MaxiRest no está disponible → responder con datos de DB ──
    if (!maxiAvailable) {
      const dbRubros = await insumosRubrosRepo.listRubrosForBusiness(businessId);
      return res.json({
        ok: true,
        business_id: businessId,
        fromCache: true,
        warning: maxiWarning,
        received: 0,
        normalized: 0,
        inserted: 0,
        updated: 0,
        total: dbRubros.length,
        message: `Lazarillo funcionando con ${dbRubros.length} rubros locales — MaxiRest temporalmente no disponible`,
      });
    }

    // ── 3. Upsert en DB ──
    const norm = normalizarInsumosRubros(raw);
    const summary = await insumosRubrosRepo.upsertRubrosForBusiness(businessId, norm);

    return res.json({
      ok: true,
      business_id: businessId,
      received: raw.length,
      normalized: norm.length,
      ...summary,
    });
  } catch (e) {
    console.error('syncRubrosFromMaxi error:', e);
    const status = e.status || 500;
    return res.status(status).json({ ok: false, error: e.message });
  }
};

exports.syncDesdeCompras = async (req, res) => {
  if (String(process.env.ENABLE_SYNC_COMPRAS || 'false').toLowerCase() !== 'true') {
    return res.status(503).json({ ok: false, error: 'syncDesdeCompras deshabilitado' });
  }
  return res.status(501).json({ ok: false, error: 'No implementado' });
};

exports.__cleanupNullInsumos = async (req, res) => {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    const r1 = await client.query(`
      DELETE FROM insumos
      WHERE nombre IS NULL OR TRIM(COALESCE(nombre, '')) = ''`);

    const r2 = await client.query(`
      UPDATE insumos
      SET nombre     = NULLIF(TRIM(nombre), ''),
          unidad_med = NULLIF(TRIM(unidad_med), ''),
          updated_at = NOW()
      WHERE (nombre IS NOT NULL AND nombre <> TRIM(nombre))
         OR (unidad_med IS NOT NULL AND unidad_med <> TRIM(unidad_med))`);

    const r3 = await client.query(`
      DELETE FROM insumos a
      USING insumos b
      WHERE a.id > b.id
        AND a.codigo_maxi IS NOT NULL
        AND a.codigo_maxi = b.codigo_maxi
        AND a.business_id = b.business_id`);

    await client.query('COMMIT');
    return res.json({
      ok: true,
      removed_without_name: r1.rowCount,
      normalized: r2.rowCount,
      removed_dupes_by_code: r3.rowCount,
    });
  } catch (e) {
    await client.query('ROLLBACK');
    console.error('__cleanupNullInsumos error:', e.message);
    return res.status(500).json({ ok: false, error: e.message });
  } finally {
    client.release();
  }
};

// ===================== GROUPS =====================
exports.groups_list = async (req, res) => {
  console.log('🚀 [groups_list] Listando agrupaciones de insumos');
  const bizId = getBusinessId(req);
  if (!bizId) return sendError(res, 400, 'business_id requerido');

  try {
    const { rows } = await pool.query(
      `
      SELECT 
        g.id, g.business_id, g.nombre, g.descripcion, g.es_favorita,
        g.created_at, g.updated_at,
        COALESCE(
          json_agg(
            json_build_object(
              'insumo_id', gi.insumo_id,
              'id', i.id,
              'nombre', i.nombre,
              'codigo_maxi', i.codigo_maxi,
              'unidad_med', i.unidad_med
            )
          ) FILTER (WHERE gi.insumo_id IS NOT NULL),
          '[]'::json
        ) AS items
      FROM insumo_groups g
      LEFT JOIN insumo_group_items gi ON gi.group_id = g.id
      LEFT JOIN insumos i ON i.id = gi.insumo_id
      WHERE g.business_id = $1
      GROUP BY g.id
      ORDER BY lower(trim(g.nombre))
      `,
      [bizId]
    );

    console.log(`✅ [groups_list] ${rows.length} grupos encontrados`);
    return res.json({ ok: true, data: rows });
  } catch (err) {
    console.error('[groups_list] error:', err);
    return sendError(res, 500, 'Error al listar agrupaciones de insumos');
  }
};

exports.groups_getOne = async (req, res) => {
  const bizId = getBusinessId(req);
  if (!bizId) return sendError(res, 400, 'business_id requerido');

  const id = Number(req.params.id);
  if (!Number.isFinite(id)) return sendError(res, 400, 'ID inválido');

  try {
    const { rows } = await pool.query(
      `
      SELECT 
        g.id, g.business_id, g.nombre, g.descripcion, g.es_favorita,
        g.created_at, g.updated_at,
        COALESCE(
          json_agg(
            json_build_object(
              'insumo_id', gi.insumo_id,
              'id', i.id,
              'nombre', i.nombre
            )
          ) FILTER (WHERE gi.insumo_id IS NOT NULL),
          '[]'::json
        ) AS items
      FROM insumo_groups g
      LEFT JOIN insumo_group_items gi ON gi.group_id = g.id
      LEFT JOIN insumos i ON i.id = gi.insumo_id
      WHERE g.business_id = $1 AND g.id = $2
      GROUP BY g.id
      `,
      [bizId, id]
    );

    if (!rows.length) return sendError(res, 404, 'not_found');
    return res.json({ ok: true, data: rows[0] });
  } catch (err) {
    console.error('[groups_getOne] error:', err);
    return sendError(res, 500, 'Error al obtener agrupación de insumos');
  }
};

exports.groups_create = async (req, res) => {
  const bizId = getBusinessId(req);
  if (!bizId) return sendError(res, 400, 'business_id requerido');

  const nombre = String(req.body.nombre || '').trim();
  const descripcion = req.body.descripcion ?? null;
  if (!nombre) return sendError(res, 400, 'El nombre es obligatorio');

  try {
    const { rows } = await pool.query(
      `INSERT INTO insumo_groups (business_id, nombre, descripcion)
       VALUES ($1, $2, $3)
       RETURNING id, business_id, nombre, descripcion, es_favorita, created_at, updated_at`,
      [bizId, nombre, descripcion]
    );
    return res.status(201).json({ ok: true, data: rows[0] });
  } catch (err) {
    console.error('[groups_create] error:', err);
    if (err.code === '23505') return sendError(res, 409, 'Ya existe una agrupación con ese nombre');
    return sendError(res, 500, 'Error al crear agrupación de insumos');
  }
};

exports.groups_update = async (req, res) => {
  const bizId = getBusinessId(req);
  if (!bizId) return sendError(res, 400, 'business_id requerido');

  const id = Number(req.params.id);
  if (!Number.isFinite(id)) return sendError(res, 400, 'ID inválido');

  const nombre = req.body.nombre != null ? String(req.body.nombre).trim() : null;
  const descripcion = req.body.descripcion ?? null;
  const esFavorita = req.body.es_favorita;

  if (!nombre && descripcion == null && esFavorita == null) {
    return sendError(res, 400, 'Nada para actualizar');
  }

  const sets = [];
  const values = [id, bizId];
  let idx = values.length;

  if (nombre != null && nombre !== '') { idx++; sets.push(`nombre = $${idx}`); values.push(nombre); }
  if (descripcion !== undefined) { idx++; sets.push(`descripcion = $${idx}`); values.push(descripcion); }
  if (esFavorita !== undefined) { idx++; sets.push(`es_favorita = $${idx}`); values.push(Boolean(esFavorita)); }
  sets.push('updated_at = now()');

  try {
    const { rows } = await pool.query(
      `UPDATE insumo_groups SET ${sets.join(', ')}
       WHERE id = $1 AND business_id = $2
       RETURNING id, business_id, nombre, descripcion, es_favorita, created_at, updated_at`,
      values
    );
    if (!rows.length) return sendError(res, 404, 'not_found');
    return res.json({ ok: true, data: rows[0] });
  } catch (err) {
    console.error('[groups_update] error:', err);
    if (err.code === '23505') return sendError(res, 409, 'Ya existe una agrupación con ese nombre');
    return sendError(res, 500, 'Error al actualizar agrupación de insumos');
  }
};

exports.groups_remove = async (req, res) => {
  const bizId = getBusinessId(req);
  if (!bizId) return sendError(res, 400, 'business_id requerido');

  const id = Number(req.params.id);
  if (!Number.isFinite(id)) return sendError(res, 400, 'ID inválido');

  try {
    const { rowCount } = await pool.query(
      'DELETE FROM insumo_groups WHERE id = $1 AND business_id = $2',
      [id, bizId]
    );
    if (!rowCount) return sendError(res, 404, 'not_found');
    return res.json({ ok: true });
  } catch (err) {
    console.error('[groups_remove] error:', err);
    return sendError(res, 500, 'Error al eliminar la agrupación de insumos');
  }
};

exports.groups_replaceItems = async (req, res) => {
  const bizId = getBusinessId(req);
  if (!bizId) return sendError(res, 400, 'business_id requerido');

  const groupId = Number(req.params.id);
  if (!Number.isFinite(groupId)) return sendError(res, 400, 'ID inválido');

  const insumoIds = (req.body.insumoIds || [])
    .map(Number)
    .filter(n => Number.isFinite(n) && n > 0);

  const client = await pool.connect();
  try {
    const ok = await assertGroup(client, bizId, groupId);
    if (!ok) return sendError(res, 404, 'not_found');

    await client.query('BEGIN');
    await client.query('DELETE FROM insumo_group_items WHERE group_id = $1', [groupId]);

    if (insumoIds.length) {
      const ph = insumoIds.map((_, i) => `($${2 * i + 1}, $${2 * i + 2})`).join(', ');
      const val = insumoIds.flatMap(id => [groupId, id]);
      await client.query(
        `INSERT INTO insumo_group_items (group_id, insumo_id) VALUES ${ph} ON CONFLICT DO NOTHING`,
        val
      );
    }

    await client.query('COMMIT');
    return res.json({ ok: true });
  } catch (err) {
    console.error('[groups_replaceItems] error:', err);
    await client.query('ROLLBACK').catch(() => { });
    return sendError(res, 500, 'Error al actualizar items de la agrupación');
  } finally {
    client.release();
  }
};

exports.groups_addItem = async (req, res) => {
  const bizId = getBusinessId(req);
  if (!bizId) return sendError(res, 400, 'business_id requerido');

  const groupId = Number(req.params.id);
  const insumoId = Number(req.body.insumoId);
  if (!Number.isFinite(groupId) || groupId <= 0) return sendError(res, 400, 'IDs inválidos');
  if (!Number.isFinite(insumoId) || insumoId <= 0) return sendError(res, 400, 'IDs inválidos');

  try {
    const ok = await assertGroup(pool, bizId, groupId);
    if (!ok) return sendError(res, 404, 'not_found');

    await pool.query(
      `INSERT INTO insumo_group_items (group_id, insumo_id) VALUES ($1, $2) ON CONFLICT DO NOTHING`,
      [groupId, insumoId]
    );
    return res.json({ ok: true });
  } catch (err) {
    console.error('[groups_addItem] error:', err);
    return sendError(res, 500, 'Error al agregar insumo a la agrupación');
  }
};

exports.groups_addMultiple = async (req, res) => {
  const bizId = getBusinessId(req);
  if (!bizId) return sendError(res, 400, 'business_id requerido');

  const groupId = Number(req.params.id);
  const insumoIds = Array.isArray(req.body?.insumoIds)
    ? req.body.insumoIds.map(Number).filter(n => Number.isFinite(n) && n > 0)
    : [];

  if (!Number.isFinite(groupId) || groupId <= 0) return sendError(res, 400, 'ID inválido');
  if (!insumoIds.length) return sendError(res, 400, 'Se requiere un array de insumoIds');

  const client = await pool.connect();
  try {
    const ok = await assertGroup(client, bizId, groupId);
    if (!ok) return sendError(res, 404, 'not_found');

    await client.query('BEGIN');
    const ph = insumoIds.map((_, i) => `($${2 * i + 1}, $${2 * i + 2})`).join(', ');
    const val = insumoIds.flatMap(id => [groupId, id]);
    const r = await client.query(
      `INSERT INTO insumo_group_items (group_id, insumo_id) VALUES ${ph} ON CONFLICT DO NOTHING`,
      val
    );
    await client.query('COMMIT');
    return res.json({ ok: true, added: r.rowCount || 0 });
  } catch (err) {
    await client.query('ROLLBACK').catch(() => { });
    console.error('[groups_addMultiple] error:', err);
    return sendError(res, 500, err.message || 'Error al agregar insumos en bulk');
  } finally {
    client.release();
  }
};

exports.groups_removeItem = async (req, res) => {
  const bizId = getBusinessId(req);
  if (!bizId) return sendError(res, 400, 'business_id requerido');

  const groupId = Number(req.params.id);
  const insumoId = Number(req.params.insumoId);
  if (!Number.isFinite(groupId) || groupId <= 0) return sendError(res, 400, 'ID inválido');
  if (!Number.isFinite(insumoId) || insumoId <= 0) return sendError(res, 400, 'ID inválido');

  try {
    const ok = await assertGroup(pool, bizId, groupId);
    if (!ok) return sendError(res, 404, 'not_found');

    const r = await pool.query(
      'DELETE FROM insumo_group_items WHERE group_id = $1 AND insumo_id = $2',
      [groupId, insumoId]
    );
    return res.json({ ok: true, removed: r.rowCount || 0 });
  } catch (err) {
    console.error('[groups_removeItem] error:', err);
    return sendError(res, 500, err.message || 'Error al quitar insumo de la agrupación');
  }
};

exports.groups_getExclusions = async (req, res) => {
  const bizId = getBusinessId(req);
  if (!bizId) return sendError(res, 400, 'business_id requerido');
  const id = Number(req.params.id);
  if (!Number.isFinite(id)) return sendError(res, 400, 'ID inválido');

  try {
    const ok = await assertGroup(pool, bizId, id);
    if (!ok) return sendError(res, 404, 'not_found');
    const { rows } = await pool.query(
      `SELECT id, scope, ref_id FROM insumo_group_exclusions WHERE group_id = $1 ORDER BY created_at DESC`,
      [id]
    );
    return res.json({ ok: true, data: rows });
  } catch (err) {
    console.error('[groups_getExclusions] error:', err);
    return sendError(res, 500, 'Error al obtener exclusiones');
  }
};

exports.groups_addExclusions = async (req, res) => {
  const bizId = getBusinessId(req);
  if (!bizId) return sendError(res, 400, 'business_id requerido');
  const id = Number(req.params.id);
  if (!Number.isFinite(id)) return sendError(res, 400, 'ID inválido');

  const { exclusions } = req.body;
  if (!Array.isArray(exclusions) || !exclusions.length) {
    return sendError(res, 400, 'exclusions debe ser un array no vacío');
  }

  try {
    const ok = await assertGroup(pool, bizId, id);
    if (!ok) return sendError(res, 404, 'not_found');

    const values = [], placeholders = [];
    exclusions.forEach((e, idx) => {
      const scope = e.scope || 'insumo';
      const refId = Number(e.ref_id);
      if (!Number.isFinite(refId)) return;
      const base = idx * 3;
      values.push(id, scope, refId);
      placeholders.push(`($${base + 1}, $${base + 2}, $${base + 3})`);
    });

    if (!placeholders.length) return sendError(res, 400, 'No hay exclusiones válidas para agregar');

    await pool.query(
      `INSERT INTO insumo_group_exclusions (group_id, scope, ref_id) VALUES ${placeholders.join(', ')} ON CONFLICT DO NOTHING`,
      values
    );
    return res.json({ ok: true, count: placeholders.length });
  } catch (err) {
    console.error('[groups_addExclusions] error:', err);
    return sendError(res, 500, 'Error al agregar exclusiones');
  }
};

exports.groups_removeExclusions = async (req, res) => {
  const bizId = getBusinessId(req);
  if (!bizId) return sendError(res, 400, 'business_id requerido');
  const id = Number(req.params.id);
  if (!Number.isFinite(id)) return sendError(res, 400, 'ID inválido');

  const { ids, scope = 'insumo' } = req.body;
  if (!Array.isArray(ids) || !ids.length) return sendError(res, 400, 'ids debe ser un array no vacío');

  try {
    const ok = await assertGroup(pool, bizId, id);
    if (!ok) return sendError(res, 404, 'not_found');

    const refIds = ids.map(Number).filter(Number.isFinite);
    if (!refIds.length) return sendError(res, 400, 'No hay IDs válidos para eliminar');

    const ph = refIds.map((_, idx) => `$${idx + 3}`).join(', ');
    const { rowCount } = await pool.query(
      `DELETE FROM insumo_group_exclusions WHERE group_id = $1 AND scope = $2 AND ref_id IN (${ph})`,
      [id, scope, ...refIds]
    );
    return res.json({ ok: true, deleted: rowCount });
  } catch (err) {
    console.error('[groups_removeExclusions] error:', err);
    return sendError(res, 500, 'Error al quitar exclusiones');
  }
};

exports.groups_createOrMove = async (req, res) => {
  const bizId = getBusinessId(req);
  if (!bizId) return sendError(res, 400, 'business_id requerido');

  const nombre = String(req.body?.nombre || '').trim();
  const ids = (Array.isArray(req.body?.ids) ? req.body.ids : [])
    .map(Number)
    .filter(n => Number.isFinite(n) && n > 0);

  if (!nombre || !ids.length) return sendError(res, 400, 'Nombre e IDs son obligatorios');

  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    let destRow;
    const r = await client.query(
      `SELECT id, nombre FROM insumo_groups WHERE business_id = $1 AND nombre = $2 FOR UPDATE`,
      [bizId, nombre]
    );
    if (r.rows.length) {
      destRow = r.rows[0];
    } else {
      const r2 = await client.query(
        `INSERT INTO insumo_groups (business_id, nombre) VALUES ($1, $2) RETURNING id, nombre`,
        [bizId, nombre]
      );
      destRow = r2.rows[0];
    }

    const destId = Number(destRow.id);

    await client.query(
      `DELETE FROM insumo_group_items
       WHERE group_id IN (SELECT id FROM insumo_groups WHERE business_id = $1 AND id != $2)
         AND insumo_id = ANY($3::int[])`,
      [bizId, destId, ids]
    );

    const ph = ids.map((_, i) => `($${2 * i + 1}, $${2 * i + 2})`).join(', ');
    const val = ids.flatMap(id => [destId, id]);
    await client.query(
      `INSERT INTO insumo_group_items (group_id, insumo_id) VALUES ${ph} ON CONFLICT DO NOTHING`,
      val
    );

    await client.query('COMMIT');
    console.log(`✅ [groups_createOrMove] "${nombre}" (ID: ${destId}) con ${ids.length} insumos`);
    return res.json({ ok: true, id: destId, nombre, moved: ids.length });
  } catch (err) {
    await client.query('ROLLBACK');
    console.error('[groups_createOrMove] error:', err);
    return sendError(res, 500, 'Error al crear/mover agrupación');
  } finally {
    client.release();
  }
};

/* ─── REGLA PERSISTENTE rubro→agrupación ─────────────────────────────
   insumo_group_rules (business_id, rubro_codigo, es_elaborador, group_id):
   ya la lee autoAssignNewInsumos.js para auto-asignar insumos nuevos que
   lleguen por sync de Maxi (cron y botón manual), pero hasta ahora ningún
   endpoint escribía en ella. Se guarda al mover un rubro completo desde
   Sin Agrupación: "este rubro, de ahora en más, va a X". */
exports.groups_upsertRule = async (req, res) => {
  const bizId = getBusinessId(req);
  if (!bizId) return sendError(res, 400, 'business_id requerido');

  const rubroCodigo = String(req.body?.rubro_codigo ?? '').trim();
  const groupId = Number(req.body?.group_id);
  const esElaborador = req.body?.es_elaborador === true;
  if (!rubroCodigo) return sendError(res, 400, 'rubro_codigo es requerido');
  if (!Number.isFinite(groupId) || groupId <= 0) return sendError(res, 400, 'group_id inválido');

  try {
    await pool.query(
      `INSERT INTO insumo_group_rules (business_id, rubro_codigo, es_elaborador, group_id)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT (business_id, rubro_codigo, es_elaborador)
       DO UPDATE SET group_id = EXCLUDED.group_id`,
      [bizId, rubroCodigo, esElaborador, groupId]
    );
    return res.json({ ok: true });
  } catch (err) {
    console.error('[groups_upsertRule] error:', err);
    return sendError(res, 500, 'Error al guardar la regla de rubro');
  }
};

/**
 * POST /businesses/:id/insumos/import-csv-paired
 * Body multipart con dos archivos:
 *   - rubros: xls/xlsx de rubros (opcional, si ya están en DB se omite)
 *   - insumos: xls/xlsx de insumos (requerido)
 *
 * Cruza COD_RUI ↔ codigo de rubro para asignar el rubro correcto.
 * Marca es_elaborado = true en insumos cuyo rubro tenga es_elaborador = true.
 */
exports.importCsvPaired = async (req, res) => {
  const businessId = getBusinessId(req);
  if (!businessId) return res.status(400).json({ ok: false, error: 'Negocio activo requerido' });

  const filesArr = Array.isArray(req.files) ? req.files : [];
  const fileRubros = filesArr.find(f => f.fieldname === 'rubros') || req.files?.rubros?.[0] || null;
  const fileInsumos = filesArr.find(f => f.fieldname === 'insumos') || req.files?.insumos?.[0] || null;

  if (!fileInsumos) {
    return res.status(400).json({ ok: false, error: 'El archivo de insumos es requerido (campo "insumos")' });
  }

  // ── Parser xlsx/xls/csv común ──
  const XLSX = require('xlsx');
  const parseFile = (file) => {
    const ext = file.originalname.toLowerCase().split('.').pop();
    if (ext === 'csv') {
      const { parse } = require('csv-parse/sync');
      const text = file.buffer.toString('utf8');
      return parse(text, { columns: true, skip_empty_lines: true, trim: true });
    }
    const wb = XLSX.read(file.buffer, { type: 'buffer' });
    const ws = wb.Sheets[wb.SheetNames[0]];
    return XLSX.utils.sheet_to_json(ws, { defval: '' });
  };

  const normKey = (k) => String(k || '').toLowerCase().replace(/[\s_\-.]/g, '');
  const getCol = (row, ...aliases) => {
    const map = {};
    Object.keys(row).forEach(k => { map[normKey(k)] = k; });
    for (const a of aliases) {
      const k = map[normKey(a)];
      if (k !== undefined && row[k] !== undefined && String(row[k]).trim() !== '') {
        return String(row[k]).trim();
      }
    }
    return null;
  };

  const batchId = `paired-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
  const client = await pool.connect();

  try {
    await client.query('BEGIN');

    // ── 1. RUBROS (opcional) ──
    let rubrosInserted = 0, rubrosUpdated = 0;
    if (fileRubros) {
      const rows = parseFile(fileRubros);
      for (const row of rows) {
        const codigo = Number(getCol(row, 'codigo', 'cod', 'id'));
        const nombre = getCol(row, 'nombre', 'descripcion', 'name');
        if (!Number.isFinite(codigo) || !nombre) continue;

        const r = await client.query(
          `INSERT INTO insumo_rubros (business_id, codigo, codigo_maxi, nombre, es_elaborador, activo)
           VALUES ($1, $2, $2, $3, false, true)
           ON CONFLICT (business_id, codigo) DO UPDATE SET
             nombre = EXCLUDED.nombre,
             activo = true,
             updated_at = NOW()
           RETURNING (xmax = 0) AS inserted`,
          [businessId, codigo, nombre.trim()]
        );

        if (r.rows[0]?.inserted) rubrosInserted++;
        else rubrosUpdated++;
      }
    }

    // ── 2. INSUMOS ──
    const insumosRows = parseFile(fileInsumos);
    let insumosInserted = 0, insumosUpdated = 0, insumosSkipped = 0;

    for (const row of insumosRows) {
      const codigo = getCol(row, 'codigo', 'cod', 'sku', 'id');
      const nombre = getCol(row, 'nombre', 'descripcion', 'name');
      if (!nombre) { insumosSkipped++; continue; }

      const codRui = getCol(row, 'cod_rui', 'codrui', 'cod_ru', 'rubro_codigo', 'codigo_rubro');
      const unidadMed = getCol(row, 'unidad_med', 'unidadmed', 'unidad', 'medida', 'um');
      const precio = getCol(row, 'precio', 'precio_ref', 'precioref', 'p_prom');

      // El rubro se guarda como STRING del código (convención actual del proyecto)
      // El JOIN con insumo_rubros lo resuelve por ir.codigo::text = i.rubro
      const rubroVal = codRui && codRui !== '0' ? String(codRui).trim() : null;
      const precioNum = precio != null && Number.isFinite(Number(precio)) ? Number(precio) : null;

      if (codigo) {
        const r = await client.query(
          `INSERT INTO insumos
             (business_id, codigo_maxi, nombre, unidad_med, precio_ref, rubro,
              origen, estado, upload_batch_id, sin_equivalencia, es_elaborado)
           VALUES ($1, $2, $3, $4, $5, $6, 'csv', 'activo', $7, false, false)
           ON CONFLICT (business_id, codigo_maxi) DO UPDATE SET
             nombre = EXCLUDED.nombre,
             unidad_med = COALESCE(EXCLUDED.unidad_med, insumos.unidad_med),
             precio_ref = COALESCE(EXCLUDED.precio_ref, insumos.precio_ref),
             rubro = COALESCE(EXCLUDED.rubro, insumos.rubro),
             upload_batch_id = EXCLUDED.upload_batch_id,
             sin_equivalencia = false,
             updated_at = NOW()
           RETURNING (xmax = 0) AS inserted`,
          [businessId, String(codigo).trim(), nombre.trim(),
            unidadMed?.trim() || null, precioNum, rubroVal, batchId]
        );
        if (r.rows[0]?.inserted) insumosInserted++;
        else insumosUpdated++;
      } else {
        // Sin código → solo insertar si no existe por nombre
        const ex = await client.query(
          `SELECT id FROM insumos WHERE business_id = $1 AND lower(trim(nombre)) = lower($2) LIMIT 1`,
          [businessId, nombre.trim()]
        );
        if (ex.rows.length) { insumosUpdated++; continue; }
        await client.query(
          `INSERT INTO insumos
             (business_id, nombre, unidad_med, precio_ref, rubro,
              origen, estado, upload_batch_id, sin_equivalencia, es_elaborado)
           VALUES ($1, $2, $3, $4, $5, 'csv', 'activo', $6, true, false)`,
          [businessId, nombre.trim(), unidadMed?.trim() || null, precioNum, rubroVal, batchId]
        );
        insumosInserted++;
      }
    }

    await client.query('COMMIT');

    const { invalidateCacheForBiz } = require('../middleware/cacheJson');
    invalidateCacheForBiz(businessId);

    return res.json({
      ok: true,
      batchId,
      rubros: { inserted: rubrosInserted, updated: rubrosUpdated },
      insumos: {
        inserted: insumosInserted,
        updated: insumosUpdated,
        skipped: insumosSkipped,
        total: insumosInserted + insumosUpdated + insumosSkipped,
      },
      summary: {
        inserted: insumosInserted,
        updated: insumosUpdated,
        skipped: insumosSkipped,
      },
    });
  } catch (e) {
    await client.query('ROLLBACK').catch(() => { });
    console.error('importCsvPaired error:', e);
    return res.status(500).json({ ok: false, error: e.message });
  } finally {
    client.release();
  }
};

exports.renombrarRubro = async (req, res, next) => {
  const businessId = getBusinessId(req);
  const oldName = String(req.body?.old ?? '').trim();
  const newName = String(req.body?.new ?? '').trim();
  const codigo = req.body?.codigo != null ? Number(req.body.codigo) : null;

  if (!businessId || !oldName || !newName) {
    return res.status(400).json({ ok: false, error: 'Parámetros inválidos' });
  }
  if (oldName === newName) {
    return res.json({ ok: true, message: 'Sin cambios' });
  }

  try {
    // 1. Intentar UPDATE por nombre (caso normal: el rubro existe en el catálogo)
    let { rowCount } = await pool.query(
      `UPDATE insumo_rubros SET nombre = $1, updated_at = NOW()
        WHERE business_id = $2 AND nombre = $3`,
      [newName, businessId, oldName]
    );

    // 2. Si no encontró (rubro huérfano), insertar usando el código provisto
    if (!rowCount && Number.isFinite(codigo)) {
      // ¿Ya existe una entrada para ese código? (renombrar)
      const existing = await pool.query(
        `SELECT id FROM insumo_rubros WHERE business_id = $1 AND codigo = $2`,
        [businessId, codigo]
      );
      if (existing.rowCount) {
        const upd = await pool.query(
          `UPDATE insumo_rubros SET nombre = $1, updated_at = NOW()
            WHERE business_id = $2 AND codigo = $3`,
          [newName, businessId, codigo]
        );
        rowCount = upd.rowCount;
      } else {
        // No existe — crear la entrada con el código y nombre nuevo
        await pool.query(
          `INSERT INTO insumo_rubros (business_id, codigo, codigo_maxi, nombre)
           VALUES ($1, $2, $2, $3)`,
          [businessId, codigo, newName]
        );
        rowCount = 1;
      }
    }

    if (!rowCount) {
      return res.status(404).json({ ok: false, error: 'Rubro no encontrado' });
    }

    const { invalidateCacheForBiz } = require('../middleware/cacheJson');
    invalidateCacheForBiz(businessId);

    return res.json({ ok: true, rubros_updated: rowCount });
  } catch (e) {
    console.error('[renombrarRubroInsumo]', e.message);
    next(e);
  }
};

// GET /businesses/:businessId/insumos/search-padrino?q=texto
// Busca insumos candidatos para usar como referencia (padrino) en el alta manual.
exports.searchPadrinoInsumo = async (req, res) => {
  try {
    const bizId = getBusinessId(req);
    const q = String(req.query.q || '').trim();
    if (!bizId) return res.status(400).json({ ok: false, error: 'Negocio requerido' });
    if (q.length < 2) return res.json({ ok: true, candidatos: [] });

    const { rows } = await pool.query(
      `SELECT DISTINCT ON (i.id)
              i.id, i.nombre, i.unidad_med, i.precio_ref,
              i.codigo_maxi AS sku,
              COALESCE(ir.nombre, i.rubro) AS rubro,
              g.id     AS agrupacion_id,
              g.nombre AS agrupacion_nombre
         FROM insumos i
         LEFT JOIN insumo_rubros ir
                ON ir.business_id = i.business_id
               AND ir.codigo::text = i.rubro
         LEFT JOIN insumo_group_items gi ON gi.insumo_id = i.id
         LEFT JOIN insumo_groups g       ON g.id = gi.group_id
        WHERE i.business_id = $1
          AND i.estado = 'activo'
          AND i.nombre ILIKE $2
        ORDER BY
          i.id,
          CASE WHEN i.nombre ILIKE $3 THEN 0 ELSE 1 END,
          LENGTH(i.nombre), i.nombre
        LIMIT 15`,
      [bizId, `%${q}%`, `${q}%`]
    );
    const candidatos = rows.map(r => ({
      id: Number(r.id),
      nombre: r.nombre,
      rubro: r.rubro || null,
      unidad_med: r.unidad_med || 'u',
      precio_ref: Number(r.precio_ref) || 0,
      precio: Number(r.precio_ref) || 0,          // el front lee padrino.precio
      codigo: r.sku || null,                      // codigo_maxi (siempre tiene valor, sincronizado o L-provisorio)
      sku: r.sku || null,
      agrupacion_id: r.agrupacion_id ? Number(r.agrupacion_id) : null,
      agrupacion_nombre: r.agrupacion_nombre || null,
      esMatch: true,
    }));

    // Además de los que matchean el texto, traer el resto de insumos de ESOS
    // MISMOS rubros — para que al tipear se vea de entrada todo lo que ya
    // existe ahí y no se cargue un insumo duplicado por no haber mirado qué
    // más hay en ese rubro.
    const rubrosEncontrados = [...new Set(candidatos.map(c => c.rubro).filter(Boolean))];
    let otrosEnRubro = [];
    if (rubrosEncontrados.length) {
      const idsYaListados = candidatos.map(c => c.id);
      const { rows: otros } = await pool.query(
        `SELECT DISTINCT ON (i.id)
                i.id, i.nombre, i.unidad_med, i.precio_ref,
                i.codigo_maxi AS sku,
                COALESCE(ir.nombre, i.rubro) AS rubro,
                g.id     AS agrupacion_id,
                g.nombre AS agrupacion_nombre
           FROM insumos i
           LEFT JOIN insumo_rubros ir
                  ON ir.business_id = i.business_id
                 AND ir.codigo::text = i.rubro
           LEFT JOIN insumo_group_items gi ON gi.insumo_id = i.id
           LEFT JOIN insumo_groups g       ON g.id = gi.group_id
          WHERE i.business_id = $1
            AND i.estado = 'activo'
            AND i.id <> ALL($2::int[])
            AND COALESCE(ir.nombre, i.rubro) = ANY($3::text[])
          ORDER BY i.id, i.nombre
          LIMIT 40`,
        [bizId, idsYaListados.length ? idsYaListados : [0], rubrosEncontrados]
      );
      otrosEnRubro = otros.map(r => ({
        id: Number(r.id),
        nombre: r.nombre,
        rubro: r.rubro || null,
        unidad_med: r.unidad_med || 'u',
        precio_ref: Number(r.precio_ref) || 0,
        precio: Number(r.precio_ref) || 0,
        codigo: r.sku || null,
        sku: r.sku || null,
        agrupacion_id: r.agrupacion_id ? Number(r.agrupacion_id) : null,
        agrupacion_nombre: r.agrupacion_nombre || null,
        esMatch: false,
        grupo: 'También en ese rubro',
      }));
    }

    // Buscar también por RUBRO: si lo tipeado matchea el nombre de un rubro (no
    // el de ningún insumo), mostrar TODOS sus insumos — a veces no te acordás
    // cómo se llama el insumo pero sí en qué rubro está. Mismo criterio que
    // searchPadrino (articulosABMController.js).
    const idsYaListados = new Set([...candidatos.map(c => c.id), ...otrosEnRubro.map(c => c.id)]);
    const { rows: rubroMatchRows } = await pool.query(
      `SELECT DISTINCT COALESCE(ir.nombre, i.rubro) AS rubro
         FROM insumos i
         LEFT JOIN insumo_rubros ir ON ir.business_id = i.business_id AND ir.codigo::text = i.rubro
        WHERE i.business_id = $1 AND i.estado = 'activo'
          AND COALESCE(ir.nombre, i.rubro) ILIKE $2`,
      [bizId, `%${q}%`]
    );
    let porRubro = [];
    if (rubroMatchRows.length) {
      const rubrosMatcheados = rubroMatchRows.map(r => r.rubro).filter(Boolean);
      const { rows: rubroInsRows } = await pool.query(
        `SELECT DISTINCT ON (i.id)
                i.id, i.nombre, i.unidad_med, i.precio_ref,
                i.codigo_maxi AS sku,
                COALESCE(ir.nombre, i.rubro) AS rubro,
                g.id     AS agrupacion_id,
                g.nombre AS agrupacion_nombre
           FROM insumos i
           LEFT JOIN insumo_rubros ir
                  ON ir.business_id = i.business_id
                 AND ir.codigo::text = i.rubro
           LEFT JOIN insumo_group_items gi ON gi.insumo_id = i.id
           LEFT JOIN insumo_groups g       ON g.id = gi.group_id
          WHERE i.business_id = $1
            AND i.estado = 'activo'
            AND COALESCE(ir.nombre, i.rubro) = ANY($2::text[])
          ORDER BY i.id, i.nombre
          LIMIT 100`,
        [bizId, rubrosMatcheados]
      );
      porRubro = rubroInsRows
        .filter(r => !idsYaListados.has(Number(r.id)))
        .map(r => ({
          id: Number(r.id),
          nombre: r.nombre,
          rubro: r.rubro || null,
          unidad_med: r.unidad_med || 'u',
          precio_ref: Number(r.precio_ref) || 0,
          precio: Number(r.precio_ref) || 0,
          codigo: r.sku || null,
          sku: r.sku || null,
          agrupacion_id: r.agrupacion_id ? Number(r.agrupacion_id) : null,
          agrupacion_nombre: r.agrupacion_nombre || null,
          esMatch: true,
          grupo: `Rubro: ${r.rubro}`,
        }));
    }

    const conGrupo = candidatos.map(c => ({ ...c, grupo: 'Coincide con la búsqueda' }));

    return res.json({ ok: true, candidatos: [...conGrupo, ...porRubro, ...otrosEnRubro] });
  } catch (e) {
    console.error('searchPadrinoInsumo error:', e);
    return res.status(500).json({ ok: false, error: e.message });
  }
};

// POST /insumos/batch-detalle — equivalencias y mermas de varios insumos en una sola llamada
// (antes el modal de recetas pedía 2 requests por ingrediente).
exports.batchDetalle = async (req, res) => {
  try {
    const bizId = getBusinessId(req);
    if (!bizId) return res.status(400).json({ ok: false, error: "Negocio requerido" });
    const ids = [...new Set((req.body?.ids || []).map(Number).filter((n) => Number.isFinite(n) && n > 0))].slice(0, 500);
    if (!ids.length) return res.json({ ok: true, equivalencias: {}, mermas: {} });
    const orgBizIds = await getOrgBizIds(bizId);
    const { rows: validos } = await pool.query(
      `SELECT id FROM insumos WHERE id = ANY($1::int[]) AND business_id = ANY($2::int[])`,
      [ids, orgBizIds]
    );
    const idsOk = validos.map((r) => Number(r.id));
    if (!idsOk.length) return res.json({ ok: true, equivalencias: {}, mermas: {} });
    const [{ rows: eqs }, { rows: mermas }] = await Promise.all([
      pool.query(
        `SELECT id, insumo_id, nombre, contenido, unidad FROM insumo_equivalencias
          WHERE insumo_id = ANY($1::int[]) ORDER BY nombre ASC`,
        [idsOk]
      ),
      pool.query(
        `SELECT id, insumo_id, nombre, peso_inicial, peso_final, es_default FROM insumo_mermas
          WHERE insumo_id = ANY($1::int[]) ORDER BY es_default DESC, nombre ASC`,
        [idsOk]
      ),
    ]);
    const equivalencias = {}, mermasPorInsumo = {};
    for (const r of eqs) (equivalencias[r.insumo_id] ||= []).push(r);
    for (const r of mermas) (mermasPorInsumo[r.insumo_id] ||= []).push(r);
    return res.json({ ok: true, equivalencias, mermas: mermasPorInsumo });
  } catch (e) {
    console.error("batchDetalle error:", e);
    return res.status(500).json({ ok: false, error: e.message });
  }
};

// DELETE /insumos/:id/manual — borrado REAL, solo para insumos origen='manual'
exports.eliminarManual = async (req, res) => {
  try {
    const { id } = req.params;
    const businessId = getBusinessId(req);
    if (!businessId) {
      return res.status(400).json({ ok: false, error: 'Negocio activo requerido' });
    }
    // Verificar que sea manual antes de borrar
    const { rows } = await pool.query(
      `SELECT origen FROM insumos WHERE id = $1 AND business_id = $2`,
      [id, businessId]
    );
    if (!rows.length) {
      return res.status(404).json({ ok: false, error: 'Insumo no encontrado' });
    }
    if (rows[0].origen !== 'manual') {
      return res.status(400).json({ ok: false, error: 'Solo se pueden eliminar insumos creados manualmente' });
    }
    // Borrado real. insumo_group_items, receta_items, etc. se limpian por FK CASCADE/SET NULL
    const { rows: borrado } = await pool.query(
      `DELETE FROM insumos WHERE id = $1 AND business_id = $2 RETURNING nombre`,
      [id, businessId]
    );
    avisarAlEquipoSinEsperar({
      businessId, actorUserId: req.user?.id, type: 'insumo_delete',
      title: `Insumo eliminado: ${borrado[0]?.nombre || `#${id}`}`,
      metadata: { kind: 'insumo_delete', scope: 'insumo', ids: [Number(id)] },
    });
    const { invalidateCacheForBiz } = require('../middleware/cacheJson');
    invalidateCacheForBiz(businessId);

    await logAudit(null, {
      userId: req.user?.id || null, businessId,
      entityType: 'insumo', entityId: id,
      action: 'delete',
      diff: {},
    });

    return res.json({ ok: true, deleted: Number(id) });
  } catch (e) {
    console.error('eliminarManual error:', e);
    return res.status(500).json({ ok: false, error: e.message });
  }
};

// ===================== EQUIVALENCIAS =====================
// Verifica que el insumo pertenezca al negocio activo
async function assertInsumoBiz(insumoId, bizId) {
  // El insumo es global por organización: validar que pertenezca a cualquier
  // negocio de la misma org que el negocio activo, o directo al negocio exacto.
  // El OR con business_id = $2 es necesario para negocios SIN organización
  // (organization_id NULL): "organization_id = NULL" nunca matchea nada en SQL,
  // así que sin esto cualquier negocio standalone perdía acceso a sus propios
  // insumos acá (mermas/equivalencias fallaban siempre, hubiera algo cargado o no).
  const { rows } = await pool.query(
    `SELECT 1 FROM insumos i
       WHERE i.id = $1
         AND (
           i.business_id = $2
           OR i.business_id = ANY(
             SELECT id FROM app_businesses
              WHERE organization_id IS NOT NULL
                AND organization_id = (SELECT organization_id FROM app_businesses WHERE id = $2)
           )
         )`,
    [insumoId, bizId]
  );
  return rows.length > 0;
}

// GET /insumos/:id/equivalencias
exports.equivalencias_list = async (req, res) => {
  try {
    const bizId = getBusinessId(req);
    const insumoId = Number(req.params.id);
    if (!bizId) return res.status(400).json({ ok: false, error: 'Negocio requerido' });
    if (!Number.isFinite(insumoId)) return res.status(400).json({ ok: false, error: 'ID inválido' });
    if (!(await assertInsumoBiz(insumoId, bizId))) {
      return res.status(404).json({ ok: false, error: 'Insumo no encontrado' });
    }
    const { rows } = await pool.query(
      `SELECT id, insumo_id, nombre, contenido, unidad, created_at, updated_at
         FROM insumo_equivalencias
        WHERE insumo_id = $1
        ORDER BY nombre ASC`,
      [insumoId]
    );
    // ?coincidencias=1 (solo la pestaña Equivalencias): por cada una, las recetas que usan exactamente
    // esa medida y se pueden pasar a «1 <equivalencia>». Las recetas no lo piden (más rápido).
    if (req.query?.coincidencias === '1') {
      for (const eq of rows) {
        try { eq.coincidencias = await coincidenciasDeEquivalencia(insumoId, bizId, eq); } catch { eq.coincidencias = []; }
      }
    }
    return res.json({ ok: true, data: rows });
  } catch (e) {
    console.error('equivalencias_list error:', e);
    return res.status(500).json({ ok: false, error: e.message });
  }
};

// POST /insumos/:id/equivalencias
exports.equivalencias_create = async (req, res) => {
  try {
    const bizId = getBusinessId(req);
    const insumoId = Number(req.params.id);
    const { nombre, contenido, unidad } = req.body || {};
    if (!bizId) return res.status(400).json({ ok: false, error: 'Negocio requerido' });
    if (!Number.isFinite(insumoId)) return res.status(400).json({ ok: false, error: 'ID inválido' });
    if (!nombre?.trim()) return res.status(400).json({ ok: false, error: 'Nombre requerido' });
    if (!(Number(contenido) > 0)) return res.status(400).json({ ok: false, error: 'Contenido debe ser mayor a 0' });
    if (!unidad?.trim()) return res.status(400).json({ ok: false, error: 'Unidad requerida' });
    if (!(await assertInsumoBiz(insumoId, bizId))) {
      return res.status(404).json({ ok: false, error: 'Insumo no encontrado' });
    }
    const { rows } = await pool.query(
      `INSERT INTO insumo_equivalencias (insumo_id, nombre, contenido, unidad)
       VALUES ($1, $2, $3, $4)
       RETURNING id, insumo_id, nombre, contenido, unidad, created_at, updated_at`,
      [insumoId, nombre.trim(), Number(contenido), unidad.trim()]
    );
    // Si alguna receta ya usaba ese nombre como unidad, ahora se costea con la equivalencia.
    await recalcularRecetasDeInsumo(insumoId);
    // Recetas que usan EXACTAMENTE esa medida (Diego 12/11/2026): el front pregunta si se reemplazan
    // por «1 <equivalencia>». No se toca nada acá.
    let coincidencias = [];
    try { coincidencias = await coincidenciasDeEquivalencia(insumoId, bizId, rows[0]); }
    catch (e2) { console.warn('[equivalencias_create] coincidencias', e2.message); }
    return res.status(201).json({ ok: true, data: rows[0], coincidencias });
  } catch (e) {
    if (e.code === '23505') return res.status(409).json({ ok: false, error: 'Ya existe una equivalencia con ese nombre' });
    console.error('equivalencias_create error:', e);
    return res.status(500).json({ ok: false, error: e.message });
  }
};

// Renglones de recetas activas de la organización que usan este insumo en una cantidad IGUAL a la
// equivalencia (misma familia: 75 gr = «dip y medio» de 75 gr) y todavía no están en esa unidad.
async function coincidenciasDeEquivalencia(insumoId, bizId, eq, db = pool) {
  const { tamanoUnidad } = require('../services/unidades');
  const orgBizIds = await getOrgBizIds(bizId, db);
  const { rows: eqs } = await db.query('SELECT nombre, contenido, unidad FROM insumo_equivalencias WHERE insumo_id = $1', [insumoId]);
  const tEq = tamanoUnidad(eq.nombre, eqs);
  if (!tEq || !(tEq.valor > 0)) return [];
  const { rows } = await db.query(
    `SELECT ri.id AS item_id, ri.receta_id, ri.cantidad, ri.unidad,
            COALESCE(ma.nombre, ie.nombre, r.nombre) AS receta_nombre
       FROM receta_items ri
       JOIN recetas r ON r.id = ri.receta_id
       LEFT JOIN maxi_articles ma ON ma.articulo_id = r.article_id AND ma.business_id = r.business_id
       LEFT JOIN insumos ie ON ie.id = r.insumo_id
      WHERE ri.insumo_id = $1 AND r.business_id = ANY($2::int[]) AND r.active = TRUE
      ORDER BY 5`, [insumoId, orgBizIds]);
  return rows.filter((x) => {
    if (String(x.unidad || '').trim().toLowerCase() === String(eq.nombre).trim().toLowerCase()) return false;
    const t = tamanoUnidad(x.unidad, eqs);
    if (!t || t.familia !== tEq.familia) return false;
    const enBase = Number(x.cantidad) * t.valor;
    return Math.abs(enBase - tEq.valor) <= 1e-6 * Math.max(1, tEq.valor);
  }).map((x) => ({ itemId: Number(x.item_id), recetaId: Number(x.receta_id), receta: x.receta_nombre, cantidad: Number(x.cantidad), unidad: x.unidad }));
}

// POST /insumos/:id/equivalencias/:eqId/aplicar  { itemIds }
// Reemplaza en esos renglones la cantidad exacta por «1 <equivalencia>». El costo de cada renglón no
// cambia (costo unitario nuevo = cantidad vieja × costo unitario viejo). Solo los que siguen
// coincidiendo exacto (se vuelve a calcular acá, no se confía en la lista del front).
exports.equivalencias_aplicar = async (req, res) => {
  const client = await pool.connect();
  try {
    const bizId = getBusinessId(req);
    const insumoId = Number(req.params.id);
    const eqId = Number(req.params.eqId);
    const pedidos = new Set((Array.isArray(req.body?.itemIds) ? req.body.itemIds : []).map(Number));
    if (!bizId || !Number.isFinite(insumoId) || !Number.isFinite(eqId)) return res.status(400).json({ ok: false, error: 'parámetros inválidos' });
    if (!(await assertInsumoBiz(insumoId, bizId))) return res.status(404).json({ ok: false, error: 'Insumo no encontrado' });
    const { rows: eqRows } = await client.query('SELECT id, nombre, contenido, unidad FROM insumo_equivalencias WHERE id = $1 AND insumo_id = $2', [eqId, insumoId]);
    if (!eqRows.length) return res.status(404).json({ ok: false, error: 'Equivalencia no encontrada' });
    const eq = eqRows[0];
    await client.query('BEGIN');
    const validos = (await coincidenciasDeEquivalencia(insumoId, bizId, eq, client)).filter((c) => pedidos.has(c.itemId));
    for (const c of validos) {
      await client.query(
        `UPDATE receta_items SET cantidad = 1, unidad = $1, costo_unitario = cantidad * costo_unitario, updated_at = NOW() WHERE id = $2`,
        [eq.nombre, c.itemId]);
    }
    const recetaIds = [...new Set(validos.map((c) => c.recetaId))];
    if (recetaIds.length) await recalcularCostoRecetas(recetaIds, client);
    await client.query('COMMIT');
    return res.json({ ok: true, aplicados: validos.length });
  } catch (e) {
    try { await client.query('ROLLBACK'); } catch { /* sin transacción */ }
    console.error('equivalencias_aplicar error:', e);
    return res.status(500).json({ ok: false, error: e.message });
  } finally {
    client.release();
  }
};

// PUT /insumos/:id/equivalencias/:eqId
exports.equivalencias_update = async (req, res) => {
  try {
    const bizId = getBusinessId(req);
    const insumoId = Number(req.params.id);
    const eqId = Number(req.params.eqId);
    const { nombre, contenido, unidad } = req.body || {};
    if (!bizId) return res.status(400).json({ ok: false, error: 'Negocio requerido' });
    if (!Number.isFinite(insumoId) || !Number.isFinite(eqId)) {
      return res.status(400).json({ ok: false, error: 'ID inválido' });
    }
    if (!(await assertInsumoBiz(insumoId, bizId))) {
      return res.status(404).json({ ok: false, error: 'Insumo no encontrado' });
    }
    const sets = [];
    const vals = [];
    if (nombre !== undefined) { vals.push(nombre.trim()); sets.push(`nombre = $${vals.length}`); }
    if (contenido !== undefined) { vals.push(Number(contenido)); sets.push(`contenido = $${vals.length}`); }
    if (unidad !== undefined) { vals.push(unidad.trim()); sets.push(`unidad = $${vals.length}`); }
    if (!sets.length) return res.json({ ok: true });
    const { rows: antes } = await pool.query(
      'SELECT nombre FROM insumo_equivalencias WHERE id = $1 AND insumo_id = $2', [eqId, insumoId]);
    vals.push(eqId, insumoId);
    const { rows } = await pool.query(
      `UPDATE insumo_equivalencias SET ${sets.join(', ')}
        WHERE id = $${vals.length - 1} AND insumo_id = $${vals.length}
        RETURNING id, insumo_id, nombre, contenido, unidad, created_at, updated_at`,
      vals
    );
    if (!rows.length) return res.status(404).json({ ok: false, error: 'Equivalencia no encontrada' });
    // Renombrada: los renglones de receta que la usaban la siguen usando con el nombre nuevo.
    const nombreViejo = antes[0]?.nombre;
    if (nombreViejo && nombreViejo.trim().toLowerCase() !== rows[0].nombre.trim().toLowerCase()) {
      await pool.query(
        `UPDATE receta_items SET unidad = $1, updated_at = NOW()
          WHERE insumo_id = $2 AND lower(trim(unidad)) = lower(trim($3))`,
        [rows[0].nombre, insumoId, nombreViejo]);
    }
    // Contenido o unidad nuevos: las recetas que la usan se recalculan solas (Diego 18/12/2026).
    await recalcularRecetasDeInsumo(insumoId);
    return res.json({ ok: true, data: rows[0] });
  } catch (e) {
    if (e.code === '23505') return res.status(409).json({ ok: false, error: 'Ya existe una equivalencia con ese nombre' });
    console.error('equivalencias_update error:', e);
    return res.status(500).json({ ok: false, error: e.message });
  }
};

// DELETE /insumos/:id/equivalencias/:eqId
exports.equivalencias_remove = async (req, res) => {
  try {
    const bizId = getBusinessId(req);
    const insumoId = Number(req.params.id);
    const eqId = Number(req.params.eqId);
    if (!bizId) return res.status(400).json({ ok: false, error: 'Negocio requerido' });
    if (!Number.isFinite(insumoId) || !Number.isFinite(eqId)) {
      return res.status(400).json({ ok: false, error: 'ID inválido' });
    }
    if (!(await assertInsumoBiz(insumoId, bizId))) {
      return res.status(404).json({ ok: false, error: 'Insumo no encontrado' });
    }
    const { rowCount } = await pool.query(
      `DELETE FROM insumo_equivalencias WHERE id = $1 AND insumo_id = $2`,
      [eqId, insumoId]
    );
    if (!rowCount) return res.status(404).json({ ok: false, error: 'Equivalencia no encontrada' });
    return res.json({ ok: true, deleted: eqId });
  } catch (e) {
    console.error('equivalencias_remove error:', e);
    return res.status(500).json({ ok: false, error: e.message });
  }
};

// ===================== MERMAS =====================
// GET /insumos/:id/mermas
exports.mermas_list = async (req, res) => {
  try {
    const bizId = getBusinessId(req);
    const insumoId = Number(req.params.id);
    if (!bizId) return res.status(400).json({ ok: false, error: 'Negocio requerido' });
    if (!Number.isFinite(insumoId)) return res.status(400).json({ ok: false, error: 'ID inválido' });
    if (!(await assertInsumoBiz(insumoId, bizId))) {
      return res.status(404).json({ ok: false, error: 'Insumo no encontrado' });
    }
    const { rows } = await pool.query(
      `SELECT id, insumo_id, nombre, peso_inicial, peso_final, es_default, created_at, updated_at
         FROM insumo_mermas
        WHERE insumo_id = $1
        ORDER BY es_default DESC, nombre ASC`,
      [insumoId]
    );
    return res.json({ ok: true, data: rows });
  } catch (e) {
    console.error('mermas_list error:', e);
    return res.status(500).json({ ok: false, error: e.message });
  }
};

// POST /insumos/:id/mermas
exports.mermas_create = async (req, res) => {
  const client = await pool.connect();
  try {
    const bizId = getBusinessId(req);
    const insumoId = Number(req.params.id);
    const { nombre, peso_inicial, peso_final, es_default } = req.body || {};
    if (!bizId) return res.status(400).json({ ok: false, error: 'Negocio requerido' });
    if (!Number.isFinite(insumoId)) return res.status(400).json({ ok: false, error: 'ID inválido' });
    if (!nombre?.trim()) return res.status(400).json({ ok: false, error: 'Nombre requerido' });
    if (!(Number(peso_inicial) > 0) || !(Number(peso_final) > 0)) {
      return res.status(400).json({ ok: false, error: 'Pesos deben ser mayores a 0' });
    }
    if (!(await assertInsumoBiz(insumoId, bizId))) {
      return res.status(404).json({ ok: false, error: 'Insumo no encontrado' });
    }
    await client.query('BEGIN');
    // Si esta merma es default, desmarcar las otras
    if (es_default === true) {
      await client.query(`UPDATE insumo_mermas SET es_default = FALSE WHERE insumo_id = $1`, [insumoId]);
    }
    const nombreLimpio = nombre.trim();
    const { rows: prevRows } = await client.query(
      `SELECT id, peso_inicial, peso_final FROM insumo_mermas WHERE insumo_id = $1 AND LOWER(nombre) = LOWER($2) LIMIT 1`,
      [insumoId, nombreLimpio]
    );
    let rows;
    if (prevRows.length) {
      const mermaId = prevRows[0].id;
      const pesoInicialViejo = Number(prevRows[0].peso_inicial);
      const pesoFinalViejo = Number(prevRows[0].peso_final);
      const factorViejo = pesoFinalViejo > 0 ? pesoInicialViejo / pesoFinalViejo : 1;
      const factorNuevo = Number(peso_final) > 0 ? Number(peso_inicial) / Number(peso_final) : 1;
      const up = await client.query(
        `UPDATE insumo_mermas
            SET nombre = $2, peso_inicial = $3, peso_final = $4,
                es_default = CASE WHEN $5::boolean THEN TRUE ELSE es_default END,
                updated_at = NOW()
          WHERE id = $1
          RETURNING id, insumo_id, nombre, peso_inicial, peso_final, es_default, created_at, updated_at`,
        [mermaId, nombreLimpio, Number(peso_inicial), Number(peso_final), es_default === true]
      );
      rows = up.rows;
      // Misma cascada que editar/borrar (ver mermas_update).
      if (factorViejo !== factorNuevo) await propagarCostoInsumo(insumoId, bizId, client);
    } else {
      const ins = await client.query(
        `INSERT INTO insumo_mermas (insumo_id, nombre, peso_inicial, peso_final, es_default)
         VALUES ($1, $2, $3, $4, $5)
         RETURNING id, insumo_id, nombre, peso_inicial, peso_final, es_default, created_at, updated_at`,
        [insumoId, nombreLimpio, Number(peso_inicial), Number(peso_final), es_default === true]
      );
      rows = ins.rows;
    }

    await logAudit(client, {
      userId: req.user?.id || null, businessId: bizId,
      entityType: 'merma', entityId: rows[0].id,
      action: 'create',
      diff: { after: { insumoId, nombre: rows[0].nombre, peso_inicial: rows[0].peso_inicial, peso_final: rows[0].peso_final } },
    });

    await client.query('COMMIT');
    return res.status(201).json({ ok: true, data: rows[0] });
  } catch (e) {
    await client.query('ROLLBACK');
    if (e.code === '23505') return res.status(409).json({ ok: false, error: 'Ya existe una merma con ese nombre' });
    console.error('mermas_create error:', e);
    return res.status(500).json({ ok: false, error: e.message });
  } finally {
    client.release();
  }
};

// PUT /insumos/:id/mermas/:mermaId
exports.mermas_update = async (req, res) => {
  const client = await pool.connect();
  try {
    const bizId = getBusinessId(req);
    const insumoId = Number(req.params.id);
    const mermaId = Number(req.params.mermaId);
    const { nombre, peso_inicial, peso_final, es_default } = req.body || {};
    if (!bizId) return res.status(400).json({ ok: false, error: 'Negocio requerido' });
    if (!Number.isFinite(insumoId) || !Number.isFinite(mermaId)) {
      return res.status(400).json({ ok: false, error: 'ID inválido' });
    }
    if (!(await assertInsumoBiz(insumoId, bizId))) {
      return res.status(404).json({ ok: false, error: 'Insumo no encontrado' });
    }
    await client.query('BEGIN');

    const { rows: beforeMerma } = await client.query(
      `SELECT nombre, peso_inicial, peso_final, es_default FROM insumo_mermas WHERE id = $1 AND insumo_id = $2`,
      [mermaId, insumoId]
    );

    // Pesos ANTES de tocar nada: si peso_inicial/peso_final cambian, hay que
    // recalcular el costo de todas las recetas que ya tienen esta merma aplicada
    // (su costo_unitario quedó persistido con el factor VIEJO la última vez que se
    // guardó esa receta — sin esto, editar una merma no impactaba en ningún lado).
    const pesosCambian = peso_inicial !== undefined || peso_final !== undefined;
    let pesoInicialViejo = null, pesoFinalViejo = null;
    if (pesosCambian) {
      const { rows: viejaRows } = await client.query(
        `SELECT peso_inicial, peso_final FROM insumo_mermas WHERE id = $1 AND insumo_id = $2`,
        [mermaId, insumoId]
      );
      if (viejaRows.length) {
        pesoInicialViejo = Number(viejaRows[0].peso_inicial);
        pesoFinalViejo = Number(viejaRows[0].peso_final);
      }
    }

    if (es_default === true) {
      await client.query(`UPDATE insumo_mermas SET es_default = FALSE WHERE insumo_id = $1`, [insumoId]);
    }
    const sets = [];
    const vals = [];
    if (nombre !== undefined) { vals.push(nombre.trim()); sets.push(`nombre = $${vals.length}`); }
    if (peso_inicial !== undefined) { vals.push(Number(peso_inicial)); sets.push(`peso_inicial = $${vals.length}`); }
    if (peso_final !== undefined) { vals.push(Number(peso_final)); sets.push(`peso_final = $${vals.length}`); }
    if (es_default !== undefined) { vals.push(es_default === true); sets.push(`es_default = $${vals.length}`); }
    if (!sets.length) { await client.query('COMMIT'); return res.json({ ok: true }); }
    vals.push(mermaId, insumoId);
    const { rows } = await client.query(
      `UPDATE insumo_mermas SET ${sets.join(', ')}
        WHERE id = $${vals.length - 1} AND insumo_id = $${vals.length}
        RETURNING id, insumo_id, nombre, peso_inicial, peso_final, es_default, created_at, updated_at`,
      vals
    );
    if (!rows.length) {
      await client.query('ROLLBACK');
      return res.status(404).json({ ok: false, error: 'Merma no encontrada' });
    }

    if (pesosCambian && pesoInicialViejo != null) {
      const factorViejo = pesoFinalViejo > 0 ? pesoInicialViejo / pesoFinalViejo : 1;
      const pesoInicialNuevo = Number(rows[0].peso_inicial);
      const pesoFinalNuevo = Number(rows[0].peso_final);
      const factorNuevo = pesoFinalNuevo > 0 ? pesoInicialNuevo / pesoFinalNuevo : 1;
      // 25/11/2026: la misma cascada que al borrar una merma (propagarCostoInsumo): recalcula cada
      // renglón con los valores actuales de sus mermas (también los que tienen varias, merma_ids),
      // sus recetas y, si son de un elaborado, su costo y las recetas que lo usan, hacia arriba.
      // Antes se multiplicaba por factor solo donde merma_id = esta, y los elaborados no se enteraban.
      if (factorViejo !== factorNuevo) await propagarCostoInsumo(insumoId, bizId, client);
    }

    await logAudit(client, {
      userId: req.user?.id || null, businessId: bizId,
      entityType: 'merma', entityId: mermaId,
      action: 'update',
      diff: computeDiff(beforeMerma[0], {
        nombre: rows[0].nombre, peso_inicial: rows[0].peso_inicial,
        peso_final: rows[0].peso_final, es_default: rows[0].es_default,
      }),
    });

    await client.query('COMMIT');
    return res.json({ ok: true, data: rows[0] });
  } catch (e) {
    await client.query('ROLLBACK');
    if (e.code === '23505') return res.status(409).json({ ok: false, error: 'Ya existe una merma con ese nombre' });
    console.error('mermas_update error:', e);
    return res.status(500).json({ ok: false, error: e.message });
  } finally {
    client.release();
  }
};

// DELETE /insumos/:id/mermas/:mermaId
exports.mermas_remove = async (req, res) => {
  const bizId = getBusinessId(req);
  const insumoId = Number(req.params.id);
  const mermaId = Number(req.params.mermaId);
  if (!bizId) return res.status(400).json({ ok: false, error: 'Negocio requerido' });
  if (!Number.isFinite(insumoId) || !Number.isFinite(mermaId)) {
    return res.status(400).json({ ok: false, error: 'ID inválido' });
  }
  if (!(await assertInsumoBiz(insumoId, bizId))) {
    return res.status(404).json({ ok: false, error: 'Insumo no encontrado' });
  }
  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    // Reemplazo opcional (Diego 11/11): las recetas que tenían esta merma pasan a otra
    // merma del MISMO insumo en vez de quedar sin merma.
    const reemplazoRaw = req.body?.reemplazoId ?? req.query?.reemplazoId;
    const reemplazoId = reemplazoRaw != null && reemplazoRaw !== '' ? Number(reemplazoRaw) : null;
    if (reemplazoId != null) {
      if (!Number.isFinite(reemplazoId) || reemplazoId === mermaId) {
        await client.query('ROLLBACK');
        return res.status(400).json({ ok: false, error: 'Merma de reemplazo inválida' });
      }
      const { rows: rem } = await client.query(
        `SELECT id FROM insumo_mermas WHERE id = $1 AND insumo_id = $2`, [reemplazoId, insumoId]
      );
      if (!rem.length) {
        await client.query('ROLLBACK');
        return res.status(400).json({ ok: false, error: 'La merma de reemplazo no es de este insumo' });
      }
      // Agrega la de reemplazo a las filas que tenían la borrada (sin duplicarla si ya estaba);
      // el UPDATE de abajo después saca la borrada.
      await client.query(
        `UPDATE receta_items
            SET merma_ids = CASE
                  WHEN $2::int = ANY(COALESCE(merma_ids, ARRAY[]::int[])) THEN merma_ids
                  ELSE COALESCE(merma_ids, CASE WHEN merma_id IS NULL THEN ARRAY[]::int[] ELSE ARRAY[merma_id] END) || $2::int
                END
          WHERE insumo_id = $3
            AND (merma_id = $1 OR $1 = ANY(COALESCE(merma_ids, ARRAY[]::int[])))`,
        [mermaId, reemplazoId, insumoId]
      );
    }

    // Antes de borrarla, sacarla de las recetas que la tenían elegida. Si no, esas filas
    // quedaban con su costo inflado por el factor de la merma (la tabla mostraba un costo
    // altísimo hasta volver a guardar la receta) y con un id que ya no existe.
    const { rows: afectados } = await client.query(
      `UPDATE receta_items
          SET merma_ids = NULLIF(array_remove(COALESCE(merma_ids, ARRAY[]::int[]), $1::int), ARRAY[]::int[]),
              merma_id  = (NULLIF(array_remove(COALESCE(merma_ids, ARRAY[]::int[]), $1::int), ARRAY[]::int[]))[1],
              updated_at = NOW()
        WHERE insumo_id = $2
          AND (merma_id = $1 OR $1 = ANY(COALESCE(merma_ids, ARRAY[]::int[])))
       RETURNING receta_id`,
      [mermaId, insumoId]
    );

    const { rowCount } = await client.query(
      `DELETE FROM insumo_mermas WHERE id = $1 AND insumo_id = $2`,
      [mermaId, insumoId]
    );
    if (!rowCount) {
      await client.query('ROLLBACK');
      return res.status(404).json({ ok: false, error: 'Merma no encontrada' });
    }

    // Recalcular el costo de cada fila que usa este insumo (ya sin la merma) y de sus
    // recetas, en cascada hacia los elaborados que lo usan.
    if (afectados.length) await propagarCostoInsumo(insumoId, bizId, client);

    await logAudit(client, {
      userId: req.user?.id || null, businessId: bizId,
      entityType: 'merma', entityId: mermaId,
      action: 'delete',
      diff: { after: { insumoId } },
      metadata: { recetasAfectadas: [...new Set(afectados.map(r => r.receta_id))].length },
    });

    await client.query('COMMIT');
    return res.json({ ok: true, deleted: mermaId, reemplazoId, recetasAfectadas: [...new Set(afectados.map(r => r.receta_id))].length });
  } catch (e) {
    await client.query('ROLLBACK').catch(() => { });
    console.error('mermas_remove error:', e);
    return res.status(500).json({ ok: false, error: e.message });
  } finally {
    client.release();
  }
};

// GET /insumos/:id/mermas/:mermaId/uso
// Recetas activas de la organización que tienen esta merma elegida — para avisar antes de
// borrarla y ofrecer reemplazarla por otra.
exports.mermasUso = async (req, res) => {
  try {
    const bizId = getBusinessId(req);
    const insumoId = Number(req.params.id);
    const mermaId = Number(req.params.mermaId);
    if (!bizId) return res.status(400).json({ ok: false, error: 'Negocio requerido' });
    if (!Number.isFinite(insumoId) || !Number.isFinite(mermaId)) {
      return res.status(400).json({ ok: false, error: 'ID inválido' });
    }
    if (!(await assertInsumoBiz(insumoId, bizId))) {
      return res.status(404).json({ ok: false, error: 'Insumo no encontrado' });
    }
    const orgBizIds = await getOrgBizIds(bizId);
    const { rows } = await pool.query(
      `SELECT DISTINCT r.id AS receta_id,
              COALESCE(NULLIF(r.nombre, ''), ma.nombre, ie.nombre, '(sin nombre)') AS titulo
         FROM receta_items ri
         JOIN recetas r ON r.id = ri.receta_id
         LEFT JOIN maxi_articles ma ON ma.articulo_id = r.article_id AND ma.business_id = r.business_id
         LEFT JOIN insumos ie ON ie.id = r.insumo_id
        WHERE ri.insumo_id = $1
          AND r.business_id = ANY($2)
          AND r.active = TRUE
          AND (ri.merma_id = $3 OR $3 = ANY(COALESCE(ri.merma_ids, ARRAY[]::int[])))
        ORDER BY titulo`,
      [insumoId, orgBizIds, mermaId]
    );
    return res.json({
      ok: true,
      total: rows.length,
      recetas: rows.map(r => ({ recetaId: Number(r.receta_id), titulo: r.titulo })),
    });
  } catch (e) {
    console.error('mermasUso error:', e);
    return res.status(500).json({ ok: false, error: e.message });
  }
};

// GET /insumos/:id/mermas/:mermaId/aplicar-preview
// Recetas que usan este insumo (org-wide, activas) — candidatas a recibir la merma que
// se acaba de marcar como default. Incluye las que ya tenían OTRA merma asignada (se
// muestra cuál, para que el usuario decida caso por caso); excluye solo las que ya
// tienen exactamente esta misma merma (no hay nada que cambiarles).
exports.mermasAplicarPreview = async (req, res) => {
  try {
    const bizId = getBusinessId(req);
    const insumoId = Number(req.params.id);
    const mermaId = Number(req.params.mermaId);
    if (!bizId) return res.status(400).json({ ok: false, error: 'Negocio requerido' });
    if (!Number.isFinite(insumoId) || !Number.isFinite(mermaId)) {
      return res.status(400).json({ ok: false, error: 'ID inválido' });
    }
    if (!(await assertInsumoBiz(insumoId, bizId))) {
      return res.status(404).json({ ok: false, error: 'Insumo no encontrado' });
    }
    const orgBizIds = await getOrgBizIds(bizId);
    const { rows } = await pool.query(
      `SELECT ri.id AS item_id,
              ri.receta_id,
              ri.cantidad,
              ri.unidad,
              imv.nombre AS merma_actual_nombre,
              r.business_id,
              r.article_id,
              r.insumo_id AS receta_insumo_id,
              COALESCE(NULLIF(r.nombre, ''), ma.nombre, ie.nombre, '(sin nombre)') AS titulo
         FROM receta_items ri
         JOIN recetas r ON r.id = ri.receta_id
         LEFT JOIN maxi_articles ma
                ON ma.articulo_id = r.article_id
               AND ma.business_id = r.business_id
         LEFT JOIN insumos ie ON ie.id = r.insumo_id
         LEFT JOIN insumo_mermas imv ON imv.id = ri.merma_id
        WHERE ri.insumo_id = $1
          AND r.business_id = ANY($2)
          AND r.active = TRUE
          AND ri.merma_id IS DISTINCT FROM $3
        ORDER BY titulo`,
      [insumoId, orgBizIds, mermaId]
    );

    // Un insumo puede aparecer en más de un item de la misma receta: agrupamos por receta.
    const porReceta = new Map();
    for (const row of rows) {
      const rid = Number(row.receta_id);
      if (!porReceta.has(rid)) {
        porReceta.set(rid, {
          recetaId: rid,
          titulo: row.titulo,
          businessId: Number(row.business_id),
          esElaborado: row.receta_insumo_id != null,
          items: [],
        });
      }
      porReceta.get(rid).items.push({
        itemId: Number(row.item_id),
        cantidad: Number(row.cantidad),
        unidad: row.unidad,
        mermaActual: row.merma_actual_nombre || null,
      });
    }
    const detalle = Array.from(porReceta.values());

    return res.json({ ok: true, recetas: detalle.length, items: rows.length, detalle });
  } catch (e) {
    console.error('mermasAplicarPreview error:', e);
    return res.status(500).json({ ok: false, error: e.message });
  }
};

// POST /insumos/:id/mermas/:mermaId/aplicar  body { recetaIds?: number[] }
// Asigna esta merma a las líneas de receta de este insumo (tenían otra merma, o
// ninguna), y ajusta el costo_unitario ya persistido: primero deshace el factor de la
// merma vieja que pudieran tener (si no tenían ninguna, factor viejo = 1, no-op) y
// aplica el factor peso_inicial/peso_final de la merma nueva — mismo cálculo que
// calcFactorMerma en el frontend — para que costo_total quede correcto de inmediato
// sin esperar a que se reabra cada receta.
exports.mermasAplicar = async (req, res) => {
  const client = await pool.connect();
  try {
    const bizId = getBusinessId(req);
    const insumoId = Number(req.params.id);
    const mermaId = Number(req.params.mermaId);
    const recetaIdsFiltro = Array.isArray(req.body?.recetaIds)
      ? req.body.recetaIds.map(Number).filter(Number.isFinite)
      : null;
    if (!bizId) return res.status(400).json({ ok: false, error: 'Negocio requerido' });
    if (!Number.isFinite(insumoId) || !Number.isFinite(mermaId)) {
      return res.status(400).json({ ok: false, error: 'ID inválido' });
    }
    if (!(await assertInsumoBiz(insumoId, bizId))) {
      return res.status(404).json({ ok: false, error: 'Insumo no encontrado' });
    }

    await client.query('BEGIN');

    const { rows: mermaRows } = await client.query(
      `SELECT peso_inicial, peso_final FROM insumo_mermas WHERE id = $1 AND insumo_id = $2`,
      [mermaId, insumoId]
    );
    if (!mermaRows.length) {
      await client.query('ROLLBACK');
      return res.status(404).json({ ok: false, error: 'Merma no encontrada' });
    }
    const pesoInicial = Number(mermaRows[0].peso_inicial);
    const pesoFinal = Number(mermaRows[0].peso_final);
    const factor = pesoFinal > 0 ? pesoInicial / pesoFinal : 1;

    const orgBizIds = await getOrgBizIds(bizId, client);
    const filtroRecetasSql = recetaIdsFiltro ? 'AND r.id = ANY($4::bigint[])' : '';
    const paramsItems = recetaIdsFiltro
      ? [insumoId, orgBizIds, mermaId, recetaIdsFiltro]
      : [insumoId, orgBizIds, mermaId];
    const { rows: itemsAfectados } = await client.query(
      `SELECT ri.id, ri.receta_id
         FROM receta_items ri
         JOIN recetas r ON r.id = ri.receta_id
        WHERE ri.insumo_id = $1 AND r.business_id = ANY($2) AND r.active = TRUE
          AND ri.merma_id IS DISTINCT FROM $3
          ${filtroRecetasSql}`,
      paramsItems
    );

    if (itemsAfectados.length === 0) {
      await client.query('COMMIT');
      return res.json({ ok: true, recetasAfectadas: 0, itemsAfectados: 0 });
    }

    const itemIds = itemsAfectados.map(it => it.id);
    // Deshace el factor de la merma vieja de cada item (1 si no tenía ninguna) antes de
    // aplicar el factor de la nueva, para no pisar/componer sobre un costo ya ajustado.
    await client.query(
      `UPDATE receta_items ri
          SET merma_id = $1::int,
              merma_ids = ARRAY[$1::int],
              costo_unitario = ri.costo_unitario / vieja.factor * $2::numeric,
              updated_at = NOW()
         FROM (
           SELECT ri2.id,
                  CASE WHEN imv.peso_final > 0 THEN imv.peso_inicial::numeric / imv.peso_final ELSE 1 END AS factor
             FROM receta_items ri2
             LEFT JOIN insumo_mermas imv ON imv.id = ri2.merma_id
            WHERE ri2.id = ANY($3::int[])
         ) vieja
        WHERE ri.id = vieja.id`,
      [mermaId, factor, itemIds]
    );

    const recetaIds = [...new Set(itemsAfectados.map(it => it.receta_id))];
    await recalcularCostoRecetas(recetaIds, client);

    await client.query('COMMIT');
    return res.json({
      ok: true,
      recetasAfectadas: recetaIds.length,
      itemsAfectados: itemIds.length,
    });
  } catch (e) {
    await client.query('ROLLBACK');
    console.error('mermasAplicar error:', e);
    return res.status(500).json({ ok: false, error: e.message });
  } finally {
    client.release();
  }
};

// PUT /insumos/:id/desperdicio-override
// Body: { pct: number | null }  (null = usar el global de config)
exports.setDesperdicioOverride = async (req, res) => {
  try {
    const bizId = getBusinessId(req);
    const insumoId = Number(req.params.id);
    const { pct } = req.body || {};
    if (!bizId) return res.status(400).json({ ok: false, error: 'Negocio requerido' });
    if (!Number.isFinite(insumoId)) return res.status(400).json({ ok: false, error: 'ID inválido' });
    if (!(await assertInsumoBiz(insumoId, bizId))) {
      return res.status(404).json({ ok: false, error: 'Insumo no encontrado' });
    }
    const val = pct == null || pct === '' ? null : Number(pct);
    if (val != null && (!Number.isFinite(val) || val < 0)) {
      return res.status(400).json({ ok: false, error: 'Porcentaje inválido' });
    }
    await pool.query(
      `UPDATE insumos SET desperdicio_pct_override = $1, updated_at = NOW() WHERE id = $2`,
      [val, insumoId]
    );
    return res.json({ ok: true, desperdicio_pct_override: val });
  } catch (e) {
    console.error('setDesperdicioOverride error:', e);
    return res.status(500).json({ ok: false, error: e.message });
  }
};

// GET /insumos/:id/reemplazar-preview  → cuántas recetas usan este insumo
exports.reemplazarPreview = async (req, res) => {
  try {
    const bizId = getBusinessId(req);
    const insumoId = Number(req.params.id);
    if (!bizId) return res.status(400).json({ ok: false, error: 'Negocio requerido' });
    if (!Number.isFinite(insumoId)) return res.status(400).json({ ok: false, error: 'ID inválido' });
    if (!(await assertInsumoBiz(insumoId, bizId))) {
      return res.status(404).json({ ok: false, error: 'Insumo no encontrado' });
    }
    // Ahora devuelve el detalle (para poder destildar recetas), no solo los conteos.
    const { rows } = await pool.query(
      `SELECT ri.id AS item_id,
              ri.receta_id,
              ri.cantidad,
              ri.unidad,
              r.business_id,
              r.article_id,
              r.insumo_id AS receta_insumo_id,
              COALESCE(NULLIF(r.nombre, ''), ma.nombre, ie.nombre, '(sin nombre)') AS titulo
         FROM receta_items ri
         JOIN recetas r ON r.id = ri.receta_id
         LEFT JOIN maxi_articles ma
                ON ma.articulo_id = r.article_id
               AND ma.business_id = r.business_id
         LEFT JOIN insumos ie ON ie.id = r.insumo_id
        WHERE ri.insumo_id = $1
          AND r.business_id = ANY(
                SELECT id FROM app_businesses
                 WHERE organization_id = (SELECT organization_id FROM app_businesses WHERE id = $2)
              )
          AND r.active = TRUE
        ORDER BY titulo`,
      [insumoId, bizId]
    );

    // Un insumo puede aparecer en más de un item de la misma receta: agrupamos por receta.
    const porReceta = new Map();
    for (const row of rows) {
      const rid = Number(row.receta_id);
      if (!porReceta.has(rid)) {
        porReceta.set(rid, {
          recetaId: rid,
          titulo: row.titulo,
          businessId: Number(row.business_id),
          esElaborado: row.receta_insumo_id != null,
          items: [],
        });
      }
      porReceta.get(rid).items.push({
        itemId: Number(row.item_id),
        cantidad: Number(row.cantidad),
        unidad: row.unidad,
      });
    }
    const detalle = Array.from(porReceta.values());

    return res.json({
      ok: true,
      recetas: detalle.length,
      items: rows.length,
      negocios: new Set(rows.map(r => Number(r.business_id))).size,
      detalle,
    });
  } catch (e) {
    console.error('reemplazarPreview error:', e);
    return res.status(500).json({ ok: false, error: e.message });
  }
};

// GET /insumos/:id/uso → recetas (artículos y elaborados) donde se usa el insumo
exports.usoInsumo = async (req, res) => {
  try {
    const businessId = Number(req.business?.id) || getBusinessId(req);
    const insumoId = Number(req.params.id);
    if (!Number.isFinite(businessId) || !Number.isFinite(insumoId)) {
      return res.status(400).json({ ok: false, error: 'parámetros inválidos' });
    }
    const orgBizIds = await getOrgBizIds(businessId);
    const { rows } = await pool.query(
      `SELECT
         ri.id                AS item_id,
         ri.receta_id,
         ri.cantidad,
         ri.unidad,
         ri.merma            AS aplica_merma,
         ri.merma_id,
         ri.merma_ids,
         im.nombre           AS merma_nombre,
         r.article_id,
         r.insumo_id         AS receta_insumo_id,
         r.nombre            AS receta_nombre,
         r.business_id,
         ma.articulo_id      AS art_codigo,
         ma.nombre           AS art_nombre,
         ie.codigo_maxi      AS elab_codigo,
         ie.nombre           AS elab_nombre,
         NULLIF(btrim(ri.observaciones), '') AS observaciones,
         -- Discontinuada (Diego 07/12/2026): el artículo está en la agrupación Discontinuados de la
         -- organización, o el elaborado en los insumos discontinuados de este negocio.
         CASE WHEN r.insumo_id IS NOT NULL THEN EXISTS (
                SELECT 1 FROM insumo_group_items gi JOIN insumo_groups g ON g.id = gi.group_id
                 WHERE gi.insumo_id = r.insumo_id AND g.business_id = $3 AND g.nombre ~* '^ *discontinuad')
              ELSE EXISTS (
                SELECT 1 FROM agrupaciones g, jsonb_array_elements(COALESCE(g.articulos, '[]'::jsonb)) x
                 WHERE g.business_id = ANY($2::int[]) AND g.nombre ~* '^ *discontinuad'
                   AND (x->>'id' = r.article_id::text OR x #>> '{}' = r.article_id::text))
         END                 AS discontinuada
       FROM receta_items ri
       JOIN recetas r        ON r.id = ri.receta_id
       LEFT JOIN maxi_articles ma ON ma.articulo_id = r.article_id AND ma.business_id = r.business_id
       LEFT JOIN insumos ie  ON ie.id = r.insumo_id
       LEFT JOIN insumo_mermas im ON im.id = ri.merma_id
      WHERE ri.insumo_id = $1 AND r.business_id = ANY($2::int[]) AND r.active = TRUE
      ORDER BY COALESCE(ma.nombre, ie.nombre, r.nombre)`,
      [insumoId, orgBizIds, businessId]
    );
    const uso = rows.map(x => ({
      business_id: Number(x.business_id),
      observaciones: x.observaciones || null,
      discontinuada: !!x.discontinuada,
      item_id: x.item_id,
      receta_id: x.receta_id,
      es_elaborado: x.receta_insumo_id != null,
      // id del artículo o insumo elaborado DUEÑO de esta receta — permite abrirla
      // directo desde la pestaña Uso (ver TabUsoInsumo.jsx) sin pasar por receta_id.
      owner_id: x.receta_insumo_id != null ? x.receta_insumo_id : (x.article_id ?? null),
      codigo: x.receta_insumo_id != null ? (x.elab_codigo || null) : (x.art_codigo != null ? String(x.art_codigo) : null),
      nombre: x.receta_insumo_id != null ? (x.elab_nombre || x.receta_nombre) : (x.art_nombre || x.receta_nombre),
      cantidad: Number(x.cantidad) || 0,
      unidad: x.unidad || 'u',
      aplica_merma: !!x.aplica_merma,
      merma_id: x.merma_id ?? null,
      merma_ids: Array.isArray(x.merma_ids) && x.merma_ids.length ? x.merma_ids : (x.merma_id != null ? [x.merma_id] : []),
      merma_nombre: x.merma_nombre || null,
    }));
    return res.json({ ok: true, uso, total: uso.length });
  } catch (e) {
    console.error('usoInsumo error:', { code: e.code, msg: e.message });
    return res.status(500).json({ ok: false, error: e.message });
  }
};

// POST /insumos/:id/uso/discontinuar  body { recetas: [{ owner_id, es_elaborado, business_id }] }
// Discontinúa recetas desde la pestaña Uso del insumo (Diego 07/12/2026). Un artículo pasa a la
// agrupación Discontinuados con el mismo endpoint que usa la tabla (create-or-move: lo saca de las
// demás); un elaborado entra en los insumos discontinuados de este negocio. El aviso lo arma
// services/avisosInsumos.js (usoDiscontinuar) con lo que devuelve.
exports.usoInsumoDiscontinuar = async (req, res) => {
  try {
    const businessId = Number(req.business?.id) || getBusinessId(req);
    const insumoId = Number(req.params.id);
    const recetas = Array.isArray(req.body?.recetas) ? req.body.recetas : [];
    if (!Number.isFinite(businessId) || !Number.isFinite(insumoId) || !recetas.length) {
      return res.status(400).json({ ok: false, error: 'parámetros inválidos' });
    }
    const orgBizIds = (await getOrgBizIds(businessId)).map(Number);
    const porNegocio = new Map();
    const elaborados = new Set();
    for (const r of recetas) {
      const id = Number(r?.owner_id);
      if (!Number.isFinite(id) || id === 0) continue;
      if (r?.es_elaborado) { if (id > 0) elaborados.add(id); continue; }
      const b = Number(r?.business_id) || businessId;
      if (!orgBizIds.includes(b)) continue;
      if (!porNegocio.has(b)) porNegocio.set(b, new Set());
      porNegocio.get(b).add(id);
    }
    const nombres = [];

    // Artículos: el mismo create-or-move de la tabla, una vez por negocio.
    const { createOrMoveAgrupacion } = require('./agrupacionesController');
    for (const [b, set] of porNegocio) {
      const ids = [...set];
      const r = await new Promise((resolve) => {
        const fakeRes = {
          statusCode: 200,
          status(c) { this.statusCode = c; return this; },
          json(body) { resolve({ status: this.statusCode, body }); return this; },
        };
        createOrMoveAgrupacion({
          businessId: b, params: {}, query: {}, headers: {}, header: () => undefined,
          user: req.user, body: { nombre: 'Discontinuados', ids },
        }, fakeRes);
      });
      if (r.status >= 400 || r.body?.ok === false) {
        return res.status(500).json({ ok: false, error: r.body?.error || 'No se pudo discontinuar' });
      }
      const { rows } = await pool.query(
        `SELECT nombre FROM maxi_articles WHERE business_id = $1 AND articulo_id = ANY($2::int[])`, [b, ids]);
      nombres.push(...rows.map((x) => x.nombre));
    }

    // Elaborados: a los insumos discontinuados de este negocio (se crea la agrupación si no está).
    if (elaborados.size) {
      const ids = [...elaborados];
      let { rows: g } = await pool.query(
        `SELECT id FROM insumo_groups WHERE business_id = $1 AND nombre ~* '^ *discontinuad' ORDER BY id LIMIT 1`, [businessId]);
      if (!g.length) {
        ({ rows: g } = await pool.query(
          `INSERT INTO insumo_groups (business_id, nombre) VALUES ($1, 'Discontinuados') RETURNING id`, [businessId]));
      }
      await pool.query(
        `INSERT INTO insumo_group_items (group_id, insumo_id)
         SELECT $1, i.id FROM insumos i WHERE i.id = ANY($2::int[]) AND i.business_id = ANY($3::int[])
         ON CONFLICT DO NOTHING`,
        [g[0].id, ids, orgBizIds]
      );
      const { rows } = await pool.query(`SELECT nombre FROM insumos WHERE id = ANY($1::int[])`, [ids]);
      nombres.push(...rows.map((x) => x.nombre));
    }

    return res.json({ ok: true, discontinuadas: nombres.length, nombres });
  } catch (e) {
    console.error('usoInsumoDiscontinuar error:', { code: e.code, msg: e.message });
    return res.status(500).json({ ok: false, error: e.message });
  }
};

// GET /insumos/:id/uso-resumen?limit=5 → versión liviana de usoInsumo para el
// tooltip de la columna "Uso": top N recetas (deduplicadas) ordenadas por venta
// del artículo en los últimos 30 días — las de un elaborado sin venta propia
// (o sin ventas en el período) quedan al final, en 0. No reemplaza la pestaña
// "Uso" completa (TabUsoInsumo), que sigue trayendo el detalle fila por fila.
exports.usoInsumoResumen = async (req, res) => {
  try {
    const businessId = Number(req.business?.id) || getBusinessId(req);
    const insumoId = Number(req.params.id);
    if (!Number.isFinite(businessId) || !Number.isFinite(insumoId)) {
      return res.status(400).json({ ok: false, error: 'parámetros inválidos' });
    }
    const limit = Math.min(Math.max(Number(req.query.limit) || 5, 1), 20);
    const to = new Date();
    const from = new Date(to);
    from.setDate(from.getDate() - 30);
    const toStr = to.toISOString().slice(0, 10);
    const fromStr = from.toISOString().slice(0, 10);

    const { rows } = await pool.query(
      `SELECT DISTINCT r.id AS receta_id, r.article_id, r.insumo_id AS receta_insumo_id,
              r.nombre AS receta_nombre,
              ma.nombre AS art_nombre, ie.nombre AS elab_nombre
         FROM receta_items ri
         JOIN recetas r ON r.id = ri.receta_id
         LEFT JOIN maxi_articles ma ON ma.articulo_id = r.article_id AND ma.business_id = r.business_id
         LEFT JOIN insumos ie ON ie.id = r.insumo_id
        WHERE ri.insumo_id = $1 AND r.business_id = $2 AND r.active = TRUE`,
      [insumoId, businessId]
    );

    const articleIds = [...new Set(rows.filter(r => r.article_id != null).map(r => Number(r.article_id)))];
    const ventasByArticle = new Map();
    if (articleIds.length) {
      const { rows: ventas } = await pool.query(
        `SELECT article_id, SUM(amount)::numeric AS total_amount, SUM(qty)::numeric AS total_qty
           FROM sales_daily_items
          WHERE business_id = $1 AND day BETWEEN $2::date AND $3::date AND article_id = ANY($4::int[])
          GROUP BY article_id`,
        [businessId, fromStr, toStr, articleIds]
      );
      for (const v of ventas) {
        ventasByArticle.set(Number(v.article_id), { amount: Number(v.total_amount) || 0, qty: Number(v.total_qty) || 0 });
      }
    }

    const items = rows
      .map((r) => {
        const esElaborado = r.receta_insumo_id != null;
        const nombre = esElaborado ? (r.elab_nombre || r.receta_nombre) : (r.art_nombre || r.receta_nombre);
        const ventas = r.article_id != null ? (ventasByArticle.get(Number(r.article_id)) || { amount: 0, qty: 0 }) : { amount: 0, qty: 0 };
        return {
          receta_id: r.receta_id,
          nombre: nombre || `Receta #${r.receta_id}`,
          es_elaborado: esElaborado,
          ventas_amount: ventas.amount,
          ventas_qty: ventas.qty,
        };
      })
      .sort((a, b) => b.ventas_amount - a.ventas_amount);

    return res.json({ ok: true, total: items.length, items: items.slice(0, limit) });
  } catch (e) {
    console.error('usoInsumoResumen error:', { code: e.code, msg: e.message });
    return res.status(500).json({ ok: false, error: e.message });
  }
};

// PUT /insumos/:id/uso/:itemId/merma  body { mermaIds: number[] }  (admite legacy { mermaId })
// Reasigna la(s) merma(s) de UN ítem puntual (una fila de la pestaña Uso) sin pasar
// por el guardado completo de esa receta — puede ser más de una combinada, igual
// que el multi-select de "avanzadas" en el editor de receta. Ajusta costo_unitario
// (÷ factor viejo × factor nuevo combinado, mismo criterio que mermas_update al
// editar los pesos de una merma) y recalcula la receta afectada.
exports.usoInsumoCambiarMerma = async (req, res) => {
  const client = await pool.connect();
  try {
    const bizId = getBusinessId(req);
    const insumoId = Number(req.params.id);
    const itemId = Number(req.params.itemId);
    const mermaIdsNuevo = Array.isArray(req.body?.mermaIds)
      ? req.body.mermaIds.map(Number).filter(n => Number.isFinite(n) && n > 0)
      : (req.body?.mermaId != null ? [Number(req.body.mermaId)] : []);
    if (!bizId) return res.status(400).json({ ok: false, error: 'Negocio requerido' });
    if (!Number.isFinite(insumoId) || !Number.isFinite(itemId)) {
      return res.status(400).json({ ok: false, error: 'ID inválido' });
    }

    await client.query('BEGIN');

    const { rows: itemRows } = await client.query(
      `SELECT ri.id, ri.receta_id, ri.costo_unitario, ri.merma_id, ri.merma_ids, r.business_id
         FROM receta_items ri
         JOIN recetas r ON r.id = ri.receta_id
        WHERE ri.id = $1 AND ri.insumo_id = $2`,
      [itemId, insumoId]
    );
    if (!itemRows.length) {
      await client.query('ROLLBACK');
      return res.status(404).json({ ok: false, error: 'Ítem no encontrado' });
    }
    const item = itemRows[0];

    const orgBizIds = await getOrgBizIds(bizId, client);
    // Number(): r.business_id viene como STRING de la DB (bigint) — .includes()
    // no convierte tipos, así que sin este cast esta validación daba siempre
    // falso (bug real, detectado al diagnosticar el mismo chequeo en
    // usoInsumoCambiarCantidad).
    if (!orgBizIds.includes(Number(item.business_id))) {
      await client.query('ROLLBACK');
      return res.status(403).json({ ok: false, error: 'No autorizado' });
    }

    // Factor combinado: producto de (peso_inicial/peso_final) de cada merma elegida
    // — mismo criterio que el renderValue del multi-select de "avanzadas". `null`
    // significa que alguna de las ids no existe o no pertenece a este insumo.
    const factorCombinadoDe = async (ids) => {
      if (!ids.length) return 1;
      const { rows } = await client.query(
        `SELECT id, peso_inicial, peso_final FROM insumo_mermas WHERE id = ANY($1::int[]) AND insumo_id = $2`,
        [ids, insumoId]
      );
      if (rows.length !== ids.length) return null;
      return rows.reduce((acc, m) => {
        const f = Number(m.peso_final) > 0 ? Number(m.peso_inicial) / Number(m.peso_final) : 1;
        return acc * f;
      }, 1);
    };

    const factorNuevo = await factorCombinadoDe(mermaIdsNuevo);
    if (factorNuevo == null) {
      await client.query('ROLLBACK');
      return res.status(400).json({ ok: false, error: 'Alguna merma no pertenece a este insumo' });
    }

    const idsViejos = Array.isArray(item.merma_ids) && item.merma_ids.length
      ? item.merma_ids
      : (item.merma_id != null ? [item.merma_id] : []);
    const factorViejo = (await factorCombinadoDe(idsViejos)) ?? 1;

    const costoViejo = Number(item.costo_unitario) || 0;
    const costoNuevo = factorViejo > 0 ? (costoViejo / factorViejo) * factorNuevo : costoViejo * factorNuevo;

    await client.query(
      `UPDATE receta_items
          SET merma_id = $1, merma_ids = $2, costo_unitario = $3, updated_at = NOW()
        WHERE id = $4`,
      [mermaIdsNuevo[0] ?? null, mermaIdsNuevo.length ? mermaIdsNuevo : null, Number(costoNuevo.toFixed(6)), itemId]
    );
    await recalcularCostoRecetas([item.receta_id], client);

    await logAudit(client, {
      userId: req.user?.id || null, businessId: item.business_id,
      entityType: 'receta_item_merma', entityId: itemId,
      action: 'update',
      diff: { before: { mermaIds: idsViejos }, after: { mermaIds: mermaIdsNuevo } },
      metadata: { insumoId, recetaId: item.receta_id },
    });

    await client.query('COMMIT');
    return res.json({ ok: true });
  } catch (e) {
    await client.query('ROLLBACK');
    console.error('usoInsumoCambiarMerma error:', e);
    return res.status(500).json({ ok: false, error: e.message });
  } finally {
    client.release();
  }
};

// PUT /insumos/:id/uso/:itemId/cantidad  body { cantidad: number }
// Corrige la cantidad de UN ítem puntual (una fila de la pestaña Uso) sin pasar
// por el guardado completo de esa receta — mismo patrón que
// usoInsumoCambiarMerma (UPDATE puntual por id, no el DELETE+INSERT que hace
// el guardado completo de recetaWrite.js). No toca costo_unitario (no cambia
// al variar la cantidad): solo recalcula el costo_total de la receta afectada.
exports.usoInsumoCambiarCantidad = async (req, res) => {
  const client = await pool.connect();
  try {
    const bizId = getBusinessId(req);
    const insumoId = Number(req.params.id);
    const itemId = Number(req.params.itemId);
    const cantidadNueva = Number(req.body?.cantidad);
    if (!bizId) return res.status(400).json({ ok: false, error: 'Negocio requerido' });
    if (!Number.isFinite(insumoId) || !Number.isFinite(itemId)) {
      return res.status(400).json({ ok: false, error: 'ID inválido' });
    }
    if (!Number.isFinite(cantidadNueva) || cantidadNueva <= 0) {
      return res.status(400).json({ ok: false, error: 'Cantidad inválida' });
    }

    await client.query('BEGIN');

    const { rows: itemRows } = await client.query(
      `SELECT ri.id, ri.receta_id, ri.cantidad AS cantidad_vieja, r.business_id
         FROM receta_items ri
         JOIN recetas r ON r.id = ri.receta_id
        WHERE ri.id = $1 AND ri.insumo_id = $2`,
      [itemId, insumoId]
    );
    if (!itemRows.length) {
      await client.query('ROLLBACK');
      return res.status(404).json({ ok: false, error: 'Ítem no encontrado' });
    }
    const item = itemRows[0];

    const orgBizIds = await getOrgBizIds(bizId, client);
    // Number(): r.business_id viene como STRING de la DB (bigint) — .includes()
    // no convierte tipos, así que sin este cast esta validación daba siempre
    // falso (confirmado con el log de diagnóstico: itemBusinessId '213' string
    // vs orgBizIds [213] number).
    if (!orgBizIds.includes(Number(item.business_id))) {
      await client.query('ROLLBACK');
      return res.status(403).json({ ok: false, error: 'No autorizado' });
    }

    await client.query(
      `UPDATE receta_items SET cantidad = $1, updated_at = NOW() WHERE id = $2`,
      [cantidadNueva, itemId]
    );
    await recalcularCostoRecetas([item.receta_id], client);

    await logAudit(client, {
      userId: req.user?.id || null, businessId: item.business_id,
      entityType: 'receta_item_cantidad', entityId: itemId,
      action: 'update',
      diff: { before: { cantidad: Number(item.cantidad_vieja) }, after: { cantidad: cantidadNueva } },
      metadata: { insumoId, recetaId: item.receta_id },
    });

    await client.query('COMMIT');
    return res.json({ ok: true, cantidad: cantidadNueva });
  } catch (e) {
    await client.query('ROLLBACK');
    console.error('usoInsumoCambiarCantidad error:', e);
    return res.status(500).json({ ok: false, error: e.message });
  } finally {
    client.release();
  }
};

// POST /insumos/:id/uso/quitar  body { itemIds: number[] }
// Saca el insumo de una o varias recetas (filas de la pestaña Uso) de un
// plumazo — DELETE directo de esas filas de receta_items (no un guardado
// completo de cada receta) y recalcula el costo de las recetas afectadas.
// Filas que no pertenezcan a este insumo o a un negocio de la organización
// se ignoran en silencio (no rompen el resto del lote).
exports.usoInsumoQuitar = async (req, res) => {
  const client = await pool.connect();
  try {
    const bizId = getBusinessId(req);
    const insumoId = Number(req.params.id);
    const itemIds = Array.isArray(req.body?.itemIds)
      ? req.body.itemIds.map(Number).filter(n => Number.isFinite(n) && n > 0)
      : [];
    if (!bizId) return res.status(400).json({ ok: false, error: 'Negocio requerido' });
    if (!Number.isFinite(insumoId)) {
      return res.status(400).json({ ok: false, error: 'ID inválido' });
    }
    if (!itemIds.length) {
      return res.status(400).json({ ok: false, error: 'itemIds requerido' });
    }

    await client.query('BEGIN');

    const { rows: itemRows } = await client.query(
      `SELECT ri.id, ri.receta_id, ri.cantidad, r.business_id
         FROM receta_items ri
         JOIN recetas r ON r.id = ri.receta_id
        WHERE ri.id = ANY($1::int[]) AND ri.insumo_id = $2`,
      [itemIds, insumoId]
    );
    if (!itemRows.length) {
      await client.query('ROLLBACK');
      return res.status(404).json({ ok: false, error: 'Ítems no encontrados' });
    }

    const orgBizIds = await getOrgBizIds(bizId, client);
    // Mismo cast que usoInsumoCambiarMerma/Cantidad: business_id viene como
    // string (bigint) de la DB — sin Number(), .includes() nunca matchea.
    const autorizados = itemRows.filter(r => orgBizIds.includes(Number(r.business_id)));
    if (!autorizados.length) {
      await client.query('ROLLBACK');
      return res.status(403).json({ ok: false, error: 'No autorizado' });
    }

    const idsAEliminar = autorizados.map(r => r.id);
    await client.query(
      `DELETE FROM receta_items WHERE id = ANY($1::int[])`,
      [idsAEliminar]
    );

    const recetaIds = [...new Set(autorizados.map(r => r.receta_id))];
    await recalcularCostoRecetas(recetaIds, client);

    await client.query('COMMIT');

    const uid = req.user?.id || null;
    Promise.all(autorizados.map(r => logAudit(null, {
      userId: uid, businessId: r.business_id,
      entityType: 'receta_item', entityId: r.id,
      action: 'delete',
      diff: { before: { insumoId, cantidad: Number(r.cantidad) || 0 }, after: null },
      metadata: { insumoId, recetaId: r.receta_id },
    }))).catch(e => console.error('[usoInsumoQuitar] audit log:', e?.message));

    return res.json({ ok: true, removed: idsAEliminar.length, recetasAfectadas: recetaIds.length });
  } catch (e) {
    await client.query('ROLLBACK');
    console.error('usoInsumoQuitar error:', e);
    return res.status(500).json({ ok: false, error: e.message });
  } finally {
    client.release();
  }
};

// POST /insumos/:id/reemplazar  body { nuevoInsumoId }
// Reemplaza el insumo viejo por el nuevo en todas las recetas del negocio activo.
exports.reemplazarInsumo = async (req, res) => {
  const client = await pool.connect();
  try {
    const bizId = getBusinessId(req);
    const viejoId = Number(req.params.id);
    const nuevoId = Number(req.body?.nuevoInsumoId);
        // Opcional: si viene, el reemplazo se limita a estas recetas (las tildadas en el modal).
    const recetaIdsFiltro = Array.isArray(req.body?.recetaIds)
      ? req.body.recetaIds.map(Number).filter(Number.isFinite)
      : null;
    if (!bizId) return res.status(400).json({ ok: false, error: 'Negocio requerido' });
    if (!Number.isFinite(viejoId) || !Number.isFinite(nuevoId)) {
      return res.status(400).json({ ok: false, error: 'IDs inválidos' });
    }
    if (viejoId === nuevoId) {
      return res.status(400).json({ ok: false, error: 'El insumo nuevo debe ser distinto del viejo' });
    }
    // Ambos insumos deben pertenecer al negocio
    if (!(await assertInsumoBiz(viejoId, bizId))) {
      return res.status(404).json({ ok: false, error: 'Insumo a reemplazar no encontrado' });
    }
    if (!(await assertInsumoBiz(nuevoId, bizId))) {
      return res.status(404).json({ ok: false, error: 'Insumo nuevo no encontrado' });
    }

    await client.query('BEGIN');

    // Datos del insumo nuevo (precio y unidad base) para recalcular costo_unitario
    const { rows: nuevoRows } = await client.query(
      `SELECT id, precio_ref, unidad_med FROM insumos WHERE id = $1`, [nuevoId]
    );
    const precioNuevo = Number(nuevoRows[0]?.precio_ref) || 0;
    const unidadBaseNuevo = String(nuevoRows[0]?.unidad_med || 'u').toLowerCase().trim();

    // Merma default del insumo nuevo (si tiene)
    const { rows: mermaRows } = await client.query(
      `SELECT id FROM insumo_mermas WHERE insumo_id = $1 AND es_default = TRUE LIMIT 1`, [nuevoId]
    );
    const mermaDefaultId = mermaRows[0]?.id || null;

    // Negocios de la organización del negocio activo (reemplazo a nivel org)
    const { rows: orgBiz } = await client.query(
      `SELECT id FROM app_businesses
        WHERE organization_id = (SELECT organization_id FROM app_businesses WHERE id = $1)`,
      [bizId]
    );
    const bizIds = orgBiz.map(b => b.id);
    // Fallback: si no hay org, al menos el negocio activo
    const negocios = bizIds.length ? bizIds : [bizId];

    // Recetas de TODOS los negocios de la org donde aparece el insumo viejo
    const filtroRecetasSql = recetaIdsFiltro ? 'AND r.id = ANY($3::bigint[])' : '';
    const paramsItems = recetaIdsFiltro
      ? [viejoId, negocios, recetaIdsFiltro]
      : [viejoId, negocios];
    const { rows: itemsAfectados } = await client.query(
      `SELECT ri.id, ri.receta_id, ri.cantidad, ri.unidad, r.business_id
         FROM receta_items ri
         JOIN recetas r ON r.id = ri.receta_id
        WHERE ri.insumo_id = $1 AND r.business_id = ANY($2) AND r.active = TRUE
          ${filtroRecetasSql}`,
      paramsItems
    );

    if (itemsAfectados.length === 0) {
      await client.query('COMMIT');
      return res.json({ ok: true, recetasAfectadas: 0, itemsAfectados: 0 });
    }

    // Reemplazar en cada item: insumo_id nuevo, costo_unitario recalculado, merma default del nuevo
    const mermaIdsNuevo = mermaDefaultId != null ? [Number(mermaDefaultId)] : null;
    for (const it of itemsAfectados) {
      // Convertir el precio del nuevo insumo (en su unidad base) a la unidad del item
      const unidadItem = String(it.unidad || unidadBaseNuevo || 'u').toLowerCase().trim();
      const factor = factorConversion(unidadBaseNuevo, unidadItem);
      const costoUnit = factor > 0 ? precioNuevo / factor : precioNuevo;
      await client.query(
        `UPDATE receta_items
            SET insumo_id = $1, costo_unitario = $2, merma_id = $3,
                merma_ids = $4,
                updated_at = NOW()
          WHERE id = $5`,
        [nuevoId, Number(costoUnit.toFixed(4)), mermaDefaultId, mermaIdsNuevo, it.id]
      );
    }

    // Recalcular costo_total de las recetas afectadas (SUM de cantidad × costo_unitario)
    const recetaIds = [...new Set(itemsAfectados.map(it => it.receta_id))];
    await recalcularCostoRecetas(recetaIds, client);

    await client.query('COMMIT');
    return res.json({
      ok: true,
      recetasAfectadas: recetaIds.length,
      itemsAfectados: itemsAfectados.length,
    });
  } catch (e) {
    await client.query('ROLLBACK');
    console.error('reemplazarInsumo error:', e);
    return res.status(500).json({ ok: false, error: e.message });
  } finally {
    client.release();
  }
};

// ============================================================================
// GET /businesses/:businessId/insumos/:id/bonificacion/estado
// Estado de bonificación del insumo para el chip + popover.
// No escribe nada. Solo detecta y reporta.
// ============================================================================
exports.estadoBonificacion = async (req, res) => {
  // El middleware resolveInsumoBusiness ya redirigió req.business al principal
  // (147) donde viven los insumos org-wide. NO usar getBusinessId: lee el header
  // crudo (204) e ignora esa redirección.
  const businessId = Number(req.business?.id) || getBusinessId(req);
  const insumoId = Number(req.params.id);
  if (!Number.isFinite(businessId) || !Number.isFinite(insumoId)) {
    return res.status(400).json({ ok: false, error: 'parámetros inválidos' });
  }
  try {
    // Estado persistido del insumo
    const { rows: insRows } = await pool.query(
            `SELECT precio_ref, unidad_med, bonif_aceptada, bonif_descartada_factura, bonif_ratio
         FROM insumos WHERE id = $1 AND business_id = $2`,
      [insumoId, businessId]
    );
    if (!insRows.length) return res.status(404).json({ ok: false, error: 'insumo no encontrado' });
    const ins = insRows[0];

    // Compras org-wide: el costo de reposición mira el último comprobante de
    // CUALQUIER negocio de la org (las compras son per-business, el costo es único).
    const orgBizIds = await getOrgBizIds(businessId);
    const importeCosto = importeSql('pi', await getConImpuestos(businessId));
    // Último comprobante del insumo (agrupado por factura_key + proveedor)
    const { rows: compRows } = await pool.query(
      `SELECT
         p.factura_key,
         p.proveedor_id,
         MAX(p.fecha)                                                   AS fecha,
         SUM(CASE WHEN pi.precio_total > 0 THEN pi.cantidad ELSE 0 END) AS facturadas,
         SUM(CASE WHEN pi.precio_total = 0 THEN pi.cantidad ELSE 0 END) AS bonificadas,
         SUM(${importeCosto}) AS importe_total
       FROM purchases p
       JOIN purchase_items pi ON pi.purchase_id = p.id
      WHERE pi.insumo_id = $1 AND pi.business_id = ANY($2::int[])
      GROUP BY p.factura_key, p.proveedor_id
      ORDER BY MAX(p.fecha) DESC, MAX(p.id) DESC
      LIMIT 1`,
      [insumoId, orgBizIds]
    );
    const comp = compRows[0] || null;

    const costoVigente = Number(ins.precio_ref) || 0;
    const unidad = ins.unidad_med || null;

    // Sin compras → sin bonificación posible
    if (!comp) {
      return res.json({
        ok: true,
        estado: 'sin_promocion',
        costo_vigente: costoVigente,
        unidad,
        bonif_aceptada: !!ins.bonif_aceptada,
        sugerencia: null,
      });
    }

    const facturadas = Number(comp.facturadas) || 0;
    const bonificadas = Number(comp.bonificadas) || 0;
    const importe = Number(comp.importe_total) || 0;
    const recibidas = facturadas + bonificadas;
    const costoSiAplica = recibidas > 0
      ? Math.round((importe / recibidas) * 10000) / 10000
      : 0;

    // Ratio y etiqueta (spec §3.3)
    let promo = 'sin_promocion';
    let ratioN = null;
    let irregular = false;
    if (bonificadas > 0 && facturadas > 0) {
      ratioN = facturadas / bonificadas;
      if (Math.abs(ratioN - Math.round(ratioN)) < 0.01) {
        promo = `${Math.round(ratioN)}+1`;
      } else {
        promo = 'irregular';
        irregular = true;
      }
    }

       // ¿Ya está aceptada?
    if (ins.bonif_aceptada) {
      // Precio de lista org-wide: última línea con precio > 0 en cualquier negocio
      // de la org. Sirve para que el popover muestre "Sin promoción" = precio real
      // de lista, no el costo con promo ya aplicado.
      const { rows: listaRows } = await pool.query(
        `SELECT pi_ult.precio AS precio_lista
           FROM purchase_items pi_ult
          WHERE pi_ult.insumo_id = $1 AND pi_ult.business_id = ANY($2::int[]) AND pi_ult.precio > 0
          ORDER BY pi_ult.fecha DESC, pi_ult.id DESC LIMIT 1`,
        [insumoId, orgBizIds]
      );
      const precioLista = Number(listaRows[0]?.precio_lista) || 0;
      // La etiqueta muestra el ratio que el usuario aplicó (guardado en bonif_ratio),
      // no el detectado del comprobante. Fallback al detectado si no hay ratio guardado.
      const promoAplicada = ins.bonif_ratio != null ? `${ins.bonif_ratio}+1` : promo;
      return res.json({
        ok: true,
        estado: 'aplicada',
        costo_vigente: costoVigente,          // ya es el costo real (precio_ref actualizado)
        precio_lista: precioLista,            // precio de lista para la fila "Sin promoción"
        unidad,
        bonif_aceptada: true,
        promo: promoAplicada,
        factura_key: comp.factura_key,
        fecha: comp.fecha,
        facturadas,
        bonificadas,
        recibidas,
        importe_ultimo: importe,
        ahorro_pct: null,                     // ya aplicado, no hay delta que mostrar
        sugerencia: null,
      });
    }

    // ¿El último comprobante fue descartado? → sin sugerencia
    const descartado = comp.factura_key && comp.factura_key === ins.bonif_descartada_factura;

    // ¿Hay bonificación no aplicada ni descartada, con ratio regular? → sugerencia pendiente
    const haySugerencia = bonificadas > 0 && !irregular && !descartado;

    return res.json({
      ok: true,
      estado: haySugerencia ? 'sugerencia_pendiente' : 'sin_promocion',
      costo_vigente: costoVigente,            // precio de lista (no aplicada)
      unidad,
      bonif_aceptada: false,
      factura_key: comp.factura_key,
      fecha: comp.fecha,
      facturadas,
      bonificadas,
      recibidas,
      importe_ultimo: importe,
      irregular,
      descartado,
      sugerencia: haySugerencia ? {
        promo,
        ratio_n: Math.round(ratioN),
        costo_si_aplica: costoSiAplica,
        ahorro_pct: costoVigente > 0
          ? Math.round((1 - costoSiAplica / costoVigente) * 1000) / 10
          : null,
      } : null,
    });
  } catch (e) {
    console.error('estadoBonificacion error:', { code: e.code, msg: e.message });
    return res.status(500).json({ ok: false, error: e.message });
  }
};

// ============================================================================
// POST /businesses/:businessId/insumos/:id/bonificacion/aplicar
// Body opcional: { n }  (ratio manual "n+1"; si no viene, usa la bonificación
// real detectada en el último comprobante del insumo)
//
// Escribe el costo real en precio_ref, prende el flag, y propaga en cascada.
// Principio sagrado: solo se ejecuta por acción explícita del usuario.
// ============================================================================
exports.aplicarBonificacion = async (req, res) => {
  // El middleware resolveInsumoBusiness ya redirigió req.business al principal
  // (147) donde viven los insumos org-wide. NO usar getBusinessId: lee el header
  // crudo (204) e ignora esa redirección.
  const businessId = Number(req.business?.id) || getBusinessId(req);
  const insumoId = Number(req.params.id);
  const nManual = req.body?.n != null ? Number(req.body.n) : null;
  if (!Number.isFinite(businessId) || !Number.isFinite(insumoId)) {
    return res.status(400).json({ ok: false, error: 'parámetros inválidos' });
  }
  if (nManual != null && (!Number.isFinite(nManual) || nManual <= 0)) {
    return res.status(400).json({ ok: false, error: 'ratio n inválido' });
  }
  const { propagarCostoInsumo } = require('../services/costoRecetaService');
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    // Compras org-wide: mismo criterio que estadoBonificacion. Las compras son
    // per-business (viven en el subnegocio, ej. 204) pero el costo del insumo es
    // único por org. Buscar solo en el principal (147) da 0 filas → "no tiene compras".
    const orgBizIds = await getOrgBizIds(businessId);
    const importeCosto = importeSql('pi', await getConImpuestos(businessId, client));
    // Traer el último comprobante (factura_key) del insumo, con sus totales.
    // Agrupamos por factura_key + proveedor_id (spec §3.1), no por purchase_id,
    // para tolerar comprobantes cargados partidos por sucursal.
    const { rows: compRows } = await client.query(
      `SELECT
         p.factura_key,
         p.proveedor_id,
         MAX(p.fecha)                                                   AS fecha,
         SUM(CASE WHEN pi.precio_total > 0 THEN pi.cantidad ELSE 0 END) AS facturadas,
         SUM(CASE WHEN pi.precio_total = 0 THEN pi.cantidad ELSE 0 END) AS bonificadas,
         SUM(${importeCosto}) AS importe_total
       FROM purchases p
       JOIN purchase_items pi ON pi.purchase_id = p.id
      WHERE pi.insumo_id = $1 AND pi.business_id = ANY($2::int[])
      GROUP BY p.factura_key, p.proveedor_id
      ORDER BY MAX(p.fecha) DESC, MAX(p.id) DESC
      LIMIT 1`,
      [insumoId, orgBizIds]
    );
    const comp = compRows[0];
    if (!comp) {
      await client.query('ROLLBACK');
      return res.status(400).json({ ok: false, error: 'el insumo no tiene compras' });
    }
    const facturadas = Number(comp.facturadas) || 0;
    const importe = Number(comp.importe_total) || 0;
    if (!facturadas || !importe) {
      await client.query('ROLLBACK');
      return res.status(400).json({ ok: false, error: 'comprobante sin unidades facturadas' });
    }
        // Bonificadas: manual (facturadas / n) o las reales del comprobante
    const bonificadasReales = Number(comp.bonificadas) || 0;
    const bonificadas = nManual != null
      ? facturadas / nManual
      : bonificadasReales;
    const recibidas = facturadas + bonificadas;
    const costoReal = recibidas > 0
      ? Math.round((importe / recibidas) * 10000) / 10000
      : 0;
    if (!costoReal) {
      await client.query('ROLLBACK');
      return res.status(400).json({ ok: false, error: 'no se pudo calcular el costo real' });
    }
    // Ratio a persistir para la etiqueta del chip. Si vino manual, ese;
    // si no, el detectado (facturadas/bonificadas) redondeado, o null si irregular.
    let ratioGuardado = null;
    if (nManual != null) {
      ratioGuardado = Math.round(nManual);
    } else if (bonificadasReales > 0) {
      const r = facturadas / bonificadasReales;
      ratioGuardado = Math.abs(r - Math.round(r)) < 0.01 ? Math.round(r) : null;
    }
    await client.query(
      `UPDATE insumos SET precio_ref = $1, bonif_aceptada = true, bonif_ratio = $2 WHERE id = $3 AND business_id = $4`,
      [costoReal, ratioGuardado, insumoId, businessId]
    );
    await propagarCostoInsumo(insumoId, businessId, client);
    await client.query('COMMIT');
    return res.json({
      ok: true,
      insumoId,
      costo_real: costoReal,
      facturadas,
      bonificadas,
      recibidas,
      manual: nManual != null,
      factura_key: comp.factura_key,
    });
  } catch (e) {
    await client.query('ROLLBACK');
    console.error('aplicarBonificacion error:', { code: e.code, detail: e.detail, msg: e.message });
    return res.status(500).json({ ok: false, error: e.message });
  } finally {
    client.release();
  }
};

// ============================================================================
// POST /businesses/:businessId/insumos/:id/bonificacion/descartar
// Revierte al precio de lista, apaga el flag, y recuerda el factura_key
// descartado para no re-proponer la misma sugerencia (spec §4.0).
// Una compra posterior con otro comprobante genera una sugerencia nueva.
// ============================================================================
exports.descartarBonificacion = async (req, res) => {
  // El middleware resolveInsumoBusiness ya redirigió req.business al principal
  // (147) donde viven los insumos org-wide. NO usar getBusinessId: lee el header
  // crudo (204) e ignora esa redirección.
  const businessId = Number(req.business?.id) || getBusinessId(req);
  const insumoId = Number(req.params.id);
  if (!Number.isFinite(businessId) || !Number.isFinite(insumoId)) {
    return res.status(400).json({ ok: false, error: 'parámetros inválidos' });
  }
  const { propagarCostoInsumo } = require('../services/costoRecetaService');
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    // Compras org-wide: las compras viven en el subnegocio (ej. 204), no en el
    // principal (147). Buscar solo en 147 da 0 filas → precioLista 0 → insumo en $0.
    const orgBizIds = await getOrgBizIds(businessId);
    // factura_key del último comprobante del insumo (el que se está descartando)
    const { rows: compRows } = await client.query(
      `SELECT p.factura_key
         FROM purchases p
         JOIN purchase_items pi ON pi.purchase_id = p.id
        WHERE pi.insumo_id = $1 AND pi.business_id = ANY($2::int[])
        GROUP BY p.factura_key, p.proveedor_id
        ORDER BY MAX(p.fecha) DESC, MAX(p.id) DESC
        LIMIT 1`,
      [insumoId, orgBizIds]
    );
    const facturaKey = compRows[0]?.factura_key || null;
    // Precio de lista: última línea con precio > 0
    const { rows: listaRows } = await client.query(
      `SELECT pi_ult.precio AS precio_lista
         FROM purchase_items pi_ult
        WHERE pi_ult.insumo_id = $1 AND pi_ult.business_id = ANY($2::int[]) AND pi_ult.precio > 0
        ORDER BY pi_ult.fecha DESC, pi_ult.id DESC LIMIT 1`,
      [insumoId, orgBizIds]
    );
    const precioLista = Number(listaRows[0]?.precio_lista) || 0;
        await client.query(
      `UPDATE insumos
          SET precio_ref = $1,
              bonif_aceptada = false,
              bonif_descartada_factura = $2,
              bonif_ratio = NULL
        WHERE id = $3 AND business_id = $4`,
      [precioLista, facturaKey, insumoId, businessId]
    );
    await propagarCostoInsumo(insumoId, businessId, client);
    await client.query('COMMIT');
    return res.json({ ok: true, insumoId, precio_lista: precioLista, factura_descartada: facturaKey });
  } catch (e) {
    await client.query('ROLLBACK');
    console.error('descartarBonificacion error:', { code: e.code, detail: e.detail, msg: e.message });
    return res.status(500).json({ ok: false, error: e.message });
  } finally {
    client.release();
  }
};

exports.getOne = async (req, res) => {
  try {
    const businessId = getBusinessId(req);
    const id = Number(req.params.id);
    if (!businessId) return res.status(400).json({ ok: false, error: 'Negocio activo requerido' });
    if (!Number.isFinite(id)) return res.status(400).json({ ok: false, error: 'ID inválido' });
    const orgBizIds = await getOrgBizIds(businessId);
    const { rows } = await pool.query(
      `SELECT i.*,
              -- Costo por local, igual que el listado: el modal de receta lo usa al refrescar un insumo.
              (SELECT json_object_agg(icl.business_id, icl.precio) FROM insumo_costos_local icl
                WHERE icl.insumo_id = i.id) AS costos_locales
         FROM insumos i WHERE i.id = $1 AND i.business_id = ANY($2::int[]) LIMIT 1`,
      [id, orgBizIds]
    );
    if (!rows.length) return res.status(404).json({ ok: false, error: 'Insumo no encontrado' });
    return res.json({ ok: true, data: rows[0] });
  } catch (e) {
    console.error('getOne insumo error:', e);
    return res.status(500).json({ ok: false, error: e.message });
  }
};