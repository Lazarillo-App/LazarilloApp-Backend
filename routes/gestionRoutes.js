// routes/gestionRoutes.js
// API del Panel de gestion (port de lazarillo_gestion, services/gestion/dashboard).
//
// Se monta bajo /api/businesses/:businessId/gestion en app.js. El guard global de /api
// (authRequired + loadActiveBusiness) corre antes y deja req.businessId / req.businessRole.
// Solo owner y admin del negocio (decisión de la usuaria, 2026-10-30).
const express = require('express');
const router = express.Router({ mergeParams: true });
const { requireBusinessRole } = require('../middleware/authMiddleware');
const { parseDashboardParams, parseVentasParams, parseSucursal } = require('../services/gestion/dashboard/params');
const { obtenerPivot } = require('../services/gestion/dashboard/pivot');
const { obtenerPivotVentas } = require('../services/gestion/dashboard/pivot-ventas');
const api = require('../services/gestion/dashboard/resultados-api');
const busqueda = require('../services/gestion/dashboard/busqueda-api');
const detalle = require('../services/gestion/dashboard/detalle-api');
const duplicados = require('../services/gestion/dashboard/duplicados');
const carga = require('../services/gestion/carga-api');
const pagos = require('../services/gestion/pagos-api');
const sinRubro = require('../services/gestion/dashboard/sin-rubro-api');
const detalleVentas = require('../services/gestion/dashboard/detalle-ventas-api');
const apertura = require('../services/gestion/apertura/api');
const empleados = require('../services/gestion/empleados/api');
const arca = require('../services/gestion/arca/api');
const actividad = require('../services/gestion/actividad-api');
const { db: gestionDb, sql: gestionSql } = require('../services/gestion/db');
const { asegurarOrganizacion } = require('../services/gestion/organizacion-auto');
const { asegurarPlantillaSola } = require('../services/gestion/conceptos/plantilla');
const pool = require('../config/db');
const plantillaVista = new Set(); // negocios ya revisados en este proceso

router.use(requireBusinessRole('admin'));

// El negocio de la URL tiene que ser el que validó el guard (que lo toma del header
// X-Business-Id o del negocio activo): si difieren, se estarían pidiendo datos de un
// negocio con los permisos de otro.
router.use(async (req, res, next) => {
  if (Number(req.params.businessId) !== Number(req.businessId)) {
    return res.status(403).json({ error: 'business_mismatch' });
  }
  // Los maestros de gestion (conceptos, rubros, proveedores) son de la organización.
  let organizationId = Number(req.business?.organization_id);
  if (!Number.isFinite(organizationId) || organizationId <= 0) {
    // Negocio nuevo (asistente de alta) sin organización: se le crea una propia.
    organizationId = Number(await asegurarOrganizacion(req.businessId, req.user?.id));
    if (req.business && organizationId > 0) req.business.organization_id = organizationId;
  }
  if (!Number.isFinite(organizationId) || organizationId <= 0) {
    return res.status(409).json({ error: 'business_sin_organizacion', message: 'El Panel necesita que el negocio pertenezca a una organización.' });
  }
  req.gestion = { organizationId, businessId: Number(req.businessId) };
  // Plantilla Lazarillo (tablero #7): un negocio sin conceptos arranca con la estructura de DEMO. Una
  // vez por negocio y por proceso; si falla, el Panel igual abre (se reintenta en el próximo pedido).
  if (!plantillaVista.has(req.gestion.businessId)) {
    plantillaVista.add(req.gestion.businessId);
    try {
      const r = await asegurarPlantillaSola(pool, req.gestion);
      if (r.creados) console.log(`[plantilla] org ${organizationId} negocio ${req.gestion.businessId}: ${r.creados} conceptos (${r.origen})`);
    } catch (e) {
      plantillaVista.delete(req.gestion.businessId);
      console.error('[plantilla]', req.gestion.businessId, e?.message || e);
    }
  }
  next();
});

