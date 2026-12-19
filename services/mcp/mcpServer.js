// services/mcp/mcpServer.js
//
// Servidor MCP oficial (@modelcontextprotocol/sdk, transporte Streamable HTTP) de Lazarillo.
// Etapa 1 (#243): SOLO LECTURA. Todas las herramientas tienen readOnlyHint: true y ejecutan
// consultas acotadas al negocio y permisos del usuario autenticado.
//
// Se puede usar:
//   - Montado en /mcp dentro del Backend principal (app.js), y/o
//   - Como servicio independiente en Render (ver Backend/mcpServer.js → mcp.lazarillo.com.ar/mcp).
'use strict';

const express = require('express');
const { z } = require('zod');
const { McpServer } = require('@modelcontextprotocol/sdk/server/mcp.js');
const { StreamableHTTPServerTransport } = require('@modelcontextprotocol/sdk/server/streamableHttp.js');
const { autenticarTokenMcp } = require('./mcpAuthService');
const data = require('./mcpDataService');
const sqlSvc = require('./mcpSqlService');
const oauth = require('./mcpOAuthService');

const DEPS_DEFAULT = {
  ...data,
  describirVistasSql: sqlSvc.describirVistasSql,
  consultarDatosSql: sqlSvc.consultarDatosSql,
};

const READ_ONLY_ANNOTATIONS = Object.freeze({
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
});

function responderTool(payload) {
  return {
    content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }],
  };
}

function responderErrorTool(err) {
  const msg = err?.message || 'No se pudo completar la consulta.';
  return {
    isError: true,
    content: [{ type: 'text', text: JSON.stringify({ error: err?.code || 'mcp_error', mensaje: msg }) }],
  };
}

function wrapTool(fn) {
  return async (args) => {
    try {
      return responderTool(await fn(args || {}));
    } catch (e) {
      if (e?.code) return responderErrorTool(e);
      console.error('[mcp] error en tool:', e?.message || e);
      return responderErrorTool({ code: 'error_interno', message: 'Error interno al consultar los datos del negocio.' });
    }
  };
}

/**
 * Construye una instancia de McpServer vinculada al contexto de un usuario autenticado.
 * Lista de herramientas 100 % de solo lectura.
 */
