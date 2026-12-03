// services/mantenimiento.js — Operación › Mantenimiento (usuaria 21/11/2026, etapa 3 de Producción).
// Ver db/migrations/live/164_mantenimiento.sql y 171_mantenimiento_historial.sql.
//
// Quién hace qué (mismas reglas que Producción):
//   · Equipos y planes preventivos: jefe de cocina / dueño / admin.
//   · Ver la ficha y el historial del equipo: jefe de cocina / dueño / admin (el cocinero NO entra: 403).
//   · Hacer una orden: su responsable, cualquiera si no tiene, o jefe / dueño / admin.
//   · Reportar una falla y cargar registros (aceite, limpieza, temperatura, estado): cualquiera del equipo de cocina.
//   · Precio del equipo, costo de las órdenes y resumen de gasto: SOLO dueño / admin (jefe y cocinero no ven plata).
// Las órdenes preventivas se generan solas cuando falta una semana o menos para la fecha del plan.
'use strict';

const pool = require('../config/db');
const { _ctx, contexto: contextoProduccion } = require('./produccion');
const { sqlEsJefe } = require('./auth/permisos');
const { avisarAbm, avisarAlEquipoSinEsperar, createSyncNotification } = require('./notificationService');

const { contextoDe, fallar, exigir, fechaISO, sumarDias } = _ctx;
const num = (v) => { if (v === '' || v == null) return null; const n = Number(String(v).replace(',', '.')); return Number.isFinite(n) ? n : null; };
const texto = (v, max = 200) => { const s = String(v ?? '').trim().slice(0, max); return s || null; };
const isoDe = (d) => (d instanceof Date ? d.toISOString() : String(d ?? '')).slice(0, 10) || null;
const hoyAR = () => new Date(Date.now() - 3 * 3600 * 1000).toISOString().slice(0, 10);
const nombreUsuario = (a) => `COALESCE(NULLIF(${a}.display_name, ''), NULLIF(${a}.name, ''), split_part(${a}.email, '@', 1))`;
const urlCloudinary = (v) => {
  const s = texto(v, 600);
  if (!s) return null;
  if (!/^https:\/\/res\.cloudinary\.com\//i.test(s)) fallar(400, 'foto_invalida', 'La foto debe subirse primero');
  return s;
};

const RUBROS = ['heladera', 'freidora', 'horno', 'maquina', 'otro'];
const RUBRO_LABEL = { heladera: 'Heladera / cámara', freidora: 'Freidora', horno: 'Horno / cocina', maquina: 'Máquina', otro: 'Otro' };
const ESTADO_LABEL = { activo: 'Activo', en_reparacion: 'En reparación', baja: 'De baja' };
const UNIDADES = ['dias', 'semanas', 'meses', 'anios']; // años: Tareas Operativas de Diego (01/12/2026)
const TIPOS_REGISTRO = {
  aceite_filtrado: 'Filtrado de aceite', aceite_cambio: 'Cambio de aceite', aceite_carga: 'Carga de aceite',
  limpieza: 'Limpieza', temperatura: 'Temperatura', estado: 'Estado / observación', otro: 'Otro',
};

// ── Puros (tests en mantenimiento.test.js) ───────────────────────────────────────────────────
/**
 * Próxima fecha: desde + N unidades y, si hay días permitidos, el primero que caiga en uno.
 * Con meses o años (método de Tareas Operativas, 01/12/2026): `semanaMes` (1–5) = en esa semana del mes
 * (la semana arranca el domingo), el primer día permitido; `mesAnio` (1–12) = con años, en ese mes.
 */
function siguienteFecha(desde, cadaN, unidad, diasSemana, semanaMes = null, mesAnio = null) {
  const n = Math.max(1, Number(cadaN) || 1);
  const d = new Date(`${desde}T12:00:00Z`);
  const sem = Number(semanaMes) >= 1 && Number(semanaMes) <= 5 ? Number(semanaMes) : null;
  const mes = unidad === 'anios' && Number(mesAnio) >= 1 && Number(mesAnio) <= 12 ? Number(mesAnio) : null;
  if ((unidad === 'meses' || unidad === 'anios') && (sem || mes)) {
    const y = d.getUTCFullYear() + (unidad === 'anios' ? n : 0);
    const m = unidad === 'anios' ? (mes ? mes - 1 : d.getUTCMonth()) : d.getUTCMonth() + n;
    const primero = new Date(Date.UTC(y, m, 1));
    if (!sem) {
      const ult = new Date(Date.UTC(primero.getUTCFullYear(), primero.getUTCMonth() + 1, 0)).getUTCDate();
      primero.setUTCDate(Math.min(d.getUTCDate(), ult));
      return ajustarDia(primero.toISOString().slice(0, 10), diasSemana);
    }
    return enSemanaDelMes(primero, sem, diasSemana);
  }
  if (unidad === 'dias') d.setUTCDate(d.getUTCDate() + n);
  else if (unidad === 'semanas') d.setUTCDate(d.getUTCDate() + 7 * n);
  else {
    const meses = unidad === 'anios' ? 12 * n : n;
    const dia = d.getUTCDate();
    d.setUTCDate(1); d.setUTCMonth(d.getUTCMonth() + meses);
    const ultimo = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0)).getUTCDate();
    d.setUTCDate(Math.min(dia, ultimo)); // 31/01 + 1 mes = 28/02
  }
  return ajustarDia(d.toISOString().slice(0, 10), diasSemana);
}
/** Primer día permitido de la semana N del mes (la 1ª va hasta el primer sábado). Si no existe, el último permitido del mes. */
function enSemanaDelMes(primero, semana, diasSemana) {
  const ok = Array.isArray(diasSemana) && diasSemana.length && diasSemana.length < 7 ? diasSemana.map(Number) : [0, 1, 2, 3, 4, 5, 6];
  const mes = primero.getUTCMonth();
  let nro = 1;
  let ultimoOk = null;
  for (const f = new Date(primero); f.getUTCMonth() === mes; f.setUTCDate(f.getUTCDate() + 1)) {
    if (f.getUTCDay() === 0 && f.getUTCDate() > 1) nro += 1;
    if (!ok.includes(f.getUTCDay())) continue;
    ultimoOk = f.toISOString().slice(0, 10);
    if (nro === semana) return ultimoOk;
  }
  return ultimoOk || primero.toISOString().slice(0, 10);
}
/** Corre la fecha hacia adelante hasta un día permitido (0 = domingo … 6 = sábado). */
function ajustarDia(iso, diasSemana) {
  const ok = Array.isArray(diasSemana) ? diasSemana.map(Number).filter((x) => x >= 0 && x <= 6) : [];
  if (!ok.length || ok.length === 7) return iso;
  let f = iso;
  for (let i = 0; i < 7; i++) {
    if (ok.includes(new Date(`${f}T12:00:00Z`).getUTCDay())) return f;
    f = sumarDias(f, 1);
  }
  return iso;
}
const MESES_TXT = ['enero', 'febrero', 'marzo', 'abril', 'mayo', 'junio', 'julio', 'agosto', 'septiembre', 'octubre', 'noviembre', 'diciembre'];
/** «Cada mes · 4.ª semana», «Cada año · en octubre». */
const textoFrecuenciaPlan = (p) => {
  let t = textoFrecuencia(p.cada_n, p.unidad);
  if ((p.unidad === 'meses' || p.unidad === 'anios') && p.semana_mes) t += ` · ${p.semana_mes}.ª semana`;
  if (p.unidad === 'anios' && p.mes_anio) t += ` · en ${MESES_TXT[p.mes_anio - 1]}`;
  return t;
};
const textoFrecuencia = (n, u) => (Number(n) === 1
  ? { dias: 'Todos los días', semanas: 'Cada semana', meses: 'Cada mes', anios: 'Cada año' }[u]
  : `Cada ${n} ${u === 'anios' ? 'años' : u}`);

/** Puro: compara antes y después de un equipo y devuelve lista de cambios [{ campo, label, antes, despues }].
 *  El campo `precio` se marca con `esPlata: true` para ocultarlo a quien no es dueño/admin. */