// Roles a medida: qué sección es cada ruta y qué partes ocultas se cortan también acá
// (no alcanza con esconderlas en pantalla). Sin rol a medida, req.permisos es null y pasa todo.
const { puedeSeccion, estaOculto } = require('../services/auth/permisos');
const SECCION_POR_RUTA = [
  [/^\/(facturas|gastos-varios|empleados|conceptos-empleado|pagos-proveedor|pagos-cuotas|ventas-manuales)(\/|$)/, 'carga'],
  [/^\/(conceptos|conceptos-discontinuados|rubros-caja)(\/|$)/, 'conceptos'],
  [/^\/medios-pago(\/|$)/, 'medios'],
];
const OCULTO_POR_RUTA = [
  [/^\/dashboard\/equilibrio/, 'tarjeta.equilibrio'],
  [/^\/dashboard\/canasta/, 'tarjeta.canasta'],
  [/^\/dashboard\/diferencia-caja/, 'tabla.dif_caja'],
  [/^\/impagas/, 'btn.impagas'],
  [/^\/sin-carga/, 'btn.sin_carga'],
];
router.use((req, res, next) => {
  const p = req.permisos;
  if (!p) return next();
  const ruta = req.path;
  const modo = req.method === 'GET' ? 'ver' : 'editar';
  const seccion = (SECCION_POR_RUTA.find(([re]) => re.test(ruta)) || [null, 'resultados'])[1];
  // Los maestros que usa la carga (conceptos, medios) se pueden LEER si se ve la carga.
  const leeParaCarga = modo === 'ver' && (seccion === 'conceptos' || seccion === 'medios') && puedeSeccion(p, 'carga');
  // Lo que la carga necesita leer del panel (locales, búsqueda de proveedores) también.
  const leeDelPanel = modo === 'ver' && seccion === 'resultados' && puedeSeccion(p, 'carga') && /^\/(locales|cta-cte|search)/.test(ruta);
  if (!puedeSeccion(p, seccion, modo) && !leeParaCarga && !leeDelPanel) {
    return res.status(403).json({ error: 'sin_permiso', seccion, modo });
  }
  const oculto = OCULTO_POR_RUTA.find(([re]) => re.test(ruta));
  if (oculto && estaOculto(p, oculto[1])) return res.status(403).json({ error: 'sin_permiso', oculto: oculto[1] });
  next();
});

// Query string tal como lo arma el front (mismos parámetros que la API de gestion).
const paramsDe = (req) => new URL(req.originalUrl, 'http://local').searchParams;

// Pivot de Compras (por concepto / proveedor / insumo; económica o financiera).
router.get('/dashboard/pivot', async (req, res, next) => {
  try {
    const data = await obtenerPivot({ ...req.gestion, params: parseDashboardParams(paramsDe(req)) });
    res.json(data);
  } catch (e) {
    next(e);
  }
});

// Pivot de Ventas (tipo → forma de cobro, por mes).
router.get('/dashboard/pivot-ventas', async (req, res, next) => {
  try {
    const data = await obtenerPivotVentas({ businessId: req.gestion.businessId, params: parseVentasParams(paramsDe(req)) });
    res.json(data);
  } catch (e) {
    next(e);
  }
});

// ── Resultados, tarjetas KPI y bloque Operación (paso 3) ──────────────────────
// Enteros positivos del query string (en gestion: n(k)); undefined si falta o es inválido.
const entero = (sp, k) => { const v = Number(sp.get(k)); return Number.isInteger(v) && v > 0 ? v : undefined; };
// ?sucursal y lo del negocio, para los endpoints que solo filtran por sucursal.
const ambito = (req) => ({ ...req.gestion, sucursal: parseSucursal(paramsDe(req)) });

// Envuelve un handler: los datos inválidos responden 400 con su mensaje (como en gestion).
const responder = (fn) => async (req, res, next) => {
  try {
    res.json(await fn(req));
  } catch (e) {
    if (e instanceof api.ErrorDatos) return res.status(e.status || 400).json({ error: e.message, ...e.extra });
    next(e);
  }
};

router.get('/dashboard/proyeccion', responder((req) =>
  api.obtenerProyeccion({ businessId: req.gestion.businessId, params: parseVentasParams(paramsDe(req)) })));
// Facturas que se repiten todos los meses, por PDV (Diego 18/11/2026).
router.get('/dashboard/recurrentes', responder((req) => api.obtenerRecurrentes(ambito(req))));
router.get('/dashboard/recurrentes/clientes', responder((req) => api.clientesDelPos(ambito(req))));
router.put('/dashboard/recurrentes', responder((req) =>
  api.guardarRecurrentes({ ...ambito(req), body: req.body, actorUserId: req.user?.id })));
// Registros duplicados del estado de resultados (Diego 18/12/2026): facturas cargadas dos veces.
router.get('/dashboard/duplicados', responder((req) =>
  duplicados.obtenerDuplicados({ ...ambito(req), year: entero(paramsDe(req), 'year') })));
router.get('/dashboard/equilibrio', responder((req) =>
  api.obtenerEquilibrio({ ...ambito(req), year: entero(paramsDe(req), 'year') })));
