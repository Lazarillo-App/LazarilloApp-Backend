// services/claudeSync.js
//
// Pendientes de desarrollo que carga Claude sin iniciar sesión (Diego 15/11/2026: «no dependas de
// mí»). Claude no escribe contraseñas, así que en vez de usar la API con su usuario deja cada
// cambio en claude/sync.json o en un archivo nuevo de claude/sync/ (en el repo, vía PR) y el
// servidor lo aplica al arrancar.
//
// Cada entrada tiene una `clave` única y se aplica UNA sola vez (tabla claude_sync): la base es la
// misma para testing y producción y los dos servicios arrancan, el primero que la reclama la aplica.
// Pasa por tableroService como el usuario Claude (51): queda en la actividad igual que desde el panel.
//
// Tipos:
//   { clave, tipo: 'tarea', titulo, detalle?, modulo?, prioridad?, estado?, business_id?, solicitante_id? }
//      → crea el pendiente; si ya hay uno con ese título, no lo duplica (le suma el detalle como nota).
//   { clave, tipo: 'cambio', id | titulo, nuevo_titulo?, estado?, prioridad?, modulo?, detalle?, nota? }
//      → cambia una tarea existente y/o le agrega una nota.
//   { clave, tipo: 'guia', texto }  → reemplaza la Guía del proyecto.
//   { clave, tipo: 'guia_parche', buscar, reemplazar }
//      → cambia un pedazo de la Guía vigente (buscar tiene que aparecer UNA vez): así no hay que
//        reescribir las 20 mil letras para sumar una regla (17/11/2026).
//   { clave, tipo: 'funciones_ocultas', agregar?: [ids], quitar?: [ids] }
//      → toca el default de «Funciones por negocio» (modulos_ocultos, alcance global). Es lo que usa
//        la regla «lo que no está terminado sube igual, pero oculto» (04/12/2026): se agrega la
//        función al default y la ven solo los super usuarios hasta que alguno la habilite.
//   { clave, tipo: 'cloudinary_uso' }
//      → solo lectura (01/12/2026): guarda en claude_sync.resultado el plan y el consumo de la cuenta
//        de Cloudinary del servidor (créditos, almacenamiento, ancho de banda), para decidir sin
//        pedirle el login a Diego. No escribe nada.
//   { clave, tipo: 'manual_capitulo', id, grupo, titulo, resumen?, guia_id?, orden?, secciones }
//      → agrega un capítulo NUEVO al Manual (30/11/2026). Si ya existe, no lo toca (alguien pudo
//        editarlo desde el Panel super): para corregirlo se usa manual_seccion.
//   { clave, tipo: 'manual_seccion', capitulo, seccion, campo?, buscar, reemplazar }
//      → corrige el texto de una sección del Manual (manual_capitulos.secciones[id = seccion]);
//        campo por defecto 'texto'. Si buscar no está (alguien ya lo editó), no toca nada.
//   { clave, tipo: 'pedido_respuesta', id, texto, estado? }
//      → contesta un pedido de cliente como el equipo (Panel super › Pedidos › Responder: lo ve en el
//        chat y le llega por mail) y, si viene estado, lo cambia (ej. 'resuelto'). Es la regla de la
//        Guía «al resolver un pedido se le responde con la solución» (18/12/2026).
'use strict';

const fs = require('fs');
const path = require('path');
const pool = require('../config/db');
const tablero = require('./tableroService');

const CLAUDE_USER_ID = 51;
const ARCHIVO = path.join(__dirname, '..', 'claude', 'sync.json');
// Además de sync.json, cada archivo de claude/sync/*.json (un arreglo de entradas, mismo formato).
// Sumar un archivo chico nuevo por tanda evita subir el sync.json entero (150 KB) y los choques
// entre chats que lo editan a la vez (23/11/2026).
const CARPETA = path.join(__dirname, '..', 'claude', 'sync');

function leerEntradas() {
  const out = [];
  const leer = (f) => { try { const a = JSON.parse(fs.readFileSync(f, 'utf8')); if (Array.isArray(a)) out.push(...a); } catch (err) { console.error('[claude-sync]', path.basename(f), err.message); } };
  if (fs.existsSync(ARCHIVO)) leer(ARCHIVO);
  try {
    for (const f of fs.readdirSync(CARPETA).filter((x) => x.endsWith('.json')).sort()) leer(path.join(CARPETA, f));
  } catch { /* sin carpeta */ }
  return out;
}

async function buscarTarea(e) {
  if (e.id) return Number(e.id);
  if (!e.titulo) return null;
  const { rows } = await pool.query(
    'SELECT id FROM super_tareas WHERE lower(trim(titulo)) = lower(trim($1)) ORDER BY id LIMIT 1', [e.titulo]);
  return rows[0]?.id ?? null;
}