function cambiosEquipo(antes, despues, { incluirPrecio = true } = {}) {
  if (!antes || !despues) return [];
  const campos = [
    ['nombre', 'Nombre', (x) => x.nombre],
    ['alias', 'Alias', (x) => x.alias],
    ['categoria', 'Rubro', (x) => x.categoria],
    ['rubro', 'Tipo', (x) => RUBRO_LABEL[x.rubro] || x.rubro],
    ['estado', 'Estado', (x) => ESTADO_LABEL[x.estado] || x.estado],
    ['marca', 'Marca', (x) => x.marca],
    ['modelo', 'Modelo', (x) => x.modelo],
    ['ubicacion', 'Ubicación', (x) => x.ubicacion],
    ['sector', 'Área', (x) => x.sector],
    ['responsable', 'Responsable', (x) => x.responsable],
    ['proveedor', 'Proveedor / service', (x) => x.proveedor],
    ['codigo', 'Código interno', (x) => x.codigo],
    ['fecha_compra', 'Fecha de compra', (x) => isoDe(x.fecha_compra)],
    ['fecha_instalacion', 'Instalación', (x) => isoDe(x.fecha_instalacion)],
    ['fecha_baja', 'Fecha de baja', (x) => isoDe(x.fecha_baja)],
    ['notas', 'Notas', (x) => x.notas],
  ];
  if (incluirPrecio) campos.push(['precio', 'Precio de compra', (x) => (num(x.precio) != null ? String(num(x.precio)) : null), true]);
  const out = [];
  for (const [campo, label, leer, esPlata] of campos) {
    const a = String(leer(antes) ?? '').trim() || null;
    const b = String(leer(despues) ?? '').trim() || null;
    if (a !== b) out.push({ campo, label, antes: a, despues: b, ...(esPlata ? { esPlata: true } : {}) });
  }
  return out;
}

/** Puro: resumen de gasto del equipo (solo dueño/admin: c.gestor). */
function calcularResumenGasto(equipo, ordenes, ahora = new Date()) {
  const compra = Math.max(0, Number(num(equipo?.precio)) || 0);
  const hace12m = new Date(ahora.getTime() - 365 * 24 * 3600 * 1000);
  let arreglosTotal = 0;
  let arreglos12m = 0;
  let cantConCosto = 0;
  for (const o of ordenes || []) {
    if (o.estado !== 'hecha') continue;
    const c = Number(num(o.costo)) || 0;
    if (c <= 0) continue;
    arreglosTotal += c;
    cantConCosto += 1;
    const f = o.hecha_at ? new Date(o.hecha_at) : (o.fecha ? new Date(`${isoDe(o.fecha)}T12:00:00Z`) : null);
    if (f && !Number.isNaN(f.getTime()) && f >= hace12m) arreglos12m += c;
  }
  let compra12m = 0;
  if (compra > 0 && equipo?.fecha_compra) {
    const fc = new Date(`${isoDe(equipo.fecha_compra)}T12:00:00Z`);
    if (!Number.isNaN(fc.getTime()) && fc >= hace12m) compra12m = compra;
  }
  return {
    precio_compra: compra,
    arreglos_total: Math.round(arreglosTotal * 100) / 100,
    total_gastado: Math.round((compra + arreglosTotal) * 100) / 100,
    ultimos_12_meses: Math.round((arreglos12m + compra12m) * 100) / 100,
    arreglos_12_meses: Math.round(arreglos12m * 100) / 100,
    ordenes_con_costo: cantConCosto,
  };
}

/** Puro: filtra un evento de historial según el rol (jefe no ve cambios de precio). */
function formatoEvento(r, c) {
  const det = r.detalle && typeof r.detalle === 'object' ? { ...r.detalle } : {};
  if (!c?.gestor) {
    delete det.precio;
    delete det.costo;
    if (Array.isArray(det.cambios)) {
      det.cambios = det.cambios.filter((x) => !x.esPlata && x.campo !== 'precio' && x.campo !== 'costo');
      if (!det.cambios.length && r.tipo === 'equipo_edit') return null;
    }
  }
  return {
    id: Number(r.id),
    equipo_id: Number(r.equipo_id),
    tipo: r.tipo,
    detalle: det,
    usuario: r.usuario || 'Equipo',
    user_id: r.user_id ? Number(r.user_id) : null,
    created_at: r.created_at,
  };
}

async function registrarEvento( { bizId, equipoId, uid, tipo, detalle = {} }, db = pool) {
  if (!bizId || !equipoId || !tipo) return;
  await db.query(
    `INSERT INTO mant_eventos (business_id, equipo_id, tipo, detalle, user_id) VALUES ($1, $2, $3, $4::jsonb, $5)`,
    [bizId, equipoId, tipo, JSON.stringify(detalle || {}), uid || null]
  ).catch((e) => console.warn('[mant_eventos]', tipo, e?.message));
}

// ── Contexto ─────────────────────────────────────────────────────────────────────────────────
async function contexto(req) {
  const base = await contextoProduccion(req);
  const bizId = Number(req.params.businessId);
  const { rows: puestos } = await pool.query(
    `SELECT cr.id, cr.nombre FROM app_custom_roles cr
      WHERE cr.deleted_at IS NULL AND cr.base_role = 'staff' AND NOT cr.es_staff_base
        AND (cr.business_id = $1 OR cr.organization_id = (SELECT organization_id FROM app_businesses WHERE id = $1))
      ORDER BY cr.nombre`, [bizId]).catch(() => ({ rows: [] }));
  const { rows: cats } = await pool.query(
    `SELECT DISTINCT categoria FROM mant_equipos WHERE business_id = $1 AND deleted_at IS NULL AND COALESCE(categoria, '') <> '' ORDER BY categoria`, [bizId]);
  return {
    ...base, rubros: RUBROS, tipos_registro: TIPOS_REGISTRO, gestor: req.businessRole === 'owner' || req.businessRole === 'admin',
    puestos: puestos.map((x) => ({ id: Number(x.id), nombre: x.nombre })),
    categorias: cats.map((x) => x.categoria),
    mi_puesto_id: await puestoDe(Number(req.user?.id), bizId),
  };
}
/** Puesto (subrol de Staff) de la persona en el negocio, o null. */
async function puestoDe(uid, bizId) {
  if (!uid || !bizId) return null;
  const { rows } = await pool.query(
    `SELECT ua.custom_role_id FROM user_assignments ua
      WHERE ua.user_id = $1 AND ua.revoked_at IS NULL AND ua.role = 'staff' AND ua.custom_role_id IS NOT NULL
        AND ((ua.scope_type = 'business' AND ua.scope_id = $2)
          OR (ua.scope_type = 'organization' AND ua.scope_id = (SELECT organization_id FROM app_businesses WHERE id = $2)))
      ORDER BY (ua.scope_type = 'business') DESC LIMIT 1`, [uid, bizId]).catch(() => ({ rows: [] }));
  return rows[0] ? Number(rows[0].custom_role_id) : null;
}

/**
 * Vencimiento automático (método de Tareas Operativas, 01/12/2026): una preventiva pendiente cuya fecha del
 * ciclo SIGUIENTE ya llegó no se hizo a tiempo → queda «vencida» (nota «Vencimiento automático»), cada ciclo
 * salteado deja su vencida, y queda pendiente la del ciclo actual. Así no se acumulan órdenes viejas.
 */