router.get('/dashboard/equilibrio/variables', responder((req) =>
  api.obtenerEquilibrioVariables({ ...ambito(req), anio: entero(paramsDe(req), 'anio'), mes: entero(paramsDe(req), 'mes') })));
router.put('/dashboard/equilibrio/variables', responder((req) =>
  api.guardarEquilibrioVariables({ ...req.gestion, body: req.body })));
router.get('/dashboard/flujo-caja', responder((req) =>
  api.obtenerFlujoCaja({ ...ambito(req), anio: Number.parseInt(paramsDe(req).get('anio'), 10) })));
router.put('/dashboard/flujo-caja', responder((req) =>
  api.guardarFlujoCaja({ ...ambito(req), body: req.body })));
router.get('/dashboard/diferencia-caja', responder((req) =>
  api.obtenerDiferenciaCaja({ ...ambito(req), year: Number.parseInt(paramsDe(req).get('year'), 10) })));
router.get('/dashboard/canasta', responder((req) =>
  api.obtenerCanasta({ ...ambito(req), anio: entero(paramsDe(req), 'anio'), mes: entero(paramsDe(req), 'mes') })));
router.post('/dashboard/canasta/aumentos', responder((req) =>
  api.anotarAumento({ ...ambito(req), body: req.body })));
router.delete('/dashboard/canasta/aumentos', responder((req) =>
  api.borrarAumento({ ...ambito(req), body: req.body, actorUserId: req.user?.id, sucursalParam: paramsDe(req).get('sucursal') })));
// IPC mensual del INDEC (Presupuestador): no depende del negocio, pero entra por acá para
// aprovechar la sesión y el refresco que ya hace services/gestion/ipc.js.
router.get('/ipc', responder(() => require('../services/gestion/ipc').variacionesIpc(12)));
router.get('/m/historico', responder((req) => api.obtenerHistorico(ambito(req))));
router.get('/m/mes-anios', responder((req) =>
  api.obtenerMesAnios({ ...ambito(req), anio: entero(paramsDe(req), 'anio'), mes: entero(paramsDe(req), 'mes'), completo: paramsDe(req).get('completo') === '1' })));
router.get('/m/resumen', responder((req) =>
  api.obtenerResumenMes({ ...ambito(req), anio: entero(paramsDe(req), 'anio'), mes: entero(paramsDe(req), 'mes') })));
router.get('/m/detalle', responder((req) => detalleVentas.obtenerDetalleVentas({ ...ambito(req), sp: paramsDe(req) })));
router.get('/m/gastos-estacional', responder((req) =>
  api.obtenerGastosEstacional({ ...ambito(req), anio: entero(paramsDe(req), 'anio'), mes: entero(paramsDe(req), 'mes') })));
router.get('/m/anual', responder((req) =>
  api.obtenerAnual({ ...ambito(req), anio: entero(paramsDe(req), 'anio') })));
// Consumo teórico por insumo (Diego 16/12/2026, #236): comprado vs según recetas, en el ciclo de
// reposición de cada insumo. ?hasta=AAAA-MM-DD (por defecto, ayer).
router.get('/insumos/consumo', responder(async (req) => {
  const hasta = paramsDe(req).get('hasta');
  if (hasta && !/^\d{4}-\d{2}-\d{2}$/.test(hasta)) throw new api.ErrorDatos('hasta: AAAA-MM-DD');
  return require('../services/consumoInsumos').consumoInsumos({ businessId: req.gestion.businessId, hasta: hasta || null });
}));
// Detalle de «según recetas» de un insumo (Diego 17/12/2026): cuánto aportó cada receta, en la misma
// ventana que la fila de «A revisar». ?hasta= igual que arriba (el front manda el `hasta` que recibió).
router.get('/insumos/consumo/:insumoId/recetas', responder(async (req) => {
  const hasta = paramsDe(req).get('hasta');
  if (hasta && !/^\d{4}-\d{2}-\d{2}$/.test(hasta)) throw new api.ErrorDatos('hasta: AAAA-MM-DD');
  const insumoId = Number(req.params.insumoId);
  if (!Number.isInteger(insumoId) || insumoId <= 0) throw new api.ErrorDatos('insumoId inválido');
  return require('../services/consumoInsumos').consumoInsumos({ businessId: req.gestion.businessId, hasta: hasta || null, detalleInsumoId: insumoId });
}));
// Cierres mensuales (Diego 15/12/2026, #229): lo grabado de cada mes (food cost, teórico, personal).
// ?calcular=AAAA-MM devuelve el cálculo de ese mes SIN grabarlo (para comparar contra la pantalla).
router.get('/cierres', responder(async (req) => {
  const cierres = require('../services/cierresMensuales');
  const sp = paramsDe(req);
  const suc = sp.get('sucursal');
  const sucursal = suc == null || suc === '' || suc === 'all' ? 'todas' : (suc === 'none' || suc === 'null' ? 'principal' : suc);
  const calcular = sp.get('calcular');
  if (calcular) {
    if (!/^\d{4}-\d{2}$/.test(calcular)) throw new api.ErrorDatos('calcular: AAAA-MM');
    return cierres.calcularCierre({ business: req.business, organizationId: req.gestion.organizationId, sucursal, mes: calcular });
  }
  return { cierres: await cierres.listar({ businessId: req.gestion.businessId, sucursal }) };
}));
router.get('/dashboard/actualizado', responder((req) => api.obtenerActualizado(ambito(req))));
router.get('/dashboard/rango-anios', responder((req) => api.obtenerRangoAnios(ambito(req))));

