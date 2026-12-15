// services/ia/iaCliente.test.js
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const gemini = require('./geminiProvider');
const ia = require('./iaCuotasService');
const iaImagen = require('./iaImagenService');
const iaFactura = require('./iaFacturaService');
const iaWebPrecios = require('./iaWebPreciosService');

test('geminiProvider.extractJSON extrae JSON limpio, con markdown o rodeado de texto', () => {
  assert.deepEqual(gemini.extractJSON('{"ok":true,"n":3}'), { ok: true, n: 3 });
  assert.deepEqual(gemini.extractJSON('```json\n[{"a":1}]\n```'), [{ a: 1 }]);
  assert.deepEqual(gemini.extractJSON('Resultado:\n{"precio": 1250.5}\nFin.'), { precio: 1250.5 });
  assert.equal(gemini.extractJSON('sin json'), null);
});

test('geminiProvider.estimarCostoUsd calcula costo transparente para texto, imagen y web', () => {
  const soloTexto = gemini.estimarCostoUsd({ tokensIn: 100000, tokensOut: 20000 });
  assert.equal(soloTexto, 0.15);
  const conFoto = gemini.estimarCostoUsd({ tokensIn: 1000, tokensOut: 0, imagenesSalida: 1 });
  assert.ok(conFoto >= 0.035 && conFoto < 0.04);
  const conWeb = gemini.estimarCostoUsd({ tokensIn: 2000, tokensOut: 1000, busquedasWeb: 2 });
  assert.ok(conWeb >= 0.028);
});

test('geminiProvider.clasificarErrorHttp clasifica clave inválida, cuota y error genérico', () => {
  assert.equal(gemini.clasificarErrorHttp(403, 'API key not valid').error, 'ia_clave_invalida');
  assert.equal(gemini.clasificarErrorHttp(400, 'API_KEY_INVALID').error, 'ia_clave_invalida');
  assert.equal(gemini.clasificarErrorHttp(429, 'RESOURCE_EXHAUSTED').error, 'ia_cuota_google_agotada');
  assert.equal(gemini.clasificarErrorHttp(503, 'Service unavailable').error, 'ia_error_proveedor');
});

test('geminiProvider.probarClave valida respuesta mock y devuelve 422-code en error de key', async () => {
  const okRes = await gemini.probarClave('AIzaSyFakeKey1234567890123', {
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      text: async () => JSON.stringify({
        candidates: [{ content: { parts: [{ text: 'OK' }] } }],
        usageMetadata: { promptTokenCount: 5, candidatesTokenCount: 2, totalTokenCount: 7 },
      }),
    }),
  });
  assert.equal(okRes.ok, true);
  assert.equal(okRes.usage.totalTokens, 7);

  const badRes = await gemini.probarClave('AIzaSyBadKey1234567890123', {
    fetchImpl: async () => ({
      ok: false,
      status: 400,
      text: async () => '{"error":{"message":"API key not valid"}}',
    }),
  });
  assert.equal(badRes.error, 'ia_clave_invalida');
});

test('geminiProvider hace fallback automatico cuando Google retira un modelo (404 NOT_FOUND)', async () => {
  const llamados = [];
  const res = await gemini.generarTexto({
    apiKey: 'AIzaSyFakeKey1234567890123',
    modelo: 'gemini-2.5-flash',
    parts: 'Hola',
    json: true,
    fetchImpl: async (url) => {
      llamados.push(url);
      if (url.includes('gemini-2.5-flash')) {
        return {
          ok: false,
          status: 404,
          text: async () => '{"error":{"code":404,"message":"This model models/gemini-2.5-flash is no longer available","status":"NOT_FOUND"}}',
        };
      }
      return {
        ok: true,
        status: 200,
        text: async () => JSON.stringify({
          candidates: [{ content: { parts: [{ text: '{"ok":true}' }] } }],
          usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 5, totalTokenCount: 15 },
        }),
      };
    },
  });
  assert.equal(res.ok, true);
  assert.equal(res.modelo, 'gemini-3.5-flash-lite');
  assert.deepEqual(res.json, { ok: true });
  assert.equal(llamados.length, 2);
});

