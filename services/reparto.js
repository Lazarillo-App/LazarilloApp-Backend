// services/reparto.js
// Reparto por mail de «Qué recomendar» (Diego 16/12/2026).
// · Un solo reparto por sucursal (negocio) para mozos, gerente y marketing: todos reciben el mismo mail.
// · Los contactos no necesitan usuario en Lazarillo; si ese mail después crea cuenta, queda unido
//   (se cruza por mail al leer: tieneUsuario).
// · Se programa por sucursal: por defecto mensual, el día 1 (Diego). Apagado hasta que alguien lo prende.
// · Sale de Lazarillo («<negocio> vía Lazarillo»), con el logo del negocio arriba.
// · El mail aclara que es automático (costos de las recetas + unidades vendidas), no una orden del dueño.
// · Sin marcas: usa la descripción del producto (propia o del POS) y, si no tiene, ingredientes acortados.
// Ver db/migrations/live/200_reparto.sql.
'use strict';

const pool = require('../config/db');
const { sendEmail } = require('../utils/mailer');
const { queRecomendar } = require('./queRecomendar');

const TZ = 'America/Argentina/Buenos_Aires';
const FRECUENCIAS = ['mensual', 'quincenal', 'semanal'];
const ROLES = ['mozos', 'gerente', 'marketing', 'otro'];
const MAX_POR_COLUMNA = 10;
const MAX_DESC = 115;

const esc = (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const emailValido = (e) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(e || '').trim());

// ── Descripciones del POS con tildes rotas («guarnici?n») ─────────────────────────────────────────
const ARREGLOS = [
  [/ci\?n\b/g, 'ción'], [/Ci\?n\b/g, 'Ción'], [/CI\?N\b/g, 'CIÓN'],
  [/compa\?/g, 'compañ'], [/a\?ad/g, 'añad'], [/ba\?ad/gi, (m) => m.replace('?', 'ñ')],
  [/jalape\?o/gi, (m) => m.replace('?', 'ñ')], [/peque\?/gi, (m) => m.replace('?', 'ñ')],
  [/pi\?a\b/gi, (m) => m.replace('?', 'ñ')], [/bu\?uelo/gi, (m) => m.replace('?', 'ñ')],
  [/alcoh\?l/gi, (m) => m.replace('?', 'ó')], [/alm\?bar/gi, (m) => m.replace('?', 'í')],
  [/anan\?/gi, (m) => m.replace('?', 'á')], [/ar\?ndano/gi, (m) => m.replace('?', 'á')],
  [/az\?car/gi, (m) => m.replace('?', 'ú')], [/caf\?/gi, (m) => m.replace('?', 'é')],
  [/car\?cter/gi, (m) => m.replace('?', 'á')], [/cl\?sic/gi, (m) => m.replace('?', 'á')],
  [/c\?tric/gi, (m) => m.replace('?', 'í')], [/cura\?ao/gi, (m) => m.replace('?', 'ç')],
  [/\bd\?as\b/gi, (m) => m.replace('?', 'í')], [/eleg\?/gi, (m) => m.replace('?', 'í')],
  [/convert\?/gi, (m) => m.replace('?', 'í')], [/cr\?eme/gi, (m) => m.replace('?', 'è')],
  [/h\?med/gi, (m) => m.replace('?', 'ú')], [/l\?grima/gi, (m) => m.replace('?', 'á')],
  [/maracuy\?/gi, (m) => m.replace('?', 'á')], [/m\?dium/gi, (m) => m.replace('?', 'é')],
  [/\bm\?s\b/gi, (m) => m.replace('?', 'á')], [/r\?cula/gi, (m) => m.replace('?', 'ú')],
  [/revolvi\?ndo/gi, (m) => m.replace('?', 'é')], [/s\?samo/gi, (m) => m.replace('?', 'é')],
  [/tomar\?/gi, (m) => m.replace('?', 'á')], [/jam\?n/gi, (m) => m.replace('?', 'ó')],
  [/lim\?n/gi, (m) => m.replace('?', 'ó')], [/medall\?n/gi, (m) => m.replace('?', 'ó')],
  [/morr\?n/gi, (m) => m.replace('?', 'ó')], [/taz\?n/gi, (m) => m.replace('?', 'ó')],
  [/tost\?n/gi, (m) => m.replace('?', 'ó')], [/coraz\?n/gi, (m) => m.replace('?', 'ó')],
  [/tibur\?n/gi, (m) => m.replace('?', 'ó')], [/copet\?n/gi, (m) => m.replace('?', 'í')],
  [/bud\?n/gi, (m) => m.replace('?', 'í')], [/qui\?n/gi, (m) => m.replace('?', 'é')],
  [/(^|\s)\?(?=\p{L})/gu, '$1¿'],
];