// ── Buscador (⌘K) y rubros visibles ────────────────────────────────────────────
router.get('/search/suggestions', responder((req) =>
  busqueda.obtenerSugerencias({ ...ambito(req), q: paramsDe(req).get('q') })));
router.get('/search/observaciones', responder((req) =>
  busqueda.obtenerObservaciones({ ...req.gestion, q: paramsDe(req).get('q') })));
router.get('/search/importe', responder((req) =>
  busqueda.obtenerImportes({ ...req.gestion, q: paramsDe(req).get('q') })));
router.get('/config/rubros-dashboard', responder((req) =>
  busqueda.obtenerRubrosVisibles({ ...req.gestion, field: paramsDe(req).get('field') })));
router.patch('/config/rubros-dashboard', responder((req) =>
  busqueda.guardarRubroVisible({ ...req.gestion, body: req.body })));

// ── Detalle y edición (click en una celda del Panel) ──────────────────────────
router.get('/config/conceptos', responder((req) => detalle.obtenerConceptosEdicion(req.gestion)));
router.get('/dashboard/detalle', responder((req) =>
  detalle.obtenerDetalleCompras({ ...ambito(req), sp: paramsDe(req) })));
router.get('/dashboard/detalle-ventas', responder((req) =>
  detalle.obtenerDetalleVentas({ ...ambito(req), sp: paramsDe(req) })));
router.get('/dashboard/compra-lineas/:compraId', responder((req) =>
  detalle.obtenerCompraLineas({ ...req.gestion, compraId: req.params.compraId })));
// Corrección masiva (Diego 23/11/2026): muchas compras de una vez, un solo aviso en la Actividad.
router.patch('/dashboard/compras-lote', responder((req) =>
  detalle.editarComprasLote({ ...req.gestion, usuario: req.user?.email ?? String(req.user?.id ?? ''), body: req.body })));
router.patch('/dashboard/compras/:rowId', responder((req) =>
  detalle.editarCompra({ ...req.gestion, usuario: req.user?.email ?? String(req.user?.id ?? ''), rowId: req.params.rowId, body: req.body })));
router.patch('/dashboard/pagos/:rowId', responder((req) =>
  detalle.editarPago({ ...req.gestion, rowId: req.params.rowId, body: req.body })));
router.patch('/dashboard/ventas/:rowId', responder((req) =>
  detalle.editarVenta({ ...req.gestion, rowId: req.params.rowId, body: req.body })));

