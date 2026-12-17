// controllers/articlePriceConfigController.js
'use strict';

const pool = require('../config/db');
const { propagatePrecioManual, propagateObjetivo } = require('../services/linkPropagation');
const { logAudit } = require('../services/audit/auditLog');

// Rubros de insumo excluidos de la alerta de compras (config del negocio).
function rubrosExcluidosDe(props) {
  const lista = Array.isArray(props?.alertas_rubros_excluidos) ? props.alertas_rubros_excluidos : [];
  return lista.map((v) => String(v ?? '').trim()).filter(Boolean);
}

/* ══════════════════════════════════════════════════════════════
   GET /api/businesses/:businessId/recetas-costos
══════════════════════════════════════════════════════════════ */
exports.getRecetasCostos = async (req, res, next) => {
  try {
    const bizId = Number(req.params.businessId);
    if (!bizId) return res.status(400).json({ ok: false, error: 'invalid_business_id' });

    const { rows: bizRows } = await pool.query(
      `SELECT props FROM app_businesses WHERE id = $1`, [bizId]
    );
    const alertaSemanas = Number(bizRows[0]?.props?.compras_alerta_semanas ?? 4);
    const alertaMs = alertaSemanas * 7 * 24 * 60 * 60 * 1000;
    const rubrosExcluidos = new Set(rubrosExcluidosDe(bizRows[0]?.props));

    // ?insumoId=N → solo los artículos cuyas recetas usan ese insumo, directo o a través de
    // elaborados (en cascada). La tabla lo pide al cambiar una merma, en vez de recargar
    // los costos de todo el negocio (navegación más fluida, Diego 11/11).
    const soloInsumo = Number(req.query?.insumoId);
    const filtrarPorInsumo = Number.isFinite(soloInsumo) && soloInsumo > 0;
    // ?articleId=N → ese artículo, sus gemelos (receta vinculada) y las promos que lo usan
    // como componente. La tabla lo pide después de guardar una receta, en vez de recargar
    // los costos de todo el negocio (Diego 12/11: refrescar solo lo afectado).
    const soloArticulo = Number(req.query?.articleId);
    const filtrarPorArticulo = Number.isFinite(soloArticulo) && soloArticulo !== 0;

    const { rows } = await pool.query(
      `WITH RECURSIVE afectados(insumo_id) AS (
         SELECT $2::int WHERE $2::int IS NOT NULL
         UNION
         SELECT re.insumo_id
           FROM receta_items rie
           JOIN recetas re ON re.id = rie.receta_id AND re.active = TRUE AND re.insumo_id IS NOT NULL
           JOIN afectados a ON a.insumo_id = rie.insumo_id
       ),
       base_art(article_id) AS (
         SELECT $3::int WHERE $3::int IS NOT NULL
         UNION
         SELECT m2.article_id
           FROM article_link_members m1
           JOIN article_link_members m2 ON m2.link_group_id = m1.link_group_id
          WHERE $3::int IS NOT NULL AND m1.article_id = $3::int
       ),
       arts(article_id) AS (
         SELECT article_id FROM base_art
         UNION
         SELECT rp.article_id
           FROM recetas rp
           JOIN receta_items rip ON rip.receta_id = rp.id
          WHERE rp.active = TRUE AND rp.es_promo = TRUE
            AND rip.article_ref_id IN (SELECT article_id FROM base_art)
       )
       SELECT
         r.article_id,
         r.costo_total,
         r.porciones,
         r.updated_at,
         ri.insumo_id,
         i.nombre AS insumo_nombre,
         i.rubro  AS insumo_rubro,
         i.precio_ref AS insumo_precio,
         COALESCE(i.es_elaborado, FALSE) AS es_elaborado,
         COALESCE(i.tiene_receta, FALSE) AS tiene_receta,
         (
           SELECT MAX(pi.fecha)
           FROM purchase_items pi
           WHERE pi.insumo_id = ri.insumo_id
             AND pi.precio > 0
         ) AS fecha_ultima_compra
       FROM recetas r
       -- LEFT: una receta de tipo «servicio» (alquiler de canchas, Diego 20/11/2026) no tiene
       -- ingredientes y su costo sale de la canasta; con JOIN quedaba afuera y la tabla mostraba «—».
       LEFT JOIN receta_items ri ON ri.receta_id = r.id
       -- Sin filtrar por negocio: los insumos viven en el negocio principal de la
       -- organización (ej. receta de Container FC con insumos de Container Bar).
       LEFT JOIN insumos i ON i.id = ri.insumo_id
       WHERE r.business_id = $1
         AND r.active = TRUE
         AND (ri.id IS NOT NULL AND ri.tipo_costo != 'nulo' OR ri.id IS NULL AND r.servicio IS NOT NULL)
         AND ($2::int IS NULL OR r.id IN (
               SELECT rif.receta_id FROM receta_items rif
                WHERE rif.insumo_id IN (SELECT insumo_id FROM afectados)
             ))
         AND ($3::int IS NULL OR r.article_id IN (SELECT article_id FROM arts))`,
      [bizId, filtrarPorInsumo ? soloInsumo : null, filtrarPorArticulo ? soloArticulo : null]
    );

    const costos = {};
    const ahora = Date.now();

    for (const r of rows) {
      const artId = Number(r.article_id);
      if (!costos[artId]) {
        costos[artId] = {
          costoTotal: Number(r.costo_total) || 0,
          porciones: Number(r.porciones) || 1,
          updatedAt: r.updated_at || null,
          tieneAlerta: false,
          insumosAlerta: [],
          // Detalle para el tooltip de la tabla: qué insumo y desde cuándo no se compra
          alertas: [],
          alertaSemanas,
        };
      }

      // Receta que da $ 0: qué insumos no tienen precio (Diego 03/12/2026: el aviso de la tabla tiene
      // que decir cuáles son y llevar a ellos). Solo para las recetas sin costo, así no pesa.
      if (!(Number(r.costo_total) > 0) && r.insumo_id && !(Number(r.insumo_precio) > 0)) {
        const lst = costos[artId].sinPrecio || (costos[artId].sinPrecio = []);
        if (!lst.some((x) => x.insumoId === Number(r.insumo_id))) {
          lst.push({ insumoId: Number(r.insumo_id), nombre: r.insumo_nombre || `Insumo #${r.insumo_id}` });
        }
      }

      // Los insumos elaborados no se compran (tienen receta), no marcan alerta
      const esElaborado = r.es_elaborado === true || r.tiene_receta === true;
      if (esElaborado) continue;

      const fechaUltima = r.fecha_ultima_compra ? new Date(r.fecha_ultima_compra).getTime() : null;
      const esVieja = !fechaUltima || (ahora - fechaUltima) > alertaMs;
      if (esVieja && r.insumo_id) {
        // Rubros que el negocio sacó de la alerta (ej. Especias)
        if (rubrosExcluidos.has(String(r.insumo_rubro ?? '').trim())) continue;
        if (costos[artId].insumosAlerta.includes(Number(r.insumo_id))) continue;
        costos[artId].tieneAlerta = true;
        costos[artId].insumosAlerta.push(Number(r.insumo_id));
        costos[artId].alertas.push({
          insumoId: Number(r.insumo_id),
          nombre: r.insumo_nombre || `Insumo #${r.insumo_id}`,
          fechaUltimaCompra: r.fecha_ultima_compra
            ? new Date(r.fecha_ultima_compra).toISOString().slice(0, 10)
            : null,
        });
      }
    }

    return res.json({ ok: true, costos });
  } catch (e) {
    console.error('[getRecetasCostos]', e);
    next(e);
  }
};