test('iaCuotasService.resolverConfigEfectiva respeta jerarquía Organización -> Negocio', () => {
  const soloOrg = ia.resolverConfigEfectiva({
    orgCfg: { api_key_enc: 'ENC_ORG', api_key_ult4: '1111', activa: true, perfil: 'estandar', tope_tokens_dia: 350000, tope_imagenes_dia: 6 },
    bizCfg: null,
  });
  assert.equal(soloOrg.origenClave, 'organizacion');
  assert.equal(soloOrg.apiKeyUlt4, '1111');
  assert.equal(soloOrg.tope_tokens_dia, 350000);

  const bizSinClave = ia.resolverConfigEfectiva({
    orgCfg: { api_key_enc: 'ENC_ORG', api_key_ult4: '1111', activa: true, perfil: 'estandar', tope_tokens_dia: 350000 },
    bizCfg: { api_key_enc: null, activa: true, perfil: 'basico', tope_tokens_dia: 120000, tope_imagenes_dia: 2 },
  });
  assert.equal(bizSinClave.origenClave, 'organizacion');
  assert.equal(bizSinClave.tope_tokens_dia, 120000);
  assert.equal(bizSinClave.tope_imagenes_dia, 2);

  const bizConClave = ia.resolverConfigEfectiva({
    orgCfg: { api_key_enc: 'ENC_ORG', api_key_ult4: '1111', activa: true },
    bizCfg: { api_key_enc: 'ENC_BIZ', api_key_ult4: '9999', activa: true, perfil: 'intensivo', tope_tokens_dia: 800000 },
  });
  assert.equal(bizConClave.origenClave, 'negocio');
  assert.equal(bizConClave.apiKeyUlt4, '9999');
});

test('iaCuotasService.evaluarDisponibilidad frena tope diario de función, tokens y sucursal', () => {
  const efectiva = ia.resolverConfigEfectiva({
    orgCfg: {
      api_key_enc: 'ENC',
      api_key_ult4: '4321',
      activa: true,
      perfil: 'basico',
      tope_tokens_dia: 150000,
      tope_web_dia: 15,
      tope_imagenes_dia: 3,
      tope_facturas_dia: 15,
    },
    bizCfg: null,
  });

  // OK dentro de límites
  const ok = ia.evaluarDisponibilidad({
    efectiva,
    funcion: 'mejorar_imagen',
    usoHoyNegocio: { tokens: 10000, llamadasFuncion: 1 },
  });
  assert.equal(ok.permitido, true);
  assert.equal(ok.modo, 'propia');
  assert.equal(ok.restantesFuncion, 2);

  // Tope diario de función alcanzado
  const topeImg = ia.evaluarDisponibilidad({
    efectiva,
    funcion: 'mejorar_imagen',
    usoHoyNegocio: { tokens: 20000, llamadasFuncion: 3 },
  });
  assert.equal(topeImg.permitido, false);
  assert.equal(topeImg.motivo, 'tope_diario_funcion');

  // Tope diario de tokens alcanzado
  const topeTok = ia.evaluarDisponibilidad({
    efectiva,
    funcion: 'leer_factura',
    usoHoyNegocio: { tokens: 150000, llamadasFuncion: 2 },
  });
  assert.equal(topeTok.permitido, false);
  assert.equal(topeTok.motivo, 'tope_diario_tokens');

  // Tope por sucursal más estricto que el negocio
  const topeSuc = ia.evaluarDisponibilidad({
    efectiva,
    limiteSucursal: { activa: true, tope_imagenes_dia: 1, tope_tokens_dia: 50000 },
    funcion: 'mejorar_imagen',
    usoHoyNegocio: { tokens: 12000, llamadasFuncion: 1 },
    usoHoySucursal: { tokens: 12000, llamadasFuncion: 1 },
  });
  assert.equal(topeSuc.permitido, false);
  assert.equal(topeSuc.motivo, 'tope_diario_sucursal_funcion');

  // Sucursal pausada
  const sucPausada = ia.evaluarDisponibilidad({
    efectiva,
    limiteSucursal: { activa: false },
    funcion: 'web_precios',
  });
  assert.equal(sucPausada.permitido, false);
  assert.equal(sucPausada.motivo, 'ia_sucursal_pausada');
});

