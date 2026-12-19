// services/mcp/mcpSqlService.js
//
// Conector de IA (MCP) · Etapa 2 (#244): Consulta libre de SOLO LECTURA sobre vistas seguras `mcp_ro`.
//
// Defensa en profundidad (5 capas independientes):
//   1) Validador SQL estricto en Node: solo una única sentencia SELECT / WITH ... SELECT,
//      sin comentarios, sin palabras de escritura/DDL/admin/funciones peligrosas y verificando
//      que 100 % de las fuentes en FROM/JOIN sean CTEs propios o vistas permitidas del catálogo
//      para las capacidades de ESTE usuario (nunca tablas crudas de `public`, ni pg_catalog).
//   2) Pool dedicado de solo lectura (`MCP_RO_DATABASE_URL` si está configurado) + transacción
//      `BEGIN TRANSACTION READ ONLY` cerrada siempre con `ROLLBACK`.
//   3) `SET LOCAL ROLE lazarillo_mcp_ro` (si el rol existe en Postgres: cero permisos en `public`,
//      solo `SELECT` en `mcp_ro`) + `SET LOCAL search_path = mcp_ro`.
//   4) Aislamiento por fila en Postgres: `set_config('lazarillo.mcp_*', ..., true)` local a la
//      transacción — todas las vistas `mcp_ro.v_*` filtran por `business_id` y capacidades
//      (Staff sin plata, sin RRHH sin sueldos; fail-closed si falta alguna variable).
//   5) Protección de rendimiento: `statement_timeout` (5 s por defecto, máx. 10 s), `lock_timeout`
//      (1 s) y envoltura `LIMIT` automática (200 filas por defecto, máx. 500).
'use strict';

const { Pool } = require('pg');
const poolPrincipal = require('../../config/db');
const {
  ErrorAccesoMcp,
  resolverNegocioObjetivo,
  resolverPrincipalArticulos,
} = require('./mcpDataService');

const MAX_SQL_LEN = 4000;
const DEFAULT_LIMIT = 200;
const MAX_LIMIT = 500;
const DEFAULT_TIMEOUT_MS = Math.min(10000, Math.max(1000, Number(process.env.MCP_SQL_TIMEOUT_MS) || 5000));

let roPoolInstance = null;
function obtenerPoolSoloLectura(dbOverride = null) {
  if (dbOverride) return dbOverride;
  const roUrl = String(process.env.MCP_RO_DATABASE_URL || '').trim();
  if (!roUrl) return poolPrincipal;
  if (!roPoolInstance) {
    roPoolInstance = new Pool({
      connectionString: roUrl,
      ssl: process.env.PGSSL === 'false' ? false : { rejectUnauthorized: false },
      max: 5,
      idleTimeoutMillis: 30000,
    });
  }
  return roPoolInstance;
}

