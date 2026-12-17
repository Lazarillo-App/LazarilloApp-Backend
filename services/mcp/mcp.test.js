// services/mcp/mcp.test.js
// Tests unitarios y de protocolo MCP para Conector de IA · Etapa 1 (#243).
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const express = require('express');

const {
  generarTokenMcp,
  hashToken,
  prefixDeToken,
  resolverPermisoConectarIa,
  construirCapacidades,
  normalizarCliente,
} = require('./mcpAuthService');

const {
  ErrorAccesoMcp,
  esRubroRrhh,
  resumirGastosPivot,
} = require('./mcpDataService');

const {
  READ_ONLY_ANNOTATIONS,
  crearServidorMcpParaContexto,
  extraerTokenDeRequest,
} = require('./mcpServer');

const { StreamableHTTPServerTransport } = require('@modelcontextprotocol/sdk/server/streamableHttp.js');

// ---------------------------------------------------------------------------
// 1) Tokens y helpers
// ---------------------------------------------------------------------------
test('generarTokenMcp genera prefijo lzmcp_, hash SHA-256 determinístico y máscara segura', () => {
  const t1 = generarTokenMcp();
  const t2 = generarTokenMcp();

  assert.ok(t1.raw.startsWith('lzmcp_'));
  assert.ok(t1.raw.length >= 40);
  assert.notEqual(t1.raw, t2.raw);
  assert.equal(t1.hash, hashToken(t1.raw));
  assert.match(t1.hash, /^[0-9a-f]{64}$/);
  assert.equal(t1.prefix, prefixDeToken(t1.raw));
  assert.ok(!t1.prefix.includes(t1.raw), 'el prefijo no debe contener el token completo');
  assert.ok(t1.prefix.startsWith('lzmcp_'));
});

test('normalizarCliente acepta claude/chatgpt/gemini/otro y cae en claude', () => {
  assert.equal(normalizarCliente('Claude'), 'claude');
  assert.equal(normalizarCliente('CHATGPT'), 'chatgpt');
  assert.equal(normalizarCliente('gemini'), 'gemini');
  assert.equal(normalizarCliente('otro'), 'otro');
  assert.equal(normalizarCliente('desconocido'), 'claude');
  assert.equal(normalizarCliente(''), 'claude');
});

// ---------------------------------------------------------------------------
// 2) Permiso «Conectar IA»
// ---------------------------------------------------------------------------
test('resolverPermisoConectarIa: dueño habilitado por defecto; admin/staff deshabilitados; override manda', () => {
  assert.equal(resolverPermisoConectarIa('owner', null), true);
  assert.equal(resolverPermisoConectarIa('admin', null), false);
  assert.equal(resolverPermisoConectarIa('staff', null), false);
  assert.equal(resolverPermisoConectarIa(null, true), false);

  // Overrides explícitos del dueño
  assert.equal(resolverPermisoConectarIa('owner', false), false);
  assert.equal(resolverPermisoConectarIa('admin', true), true);
  assert.equal(resolverPermisoConectarIa('staff', true), true);
});

// ---------------------------------------------------------------------------
// 3) Capacidades por rol, secciones y módulos ocultos
// ---------------------------------------------------------------------------
test('construirCapacidades: dueño sin módulos ocultos puede ver todas las áreas', () => {
  const caps = construirCapacidades({ role: 'owner', permisos: null, modulosOcultos: [] });
  assert.equal(caps.isOwner, true);
  assert.equal(caps.canSeeMoney, true);
  assert.equal(caps.canSeeVentas, true);
  assert.equal(caps.canSeeRecetas, true);
  assert.equal(caps.canSeeFoodCost, true);
  assert.equal(caps.canSeeCompras, true);
  assert.equal(caps.canSeeResultados, true);
  assert.equal(caps.canSeeRrhh, true);
});

test('construirCapacidades: Staff nunca ve plata, ventas, food cost, compras, resultados ni RRHH', () => {
  const caps = construirCapacidades({ role: 'staff', permisos: null, modulosOcultos: [] });
  assert.equal(caps.isStaff, true);
  assert.equal(caps.canSeeMoney, false);
  assert.equal(caps.canSeeVentas, false);
  assert.equal(caps.canSeeFoodCost, false);
  assert.equal(caps.canSeeCompras, false);
  assert.equal(caps.canSeeResultados, false);
  assert.equal(caps.canSeeRrhh, false);
  assert.equal(caps.canSeeRecetas, true);
});