test('iaCuotasService.evaluarDisponibilidad maneja vista previa gratis (2 por función) y bloqueo al agotar', () => {
  const sinClave = ia.resolverConfigEfectiva({ orgCfg: null, bizCfg: null });

  const prev1 = ia.evaluarDisponibilidad({
    efectiva: sinClave,
    funcion: 'mejorar_imagen',
    previewsUsadosFuncion: 0,
    hayPreviewKey: true,
  });
  assert.equal(prev1.permitido, true);
  assert.equal(prev1.modo, 'preview');
  assert.equal(prev1.restantesPreview, 2);

  const agotado = ia.evaluarDisponibilidad({
    efectiva: sinClave,
    funcion: 'mejorar_imagen',
    previewsUsadosFuncion: 2,
    hayPreviewKey: true,
  });
  assert.equal(agotado.permitido, false);
  assert.equal(agotado.motivo, 'preview_agotado');

  const sinPreviewServer = ia.evaluarDisponibilidad({
    efectiva: sinClave,
    funcion: 'mejorar_imagen',
    previewsUsadosFuncion: 0,
    hayPreviewKey: false,
  });
  assert.equal(sinPreviewServer.permitido, false);
  assert.equal(sinPreviewServer.motivo, 'sin_clave_cliente');
});

test('iaCuotasService.sanearLimites acota valores extremos y aplica presets', () => {
  const preset = ia.sanearLimites({ perfil: 'estandar' });
  assert.equal(preset.tope_tokens_dia, 350000);
  assert.equal(preset.tope_imagenes_dia, 6);

  const custom = ia.sanearLimites({
    perfil: 'personalizado',
    presupuesto_mensual_usd: 9999,
    tope_tokens_dia: 100,
    tope_imagenes_dia: -5,
    tope_web_dia: 12,
    tope_facturas_dia: 20,
  });
  assert.equal(custom.presupuesto_mensual_usd, 500);
  assert.equal(custom.tope_tokens_dia, 5000);
  assert.equal(custom.tope_imagenes_dia, 0);
  assert.equal(custom.tope_web_dia, 12);
});

test('iaImagenService.esUrlPermitida acepta solo HTTPS de Cloudinary (anti-SSRF)', () => {
  assert.equal(iaImagen.esUrlPermitida('https://res.cloudinary.com/demo/image/upload/sample.jpg'), true);
  assert.equal(iaImagen.esUrlPermitida('http://res.cloudinary.com/demo/image/upload/sample.jpg'), false);
  assert.equal(iaImagen.esUrlPermitida('https://localhost/secret'), false);
  assert.equal(iaImagen.esUrlPermitida('https://evil.com/res.cloudinary.com/a.jpg'), false);
});

test('iaImagenService.construirPromptFoto incluye estilo, producto y regla de fidelidad', () => {
  const p = iaImagen.construirPromptFoto({ estilo: 'fondo_claro', nombreProducto: 'Empanada de carne', nota: 'sacar servilleta' });
  assert.match(p, /Empanada de carne/);
  assert.match(p, /delivery/i);
  assert.match(p, /NO agregues ingredientes/);
  assert.match(p, /sacar servilleta/);
});

test('iaImagenService.mejorarFotoReceta respeta modo preview (puede_guardar=false) y modo propia (puede_guardar=true)', async () => {
  let registrado = null;
  const mockGemini = {
    editarImagen: async () => ({
      ok: true,
      modelo: 'gemini-2.5-flash-image',
      imageBase64: Buffer.from('fake-png').toString('base64'),
      mimeType: 'image/png',
      usage: { tokensIn: 1200, tokensOut: 400 },
      costoEstimadoUsd: 0.036,
    }),
  };

  // Modo preview (sin clave propia): genera vista previa pero bloquea guardar
  const rPreview = await iaImagen.mejorarFotoReceta({
    businessId: 210,
    userId: 5,
    articuloId: 99,
    nombreProducto: 'Burger clásica',
    imageDataUrl: `data:image/jpeg;base64,${Buffer.from('orig').toString('base64')}`,
  }, {
    gemini: mockGemini,
    iaCuotas: {
      verificarDisponibilidad: async () => ({
        permitido: true,
        modo: 'preview',
        organizationId: 20,
        businessId: 210,
        branchId: null,
        apiKey: 'PREVIEW_KEY',
        modeloImagen: 'gemini-2.5-flash-image',
        restantesFuncion: 2,
      }),
      registrarUso: async (u) => { registrado = u; },
    },
  });
  assert.equal(rPreview.ok, true);
  assert.equal(rPreview.es_preview, true);
  assert.equal(rPreview.puede_guardar, false);
  assert.equal(rPreview.preview_restantes, 1);
  assert.match(rPreview.imageDataUrl, /^data:image\/png;base64,/);
  assert.equal(registrado.esPreview, true);
  assert.equal(registrado.funcion, 'mejorar_imagen');

  // Modo propia (con API key del cliente): habilita guardar
  const rPropia = await iaImagen.mejorarFotoReceta({
    businessId: 210,
    userId: 5,
    imageDataUrl: `data:image/jpeg;base64,${Buffer.from('orig').toString('base64')}`,
  }, {
    gemini: mockGemini,
    iaCuotas: {
      verificarDisponibilidad: async () => ({
        permitido: true,
        modo: 'propia',
        organizationId: 20,
        businessId: 210,
        branchId: null,
        apiKey: 'CLIENT_KEY',
        modeloImagen: 'gemini-2.5-flash-image',
        restantesFuncion: 3,
      }),
      registrarUso: async (u) => { registrado = u; },
    },
  });
  assert.equal(rPropia.ok, true);
  assert.equal(rPropia.es_preview, false);
  assert.equal(rPropia.puede_guardar, true);
  assert.equal(rPropia.restantes_hoy, 2);
});

