// services/etiquetas.js — Etiquetas configurables por negocio (usuaria 01/12/2026).
// El formato (impresora / tamaño) se guarda por negocio y sucursal; la impresión la hace el navegador con
// cualquier impresora. Cada impresión queda registrada (como «aux_etiqueta» de Tareas Operativas).
// Permisos: los de cocina (contexto de Producción) leen el formato e imprimen; dueño/admin/jefe cambian el formato.
'use strict';
const pool = require('../config/db');
const { _ctx } = require('./produccion');
const { avisarAbm } = require('./notificationService');
const { contextoDe, fallar, exigir } = _ctx;

const FORMATOS = ['a4', 'brother62', 'brother29x62', 'brother29x90', 'termica50x25', 'termica60x40', 'medida'];
const TIPOS = ['produccion', 'insumo', 'personalizada', 'mantenimiento', 'prueba'];
const mm = (v, min, max) => { const n = Number(String(v ?? '').replace(',', '.')); return Number.isFinite(n) && n >= min && n <= max ? Math.round(n * 10) / 10 : null; };

async function leer(bizId, suc) {
  const { rows } = await pool.query(
    `SELECT formato, ancho_mm, alto_mm, con_logo FROM etiquetas_config
      WHERE business_id = $1 AND (branch_id IS NOT DISTINCT FROM $2::bigint OR branch_id IS NULL)
      ORDER BY (branch_id IS NOT DISTINCT FROM $2::bigint) DESC LIMIT 1`, [bizId, suc]);
  const r = rows[0];
  return r ? { formato: r.formato, ancho_mm: r.ancho_mm != null ? Number(r.ancho_mm) : null, alto_mm: r.alto_mm != null ? Number(r.alto_mm) : null, con_logo: r.con_logo, configurado: true }
    : { formato: 'a4', ancho_mm: null, alto_mm: null, con_logo: false, configurado: false };
}

async function config(req) {
  const c = await contextoDe(req);
  return { config: await leer(c.bizId, c.suc), puede_configurar: c.planifica };
}

async function guardarConfig(req) {
  const c = await contextoDe(req); exigir(c.planifica);
  const b = req.body || {};
  const formato = FORMATOS.includes(b.formato) ? b.formato : 'a4';
  // Medidas: obligatorias «a medida»; en el resto, opcionales para ajustar la del rollo o la hoja (usuaria
  // 04/12/2026: «cuando elijo Brother no me deja editar»). Vacías = las de fábrica del formato.
  const ancho = b.ancho_mm != null && b.ancho_mm !== '' ? mm(b.ancho_mm, 15, 210) : null;
  const alto = b.alto_mm != null && b.alto_mm !== '' ? mm(b.alto_mm, 15, 297) : null;
  if (formato === 'medida' && (!ancho || !alto)) fallar(400, 'medidas_invalidas', 'Cargá ancho y alto en milímetros (entre 15 y 297)');
  await pool.query(
    `INSERT INTO etiquetas_config (business_id, branch_id, formato, ancho_mm, alto_mm, con_logo, updated_by, updated_at)
     VALUES ($1, $2::bigint, $3, $4, $5, $6, $7, NOW())
     ON CONFLICT (business_id, COALESCE(branch_id, 0)) DO UPDATE SET formato = EXCLUDED.formato, ancho_mm = EXCLUDED.ancho_mm,
       alto_mm = EXCLUDED.alto_mm, con_logo = EXCLUDED.con_logo, updated_by = EXCLUDED.updated_by, updated_at = NOW()`,
    [c.bizId, c.suc, formato, ancho, alto, !!b.con_logo, c.uid]);
  return { config: await leer(c.bizId, c.suc) };
}

async function registrar(req) {
  const c = await contextoDe(req);
  const b = req.body || {};
  const tipo = TIPOS.includes(b.tipo) ? b.tipo : 'personalizada';
  const copias = Math.max(1, Math.min(500, Math.round(Number(b.copias) || 1)));
  const datos = b.datos && typeof b.datos === 'object' ? b.datos : {};
  await pool.query(
    `INSERT INTO etiquetas_impresas (business_id, branch_id, tipo, titulo, datos, copias, user_id) VALUES ($1, $2::bigint, $3, $4, $5::jsonb, $6, $7)`,
    [c.bizId, c.suc, tipo, String(b.titulo || '').trim().slice(0, 160) || null, JSON.stringify(datos).slice(0, 4000), copias, c.uid]);
  return { ok: true };
}

async function historial(req) {
  const c = await contextoDe(req); exigir(c.planifica || c.pantalla);
  const { rows } = await pool.query(
    `SELECT e.id, e.tipo, e.titulo, e.datos, e.copias, e.created_at,
            COALESCE(NULLIF(u.display_name, ''), NULLIF(u.name, ''), split_part(u.email, '@', 1)) AS usuario
       FROM etiquetas_impresas e LEFT JOIN app_users u ON u.id = e.user_id
      WHERE e.business_id = $1 AND e.branch_id IS NOT DISTINCT FROM $2::bigint
      ORDER BY e.created_at DESC LIMIT 60`, [c.bizId, c.suc]);
  return { impresiones: rows.map((r) => ({ ...r, id: Number(r.id) })) };
}