// Catálogo oficial de vistas seguras en el esquema `mcp_ro`.
const VISTAS_CATALOGO = Object.freeze({
  v_sucursales: {
    descripcion: 'Sucursales activas del negocio.',
    disponible: () => true,
    columnas: [
      { nombre: 'sucursal_id', tipo: 'bigint' },
      { nombre: 'nombre', tipo: 'text' },
    ],
  },
  v_articulos: {
    descripcion: 'Artículos de venta con código del POS, rubro, subrubro y precio de lista.',
    disponible: (caps) => Boolean(caps?.canSeeRecetas),
    columnas: [
      { nombre: 'articulo_id', tipo: 'integer' },
      { nombre: 'codigo_pos', tipo: 'text' },
      { nombre: 'nombre', tipo: 'text' },
      { nombre: 'rubro', tipo: 'text' },
      { nombre: 'subrubro', tipo: 'text' },
      { nombre: 'precio_lista', tipo: 'numeric', soloPlata: true },
      { nombre: 'costo_pos', tipo: 'numeric', soloPlata: true },
      { nombre: 'activo', tipo: 'boolean' },
    ],
  },
  v_recetas: {
    descripcion: 'Recetas activas de artículos con porciones y costo.',
    disponible: (caps) => Boolean(caps?.canSeeRecetas),
    columnas: [
      { nombre: 'receta_id', tipo: 'bigint' },
      { nombre: 'articulo_id', tipo: 'integer' },
      { nombre: 'nombre', tipo: 'text' },
      { nombre: 'porciones', tipo: 'integer' },
      { nombre: 'costo_total', tipo: 'numeric', soloPlata: true },
      { nombre: 'costo_unitario', tipo: 'numeric', soloPlata: true },
      { nombre: 'objetivo_food_cost_pct', tipo: 'numeric', soloPlata: true },
    ],
  },
  v_receta_ingredientes: {
    descripcion: 'Ingredientes de cada receta activa con cantidades, unidad y costo del renglón.',
    disponible: (caps) => Boolean(caps?.canSeeRecetas),
    columnas: [
      { nombre: 'receta_id', tipo: 'bigint' },
      { nombre: 'articulo_id', tipo: 'integer' },
      { nombre: 'receta_nombre', tipo: 'text' },
      { nombre: 'ingrediente', tipo: 'text' },
      { nombre: 'cantidad', tipo: 'numeric' },
      { nombre: 'unidad', tipo: 'text' },
      { nombre: 'costo_unitario', tipo: 'numeric', soloPlata: true },
      { nombre: 'costo_renglon', tipo: 'numeric', soloPlata: true },
    ],
  },
  v_ventas_diarias: {
    descripcion: 'Ventas diarias totales del negocio por sucursal (misma fuente del Panel de Gestión).',
    disponible: (caps) => Boolean(caps?.canSeeVentas && caps?.canSeeMoney),
    columnas: [
      { nombre: 'fecha', tipo: 'date' },
      { nombre: 'sucursal_id', tipo: 'bigint' },
      { nombre: 'sucursal', tipo: 'text' },
      { nombre: 'venta_total', tipo: 'numeric', soloPlata: true },
      { nombre: 'cubiertos', tipo: 'numeric' },
    ],
  },
  v_ventas_articulos: {
    descripcion: 'Ventas diarias por artículo (unidades y facturación).',
    disponible: (caps) => Boolean(caps?.canSeeVentas || caps?.canSeeRecetas),
    columnas: [
      { nombre: 'fecha', tipo: 'date' },
      { nombre: 'articulo_id', tipo: 'integer' },
      { nombre: 'articulo', tipo: 'text' },
      { nombre: 'rubro', tipo: 'text' },
      { nombre: 'subrubro', tipo: 'text' },
      { nombre: 'unidades', tipo: 'numeric' },
      { nombre: 'venta_total', tipo: 'numeric', soloPlata: true },
    ],
  },
  v_compras: {
    descripcion: 'Compras de insumos registradas (proveedor, comprobante, insumo, cantidad, neto y total con impuestos).',
    disponible: (caps) => Boolean(caps?.canSeeCompras && caps?.canSeeMoney),
    columnas: [
      { nombre: 'fecha', tipo: 'date' },
      { nombre: 'comprobante', tipo: 'text' },
      { nombre: 'proveedor', tipo: 'text' },
      { nombre: 'insumo', tipo: 'text' },
      { nombre: 'unidad', tipo: 'text' },
      { nombre: 'cantidad', tipo: 'numeric' },
      { nombre: 'precio_unitario', tipo: 'numeric', soloPlata: true },
      { nombre: 'neto_total', tipo: 'numeric', soloPlata: true },
      { nombre: 'total_con_impuestos', tipo: 'numeric', soloPlata: true },
    ],
  },
  v_gastos: {
    descripcion: 'Gastos del Panel de Gestión por fecha, rubro, concepto y proveedor (excluye automáticamente RRHH/sueldos si el usuario no tiene permiso de RRHH).',
    disponible: (caps) => Boolean(caps?.canSeeResultados && caps?.canSeeMoney),
    columnas: [
      { nombre: 'fecha', tipo: 'date' },
      { nombre: 'sucursal_id', tipo: 'bigint' },
      { nombre: 'sucursal', tipo: 'text' },
      { nombre: 'rubro_codigo', tipo: 'text' },
      { nombre: 'rubro', tipo: 'text' },
      { nombre: 'concepto_codigo', tipo: 'text' },
      { nombre: 'concepto', tipo: 'text' },
      { nombre: 'proveedor', tipo: 'text' },
      { nombre: 'comprobante', tipo: 'text' },
      { nombre: 'importe', tipo: 'numeric', soloPlata: true },
      { nombre: 'observacion', tipo: 'text' },
    ],
  },
});