async function vencerAtrasadas(bizId) {
  const hoy = hoyAR();
  const { rows } = await pool.query(
    `SELECT o.id, o.fecha, o.equipo_id, o.plan_id, o.titulo, o.descripcion, o.responsable_user_id, o.responsable_puesto_id,
            p.cada_n, p.unidad, p.dias_semana, p.semana_mes, p.mes_anio
       FROM mant_ordenes o JOIN mant_planes p ON p.id = o.plan_id AND p.activo AND p.deleted_at IS NULL
       JOIN mant_equipos e ON e.id = o.equipo_id AND e.deleted_at IS NULL AND e.estado <> 'baja'
      WHERE o.business_id = $1 AND o.estado = 'pendiente' AND o.tipo = 'preventivo' AND o.fecha < $2::date`, [bizId, hoy]);
  for (const o of rows) {
    const sig = (f) => siguienteFecha(f, o.cada_n, o.unidad, o.dias_semana, o.semana_mes, o.mes_anio);
    let d = isoDe(o.fecha);
    let prox = sig(d);
    if (prox > hoy) continue; // todavía está dentro de su ciclo: queda atrasada, no vencida
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query(
        `UPDATE mant_ordenes SET estado = 'vencida', nota = 'Vencimiento automático', updated_at = NOW() WHERE id = $1 AND estado = 'pendiente'`, [o.id]);
      d = prox;
      for (let i = 0; i < 120 && (prox = sig(d)) <= hoy; i++) {
        await client.query(
          `INSERT INTO mant_ordenes (business_id, equipo_id, plan_id, tipo, titulo, descripcion, fecha, responsable_user_id, responsable_puesto_id, estado, nota)
           VALUES ($1, $2, $3, 'preventivo', $4, $5, $6, $7, $8, 'vencida', 'Vencimiento automático')`,
          [bizId, o.equipo_id, o.plan_id, o.titulo, o.descripcion, d, o.responsable_user_id, o.responsable_puesto_id]);
        d = prox;
      }
      await client.query(
        `INSERT INTO mant_ordenes (business_id, equipo_id, plan_id, tipo, titulo, descripcion, fecha, responsable_user_id, responsable_puesto_id)
         VALUES ($1, $2, $3, 'preventivo', $4, $5, $6, $7, $8)`,
        [bizId, o.equipo_id, o.plan_id, o.titulo, o.descripcion, d, o.responsable_user_id, o.responsable_puesto_id]);
      await client.query('UPDATE mant_planes SET proxima = $2 WHERE id = $1', [o.plan_id, d]);
      await client.query('COMMIT');
    } catch (e) {
      await client.query('ROLLBACK').catch(() => {});
      console.error('[mantenimiento] vencer', o.id, e.message);
    } finally {
      client.release();
    }
  }
}

/** Las órdenes preventivas de los planes que vencen en los próximos 7 días (si no hay una abierta). */
async function generarOrdenes(bizId) {
  await vencerAtrasadas(bizId);
  await pool.query(
    `INSERT INTO mant_ordenes (business_id, equipo_id, plan_id, tipo, titulo, descripcion, fecha, responsable_user_id, responsable_puesto_id)
     SELECT p.business_id, p.equipo_id, p.id, 'preventivo', p.nombre, p.descripcion, p.proxima,
            CASE WHEN p.responsable_puesto_id IS NOT NULL THEN p.responsable_user_id ELSE COALESCE(p.responsable_user_id, e.responsable_user_id) END,
            p.responsable_puesto_id
       FROM mant_planes p JOIN mant_equipos e ON e.id = p.equipo_id AND e.deleted_at IS NULL AND e.estado <> 'baja'
      WHERE p.business_id = $1 AND p.activo AND p.deleted_at IS NULL AND p.proxima <= $2::date + 7
        AND NOT EXISTS (SELECT 1 FROM mant_ordenes o WHERE o.plan_id = p.id AND o.estado = 'pendiente')
        AND NOT EXISTS (SELECT 1 FROM mant_ordenes o WHERE o.plan_id = p.id AND o.fecha = p.proxima)`, [bizId, hoyAR()]);
}

// ── Equipos ──────────────────────────────────────────────────────────────────────────────────
async function listarEquipos(req) {
  const c = await contextoDe(req);
  await generarOrdenes(c.bizId);
  const { rows } = await pool.query(
    `SELECT e.*, s.nombre AS sector, ${nombreUsuario('u')} AS responsable,
            (SELECT COUNT(*) FROM mant_ordenes o WHERE o.equipo_id = e.id AND o.estado = 'pendiente')::int AS abiertas,
            (SELECT COUNT(*) FROM mant_ordenes o WHERE o.equipo_id = e.id AND o.estado = 'pendiente' AND o.tipo = 'correctivo')::int AS fallas,
            (SELECT MIN(o.fecha) FROM mant_ordenes o WHERE o.equipo_id = e.id AND o.estado = 'pendiente') AS proxima,
            (SELECT MAX(o.hecha_at) FROM mant_ordenes o WHERE o.equipo_id = e.id AND o.estado = 'hecha') AS ultima,
            (SELECT COUNT(*) FROM mant_planes p WHERE p.equipo_id = e.id AND p.deleted_at IS NULL AND p.activo)::int AS planes,
            (SELECT MAX(r.created_at) FROM mant_registros r WHERE r.equipo_id = e.id AND r.deleted_at IS NULL AND r.tipo = 'limpieza') AS ultima_limpieza
       FROM mant_equipos e LEFT JOIN sectores s ON s.id = e.sector_id LEFT JOIN app_users u ON u.id = e.responsable_user_id
      WHERE e.business_id = $1 AND e.branch_id IS NOT DISTINCT FROM $2::bigint AND e.deleted_at IS NULL
      ORDER BY (e.estado = 'baja'), e.rubro, e.nombre`, [c.bizId, c.suc]);
  return { equipos: rows.map((r) => formatoEquipo(r, c)) };
}
function formatoEquipo(r, c) {
  const out = {
    id: Number(r.id), nombre: r.nombre, alias: r.alias || null, categoria: r.categoria || null, rubro: r.rubro, marca: r.marca, modelo: r.modelo, proveedor: r.proveedor, codigo: r.codigo,
    ubicacion: r.ubicacion, sector_id: r.sector_id, sector: r.sector, responsable_user_id: r.responsable_user_id ? Number(r.responsable_user_id) : null,
    responsable: r.responsable, fecha_compra: isoDe(r.fecha_compra), fecha_instalacion: isoDe(r.fecha_instalacion),
    estado: r.estado, fecha_baja: isoDe(r.fecha_baja), notas: r.notas,
    abiertas: r.abiertas ?? 0, fallas: r.fallas ?? 0, proxima: isoDe(r.proxima), ultima: r.ultima || null, planes: r.planes ?? 0,
    ultima_limpieza: r.ultima_limpieza || null, foto_url: r.foto_url || null,
  };
  if (c.gestor) out.precio = num(r.precio);
  return out;
}

async function leerEquipoConNombres(id, bizId) {
  const { rows } = await pool.query(
    `SELECT e.*, s.nombre AS sector, ${nombreUsuario('u')} AS responsable
       FROM mant_equipos e LEFT JOIN sectores s ON s.id = e.sector_id LEFT JOIN app_users u ON u.id = e.responsable_user_id
      WHERE e.id = $1 AND e.business_id = $2 AND e.deleted_at IS NULL`, [id, bizId]);
  return rows[0] || null;
}

