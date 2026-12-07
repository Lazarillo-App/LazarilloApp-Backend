// controllers/promocionesController.js
// Creación de promociones (v1).
// Una promo es un artículo nuevo (ID negativo, SKU L00X) cuya receta contiene
// otros artículos (article_ref_id). Hereda el rubro del primer componente.
// Los artículos componentes se ocultan de la tabla vía el endpoint promo-components.
'use strict';
const pool = require('../config/db');
const { invalidateCacheForBiz } = require('../middleware/cacheJson');
const { avisarAbm } = require('../services/notificationService');
const { recalcularCostoReceta } = require('../services/costoRecetaService');

function safeNum(v) {
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

// Igual que en articulosABMController: el storage real de artículos
// para subnegocios es el principal de la organización.
async function resolveStorageBizId(bizId) {
  const { rows } = await pool.query(
    `SELECT organization_id FROM app_businesses WHERE id = $1`, [bizId]
  );
  if (!rows[0]?.organization_id) return bizId;
  const { rows: pRows } = await pool.query(
    `SELECT id FROM app_businesses
      WHERE organization_id = $1 AND created_from != 'from_group'
      ORDER BY created_at ASC LIMIT 1`,
    [rows[0].organization_id]
  );
  return pRows[0]?.id ? Number(pRows[0].id) : bizId;
}

/**
 * Resuelve nombre + rubro (categoria/subrubro) de un artículo por su ID lógico.
 * Positivo → maxi_articles.articulo_id ; Negativo → app_articles.id
 */
async function resolveArticuloInfo(client, storageBizId, artId) {
  if (artId > 0) {
    const { rows } = await client.query(
      `SELECT nombre, categoria, subrubro, precio, costo
         FROM maxi_articles
        WHERE business_id = $1 AND articulo_id = $2 LIMIT 1`,
      [storageBizId, artId]
    );
    if (rows.length) return { ...rows[0], costo: await costoRecetaArticulo(client, storageBizId, artId) };
  } else {
    const { rows } = await client.query(
      `SELECT name AS nombre, rubro AS categoria, subrubro, price AS precio, 0 AS costo
         FROM app_articles
        WHERE business_id = $1 AND id = $2 LIMIT 1`,
            [storageBizId, artId]
    );
    if (rows.length) return { ...rows[0], costo: await costoRecetaArticulo(client, storageBizId, artId) };
  }
  return null;
}

// Costo del artículo = costo de SU receta (costo_total ÷ porciones), como el modal (calcCosto.js).
// Sin receta → 0. Nunca el precio de venta (Diego 11/11/2026). Un componente que es otra promo vale el
// costo de esa promo (Diego 04/12/2026: antes quedaba en $ 0).
async function costoRecetaArticulo(client, bizId, artId) {
  const { rows } = await client.query(
    `SELECT costo_total / NULLIF(porciones, 0) AS costo
       FROM recetas
      WHERE article_id = $1 AND active = TRUE
        AND (business_id = $2 OR business_id IN (
              SELECT b2.id FROM app_businesses b1 JOIN app_businesses b2 ON b2.organization_id = b1.organization_id
               WHERE b1.id = $2))
      ORDER BY (business_id = $2) DESC, updated_at DESC LIMIT 1`,
    [artId, bizId]
  );
  return Number(rows[0]?.costo) || 0;
}

/**
 * POST /api/businesses/:businessId/promociones
 * Body: {
 *   nombre?: string,                       // opcional; si no viene, se concatena de los componentes
 *   componentes: [{ articleId, cantidad, unidad }, ...],  // artículos que arman la promo
 *   insumos?: [{ insumoId, cantidad, unidad }, ...],      // insumos propios (packaging, etc.)
 *   porcentajeVenta?: number
 * }
 */
exports.crearPromocion = async (req, res, next) => {
  const bizId = Number(req.params.businessId);
  if (!Number.isFinite(bizId)) {
    return res.status(400).json({ ok: false, error: 'businessId inválido' });
  }
  const uid = req.user?.id || null;

  const {
    nombre: nombreManual,
    componentes = [],
    insumos = [],
    porcentajeVenta = 0,
  } = req.body || {};

  const comps = (Array.isArray(componentes) ? componentes : [])
    .map(c => ({ articleId: Number(c.articleId), cantidad: Number(c.cantidad) || 1, unidad: c.unidad || 'u' }))
    .filter(c => Number.isFinite(c.articleId) && c.articleId !== 0);

  if (comps.length < 1) {
    return res.status(400).json({ ok: false, error: 'Se requiere al menos un artículo componente' });
  }

  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    const storageBizId = await resolveStorageBizId(bizId);

    // 1. Resolver info de cada componente (nombre + rubro + costo)
    const compInfos = [];
    for (const c of comps) {
      const info = await resolveArticuloInfo(client, storageBizId, c.articleId);
      if (!info) {
        await client.query('ROLLBACK');
        return res.status(404).json({ ok: false, error: `Artículo ${c.articleId} no encontrado` });
      }
      compInfos.push({ ...c, ...info });
    }

    // 2. Nombre de la promo: manual o concatenación de componentes
    const nombrePromo = (nombreManual && nombreManual.trim())
      || compInfos.map(ci => ci.nombre).join(' + ');

    // 3. Rubro heredado del primer componente (v1)
    const rubroCategoria = compInfos[0].categoria || 'Promociones';
    const rubroSubrubro = compInfos[0].subrubro || 'Promociones';

    // 4. Costo total de la promo = suma de (costo componente × cantidad) + insumos
    let costoTotal = 0;
    for (const ci of compInfos) {
      // Costo del componente: su costo de receta si existe, sino su precio de DB (artículo sin receta)
      const costoComp = (Number(ci.costo) || 0);
      costoTotal += costoComp * ci.cantidad;
    }
    // Insumos propios
    const insumosNorm = (Array.isArray(insumos) ? insumos : [])
      .map(i => ({ insumoId: Number(i.insumoId), cantidad: Number(i.cantidad) || 0, unidad: i.unidad || 'u' }))
      .filter(i => Number.isFinite(i.insumoId) && i.insumoId !== 0);
    const insumoInfos = [];
    for (const ins of insumosNorm) {
      const { rows } = await client.query(
        `SELECT id, nombre, unidad_med, precio_ref, codigo_maxi
           FROM insumos WHERE id = $1 AND business_id = $2 LIMIT 1`,
        [ins.insumoId, storageBizId]
      );
      if (rows.length) {
        const costoIns = (Number(rows[0].precio_ref) || 0) * ins.cantidad;
        costoTotal += costoIns;
        insumoInfos.push({ ...ins, ...rows[0], costoUnitario: Number(rows[0].precio_ref) || 0 });
      }
    }

    // 5. Generar ID negativo global + SKU
    const { rows: minRows } = await client.query(
      `SELECT LEAST(COALESCE((SELECT MIN(id) FROM app_articles WHERE id < 0), 0), COALESCE((SELECT MIN(articulo_id) FROM maxi_articles WHERE articulo_id < 0), 0), COALESCE((SELECT MIN(manual_id_old) FROM manual_reconciliations), 0)) - 1 AS next_id /* nunca reusar un id ya vinculado y borrado */`
    );
    const newId = Math.min(minRows[0].next_id, -1);
    const sku = `L${String(Math.abs(newId)).padStart(3, '0')}`;

    // 6. Insertar artículo-promo en app_articles
    await client.query(
      `INSERT INTO app_articles
         (id, business_id, name, rubro, subrubro, node_type, price, codigo, props, updated_at)
       VALUES ($1, $2, $3, $4, $5, 'item', $6, $7, $8, NOW())`,
      [
        newId, storageBizId, nombrePromo, rubroCategoria, rubroSubrubro,
        0, sku,
        JSON.stringify({ origen: 'promo', sku, es_promo: true, sin_equivalencia: true }),
      ]
    );

    // 7. Insertar en maxi_articles para que aparezca en el árbol
    const manualBatchId = `promo-${new Date().toISOString().slice(0, 10)}`;
    await client.query(
      `INSERT INTO maxi_articles
         (business_id, articulo_id, nombre, categoria, subrubro, precio, costo, raw, origen, upload_batch_id, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, '{}'::jsonb, 'promo', $8, NOW())
       ON CONFLICT (business_id, articulo_id) DO UPDATE SET
         nombre = EXCLUDED.nombre, categoria = EXCLUDED.categoria,
         subrubro = EXCLUDED.subrubro, precio = EXCLUDED.precio,
         costo = EXCLUDED.costo, updated_at = NOW()`,
      [storageBizId, newId, nombrePromo, rubroCategoria, rubroSubrubro, 0,
       Math.round(costoTotal * 100) / 100, manualBatchId]
    );

    // 8. Crear la receta de la promo (es_promo = TRUE) en el local donde se arma (bizId), que es
    //    donde la lee GET .../receta. El artículo y la agrupación son de la organización (storageBizId).
    const { rows: recRows } = await client.query(
      `INSERT INTO recetas
         (article_id, business_id, nombre, porciones, porcentaje_venta,
          costo_total, es_promo, active, origen, created_by, created_at, updated_at)
       VALUES ($1, $2, $3, 1, $4, $5, TRUE, TRUE, 'promo', $6, NOW(), NOW())
       RETURNING id`,
      [newId, bizId, nombrePromo, Number(porcentajeVenta) || 0,
       Math.round(costoTotal * 10000) / 10000, uid]
    );
    const recetaId = recRows[0].id;

    // 9. Insertar items: primero los artículos componentes, luego los insumos
    let orden = 0;
    for (const ci of compInfos) {
      // Costo del componente: costo de su receta (sin receta → 0, nunca el precio de venta)
      const costoComp = (Number(ci.costo) || 0);
      await client.query(
        `INSERT INTO receta_items
           (receta_id, article_ref_id, cantidad, unidad, costo_unitario,
            nombre_insumo_maxi, tipo_costo, merma, pedido, orden, created_at, updated_at)
         VALUES ($1, $2, $3, $4, $5, $6, 'total', FALSE, TRUE, $7, NOW(), NOW())`,
        [recetaId, ci.articleId, ci.cantidad, ci.unidad,
         Math.round(costoComp * 10000) / 10000, ci.nombre, orden++]
      );
    }
    for (const ii of insumoInfos) {
      await client.query(
        `INSERT INTO receta_items
           (receta_id, insumo_id, cantidad, unidad, costo_unitario,
            codigo_maxi_insumo, nombre_insumo_maxi, tipo_costo, merma, pedido, orden, created_at, updated_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, 'total', TRUE, TRUE, $8, NOW(), NOW())`,
        [recetaId, ii.insumoId, ii.cantidad, ii.unidad,
         Math.round(ii.costoUnitario * 10000) / 10000,
         ii.codigo_maxi || null, ii.nombre || null, orden++]
      );
    }

    // Costo por unidad y con merma (los que lee la tabla), igual que el resto de las recetas.
    await recalcularCostoReceta(recetaId, client);

    // 9b. Persistir el objetivo % como objetivo individual del artículo-promo (pisa rubro/agrupación)
    const pctPromo = Number(porcentajeVenta) || 0;
    if (pctPromo > 0) {
      await client.query(
        `INSERT INTO article_price_config
           (business_id, scope, scope_id, objetivo_pct, updated_at)
         VALUES ($1, 'articulo', $2, $3, NOW())
         ON CONFLICT (business_id, scope, scope_id) DO UPDATE SET
           objetivo_pct = EXCLUDED.objetivo_pct, updated_at = NOW()`,
        [storageBizId, String(newId), pctPromo]
      );
    }

    // 10. Meter el artículo-promo en la agrupación "Promociones" (crearla si no existe)
    let promoAgrupId;
    const { rows: agExist } = await client.query(
      `SELECT id, articulos, app_articles_ids FROM agrupaciones
        WHERE business_id = $1 AND nombre ILIKE 'Promociones' LIMIT 1`,
      [storageBizId]
    );
    if (agExist.length) {
      promoAgrupId = agExist[0].id;
      const articulos = Array.isArray(agExist[0].articulos) ? agExist[0].articulos : [];
      const appIds = Array.isArray(agExist[0].app_articles_ids) ? agExist[0].app_articles_ids : [];
      articulos.push({ id: newId, nombre: nombrePromo, precio: 0 });
      appIds.push(newId);
      await client.query(
        `UPDATE agrupaciones SET articulos = $1, app_articles_ids = $2, updated_at = NOW() WHERE id = $3`,
        [JSON.stringify(articulos), JSON.stringify(appIds), promoAgrupId]
      );
    } else {
      const { rows: agNew } = await client.query(
        `INSERT INTO agrupaciones (business_id, nombre, articulos, app_articles_ids, created_at, updated_at)
         VALUES ($1, 'Promociones', $2::jsonb, $3::jsonb, NOW(), NOW())
         RETURNING id`,
        [storageBizId,
         JSON.stringify([{ id: newId, nombre: nombrePromo, precio: 0 }]),
         JSON.stringify([newId])]
      );
      promoAgrupId = agNew[0].id;
    }

    await client.query('COMMIT');
    invalidateCacheForBiz(bizId);
    if (storageBizId !== bizId) invalidateCacheForBiz(storageBizId);

    console.log(`[crearPromocion] Promo id=${newId} "${nombrePromo}" biz=${bizId} costo=${costoTotal.toFixed(2)}`);
    avisarAbm(req, { businessId: bizId, type: 'promo_alta', title: `Promo nueva: ${nombrePromo}`, metadata: { articleId: newId } });

    return res.status(201).json({
      ok: true,
      promo: {
        id: newId, sku, nombre: nombrePromo,
        costoTotal: Math.round(costoTotal * 100) / 100,
        rubro: rubroCategoria, subrubro: rubroSubrubro,
        recetaId, agrupacionId: promoAgrupId,
        componentes: compInfos.map(ci => ({ id: ci.articleId, nombre: ci.nombre })),
      },
    });
  } catch (e) {
    try { await client.query('ROLLBACK'); } catch { }
    console.error('[crearPromocion]', e);
    next(e);
  } finally {
    client.release();
  }
};

