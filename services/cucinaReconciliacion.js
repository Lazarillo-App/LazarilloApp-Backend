// services/cucinaReconciliacion.js
//
// Reconciliación de artículos duplicados entre una importación CSV previa (códigos 1..99.999.999)
// y el conector de Cucina Go (códigos 700.000.000 + código del POS).
//
// Regla conservadora:
//   · Auto-unión SOLO cuando coinciden código del POS Y nombre normalizado
//     (ej.: 50 y 700000050, ambos «LOMO COMPLETO TRADICIONAL»).
//   · Mismo nombre con distinto código, mismo código con distinto nombre, y sin par
//     quedan en el reporte para revisión manual (y se pueden unir con paresManuales).
//   · La migración usa applyReconciliation (recetas, agrupaciones, listas, precios, promos).
'use strict';

const pool = require('../config/db');
const { applyReconciliation, normKey } = require('./manualReconciliation');
const { POS_OFFSETS, codigoPosDe } = require('../utils/codigoPosArticulo');
const { invalidateCacheForBiz } = require('../middleware/cacheJson');

const CUCINA_BASE = POS_OFFSETS.cucina; // 700_000_000
const CUCINA_MIN = CUCINA_BASE + 1;
const CUCINA_MAX = CUCINA_BASE + 99_999_999;

function esArticuloCucina(row) {
  const id = Number(row?.articulo_id);
  const origen = String(row?.origen || '').trim().toLowerCase();
  return origen === 'cucina' || (Number.isInteger(id) && id >= CUCINA_MIN && id <= CUCINA_MAX);
}

function esImportadoCandidato(row) {
  const id = Number(row?.articulo_id);
  const origen = String(row?.origen || '').trim().toLowerCase();
  if (!Number.isInteger(id) || id <= 0 || id >= 600_000_000) return false;
  if (origen === 'cucina' || origen === 'waitry' || origen === 'wona') return false;
  return true;
}

/**
 * Clasifica artículos importados frente a artículos de Cucina del mismo negocio.
 * Función pura (testeable sin BD).
 */
function clasificarDuplicadosCucina(filas, { recetasSet = new Set() } = {}) {
  const cocina = [];
  const importados = [];
  for (const r of filas || []) {
    if (esArticuloCucina(r)) cocina.push(r);
    else if (esImportadoCandidato(r)) importados.push(r);
  }

  const cocinaPorCodigo = new Map();
  const cocinaPorNombre = new Map();
  for (const c of cocina) {
    const cod = codigoPosDe(c.articulo_id, c.raw, c.origen);
    if (cod) cocinaPorCodigo.set(String(cod), c);
    const nk = normKey(c.nombre_maxi || c.nombre);
    const nkActual = normKey(c.nombre);
    for (const k of new Set([nk, nkActual].filter(Boolean))) {
      if (!cocinaPorNombre.has(k)) cocinaPorNombre.set(k, []);
      cocinaPorNombre.get(k).push(c);
    }
  }

  const exactos = [];
  const mismo_nombre_distinto_codigo = [];
  const mismo_codigo_distinto_nombre = [];
  const sin_par = [];

  for (const imp of importados) {
    const oldId = Number(imp.articulo_id);
    const cod = String(oldId);
    const nkImp = normKey(imp.nombre);
    const tieneReceta = recetasSet.has(oldId);
    const gemeloCod = cocinaPorCodigo.get(cod);

    if (gemeloCod) {
      const newId = Number(gemeloCod.articulo_id);
      const mismoNombre = Boolean(nkImp) && (
        nkImp === normKey(gemeloCod.nombre) || nkImp === normKey(gemeloCod.nombre_maxi)
      );
      if (mismoNombre) {
        exactos.push({
          oldId,
          newId,
          codigo_pos: cod,
          nombre_importado: imp.nombre,
          nombre_cucina: gemeloCod.nombre,
          tiene_receta: tieneReceta,
          cucina_tiene_receta: recetasSet.has(newId),
        });
      } else {
        mismo_codigo_distinto_nombre.push({
          oldId,
          newId,
          codigo_pos: cod,
          nombre_importado: imp.nombre,
          nombre_cucina: gemeloCod.nombre,
          tiene_receta: tieneReceta,
          cucina_tiene_receta: recetasSet.has(newId),
        });
      }
      continue;
    }

    const candsNombre = (nkImp ? cocinaPorNombre.get(nkImp) : null) || [];
    if (candsNombre.length > 0) {
      mismo_nombre_distinto_codigo.push({
        oldId,
        codigo_importado: cod,
        nombre_importado: imp.nombre,
        tiene_receta: tieneReceta,
        candidatos_cucina: candsNombre.map((c) => ({
          newId: Number(c.articulo_id),
          codigo_pos: codigoPosDe(c.articulo_id, c.raw, c.origen),
          nombre: c.nombre,
          precio: c.precio != null ? Number(c.precio) : null,
          tiene_receta: recetasSet.has(Number(c.articulo_id)),
        })),
      });
    } else {
      sin_par.push({
        oldId,
        codigo_importado: cod,
        nombre: imp.nombre,
        categoria: imp.categoria || null,
        subrubro: imp.subrubro || null,
        precio: imp.precio != null ? Number(imp.precio) : null,
        tiene_receta: tieneReceta,
      });
    }
  }

  return {
    resumen: {
      total_importados: importados.length,
      total_cucina: cocina.length,
      exactos: exactos.length,
      mismo_nombre_distinto_codigo: mismo_nombre_distinto_codigo.length,
      mismo_codigo_distinto_nombre: mismo_codigo_distinto_nombre.length,
      sin_par: sin_par.length,
      sin_gemelo_exacto:
        mismo_nombre_distinto_codigo.length +
        mismo_codigo_distinto_nombre.length +
        sin_par.length,
    },
    exactos,
    mismo_nombre_distinto_codigo,
    mismo_codigo_distinto_nombre,
    sin_par,
  };
}