function crearServidorMcpParaContexto(ctx, deps = DEPS_DEFAULT) {
  const server = new McpServer(
    { name: 'lazarillo-mcp', version: '2.0.0' },
    { capabilities: { tools: {} } }
  );

  server.registerTool(
    'listar_negocios',
    {
      title: 'Listar negocios y sucursales',
      description: 'Devuelve los negocios y sucursales a los que tu usuario tiene acceso con el Conector de IA, junto con las áreas habilitadas para consultar.',
      inputSchema: {},
      annotations: READ_ONLY_ANNOTATIONS,
    },
    wrapTool(() => deps.listarNegocios(ctx))
  );

  server.registerTool(
    'ventas_por_periodo',
    {
      title: 'Ventas por período y sucursal',
      description: 'Consulta las ventas del negocio por período y sucursal (mismos números que la app) e incluye la proyección única de cierre del mes en curso.',
      inputSchema: {
        business_id: z.number().int().positive().optional().describe('ID del negocio (opcional; si se omite usa el negocio de la conexión).'),
        sucursal_id: z.union([z.number().int().nonnegative(), z.string()]).optional().describe('ID de sucursal, "principal" o "todas" (opcional).'),
        desde: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional().describe('Fecha inicio YYYY-MM-DD (por defecto inicio del mes actual).'),
        hasta: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional().describe('Fecha fin YYYY-MM-DD (por defecto hoy).'),
        incluir_proyeccion: z.boolean().optional().describe('Si incluir la proyección de cierre del mes actual (default true).'),
      },
      annotations: READ_ONLY_ANNOTATIONS,
    },
    wrapTool((args) => deps.ventasPorPeriodo(ctx, args))
  );

  server.registerTool(
    'articulos_mas_vendidos',
    {
      title: 'Artículos más vendidos',
      description: 'Ranking de artículos más vendidos en un período, con unidades, facturación, participación % y food cost cuando corresponde.',
      inputSchema: {
        business_id: z.number().int().positive().optional().describe('ID del negocio (opcional).'),
        sucursal_id: z.union([z.number().int().nonnegative(), z.string()]).optional().describe('ID de sucursal, "principal" o "todas" (opcional).'),
        desde: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional().describe('Fecha inicio YYYY-MM-DD.'),
        hasta: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional().describe('Fecha fin YYYY-MM-DD.'),
        limite: z.number().int().min(1).max(50).optional().describe('Cantidad máxima de artículos (1 a 50, default 20).'),
      },
      annotations: READ_ONLY_ANNOTATIONS,
    },
    wrapTool((args) => deps.articulosMasVendidos(ctx, args))
  );

  server.registerTool(
    'food_cost_articulo',
    {
      title: 'Food cost de un artículo',
      description: 'Devuelve precio de venta, costo de receta, food cost %, margen bruto e ingredientes de uno o más artículos buscados por nombre o código.',
      inputSchema: {
        business_id: z.number().int().positive().optional().describe('ID del negocio (opcional).'),
        busqueda: z.string().min(1).max(120).optional().describe('Nombre o código del POS del artículo (ej. "Smash Burger" o "227").'),
        articulo_id: z.number().int().optional().describe('ID exacto del artículo si ya se conoce.'),
      },
      annotations: READ_ONLY_ANNOTATIONS,
    },
    wrapTool((args) => deps.foodCostArticulo(ctx, args))
  );

  server.registerTool(
    'margen_por_rubro',
    {
      title: 'Margen y food cost por rubro',
      description: 'Agrupa las ventas de un período por rubro, calculando costo teórico, margen bruto en pesos y % y cobertura de recetas.',
      inputSchema: {
        business_id: z.number().int().positive().optional().describe('ID del negocio (opcional).'),
        sucursal_id: z.union([z.number().int().nonnegative(), z.string()]).optional().describe('ID de sucursal, "principal" o "todas" (opcional).'),
        desde: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional().describe('Fecha inicio YYYY-MM-DD.'),
        hasta: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional().describe('Fecha fin YYYY-MM-DD.'),
      },
      annotations: READ_ONLY_ANNOTATIONS,
    },
    wrapTool((args) => deps.margenPorRubro(ctx, args))
  );

  server.registerTool(
    'compras_por_proveedor',
    {
      title: 'Compras por proveedor',
      description: 'Resume las compras de insumos de un período agrupadas por proveedor, con impuestos incluidos y los principales insumos comprados a cada uno.',
      inputSchema: {
        business_id: z.number().int().positive().optional().describe('ID del negocio (opcional).'),
        sucursal_id: z.union([z.number().int().nonnegative(), z.string()]).optional().describe('ID de sucursal, "principal" o "todas" (opcional).'),
        desde: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional().describe('Fecha inicio YYYY-MM-DD.'),
        hasta: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional().describe('Fecha fin YYYY-MM-DD.'),
        limite: z.number().int().min(1).max(50).optional().describe('Cantidad máxima de proveedores (1 a 50, default 25).'),
      },
      annotations: READ_ONLY_ANNOTATIONS,
    },
    wrapTool((args) => deps.comprasPorProveedor(ctx, args))
  );

  server.registerTool(
    'gastos_por_concepto',
    {
      title: 'Gastos por rubro y concepto',
      description: 'Consulta los gastos del negocio por rubro y concepto usando los mismos números del Panel de Gestión (excluye sueldos si el usuario no tiene permiso de RRHH).',
      inputSchema: {
        business_id: z.number().int().positive().optional().describe('ID del negocio (opcional).'),
        sucursal_id: z.union([z.number().int().nonnegative(), z.string()]).optional().describe('ID de sucursal, "principal" o "todas" (opcional).'),
        anio: z.number().int().min(2020).max(2100).optional().describe('Año (ej. 2026; por defecto año actual).'),
        mes: z.number().int().min(1).max(12).optional().describe('Mes 1..12 (opcional; por defecto mes actual).'),
        meses: z.array(z.number().int().min(1).max(12)).optional().describe('Lista de meses 1..12 para consultar varios meses juntos.'),
        modo: z.enum(['economica', 'financiera']).optional().describe('Vista económica (por fecha de factura, default) o financiera (por fecha de pago).'),
      },
      annotations: READ_ONLY_ANNOTATIONS,
    },
    wrapTool((args) => deps.gastosPorConcepto(ctx, args))
  );

  server.registerTool(
    'describir_vistas_sql',
    {
      title: 'Listar vistas SQL seguras disponibles',
      description: 'Devuelve las vistas de solo lectura (esquema mcp_ro) y columnas que tu usuario puede consultar libremente con consultar_datos_sql. Todas filtran automáticamente por tu negocio y permisos.',
      inputSchema: {
        business_id: z.number().int().positive().optional().describe('ID del negocio (opcional).'),
      },
      annotations: READ_ONLY_ANNOTATIONS,
    },
    wrapTool((args) => (deps.describirVistasSql || sqlSvc.describirVistasSql)(ctx, args))
  );

  server.registerTool(
    'consultar_datos_sql',
    {
      title: 'Consulta SQL libre de solo lectura sobre vistas seguras',
      description: 'Ejecuta una consulta SELECT de solo lectura sobre las vistas seguras del esquema mcp_ro (nunca tablas crudas). Filtrada automáticamente por tu negocio y permisos, con timeout de 5 s y tope de filas. Consultá primero describir_vistas_sql.',
      inputSchema: {
        sql: z.string().min(6).max(4000).describe('Sentencia SELECT o WITH ... SELECT usando únicamente vistas de mcp_ro (ej.: SELECT rubro, SUM(venta_total) FROM v_ventas_articulos WHERE fecha >= CURRENT_DATE - 30 GROUP BY rubro ORDER BY 2 DESC).'),
        business_id: z.number().int().positive().optional().describe('ID del negocio (opcional).'),
        limite: z.number().int().min(1).max(500).optional().describe('Tope máximo de filas a devolver (1 a 500, default 200).'),
      },
      annotations: READ_ONLY_ANNOTATIONS,
    },
    wrapTool((args) => (deps.consultarDatosSql || sqlSvc.consultarDatosSql)(ctx, args))
  );

  return server;
}

