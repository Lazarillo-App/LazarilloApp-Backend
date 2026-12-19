// services/mcp/mcpDataService.js
//
// Consultas de SOLO LECTURA para el Conector de IA (MCP) · Etapa 1 (#243).
// Reutiliza la lógica del back (proyección única del servidor, pivot de Panel de Gestión,
// recetas, ventas y compras) para devolver exactamente los mismos números que la app.
//
// Reglas innegociables:
//   - NUNCA escribe en la base ni en ningún POS.
//   - NUNCA consulta datos fuera de los negocios autorizados del usuario.
//   - Respeta el rol y los módulos/secciones que el usuario ve en la app:
//       * Staff: nunca ve montos de plata, costos, compras ni gastos.
//       * Sin permiso RRHH: nunca ve sueldos / gastos en personal.
//   - Multi-POS: habla siempre de ventas, artículos y POS (nunca de MaxiRest).
'use strict';

const pool = require('../../config/db');
const { resolverContextoNegocio, listarNegociosAutorizadosMcp } = require('./mcpAuthService');
const { codigoPosDe } = require('../../utils/codigoPosArticulo');
const { obtenerProyeccion } = require('../gestion/dashboard/resultados-api');
const { obtenerPivot } = require('../gestion/dashboard/pivot');

const TZ = 'America/Argentina/Buenos_Aires';
const red = (n, d = 2) => {
  const v = Number(n);
  if (!Number.isFinite(v)) return 0;
  const f = 10 ** d;
  return Math.round(v * f) / f;
};

function hoyArIso() {
  return new Intl.DateTimeFormat('en-CA', { timeZone: TZ }).format(new Date());
}

function primerDiaMesAr(hoy = hoyArIso()) {
  return `${hoy.slice(0, 7)}-01`;
}

function validarFechaIso(f, fallback) {
  const s = String(f || '').trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return s;
  return fallback;
}

class ErrorAccesoMcp extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

/**
 * Resuelve el contexto efectivo para el businessId pedido (o el de la conexión por defecto).
 * Si el usuario pide un negocio distinto al de su conexión, re-verifica acceso + permiso Conectar IA.
 */
async function resolverNegocioObjetivo(baseCtx, requestedBusinessId = null, db = pool) {
  if (requestedBusinessId == null || Number(requestedBusinessId) === Number(baseCtx.businessId)) {
    return baseCtx;
  }
  const bid = Number(requestedBusinessId);
  if (!Number.isInteger(bid) || bid <= 0) {
    throw new ErrorAccesoMcp('negocio_invalido', 'El ID de negocio indicado no es válido.');
  }
  const res = await resolverContextoNegocio(baseCtx.userId, bid, db);
  if (!res.ok) {
    throw new ErrorAccesoMcp(res.error || 'sin_acceso_negocio', res.message || 'No tenés acceso a ese negocio.');
  }
  return res.ctx;
}

function exigirCapacidad(ctx, cap, mensaje) {
  if (!ctx?.caps?.[cap]) {
    throw new ErrorAccesoMcp('sin_permiso_area', mensaje);
  }
}

/** En organizaciones, los artículos y recetas viven en el negocio principal (no from_group). */
async function resolverPrincipalArticulos(businessId, organizationId, createdFrom, db = pool) {
  if (!organizationId || createdFrom !== 'from_group') return Number(businessId);
  const { rows } = await db.query(
    `SELECT id FROM app_businesses
      WHERE organization_id = $1
        AND (created_from IS NULL OR created_from <> 'from_group')
      ORDER BY id ASC LIMIT 1`,
    [organizationId]
  );
  return rows[0]?.id ? Number(rows[0].id) : Number(businessId);
}

/**
 * Normaliza el parámetro sucursal_id:
 *   undefined / null / '' -> undefined (todas las sucursales)
 *   'principal' / 0       -> null (sucursal principal)
 *   número positivo       -> Number (esa sucursal, verificando que pertenezca al negocio)
 */
async function resolverSucursal(businessId, sucursalId, db = pool) {
  if (sucursalId === undefined || sucursalId === null || sucursalId === '' || String(sucursalId).toLowerCase() === 'todas') {
    return { sucursalParam: undefined, branchIdFilter: undefined, nombre: 'Todas las sucursales' };
  }
  if (String(sucursalId).toLowerCase() === 'principal' || Number(sucursalId) === 0) {
    return { sucursalParam: null, branchIdFilter: null, nombre: 'Sucursal principal' };
  }
  const id = Number(sucursalId);
  if (!Number.isInteger(id) || id <= 0) {
    throw new ErrorAccesoMcp('sucursal_invalida', 'El ID de sucursal indicado no es válido.');
  }
  const { rows } = await db.query(
    `SELECT id, name FROM app_branches WHERE id = $1 AND business_id = $2 LIMIT 1`,
    [id, businessId]
  );
  if (!rows.length) {
    throw new ErrorAccesoMcp('sucursal_no_encontrada', 'Esa sucursal no pertenece a este negocio.');
  }
  return { sucursalParam: id, branchIdFilter: id, nombre: rows[0].name };
}