async function leerEstadoArticulos(client, bid) {
  const { rows: articulos } = await client.query(
    `SELECT articulo_id, nombre, nombre_maxi, categoria, subrubro, precio, origen, raw
       FROM maxi_articles
      WHERE business_id = $1
      ORDER BY articulo_id ASC`,
    [bid]
  );
  const { rows: recRows } = await client.query(
    `SELECT article_id FROM recetas WHERE business_id = $1`,
    [bid]
  );
  const recetasSet = new Set(recRows.map((r) => Number(r.article_id)));
  return { articulos, recetasSet };
}

async function inspeccionarDuplicadosCucina(businessId) {
  const bid = Number(businessId);
  if (!Number.isFinite(bid)) throw new Error('businessId inválido');
  const client = await pool.connect();
  try {
    const { articulos, recetasSet } = await leerEstadoArticulos(client, bid);
    const clasif = clasificarDuplicadosCucina(articulos, { recetasSet });
    return { ok: true, businessId: bid, ...clasif };
  } finally {
    client.release();
  }
}

/**
 * Une artículos importados duplicados con su gemelo de Cucina usando applyReconciliation.
 *
 * @param {number} businessId
 * @param {Object} [opts]
 * @param {boolean} [opts.dryRun=false]         - si es true, solo simula sin modificar BD
 * @param {boolean} [opts.soloExactos=true]     - une automáticamente los gemelos exactos (código + nombre)
 * @param {Array<{oldId:number,newId:number}>} [opts.paresManuales=[]] - pares extra aprobados manualmente
 */