// ── Sin carga, Impagas, pagos y cuenta corriente ──
const usuarioDe = (req) => req.user?.email ?? String(req.user?.id ?? '');
const idDe = (req) => Number(req.params.id);
// Sin rubro · por qué (Diego 06/11/2026): lo que cae en Sin rubro, agrupado por causa.
// «Organizá tus gastos» (17/11/2026): rubros de insumo y proveedores → concepto de caja, con sugerencias.
const organizar = require('../services/gestion/organizar-api');
router.get('/organizar', responder((req) => organizar.obtenerOrganizar(req.gestion)));
router.put('/organizar/proveedor/:id', responder((req) => organizar.editarProveedorConcepto({ ...req.gestion, id: req.params.id, body: req.body })));
// «Desde el banco» (Diego 19/11/2026): lo que descontó Mercado Pago y todavía no entró al tablero (informativo).
router.get('/desde-el-banco', responder((req) => require('../services/mpCargos').sinCargar({ businessId: req.gestion.businessId, sucursal: ambito(req).sucursal, anio: entero(paramsDe(req), 'anio') })));
// Préstamos (Diego 17/12/2026): los de Mercado Pago solos, los de otros bancos a mano. Bloque Financiación.
const prestamos = require('../services/gestion/prestamos-api');
router.get('/prestamos', responder((req) => prestamos.obtener({ ...ambito(req), anio: entero(paramsDe(req), 'anio') })));
router.post('/prestamos', responder((req) => prestamos.crear({ ...req.gestion, body: req.body, actorUserId: req.user?.id })));
router.put('/prestamos/:id', responder((req) => prestamos.editar({ ...req.gestion, id: idDe(req), body: req.body })));
router.delete('/prestamos/:id', responder((req) => prestamos.borrar({ ...req.gestion, id: idDe(req) })));
router.put('/prestamos-mp/:ref', responder((req) => prestamos.completarMp({ ...req.gestion, ref: req.params.ref, body: req.body, actorUserId: req.user?.id })));
router.put('/prestamos-cuotas', responder((req) => prestamos.detallarCuota({ ...req.gestion, body: req.body })));
router.get('/sin-rubro', responder((req) => sinRubro.obtenerSinRubro({ ...ambito(req), anio: entero(paramsDe(req), 'anio') })));
router.put('/sin-rubro/rubro-insumo/:codigo', responder((req) => sinRubro.editarRubroInsumo({ ...req.gestion, actorUserId: req.user?.id, codigo: req.params.codigo, body: req.body })));
router.put('/sin-rubro/insumo/:id', responder((req) => sinRubro.editarInsumo({ ...req.gestion, id: idDe(req), body: req.body })));
router.put('/sin-rubro/compra/:rowId', responder((req) => sinRubro.editarCompraSinConcepto({ ...req.gestion, rowId: req.params.rowId, body: req.body })));
router.get('/sin-carga', responder((req) => pagos.obtenerSinCarga(ambito(req))));
router.post('/sin-carga/descartes', responder((req) => pagos.crearDescarte({ ...ambito(req), usuario: usuarioDe(req), body: req.body })));
router.delete('/sin-carga/descartes/:id', responder((req) => pagos.borrarDescarte({ ...req.gestion, id: idDe(req) })));
router.get('/impagas', responder((req) => pagos.obtenerImpagas({ ...ambito(req), sp: paramsDe(req) })));
router.post('/impagas/forzadas', responder((req) => pagos.crearForzadas({ ...req.gestion, body: req.body })));
router.delete('/impagas/forzadas', responder((req) => pagos.borrarForzadas({ ...req.gestion, body: req.body })));
router.patch('/impagas/pago-automatico', responder((req) => pagos.cambiarPagoAutomatico({ ...req.gestion, body: req.body })));
router.get('/impagas/op-maxirest', responder((req) => pagos.obtenerOpMaxirest({ ...ambito(req), sp: paramsDe(req) })));
router.post('/impagas/pagos-internos', responder((req) => pagos.crearOp({ ...ambito(req), usuario: usuarioDe(req), body: req.body })));
router.get('/impagas/pagos-internos/historial', responder((req) => pagos.historialOp({ ...ambito(req), sp: paramsDe(req) })));
router.get('/impagas/pagos-internos/:id', responder((req) => pagos.obtenerOp({ ...req.gestion, id: idDe(req) })));
router.patch('/impagas/pagos-internos/:id', responder((req) => pagos.editarOp({ ...req.gestion, usuario: usuarioDe(req), id: idDe(req), body: req.body })));
router.delete('/impagas/pagos-internos/:id', responder((req) => pagos.anularOp({ ...req.gestion, usuario: usuarioDe(req), id: idDe(req) })));
router.post('/impagas/pagos-internos/:id/desimputar', responder((req) => pagos.desimputarOp({ ...req.gestion, usuario: usuarioDe(req), id: idDe(req), body: req.body })));
// Comprobante de pago adjunto (Diego 23/11/2026): se sube, se guarda y se lee (importe, fecha, ID, banco).
const comprobantePago = require('../services/gestion/pagos-proveedor/comprobante');
router.post('/pagos-proveedor/comprobante', responder((req) => comprobantePago.subirComprobante({ ...req.gestion, usuario: usuarioDe(req), body: req.body })));
router.get('/pagos-proveedor/comprobante/:id', async (req, res, next) => {
  try {
    const f = await comprobantePago.archivoComprobante({ businessId: req.gestion.businessId, id: idDe(req) });
    if (!f) return res.status(404).json({ error: 'No existe' });
    res.setHeader('Content-Type', f.mime);
    res.setHeader('Content-Disposition', `inline; filename="${encodeURIComponent(f.nombre)}"`);
    res.setHeader('Cache-Control', 'private, max-age=86400');
    res.send(f.datos);
  } catch (e) { next(e); }
});
// Qué renglones de una factura cubre cada pago (usuaria 04/12/2026, convenio de pago con ARCA).
const pagoRenglones = require('../services/gestion/pagos-proveedor/pago-renglones');
router.get('/pago-renglones', responder((req) => pagoRenglones.obtener({ ...req.gestion, query: req.query })));
router.put('/pago-renglones', responder((req) => pagoRenglones.guardar({ ...req.gestion, usuario: usuarioDe(req), body: req.body })));
// Archivo de la factura (usuaria 04/12/2026): foto o PDF de una factura de proveedor, aunque ya esté paga.
const facturaAdjunto = require('../services/gestion/pagos-proveedor/factura-adjunto');
router.get('/facturas-adjuntos', responder((req) => facturaAdjunto.listar({ ...req.gestion, codPro: req.query.codPro })));
router.post('/facturas-adjuntos', responder((req) => facturaAdjunto.subir({ ...req.gestion, usuario: usuarioDe(req), body: req.body })));
router.delete('/facturas-adjuntos/:id', responder((req) => facturaAdjunto.borrar({ ...req.gestion, id: idDe(req) })));
router.get('/facturas-adjuntos/:id', async (req, res, next) => {
  try {
    const f = await facturaAdjunto.archivo({ organizationId: req.gestion.organizationId, id: idDe(req) });
    if (!f) return res.status(404).json({ error: 'No existe' });
    res.setHeader('Content-Type', f.mime);
    res.setHeader('Content-Disposition', `inline; filename="${encodeURIComponent(f.nombre)}"`);
    res.setHeader('Cache-Control', 'private, max-age=86400');
    res.send(f.datos);
  } catch (e) { next(e); }
});
router.post('/pagos-proveedor', responder((req) => pagos.registrarPago({ ...req.gestion, usuario: usuarioDe(req), body: req.body })));
router.patch('/pagos-proveedor/:id', responder((req) => pagos.editarPago({ ...req.gestion, usuario: usuarioDe(req), id: idDe(req), body: req.body })));
router.delete('/pagos-proveedor/:id', responder((req) => pagos.anularPago({ ...req.gestion, usuario: usuarioDe(req), id: idDe(req) })));
router.delete('/pagos-proveedor/:id/aplicaciones', responder((req) => pagos.quitarAplicacion({ ...req.gestion, usuario: usuarioDe(req), id: idDe(req), sp: paramsDe(req) })));
// Pago en cuotas (usuaria 27/11/2026): plan con las cuotas que faltan y aviso flotante el día que vence cada una.
const cuotas = require('../services/gestion/cuotas-api');
router.get('/pagos-cuotas', responder((req) => cuotas.listarPlanes({ ...req.gestion, codPro: paramsDe(req).get('codPro') })));
router.get('/pagos-cuotas/vencidas', responder((req) => cuotas.cuotasVencidas(req.gestion)));
router.post('/pagos-cuotas', responder((req) => cuotas.crearPlan({ ...req.gestion, usuario: usuarioDe(req), body: req.body })));
router.patch('/pagos-cuotas/:id', responder((req) => cuotas.editarPlan({ ...req.gestion, id: idDe(req), body: req.body })));
router.post('/pagos-cuotas/:id/cuotas/:n/pagar', responder((req) => cuotas.pagarCuota({ ...req.gestion, usuario: usuarioDe(req), id: idDe(req), n: Number(req.params.n), body: req.body })));
// Lugares del negocio con la forma de gestion (un "local" con sus "puntos de venta").
// La principal se muestra con el nombre de su sucursal (la marcada is_main: «CONTAINER BAR · RAMOS MEJIA»),
// no el del negocio repetido (Diego 08/11/2026). Solo para mostrar: todo lo demás va por id.
router.get('/locales', responder(async (req) => {
  const lugares = await carga.obtenerLugares(gestionDb, req.gestion.businessId);
  const principal = await gestionDb.one(gestionSql`
    SELECT TRIM(name) AS name FROM app_branches
     WHERE business_id = ${req.gestion.businessId} AND COALESCE((props->>'is_main')::boolean, false)
     ORDER BY id LIMIT 1`).catch(() => null);
  const puntosDeVenta = lugares.map((l) => (l.branchId == null && principal?.name ? { ...l, nombre: principal.name } : l));
  return [{ id: req.gestion.businessId, nombre: req.business?.name ?? lugares[0]?.nombre ?? '', puntosDeVenta }];
}));
router.get('/cta-cte', responder((req) => pagos.obtenerCtaCte({ ...req.gestion, sp: paramsDe(req) })));
router.get('/cta-cte/proveedores', responder((req) => pagos.buscarProveedoresCtaCte({ ...req.gestion, sp: paramsDe(req) })));