function arreglarTexto(s) {
  let t = String(s || '').replace(/&#13;/g, ' ').replace(/\r/g, ' ').replace(/\s+/g, ' ').trim();
  for (const [re, rep] of ARREGLOS) t = t.replace(re, rep);
  return t;
}

function acortar(s, max = MAX_DESC) {
  const t = String(s || '').trim();
  if (t.length <= max) return t;
  const corte = t.slice(0, max);
  const esp = corte.lastIndexOf(' ');
  return `${(esp > max * 0.6 ? corte.slice(0, esp) : corte).replace(/[\s,.;:–-]+$/, '')}…`;
}

// Ingrediente sin marca ni presentación (Diego: «no me gusta que los insumos tengan marca»):
// hasta dos palabras con contenido, sin números, sin lo que va después de «/» ni la palabra «porción».
// «CHEDDAR FETEADO TONADITA / MILKAUT» → «cheddar feteado»; «PAN DE HAMBURGUESA» → «pan de hamburguesa».
const CONECTORES = new Set(['de', 'del', 'con', 'a', 'al', 'en', 'la', 'el', 'y']);
function ingredienteCorto(x) {
  const palabras = String(x || '').split('/')[0].toLowerCase().replace(/[()]/g, ' ').split(/\s+/)
    .filter((w) => w && !/\d/.test(w) && !/^porci[oó]n$/.test(w));
  const out = []; let contenido = 0;
  for (const w of palabras) {
    if (CONECTORES.has(w)) { if (contenido && contenido < 2) out.push(w); continue; }
    if (contenido >= 2) break;
    out.push(w); contenido++;
  }
  while (out.length && CONECTORES.has(out[out.length - 1])) out.pop();
  return out.join(' ');
}

function textoDe(p, desc) {
  if (desc) return acortar(arreglarTexto(desc));
  const ing = [...new Set((p.ingredientes || []).map(ingredienteCorto).filter(Boolean))].slice(0, 5);
  if (!ing.length) return '';
  const t = ing.join(', ');
  return acortar(t.charAt(0).toUpperCase() + t.slice(1));
}

const fechaCorta = (iso) => {
  if (!iso) return '';
  const [y, m, d] = String(iso).slice(0, 10).split('-');
  return `${d}/${m}`;
};

// ── Fechas en Buenos Aires ────────────────────────────────────────────────────────────────────────
function hoyAR(d = new Date()) {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-CA', { timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit' })
    .formatToParts(d).filter((x) => x.type !== 'literal').map((x) => [x.type, x.value]));
  return `${p.year}-${p.month}-${p.day}`;
}

function partes(iso) {
  const [y, m, d] = iso.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  return { y, m, d, dow: dt.getUTCDay() || 7, ultimo: new Date(Date.UTC(y, m, 0)).getUTCDate() };
}

/** ¿Al reparto le toca salir en la fecha iso (AAAA-MM-DD)? */
function tocaEn(cfg, iso) {
  const { d, dow, ultimo } = partes(iso);
  const dia = Number(cfg?.dia) || 1;
  if (cfg?.frecuencia === 'semanal') return dow === Math.min(7, Math.max(1, dia));
  if (cfg?.frecuencia === 'quincenal') return d === 1 || d === 16;
  return d === Math.min(Math.max(1, dia), ultimo);
}