test('iaFacturaService.cargarDocumentoFactura acepta fotos y PDF y rechaza formatos inválidos', () => {
  const okPdf = iaFactura.cargarDocumentoFactura({
    fileDataUrl: `data:application/pdf;base64,${Buffer.from('%PDF-1.4 test').toString('base64')}`,
  });
  assert.equal(okPdf.ok, true);
  assert.equal(okPdf.mimeType, 'application/pdf');

  const okImg = iaFactura.cargarDocumentoFactura({
    fileDataUrl: `data:image/jpg;base64,${Buffer.from('jpg-bytes').toString('base64')}`,
  });
  assert.equal(okImg.ok, true);
  assert.equal(okImg.mimeType, 'image/jpeg');

  const bad = iaFactura.cargarDocumentoFactura({
    fileDataUrl: `data:text/plain;base64,${Buffer.from('hola').toString('base64')}`,
  });
  assert.equal(bad.error, 'ia_archivo_invalido');
});

test('iaFacturaService.normalizarFacturaIA normaliza CUIT, fecha AR, montos y detecta diferencia de total', () => {
  const { factura, advertencias } = iaFactura.normalizarFacturaIA({
    proveedor: { nombre: 'Dist. Norte', cuit: '30712345678' },
    comprobante: { tipo: 'Factura A', prefijo: '12', numero: '4567', fecha: '14/12/2026', moneda: 'ARS' },
    renglones: [
      { descripcion: 'Muzzarella Barra', cantidad: 10, unidad: 'kg', precio_unitario: 8500, alicuota_iva: 21 },
    ],
    percepciones: [{ tipo: 'IIBB Buenos Aires', importe: 2550 }],
    total: 105400,
  });
  assert.equal(factura.proveedor.cuit, '30-71234567-8');
  assert.equal(factura.comprobante.tipo, 'FcA');
  assert.equal(factura.comprobante.prefijo, '0012');
  assert.equal(factura.comprobante.numero, '00004567');
  assert.equal(factura.comprobante.fecha, '2026-12-14');
  assert.equal(factura.renglones[0].neto, 85000);
  assert.equal(factura.percepciones[0].tipo, 'Perc. IIBB PBA');
  assert.equal(factura.total_calculado, 105400);
  assert.equal(advertencias.length, 0);

  // Si el total declarado difiere de la suma, avisa para revisar
  const { advertencias: advDiff } = iaFactura.normalizarFacturaIA({
    proveedor: { nombre: 'Dist. Norte', cuit: '30-71234567-8' },
    comprobante: { tipo: 'FcA', prefijo: '0001', numero: '00000001', fecha: '2026-12-14' },
    renglones: [{ descripcion: 'Aceite', cantidad: 2, precio_unitario: 5000, alicuota_iva: 21 }],
    total: 15000,
  });
  assert.ok(advDiff.some((m) => m.includes('difiere del total leído')));
});