/* ══════════════════════════════════════════════════════════════
   GET /api/businesses/:businessId/article-price-config
   Devuelve byArticle, byRubro, byAgrupacion
══════════════════════════════════════════════════════════════ */
exports.getPriceConfig = async (req, res, next) => {
  try {
    const bizId = Number(req.params.businessId);
    if (!bizId) return res.status(400).json({ ok: false, error: 'invalid_business_id' });

    const { rows } = await pool.query(
      `SELECT scope, scope_id, list_id, objetivo_pct, ajuste_pct, precio_manual, ultimo_pct, excluido
         FROM article_price_config
        WHERE business_id = $1
          AND list_id IS NULL`,
      [bizId]
    );

    const byArticle = {};
    const byRubro = {};
    const byAgrupacion = {};

    for (const r of rows) {
      const entry = {
        objetivo: r.objetivo_pct != null ? Number(r.objetivo_pct) : null,
        ajuste: r.ajuste_pct != null ? Number(r.ajuste_pct) : null,
        precioManual: r.precio_manual != null ? Number(r.precio_manual) : null,
        ultimoPct: r.ultimo_pct != null ? Number(r.ultimo_pct) : null,
        excluido: !!r.excluido,
      };
      if (r.scope === 'articulo') byArticle[String(r.scope_id)] = entry;
      else if (r.scope === 'rubro') byRubro[String(r.scope_id)] = entry;
      else if (r.scope === 'agrupacion') byAgrupacion[String(r.scope_id)] = entry;
    }

    return res.json({ ok: true, byArticle, byRubro, byAgrupacion });
  } catch (e) {
    console.error('[getPriceConfig]', e);
    next(e);
  }
};

