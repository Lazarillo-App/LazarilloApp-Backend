// services/mcp/mcp.test.js
// Tests unitarios, de seguridad SQL/RLS, OAuth 2.0 PKCE y protocolo MCP · Etapas 1 y 2 (#243/#244).
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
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
  vistasHabilitadasPara,
  validarSqlLibreMcp,
} = require('./mcpSqlService');

const {
  esRedirectUriValida,
  inferirClienteDeNombre,
  verificarPkceS256,
  metadataRecursoProtegido,
  metadataServidorOAuth,
} = require('./mcpOAuthService');

const {
  READ_ONLY_ANNOTATIONS,
  crearServidorMcpParaContexto,
  extraerTokenDeRequest,
  montarRutasMcpHttp,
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
// 5) Etapa 2: Validador SQL libre sobre vistas seguras `mcp_ro`
// ---------------------------------------------------------------------------
test('validarSqlLibreMcp acepta SELECT y WITH sobre vistas habilitadas (incluyendo EXTRACT FROM y strings)', () => {
  const capsOwner = construirCapacidades({ role: 'owner' });
  const vistas = vistasHabilitadasPara(capsOwner);

  const r1 = validarSqlLibreMcp(
    `SELECT EXTRACT(MONTH FROM fecha) AS mes, SUM(venta_total) AS total
       FROM v_ventas_articulos
      WHERE rubro <> 'DROP TABLE'
      GROUP BY 1 ORDER BY 1;`,
    vistas
  );
  assert.deepEqual(r1.vistasUsadas, ['v_ventas_articulos']);
  assert.ok(!r1.sqlLimpio.endsWith(';'));

  const r2 = validarSqlLibreMcp(
    `WITH top_art AS (
       SELECT articulo_id, SUM(unidades) AS u FROM mcp_ro.v_ventas_articulos GROUP BY 1
     )
     SELECT a.nombre, t.u, r.costo_unitario
       FROM top_art t
       JOIN mcp_ro.v_articulos a ON a.articulo_id = t.articulo_id
       LEFT JOIN v_recetas r ON r.articulo_id = a.articulo_id
      ORDER BY t.u DESC`,
    vistas
  );
  assert.deepEqual(r2.vistasUsadas.sort(), ['v_articulos', 'v_recetas', 'v_ventas_articulos']);
});

test('validarSqlLibreMcp bloquea tablas crudas, escrituras, inyección, comentarios y vistas sin permiso', () => {
  const capsOwner = construirCapacidades({ role: 'owner' });
  const vistasOwner = vistasHabilitadasPara(capsOwner);

  const ataques = [
    'SELECT * FROM app_users',
    'SELECT * FROM public.app_users',
    'SELECT * FROM maxi_articles',
    'SELECT * FROM pg_catalog.pg_roles',
    'SELECT * FROM information_schema.tables',
    'DELETE FROM v_articulos',
    'UPDATE v_articulos SET nombre = \'x\'',
    'INSERT INTO v_articulos VALUES (1)',
    'DROP VIEW v_articulos',
    'SELECT * FROM v_articulos; SELECT 1',
    'SELECT * FROM v_articulos -- comentario',
    'SELECT /* hola */ * FROM v_articulos',
    'SELECT pg_sleep(10) FROM v_articulos',
    'SELECT current_setting(\'lazarillo.mcp_business_id\') FROM v_articulos',
    'SELECT set_config(\'lazarillo.mcp_business_id\', \'999\', true) FROM v_articulos',
    'SELECT * FROM v_articulos FOR UPDATE',
    'SELECT $$hola$$ FROM v_articulos',
  ];

  for (const sql of ataques) {
    assert.throws(
      () => validarSqlLibreMcp(sql, vistasOwner),
      (err) => err instanceof ErrorAccesoMcp,
      `Debió bloquear: ${sql}`
    );
  }

  // Staff no puede consultar v_compras, v_gastos ni v_ventas_diarias
  const capsStaff = construirCapacidades({ role: 'staff' });
  const vistasStaff = vistasHabilitadasPara(capsStaff);
  assert.equal(vistasStaff.has('v_compras'), false);
  assert.equal(vistasStaff.has('v_gastos'), false);
  assert.equal(vistasStaff.has('v_ventas_diarias'), false);
  assert.equal(vistasStaff.has('v_articulos'), true);

  assert.throws(
    () => validarSqlLibreMcp('SELECT * FROM v_gastos', vistasStaff),
    (err) => err instanceof ErrorAccesoMcp && err.code === 'sin_permiso_vista'
  );
  assert.throws(
    () => validarSqlLibreMcp('SELECT * FROM v_compras', vistasStaff),
    (err) => err instanceof ErrorAccesoMcp && err.code === 'sin_permiso_vista'
  );
});

// ---------------------------------------------------------------------------
// 6) Etapa 2: OAuth 2.0 / 2.1 PKCE S256 y metadata RFC 9728 / RFC 8414
// ---------------------------------------------------------------------------
test('OAuth 2.0 helpers: redirect_uri validation, PKCE S256 y discovery metadata', () => {
  assert.equal(esRedirectUriValida('https://claude.ai/api/mcp/auth_callback'), true);
  assert.equal(esRedirectUriValida('http://localhost:6274/oauth/callback'), true);
  assert.equal(esRedirectUriValida('http://127.0.0.1:8080/cb'), true);
  assert.equal(esRedirectUriValida('http://evil.com/cb'), false);
  assert.equal(esRedirectUriValida('https://claude.ai/cb#frag'), false);
  assert.equal(esRedirectUriValida('javascript:alert(1)'), false);

  assert.equal(inferirClienteDeNombre('Claude', 'https://claude.ai/cb'), 'claude');
  assert.equal(inferirClienteDeNombre('ChatGPT', ''), 'chatgpt');
  assert.equal(inferirClienteDeNombre('Google Gemini', ''), 'gemini');
  assert.equal(inferirClienteDeNombre('Inspector', ''), 'otro');

  // PKCE S256
  const verifier = crypto.randomBytes(32).toString('base64url'); // 43 chars
  const challenge = crypto.createHash('sha256').update(verifier, 'ascii').digest('base64url');
  assert.equal(verificarPkceS256(verifier, challenge), true);
  assert.equal(verificarPkceS256(`${verifier}x`, challenge), false);
  assert.equal(verificarPkceS256('corto', challenge), false);

  // Discovery metadata RFC 9728 + RFC 8414 (y enlaces públicos para directorio Claude)
  const fakeReq = { protocol: 'https', get: (h) => (h === 'host' ? 'mcp.lazarillo.com.ar' : '') };
  const prm = metadataRecursoProtegido(fakeReq);
  assert.equal(prm.resource, 'https://mcp.lazarillo.com.ar/mcp');
  assert.deepEqual(prm.authorization_servers, ['https://mcp.lazarillo.com.ar']);
  assert.ok(prm.scopes_supported.includes('offline_access'));
  assert.match(prm.resource_documentation, /\/integraciones\/conector-ia$/);
  assert.match(prm.policy_uri, /\/privacidad$/);

  const asm = metadataServidorOAuth(fakeReq);
  assert.equal(asm.issuer, 'https://mcp.lazarillo.com.ar');
  assert.equal(asm.authorization_endpoint, 'https://mcp.lazarillo.com.ar/mcp/oauth/authorize');
  assert.equal(asm.token_endpoint, 'https://mcp.lazarillo.com.ar/mcp/oauth/token');
  assert.equal(asm.registration_endpoint, 'https://mcp.lazarillo.com.ar/mcp/oauth/register');
  assert.deepEqual(asm.code_challenge_methods_supported, ['S256']);
  assert.match(asm.service_documentation, /\/integraciones\/conector-ia$/);
  assert.match(asm.policy_uri, /\/privacidad$/);
});

// ---------------------------------------------------------------------------
// 7) Extracción de token HTTP
// ---------------------------------------------------------------------------
test('extraerTokenDeRequest lee Bearer, header alternativo y query token', () => {
  assert.equal(extraerTokenDeRequest({ headers: { authorization: 'Bearer lzmcp_abc' } }), 'lzmcp_abc');
  assert.equal(extraerTokenDeRequest({ headers: { authorization: 'bearer lzmcp_xyz' } }), 'lzmcp_xyz');
  assert.equal(extraerTokenDeRequest({ headers: { 'x-lazarillo-mcp-token': 'lzmcp_hdr' } }), 'lzmcp_hdr');
  assert.equal(extraerTokenDeRequest({ headers: {}, query: { token: 'lzmcp_qry' } }), 'lzmcp_qry');
  assert.equal(extraerTokenDeRequest({ headers: {} }), '');
});

// ---------------------------------------------------------------------------
// 8) Protocolo MCP Streamable HTTP (9 herramientas solo lectura + OAuth discovery)
// ---------------------------------------------------------------------------
test('servidor MCP expone las 9 herramientas de solo lectura, discovery OAuth y 401 WWW-Authenticate', async () => {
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
    describirVistasSql: async () => ({ vistas: [{ vista: 'v_articulos' }] }),
    consultarDatosSql: async (_ctx, args) => ({ filas_devueltas: 1, filas: [{ sql: args.sql }] }),
  };

  const app = express();
  app.use(express.json());
  // Montar discovery OAuth + /mcp real para probar 401 WWW-Authenticate y .well-known
  montarRutasMcpHttp(app);
  // Endpoint paralelo con contexto mockeado para probar el protocolo JSON-RPC completo sin BD
  app.post('/mcp-mock', async (req, res) => {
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
  const base = `http://127.0.0.1:${port}`;

  async function rpc(method, params = {}, id = 1) {
    const resp = await fetch(`${base}/mcp-mock`, {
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
    // 0) Discovery OAuth (.well-known) + 401 WWW-Authenticate en /mcp sin token
    const rPrm = await fetch(`${base}/.well-known/oauth-protected-resource`);
    assert.equal(rPrm.status, 200);
    const prmJson = await rPrm.json();
    assert.ok(prmJson.resource.endsWith('/mcp'));

    const rAsm = await fetch(`${base}/.well-known/oauth-authorization-server`);
    assert.equal(rAsm.status, 200);
    const asmJson = await rAsm.json();
    assert.ok(asmJson.registration_endpoint.endsWith('/mcp/oauth/register'));

    const rUnauth = await fetch(`${base}/mcp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
    });
    assert.equal(rUnauth.status, 401);
    assert.match(rUnauth.headers.get('www-authenticate') || '', /resource_metadata=/);

    // 1) initialize
    const init = await rpc('initialize', {
      protocolVersion: '2025-03-26',
      capabilities: {},
      clientInfo: { name: 'test-client', version: '1.0.0' },
    }, 1);
    assert.equal(init.result?.serverInfo?.name, 'lazarillo-mcp');

    // 2) tools/list (9 herramientas)
    const lista = await rpc('tools/list', {}, 2);
    const tools = lista.result?.tools || [];
    const nombres = tools.map((t) => t.name).sort();
    assert.deepEqual(nombres, [
      'articulos_mas_vendidos',
      'compras_por_proveedor',
      'consultar_datos_sql',
      'describir_vistas_sql',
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

    // 3) tools/call exitoso (ventas + SQL libre)
    const ventas = await rpc('tools/call', {
      name: 'ventas_por_periodo',
      arguments: { desde: '2026-12-01', hasta: '2026-12-18' },
    }, 3);
    assert.ok(!ventas.result?.isError);
    const parsedVentas = JSON.parse(ventas.result.content[0].text);
    assert.equal(parsedVentas.total_vendido, 1234567);
    assert.equal(llamadas.length, 1);

    const sqlRes = await rpc('tools/call', {
      name: 'consultar_datos_sql',
      arguments: { sql: 'SELECT * FROM v_articulos LIMIT 5' },
    }, 4);
    assert.ok(!sqlRes.result?.isError);
    assert.equal(JSON.parse(sqlRes.result.content[0].text).filas_devueltas, 1);

    // 4) tools/call con error de permisos controlado
    const comprasErr = await rpc('tools/call', {
      name: 'compras_por_proveedor',
      arguments: {},
    }, 5);
    assert.equal(comprasErr.result?.isError, true);
    const parsedErr = JSON.parse(comprasErr.result.content[0].text);
    assert.equal(parsedErr.error, 'sin_permiso_area');
  } finally {
    await new Promise((resolve) => httpServer.close(resolve));
  }
});