function esRubroRrhh(r) {
  const cod = String(r?.rubroCodigo ?? '').trim();
  const nom = String(r?.nombre ?? '').trim();
  return cod === '3' || /(gastos?\s+en\s+personal|sueldos?|rr\.?hh\.?|recursos\s+humanos|salarios?|jornales?)/i.test(nom);
}

/**
 * Filtra los rubros de gastos devueltos por obtenerPivot respetando el permiso RRHH.
 * Función pura (testeable sin BD).
 */
function resumirGastosPivot(pivot, { canSeeRrhh = true, limiteConceptos = 40 } = {}) {
  const rows = Array.isArray(pivot?.rows) ? pivot.rows : [];
  let rrhhOculto = false;
  const rubros = [];
  let totalGeneral = 0;

  for (const r of rows) {
    if (!canSeeRrhh && esRubroRrhh(r)) {
      rrhhOculto = true;
      continue;
    }
    const totalRubro = red(r.rowTotal, 2);
    if (totalRubro === 0 && r.vacio) continue;
    const conceptos = (r.children || [])
      .filter((c) => red(c.rowTotal, 2) !== 0 || !c.vacio)
      .map((c) => ({
        concepto_codigo: c.conceptoCodigo,
        concepto: c.nombre,
        total: red(c.rowTotal, 2),
      }))
      .sort((a, b) => Math.abs(b.total) - Math.abs(a.total))
      .slice(0, limiteConceptos);

    totalGeneral += totalRubro;
    rubros.push({
      rubro_codigo: r.rubroCodigo,
      rubro: r.nombre,
      total: totalRubro,
      conceptos,
    });
  }

  rubros.sort((a, b) => Math.abs(b.total) - Math.abs(a.total));
  const totalRed = red(totalGeneral, 2);
  for (const r of rubros) {
    r.participacion_pct = totalRed > 0 ? red((r.total / totalRed) * 100, 1) : 0;
  }
  return {
    total_gastos: totalRed,
    rrhh_oculto_por_permiso: rrhhOculto,
    rubros,
  };
}

// ═══════════════════════════════════════════════════════════════════════════
// 1) listar_negocios
// ═══════════════════════════════════════════════════════════════════════════
async function listarNegocios(baseCtx, db = pool) {
  const negocios = await listarNegociosAutorizadosMcp(baseCtx.userId, db);
  if (!negocios.length) return { negocios: [] };

  const ids = negocios.map((n) => n.id);
  const { rows: sucursales } = await db.query(
    `SELECT id, business_id, name, COALESCE((props->>'is_main')::boolean, false) AS es_principal
       FROM app_branches
      WHERE business_id = ANY($1::bigint[])
      ORDER BY es_principal DESC, LOWER(name)`,
    [ids]
  );
  const sucPorBiz = new Map();
  for (const s of sucursales) {
    const bid = Number(s.business_id);
    if (!sucPorBiz.has(bid)) sucPorBiz.set(bid, []);
    sucPorBiz.get(bid).push({
      sucursal_id: s.es_principal ? 'principal' : Number(s.id),
      nombre: s.name,
      es_principal: Boolean(s.es_principal),
    });
  }

  const out = [];
  for (const n of negocios) {
    const res = n.id === baseCtx.businessId
      ? { ok: true, ctx: baseCtx }
      : await resolverContextoNegocio(baseCtx.userId, n.id, db);
    const caps = res.ok ? res.ctx.caps : {};
    out.push({
      business_id: n.id,
      nombre: n.nombre,
      rol: n.role,
      es_negocio_actual: n.id === baseCtx.businessId,
      sucursales: sucPorBiz.get(n.id) || [{ sucursal_id: 'principal', nombre: 'Principal', es_principal: true }],
      areas_habilitadas: {
        ventas: Boolean(caps.canSeeVentas),
        food_cost_y_margen: Boolean(caps.canSeeFoodCost),
        compras: Boolean(caps.canSeeCompras),
        gastos_y_resultados: Boolean(caps.canSeeResultados),
        rrhh_y_sueldos: Boolean(caps.canSeeRrhh),
      },
    });
  }
  return {
    negocio_predeterminado_id: baseCtx.businessId,
    negocios: out,
  };
}