const PALABRAS_PROHIBIDAS_RE = /\b(insert|update|delete|drop|alter|create|truncate|grant|revoke|copy|call|do|execute|prepare|deallocate|set|reset|show|lock|vacuum|analyze|cluster|reindex|comment|security|discard|listen|notify|unlisten|load|import|checkpoint|merge|into|pg_sleep|pg_read_file|pg_read_binary_file|pg_ls_dir|pg_stat_file|pg_terminate_backend|pg_cancel_backend|pg_reload_conf|dblink|dblink_exec|current_setting|set_config|pg_catalog|information_schema)\b/i;

const PREFIJO_PELIGROSO_RE = /\b(pg_[a-z0-9_]+|lo_[a-z0-9_]+|public\s*\.)/i;
const FOR_LOCK_RE = /\bfor\s+(update|no\s+key\s+update|share|key\s+share)\b/i;

/**
 * Reemplaza literales de string '...' por '' para analizar estructura SQL sin falsos positivos ni escapes.
 */
function stripStringLiterals(sql) {
  let out = '';
  let inSingle = false;
  for (let i = 0; i < sql.length; i += 1) {
    const ch = sql[i];
    if (inSingle) {
      if (ch === "'" && sql[i + 1] === "'") {
        i += 1;
        continue;
      }
      if (ch === "'") {
        inSingle = false;
        out += "''";
      }
      continue;
    }
    if (ch === "'") {
      inSingle = true;
      continue;
    }
    out += ch;
  }
  if (inSingle) return null; // comilla sin cerrar
  return out;
}

/**
 * Extrae nombres de CTE definidos en WITH cte1 AS (...), cte2 AS (...)
 */
function extraerCtes(sqlSinStrings) {
  const ctes = new Set();
  const re = /(?:^|\bwith\b|,)\s*(?:recursive\s+)?([a-z_][a-z0-9_]*)\s*(?:\([^)]*\)\s*)?\bas\s*(?:(?:not\s+)?materialized\s+)?\(/gi;
  let m;
  while ((m = re.exec(sqlSinStrings)) !== null) {
    ctes.add(m[1].toLowerCase());
  }
  return ctes;
}

/**
 * Extrae todas las referencias después de FROM o JOIN que no sean subqueries ni EXTRACT(... FROM ...).
 */