async function guardarEquipo(req) {
  const c = await contextoDe(req); exigir(c.planifica);
  const b = req.body || {};
  const nombre = texto(b.nombre, 100);
  if (!nombre) fallar(400, 'nombre_requerido', 'Poné el nombre del equipo');
  const rubro = RUBROS.includes(b.rubro) ? b.rubro : 'otro';
  const estado = ['activo', 'en_reparacion', 'baja'].includes(b.estado) ? b.estado : 'activo';
  const alias = texto(b.alias, 80);
  const categoria = texto(b.categoria, 60);
  const vals = [nombre, rubro, texto(b.marca, 60), texto(b.modelo, 60), texto(b.proveedor, 80), texto(b.codigo, 30), texto(b.ubicacion, 80),
    Number(b.sector_id) || null, Number(b.responsable_user_id) || null, fechaISO(b.fecha_compra), fechaISO(b.fecha_instalacion),
    estado, estado === 'baja' ? (fechaISO(b.fecha_baja) || hoyAR()) : null, texto(b.notas, 1000)];
  const id = Number(req.params.equipoId) || null;
  let equipoId = id;
  if (id) {
    const antes = await leerEquipoConNombres(id, c.bizId);
    if (!antes) fallar(404, 'equipo_no_encontrado');
    await pool.query(
      `UPDATE mant_equipos SET nombre = $1, rubro = $2, marca = $3, modelo = $4, proveedor = $5, codigo = $6, ubicacion = $7, sector_id = $8,
         responsable_user_id = $9, fecha_compra = $10, fecha_instalacion = $11, estado = $12, fecha_baja = $13, notas = $14,
         precio = CASE WHEN $15::boolean THEN $16 ELSE precio END, alias = $19, categoria = $20, updated_at = NOW()
        WHERE id = $17 AND business_id = $18 AND deleted_at IS NULL`, [...vals, c.gestor, num(b.precio), id, c.bizId, alias, categoria]);
    const despues = await leerEquipoConNombres(id, c.bizId);
    const cambios = cambiosEquipo(antes, despues, { incluirPrecio: c.gestor });
    if (antes.estado !== despues.estado) {
      await registrarEvento({
        bizId: c.bizId, equipoId: id, uid: c.uid, tipo: 'equipo_estado',
        detalle: { antes: ESTADO_LABEL[antes.estado] || antes.estado, despues: ESTADO_LABEL[despues.estado] || despues.estado, estado: despues.estado },
      });
    }
    const otrosCambios = cambios.filter((x) => x.campo !== 'estado');
    if (otrosCambios.length) {
      await registrarEvento({
        bizId: c.bizId, equipoId: id, uid: c.uid, tipo: 'equipo_edit',
        detalle: { cambios: otrosCambios },
      });
    }
    const titulo = estado === 'baja' ? `Equipo de baja: ${nombre}` : `Equipo editado: ${nombre}`;
    avisarAbm(req, { businessId: c.bizId, type: 'mant_equipo', title: titulo, metadata: { equipo_id: id, estado } });
  } else {
    const precioNuevo = c.gestor ? num(b.precio) : null;
    const { rows } = await pool.query(
      `INSERT INTO mant_equipos (nombre, rubro, marca, modelo, proveedor, codigo, ubicacion, sector_id, responsable_user_id, fecha_compra,
         fecha_instalacion, estado, fecha_baja, notas, precio, business_id, created_by, branch_id, alias, categoria)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18::bigint,$19,$20) RETURNING id`,
      [...vals, precioNuevo, c.bizId, c.uid, c.suc, alias, categoria]);
    equipoId = Number(rows[0].id);
    await registrarEvento({
      bizId: c.bizId, equipoId, uid: c.uid, tipo: 'equipo_alta',
      detalle: { nombre, rubro: RUBRO_LABEL[rubro] || rubro, estado: ESTADO_LABEL[estado] || estado, ...(precioNuevo != null ? { precio: precioNuevo } : {}) },
    });
    avisarAbm(req, { businessId: c.bizId, type: 'mant_equipo', title: `Equipo nuevo: ${nombre}`, metadata: { equipo_id: equipoId, rubro } });
  }
  return detalleEquipo({ ...req, params: { ...req.params, equipoId } });
}

// Foto del equipo (usuaria 03/12/2026): se pone o se cambia desde su ficha; null la saca. Queda en el historial.
async function fotoEquipo(req) {
  const c = await contextoDe(req); exigir(c.planifica);
  const id = Number(req.params.equipoId);
  const b = req.body || {};
  const url = b.foto_url ? urlCloudinary(b.foto_url) : null;
  const { rows } = await pool.query(
    `UPDATE mant_equipos SET foto_url = $3, foto_public_id = $4, updated_at = NOW()
      WHERE id = $1 AND business_id = $2 AND deleted_at IS NULL RETURNING id`, [id, c.bizId, url, url ? texto(b.foto_public_id, 240) : null]);
  if (!rows.length) fallar(404, 'equipo_no_encontrado');
  await registrarEvento({ bizId: c.bizId, equipoId: id, uid: c.uid, tipo: 'equipo_foto', detalle: { url } });
  return detalleEquipo(req);
}

async function borrarEquipo(req) {
  const c = await contextoDe(req); exigir(c.planifica);
  const equipoId = Number(req.params.equipoId);
  const { rows: eq } = await pool.query(
    `UPDATE mant_equipos SET deleted_at = NOW() WHERE id = $1 AND business_id = $2 AND deleted_at IS NULL RETURNING nombre`,
    [equipoId, c.bizId]);
  await pool.query(`UPDATE mant_ordenes SET estado = 'cancelada', updated_at = NOW() WHERE equipo_id = $1 AND estado = 'pendiente'`, [equipoId]);
  if (eq[0]?.nombre) {
    await registrarEvento({ bizId: c.bizId, equipoId, uid: c.uid, tipo: 'equipo_baja', detalle: { nombre: eq[0].nombre } });
    avisarAbm(req, { businessId: c.bizId, type: 'mant_equipo', title: `Equipo de baja: ${eq[0].nombre}`, metadata: { equipo_id: equipoId } });
  }
  return { ok: true };
}

async function detalleEquipo(req) {
  const c = await contextoDe(req);
  // El cocinero (staff común sin planifica) NO entra a la ficha ni al historial del equipo: el back responde 403.
  exigir(c.planifica, 'forbidden');
  const id = Number(req.params.equipoId);
  await generarOrdenes(c.bizId);
  const eqRow = await leerEquipoConNombres(id, c.bizId);
  if (!eqRow) fallar(404, 'equipo_no_encontrado');
  const { rows: planes } = await pool.query(
    `SELECT p.*, ${nombreUsuario('u')} AS responsable, cr.nombre AS puesto FROM mant_planes p LEFT JOIN app_users u ON u.id = p.responsable_user_id
       LEFT JOIN app_custom_roles cr ON cr.id = p.responsable_puesto_id
      WHERE p.equipo_id = $1 AND p.deleted_at IS NULL ORDER BY p.activo DESC, p.proxima`, [id]);
  const { rows: ordenes } = await pool.query(
    `${SELECT_ORDEN} WHERE o.equipo_id = $1 ORDER BY (o.estado = 'pendiente') DESC, COALESCE(o.hecha_at, o.created_at, o.fecha::timestamptz) DESC LIMIT 200`, [id]);
  const { rows: registros } = await pool.query(
    `SELECT r.*, ${nombreUsuario('u')} AS usuario FROM mant_registros r LEFT JOIN app_users u ON u.id = r.user_id
      WHERE r.equipo_id = $1 AND r.deleted_at IS NULL ORDER BY r.created_at DESC LIMIT 200`, [id]);
  const { rows: eventos } = await pool.query(
    `SELECT ev.*, ${nombreUsuario('u')} AS usuario FROM mant_eventos ev LEFT JOIN app_users u ON u.id = ev.user_id
      WHERE ev.business_id = $1 AND ev.equipo_id = $2 ORDER BY ev.created_at DESC, ev.id DESC LIMIT 200`, [c.bizId, id]);
  const out = {
    equipo: formatoEquipo(eqRow, c),
    planes: planes.map((p) => ({
      id: Number(p.id), nombre: p.nombre, descripcion: p.descripcion, cada_n: p.cada_n, unidad: p.unidad, frecuencia: textoFrecuenciaPlan(p),
      semana_mes: p.semana_mes || null, mes_anio: p.mes_anio || null,
      dias_semana: p.dias_semana, responsable_user_id: p.responsable_user_id ? Number(p.responsable_user_id) : null,
      responsable_puesto_id: p.responsable_puesto_id ? Number(p.responsable_puesto_id) : null,
      responsable: p.responsable || (p.puesto ? `Puesto: ${p.puesto}` : null),
      nota_obligatoria: p.nota_obligatoria, activo: p.activo, ultima: isoDe(p.ultima), proxima: isoDe(p.proxima),
    })),
    ordenes: ordenes.map((o) => formatoOrden(o, c)),
    registros: registros.map(formatoRegistro),
    eventos: eventos.map((ev) => formatoEvento(ev, c)).filter(Boolean),
  };
  if (c.gestor) {
    out.resumen_gasto = calcularResumenGasto(eqRow, ordenes);
  }
  return out;
}