function extraerTokenDeRequest(req) {
  const auth = String(req.headers?.authorization || '').trim();
  if (/^Bearer\s+/i.test(auth)) return auth.replace(/^Bearer\s+/i, '').trim();
  const headerAlt = String(req.headers?.['x-lazarillo-mcp-token'] || '').trim();
  if (headerAlt) return headerAlt;
  const qTok = String(req.query?.token || '').trim();
  if (qTok) return qTok;
  return '';
}

function wwwAuthenticateHeader(req) {
  const origin = oauth.baseOriginDe(req);
  return `Bearer realm="lazarillo-mcp", resource_metadata="${origin}/.well-known/oauth-protected-resource"`;
}

/**
 * Handler Express para POST /mcp (Streamable HTTP stateless).
 */
async function handleMcpPost(req, res) {
  const rawToken = extraerTokenDeRequest(req);
  if (!rawToken) {
    res.setHeader('WWW-Authenticate', wwwAuthenticateHeader(req));
    return res.status(401).json({
      jsonrpc: '2.0',
      error: { code: -32001, message: 'Falta el token de autenticación (Authorization: Bearer lzmcp_... o login OAuth 2.0).' },
      id: req.body?.id ?? null,
    });
  }

  const auth = await autenticarTokenMcp(rawToken);
  if (!auth.ok) {
    res.setHeader('WWW-Authenticate', wwwAuthenticateHeader(req));
    return res.status(401).json({
      jsonrpc: '2.0',
      error: { code: -32001, message: auth.message || 'Token de IA inválido, expirado o revocado.' },
      id: req.body?.id ?? null,
    });
  }

  const server = crearServidorMcpParaContexto(auth.ctx);
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
  res.on('close', () => {
    transport.close().catch(() => {});
    server.close().catch(() => {});
  });

  try {
    await server.connect(transport);
    await transport.handleRequest(req, res, req.body);
  } catch (err) {
    console.error('[mcp] error en handleRequest:', err?.message || err);
    if (!res.headersSent) {
      res.status(500).json({
        jsonrpc: '2.0',
        error: { code: -32603, message: 'Error interno del servidor MCP.' },
        id: req.body?.id ?? null,
      });
    }
  }
}

function handleMcpMethodNotAllowed(_req, res) {
  res.status(405).set('Allow', 'POST, OPTIONS').json({
    jsonrpc: '2.0',
    error: { code: -32000, message: 'Usá POST /mcp (modo stateless Streamable HTTP).' },
    id: null,
  });
}

function corsAbiertoMcp(req, res, next) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'POST, GET, DELETE, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Accept, Authorization, Mcp-Session-Id, Mcp-Protocol-Version, X-Lazarillo-Mcp-Token');
  res.setHeader('Access-Control-Expose-Headers', 'Mcp-Session-Id, Mcp-Protocol-Version, WWW-Authenticate');
  if (req.method === 'OPTIONS') return res.status(204).end();
  return next();
}