async function unirDuplicadosCucina(businessId, { dryRun = false, soloExactos = true, paresManuales = [] } = {}) {
  const bid = Number(businessId);
  if (!Number.isFinite(bid)) throw new Error('businessId inválido');

  const client = await pool.connect();
  try {
    const { articulos, recetasSet } = await leerEstadoArticulos(client, bid);
    const porId = new Map(articulos.map((a) => [Number(a.articulo_id), a]));
    const clasif = clasificarDuplicadosCucina(articulos, { recetasSet });

    const cola = [];
    const vistosOld = new Set();
    const vistosNew = new Set();

    if (soloExactos) {
      for (const par of clasif.exactos) {
        if (vistosOld.has(par.oldId) || vistosNew.has(par.newId)) continue;
        vistosOld.add(par.oldId);
        vistosNew.add(par.newId);
        cola.push({ oldId: par.oldId, newId: par.newId, mode: 'auto_cucina' });
      }
    }

    for (const pm of Array.isArray(paresManuales) ? paresManuales : []) {
      const oldId = Number(pm?.oldId);
      const newId = Number(pm?.newId);
      if (!Number.isInteger(oldId) || !Number.isInteger(newId)) continue;
      if (oldId === newId || vistosOld.has(oldId) || vistosNew.has(newId)) continue;
      const aOld = porId.get(oldId);
      const aNew = porId.get(newId);
      if (!aOld || !aNew || !esImportadoCandidato(aOld) || !esArticuloCucina(aNew)) continue;
      vistosOld.add(oldId);
      vistosNew.add(newId);
      cola.push({ oldId, newId, mode: 'manual_cucina' });
    }

    if (dryRun) {
      return {
        ok: true,
        dryRun: true,
        businessId: bid,
        a_unir: cola.length,
        pares: cola,
        resumen_previo: clasif.resumen,
        pendientes: {
          mismo_nombre_distinto_codigo: clasif.mismo_nombre_distinto_codigo,
          mismo_codigo_distinto_nombre: clasif.mismo_codigo_distinto_nombre,
          sin_par: clasif.sin_par,
        },
      };
    }

    let unidos = 0;
    let omitidos = 0;
    let errores = 0;
    const detalleUnidos = [];

    for (const par of cola) {
      const oldRow = porId.get(par.oldId);
      const newRow = porId.get(par.newId);
      if (!oldRow || !newRow) { omitidos++; continue; }

      try {
        await client.query('BEGIN');
        await applyReconciliation(client, bid, par.oldId, par.newId);
        await client.query(
          `INSERT INTO manual_reconciliations
             (business_id, manual_id_old, maxi_id_new, nombre, rubro, subrubro,
              precio_manual, precio_maxi, status, mode, resolved_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'done', $9, NOW())`,
          [
            bid,
            par.oldId,
            par.newId,
            oldRow.nombre,
            oldRow.categoria,
            oldRow.subrubro,
            oldRow.precio,
            newRow.precio,
            par.mode,
          ]
        );
        await client.query('COMMIT');
        unidos++;
        detalleUnidos.push({
          oldId: par.oldId,
          newId: par.newId,
          codigo_pos: codigoPosDe(par.newId, newRow.raw, newRow.origen),
          nombre: oldRow.nombre,
          mode: par.mode,
        });
      } catch (e) {
        await client.query('ROLLBACK').catch(() => {});
        console.error(`[cucinaReconciliacion] biz=${bid} ${par.oldId}->${par.newId}:`, e.message);
        errores++;
      }
    }

    if (unidos > 0) {
      invalidateCacheForBiz(bid);
    }

    // Releer estado final para devolver los pendientes exactos que quedaron.
    const post = await leerEstadoArticulos(client, bid);
    const clasifPost = clasificarDuplicadosCucina(post.articulos, { recetasSet: post.recetasSet });

    return {
      ok: true,
      dryRun: false,
      businessId: bid,
      unidos,
      omitidos,
      errores,
      resumen_previo: clasif.resumen,
      resumen_final: clasifPost.resumen,
      detalleUnidos,
      pendientes: {
        mismo_nombre_distinto_codigo: clasifPost.mismo_nombre_distinto_codigo,
        mismo_codigo_distinto_nombre: clasifPost.mismo_codigo_distinto_nombre,
        sin_par: clasifPost.sin_par,
      },
    };
  } finally {
    client.release();
  }
}

module.exports = {
  clasificarDuplicadosCucina,
  inspeccionarDuplicadosCucina,
  unirDuplicadosCucina,
  esArticuloCucina,
  esImportadoCandidato,
};
