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

const { z } = require('zod');
const { McpServer } = require('@modelcontextprotocol/sdk/server/mcp.js');
const { StreamableHTTPServerTransport } = require('@modelcontextprotocol/sdk/server/streamableHttp.js');
const { autenticarTokenMcp } = require('./mcpAuthService');
const data = require('./mcpDataService');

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
function crearServidorMcpParaContexto(ctx, deps = data) {
  const server = new McpServer(
    { name: 'lazarillo-mcp', version: '1.0.0' },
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

/**
 * Handler Express para POST /mcp (Streamable HTTP stateless).
 */
async function handleMcpPost(req, res) {
  const rawToken = extraerTokenDeRequest(req);
  if (!rawToken) {
    return res.status(401).json({
      jsonrpc: '2.0',
      error: { code: -32001, message: 'Falta el token de autenticación (Authorization: Bearer lzmcp_...).' },
      id: req.body?.id ?? null,
    });
  }

  const auth = await autenticarTokenMcp(rawToken);
  if (!auth.ok) {
    return res.status(401).json({
      jsonrpc: '2.0',
      error: { code: -32001, message: auth.message || 'Token de IA inválido o revocado.' },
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

function montarRutasMcpHttp(app) {
  // CORS abierto para conectores remotos MCP (Claude / ChatGPT / Gemini / clientes MCP).
  app.use('/mcp', (req, res, next) => {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'POST, GET, DELETE, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Accept, Authorization, Mcp-Session-Id, Mcp-Protocol-Version, X-Lazarillo-Mcp-Token');
    res.setHeader('Access-Control-Expose-Headers', 'Mcp-Session-Id, Mcp-Protocol-Version');
    if (req.method === 'OPTIONS') return res.status(204).end();
    next();
  });

  app.get('/mcp/health', (_req, res) => {
    res.json({ ok: true, service: 'lazarillo-mcp', version: '1.0.0', mode: 'read-only', transport: 'streamable-http' });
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