function montarRutasMcpHttp(app) {
  const urlencoded = express.urlencoded({ extended: false });

  // Descubrimiento OAuth 2.0 / 2.1 estándar de MCP (RFC 9728 + RFC 8414)
  app.use('/.well-known', corsAbiertoMcp);
  app.get('/.well-known/oauth-protected-resource', (req, res) => {
    res.json(oauth.metadataRecursoProtegido(req));
  });
  app.get('/.well-known/oauth-protected-resource/mcp', (req, res) => {
    res.json(oauth.metadataRecursoProtegido(req));
  });
  app.get('/.well-known/oauth-authorization-server', (req, res) => {
    res.json(oauth.metadataServidorOAuth(req));
  });

  // CORS abierto para conectores remotos MCP (Claude / ChatGPT / Gemini / clientes MCP).
  app.use('/mcp', corsAbiertoMcp);

  app.get('/mcp/health', (req, res) => {
    const front = oauth.frontendBaseUrl(req);
    res.json({
      ok: true,
      service: 'lazarillo-mcp',
      version: '2.0.0',
      mode: 'read-only',
      transport: 'streamable-http',
      oauth: true,
      sql_views: true,
      directory_ready: true,
      docs_url: `${front}/integraciones/conector-ia`,
      privacy_url: `${front}/privacidad`,
      support_url: 'https://wa.me/5491163989934',
    });
  });

  // Endpoints OAuth 2.0 MCP (RFC 7591 register, authorize -> frontend, token, revoke)
  app.post('/mcp/oauth/register', async (req, res) => {
    try {
      const r = await oauth.registrarClienteOAuth(req.body || {});
      if (!r.ok) return res.status(r.status || 400).json({ error: r.error, error_description: r.error_description });
      return res.status(r.status || 201).json(r.body);
    } catch (e) {
      console.error('[mcp-oauth] register error:', e?.message || e);
      return res.status(500).json({ error: 'server_error', error_description: 'No pudimos registrar el cliente MCP.' });
    }
  });

  app.get('/mcp/oauth/authorize', async (req, res) => {
    try {
      const val = await oauth.validarSolicitudAuthorize(req.query || {});
      if (!val.ok) {
        return res.status(400).json({ error: val.error, error_description: val.message });
      }
      const destino = new URL(`${oauth.frontendBaseUrl(req)}/mcp/autorizar`);
      for (const k of ['client_id', 'redirect_uri', 'response_type', 'scope', 'state', 'code_challenge', 'code_challenge_method']) {
        if (req.query?.[k]) destino.searchParams.set(k, String(req.query[k]));
      }
      return res.redirect(302, destino.toString());
    } catch (e) {
      console.error('[mcp-oauth] authorize error:', e?.message || e);
      return res.status(500).json({ error: 'server_error', error_description: 'Error al iniciar la autorización.' });
    }
  });

  app.post('/mcp/oauth/token', urlencoded, async (req, res) => {
    try {
      const r = await oauth.intercambiarTokenOAuth(req.body || {});
      res.setHeader('Cache-Control', 'no-store');
      res.setHeader('Pragma', 'no-cache');
      if (!r.ok) return res.status(r.status || 400).json({ error: r.error, error_description: r.error_description });
      return res.status(200).json(r.body);
    } catch (e) {
      console.error('[mcp-oauth] token error:', e?.message || e);
      return res.status(500).json({ error: 'server_error', error_description: 'Error al emitir el token OAuth.' });
    }
  });

  app.post('/mcp/oauth/revoke', urlencoded, async (req, res) => {
    try {
      await oauth.revocarTokenOAuth(req.body || {});
      return res.status(200).json({ ok: true });
    } catch (e) {
      console.error('[mcp-oauth] revoke error:', e?.message || e);
      return res.status(200).json({ ok: true });
    }
  });

  app.post('/mcp', handleMcpPost);
  app.get('/mcp', handleMcpMethodNotAllowed);
  app.delete('/mcp', handleMcpMethodNotAllowed);
}

module.exports = {
  READ_ONLY_ANNOTATIONS,
  crearServidorMcpParaContexto,
  extraerTokenDeRequest,
  handleMcpPost,
  montarRutasMcpHttp,
};