// ── Planes preventivos ───────────────────────────────────────────────────────────────────────
async function guardarPlan(req) {
  const c = await contextoDe(req); exigir(c.planifica);
  const b = req.body || {};
  const equipoId = Number(req.params.equipoId);
  const { rows: eq } = await pool.query(`SELECT id, nombre FROM mant_equipos WHERE id = $1 AND business_id = $2 AND deleted_at IS NULL`, [equipoId, c.bizId]);
  if (!eq.length) fallar(404, 'equipo_no_encontrado');
  const nombre = texto(b.nombre, 100);
  if (!nombre) fallar(400, 'nombre_requerido', 'Poné qué mantenimiento es');
  const cadaN = Math.max(1, Math.min(365, Math.round(num(b.cada_n) || 1)));
  const unidad = UNIDADES.includes(b.unidad) ? b.unidad : 'meses';
  const dias = Array.isArray(b.dias_semana) && b.dias_semana.length && b.dias_semana.length < 7
    ? [...new Set(b.dias_semana.map(Number).filter((x) => x >= 0 && x <= 6))] : null;
  const proxima = ajustarDia(fechaISO(b.proxima) || hoyAR(), dias);
  const activo = b.activo !== false;
  // Responsable: una persona o un puesto (subrol de Staff), no los dos.
  const puestoId = Number(b.responsable_puesto_id) || null;
  const respUser = puestoId ? null : (Number(b.responsable_user_id) || null);
  const vals = [nombre, texto(b.descripcion, 1000), cadaN, unidad, dias, respUser, !!b.nota_obligatoria, activo, proxima];
  const semanaMes = (unidad === 'meses' || unidad === 'anios') && Number(b.semana_mes) >= 1 && Number(b.semana_mes) <= 5 ? Number(b.semana_mes) : null;
  const mesAnio = unidad === 'anios' && Number(b.mes_anio) >= 1 && Number(b.mes_anio) <= 12 ? Number(b.mes_anio) : null;
  const planId = Number(req.params.planId) || null;
  const equipoNombre = eq[0].nombre;
  const frec = textoFrecuenciaPlan({ cada_n: cadaN, unidad, semana_mes: semanaMes, mes_anio: mesAnio });
  if (planId) {
    const { rows: prev } = await pool.query(`SELECT * FROM mant_planes WHERE id = $1 AND equipo_id = $2 AND deleted_at IS NULL`, [planId, equipoId]);
    if (!prev.length) fallar(404, 'plan_no_encontrado');
    await pool.query(
      `UPDATE mant_planes SET nombre = $1, descripcion = $2, cada_n = $3, unidad = $4, dias_semana = $5::smallint[], responsable_user_id = $6,
         nota_obligatoria = $7, activo = $8, proxima = $9, responsable_puesto_id = $12, semana_mes = $13, mes_anio = $14
       WHERE id = $10 AND equipo_id = $11 AND deleted_at IS NULL`, [...vals, planId, equipoId, puestoId, semanaMes, mesAnio]);
    // La orden abierta del plan sigue la nueva fecha / responsable.
    await pool.query(
      `UPDATE mant_ordenes SET fecha = $2, titulo = $3,
         responsable_user_id = CASE WHEN $5::bigint IS NOT NULL THEN NULL ELSE COALESCE($4, responsable_user_id) END,
         responsable_puesto_id = $5, updated_at = NOW()
        WHERE plan_id = $1 AND estado = 'pendiente'`, [planId, proxima, nombre, respUser, puestoId]);
    if (!activo) await pool.query(`UPDATE mant_ordenes SET estado = 'cancelada', updated_at = NOW() WHERE plan_id = $1 AND estado = 'pendiente'`, [planId]);
    const cambiosPlan = [];
    if (prev[0].nombre !== nombre) cambiosPlan.push({ label: 'Nombre', antes: prev[0].nombre, despues: nombre });
    const frecAnt = textoFrecuenciaPlan(prev[0]);
    if (frecAnt !== frec) cambiosPlan.push({ label: 'Frecuencia', antes: frecAnt, despues: frec });
    if (isoDe(prev[0].proxima) !== proxima) cambiosPlan.push({ label: 'Próxima fecha', antes: isoDe(prev[0].proxima), despues: proxima });
    if (Boolean(prev[0].activo) !== activo) cambiosPlan.push({ label: 'Estado', antes: prev[0].activo ? 'Activo' : 'Pausado', despues: activo ? 'Activo' : 'Pausado' });
    await registrarEvento({
      bizId: c.bizId, equipoId, uid: c.uid, tipo: 'plan_edit',
      detalle: { plan_id: planId, nombre, frecuencia: frec, proxima, activo, cambios: cambiosPlan },
    });
    avisarAbm(req, { businessId: c.bizId, type: 'mant_plan', title: `Mantenimiento editado: ${nombre} · ${equipoNombre}`, metadata: { equipo_id: equipoId, plan_id: planId } });
  } else {
    const { rows: ins } = await pool.query(
      `INSERT INTO mant_planes (nombre, descripcion, cada_n, unidad, dias_semana, responsable_user_id, nota_obligatoria, activo, proxima, business_id, equipo_id, created_by, responsable_puesto_id, semana_mes, mes_anio)
       VALUES ($1,$2,$3,$4,$5::smallint[],$6,$7,$8,$9,$10,$11,$12,$13,$14,$15) RETURNING id`, [...vals, c.bizId, equipoId, c.uid, puestoId, semanaMes, mesAnio]);
    const nuevoId = Number(ins[0]?.id) || null;
    await registrarEvento({
      bizId: c.bizId, equipoId, uid: c.uid, tipo: 'plan_alta',
      detalle: { plan_id: nuevoId, nombre, frecuencia: frec, proxima },
    });
    avisarAbm(req, { businessId: c.bizId, type: 'mant_plan', title: `Mantenimiento nuevo: ${nombre} · ${equipoNombre}`, metadata: { equipo_id: equipoId, plan_id: nuevoId } });
  }
  return detalleEquipo(req);
}
async function borrarPlan(req) {
  const c = await contextoDe(req); exigir(c.planifica);
  const planId = Number(req.params.planId);
  const { rows: pl } = await pool.query(
    `UPDATE mant_planes p SET deleted_at = NOW()
       FROM mant_equipos e
      WHERE p.id = $1 AND p.business_id = $2 AND p.deleted_at IS NULL AND e.id = p.equipo_id
      RETURNING p.nombre, p.equipo_id, e.nombre AS equipo`,
    [planId, c.bizId]);
  await pool.query(`UPDATE mant_ordenes SET estado = 'cancelada', updated_at = NOW() WHERE plan_id = $1 AND estado = 'pendiente'`, [planId]);
  if (pl[0]?.nombre) {
    await registrarEvento({
      bizId: c.bizId, equipoId: Number(pl[0].equipo_id), uid: c.uid, tipo: 'plan_baja',
      detalle: { plan_id: planId, nombre: pl[0].nombre },
    });
    avisarAbm(req, { businessId: c.bizId, type: 'mant_plan', title: `Mantenimiento eliminado: ${pl[0].nombre}${pl[0].equipo ? ` · ${pl[0].equipo}` : ''}`, metadata: { equipo_id: Number(pl[0].equipo_id) || null, plan_id: planId } });
  }
  return detalleEquipo(req);
}

// ── Órdenes ──────────────────────────────────────────────────────────────────────────────────
const SELECT_ORDEN = `
  SELECT o.*, e.nombre AS equipo, e.rubro, e.ubicacion, p.nota_obligatoria, p.cada_n, p.unidad AS plan_unidad,
         ${nombreUsuario('u')} AS responsable, ${nombreUsuario('ur')} AS reporto, ${nombreUsuario('uh')} AS hizo, crp.nombre AS puesto
    FROM mant_ordenes o JOIN mant_equipos e ON e.id = o.equipo_id
    LEFT JOIN app_custom_roles crp ON crp.id = o.responsable_puesto_id
    LEFT JOIN mant_planes p ON p.id = o.plan_id
    LEFT JOIN app_users u ON u.id = o.responsable_user_id
    LEFT JOIN app_users ur ON ur.id = o.reportada_por
    LEFT JOIN app_users uh ON uh.id = o.hecha_por`;