test('construirCapacidades: admin sin RRHH no ve sueldos; con tarjeta.ventas oculta no ve ventas', () => {
  const permisosSinRrhh = {
    secciones: { resultados: 'ver', recetas: 'editar', carga: 'editar' },
    ocultos: ['tarjeta.ventas'],
  };
  const caps = construirCapacidades({ role: 'admin', permisos: permisosSinRrhh, modulosOcultos: [] });
  assert.equal(caps.canSeeMoney, true);
  assert.equal(caps.canSeeVentas, false);
  assert.equal(caps.canSeeResultados, true);
  assert.equal(caps.canSeeCompras, true);
  assert.equal(caps.canSeeRrhh, false);
});

test('construirCapacidades: admin con ADMINISTRACION_DEFAULT oculta ventas y resultados pero ve recetas y compras', () => {
  const { ADMINISTRACION_DEFAULT } = require('../auth/permisos');
  const caps = construirCapacidades({ role: 'admin', permisos: ADMINISTRACION_DEFAULT, modulosOcultos: [] });
  assert.equal(caps.canSeeMoney, true);
  assert.equal(caps.canSeeVentas, false);
  assert.equal(caps.canSeeResultados, false);
  assert.equal(caps.canSeeRecetas, true);
  assert.equal(caps.canSeeCompras, true);
  assert.equal(caps.canSeeRrhh, true);
});

test('construirCapacidades: modulos_ocultos bloquea módulos incluso al dueño', () => {
  const caps = construirCapacidades({ role: 'owner', permisos: null, modulosOcultos: ['rrhh', 'compras'] });
  assert.equal(caps.canSeeRrhh, false);
  assert.equal(caps.canSeeCompras, false);
  assert.equal(caps.canSeeVentas, true);
  assert.equal(caps.canSeeResultados, true);
});

// ---------------------------------------------------------------------------
// 4) Filtro RRHH en gastos del Panel de Gestión
// ---------------------------------------------------------------------------
test('resumirGastosPivot oculta rubro RRHH/sueldos cuando canSeeRrhh=false y recalcula total', () => {
  const pivotMock = {
    rows: [
      {
        rubroCodigo: '1',
        nombre: 'Mercadería',
        rowTotal: 1500000,
        children: [{ nombre: 'Carnicería', rowTotal: 1000000 }, { nombre: 'Verdulería', rowTotal: 500000 }],
      },
      {
        rubroCodigo: '3',
        nombre: 'Gastos en personal',
        rowTotal: 900000,
        children: [{ nombre: 'Sueldos cocina', rowTotal: 900000 }],
      },
      {
        rubroCodigo: '4',
        nombre: 'Servicios',
        rowTotal: 250000,
        children: [{ nombre: 'Luz', rowTotal: 250000 }],
      },
    ],
  };

  assert.equal(esRubroRrhh(pivotMock.rows[1]), true);
  assert.equal(esRubroRrhh(pivotMock.rows[0]), false);

  const sinRrhh = resumirGastosPivot(pivotMock, { canSeeRrhh: false });
  assert.equal(sinRrhh.rrhh_oculto_por_permiso, true);
  assert.equal(sinRrhh.total_gastos, 1750000);
  assert.equal(sinRrhh.rubros.length, 2);
  assert.ok(sinRrhh.rubros.every((r) => !esRubroRrhh({ rubroCodigo: r.codigo, nombre: r.rubro })));

  const conRrhh = resumirGastosPivot(pivotMock, { canSeeRrhh: true });
  assert.equal(conRrhh.rrhh_oculto_por_permiso, false);
  assert.equal(conRrhh.total_gastos, 2650000);
  assert.equal(conRrhh.rubros.length, 3);
});

// ---------------------------------------------------------------------------
// 5) Extracción de token HTTP
// ---------------------------------------------------------------------------
test('extraerTokenDeRequest lee Bearer, header alternativo y query token', () => {
  assert.equal(extraerTokenDeRequest({ headers: { authorization: 'Bearer lzmcp_abc' } }), 'lzmcp_abc');
  assert.equal(extraerTokenDeRequest({ headers: { authorization: 'bearer lzmcp_xyz' } }), 'lzmcp_xyz');
  assert.equal(extraerTokenDeRequest({ headers: { 'x-lazarillo-mcp-token': 'lzmcp_hdr' } }), 'lzmcp_hdr');
  assert.equal(extraerTokenDeRequest({ headers: {}, query: { token: 'lzmcp_qry' } }), 'lzmcp_qry');
  assert.equal(extraerTokenDeRequest({ headers: {} }), '');
});