/* ══════════════════════════════════════════════════════════════
   POST /api/businesses/:businessId/article-price-config

   Body común:
     scope, scopeId, objetivo?, precioManual?, articleIds?

   Flags especiales del frontend:
     pisarTodo   = true  → ignorar overrides individuales existentes,
                           aplicar el objetivo a todos los articleIds
     excluirIds  = [...] → lista de articleIds a NO tocar cuando
                           el usuario eligió "Solo los sin individual"
     scope       = 'global' → limpiar TODOS los overrides de objetivo
                              en byArticle + byRubro + byAgrupacion
                              (se usa desde ConfiguracionMain al pisar todo)
══════════════════════════════════════════════════════════════ */
exports.savePriceConfig = async (req, res, next) => {
  console.log('[savePriceConfig] VERSION 2026-06-23 con jerarquía agrupacion→rubro');  // ← temporal
  const client = await pool.connect();
  try {
    const bizId = Number(req.params.businessId);
    if (!bizId) return res.status(400).json({ ok: false, error: 'invalid_business_id' });
    const uid = req.user?.id || null;

    const {
      scope,
      scopeId,
      objetivo,
      precioManual,
      articleIds,
      pisarTodo = false,
      excluirIds = [],
      nuevoGlobal,
      ultimoPct,
    } = req.body || {};

    // ── Caso especial: scope='global' con pisarTodo=true ─────────────────────
    // Viene de ConfiguracionMain cuando el usuario elige "Pisar todo".
    // Elimina TODOS los overrides de objetivo (byArticle, byRubro, byAgrupacion)
    // para que el global sea el único valor vigente.
    // Los precioManual individuales NO se tocan (son precios $, no % objetivo).
    if (scope === 'global') {
      await client.query('BEGIN');

      if (pisarTodo) {
        // Eliminar objetivo_pct de TODOS los registros del negocio
        // pero conservar los que solo tienen precio_manual (no borrar ese campo)
        await client.query(
          `UPDATE article_price_config
             SET objetivo_pct = NULL, updated_at = NOW()
           WHERE business_id = $1`,
          [bizId]
        );
        // Borrar filas que quedaron con ambos campos null (ya no tienen utilidad)
        await client.query(
          `DELETE FROM article_price_config
           WHERE business_id = $1
             AND objetivo_pct IS NULL
             AND precio_manual IS NULL
             AND ultimo_pct IS NULL`,
          [bizId]
        );

        console.log(`[savePriceConfig] scope=global pisarTodo → limpiados todos los objetivos del negocio ${bizId}`);

        await logAudit(client, {
          userId: uid, businessId: bizId,
          entityType: 'precio_config', entityId: 'global',
          action: 'update',
          diff: { after: { scope: 'global', pisarTodo: true } },
          metadata: { scope: 'global', pisarTodo: true },
        });
      }
      // Si pisarTodo=false para scope='global', no hacemos nada extra:
      // el global (articulos_costo_ideal en props) ya se guarda aparte
      // vía BusinessesAPI.update — los overrides individuales se respetan solos
      // porque el front resuelve la jerarquía correctamente.

      await client.query('COMMIT');
      return res.json({ ok: true, scope: 'global', pisarTodo });
    }

    // ── Validaciones para scopes normales ─────────────────────────────────────
    const VALID_SCOPES = ['articulo', 'rubro', 'agrupacion'];
    if (!VALID_SCOPES.includes(scope)) {
      return res.status(400).json({ ok: false, error: 'scope_invalido' });
    }
    if (scopeId == null || String(scopeId).trim() === '') {
      return res.status(400).json({ ok: false, error: 'scopeId_requerido' });
    }

    const objetivoVal = objetivo != null ? Number(objetivo) : null;
    const precioManualVal = precioManual != null ? Number(precioManual) : null;
    const scopeIdStr = String(scopeId).trim();
    const ultimoPctVal = ultimoPct != null ? Number(ultimoPct) : null;

    await client.query('BEGIN');

    // ── Campos nuevos del modelo de listas ────────────────────────────────────
    const ajusteVal = req.body?.ajuste != null ? Number(req.body.ajuste) : null;
    const listIdVal = req.body?.listId != null ? Number(req.body.listId) : null;
    const excluidoVal = req.body?.excluido === true ? true
      : req.body?.excluido === false ? false
        : null;
    const listIdKey = listIdVal != null ? Number(listIdVal) : 0; // 0 = NULL para el UNIQUE

    // Declarados afuera del if/else de abajo: se necesitan más adelante para decidir
    // si hay que propagar el borrado de precio a los artículos vinculados.
    let borrarManual = false;
    let borrarObjetivo = false;
    let auditAction = 'update';

    // ── Upsert del registro principal (scope + scopeId + list_id) ────────────
    if (objetivoVal !== null || precioManualVal !== null || ultimoPctVal !== null
      || ajusteVal !== null || excluidoVal !== null) {
      await client.query(
        `INSERT INTO article_price_config
       (business_id, scope, scope_id, list_id, objetivo_pct, ajuste_pct, precio_manual, ultimo_pct, excluido, updated_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, COALESCE($9::boolean, FALSE), NOW())
     ON CONFLICT (business_id, scope, scope_id, COALESCE(list_id, 0))
     DO UPDATE SET
       objetivo_pct  = CASE WHEN $5::numeric IS NOT NULL
                       THEN EXCLUDED.objetivo_pct
                       ELSE article_price_config.objetivo_pct END,
       ajuste_pct    = CASE WHEN $6::numeric IS NOT NULL
                       THEN EXCLUDED.ajuste_pct
                       ELSE article_price_config.ajuste_pct END,
       precio_manual = CASE WHEN $7::numeric IS NOT NULL
                       THEN EXCLUDED.precio_manual
                       ELSE article_price_config.precio_manual END,
       ultimo_pct    = CASE WHEN $8::numeric IS NOT NULL
                       THEN EXCLUDED.ultimo_pct
                       ELSE article_price_config.ultimo_pct END,
       excluido      = CASE WHEN $9::boolean IS NOT NULL
                       THEN EXCLUDED.excluido
                       ELSE article_price_config.excluido END,
       updated_at    = NOW()`,
        [bizId, scope, scopeIdStr, listIdVal, objetivoVal, ajusteVal, precioManualVal, ultimoPctVal, excluidoVal]
      );
    } else {
      // Borrar selectivamente según qué keys vinieron en el body.
      // `_deleteManual`: el botón "✕" de la tabla (TablaArticulos.jsx) manda este
      // flag en vez de `precioManual: null` — sin reconocerlo acá, el borrado no
      // hacía NADA en el backend (ni bodyKeys.includes('precioManual') ni la
      // propagación a vinculados de más abajo se disparaban).
      const bodyKeys = Object.keys(req.body || {});
      borrarManual = bodyKeys.includes('precioManual') || req.body?._deleteManual === true;
      borrarObjetivo = bodyKeys.includes('objetivo');

      if (borrarManual && borrarObjetivo) {
        auditAction = 'delete';
        await client.query(
          `DELETE FROM article_price_config
           WHERE business_id = $1 AND scope = $2 AND scope_id = $3`,
          [bizId, scope, scopeIdStr]
        );
      } else if (borrarManual) {
        await client.query(
          `UPDATE article_price_config
             SET precio_manual = NULL, updated_at = NOW()
           WHERE business_id = $1 AND scope = $2 AND scope_id = $3`,
          [bizId, scope, scopeIdStr]
        );
      } else if (borrarObjetivo) {
        await client.query(
          `UPDATE article_price_config
       SET objetivo_pct = NULL, updated_at = NOW()
     WHERE business_id = $1 AND scope = $2 AND scope_id = $3`,
          [bizId, scope, scopeIdStr]
        );

        // ✅ NUEVO: limpiar también objetivo_pct de artículos individuales
        if (Array.isArray(articleIds) && articleIds.length > 0) {
          const idsNums = articleIds.map(Number).filter(id => Number.isFinite(id) && id > 0);
          if (idsNums.length > 0) {
            await client.query(
              `UPDATE article_price_config
           SET objetivo_pct = NULL, updated_at = NOW()
         WHERE business_id = $1
           AND scope = 'articulo'
           AND scope_id = ANY($2::text[])`,
              [bizId, idsNums.map(String)]
            );
            await client.query(
              `DELETE FROM article_price_config
         WHERE business_id = $1
           AND scope = 'articulo'
           AND scope_id = ANY($2::text[])
           AND objetivo_pct IS NULL
           AND precio_manual IS NULL`,
              [bizId, idsNums.map(String)]
            );
          }
        }
      }
    }
    // ── Jerarquía "el padre pisa al hijo" ─────────────────────────────────────
    // Cuando se guarda un objetivo a nivel rubro o agrupación, borramos los
    // overrides individuales (scope='articulo') del bloque. No se materializa
    // nada: los artículos van a heredar el nuevo objetivo por jerarquía de lectura.
    // Los precios manuales NO se tocan — son independientes del objetivo.
    if (objetivoVal !== null && (scope === 'rubro' || scope === 'agrupacion')
      && Array.isArray(articleIds) && articleIds.length > 0) {
      const idsNums = articleIds.map(Number).filter(id => Number.isFinite(id) && id !== 0);
      if (idsNums.length > 0) {
        await client.query(
          `UPDATE article_price_config
             SET objetivo_pct = NULL, updated_at = NOW()
           WHERE business_id = $1
             AND scope = 'articulo'
             AND scope_id = ANY($2::text[])
             AND list_id IS NULL`,
          [bizId, idsNums.map(String)]
        );
        // Limpiar filas que quedaron sin ningún dato útil
        await client.query(
          `DELETE FROM article_price_config
           WHERE business_id = $1
             AND scope = 'articulo'
             AND scope_id = ANY($2::text[])
             AND list_id IS NULL
             AND objetivo_pct IS NULL
             AND precio_manual IS NULL
             AND ajuste_pct IS NULL
             AND ultimo_pct IS NULL
             AND excluido = FALSE`,
          [bizId, idsNums.map(String)]
        );
        console.log(`[savePriceConfig] ${scope}/${scopeIdStr} → limpiados overrides individuales de ${idsNums.length} artículos`);
        console.log(`[DEBUG] scope === 'agrupacion'?`, scope === 'agrupacion');

        // Si es agrupación, además limpiar todos los rubros que contienen estos artículos.
        if (scope === 'agrupacion') {
          const { rows: rubrosDelBloque } = await client.query(
            `SELECT DISTINCT subrubro, categoria FROM maxi_articles
               WHERE business_id = $1 AND articulo_id = ANY($2::int[])
             UNION
             SELECT DISTINCT subrubro, rubro AS categoria FROM app_articles
               WHERE business_id = $1 AND id = ANY($2::int[])`,
            [bizId, idsNums]
          );
          const rubroKeys = new Set();
          for (const r of rubrosDelBloque) {
            if (r.subrubro) rubroKeys.add(String(r.subrubro));
            if (r.categoria) rubroKeys.add(String(r.categoria));
          }
          if (rubroKeys.size > 0) {
            await client.query(
              `UPDATE article_price_config
                 SET objetivo_pct = NULL, updated_at = NOW()
               WHERE business_id = $1
                 AND scope = 'rubro'
                 AND scope_id = ANY($2::text[])
                 AND list_id IS NULL`,
              [bizId, Array.from(rubroKeys)]
            );
            await client.query(
              `DELETE FROM article_price_config
               WHERE business_id = $1
                 AND scope = 'rubro'
                 AND scope_id = ANY($2::text[])
                 AND list_id IS NULL
                 AND objetivo_pct IS NULL
                 AND precio_manual IS NULL
                 AND ajuste_pct IS NULL
                 AND ultimo_pct IS NULL
                 AND excluido = FALSE`,
              [bizId, Array.from(rubroKeys)]
            );
            console.log(`[savePriceConfig] agrupacion/${scopeIdStr} → limpiados ${rubroKeys.size} rubros del bloque`);
          }
        }
      }
    }

    await logAudit(client, {
      userId: uid, businessId: bizId,
      entityType: 'precio_config', entityId: scopeIdStr,
      action: auditAction,
      diff: {
        after: {
          objetivo: objetivoVal,
          precioManual: precioManualVal,
          ajuste: ajusteVal,
          ultimoPct: ultimoPctVal,
          excluido: excluidoVal,
        },
      },
      metadata: {
        scope,
        listId: listIdVal,
        borrarManual,
        borrarObjetivo,
        articulosAfectados: Array.isArray(articleIds) ? articleIds.length : 0,
      },
    });

    await client.query('COMMIT');

    // ── Propagación a artículos vinculados ─────────────────────────────────
    // Solo propagamos cuando es scope='articulo' (cambio individual).
    // Los cambios de rubro/agrupacion son bulk y no se propagan por vinculación.
    if (scope === 'articulo') {
      const artId = Number(scopeIdStr);
      // Propaga también desde manuales (id < 0)
      if (Number.isFinite(artId) && artId !== 0) {
        if (precioManualVal !== null) {
          propagatePrecioManual({ bizId, articleId: artId, precioManual: precioManualVal })
            .catch(e => console.warn('[savePriceConfig] propagatePrecioManual falló:', e.message));
        } else if (borrarManual) {
          // Borrar el precio manual también se propaga: si A,B,C,D están vinculados
          // por precio y se borra el de C, los otros 3 deben quedar sin precio manual
          // también (mismo criterio que fijar un valor nuevo).
          propagatePrecioManual({ bizId, articleId: artId, precioManual: null })
            .catch(e => console.warn('[savePriceConfig] propagatePrecioManual (borrado) falló:', e.message));
        }
      }
    }

    return res.json({
      ok: true,
      scope,
      scopeId: scopeIdStr,
      objetivo: objetivoVal,
      precioManual: precioManualVal,
    });
  } catch (e) {
    try { await client.query('ROLLBACK'); } catch { }
    console.error('[savePriceConfig]', e);
    next(e);
  } finally {
    client.release();
  }
};