/**
 * PUT /api/businesses/:businessId/promociones/:promoId
 * Actualiza una promo existente: reemplaza items, recalcula costo,
 * actualiza nombre/objetivo. El promoId es el id del artículo: negativo si la promo se creó acá,
 * positivo si es un artículo de MaxiRest que vive en la agrupación "Promociones".
 */
exports.actualizarPromocion = async (req, res, next) => {
  const bizId = Number(req.params.businessId);
  const promoId = Number(req.params.promoId);
  if (!Number.isFinite(bizId) || !Number.isFinite(promoId)) {
    return res.status(400).json({ ok: false, error: 'Parámetros inválidos' });
  }

  const {
    nombre: nombreManual,
    componentes = [],
    insumos = [],
    porcentajeVenta = 0,
  } = req.body || {};

  const comps = (Array.isArray(componentes) ? componentes : [])
    .map(c => ({ articleId: Number(c.articleId), cantidad: Number(c.cantidad) || 1, unidad: c.unidad || 'u' }))
    .filter(c => Number.isFinite(c.articleId) && c.articleId !== 0);

  if (comps.length < 1) {
    return res.status(400).json({ ok: false, error: 'Se requiere al menos un artículo componente' });
  }

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const storageBizId = await resolveStorageBizId(bizId);

    // La pantalla trata como promo a todo artículo de la agrupación "Promociones", incluso uno de
    // MaxiRest que todavía no tiene receta de promo. Por eso, si el artículo existe, su primera
    // edición la deja armada: reutiliza la receta que tenga o crea una. Solo un artículo que no
    // existe responde 404.
    // La receta vive en el negocio donde se edita (bizId), igual que la lee GET .../receta: cada local
    // tiene la suya. Antes se buscaba en el negocio principal de la organización y una promo guardada
    // desde una sucursal (FC 204) pisaba la del principal (Bar 147) y en la sucursal «no se guardaba»
    // (Diego 20/11/2026, Heineken 6x5). Artículos e insumos se siguen resolviendo en storageBizId.
    const recetaBizId = bizId;
    const { rows: recExist } = await client.query(
      `SELECT id, es_promo, active FROM recetas
        WHERE article_id = $1 AND business_id = $2
        ORDER BY active DESC, es_promo DESC, id DESC
        LIMIT 1`,
      [promoId, recetaBizId]
    );
    let recetaId = recExist[0]?.id ?? null;
    if (recetaId && !(recExist[0].es_promo && recExist[0].active)) {
      await client.query(`UPDATE recetas SET es_promo = TRUE, active = TRUE, updated_at = NOW() WHERE id = $1`, [recetaId]);
    } else if (!recetaId) {
      const articulo = await resolveArticuloInfo(client, storageBizId, promoId);
      if (!articulo) {
        await client.query('ROLLBACK');
        return res.status(404).json({ ok: false, error: 'Promoción no encontrada' });
      }
      const { rows: nueva } = await client.query(
        `INSERT INTO recetas
           (article_id, business_id, nombre, porciones, porcentaje_venta,
            costo_total, es_promo, active, origen, created_by, created_at, updated_at)
         VALUES ($1, $2, $3, 1, $4, 0, TRUE, TRUE, 'promo', $5, NOW(), NOW())
         RETURNING id`,
        [promoId, recetaBizId, (nombreManual && nombreManual.trim()) || articulo.nombre, Number(porcentajeVenta) || 0, req.user?.id || null]
      );
      recetaId = nueva[0].id;
    }

    // 1. Resolver info de cada componente
    const compInfos = [];
    for (const c of comps) {
      const info = await resolveArticuloInfo(client, storageBizId, c.articleId);
      if (!info) {
        await client.query('ROLLBACK');
        return res.status(404).json({ ok: false, error: `Artículo ${c.articleId} no encontrado` });
      }
      compInfos.push({ ...c, ...info });
    }

    // 2. Nombre
    const nombrePromo = (nombreManual && nombreManual.trim())
      || compInfos.map(ci => ci.nombre).join(' + ');
    const rubroCategoria = compInfos[0].categoria || 'Promociones';
    const rubroSubrubro = compInfos[0].subrubro || 'Promociones';

    // 3. Costo total (componente: costo de su receta; sin receta → 0)
    let costoTotal = 0;
    for (const ci of compInfos) {
      const costoComp = (Number(ci.costo) || 0);
      costoTotal += costoComp * ci.cantidad;
    }
    const insumosNorm = (Array.isArray(insumos) ? insumos : [])
      .map(i => ({ insumoId: Number(i.insumoId), cantidad: Number(i.cantidad) || 0, unidad: i.unidad || 'u' }))
      .filter(i => Number.isFinite(i.insumoId) && i.insumoId !== 0);
    const insumoInfos = [];
    for (const ins of insumosNorm) {
      const { rows } = await client.query(
        `SELECT id, nombre, unidad_med, precio_ref, codigo_maxi
           FROM insumos WHERE id = $1 AND business_id = $2 LIMIT 1`,
        [ins.insumoId, storageBizId]
      );
      if (rows.length) {
        costoTotal += (Number(rows[0].precio_ref) || 0) * ins.cantidad;
        insumoInfos.push({ ...ins, ...rows[0], costoUnitario: Number(rows[0].precio_ref) || 0 });
      }
    }

    // 4. Reemplazar items: borrar los viejos, insertar los nuevos
    await client.query(`DELETE FROM receta_items WHERE receta_id = $1`, [recetaId]);
    let orden = 0;
    for (const ci of compInfos) {
      const costoUnit = (Number(ci.costo) || 0);
      await client.query(
        `INSERT INTO receta_items
           (receta_id, article_ref_id, cantidad, unidad, costo_unitario,
            nombre_insumo_maxi, tipo_costo, merma, pedido, orden, created_at, updated_at)
         VALUES ($1, $2, $3, $4, $5, $6, 'total', TRUE, TRUE, $7, NOW(), NOW())`,
        [recetaId, ci.articleId, ci.cantidad, ci.unidad,
         Math.round(costoUnit * 10000) / 10000, ci.nombre, orden++]
      );
    }
    for (const ii of insumoInfos) {
      await client.query(
        `INSERT INTO receta_items
           (receta_id, insumo_id, cantidad, unidad, costo_unitario,
            codigo_maxi_insumo, nombre_insumo_maxi, tipo_costo, merma, pedido, orden, created_at, updated_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, 'total', TRUE, TRUE, $8, NOW(), NOW())`,
        [recetaId, ii.insumoId, ii.cantidad, ii.unidad,
         Math.round(ii.costoUnitario * 10000) / 10000,
         ii.codigo_maxi || null, ii.nombre || null, orden++]
      );
    }

    // 5. Actualizar la receta (nombre, objetivo, costo_total)
    await client.query(
      `UPDATE recetas SET nombre = $1, porcentaje_venta = $2, costo_total = $3, updated_at = NOW()
        WHERE id = $4`,
      [nombrePromo, Number(porcentajeVenta) || 0, Math.round(costoTotal * 10000) / 10000, recetaId]
    );
    // Costo por unidad y con merma (los que lee la tabla) con la misma cuenta que el resto de las recetas.
    // Antes solo se actualizaba costo_total: al cambiar la cantidad de un componente la tabla seguía
    // mostrando el % viejo (Diego 01/12/2026: «cambié la cantidad a media y la tabla sigue mal»).
    if (Object.prototype.hasOwnProperty.call(req.body || {}, 'comensales')) {
      const n = Math.round(Number(req.body.comensales));
      await client.query(`UPDATE recetas SET comensales = $2 WHERE id = $1`,
        [recetaId, Number.isFinite(n) ? Math.min(10, Math.max(1, n)) : 1]);
    }
    await recalcularCostoReceta(recetaId, client);

    // 6. Actualizar el artículo. La promo creada acá (id negativo) toma nombre y rubro de lo que lleva;
    // la que es un artículo de MaxiRest (id positivo) conserva los suyos y solo actualiza el costo.
    if (promoId < 0) {
      await client.query(
        `UPDATE app_articles SET name = $1, rubro = $2, subrubro = $3, updated_at = NOW() WHERE id = $4 AND business_id = $5`,
        [nombrePromo, rubroCategoria, rubroSubrubro, promoId, storageBizId]
      );
      await client.query(
        `UPDATE maxi_articles SET nombre = $1, categoria = $2, subrubro = $3, costo = $4, updated_at = NOW()
          WHERE articulo_id = $5 AND business_id = $6`,
        [nombrePromo, rubroCategoria, rubroSubrubro, Math.round(costoTotal * 100) / 100, promoId, storageBizId]
      );
    } else {
      await client.query(
        `UPDATE maxi_articles SET costo = $1, updated_at = NOW() WHERE articulo_id = $2 AND business_id = $3`,
        [Math.round(costoTotal * 100) / 100, promoId, storageBizId]
      );
    }

    // 7. Objetivo % en price_config
    const pctPromo = Number(porcentajeVenta) || 0;
    if (pctPromo > 0) {
      await client.query(
        `INSERT INTO article_price_config
           (business_id, scope, scope_id, objetivo_pct, updated_at)
         VALUES ($1, 'articulo', $2, $3, NOW())
         ON CONFLICT (business_id, scope, scope_id) DO UPDATE SET
           objetivo_pct = EXCLUDED.objetivo_pct, updated_at = NOW()`,
        [storageBizId, String(promoId), pctPromo]
      );
    }

    await client.query('COMMIT');
    invalidateCacheForBiz(bizId);
    if (storageBizId !== bizId) invalidateCacheForBiz(storageBizId);

    console.log(`[actualizarPromocion] Promo id=${promoId} "${nombrePromo}" biz=${bizId} costo=${costoTotal.toFixed(2)}`);
    avisarAbm(req, { businessId: bizId, type: 'promo_edicion', title: `Promo modificada: ${nombrePromo}`, metadata: { articleId: promoId } });

    return res.json({
      ok: true,
      promo: {
        id: promoId, nombre: nombrePromo,
        costoTotal: Math.round(costoTotal * 100) / 100,
        recetaId,
      },
    });
  } catch (e) {
    try { await client.query('ROLLBACK'); } catch { }
    console.error('[actualizarPromocion]', e);
    next(e);
  } finally {
    client.release();
  }
};