// ---------------------------------------------------------------------------
// 6) Protocolo MCP Streamable HTTP (solo lectura + 7 herramientas + multi-POS)
// ---------------------------------------------------------------------------
test('servidor MCP expone las 7 herramientas de solo lectura y ejecuta tools/call por Streamable HTTP', async () => {
  const ctxMock = {
    userId: 1,
    businessId: 210,
    businessName: 'COMERCIO',
    role: 'owner',
    caps: construirCapacidades({ role: 'owner' }),
  };

  const llamadas = [];
  const depsMock = {
    listarNegocios: async () => ({ negocios: [{ id: 210, nombre: 'COMERCIO' }] }),
    ventasPorPeriodo: async (_ctx, args) => {
      llamadas.push({ tool: 'ventas_por_periodo', args });
      return { negocio: { id: 210, nombre: 'COMERCIO' }, total_vendido: 1234567 };
    },
    articulosMasVendidos: async () => ({ articulos: [] }),
    foodCostArticulo: async () => ({ articulos: [] }),
    margenPorRubro: async () => ({ rubros: [] }),
    comprasPorProveedor: async () => {
      throw new ErrorAccesoMcp('sin_permiso_area', 'Sin permiso de compras');
    },
    gastosPorConcepto: async () => ({ rubros: [] }),
  };

  const app = express();
  app.use(express.json());
  app.post('/mcp', async (req, res) => {
    const server = crearServidorMcpParaContexto(ctxMock, depsMock);
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true,
    });
    res.on('close', () => {
      transport.close().catch(() => {});
      server.close().catch(() => {});
    });
    await server.connect(transport);
    await transport.handleRequest(req, res, req.body);
  });

  const httpServer = http.createServer(app);
  await new Promise((resolve) => httpServer.listen(0, '127.0.0.1', resolve));
  const { port } = httpServer.address();
  const url = `http://127.0.0.1:${port}/mcp`;

  async function rpc(method, params = {}, id = 1) {
    const resp = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id, method, params }),
    });
    assert.equal(resp.status, 200);
    return resp.json();
  }

  try {
    // 1) initialize
    const init = await rpc('initialize', {
      protocolVersion: '2025-03-26',
      capabilities: {},
      clientInfo: { name: 'test-client', version: '1.0.0' },
    }, 1);
    assert.equal(init.result?.serverInfo?.name, 'lazarillo-mcp');

    // 2) tools/list
    const lista = await rpc('tools/list', {}, 2);
    const tools = lista.result?.tools || [];
    const nombres = tools.map((t) => t.name).sort();
    assert.deepEqual(nombres, [
      'articulos_mas_vendidos',
      'compras_por_proveedor',
      'food_cost_articulo',
      'gastos_por_concepto',
      'listar_negocios',
      'margen_por_rubro',
      'ventas_por_periodo',
    ]);

    for (const t of tools) {
      assert.equal(t.annotations?.readOnlyHint, true, `${t.name} debe tener readOnlyHint=true`);
      assert.equal(t.annotations?.destructiveHint, false, `${t.name} debe tener destructiveHint=false`);
      assert.equal(READ_ONLY_ANNOTATIONS.readOnlyHint, true);
      assert.doesNotMatch(`${t.title || ''} ${t.description || ''}`, /maxirest/i, 'multi-POS: nunca mencionar MaxiRest');
    }

    // 3) tools/call exitoso
    const ventas = await rpc('tools/call', {
      name: 'ventas_por_periodo',
      arguments: { desde: '2026-12-01', hasta: '2026-12-17' },
    }, 3);
    assert.ok(!ventas.result?.isError);
    const parsedVentas = JSON.parse(ventas.result.content[0].text);
    assert.equal(parsedVentas.total_vendido, 1234567);
    assert.equal(llamadas.length, 1);
    assert.equal(llamadas[0].args.desde, '2026-12-01');

    // 4) tools/call con error de permisos controlado
    const comprasErr = await rpc('tools/call', {
      name: 'compras_por_proveedor',
      arguments: {},
    }, 4);
    assert.equal(comprasErr.result?.isError, true);
    const parsedErr = JSON.parse(comprasErr.result.content[0].text);
    assert.equal(parsedErr.error, 'sin_permiso_area');
  } finally {
    await new Promise((resolve) => httpServer.close(resolve));
  }
});