/** Próxima fecha de envío desde hoy (incluido si todavía no salió hoy). */
function proximoEnvio(cfg, { hoy = hoyAR(), yaSalioHoy = false } = {}) {
  if (!cfg?.activo) return null;
  let [y, m, d] = hoy.split('-').map(Number);
  for (let i = 0; i < 400; i++) {
    const dt = new Date(Date.UTC(y, m - 1, d + i));
    const iso = dt.toISOString().slice(0, 10);
    if (i === 0 && yaSalioHoy) continue;
    if (tocaEn(cfg, iso)) return iso;
  }
  return null;
}

// ── Lectura ───────────────────────────────────────────────────────────────────────────────────────
async function configDe(businessId, db = pool) {
  const { rows } = await db.query('SELECT activo, frecuencia, dia, updated_at FROM reparto_config WHERE business_id = $1', [businessId]);
  return rows[0] || { activo: false, frecuencia: 'mensual', dia: 1, updated_at: null };
}

async function contactosDe(businessId, db = pool) {
  const { rows } = await db.query(
    `SELECT c.id, c.nombre, c.email, c.rol, c.activo, c.created_at,
            EXISTS (SELECT 1 FROM app_users u WHERE lower(u.email) = lower(c.email)) AS tiene_usuario
       FROM reparto_contactos c WHERE c.business_id = $1 ORDER BY c.created_at, c.id`, [businessId]);
  return rows.map((r) => ({ id: r.id, nombre: r.nombre, email: r.email, rol: r.rol, activo: r.activo, tieneUsuario: r.tiene_usuario }));
}

async function estado(businessId) {
  const biz = Number(businessId);
  const [config, contactos, envios] = await Promise.all([
    configDe(biz), contactosDe(biz),
    pool.query(`SELECT id, enviado_at, prueba, destinatarios, ok, fallidos, detalle FROM reparto_envios
                 WHERE business_id = $1 ORDER BY enviado_at DESC LIMIT 6`, [biz]).then((r) => r.rows),
  ]);
  const hoy = hoyAR();
  const yaSalioHoy = envios.some((e) => !e.prueba && hoyAR(new Date(e.enviado_at)) === hoy);
  return { config, contactos, envios, proximo: proximoEnvio(config, { hoy, yaSalioHoy }) };
}

// ── Escritura ─────────────────────────────────────────────────────────────────────────────────────
async function guardarConfig(businessId, { activo, frecuencia, dia }, userId) {
  const f = FRECUENCIAS.includes(frecuencia) ? frecuencia : 'mensual';
  const max = f === 'semanal' ? 7 : 28;
  const dd = Math.min(max, Math.max(1, Number(dia) || 1));
  const antes = await configDe(businessId);
  const { rows } = await pool.query(
    `INSERT INTO reparto_config (business_id, activo, frecuencia, dia, updated_by, updated_at)
     VALUES ($1, $2, $3, $4, $5, NOW())
     ON CONFLICT (business_id) DO UPDATE SET activo = EXCLUDED.activo, frecuencia = EXCLUDED.frecuencia,
       dia = EXCLUDED.dia, updated_by = EXCLUDED.updated_by, updated_at = NOW()
     RETURNING activo, frecuencia, dia, updated_at`,
    [businessId, !!activo, f, dd, userId || null]);
  return { antes, despues: rows[0] };
}

function validarContacto({ nombre, email, rol }) {
  const e = String(email || '').trim();
  if (!emailValido(e)) return { error: 'email_invalido' };
  return { nombre: String(nombre || '').trim().slice(0, 80) || null, email: e.toLowerCase(), rol: ROLES.includes(rol) ? rol : null };
}

async function agregarContacto(businessId, datos, userId) {
  const v = validarContacto(datos);
  if (v.error) return v;
  try {
    const { rows } = await pool.query(
      `INSERT INTO reparto_contactos (business_id, nombre, email, rol, created_by) VALUES ($1, $2, $3, $4, $5) RETURNING id`,
      [businessId, v.nombre, v.email, v.rol, userId || null]);
    return { id: rows[0].id, ...v };
  } catch (e) {
    if (e.code === '23505') return { error: 'email_repetido' };
    throw e;
  }
}