// ── Cola de impresión de etiquetas (celular → compu de cocina, 09/12/2026) ───────────────────
const formatoCola = (r) => ({
  id: Number(r.id),
  tipo: r.tipo,
  tarea_id: r.tarea_id ? Number(r.tarea_id) : null,
  titulo: r.titulo,
  copias: Number(r.copias) || 1,
  etiqueta: r.etiqueta_json,
  datos: r.datos || {},
  estado: r.estado,
  solicitada_por: r.solicitada_por ? Number(r.solicitada_por) : null,
  solicitada_por_nombre: r.solicitada_por_nombre || 'Equipo',
  solicitada_at: r.solicitada_at,
  impresa_at: r.impresa_at || null,
  impresa_por_nombre: r.impresa_por_nombre || null,
});

async function listarCola(req) {
  const c = await contextoDe(req);
  const { rows } = await pool.query(
    `SELECT q.*,
            COALESCE(NULLIF(us.display_name, ''), NULLIF(us.name, ''), split_part(us.email, '@', 1)) AS solicitada_por_nombre,
            COALESCE(NULLIF(ui.display_name, ''), NULLIF(ui.name, ''), split_part(ui.email, '@', 1)) AS impresa_por_nombre
       FROM etiquetas_cola q
       LEFT JOIN app_users us ON us.id = q.solicitada_por
       LEFT JOIN app_users ui ON ui.id = q.impresa_por
      WHERE q.business_id = $1 AND q.branch_id IS NOT DISTINCT FROM $2::bigint
        AND (q.estado = 'pendiente' OR (q.estado = 'impresa' AND q.impresa_at >= NOW() - INTERVAL '12 hours'))
      ORDER BY CASE WHEN q.estado = 'pendiente' THEN 0 ELSE 1 END,
               CASE WHEN q.estado = 'pendiente' THEN q.solicitada_at END ASC,
               q.impresa_at DESC
      LIMIT 60`, [c.bizId, c.suc]);
  const lista = rows.map(formatoCola);
  return {
    pendientes: lista.filter((x) => x.estado === 'pendiente'),
    recientes: lista.filter((x) => x.estado === 'impresa').slice(0, 10),
  };
}

async function encolar(req) {
  const c = await contextoDe(req);
  const b = req.body || {};
  const tipo = TIPOS.includes(b.tipo) ? b.tipo : 'produccion';
  const copias = Math.max(1, Math.min(200, Math.round(Number(b.copias) || 1)));
  const etiqueta = b.etiqueta && typeof b.etiqueta === 'object' ? b.etiqueta : null;
  if (!etiqueta || !String(etiqueta.titulo || '').trim()) fallar(400, 'etiqueta_invalida', 'Faltan los datos de la etiqueta');
  const titulo = String(b.titulo || etiqueta.titulo || 'Etiqueta').trim().slice(0, 160);
  const tareaId = b.tarea_id ? Number(b.tarea_id) : null;
  const datos = b.datos && typeof b.datos === 'object' ? b.datos : {};
  const { rows } = await pool.query(
    `INSERT INTO etiquetas_cola (business_id, branch_id, tipo, tarea_id, titulo, copias, etiqueta_json, datos, solicitada_por)
     VALUES ($1, $2::bigint, $3, $4, $5, $6, $7::jsonb, $8::jsonb, $9)
     RETURNING id`,
    [c.bizId, c.suc, tipo, Number.isFinite(tareaId) ? tareaId : null, titulo, copias,
      JSON.stringify(etiqueta).slice(0, 8000), JSON.stringify(datos).slice(0, 4000), c.uid]);
  avisarAbm(req, {
    businessId: c.bizId, type: 'etiquetas_cola',
    title: `Etiquetas en cola de cocina: ${titulo} (×${copias})`,
    metadata: { cola_id: Number(rows[0].id), copias, tarea_id: tareaId },
  });
  return { id: Number(rows[0].id), copias, titulo };
}

async function marcarColaImpresa(req) {
  const c = await contextoDe(req);
  const id = Number(req.params.id);
  const { rows } = await pool.query(
    `UPDATE etiquetas_cola SET estado = 'impresa', impresa_por = $3, impresa_at = NOW()
      WHERE id = $1 AND business_id = $2 AND branch_id IS NOT DISTINCT FROM $4::bigint
      RETURNING *`, [id, c.bizId, c.uid, c.suc]);
  if (!rows.length) fallar(404, 'no_encontrada');
  const r = rows[0];
  await pool.query(
    `INSERT INTO etiquetas_impresas (business_id, branch_id, tipo, titulo, datos, copias, user_id)
     VALUES ($1, $2::bigint, $3, $4, $5::jsonb, $6, $7)`,
    [c.bizId, c.suc, r.tipo, r.titulo, JSON.stringify({ ...(r.datos || {}), desde_cola: id }).slice(0, 4000), r.copias, c.uid]);
  return { ok: true, id };
}

async function descartarCola(req) {
  const c = await contextoDe(req);
  const id = Number(req.params.id);
  const { rows: cur } = await pool.query(
    `SELECT solicitada_por FROM etiquetas_cola WHERE id = $1 AND business_id = $2 AND branch_id IS NOT DISTINCT FROM $3::bigint`,
    [id, c.bizId, c.suc]);
  if (!cur.length) fallar(404, 'no_encontrada');
  if (!c.planifica && !c.pantalla && Number(cur[0].solicitada_por) !== c.uid) fallar(403, 'forbidden');
  await pool.query(`UPDATE etiquetas_cola SET estado = 'descartada' WHERE id = $1 AND business_id = $2`, [id, c.bizId]);
  return { ok: true, id };
}

module.exports = { config, guardarConfig, registrar, historial, listarCola, encolar, marcarColaImpresa, descartarCola };