// ── ARCA, actividad y notas ──
router.post('/arca/importar', responder((req) => arca.importarArca({ ...req.gestion, usuario: usuarioDe(req), body: req.body })));
router.get('/arca/cruce', responder((req) => arca.cruceArca(req.gestion)));
router.post('/arca/corregir', responder((req) => arca.corregirArca({ ...req.gestion, usuario: usuarioDe(req), body: req.body })));
router.get('/actividad', responder((req) => actividad.listarActividad({ ...req.gestion, usuario: usuarioDe(req), sp: paramsDe(req) })));
router.post('/actividad/:id/restaurar', responder((req) => actividad.restaurarFacturaEliminada({ ...req.gestion, usuario: usuarioDe(req), id: idDe(req) })));
router.get('/notas', responder((req) => actividad.leerNota({ ...req.gestion, userId: req.user?.id })));
router.put('/notas', responder((req) => actividad.guardarNota({ ...req.gestion, userId: req.user?.id, body: req.body })));
router.get('/tareas', responder((req) => actividad.listarTareas({ ...req.gestion, userId: req.user?.id })));
router.post('/tareas', responder((req) => actividad.crearTarea({ ...req.gestion, userId: req.user?.id, body: req.body })));
router.patch('/tareas/:id', responder((req) => actividad.editarTarea({ ...req.gestion, userId: req.user?.id, id: idDe(req), body: req.body })));
router.delete('/tareas/:id', responder((req) => actividad.borrarTarea({ ...req.gestion, userId: req.user?.id, id: idDe(req) })));