async function editarContacto(businessId, id, datos) {
  const { rows: [antes] } = await pool.query('SELECT * FROM reparto_contactos WHERE id = $1 AND business_id = $2', [id, businessId]);
  if (!antes) return { error: 'no_encontrado' };
  const v = validarContacto({ nombre: datos.nombre ?? antes.nombre, email: datos.email ?? antes.email, rol: datos.rol ?? antes.rol });
  if (v.error) return v;
  const activo = datos.activo == null ? antes.activo : !!datos.activo;
  try {
    await pool.query('UPDATE reparto_contactos SET nombre = $3, email = $4, rol = $5, activo = $6 WHERE id = $1 AND business_id = $2',
      [id, businessId, v.nombre, v.email, v.rol, activo]);
  } catch (e) {
    if (e.code === '23505') return { error: 'email_repetido' };
    throw e;
  }
  return { antes, despues: { ...v, activo } };
}

async function borrarContacto(businessId, id) {
  const { rows } = await pool.query('DELETE FROM reparto_contactos WHERE id = $1 AND business_id = $2 RETURNING nombre, email', [id, businessId]);
  return rows[0] || null;
}

// ── El mail ───────────────────────────────────────────────────────────────────────────────────────
/** «H. DOBLE CHESSE BACON» → «H. doble chesse bacon» (los nombres del POS vienen en mayúsculas). */
function nombreLindo(n) {
  const t = String(n || '').trim();
  if (!t || t !== t.toUpperCase()) return t;
  const l = t.toLowerCase();
  return l.charAt(0).toUpperCase() + l.slice(1);
}

function columna(platos, descs) {
  if (!platos.length) return '<div style="padding:7px 0;border-top:1px solid #eef1f5;font-size:12px;color:#8a93a3">—</div>';
  return platos.map((p) => {
    const t = textoDe(p, descs.get(p.articleId));
    return `<div style="padding:7px 0;border-top:1px solid #eef1f5"><div style="font-weight:700;color:#15213E;font-size:13.5px">${esc(nombreLindo(p.nombre))}</div>`
      + (t ? `<div style="font-size:12px;color:#5b6577;line-height:1.4;margin-top:1px">${esc(t)}</div>` : '') + '</div>';
  }).join('');
}

const CABEZA_GRUPOS = '<table width="100%" cellpadding="0" cellspacing="0" style="margin:6px 0 2px"><tr>'
  + '<td width="50%" style="padding:6px 10px;background:#E7F6EF;border-radius:8px 0 0 8px"><b style="color:#1a9c6e;font:700 13px Sora,Arial">Estrellas</b> <span style="font-size:11px;color:#3f6d5d">· se piden y dejan</span></td>'
  + '<td width="50%" style="padding:6px 10px;background:#EAF6FC;border-radius:0 8px 8px 0"><b style="color:#2492C8;font:700 13px Sora,Arial">Recomendá</b> <span style="font-size:11px;color:#3d6b85">· dejan mucho, se piden poco</span></td></tr></table>';