test('iaFacturaService.leerFactura respeta modo preview vs propia y registra uso', async () => {
  let uso = null;
  const mockGemini = {
    generarTexto: async () => ({
      ok: true,
      modelo: 'gemini-2.5-flash',
      json: {
        proveedor: { nombre: 'Provifood SA', cuit: '30-70999888-7' },
        comprobante: { tipo: 'FcA', prefijo: '0003', numero: '00121683', fecha: '2026-12-10', moneda: 'ARS' },
        renglones: [{ descripcion: 'Barbacoa 3 kg', cantidad: 3, precio_unitario: 16000, neto: 48000, alicuota_iva: 21 }],
        percepciones: [],
        impuestos_internos: 0,
        total: 58080,
      },
      usage: { tokensIn: 1800, tokensOut: 450, totalTokens: 2250 },
      costoEstimadoUsd: 0.003,
    }),
  };
  const mockPool = {
    query: async (sql) => {
      if (sql.includes('gestion_proveedores')) {
        return { rows: [{ id: 77, nombre: 'PROVIFOOD', razon: 'PROVIFOOD SA', cuit: '30-70999888-7' }] };
      }
      if (sql.includes('FROM insumos')) {
        return { rows: [{ id: 12, codigo: '3963', nombre: 'Barbacoa 3 kg', medida: 'K' }] };
      }
      return { rows: [] };
    },
  };

  const rPrev = await iaFactura.leerFactura({
    businessId: 210,
    userId: 5,
    fileDataUrl: `data:image/jpeg;base64,${Buffer.from('fake-img').toString('base64')}`,
  }, {
    gemini: mockGemini,
    pool: mockPool,
    iaCuotas: {
      verificarDisponibilidad: async () => ({
        permitido: true, modo: 'preview', organizationId: 20, businessId: 210, branchId: null,
        apiKey: 'PREV', modeloTexto: 'gemini-2.5-flash', restantesFuncion: 2,
      }),
      registrarUso: async (u) => { uso = u; },
    },
  });
  assert.equal(rPrev.ok, true);
  assert.equal(rPrev.es_preview, true);
  assert.equal(rPrev.puede_aplicar, false);
  assert.equal(rPrev.factura.proveedor_match.id, 77);
  assert.equal(rPrev.factura.renglones[0].insumo_sugerido.codigo, '3963');
  assert.equal(uso.funcion, 'leer_factura');

  const rPropia = await iaFactura.leerFactura({
    businessId: 210,
    userId: 5,
    fileDataUrl: `data:application/pdf;base64,${Buffer.from('%PDF').toString('base64')}`,
  }, {
    gemini: mockGemini,
    pool: mockPool,
    iaCuotas: {
      verificarDisponibilidad: async () => ({
        permitido: true, modo: 'propia', organizationId: 20, businessId: 210, branchId: null,
        apiKey: 'CLIENT_KEY', modeloTexto: 'gemini-2.5-flash', restantesFuncion: 15,
      }),
      registrarUso: async () => {},
    },
  });
  assert.equal(rPropia.ok, true);
  assert.equal(rPropia.puede_aplicar, true);
  assert.equal(rPropia.restantes_hoy, 14);
});

test('iaWebPreciosService.calcularComparativaWeb calcula neto, envase, % diferencia y resumen determinístico', () => {
  const r = iaWebPrecios.calcularComparativaWeb({
    factorEnvase: 30, // ej. maple x30 huevos
    nuestroNetoUnit: 200, // $200/u neto -> $6000/maple neto
    nuestroConIvaUnit: 242, // 21% IVA
    proveedoresRaw: [
      {
        nombre: 'Distribuidora Sur',
        zona: 'CABA',
        tipo: 'distribuidora',
        precio: 6050, // con IVA 21% -> $5000 neto por maple (-16.67%)
        presentacion: 'maple x30',
        contenido: 30,
        iva: true,
        telefono: '1155554444',
        web: 'https://distsur.com.ar',
        fuente: 'https://distsur.com.ar/huevos',
      },
      {
        nombre: 'Mayorista Centro',
        zona: 'GBA',
        tipo: 'mayorista',
        precio: 7000, // sin IVA (+ IVA) -> $7000 neto (+16.67%)
        presentacion: 'maple x30',
        contenido: 30,
        iva: false,
        web: 'https://mayoristacentro.com.ar',
      },
      {
        nombre: 'Sin Fuente Ni Contacto',
        precio: 1000,
        contenido: 30,
      },
    ],
    fuentesGrounding: [{ titulo: 'Dist Sur', url: 'https://distsur.com.ar/huevos' }],
  });

  assert.equal(r.proveedores.length, 2);
  // Ordenado por neto más barato primero
  assert.equal(r.proveedores[0].nombre, 'Distribuidora Sur');
  assert.equal(r.proveedores[0].netoPorEnvase, 5000);
  assert.equal(r.proveedores[0].ahorroPorEnvase, 1000);
  assert.ok(r.proveedores[0].diferencia < -0.16 && r.proveedores[0].diferencia > -0.17);
  assert.equal(r.proveedores[1].netoPorEnvase, 7000);
  assert.equal(r.resumen.minimo_neto_envase, 5000);
  assert.equal(r.resumen.promedio_neto_envase, 6000);
  assert.equal(r.resumen.maximo_neto_envase, 7000);
  assert.equal(r.resumen.mejor_ahorro_envase, 1000);
  assert.equal(r.fuentes_web.length, 1);
});