/* ══════════════════════════════════════════════════════════════
   DELETE /api/businesses/:businessId/article-price-config
   Body: { scope, scopeId }
   scope='all' → borrar todos (para deshacer)
══════════════════════════════════════════════════════════════ */
exports.deletePriceConfig = async (req, res, next) => {
  try {
    const bizId = Number(req.params.businessId);
    const { scope, scopeId } = req.body || {};

    if (!bizId || !scope) {
      return res.status(400).json({ ok: false, error: 'params_invalidos' });
    }

    if (scope === 'all') {
      await pool.query(
        `DELETE FROM article_price_config WHERE business_id = $1`,
        [bizId]
      );
      return res.json({ ok: true });
    }

    if (scopeId == null) {
      return res.status(400).json({ ok: false, error: 'scopeId_requerido' });
    }

    await pool.query(
      `DELETE FROM article_price_config
        WHERE business_id = $1 AND scope = $2 AND scope_id = $3`,
      [bizId, scope, String(scopeId)]
    );

    return res.json({ ok: true });
  } catch (e) {
    console.error('[deletePriceConfig]', e);
    next(e);
  }
};

/* ══════════════════════════════════════════════════════════════
   GET /api/businesses/:businessId/recetas-alertas
══════════════════════════════════════════════════════════════ */
exports.getRecetasAlertas = async (req, res, next) => {
  try {
    const bizId = Number(req.params.businessId);
    if (!bizId) return res.status(400).json({ ok: false, error: 'invalid_business_id' });

    const { rows: bizRows } = await pool.query(
      `SELECT props FROM app_businesses WHERE id = $1`, [bizId]
    );
    const alertaSemanas = Number(bizRows[0]?.props?.compras_alerta_semanas ?? 4);
    const rubrosExcluidos = rubrosExcluidosDe(bizRows[0]?.props);

    const { rows } = await pool.query(
      `SELECT
         i.id          AS insumo_id,
         i.nombre      AS insumo_nombre,
         i.unidad_med,
         COALESCE(ir.nombre, i.rubro, 'Sin rubro') AS rubro,
         MAX(pi.fecha) AS fecha_ultima_compra,
         COUNT(DISTINCT r.article_id)::int AS en_recetas,
         json_agg(DISTINCT jsonb_build_object(
           'article_id', r.article_id,
           'nombre', COALESCE(a.name, r.nombre, 'Artículo #' || r.article_id::text)
         )) FILTER (WHERE r.article_id IS NOT NULL) AS recetas_info
       FROM receta_items ri
       JOIN recetas r   ON r.id = ri.receta_id AND r.business_id = $1 AND r.active = TRUE
         AND r.article_id IS NOT NULL   -- solo recetas de artículo: un insumo usado
                                         -- únicamente adentro de OTRO elaborado no cuenta
                                         -- como "en receta" acá (quedaba con 0 recetas)
       JOIN insumos i   ON i.id = ri.insumo_id AND i.es_elaborado IS NOT TRUE
                                         -- los elaborados no se compran (tienen receta
                                         -- propia) — no aplica alertarlos por compra vencida
       LEFT JOIN insumo_rubros ir ON ir.business_id = i.business_id AND ir.codigo::text = i.rubro
       LEFT JOIN app_articles a ON a.id = r.article_id AND a.business_id = $1
       LEFT JOIN purchase_items pi ON pi.insumo_id = i.id AND pi.precio > 0
       WHERE ri.tipo_costo != 'nulo'
         AND NOT (COALESCE(TRIM(i.rubro), '') = ANY($3::text[]))   -- rubros excluidos de la alerta
       GROUP BY i.id, i.nombre, i.unidad_med, ir.nombre
       HAVING
         MAX(pi.fecha) IS NOT NULL
         AND MAX(pi.fecha) < CURRENT_DATE - ($2 || ' weeks')::interval
       ORDER BY rubro ASC, fecha_ultima_compra ASC NULLS FIRST, i.nombre ASC`,
      [bizId, alertaSemanas, rubrosExcluidos]
    );

    // Rubros de los insumos que se usan en recetas de artículo (para elegir en la
    // configuración cuáles no alertan). Incluye los ya excluidos.
    const { rows: rubrosRows } = await pool.query(
      `WITH ins AS (
         SELECT DISTINCT i.id, TRIM(i.rubro) AS codigo, i.business_id, i.rubro
           FROM receta_items ri
           JOIN recetas r ON r.id = ri.receta_id AND r.business_id = $1 AND r.active = TRUE
            AND r.article_id IS NOT NULL
           JOIN insumos i ON i.id = ri.insumo_id AND i.es_elaborado IS NOT TRUE
          WHERE ri.tipo_costo != 'nulo'
            AND COALESCE(TRIM(i.rubro), '') <> ''
       ), ult AS (
         SELECT ins.*, (SELECT MAX(pi.fecha) FROM purchase_items pi
                         WHERE pi.insumo_id = ins.id AND pi.precio > 0) AS fecha_ultima
           FROM ins
       )
       SELECT u.codigo,
              COALESCE(MAX(ir.nombre), u.codigo) AS nombre,
              COUNT(DISTINCT u.id)::int AS insumos,
              -- mismo criterio que el ⚠ de la tabla: sin compra o compra más vieja que el umbral
              COUNT(DISTINCT u.id) FILTER (
                WHERE u.fecha_ultima IS NULL
                   OR u.fecha_ultima < CURRENT_DATE - ($2 || ' weeks')::interval
              )::int AS en_alerta
         FROM ult u
         LEFT JOIN insumo_rubros ir ON ir.business_id = u.business_id AND ir.codigo::text = u.rubro
        GROUP BY u.codigo
        ORDER BY 2 ASC`,
      [bizId, alertaSemanas]
    );

    // Para el estado sin datos (Diego 15/12/2026: en un negocio nuevo decía «Todos los insumos tienen
    // compras recientes»): cuántos insumos de receta hay y cuántos no tienen NINGUNA compra.
    const { rows: [cuenta] } = await pool.query(
      `SELECT COUNT(DISTINCT i.id)::int AS en_recetas,
              COUNT(DISTINCT i.id) FILTER (
                WHERE NOT EXISTS (SELECT 1 FROM purchase_items pi WHERE pi.insumo_id = i.id AND pi.precio > 0)
              )::int AS sin_compra
         FROM receta_items ri
         JOIN recetas r ON r.id = ri.receta_id AND r.business_id = $1 AND r.active = TRUE AND r.article_id IS NOT NULL
         JOIN insumos i ON i.id = ri.insumo_id AND i.es_elaborado IS NOT TRUE
        WHERE ri.tipo_costo != 'nulo'`,
      [bizId]
    );

    return res.json({
      ok: true,
      alertaSemanas,
      rubrosExcluidos,
      insumosEnRecetas: cuenta?.en_recetas || 0,
      insumosSinCompra: cuenta?.sin_compra || 0,
      rubrosEnRecetas: rubrosRows.map(r => ({ codigo: r.codigo, nombre: r.nombre, insumos: r.insumos, enAlerta: r.en_alerta })),
      total: rows.length,
      insumos: rows.map(r => ({
        insumoId: Number(r.insumo_id),
        nombre: r.insumo_nombre,
        unidadMed: r.unidad_med,
        rubro: r.rubro,
        fechaUltimaCompra: r.fecha_ultima_compra
          ? String(r.fecha_ultima_compra).slice(0, 10)
          : null,
        enRecetas: r.en_recetas,
        // Array de { article_id, nombre } para mostrar en el front
        recetas: (r.recetas_info || []).map(rec => ({
          articleId: Number(rec.article_id),
          nombre: rec.nombre,
        })),
      })),
    });
  } catch (e) {
    console.error('[getRecetasAlertas]', e);
    next(e);
  }
};