/** Arma el mail del negocio. Devuelve { asunto, html, secciones, platos } (secciones 0 = nada para mandar). */
async function armarMail(businessId, { prueba = false } = {}) {
  const biz = Number(businessId);
  const { rows: [b] } = await pool.query(
    `SELECT name, props->'branding'->>'logo_url' AS logo, props->'contact'->>'email' AS email FROM app_businesses WHERE id = $1`, [biz]);
  const nombre = (b?.name || 'Tu negocio').trim();
  const qr = await queRecomendar(biz, { staff: true });
  const ids = qr.rubros.flatMap((r) => r.platos.map((p) => p.articleId));
  const descs = new Map();
  if (ids.length) {
    const { rows } = await pool.query(
      `SELECT articulo_id, NULLIF(TRIM(descripcion), '') AS propia, COALESCE(NULLIF(TRIM(descripcion), ''), NULLIF(TRIM(raw->>'descripc'), '')) AS d
         FROM maxi_articles WHERE business_id = $1 AND articulo_id = ANY($2::int[])`, [biz, ids]);
    for (const r of rows) if (r.d) descs.set(Number(r.articulo_id), r.d);
    // La del POS que guarda el sync perdió los acentos: si el negocio tiene réplica, manda la de la réplica
    // (igual que la ficha del artículo). La propia de Lazarillo gana siempre.
    try {
      const schema = require('./maxiPdvMap').schemaDeNegocio(biz);
      if (schema && /^[a-z0-9_]+$/.test(schema)) {
        const propias = new Set(rows.filter((r) => r.propia).map((r) => Number(r.articulo_id)));
        const { rows: rep } = await pool.query(
          `SELECT TRIM(codigo::text) AS c, TRIM(descripcion::text) AS d FROM "${schema}".m6_listado_de_articulos
            WHERE TRIM(codigo::text) = ANY($1::text[]) AND NULLIF(TRIM(descripcion::text), '') IS NOT NULL`, [ids.map(String)]);
        for (const r of rep) if (!propias.has(Number(r.c))) descs.set(Number(r.c), r.d);
      }
    } catch (_) { /* sin réplica: queda la del sync */ }
  }
  let secciones = 0; let platos = 0;
  // Solo los rubros que se recomiendan (staff:true ya los filtra) y hasta el tope de cada uno.
  const cuerpo = qr.rubros.filter((r) => r.activo !== false).map((r) => {
    const tope = Number(r.tope) || MAX_POR_COLUMNA;
    const est = r.platos.filter((p) => p.cuadrante === 'estrella').slice(0, tope);
    const rec = r.platos.filter((p) => p.cuadrante === 'empujar').slice(0, Number(r.topeRec) || tope);
    if (!est.length && !rec.length) return '';
    secciones++; platos += est.length + rec.length;
    return `<div style="margin:16px 0 2px;font:700 14px Sora,Arial;color:#15213E">${esc(r.titulo || r.nombre)}</div>${CABEZA_GRUPOS}`
      + '<table width="100%" cellpadding="0" cellspacing="0" style="border-collapse:collapse"><tr>'
      + `<td width="50%" valign="top" style="padding-right:10px">${columna(est, descs)}</td>`
      + `<td width="50%" valign="top" style="padding-left:10px">${columna(rec, descs)}</td></tr></table>`;
  }).join('');
  const logo = b?.logo && /^https:\/\//.test(b.logo)
    ? `<td width="52" style="padding-right:12px"><img src="${esc(b.logo)}" alt="${esc(nombre)}" width="44" height="44" style="display:block;width:44px;height:44px;border-radius:10px;background:#fff;object-fit:contain"></td>`
    : '';
  const periodo = qr.desde && qr.hasta ? `Ventas del ${fechaCorta(qr.desde)} al ${fechaCorta(qr.hasta)}` : 'Últimos 30 días';
  const html = '<!DOCTYPE html><html><body style="margin:0;background:#F2F4F8;font-family:Archivo,Arial,sans-serif">'
    + '<div style="max-width:640px;margin:24px auto;background:#fff;border-radius:12px;overflow:hidden;border:1px solid #e3e7ee">'
    + `<table width="100%" cellpadding="0" cellspacing="0" style="background:#15213E"><tr><td style="padding:14px 22px"><table cellpadding="0" cellspacing="0"><tr>${logo}`
    + `<td style="color:#fff;font:700 15px Sora,Arial">${esc(nombre)}<div style="font-weight:400;color:#9fb0c8;font-size:12px">vía Lazarillo</div></td></tr></table></td></tr></table>`
    + '<div style="padding:18px 22px">'
    + '<div style="font:700 20px Sora,Arial;color:#15213E">Qué mostrar y ofrecer</div>'
    + `<div style="font-size:13px;color:#5b6577;margin:4px 0 8px">${esc(nombre)} · ${esc(periodo)}</div>`
    + '<div style="font-size:12px;background:#F6F8FB;border:1px solid #e3e7ee;color:#5b6577;border-radius:8px;padding:8px 10px;line-height:1.5">'
    + 'Este mail es <b>automático</b>: lo arma Lazarillo con las <b>unidades vendidas</b> y el <b>costo de las recetas</b> de cada plato. Es una sugerencia basada en los números, no una orden.</div>'
    + (cuerpo || '<div style="margin:18px 0;font-size:13px;color:#5b6577">Todavía no hay ventas y recetas suficientes para sugerir platos. Cuando las haya, este mail sale solo.</div>')
    + `<div style="margin-top:18px;font-size:11.5px;color:#8a93a3;line-height:1.5">${prueba ? '<b>Mail de prueba.</b> ' : ''}`
    + 'Lo recibís porque estás en el reparto de esta sucursal en Lazarillo. Para dejar de recibirlo, avisale a quien administra el negocio.</div>'
    + '</div></div></body></html>';
  const asunto = `${prueba ? '[Prueba] ' : ''}${nombre} · Qué mostrar y ofrecer`;
  return { asunto, html, secciones, platos, replyTo: emailValido(b?.email) ? b.email : null, nombre };
}