function formatoOrden(o, c) {
  const out = {
    id: Number(o.id), equipo_id: Number(o.equipo_id), equipo: o.equipo, rubro: o.rubro, ubicacion: o.ubicacion, plan_id: o.plan_id ? Number(o.plan_id) : null,
    tipo: o.tipo, titulo: o.titulo, descripcion: o.descripcion, fecha: isoDe(o.fecha), urgente: o.urgente, estado: o.estado,
    responsable_user_id: o.responsable_user_id ? Number(o.responsable_user_id) : null,
    responsable_puesto_id: o.responsable_puesto_id ? Number(o.responsable_puesto_id) : null,
    responsable: o.responsable || (o.puesto ? `Puesto: ${o.puesto}` : null),
    reporto: o.reporto, hizo: o.hizo, hecha_at: o.hecha_at, nota: o.nota, nota_obligatoria: !!o.nota_obligatoria,
    frecuencia: o.plan_id ? textoFrecuencia(o.cada_n, o.plan_unidad) : null,
    proveedor: o.proveedor, foto_url: o.foto_url || null, foto_hecha_url: o.foto_hecha_url || null, created_at: o.created_at || null,
    puede_hacer: c.planifica || Number(o.responsable_user_id) === c.uid
      || (o.responsable_puesto_id ? Number(o.responsable_puesto_id) === Number(c.puesto) : !o.responsable_user_id),
  };
  if (c.gestor) out.costo = num(o.costo);
  return out;
}

async function listarOrdenes(req) {
  const c = await contextoDe(req);
  c.puesto = await puestoDe(c.uid, c.bizId);
  await generarOrdenes(c.bizId);
  const hasta = fechaISO(req.query.hasta) || sumarDias(hoyAR(), 14);
  // Calendario semanal (Tareas Operativas): todas las órdenes del rango, en cualquier estado.
  const desde = req.query.vista === 'semana' ? fechaISO(req.query.desde) : null;
  // Lista: abiertas hasta `hasta` (incluye atrasadas) + las hechas y las vencidas solas de los últimos 14 días.
  const { rows } = await pool.query(
    `${SELECT_ORDEN}
      WHERE o.business_id = $1 AND e.branch_id IS NOT DISTINCT FROM $5::bigint AND e.deleted_at IS NULL
        AND (CASE WHEN $7::date IS NOT NULL THEN o.fecha BETWEEN $7::date AND $2::date
             ELSE ((o.estado = 'pendiente' AND o.fecha <= $2) OR (o.estado = 'hecha' AND o.hecha_at > NOW() - INTERVAL '14 days')
                   OR (o.estado = 'vencida' AND o.updated_at > NOW() - INTERVAL '14 days')) END)
        AND ($3::boolean OR o.responsable_user_id = $4 OR o.reportada_por = $4
             OR (o.responsable_puesto_id IS NULL AND o.responsable_user_id IS NULL)
             OR (o.responsable_puesto_id IS NOT NULL AND o.responsable_puesto_id = $6::bigint))
      ORDER BY (o.estado = 'pendiente') DESC, o.urgente DESC, o.fecha, o.id`, [c.bizId, hasta, c.planifica, c.uid, c.suc, c.puesto, desde]);
  return { hoy: hoyAR(), ordenes: rows.map((o) => formatoOrden(o, c)) };
}

/** Falla reportada por cualquiera del equipo → orden correctiva + aviso a jefes / dueño / admin. */
async function reportarFalla(req) {
  const c = await contextoDe(req);
  const b = req.body || {};
  const equipoId = Number(b.equipo_id);
  const { rows: eq } = await pool.query(`SELECT * FROM mant_equipos WHERE id = $1 AND business_id = $2 AND deleted_at IS NULL`, [equipoId, c.bizId]);
  if (!eq.length) fallar(404, 'equipo_no_encontrado');
  const que = texto(b.titulo, 140);
  if (!que) fallar(400, 'titulo_requerido', 'Contá qué le pasa');
  const fotoUrl = urlCloudinary(b.foto_url);
  const fotoPublicId = texto(b.foto_public_id, 240);
  const { rows } = await pool.query(
    `INSERT INTO mant_ordenes (business_id, equipo_id, tipo, titulo, descripcion, fecha, responsable_user_id, urgente, reportada_por, foto_url, foto_public_id)
     VALUES ($1, $2, 'correctivo', $3, $4, $5, $6, $7, $8, $9, $10) RETURNING id`,
    [c.bizId, equipoId, que, texto(b.descripcion, 1000), hoyAR(), eq[0].responsable_user_id, !!b.urgente, c.uid, fotoUrl, fotoPublicId]);
  if (b.no_funciona && eq[0].estado !== 'en_reparacion') {
    await pool.query(`UPDATE mant_equipos SET estado = 'en_reparacion', updated_at = NOW() WHERE id = $1`, [equipoId]);
    await registrarEvento({
      bizId: c.bizId, equipoId, uid: c.uid, tipo: 'equipo_estado',
      detalle: { antes: ESTADO_LABEL[eq[0].estado] || eq[0].estado, despues: ESTADO_LABEL.en_reparacion, motivo: `Falla: ${que}` },
    });
  }
  const id = Number(rows[0].id);
  const title = `${b.urgente ? '🔴 Urgente · ' : ''}Falla en ${eq[0].nombre}: ${que}`;
  avisarAlEquipoSinEsperar({ businessId: c.bizId, actorUserId: c.uid, type: 'mant_falla', title, message: b.no_funciona ? 'No funciona' : null, metadata: { kind: 'mant_falla', orden_id: id } });
  const { rows: jefes } = await pool.query(
    `SELECT DISTINCT ua.user_id FROM user_assignments ua WHERE ua.scope_type = 'business' AND ua.scope_id = $1 AND ua.revoked_at IS NULL AND ${sqlEsJefe('ua')}`, [c.bizId]);
  for (const j of jefes) {
    if (Number(j.user_id) === c.uid) continue;
    createSyncNotification({ businessId: c.bizId, userId: Number(j.user_id), type: 'mant_falla', title, metadata: { kind: 'mant_falla', orden_id: id } }).catch(() => {});
  }
  return { id };
}

async function crearOrden(req) {
  const c = await contextoDe(req); exigir(c.planifica);
  const b = req.body || {};
  const { rows: eq } = await pool.query(`SELECT id FROM mant_equipos WHERE id = $1 AND business_id = $2 AND deleted_at IS NULL`, [Number(b.equipo_id), c.bizId]);
  if (!eq.length) fallar(404, 'equipo_no_encontrado');
  const titulo = texto(b.titulo, 140);
  if (!titulo) fallar(400, 'titulo_requerido');
  const resp = Number(b.responsable_user_id) || null;
  const { rows } = await pool.query(
    `INSERT INTO mant_ordenes (business_id, equipo_id, tipo, titulo, descripcion, fecha, responsable_user_id, urgente, reportada_por)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) RETURNING id`,
    [c.bizId, Number(b.equipo_id), b.tipo === 'correctivo' ? 'correctivo' : 'preventivo', titulo, texto(b.descripcion, 1000),
      fechaISO(b.fecha) || hoyAR(), resp, !!b.urgente, c.uid]);
  if (resp && resp !== c.uid) avisarAsignada(c, resp, titulo, Number(rows[0].id));
  return { id: Number(rows[0].id) };
}
/**
 * Mantenimiento hecho antes (usuaria 25/11/2026: «el mes pasado se le hizo mantenimiento a la heladera»):
 * jefe de cocina, dueño o admin lo cargan con su fecha, qué se hizo, nota, service, foto o certificado y
 * (solo dueño/admin) el costo. Entra como orden ya hecha en esa fecha, así cuenta en el historial y en el
 * gasto del equipo. Si se asocia a un plan y es más nueva que su última vez, el plan sigue desde esa fecha.
 */
