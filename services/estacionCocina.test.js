'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const root = path.resolve(__dirname, '..');

// Verificamos permisos de Staff (es_pantalla_cocina) y reglas de Estación Cocina sin tocar DB real.
const permisos = require(path.join(root, 'services/auth/permisos'));

test('limpiarStaff incluye es_pantalla_cocina, implica es_cocina y no se habilita en base', () => {
  assert.ok(permisos.STAFF_KEYS.includes('es_pantalla_cocina'));
  const sub = permisos.limpiarStaff({ es_pantalla_cocina: true });
  assert.deepEqual(sub, { es_pantalla_cocina: true, es_cocina: true });
  const base = permisos.limpiarStaff({ es_pantalla_cocina: true, es_cocina: true }, { base: true });
  assert.equal(base.es_pantalla_cocina, undefined);
  assert.equal(base.es_cocina, true);
});

test('PANTALLA_COCINA_DEFAULT no expone precios ni aprobar_equipo', () => {
  assert.equal(permisos.PANTALLA_COCINA_DEFAULT.es_pantalla_cocina, true);
  assert.equal(permisos.PANTALLA_COCINA_DEFAULT.es_cocina, true);
  assert.equal(permisos.PANTALLA_COCINA_DEFAULT.ver_precio, undefined);
  assert.equal(permisos.PANTALLA_COCINA_DEFAULT.ver_costo_pct, undefined);
  assert.equal(permisos.PANTALLA_COCINA_DEFAULT.aprobar_equipo, undefined);
});

test('Estación Cocina puede marchar tareas hechas, pero recibe 403 al editar o borrar tareas', async () => {
  // Mock controlado de pool, jefeCocina, permisos y notificationService para probar produccion.js aislado.
  let tareaMock = {
    id: 45, business_id: 208, branch_id: null, tipo: 'produccion', insumo_id: 10,
    titulo: 'Puré de calabaza', fecha: '2026-12-09', turno_id: 1, turno: 'Mañana',
    tandas: 1, rinde_esperado: 30, rinde_real: 16, unidad: 'u',
    responsable_user_id: 7, responsable: 'Pedro', plaza_id: 2, plaza: 'Caliente',
    sector_id: 3, plaza_sector_id: 3, minutos_estimados: 60, estado: 'hecha',
    iniciada_at: '2026-12-09T10:00:00Z', terminada_at: '2026-12-09T10:39:00Z',
    corriendo_desde: null, segundos_trabajados: 2340, cambios: false,
    notas: 1, ultima_nota: 'Quedó espeso', cambios_count: 0,
    marchada_at: null, marchada_por: null, marchada_por_nombre: null, orden: 0,
  };

  const mockPool = {
    query: async (sql, params) => {
      const s = String(sql);
      if (/FROM user_assignments/i.test(s) && /sector_ids/i.test(s)) return { rows: [{ s: [] }] };
      if (/FROM produccion_tareas t/i.test(s)) return { rows: [tareaMock] };
      if (/UPDATE produccion_tareas SET marchada_at/i.test(s)) {
        tareaMock = { ...tareaMock, marchada_at: params[1], marchada_por: params[2], marchada_por_nombre: 'Cocina' };
        return { rows: [tareaMock] };
      }
      return { rows: [] };
    },
    connect: async () => ({ query: async () => ({ rows: [] }), release: () => {} }),
  };

  const cacheBackup = {};
  const swap = (rel, exp) => {
    const id = require.resolve(path.join(root, rel));
    cacheBackup[id] = require.cache[id];
    require.cache[id] = { exports: exp };
  };
  const prodPath = require.resolve(path.join(root, 'services/produccion'));
  cacheBackup[prodPath] = require.cache[prodPath];
  delete require.cache[prodPath];

  try {
    swap('config/db', mockPool);
    swap('services/jefeCocina', { sectoresQueConduce: async () => [] });
    swap('services/auth/permisos', {
      ...permisos,
      getStaffPermisos: async () => ({ subrolId: 99, subrol: 'Estación Cocina', permisos: { es_cocina: true, es_pantalla_cocina: true } }),
    });
    swap('services/notificationService', { avisarAbm: () => {}, createSyncNotification: async () => {} });

    const prod = require(prodPath);
    const reqBase = {
      params: { businessId: '208', id: '45' },
      businessId: 208,
      businessRole: 'staff',
      user: { id: 50 },
      query: {},
      body: {},
    };

    // 1. No puede modificar tareas (403)
    await assert.rejects(() => prod.editarTarea({ ...reqBase, body: { fecha: '2026-12-10' } }), (err) => err.status === 403);

    // 2. No puede eliminar tareas (403)
    await assert.rejects(() => prod.borrarTarea(reqBase), (err) => err.status === 403);

    // 3. No puede crear tareas (403)
    await assert.rejects(() => prod.crearTareas({ ...reqBase, body: { tareas: [{ titulo: 'Test', fecha: '2026-12-09' }] } }), (err) => err.status === 403);

    // 4. Sí puede marchar una tarea terminada
    const resMarchar = await prod.marcharTarea({ ...reqBase, body: { marchada: true } });
    assert.ok(resMarchar.tarea.marchada_at);
    assert.equal(resMarchar.tarea.marchada_por, 50);

    // 5. Sí puede desmarcar si fue por error
    const resDes = await prod.marcharTarea({ ...reqBase, body: { marchada: false } });
    assert.equal(resDes.tarea.marchada_at, null);
  } finally {
    delete require.cache[prodPath];
    for (const [k, v] of Object.entries(cacheBackup)) {
      if (v) require.cache[k] = v; else delete require.cache[k];
    }
  }
});