/**
 * DELETE /api/businesses/:businessId/promociones/:promoId
 * Desarma la promo por completo: receta, items, artículo-promo y la saca de la agrupación.
 */
exports.eliminarPromocion = async (req, res, next) => {
  const bizId = Number(req.params.businessId);
  const promoId = Number(req.params.promoId);
  if (!Number.isFinite(bizId) || !Number.isFinite(promoId)) {
    return res.status(400).json({ ok: false, error: 'Parámetros inválidos' });
  }
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const storageBizId = await resolveStorageBizId(bizId);

    // 1. Borrar la receta de la promo SOLO del local donde se desarma (bizId). Antes se borraba la del
    //    negocio principal: desde una sucursal (FC) se perdía la promo del Bar (Diego 20/11/2026, #148).
    const { rows: recs } = await client.query(
      `SELECT id, nombre FROM recetas WHERE article_id = $1 AND business_id = $2 AND es_promo = TRUE`,
      [promoId, bizId]
    );
    const recIds = recs.map(r => r.id);
    if (recIds.length) {
      await client.query(`DELETE FROM receta_items WHERE receta_id = ANY($1::bigint[])`, [recIds]);
      await client.query(`DELETE FROM recetas WHERE id = ANY($1::bigint[])`, [recIds]);
    }

    // 2. El artículo-promo es de la organización. Un artículo del POS (id positivo) nunca se borra:
    //    lo trae el POS. Una promo creada en Lazarillo (id negativo) se borra solo si ya ningún local
    //    de la organización la tiene armada.
    let articuloBorrado = false;
    if (promoId < 0) {
      const { rows: otras } = await client.query(
        `SELECT 1 FROM recetas r
          WHERE r.article_id = $1 AND r.es_promo = TRUE
            AND (r.business_id = $2 OR r.business_id IN (
                  SELECT b2.id FROM app_businesses b1 JOIN app_businesses b2 ON b2.organization_id = b1.organization_id
                   WHERE b1.id = $2))
          LIMIT 1`,
        [promoId, storageBizId]
      );
      if (!otras.length) {
        articuloBorrado = true;
        await client.query(`DELETE FROM maxi_articles WHERE articulo_id = $1 AND business_id = $2`, [promoId, storageBizId]);
        await client.query(`DELETE FROM app_articles WHERE id = $1 AND business_id = $2`, [promoId, storageBizId]);
        await client.query(
          `DELETE FROM article_price_config WHERE business_id = $1 AND scope = 'articulo' AND scope_id = $2`,
          [storageBizId, String(promoId)]
        );
        // Sacar el ID de la agrupación Promociones (app_articles_ids + articulos JSONB)
        const { rows: agRows } = await client.query(
          `SELECT id, articulos, app_articles_ids FROM agrupaciones
            WHERE business_id = $1 AND nombre ILIKE 'Promociones' LIMIT 1`,
          [storageBizId]
        );
        if (agRows.length) {
          const ag = agRows[0];
          const appIds = Array.isArray(ag.app_articles_ids) ? ag.app_articles_ids
            : (typeof ag.app_articles_ids === 'string' ? JSON.parse(ag.app_articles_ids || '[]') : []);
          const arts = Array.isArray(ag.articulos) ? ag.articulos
            : (typeof ag.articulos === 'string' ? JSON.parse(ag.articulos || '[]') : []);
          const newAppIds = appIds.filter(id => Number(id) !== promoId);
          const newArts = arts.filter(a => Number(a?.id ?? a?.articulo_id ?? a) !== promoId);
          await client.query(
            `UPDATE agrupaciones SET app_articles_ids = $1, articulos = $2, updated_at = NOW() WHERE id = $3`,
            [JSON.stringify(newAppIds), JSON.stringify(newArts), ag.id]
          );
        }
      }
    }

    await client.query('COMMIT');
    invalidateCacheForBiz(bizId);
    if (storageBizId !== bizId) invalidateCacheForBiz(storageBizId);
    console.log(`[eliminarPromocion] Promo ${promoId} desarmada (biz ${bizId}, recetas ${recIds.length}, artículo ${articuloBorrado ? 'borrado' : 'queda'})`);
    if (recIds.length) {
      avisarAbm(req, { businessId: bizId, type: 'promo_baja', title: `Promo desarmada: ${recs[0].nombre || promoId}`, metadata: { articleId: promoId } });
    }
    return res.json({ ok: true, deleted: promoId, recetas: recIds.length, articuloBorrado });
  } catch (e) {
    try { await client.query('ROLLBACK'); } catch { }
    console.error('[eliminarPromocion]', e);
    next(e);
  } finally {
    client.release();
  }
};