async function cargarHistorico(req) {
  const c = await contextoDe(req); exigir(c.planifica);
  const b = req.body || {};
  const equipoId = Number(b.equipo_id);
  const { rows: eq } = await pool.query(`SELECT id, nombre FROM mant_equipos WHERE id = $1 AND business_id = $2 AND deleted_at IS NULL`, [equipoId, c.bizId]);
  if (!eq.length) fallar(404, 'equipo_no_encontrado');
  const fecha = fechaISO(b.fecha);
  if (!fecha) fallar(400, 'fecha_invalida', 'Poné la fecha en que se hizo');
  if (fecha > hoyAR()) fallar(400, 'fecha_futura', 'Es para cargar lo que ya se hizo: la fecha no puede ser futura (para lo que viene, usá una orden)');
  const titulo = texto(b.titulo, 140);
  if (!titulo) fallar(400, 'titulo_requerido', 'Contá qué se hizo');
  const tipo = b.tipo === 'correctivo' ? 'correctivo' : 'preventivo';
  const planId = Number(b.plan_id) || null;
  let plan = null;
  if (planId) {
    const { rows: p } = await pool.query(`SELECT * FROM mant_planes WHERE id = $1 AND equipo_id = $2 AND deleted_at IS NULL`, [planId, equipoId]);
    if (!p[0]) fallar(400, 'plan_invalido');
    plan = p[0];
  }
  const fotoUrl = urlCloudinary(b.foto_url);
  const { rows } = await pool.query(
    `INSERT INTO mant_ordenes (business_id, equipo_id, plan_id, tipo, titulo, descripcion, fecha, estado, hecha_por, hecha_at, nota,
                               costo, proveedor, reportada_por, foto_url, foto_public_id)
     VALUES ($1, $2, $3, $4, $5, NULL, $6::date, 'hecha', $7, ($6::date + TIME '12:00') AT TIME ZONE 'America/Argentina/Buenos_Aires', $8,
             $9, $10, $7, $11, $12) RETURNING id`,
    [c.bizId, equipoId, planId, tipo, titulo, fecha, c.uid, texto(b.nota, 1000), c.gestor ? num(b.costo) : null,
      texto(b.proveedor, 80), fotoUrl, texto(b.foto_public_id, 240)]);
  const id = Number(rows[0].id);
  if (plan && (!plan.ultima || isoDe(plan.ultima) < fecha)) {
    const prox = siguienteFecha(fecha, plan.cada_n, plan.unidad, plan.dias_semana, plan.semana_mes, plan.mes_anio);
    await pool.query(`UPDATE mant_planes SET ultima = $2, proxima = GREATEST($3::date, proxima) WHERE id = $1`, [planId, fecha, prox]);
  }
  await registrarEvento({ bizId: c.bizId, equipoId, uid: c.uid, tipo: 'historico_alta', detalle: { orden_id: id, titulo, fecha, con_foto: !!fotoUrl } });
  avisarAbm(req, { businessId: c.bizId, type: 'mant_equipo', title: `Mantenimiento cargado: ${eq[0].nombre} · ${titulo}`,
    message: `Hecho el ${fecha.split('-').reverse().join('/')}`, metadata: { equipo_id: equipoId, orden_id: id } });
  return detalleEquipo({ ...req, params: { ...req.params, equipoId } });
}

function avisarAsignada(c, uid, titulo, id) {
  createSyncNotification({ businessId: c.bizId, userId: uid, type: 'mant_orden', title: `Mantenimiento para vos: ${titulo}`, metadata: { kind: 'mant_orden', orden_id: id } }).catch(() => {});
}

/** hacer | reprogramar | asignar | cancelar | reabrir */
async function accionOrden(req) {
  const c = await contextoDe(req);
  const id = Number(req.params.ordenId);
  const que = String(req.params.accion);
  const b = req.body || {};
  const { rows } = await pool.query(`${SELECT_ORDEN} WHERE o.id = $1 AND o.business_id = $2`, [id, c.bizId]);
  const o = rows[0];
  if (!o) fallar(404, 'orden_no_encontrada');
  // Por persona o por puesto (Tareas Operativas de Diego, 01/12/2026): con puesto, la hace cualquiera de ese puesto.
  const miPuesto = o.responsable_puesto_id ? await puestoDe(c.uid, c.bizId) : null;
  const puedeHacer = c.planifica || Number(o.responsable_user_id) === c.uid
    || (o.responsable_puesto_id ? Number(o.responsable_puesto_id) === Number(miPuesto) : !o.responsable_user_id);
  if (que === 'hacer') {
    if (!puedeHacer) fallar(403, 'forbidden');
    if (o.estado !== 'pendiente') fallar(409, 'estado_invalido');
    const nota = texto(b.nota, 1000);
    if (o.nota_obligatoria && !nota) fallar(400, 'nota_requerida', 'Este mantenimiento pide una nota');
    // Foto o certificado al cerrarla (03/12/2026): aparte de la de la falla (foto_url), así quedan las dos.
    const fotoHecha = b.foto_url ? urlCloudinary(b.foto_url) : null;
    await pool.query(
      `UPDATE mant_ordenes SET estado = 'hecha', hecha_por = $2, hecha_at = NOW(), nota = $3,
         costo = CASE WHEN $4::boolean THEN $5 ELSE costo END, proveedor = COALESCE($6, proveedor),
         foto_hecha_url = COALESCE($7, foto_hecha_url), foto_hecha_public_id = COALESCE($8, foto_hecha_public_id), updated_at = NOW() WHERE id = $1`,
      [id, c.uid, nota, c.gestor, num(b.costo), texto(b.proveedor, 80), fotoHecha, fotoHecha ? texto(b.foto_public_id, 240) : null]);
    if (o.plan_id) {
      const { rows: p } = await pool.query(`SELECT * FROM mant_planes WHERE id = $1`, [o.plan_id]);
      if (p[0]) {
        const hecha = hoyAR();
        await pool.query(`UPDATE mant_planes SET ultima = $2, proxima = $3 WHERE id = $1`,
          [o.plan_id, hecha, siguienteFecha(hecha, p[0].cada_n, p[0].unidad, p[0].dias_semana, p[0].semana_mes, p[0].mes_anio)]);
      }
    }
    // Arreglada la falla: el equipo vuelve a andar si no queda otra correctiva abierta.
    if (o.tipo === 'correctivo') {
      const { rowCount: volvioActivo } = await pool.query(
        `UPDATE mant_equipos e SET estado = 'activo', updated_at = NOW() WHERE e.id = $1 AND e.estado = 'en_reparacion'
           AND NOT EXISTS (SELECT 1 FROM mant_ordenes x WHERE x.equipo_id = e.id AND x.tipo = 'correctivo' AND x.estado = 'pendiente')`, [o.equipo_id]);
      if (volvioActivo) {
        await registrarEvento({
          bizId: c.bizId, equipoId: Number(o.equipo_id), uid: c.uid, tipo: 'equipo_estado',
          detalle: { antes: ESTADO_LABEL.en_reparacion, despues: ESTADO_LABEL.activo, motivo: `Falla resuelta: ${o.titulo}` },
        });
      }
      if (o.reportada_por && Number(o.reportada_por) !== c.uid) {
        createSyncNotification({ businessId: c.bizId, userId: Number(o.reportada_por), type: 'mant_orden', title: `Arreglado: ${o.equipo} · ${o.titulo}`,
          message: nota, metadata: { kind: 'mant_orden', orden_id: id } }).catch(() => {});
      }
    }
  } else if (que === 'reprogramar') {
    if (!puedeHacer) fallar(403, 'forbidden');
    const f = fechaISO(b.fecha);
    if (!f) fallar(400, 'fecha_invalida');
    const fechaAnt = isoDe(o.fecha);
    await pool.query(`UPDATE mant_ordenes SET fecha = $2, updated_at = NOW() WHERE id = $1 AND estado = 'pendiente'`, [id, f]);
    if (o.plan_id) await pool.query(`UPDATE mant_planes SET proxima = $2 WHERE id = $1`, [o.plan_id, f]);
    if (fechaAnt !== f) {
      await registrarEvento({
        bizId: c.bizId, equipoId: Number(o.equipo_id), uid: c.uid, tipo: 'orden_reprogramada',
        detalle: { orden_id: id, titulo: o.titulo, antes: fechaAnt, despues: f },
      });
    }
  } else if (que === 'asignar') {
    exigir(c.planifica);
    const r = Number(b.responsable_user_id) || null;
    await pool.query(`UPDATE mant_ordenes SET responsable_user_id = $2, updated_at = NOW() WHERE id = $1`, [id, r]);
    if (r && r !== c.uid && r !== Number(o.responsable_user_id)) avisarAsignada(c, r, `${o.equipo} · ${o.titulo}`, id);
  } else if (que === 'cancelar') {
    exigir(c.planifica);
    if (o.estado !== 'pendiente') fallar(409, 'estado_invalido');
    const notaCancel = texto(b.nota, 500);
    await pool.query(`UPDATE mant_ordenes SET estado = 'cancelada', nota = COALESCE($2, nota), updated_at = NOW() WHERE id = $1`, [id, notaCancel]);
    // Saltear una preventiva: el plan pasa a la siguiente fecha.
    if (o.plan_id) {
      const { rows: p } = await pool.query(`SELECT * FROM mant_planes WHERE id = $1`, [o.plan_id]);
      if (p[0]) await pool.query(`UPDATE mant_planes SET proxima = $2 WHERE id = $1`, [o.plan_id, siguienteFecha(isoDe(o.fecha), p[0].cada_n, p[0].unidad, p[0].dias_semana, p[0].semana_mes, p[0].mes_anio)]);
    }
    await registrarEvento({
      bizId: c.bizId, equipoId: Number(o.equipo_id), uid: c.uid, tipo: 'orden_cancelada',
      detalle: { orden_id: id, titulo: o.titulo, salteada: !!o.plan_id, nota: notaCancel },
    });
  } else if (que === 'reabrir') {
    exigir(c.planifica);
    if (o.estado === 'pendiente') fallar(409, 'estado_invalido');
    await pool.query(`UPDATE mant_ordenes SET estado = 'pendiente', hecha_por = NULL, hecha_at = NULL, updated_at = NOW() WHERE id = $1`, [id]);
    await registrarEvento({
      bizId: c.bizId, equipoId: Number(o.equipo_id), uid: c.uid, tipo: 'orden_reabierta',
      detalle: { orden_id: id, titulo: o.titulo },
    });
  } else fallar(400, 'accion_invalida');
  const { rows: nuevo } = await pool.query(`${SELECT_ORDEN} WHERE o.id = $1`, [id]);
  return { orden: formatoOrden(nuevo[0], c) };
}