test('iaWebPreciosService.buscarPreciosWeb usa caché 24h sin gastar cuota y soporta vista previa', async () => {
  iaWebPrecios.limpiarCache();
  let llamadasGemini = 0;
  let usosRegistrados = 0;

  const mockGemini = {
    generarTexto: async () => {
      llamadasGemini += 1;
      return {
        ok: true,
        modelo: 'gemini-2.5-flash',
        json: {
          proveedores: [{
            nombre: 'Avícola Norte',
            zona: 'Vicente López',
            tipo: 'productor',
            precio: 5445,
            presentacion: 'maple x30',
            contenido: 30,
            iva: true,
            telefono: '1144443333',
            web: 'https://avicolanorte.com.ar',
            fuente: 'https://avicolanorte.com.ar/lista',
          }],
        },
        fuentes: [{ titulo: 'Avícola Norte', url: 'https://avicolanorte.com.ar/lista' }],
        usage: { tokensIn: 1100, tokensOut: 320, totalTokens: 1420 },
        costoEstimadoUsd: 0.016,
      };
    },
  };
  const mockCtx = async () => ({
    ok: true,
    organizationId: 20,
    insumo: { id: 50, nombre: 'Huevos blancos', unidad_med: 'u', codigo_maxi: 100 },
    lugarDefault: 'Vicente López, Buenos Aires',
    env: { nombre: 'Maple', factor: 30 },
    ultimaCompra: { fecha: '2026-12-01', neto: 200, con_iva: 242 },
  });
  const mockCuotasPropia = {
    verificarDisponibilidad: async () => ({
      permitido: true, modo: 'propia', organizationId: 20, businessId: 210, branchId: null,
      apiKey: 'CLIENT_KEY', modeloTexto: 'gemini-2.5-flash', restantesFuncion: 15,
    }),
    registrarUso: async () => { usosRegistrados += 1; },
  };

  // Primera búsqueda: llama a Gemini y guarda en caché
  const r1 = await iaWebPrecios.buscarPreciosWeb(
    { businessId: 210, userId: 5, insumoId: 50 },
    { gemini: mockGemini, iaCuotas: mockCuotasPropia, cargarContextoInsumo: mockCtx }
  );
  assert.equal(r1.ok, true);
  assert.equal(r1.guardado, false);
  assert.equal(r1.resumen.minimo_neto_envase, 4500);
  assert.equal(r1.restantes_hoy, 14);
  assert.equal(llamadasGemini, 1);
  assert.equal(usosRegistrados, 1);

  // Segunda búsqueda idéntica: responde desde caché sin llamar a Gemini ni gastar cuota
  const r2 = await iaWebPrecios.buscarPreciosWeb(
    { businessId: 210, userId: 5, insumoId: 50 },
    { gemini: mockGemini, iaCuotas: mockCuotasPropia, cargarContextoInsumo: mockCtx }
  );
  assert.equal(r2.ok, true);
  assert.equal(r2.guardado, true);
  assert.equal(llamadasGemini, 1);
  assert.equal(usosRegistrados, 1);

  // Con otraVez=true: vuelve a consultar
  const r3 = await iaWebPrecios.buscarPreciosWeb(
    { businessId: 210, userId: 5, insumoId: 50, otraVez: true },
    { gemini: mockGemini, iaCuotas: mockCuotasPropia, cargarContextoInsumo: mockCtx }
  );
  assert.equal(r3.ok, true);
  assert.equal(r3.guardado, false);
  assert.equal(llamadasGemini, 2);
});