// ── Empleados y concepto fijo ──
router.get('/empleados', responder((req) => empleados.obtenerNomina({ ...req.gestion, sp: paramsDe(req) })));
router.post('/empleados', responder((req) => empleados.crearCarga({ ...req.gestion, usuario: usuarioDe(req), body: req.body })));
router.get('/empleados/es-empleado', responder((req) => empleados.esEmpleado({ ...req.gestion, sp: paramsDe(req) })));
router.get('/empleados/cuenta', responder((req) => empleados.obtenerCuenta({ ...req.gestion, sp: paramsDe(req) })));
router.delete('/empleados/:id', responder((req) => empleados.anularCarga({ ...req.gestion, usuario: usuarioDe(req), id: idDe(req) })));
router.get('/conceptos-empleado', responder((req) => empleados.listarConceptosFijos({ ...req.gestion, sp: paramsDe(req) })));
router.post('/conceptos-empleado', responder((req) => empleados.guardarConceptoFijo({ ...req.gestion, usuario: usuarioDe(req), body: req.body })));
router.delete('/conceptos-empleado', responder((req) => empleados.quitarConceptoFijo({ ...req.gestion, sp: paramsDe(req) })));

// ── Apertura de gastos ──
const conUsuarioId = (req) => ({ ...req.gestion, userId: req.user?.id, usuario: usuarioDe(req) });
router.get('/apertura/locales', responder((req) => apertura.obtenerLocalesApertura(conUsuarioId(req))));
router.get('/apertura/reglas', responder((req) => apertura.listarReglas(req.gestion)));
router.get('/apertura/reglas/preview-total', responder((req) => apertura.previewTotal({ ...conUsuarioId(req), sp: paramsDe(req) })));
router.post('/apertura/reglas', responder((req) => apertura.crearRegla({ ...conUsuarioId(req), body: req.body })));
router.patch('/apertura/reglas/:id', responder((req) => apertura.editarRegla({ ...conUsuarioId(req), id: idDe(req), body: req.body })));
router.delete('/apertura/reglas/:id', responder((req) => apertura.borrarRegla({ ...conUsuarioId(req), id: idDe(req) })));