function extraerFuentesTabla(sqlSinStrings) {
  const fuentes = [];
  // Enmascarar EXTRACT(... FROM ...) y TRIM(... FROM ...) para que no se confundan con cláusulas FROM.
  const limpio = sqlSinStrings
    .replace(/\bextract\s*\([^)]*\)/gi, 'extract_expr()')
    .replace(/\btrim\s*\([^)]*\)/gi, 'trim_expr()')
    .replace(/\boverlay\s*\([^)]*\)/gi, 'overlay_expr()')
    .replace(/\bsubstring\s*\([^)]*\)/gi, 'substring_expr()');

  const re = /\b(?:from|join)\s+(?!\()("?[a-z_][a-z0-9_]*"?(?:\s*\.\s*"?[a-z_][a-z0-9_]*"?)?)/gi;
  let m;
  while ((m = re.exec(limpio)) !== null) {
    const raw = m[1].replace(/\s+/g, '').replace(/"/g, '').toLowerCase();
    fuentes.push(raw);
  }
  return fuentes;
}

function vistasHabilitadasPara(caps) {
  const set = new Set();
  for (const [nombre, def] of Object.entries(VISTAS_CATALOGO)) {
    if (def.disponible(caps)) set.add(nombre);
  }
  return set;
}

/**
 * Valida una consulta SQL libre del conector MCP.
 * Función pura (100 % testeable sin BD).
 */
function validarSqlLibreMcp(sqlRaw, vistasPermitidas) {
  const original = String(sqlRaw || '').trim();
  if (!original) {
    throw new ErrorAccesoMcp('sql_vacio', 'Tenés que enviar una consulta SELECT en el parámetro "sql".');
  }
  if (original.length > MAX_SQL_LEN) {
    throw new ErrorAccesoMcp('sql_muy_largo', `La consulta no puede superar los ${MAX_SQL_LEN} caracteres.`);
  }
  // Rechazar comentarios SQL y dollar-quoting (evita ocultar sentencias)
  if (/--|\/\*|\*\//.test(original) || /\$\$|\$[a-z_][a-z0-9_]*\$/i.test(original)) {
    throw new ErrorAccesoMcp('sql_no_permitido', 'No se permiten comentarios ni bloques dollar-quoted en consultas SQL.');
  }

  // Permitir como máximo un punto y coma final
  const sinFinal = original.replace(/;\s*$/, '').trim();
  const sinStrings = stripStringLiterals(sinFinal);
  if (sinStrings === null) {
    throw new ErrorAccesoMcp('sql_invalido', 'Hay una comilla simple sin cerrar en la consulta.');
  }
  if (sinStrings.includes(';')) {
    throw new ErrorAccesoMcp('sql_multiple', 'Solo se permite una única consulta SELECT por llamada.');
  }

  if (!/^(select|with)\b/i.test(sinStrings)) {
    throw new ErrorAccesoMcp('sql_solo_select', 'Solo se permiten consultas de lectura (SELECT o WITH ... SELECT).');
  }

  if (PALABRAS_PROHIBIDAS_RE.test(sinStrings) || PREFIJO_PELIGROSO_RE.test(sinStrings) || FOR_LOCK_RE.test(sinStrings)) {
    throw new ErrorAccesoMcp(
      'sql_no_permitido',
      'La consulta contiene operaciones, esquemas o funciones no permitidas en modo solo lectura.'
    );
  }

  const ctes = extraerCtes(sinStrings);
  const fuentes = extraerFuentesTabla(sinStrings);
  if (!fuentes.length) {
    throw new ErrorAccesoMcp('sql_sin_vista', 'La consulta debe leer desde al menos una vista habilitada de mcp_ro.');
  }

  const vistasUsadas = new Set();
  for (const src of fuentes) {
    if (ctes.has(src)) continue;
    let vista = src;
    if (src.includes('.')) {
      const [schema, name] = src.split('.');
      if (schema !== 'mcp_ro') {
        throw new ErrorAccesoMcp(
          'esquema_no_permitido',
          `Solo podés consultar las vistas del esquema mcp_ro (fuente bloqueada: ${src}).`
        );
      }
      vista = name;
    }
    if (!Object.prototype.hasOwnProperty.call(VISTAS_CATALOGO, vista)) {
      throw new ErrorAccesoMcp(
        'tabla_no_permitida',
        `La tabla o vista "${src}" no existe en el catálogo seguro de solo lectura. Usá describir_vistas_sql para ver las vistas disponibles.`
      );
    }
    if (!vistasPermitidas.has(vista)) {
      throw new ErrorAccesoMcp(
        'sin_permiso_vista',
        `Tu usuario no tiene permiso para consultar la vista "${vista}" en este negocio.`
      );
    }
    vistasUsadas.add(vista);
  }

  if (!vistasUsadas.size) {
    throw new ErrorAccesoMcp('sql_sin_vista', 'La consulta debe referenciar al menos una vista del catálogo mcp_ro.');
  }

  return {
    sqlLimpio: sinFinal,
    vistasUsadas: [...vistasUsadas],
  };
}

let tieneRolRoCache = null;
async function existeRolSoloLectura(client) {
  if (tieneRolRoCache !== null) return tieneRolRoCache;
  try {
    const { rows } = await client.query(`SELECT 1 FROM pg_roles WHERE rolname = 'lazarillo_mcp_ro' LIMIT 1`);
    tieneRolRoCache = rows.length > 0;
  } catch {
    tieneRolRoCache = false;
  }
  return tieneRolRoCache;
}

// ═══════════════════════════════════════════════════════════════════════════
// Tool 8: describir_vistas_sql
// ═══════════════════════════════════════════════════════════════════════════
async function describirVistasSql(baseCtx, args = {}, db = poolPrincipal) {
  const ctx = await resolverNegocioObjetivo(baseCtx, args.business_id, db);
  const permitidas = vistasHabilitadasPara(ctx.caps);

  // Chequear qué vistas existen realmente en esta instancia (ej. Panel de Gestión)
  let existentes = new Set(Object.keys(VISTAS_CATALOGO));
  try {
    const { rows } = await db.query(
      `SELECT table_name FROM information_schema.views WHERE table_schema = 'mcp_ro'`
    );
    if (rows.length) existentes = new Set(rows.map((r) => r.table_name));
  } catch { /* fallback al catálogo completo */ }

  const vistas = [];
  for (const [nombre, def] of Object.entries(VISTAS_CATALOGO)) {
    if (!permitidas.has(nombre) || !existentes.has(nombre)) continue;
    const columnas = def.columnas
      .filter((c) => !c.soloPlata || ctx.caps.canSeeMoney)
      .map((c) => ({ nombre: c.nombre, tipo: c.tipo }));
    vistas.push({
      vista: nombre,
      esquema: 'mcp_ro',
      descripcion: def.descripcion,
      columnas,
    });
  }

  return {
    negocio: { id: ctx.businessId, nombre: ctx.businessName },
    reglas: {
      solo_lectura: true,
      timeout_ms: DEFAULT_TIMEOUT_MS,
      limite_filas_defecto: DEFAULT_LIMIT,
      limite_filas_maximo: MAX_LIMIT,
      filtro_negocio_automatico: true,
      rrhh_visible: Boolean(ctx.caps.canSeeRrhh),
      nota: 'Todas las vistas ya vienen filtradas automáticamente por tu negocio y tus permisos. Nunca necesitás ni podés acceder a tablas crudas.',
    },
    vistas,
  };
}

// ═══════════════════════════════════════════════════════════════════════════
// Tool 9: consultar_datos_sql
// ═══════════════════════════════════════════════════════════════════════════
async function consultarDatosSql(baseCtx, args = {}, dbOverride = null) {
  const ctx = await resolverNegocioObjetivo(baseCtx, args.business_id, dbOverride || poolPrincipal);
  const permitidas = vistasHabilitadasPara(ctx.caps);
  const { sqlLimpio, vistasUsadas } = validarSqlLibreMcp(args.sql, permitidas);

  const limite = Math.max(1, Math.min(MAX_LIMIT, Math.round(Number(args.limite) || DEFAULT_LIMIT)));
  const principalId = await resolverPrincipalArticulos(
    ctx.businessId,
    ctx.organizationId,
    ctx.createdFrom,
    dbOverride || poolPrincipal
  );

  const db = obtenerPoolSoloLectura(dbOverride);
  const client = await db.connect();
  const t0 = Date.now();

  try {
    await client.query('BEGIN TRANSACTION READ ONLY');
    await client.query(`SET LOCAL statement_timeout = '${DEFAULT_TIMEOUT_MS}ms'`);
    await client.query(`SET LOCAL lock_timeout = '1000ms'`);

    // Variables de sesión locales a la transacción (RLS lógico en todas las vistas mcp_ro.v_*)
    const gucs = [
      ['lazarillo.mcp_business_id', String(ctx.businessId)],
      ['lazarillo.mcp_articles_business_id', String(principalId)],
      ['lazarillo.mcp_organization_id', ctx.organizationId ? String(ctx.organizationId) : ''],
      ['lazarillo.mcp_can_see_money', ctx.caps.canSeeMoney ? '1' : '0'],
      ['lazarillo.mcp_can_see_ventas', ctx.caps.canSeeVentas ? '1' : '0'],
      ['lazarillo.mcp_can_see_recetas', ctx.caps.canSeeRecetas ? '1' : '0'],
      ['lazarillo.mcp_can_see_compras', ctx.caps.canSeeCompras ? '1' : '0'],
      ['lazarillo.mcp_can_see_resultados', ctx.caps.canSeeResultados ? '1' : '0'],
      ['lazarillo.mcp_can_see_rrhh', ctx.caps.canSeeRrhh ? '1' : '0'],
    ];
    for (const [k, v] of gucs) {
      await client.query(`SELECT set_config($1, $2, true)`, [k, v]);
    }

    // Capa de motor Postgres: bajar al rol de solo lectura sin acceso a `public` si está disponible
    if (!process.env.MCP_RO_DATABASE_URL && await existeRolSoloLectura(client)) {
      await client.query('SET LOCAL ROLE lazarillo_mcp_ro');
    }
    await client.query('SET LOCAL search_path = mcp_ro');

    const wrappedSql = `SELECT * FROM (${sqlLimpio}) AS _mcp_q LIMIT $1`;
    const result = await client.query(wrappedSql, [limite + 1]);
    const truncado = result.rows.length > limite;
    const filas = truncado ? result.rows.slice(0, limite) : result.rows;
    const columnas = (result.fields || []).map((f) => f.name);

    return {
      negocio: { id: ctx.businessId, nombre: ctx.businessName },
      vistas_consultadas: vistasUsadas,
      filas_devueltas: filas.length,
      truncado,
      limite_filas: limite,
      tiempo_ms: Date.now() - t0,
      columnas,
      filas,
    };
  } catch (err) {
    if (err instanceof ErrorAccesoMcp) throw err;
    if (err?.code === '57014') {
      throw new ErrorAccesoMcp(
        'sql_timeout',
        `La consulta superó el tiempo máximo permitido (${Math.round(DEFAULT_TIMEOUT_MS / 1000)} s). Acotá el rango de fechas o agregá filtros.`
      );
    }
    if (err?.code === '42501') {
      throw new ErrorAccesoMcp('sql_sin_permiso', 'La consulta intentó acceder a un objeto fuera de las vistas de solo lectura.');
    }
    if (err?.code === '25006') {
      throw new ErrorAccesoMcp('sql_solo_lectura', 'Operación rechazada: la sesión es estrictamente de solo lectura.');
    }
    throw new ErrorAccesoMcp('sql_error', `Error al ejecutar la consulta SQL: ${err?.message || 'revisá la sintaxis y los nombres de columnas.'}`);
  } finally {
    await client.query('ROLLBACK').catch(() => {});
    client.release();
  }
}

module.exports = {
  VISTAS_CATALOGO,
  DEFAULT_LIMIT,
  MAX_LIMIT,
  DEFAULT_TIMEOUT_MS,
  vistasHabilitadasPara,
  validarSqlLibreMcp,
  describirVistasSql,
  consultarDatosSql,
};