function remitente(nombre) {
  const from = process.env.SMTP_FROM || 'Lazarillo <noreply@lazarillo.app>';
  const m = from.match(/<([^>]+)>/);
  const dir = m ? m[1] : from.trim();
  const limpio = String(nombre || '').replace(/["<>]/g, '').trim();
  return limpio ? `"${limpio} vía Lazarillo" <${dir}>` : from;
}

/**
 * Manda el reparto. prueba: solo al contacto indicado (o a todos los activos) con la marca [Prueba].
 * Cada contacto recibe su propio mail (nadie ve los mails de los demás). Queda en reparto_envios.
 */
async function enviar(businessId, { contactoId = null, prueba = false, userId = null } = {}) {
  const biz = Number(businessId);
  let contactos = (await contactosDe(biz)).filter((c) => c.activo);
  if (contactoId) contactos = (await contactosDe(biz)).filter((c) => c.id === Number(contactoId));
  if (!contactos.length) return { ok: false, error: 'sin_contactos' };
  const mail = await armarMail(biz, { prueba });
  if (!prueba && !mail.secciones) return { ok: false, error: 'sin_platos' };
  let ok = 0; const fallidos = [];
  for (const c of contactos) {
    const r = await sendEmail(c.email, mail.asunto, mail.html, { from: remitente(mail.nombre), ...(mail.replyTo ? { replyTo: mail.replyTo } : {}) });
    if (r?.accepted?.length && !r.error) ok++; else fallidos.push(c.email);
  }
  await pool.query(
    `INSERT INTO reparto_envios (business_id, prueba, destinatarios, ok, fallidos, detalle, user_id) VALUES ($1, $2, $3, $4, $5, $6, $7)`,
    [biz, !!prueba, contactos.map((c) => c.email), ok, fallidos.length, fallidos.length ? `No salió a: ${fallidos.join(', ')}` : null, userId]);
  return { ok: ok > 0, enviados: ok, fallidos, platos: mail.platos };
}

/** Corrida del reloj: una vez por día, manda los repartos a los que les toca hoy y todavía no salieron. */
async function corridaDiaria() {
  const hoy = hoyAR();
  const { rows } = await pool.query(
    `SELECT c.business_id, c.activo, c.frecuencia, c.dia,
            EXISTS (SELECT 1 FROM reparto_envios e WHERE e.business_id = c.business_id AND NOT e.prueba
                       AND (e.enviado_at AT TIME ZONE '${TZ}')::date = $1::date) AS salio
       FROM reparto_config c WHERE c.activo`, [hoy]);
  let mandados = 0;
  for (const r of rows) {
    if (r.salio || !tocaEn(r, hoy)) continue;
    try {
      const res = await enviar(r.business_id, {});
      if (res.ok) mandados++;
      else console.log(`[reparto] negocio ${r.business_id}: no salió (${res.error || 'sin envíos'})`);
    } catch (e) {
      console.error(`[reparto] negocio ${r.business_id}:`, e.message);
    }
  }
  console.log(`[reparto] ${hoy}: ${mandados} reparto(s) enviados de ${rows.length} activo(s)`);
  return { hoy, activos: rows.length, mandados };
}

module.exports = {
  estado, guardarConfig, agregarContacto, editarContacto, borrarContacto, armarMail, enviar, corridaDiaria,
  tocaEn, proximoEnvio, nombreLindo, arreglarTexto, textoDe, ingredienteCorto, hoyAR, FRECUENCIAS, ROLES,
};