// ═══════════════════════════════════════════════════════════════════════════
// 2) ventas_por_periodo (+ proyección única del servidor)
// ═══════════════════════════════════════════════════════════════════════════
async function ventasPorPeriodo(baseCtx, args = {}, db = pool) {
  const ctx = await resolverNegocioObjetivo(baseCtx, args.business_id, db);
  exigirCapacidad(ctx, 'canSeeVentas', 'Tu usuario no tiene permiso para consultar ventas en este negocio.');

  const hoy = hoyArIso();
  const desde = validarFechaIso(args.desde, primerDiaMesAr(hoy));
  const hasta = validarFechaIso(args.hasta, hoy);
  if (desde > hasta) throw new ErrorAccesoMcp('rango_invalido', 'La fecha "desde" no puede ser mayor que "hasta".');

  const suc = await resolverSucursal(ctx.businessId, args.sucursal_id, db);
  const filtroSucGestion = suc.branchIdFilter === undefined
    ? ''
    : suc.branchIdFilter === null
      ? 'AND v.branch_id IS NULL'
      : 'AND v.branch_id = $4';
  const params = suc.branchIdFilter != null ? [ctx.businessId, desde, hasta, suc.branchIdFilter] : [ctx.businessId, desde, hasta];

  // Fuente principal: gestion_ventas (misma fuente del Panel de Gestión, multi-POS).
  const { rows: porSucursal } = await db.query(
    `SELECT v.branch_id,
            COALESCE(b.name, 'Principal') AS sucursal_nombre,
            COUNT(DISTINCT v.fecha::date)::int AS dias_con_venta,
            COALESCE(SUM(COALESCE(v."importeManual", v.importe)), 0)::float8 AS venta_total,
            COALESCE(SUM(CASE WHEN v.cub ~ '^\s*\d+(\.\d+)?\s*$' THEN TRIM(v.cub)::numeric ELSE 0 END), 0)::float8 AS cubiertos,
            COUNT(*)::int AS registros
       FROM gestion_ventas v
       LEFT JOIN app_branches b ON b.id = v.branch_id
      WHERE v.business_id = $1
        AND v.fecha >= $2::date
        AND v.fecha < ($3::date + 1)
        ${filtroSucGestion}
      GROUP BY v.branch_id, b.name
      ORDER BY venta_total DESC`,
    params
  );

  let fuente = 'panel_ventas';
  let filasSuc = porSucursal;

  // Fallback multi-POS: si el negocio todavía no tiene gestion_ventas en ese rango, usar sales_daily_items.
  if (!filasSuc.length) {
    const filtroSucDaily = suc.branchIdFilter === undefined
      ? ''
      : suc.branchIdFilter === null
        ? 'AND s.branch_id IS NULL'
        : 'AND s.branch_id = $4';
    const { rows: dailyRows } = await db.query(
      `SELECT s.branch_id,
              COALESCE(b.name, 'Principal') AS sucursal_nombre,
              COUNT(DISTINCT s.day)::int AS dias_con_venta,
              COALESCE(SUM(s.amount), 0)::float8 AS venta_total,
              0::float8 AS cubiertos,
              COALESCE(SUM(s.qty), 0)::float8 AS unidades
         FROM sales_daily_items s
         LEFT JOIN app_branches b ON b.id = s.branch_id
        WHERE s.business_id = $1
          AND s.day BETWEEN $2::date AND $3::date
          ${filtroSucDaily}
        GROUP BY s.branch_id, b.name
        ORDER BY venta_total DESC`,
      params
    );
    if (dailyRows.length) {
      fuente = 'ventas_por_articulo';
      filasSuc = dailyRows;
    }
  }

  const ventaTotal = red(filasSuc.reduce((s, r) => s + Number(r.venta_total || 0), 0), 2);
  const cubiertosTotal = Math.round(filasSuc.reduce((s, r) => s + Number(r.cubiertos || 0), 0));

  // Proyección única del servidor (mismo cálculo que el Panel, commit #422) cuando el rango incluye el mes actual.
  let proyeccion = null;
  const mesActual = hoy.slice(0, 7);
  if (args.incluir_proyeccion !== false && desde.slice(0, 7) <= mesActual && hasta.slice(0, 7) >= mesActual) {
    try {
      const anio = Number(mesActual.slice(0, 4));
      const rProy = await obtenerProyeccion({
        businessId: ctx.businessId,
        params: { year: anio, sucursal: suc.sucursalParam },
      });
      if (rProy?.proyeccion) {
        const p = rProy.proyeccion;
        proyeccion = {
          mes: p.mes || mesActual,
          hasta_fecha: p.hasta || p.ultimo || null,
          lleva_vendido: red(p.lleva ?? p.actual ?? 0, 2),
          proyectado_mes: red(p.proyeccion ?? p.total ?? 0, 2),
          metodo: p.metodo || 'unico',
        };
      }
    } catch { /* sin proyección disponible para este negocio */ }
  }

  return {
    negocio: { id: ctx.businessId, nombre: ctx.businessName },
    sucursal: suc.nombre,
    periodo: { desde, hasta },
    fuente,
    venta_total: ventaTotal,
    cubiertos: cubiertosTotal > 0 ? cubiertosTotal : null,
    ticket_promedio: cubiertosTotal > 0 ? red(ventaTotal / cubiertosTotal, 2) : null,
    por_sucursal: filasSuc.map((r) => ({
      sucursal_id: r.branch_id == null ? 'principal' : Number(r.branch_id),
      sucursal: r.sucursal_nombre,
      venta_total: red(r.venta_total, 2),
      dias_con_venta: Number(r.dias_con_venta) || 0,
      cubiertos: Number(r.cubiertos) > 0 ? Math.round(Number(r.cubiertos)) : null,
    })),
    proyeccion_mes_actual: proyeccion,
  };
}