async function aplicar(e) {
  if (e.tipo === 'tarea') {
    const existe = await buscarTarea({ titulo: e.titulo });
    if (existe) {
      if (e.detalle) await tablero.agregarNota(existe, e.detalle, CLAUDE_USER_ID);
      return { yaExistia: existe };
    }
    const { clave, tipo, ...datos } = e; // eslint-disable-line no-unused-vars
    return tablero.crear({ solicitante_id: 2, ...datos }, CLAUDE_USER_ID);
  }
  if (e.tipo === 'cambio') {
    const id = await buscarTarea(e);
    if (!id) return { error: 'no_encontrada' };
    const cambios = {};
    // nuevo_titulo (no «titulo»: ese sirve para BUSCAR la tarea cuando no hay id).
    for (const k of ['estado', 'prioridad', 'modulo', 'detalle', 'asignado_a', 'business_id']) if (e[k] !== undefined) cambios[k] = e[k];
    if (e.nuevo_titulo) cambios.titulo = e.nuevo_titulo;
    const out = {};
    if (Object.keys(cambios).length) out.cambio = await tablero.actualizar(id, cambios, CLAUDE_USER_ID);
    if (e.nota) out.nota = await tablero.agregarNota(id, e.nota, CLAUDE_USER_ID);
    return { id, error: out.cambio?.error || out.nota?.error };
  }
  if (e.tipo === 'guia') return tablero.guardarGuia(e.texto, CLAUDE_USER_ID);
  if (e.tipo === 'guia_parche') {
    const { rows } = await pool.query('SELECT texto FROM super_guia WHERE id = 1');
    const texto = rows[0]?.texto || '';
    if (!e.buscar || texto.split(e.buscar).length !== 2) return { error: 'buscar_no_unico' };
    return tablero.guardarGuia(texto.replace(e.buscar, () => e.reemplazar ?? ''), CLAUDE_USER_ID);
  }
  if (e.tipo === 'funciones_ocultas') {
    const ajustes = require('./ajustesService');
    const { global: actual } = await ajustes.funciones();
    const quitar = new Set((e.quitar || []).map(String));
    const lista = [...new Set([...actual.filter((x) => !quitar.has(String(x))), ...(e.agregar || []).map(String)])];
    const out = await ajustes.guardarFunciones(null, lista, CLAUDE_USER_ID);
    return out.error ? out : { ok: true, ocultos: out.ocultos };
  }
  if (e.tipo === 'cloudinary_uso') {
    const cld = require('../config/cloudinary');
    if (!cld.config().cloud_name || !cld.config().api_key) return { error: 'cloudinary_sin_configurar' };
    let u;
    try { u = await cld.api.usage(); } catch (err) {
      const d = err?.error || err;
      return { error: `cloudinary: ${d?.message || String(d)} (http ${d?.http_code ?? '?'})` };
    }
    const pick = (o) => (o ? { usage: o.usage, limit: o.limit, used_percent: o.used_percent } : null);
    return {
      plan: u.plan, last_updated: u.last_updated, credits: pick(u.credits), storage: pick(u.storage),
      bandwidth: pick(u.bandwidth), transformations: pick(u.transformations),
      resources: u.resources, derived_resources: u.derived_resources, media_limits: u.media_limits,
    };
  }
  if (e.tipo === 'manual_capitulo') {
    const manual = require('./manualService');
    if (await manual.leer(e.id)) return { yaExistia: e.id };
    const { clave, tipo, id, ...cuerpo } = e; // eslint-disable-line no-unused-vars
    return manual.guardar(id, cuerpo, CLAUDE_USER_ID);
  }
  if (e.tipo === 'manual_seccion') {
    const campo = e.campo || 'texto';
    const { rows } = await pool.query('SELECT secciones FROM manual_capitulos WHERE id = $1', [e.capitulo]);
    const secciones = rows[0]?.secciones;
    if (!Array.isArray(secciones)) return { error: 'capitulo_no_encontrado' };
    const sec = secciones.find((x) => x?.id === e.seccion);
    const actual = String(sec?.[campo] ?? '');
    if (!sec || !e.buscar || actual.split(e.buscar).length !== 2) return { error: 'buscar_no_unico' };
    sec[campo] = actual.replace(e.buscar, () => e.reemplazar ?? '');
    await pool.query('UPDATE manual_capitulos SET secciones = $2::jsonb, updated_at = NOW(), updated_by = $3 WHERE id = $1',
      [e.capitulo, JSON.stringify(secciones), CLAUDE_USER_ID]);
    return { id: e.capitulo };
  }
  if (e.tipo === 'pedido_respuesta') {
    const soporte = require('./soporteService');
    const r = await soporte.responderEquipo(Number(e.id), CLAUDE_USER_ID, e.texto, false);
    if (r?.error) return r;
    if (e.estado) {
      const c = await soporte.actualizarPedido(Number(e.id), { estado: e.estado });
      if (c?.error) return c;
    }
    return { id: Number(e.id) };
  }
  return { error: 'tipo_desconocido' };
}

async function correr() {
  const entradas = leerEntradas();
  if (!entradas.length) return;
  await pool.query(`CREATE TABLE IF NOT EXISTS claude_sync (
    clave TEXT PRIMARY KEY, aplicado_at TIMESTAMPTZ NOT NULL DEFAULT now(), resultado JSONB)`);
  for (const e of entradas) {
    if (!e?.clave || !e?.tipo) continue;
    const { rows } = await pool.query(
      'INSERT INTO claude_sync (clave) VALUES ($1) ON CONFLICT (clave) DO NOTHING RETURNING clave', [e.clave]);
    if (!rows.length) continue; // ya aplicada (o la está aplicando el otro servicio)
    let resultado;
    try {
      const r = await aplicar(e);
      resultado = r?.error ? { error: r.error }
        : e.tipo === 'cloudinary_uso' ? { ok: true, uso: r }
          : { ok: true, id: r?.tarea?.id ?? r?.id ?? r?.yaExistia ?? null };
    } catch (err) {
      resultado = { error: err.message };
    }
    if (resultado.error) console.error(`[claude-sync] ${e.clave}:`, resultado.error);
    await pool.query('UPDATE claude_sync SET resultado = $2 WHERE clave = $1', [e.clave, JSON.stringify(resultado)]);
  }
}

function programar() {
  setTimeout(() => { correr().catch((err) => console.error('[claude-sync]', err.message)); }, 30_000).unref?.();
}

module.exports = { programar, correr, aplicar };