// ── Registros rápidos ────────────────────────────────────────────────────────────────────────
function formatoRegistro(r) {
  return {
    id: Number(r.id), equipo_id: Number(r.equipo_id), equipo: r.equipo, tipo: r.tipo, tipo_label: TIPOS_REGISTRO[r.tipo] || r.tipo,
    valor: num(r.valor), unidad: r.unidad, nota: r.nota, foto_url: r.foto_url || null,
    usuario: r.usuario, user_id: r.user_id ? Number(r.user_id) : null, created_at: r.created_at,
  };
}
async function listarRegistros(req) {
  const c = await contextoDe(req);
  // Dueño, admin y jefe ven los últimos 30 días de todo el equipo; el cocinero ve lo que él mismo cargó hoy (hora AR).
  const { rows } = await pool.query(
    `SELECT r.*, e.nombre AS equipo, ${nombreUsuario('u')} AS usuario
       FROM mant_registros r JOIN mant_equipos e ON e.id = r.equipo_id LEFT JOIN app_users u ON u.id = r.user_id
      WHERE r.business_id = $1 AND e.branch_id IS NOT DISTINCT FROM $2::bigint AND r.deleted_at IS NULL
        AND (
          ($3::boolean AND r.created_at > NOW() - INTERVAL '30 days')
          OR (NOT $3::boolean AND r.user_id = $4 AND (r.created_at AT TIME ZONE 'America/Argentina/Buenos_Aires')::date = $5::date)
        )
      ORDER BY r.created_at DESC LIMIT 200`, [c.bizId, c.suc, c.planifica, c.uid, hoyAR()]);
  return { registros: rows.map(formatoRegistro) };
}
async function crearRegistro(req) {
  const c = await contextoDe(req);
  const b = req.body || {};
  const { rows: eq } = await pool.query(`SELECT id, nombre FROM mant_equipos WHERE id = $1 AND business_id = $2 AND deleted_at IS NULL`, [Number(b.equipo_id), c.bizId]);
  if (!eq.length) fallar(404, 'equipo_no_encontrado');
  const tipo = TIPOS_REGISTRO[b.tipo] ? b.tipo : null;
  if (!tipo) fallar(400, 'tipo_invalido');
  const valor = num(b.valor);
  if ((tipo === 'temperatura' || tipo.startsWith('aceite_')) && valor == null) fallar(400, 'valor_requerido', tipo === 'temperatura' ? 'Poné la temperatura' : 'Poné los litros');
  const nota = texto(b.nota, 500);
  const fotoUrl = urlCloudinary(b.foto_url);
  const fotoPublicId = texto(b.foto_public_id, 240);
  if (tipo === 'estado' && !nota && !fotoUrl) fallar(400, 'nota_requerida', 'Contá cómo está el equipo o sumá una foto');
  const unidad = tipo === 'temperatura' ? '°C' : tipo.startsWith('aceite_') ? 'L' : null;
  await pool.query(
    `INSERT INTO mant_registros (business_id, equipo_id, tipo, valor, unidad, nota, foto_url, foto_public_id, user_id)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
    [c.bizId, Number(b.equipo_id), tipo, valor, unidad, nota, fotoUrl, fotoPublicId, c.uid]);
  return listarRegistros(req);
}
// Corregir un registro (usuaria 03/12/2026: «las observaciones, el dueño y admin deben poder editarlas o
// borrarlas»): la nota y el valor (temperatura, litros). Solo dueño y admin; queda en el historial del equipo.
async function editarRegistro(req) {
  const c = await contextoDe(req);
  if (!c.gestor) fallar(403, 'forbidden', 'Solo el dueño o un administrador corrigen registros');
  const b = req.body || {};
  const { rows } = await pool.query(
    `SELECT id, equipo_id, tipo, valor, nota, foto_url FROM mant_registros WHERE id = $1 AND business_id = $2 AND deleted_at IS NULL`,
    [Number(req.params.registroId), c.bizId]);
  const r = rows[0];
  if (!r) fallar(404, 'registro_no_encontrado');
  const nota = b.nota === undefined ? r.nota : texto(b.nota, 500);
  const valor = b.valor === undefined ? num(r.valor) : num(b.valor);
  if ((r.tipo === 'temperatura' || r.tipo.startsWith('aceite_')) && valor == null) fallar(400, 'valor_requerido', r.tipo === 'temperatura' ? 'Poné la temperatura' : 'Poné los litros');
  if (r.tipo === 'estado' && !nota && !r.foto_url) fallar(400, 'nota_requerida', 'Contá cómo está el equipo o borrá el registro');
  await pool.query(`UPDATE mant_registros SET nota = $3, valor = $4 WHERE id = $1 AND business_id = $2`, [r.id, c.bizId, nota, valor]);
  await registrarEvento({ bizId: c.bizId, equipoId: Number(r.equipo_id), uid: c.uid, tipo: 'registro_editado',
    detalle: { registro: Number(r.id), tipo: r.tipo, antes: { nota: r.nota, valor: num(r.valor) }, despues: { nota, valor } } });
  return listarRegistros(req);
}
async function borrarRegistro(req) {
  const c = await contextoDe(req);
  const { rows } = await pool.query(
    `UPDATE mant_registros SET deleted_at = NOW() WHERE id = $1 AND business_id = $2 AND deleted_at IS NULL
        AND ($3::boolean OR (user_id = $4 AND created_at > NOW() - INTERVAL '24 hours'))
      RETURNING id, equipo_id, tipo, valor, nota`, [Number(req.params.registroId), c.bizId, c.planifica, c.uid]);
  if (!rows.length) fallar(403, 'forbidden', 'Solo lo borra quien lo cargó (en el día), el jefe, el dueño o un administrador');
  const r = rows[0];
  await registrarEvento({ bizId: c.bizId, equipoId: Number(r.equipo_id), uid: c.uid, tipo: 'registro_borrado',
    detalle: { registro: Number(r.id), tipo: r.tipo, nota: r.nota, valor: num(r.valor) } });
  return listarRegistros(req);
}

module.exports = {
  contexto, listarEquipos, guardarEquipo, borrarEquipo, detalleEquipo, guardarPlan, borrarPlan,
  listarOrdenes, reportarFalla, crearOrden, accionOrden, listarRegistros, crearRegistro, editarRegistro, borrarRegistro, fotoEquipo, cargarHistorico,
  _puros: { siguienteFecha, enSemanaDelMes, textoFrecuenciaPlan, ajustarDia, textoFrecuencia, cambiosEquipo, calcularResumenGasto, formatoEvento, formatoEquipo, formatoOrden },
};
