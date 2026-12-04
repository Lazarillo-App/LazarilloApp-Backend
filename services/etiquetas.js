// services/etiquetas.js — Etiquetas configurables por negocio (usuaria 01/12/2026).
// El formato (impresora / tamaño) se guarda por negocio y sucursal; la impresión la hace el navegador con
// cualquier impresora. Cada impresión queda registrada (como «aux_etiqueta» de Tareas Operativas).
// Permisos: los de cocina (contexto de Producción) leen el formato e imprimen; dueño/admin/jefe cambian el formato.
'use strict';
const pool = require('../config/db');
const { _ctx } = require('./produccion');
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
  const c = await contextoDe(req); exigir(c.planifica);
  const { rows } = await pool.query(
    `SELECT e.id, e.tipo, e.titulo, e.datos, e.copias, e.created_at,
            COALESCE(NULLIF(u.display_name, ''), NULLIF(u.name, ''), split_part(u.email, '@', 1)) AS usuario
       FROM etiquetas_impresas e LEFT JOIN app_users u ON u.id = e.user_id
      WHERE e.business_id = $1 AND e.branch_id IS NOT DISTINCT FROM $2::bigint
      ORDER BY e.created_at DESC LIMIT 60`, [c.bizId, c.suc]);
  return { impresiones: rows.map((r) => ({ ...r, id: Number(r.id) })) };
}

module.exports = { config, guardarConfig, registrar, historial };