// ═══════════════════════════════════════════════════════════════════════════
// 3) articulos_mas_vendidos
// ═══════════════════════════════════════════════════════════════════════════
async function articulosMasVendidos(baseCtx, args = {}, db = pool) {
  const ctx = await resolverNegocioObjetivo(baseCtx, args.business_id, db);
  if (!ctx.caps.canSeeVentas && !ctx.caps.canSeeRecetas) {
    throw new ErrorAccesoMcp('sin_permiso_area', 'Tu usuario no tiene permiso para consultar artículos vendidos.');
  }

  const hoy = hoyArIso();
  const desde = validarFechaIso(args.desde, primerDiaMesAr(hoy));
  const hasta = validarFechaIso(args.hasta, hoy);
  if (desde > hasta) throw new ErrorAccesoMcp('rango_invalido', 'La fecha "desde" no puede ser mayor que "hasta".');

  const limite = Math.max(1, Math.min(50, Math.round(Number(args.limite) || 20)));
  const suc = await resolverSucursal(ctx.businessId, args.sucursal_id, db);
  const principalId = await resolverPrincipalArticulos(ctx.businessId, ctx.organizationId, ctx.createdFrom, db);

  const filtroSuc = suc.branchIdFilter === undefined
    ? ''
    : suc.branchIdFilter === null
      ? 'AND s.branch_id IS NULL'
      : 'AND s.branch_id = $5';
  const params = suc.branchIdFilter != null
    ? [ctx.businessId, desde, hasta, principalId, suc.branchIdFilter, limite]
    : [ctx.businessId, desde, hasta, principalId, limite];
  const limitParam = suc.branchIdFilter != null ? '$6' : '$5';

  const orderBy = ctx.caps.canSeeMoney ? 'venta_total DESC, unidades DESC' : 'unidades DESC';
  const { rows } = await db.query(
    `WITH ventas AS (
       SELECT s.article_id,
              MAX(s.article_name) AS nombre_venta,
              COALESCE(SUM(s.qty), 0)::float8 AS unidades,
              COALESCE(SUM(s.amount), 0)::float8 AS venta_total
         FROM sales_daily_items s
        WHERE s.business_id = $1
          AND s.day BETWEEN $2::date AND $3::date
          ${filtroSuc}
        GROUP BY s.article_id
     ),
     tot AS (
       SELECT COALESCE(SUM(venta_total), 0)::float8 AS total_ventas FROM ventas
     )
     SELECT v.article_id,
            COALESCE(NULLIF(TRIM(ma.nombre), ''), v.nombre_venta, 'Artículo ' || v.article_id) AS nombre,
            COALESCE(NULLIF(TRIM(ma.subrubro), ''), 'Sin rubro') AS rubro,
            COALESCE(NULLIF(TRIM(ma.categoria), ''), 'Sin subrubro') AS subrubro,
            ma.origen,
            NULLIF(TRIM(ma.raw->>'codigo'), '') AS raw_codigo,
            v.unidades,
            v.venta_total,
            t.total_ventas,
            COALESCE(
              NULLIF(CASE WHEN r.porciones > 1 THEN r.costo_total / r.porciones ELSE r.costo_total END, 0),
              ma.costo
            )::float8 AS costo_unitario,
            COALESCE(NULLIF(apc.precio_manual, 0), ma.precio)::float8 AS precio_lista
       FROM ventas v
       CROSS JOIN tot t
       LEFT JOIN maxi_articles ma ON ma.business_id = $4 AND ma.articulo_id = v.article_id
       LEFT JOIN article_price_config apc
         ON apc.business_id = $1 AND apc.scope = 'articulo' AND apc.scope_id = v.article_id::text
       LEFT JOIN LATERAL (
         SELECT costo_total, porciones FROM recetas
          WHERE business_id = $4 AND article_id = v.article_id AND active
          ORDER BY id DESC LIMIT 1
       ) r ON true
      ORDER BY ${orderBy}
      LIMIT ${limitParam}`,
    params
  );

  const articulos = rows.map((r, idx) => {
    const base = {
      posicion: idx + 1,
      articulo_id: Number(r.article_id),
      codigo_pos: codigoPosDe(r.article_id, r.raw_codigo ? { codigo: r.raw_codigo } : null, r.origen),
      nombre: r.nombre,
      rubro: r.rubro,
      subrubro: r.subrubro,
      unidades: red(r.unidades, 2),
    };
    if (ctx.caps.canSeeMoney) {
      base.venta_total = red(r.venta_total, 2);
      base.participacion_ventas_pct = Number(r.total_ventas) > 0 ? red((Number(r.venta_total) / Number(r.total_ventas)) * 100, 1) : 0;
    }
    if (ctx.caps.canSeeFoodCost) {
      const cu = Number(r.costo_unitario) || 0;
      const pv = Number(r.unidades) > 0 && Number(r.venta_total) > 0
        ? Number(r.venta_total) / Number(r.unidades)
        : (Number(r.precio_lista) || 0);
      base.costo_unitario = cu > 0 ? red(cu, 2) : null;
      base.food_cost_pct = cu > 0 && pv > 0 ? red((cu / pv) * 100, 1) : null;
    }
    return base;
  });

  return {
    negocio: { id: ctx.businessId, nombre: ctx.businessName },
    sucursal: suc.nombre,
    periodo: { desde, hasta },
    total_articulos_devueltos: articulos.length,
    articulos,
  };
}