// ── Carga manual: facturas, gastos varios, ventas, conceptos y medios de pago ──
const conUsuario = (req) => ({ ...req.gestion, usuario: req.user?.email ?? String(req.user?.id ?? '') });
router.get('/facturas/maestros', responder((req) => carga.obtenerMaestrosFactura(req.gestion)));
router.post('/facturas/envases', responder((req) => carga.guardarEnvase({ ...req.gestion, body: req.body })));
router.delete('/facturas/envases', responder((req) => carga.borrarEnvase({ ...req.gestion, sp: paramsDe(req) })));
router.post('/facturas/descuentos', responder((req) => carga.guardarDescuentos({ ...req.gestion, body: req.body })));
router.post('/facturas/recordados', responder((req) => carga.guardarRecordados({ ...req.gestion, body: req.body })));
router.post('/facturas/proveedores', responder((req) => carga.crearProveedor({ ...req.gestion, body: req.body })));
router.get('/facturas/proveedores/:id', responder((req) => carga.obtenerProveedor({ ...req.gestion, id: idDe(req) })));
router.patch('/facturas/proveedores/:id', responder((req) => carga.editarProveedor({ ...req.gestion, id: idDe(req), body: req.body })));
router.get('/facturas/de-compra', responder((req) => carga.facturaDeCompra({ ...req.gestion, sp: paramsDe(req) })));
router.get('/facturas/buscar', responder((req) => carga.buscarFilaFactura({ ...req.gestion, sp: paramsDe(req) })));
router.get('/facturas/existe', responder((req) => carga.facturaExiste({ ...req.gestion, sp: paramsDe(req) })));
router.get('/facturas/ultima', responder((req) => carga.ultimaFactura({ ...req.gestion, sp: paramsDe(req) })));
router.post('/facturas', responder((req) => carga.crearFactura({ ...conUsuario(req), body: req.body })));
router.get('/facturas/:rowId', responder((req) => carga.obtenerFactura({ ...req.gestion, rowId: req.params.rowId })));
router.put('/facturas/:rowId', responder((req) => carga.editarFactura({ ...conUsuario(req), rowId: req.params.rowId, body: req.body })));
router.delete('/facturas/:rowId', responder((req) =>
  carga.borrarFactura({ ...conUsuario(req), rowId: req.params.rowId, conPagos: paramsDe(req).get('conPagos') === '1' })));
router.get('/gastos-varios/historial', responder((req) => carga.historialConcepto({ ...req.gestion, sp: paramsDe(req) })));
// Dólar de referencia para gastos en US$ (Diego 19/11/2026). Solo lectura, igual para todos los negocios.
router.get('/cotizacion', responder((req) => require('../services/gestion/cotizaciones').obtenerCotizacion({ sp: paramsDe(req) })));
router.post('/gastos-varios', responder((req) => carga.crearGastoVario({ ...conUsuario(req), body: req.body })));
router.get('/ventas-manuales', responder((req) => carga.obtenerVentasManuales(ambito(req))));
router.post('/ventas-manuales', responder((req) => carga.crearVentasManuales({ ...ambito(req), body: req.body })));
router.delete('/ventas-manuales', responder((req) => carga.borrarVentasManuales({ ...req.gestion, ids: paramsDe(req).get('ids') })));
router.get('/conceptos', responder((req) => carga.obtenerConceptos(req.gestion)));
router.post('/conceptos', responder((req) => carga.crearConcepto({ ...req.gestion, body: req.body })));
// Rubro de conceptos de caja nuevo (Diego 20/11/2026, desde Lo que descuenta MP).
router.post('/rubros-caja', responder((req) => require('../services/gestion/conceptos/rubros').crearRubroCaja({ ...req.gestion, body: req.body })));
router.patch('/conceptos/:codigo', responder((req) => carga.editarConcepto({ ...req.gestion, codigo: req.params.codigo, body: req.body })));
router.delete('/conceptos/:codigo', responder((req) => carga.borrarConcepto({ ...req.gestion, codigo: req.params.codigo })));
// Discontinuar rubros y conceptos de caja, en toda la organización o por negocio (Diego 20/11 y 24/11/2026).
router.post('/conceptos-discontinuados', responder((req) => require('../services/gestion/conceptos/discontinuados').discontinuar({ ...req.gestion, usuario: usuarioDe(req), actorUserId: req.user?.id, body: req.body })));
router.post('/conceptos-discontinuados/reactivar', responder((req) => require('../services/gestion/conceptos/discontinuados').reactivar({ ...req.gestion, actorUserId: req.user?.id, body: req.body })));
router.get('/medios-pago', responder((req) => carga.obtenerMedios(req.gestion)));
router.post('/medios-pago', responder((req) => carga.crearMedio({ ...req.gestion, body: req.body })));
router.put('/medios-pago/:id', responder((req) => carga.editarMedio({ ...req.gestion, id: Number(req.params.id), body: req.body })));
router.delete('/medios-pago/:id', responder((req) => carga.borrarMedio({ ...req.gestion, id: Number(req.params.id) })));

module.exports = router;
