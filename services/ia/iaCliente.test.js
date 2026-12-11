// services/ia/iaCliente.test.js
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const gemini = require('./geminiProvider');
const ia = require('./iaCuotasService');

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