// ═══════════════════════════════════════════════════════════════════════════
// 4) food_cost_articulo
// ═══════════════════════════════════════════════════════════════════════════
async function foodCostArticulo(baseCtx, args = {}, db = pool) {
  const ctx = await resolverNegocioObjetivo(baseCtx, args.business_id, db);
  exigirCapacidad(ctx, 'canSeeFoodCost', 'Tu usuario no tiene permiso para consultar costos ni food cost de artículos.');

  const principalId = await resolverPrincipalArticulos(ctx.businessId, ctx.organizationId, ctx.createdFrom, db);
  const artId = args.articulo_id != null && Number.isFinite(Number(args.articulo_id)) ? Number(args.articulo_id) : null;
  const q = String(args.busqueda || '').trim();
  if (!artId && !q) {
    throw new ErrorAccesoMcp('falta_busqueda', 'Indicá el nombre o el código del artículo que querés consultar.');
  }

  let filtroSql = '';
  const params = [principalId, ctx.businessId];
  if (artId != null) {
    params.push(artId);
    filtroSql = `AND (ma.articulo_id = $3 OR COALESCE(NULLIF(TRIM(ma.raw->>'codigo'), ''), CASE WHEN ma.articulo_id BETWEEN 600000001 AND 899999999 THEN (ma.articulo_id % 100000000)::text ELSE ma.articulo_id::text END) = $3::text)`;
  } else if (/^\d+$/.test(q)) {
    params.push(q);
    filtroSql = `AND (ma.articulo_id::text = $3 OR COALESCE(NULLIF(TRIM(ma.raw->>'codigo'), ''), CASE WHEN ma.articulo_id BETWEEN 600000001 AND 899999999 THEN (ma.articulo_id % 100000000)::text ELSE ma.articulo_id::text END) = $3)`;
  } else {
    params.push(`%${q}%`);
    filtroSql = `AND (ma.nombre ILIKE $3 OR ma.nombre_maxi ILIKE $3)`;
  }

  const { rows: arts } = await db.query(
    `SELECT ma.articulo_id, ma.nombre,
            COALESCE(NULLIF(TRIM(ma.subrubro), ''), 'Sin rubro') AS rubro,
            COALESCE(NULLIF(TRIM(ma.categoria), ''), 'Sin subrubro') AS subrubro,
            ma.origen,
            NULLIF(TRIM(ma.raw->>'codigo'), '') AS raw_codigo,
            COALESCE(NULLIF(apc.precio_manual, 0), ma.precio)::float8 AS precio,
            ma.costo::float8 AS costo_pos,
            r.id AS receta_id,
            r.costo_total::float8 AS receta_costo_total,
            COALESCE(NULLIF(r.porciones, 0), 1)::float8 AS porciones,
            r.porcentaje_venta::float8 AS objetivo_pct
       FROM maxi_articles ma
       LEFT JOIN article_price_config apc
         ON apc.business_id = $2 AND apc.scope = 'articulo' AND apc.scope_id = ma.articulo_id::text
       LEFT JOIN LATERAL (
         SELECT id, costo_total, porciones, porcentaje_venta FROM recetas
          WHERE business_id = $1 AND article_id = ma.articulo_id AND active
          ORDER BY id DESC LIMIT 1
       ) r ON true
      WHERE ma.business_id = $1 AND ma.is_active IS NOT FALSE
        ${filtroSql}
      ORDER BY (r.id IS NOT NULL) DESC, LOWER(ma.nombre)
      LIMIT 10`,
    params
  );

  const recetaIds = arts.map((a) => a.receta_id).filter(Boolean);
  const itemsPorReceta = new Map();
  if (recetaIds.length) {
    const { rows: items } = await db.query(
      `SELECT ri.receta_id,
              COALESCE(i.nombre, NULLIF(TRIM(ri.nombre_insumo_maxi), ''), 'Ingrediente') AS nombre,
              ri.cantidad::float8 AS cantidad,
              ri.unidad,
              ri.costo_unitario::float8 AS costo_unitario,
              (ri.cantidad * ri.costo_unitario)::float8 AS costo_renglon
         FROM receta_items ri
         LEFT JOIN insumos i ON i.id = ri.insumo_id
        WHERE ri.receta_id = ANY($1::bigint[])
          AND ri.tipo_costo IS DISTINCT FROM 'nulo'
        ORDER BY (ri.cantidad * ri.costo_unitario) DESC NULLS LAST`,
      [recetaIds]
    );
    for (const it of items) {
      const rid = Number(it.receta_id);
      if (!itemsPorReceta.has(rid)) itemsPorReceta.set(rid, []);
      itemsPorReceta.get(rid).push({
        ingrediente: it.nombre,
        cantidad: red(it.cantidad, 3),
        unidad: it.unidad || 'u',
        costo: red(it.costo_renglon, 2),
      });
    }
  }

  return {
    negocio: { id: ctx.businessId, nombre: ctx.businessName },
    coincidencias: arts.length,
    articulos: arts.map((a) => {
      const precio = Number(a.precio) || 0;
      const porciones = Number(a.porciones) || 1;
      const costoReceta = a.receta_id && Number(a.receta_costo_total) > 0
        ? (porciones > 1 ? Number(a.receta_costo_total) / porciones : Number(a.receta_costo_total))
        : null;
      const costoEfectivo = costoReceta ?? (Number(a.costo_pos) > 0 ? Number(a.costo_pos) : null);
      const foodCostPct = costoEfectivo != null && precio > 0 ? red((costoEfectivo / precio) * 100, 1) : null;
      const margenPesos = costoEfectivo != null && precio > 0 ? red(precio - costoEfectivo, 2) : null;
      const margenPct = foodCostPct != null ? red(100 - foodCostPct, 1) : null;

      return {
        articulo_id: Number(a.articulo_id),
        codigo_pos: codigoPosDe(a.articulo_id, a.raw_codigo ? { codigo: a.raw_codigo } : null, a.origen),
        nombre: a.nombre,
        rubro: a.rubro,
        subrubro: a.subrubro,
        precio_venta: red(precio, 2),
        tiene_receta: Boolean(a.receta_id),
        porciones_receta: a.receta_id ? red(porciones, 2) : null,
        costo_unitario: costoEfectivo != null ? red(costoEfectivo, 2) : null,
        fuente_costo: costoReceta != null ? 'receta' : (costoEfectivo != null ? 'pos' : 'sin_costo'),
        food_cost_pct: foodCostPct,
        margen_bruto: margenPesos,
        margen_bruto_pct: margenPct,
        objetivo_food_cost_pct: a.objetivo_pct != null ? red(a.objetivo_pct, 1) : null,
        ingredientes: a.receta_id ? (itemsPorReceta.get(Number(a.receta_id)) || []) : [],
      };
    }),
  };
}