exports.bulkSavePriceConfig = async (req, res, next) => {
  const client = await pool.connect();
  try {
    const bizId = Number(req.params.businessId);
    if (!bizId) return res.status(400).json({ ok: false, error: 'invalid_business_id' });
    const uid = req.user?.id || null;

    const { updates = [], deletes = [] } = req.body || {};

    // IDs + valores limpios de cada lado, una sola vez.
    const updIds = [];
    const updVals = [];
    for (const { artId, precioManual } of updates) {
      const id = Number(artId);
      if (!Number.isFinite(id) || id === 0) continue;
      updIds.push(String(id));
      updVals.push(Number(precioManual));
    }
    const delIds = [];
    for (const { artId } of deletes) {
      const id = Number(artId);
      if (!Number.isFinite(id) || id === 0) continue;
      delIds.push(String(id));
    }
    const allIds = [...new Set([...updIds, ...delIds])];

    await client.query('BEGIN');

    // Precio ANTES de todos los ids tocados, en UNA sola consulta — antes era un
    // SELECT + INSERT/UPDATE + DELETE por artículo, en un for secuencial con
    // await: para un rubro de 40-50 artículos eso eran 100-150 round-trips a la
    // DB uno atrás del otro (el "tarda un montón" al borrar/aplicar por rubro).
    const antesMap = new Map();
    if (allIds.length) {
      const { rows } = await client.query(
        `SELECT scope_id, precio_manual FROM article_price_config
          WHERE business_id = $1 AND scope = 'articulo' AND scope_id = ANY($2::text[]) AND list_id IS NULL`,
        [bizId, allIds]
      );
      for (const r of rows) antesMap.set(r.scope_id, r.precio_manual != null ? Number(r.precio_manual) : null);
    }

    // Guardar precios manuales — un solo INSERT ... ON CONFLICT para todos los updates.
    if (updIds.length) {
      await client.query(
        `INSERT INTO article_price_config (business_id, scope, scope_id, list_id, precio_manual, updated_at)
         SELECT $1, 'articulo', x.scope_id, NULL, x.precio_manual, NOW()
           FROM unnest($2::text[], $3::numeric[]) AS x(scope_id, precio_manual)
         ON CONFLICT (business_id, scope, scope_id, COALESCE(list_id, 0))
         DO UPDATE SET precio_manual = EXCLUDED.precio_manual, updated_at = NOW()`,
        [bizId, updIds, updVals]
      );
    }

    // Borrar precios manuales — un solo UPDATE + un solo DELETE de limpieza.
    if (delIds.length) {
      await client.query(
        `UPDATE article_price_config
            SET precio_manual = NULL, updated_at = NOW()
          WHERE business_id = $1 AND scope = 'articulo' AND scope_id = ANY($2::text[])`,
        [bizId, delIds]
      );
      await client.query(
        `DELETE FROM article_price_config
          WHERE business_id = $1 AND scope = 'articulo' AND scope_id = ANY($2::text[])
            AND objetivo_pct IS NULL AND precio_manual IS NULL`,
        [bizId, delIds]
      );
    }

    await client.query('COMMIT');

    // Historial de actividad: en paralelo y DESPUÉS del commit (va contra el pool, no
    // contra `client` — ya liberado), para no sumar más round-trips secuenciales al
    // guardado real. logAudit ya traga sus propios errores, así que esto nunca hace
    // fallar la respuesta aunque el historial falle.
    const auditJobs = [];
    for (let i = 0; i < updIds.length; i++) {
      const scopeId = updIds[i];
      const precioDespues = updVals[i];
      const precioAntes = antesMap.get(scopeId) ?? null;
      if (precioAntes === precioDespues) continue;
      auditJobs.push(logAudit(null, {
        userId: uid, businessId: bizId, entityType: 'precio_manual', entityId: Number(scopeId),
        action: 'update',
        diff: { before: { precioManual: precioAntes }, after: { precioManual: precioDespues } },
      }));
    }
    for (const scopeId of delIds) {
      const precioAntes = antesMap.get(scopeId) ?? null;
      if (precioAntes == null) continue;
      auditJobs.push(logAudit(null, {
        userId: uid, businessId: bizId, entityType: 'precio_manual', entityId: Number(scopeId),
        action: 'delete',
        diff: { before: { precioManual: precioAntes }, after: { precioManual: null } },
      }));
    }
    Promise.all(auditJobs).catch((e) => console.error('[bulkSavePriceConfig] audit log:', e?.message));
    // Primer aumento con el redondeo automático: aviso en la campanita con acceso a cambiarlo
    if (updIds.length) require('../services/redondeoAuto').avisarPrimerAumento(pool, bizId);

    return res.json({ ok: true, updated: updIds.length, deleted: delIds.length });
  } catch (e) {
    try { await client.query('ROLLBACK'); } catch { }
    console.error('[bulkSavePriceConfig]', e);
    next(e);
  } finally {
    client.release();
  }
};