// ═══════════════════════════════════════════════════════════════════════════
// 5) margen_por_rubro
// ═══════════════════════════════════════════════════════════════════════════
async function margenPorRubro(baseCtx, args = {}, db = pool) {
  const ctx = await resolverNegocioObjetivo(baseCtx, args.business_id, db);
  exigirCapacidad(ctx, 'canSeeVentas', 'Tu usuario no tiene permiso para consultar ventas.');
  exigirCapacidad(ctx, 'canSeeFoodCost', 'Tu usuario no tiene permiso para consultar costos ni márgenes.');

  const hoy = hoyArIso();
  const desde = validarFechaIso(args.desde, primerDiaMesAr(hoy));
  const hasta = validarFechaIso(args.hasta, hoy);
  if (desde > hasta) throw new ErrorAccesoMcp('rango_invalido', 'La fecha "desde" no puede ser mayor que "hasta".');

  const suc = await resolverSucursal(ctx.businessId, args.sucursal_id, db);
  const principalId = await resolverPrincipalArticulos(ctx.businessId, ctx.organizationId, ctx.createdFrom, db);
  const filtroSuc = suc.branchIdFilter === undefined
    ? ''
    : suc.branchIdFilter === null
      ? 'AND s.branch_id IS NULL'
      : 'AND s.branch_id = $5';
  const params = suc.branchIdFilter != null
    ? [ctx.businessId, desde, hasta, principalId, suc.branchIdFilter]
    : [ctx.businessId, desde, hasta, principalId];

  const { rows } = await db.query(
    `WITH ventas AS (
       SELECT s.article_id,
              COALESCE(SUM(s.qty), 0)::float8 AS unidades,
              COALESCE(SUM(s.amount), 0)::float8 AS venta_total
         FROM sales_daily_items s
        WHERE s.business_id = $1
          AND s.day BETWEEN $2::date AND $3::date
          ${filtroSuc}
        GROUP BY s.article_id
     ),
     enriq AS (
       SELECT COALESCE(NULLIF(TRIM(ma.subrubro), ''), 'Sin rubro') AS rubro,
              v.unidades,
              v.venta_total,
              COALESCE(
                NULLIF(CASE WHEN r.porciones > 1 THEN r.costo_total / r.porciones ELSE r.costo_total END, 0),
                ma.costo
              )::float8 AS costo_unitario
         FROM ventas v
         LEFT JOIN maxi_articles ma ON ma.business_id = $4 AND ma.articulo_id = v.article_id
         LEFT JOIN LATERAL (
           SELECT costo_total, porciones FROM recetas
            WHERE business_id = $4 AND article_id = v.article_id AND active
            ORDER BY id DESC LIMIT 1
         ) r ON true
     )
     SELECT rubro,
            COUNT(*)::int AS articulos_vendidos,
            COALESCE(SUM(unidades), 0)::float8 AS unidades,
            COALESCE(SUM(venta_total), 0)::float8 AS venta_total,
            COALESCE(SUM(CASE WHEN costo_unitario > 0 THEN venta_total ELSE 0 END), 0)::float8 AS venta_con_costo,
            COALESCE(SUM(CASE WHEN costo_unitario > 0 THEN unidades * costo_unitario ELSE 0 END), 0)::float8 AS costo_teorico
       FROM enriq
      GROUP BY rubro
      ORDER BY venta_total DESC`,
    params
  );

  const totalVenta = rows.reduce((s, r) => s + Number(r.venta_total || 0), 0);
  const totalVentaConCosto = rows.reduce((s, r) => s + Number(r.venta_con_costo || 0), 0);
  const totalCosto = rows.reduce((s, r) => s + Number(r.costo_teorico || 0), 0);

  return {
    negocio: { id: ctx.businessId, nombre: ctx.businessName },
    sucursal: suc.nombre,
    periodo: { desde, hasta },
    resumen: {
      venta_total: red(totalVenta, 2),
      venta_con_costo: red(totalVentaConCosto, 2),
      cobertura_costo_pct: totalVenta > 0 ? red((totalVentaConCosto / totalVenta) * 100, 1) : 0,
      costo_teorico_total: red(totalCosto, 2),
      margen_bruto_teorico: red(totalVentaConCosto - totalCosto, 2),
      food_cost_teorico_pct: totalVentaConCosto > 0 ? red((totalCosto / totalVentaConCosto) * 100, 1) : null,
    },
    rubros: rows.map((r) => {
      const vt = Number(r.venta_total) || 0;
      const vcc = Number(r.venta_con_costo) || 0;
      const ct = Number(r.costo_teorico) || 0;
      return {
        rubro: r.rubro,
        articulos_vendidos: Number(r.articulos_vendidos) || 0,
        unidades: red(r.unidades, 2),
        venta_total: red(vt, 2),
        participacion_ventas_pct: totalVenta > 0 ? red((vt / totalVenta) * 100, 1) : 0,
        cobertura_costo_pct: vt > 0 ? red((vcc / vt) * 100, 1) : 0,
        costo_teorico: red(ct, 2),
        margen_bruto: vcc > 0 ? red(vcc - ct, 2) : null,
        food_cost_pct: vcc > 0 ? red((ct / vcc) * 100, 1) : null,
        margen_pct: vcc > 0 ? red(((vcc - ct) / vcc) * 100, 1) : null,
      };
    }),
  };
}

// ═══════════════════════════════════════════════════════════════════════════
// 6) compras_por_proveedor
// ═══════════════════════════════════════════════════════════════════════════
async function comprasPorProveedor(baseCtx, args = {}, db = pool) {
  const ctx = await resolverNegocioObjetivo(baseCtx, args.business_id, db);
  exigirCapacidad(ctx, 'canSeeCompras', 'Tu usuario no tiene permiso para consultar compras por proveedor.');

  const hoy = hoyArIso();
  const desde = validarFechaIso(args.desde, primerDiaMesAr(hoy));
  const hasta = validarFechaIso(args.hasta, hoy);
  if (desde > hasta) throw new ErrorAccesoMcp('rango_invalido', 'La fecha "desde" no puede ser mayor que "hasta".');

  const limite = Math.max(1, Math.min(50, Math.round(Number(args.limite) || 25)));
  const suc = await resolverSucursal(ctx.businessId, args.sucursal_id, db);
  const params = [ctx.businessId, desde, hasta, limite];

  const { rows } = await db.query(
    `WITH base AS (
       SELECT COALESCE(
                NULLIF(TRIM(sup.nombre), ''),
                NULLIF(TRIM(sup.razon_social), ''),
                CASE WHEN pu.proveedor_id IS NOT NULL THEN 'Proveedor #' || pu.proveedor_id::text ELSE 'Sin proveedor' END
              ) AS proveedor,
              split_part(COALESCE(pu.factura_key, ''), '~', 1) AS comprobante,
              COALESCE(i.nombre, NULLIF(TRIM(pi.referencia), ''), 'Insumo') AS insumo,
              (COALESCE(pi.precio_total, pi.precio * pi.cantidad, 0)
                + COALESCE(pi.iva_total_item, 0)
                + COALESCE(pi.imp_int_total, 0))::float8 AS total_con_imp
         FROM purchase_items pi
         LEFT JOIN purchases pu ON pu.id = pi.purchase_id AND pu.business_id = pi.business_id
         LEFT JOIN suppliers sup ON sup.business_id = pu.business_id AND sup.id = pu.proveedor_id
         LEFT JOIN insumos i ON i.id = pi.insumo_id
        WHERE pi.business_id = $1
          AND pi.fecha BETWEEN $2::date AND $3::date
     ),
     por_prov AS (
       SELECT proveedor,
              COUNT(DISTINCT NULLIF(comprobante, ''))::int AS comprobantes,
              COUNT(*)::int AS renglones,
              COALESCE(SUM(total_con_imp), 0)::float8 AS total_comprado
         FROM base
        GROUP BY proveedor
        ORDER BY total_comprado DESC
        LIMIT $4
     ),
     top_ins AS (
       SELECT proveedor, insumo, COALESCE(SUM(total_con_imp), 0)::float8 AS total,
              ROW_NUMBER() OVER (PARTITION BY proveedor ORDER BY SUM(total_con_imp) DESC) AS rn
         FROM base
        WHERE proveedor IN (SELECT proveedor FROM por_prov)
        GROUP BY proveedor, insumo
     )
     SELECT pp.proveedor, pp.comprobantes, pp.renglones, pp.total_comprado,
            COALESCE(
              (SELECT json_agg(json_build_object('insumo', ti.insumo, 'total', ROUND(ti.total::numeric, 2)) ORDER BY ti.rn)
                 FROM top_ins ti WHERE ti.proveedor = pp.proveedor AND ti.rn <= 5),
              '[]'::json
            ) AS principales_insumos
       FROM por_prov pp
      ORDER BY pp.total_comprado DESC`,
    params
  );

  const totalGeneral = red(rows.reduce((s, r) => s + Number(r.total_comprado || 0), 0), 2);
  return {
    negocio: { id: ctx.businessId, nombre: ctx.businessName },
    sucursal: suc.nombre,
    periodo: { desde, hasta },
    total_comprado: totalGeneral,
    proveedores: rows.map((r) => ({
      proveedor: r.proveedor,
      comprobantes: Number(r.comprobantes) || 0,
      renglones: Number(r.renglones) || 0,
      total_comprado: red(r.total_comprado, 2),
      participacion_pct: totalGeneral > 0 ? red((Number(r.total_comprado) / totalGeneral) * 100, 1) : 0,
      principales_insumos: Array.isArray(r.principales_insumos) ? r.principales_insumos : [],
    })),
  };
}

// ═══════════════════════════════════════════════════════════════════════════
// 7) gastos_por_concepto (reutiliza obtenerPivot del Panel de Gestión)
// ═══════════════════════════════════════════════════════════════════════════
async function gastosPorConcepto(baseCtx, args = {}, db = pool) {
  const ctx = await resolverNegocioObjetivo(baseCtx, args.business_id, db);
  exigirCapacidad(ctx, 'canSeeResultados', 'Tu usuario no tiene permiso para consultar gastos ni resultados.');

  const hoy = hoyArIso();
  const anioDefault = Number(hoy.slice(0, 4));
  const mesDefault = Number(hoy.slice(5, 7));
  const anio = Number.isInteger(Number(args.anio)) && Number(args.anio) >= 2020 && Number(args.anio) <= 2100
    ? Number(args.anio)
    : anioDefault;

  let months;
  if (Array.isArray(args.meses) && args.meses.length) {
    months = [...new Set(args.meses.map(Number).filter((m) => Number.isInteger(m) && m >= 1 && m <= 12))];
  } else if (args.mes != null && Number.isInteger(Number(args.mes)) && Number(args.mes) >= 1 && Number(args.mes) <= 12) {
    months = [Number(args.mes)];
  } else {
    months = [mesDefault];
  }
  if (!months.length) months = [mesDefault];

  const modo = String(args.modo || 'economica').toLowerCase() === 'financiera' ? 'financiera' : 'economica';
  const suc = await resolverSucursal(ctx.businessId, args.sucursal_id, db);

  const pivot = await obtenerPivot({
    organizationId: ctx.organizationId,
    businessId: ctx.businessId,
    params: {
      year: anio,
      sucursal: suc.sucursalParam,
      months,
      vista: 'resultados',
      agrupacion: 'concepto',
      modo,
    },
  });

  const resumen = resumirGastosPivot(pivot, { canSeeRrhh: ctx.caps.canSeeRrhh });
  return {
    negocio: { id: ctx.businessId, nombre: ctx.businessName },
    sucursal: suc.nombre,
    anio,
    meses: months,
    modo,
    ...resumen,
  };
}

module.exports = {
  ErrorAccesoMcp,
  esRubroRrhh,
  resumirGastosPivot,
  resolverNegocioObjetivo,
  resolverPrincipalArticulos,
  listarNegocios,
  ventasPorPeriodo,
  articulosMasVendidos,
  foodCostArticulo,
  margenPorRubro,
  comprasPorProveedor,
  gastosPorConcepto,
};
