'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

// Mock de módulos antes de requerir teamController (sin tocar DB real).
const root = path.resolve(__dirname, '..');
let mockAssignment = null;
let mockCallerRole = 'admin';
let mockCallerEsAdminFull = true;
let mockCustomRoleRows = [{ id: 12, base_role: 'staff' }];

const mockClient = {
  query: async (sql) => {
    const s = String(sql);
    if (/SELECT \* FROM user_assignments WHERE id = \$1/i.test(s)) {
      return { rows: mockAssignment ? [mockAssignment] : [] };
    }
    if (/UPDATE user_assignments SET/i.test(s)) {
      return { rows: [{ ...mockAssignment, role: 'staff', custom_role_id: 12 }] };
    }
    return { rows: [] };
  },
  release: () => {},
};

const mockPool = {
  connect: async () => mockClient,
  query: async (sql) => {
    const s = String(sql);
    if (/custom_role_id IS NULL AND/i.test(s)) {
      return { rows: mockCallerEsAdminFull ? [{ '?column?': 1 }] : [] };
    }
    if (/FROM app_custom_roles/i.test(s)) return { rows: mockCustomRoleRows };
    if (/FROM app_users WHERE id/i.test(s)) return { rows: [{ n: 'Juan' }] };
    return { rows: [] };
  },
};

require.cache[require.resolve(path.join(root, 'config/db'))] = { exports: mockPool };
require.cache[require.resolve(path.join(root, 'services/auth/accessControl'))] = {
  exports: {
    getEffectiveRoleOnScope: async () => mockCallerRole,
    ROLE_LEVEL: { owner: 3, admin: 2, staff: 1 },
  },
};
require.cache[require.resolve(path.join(root, 'services/audit/auditLog'))] = {
  exports: { logAudit: async () => {} },
};
require.cache[require.resolve(path.join(root, 'services/notificationService'))] = {
  exports: { avisarAlEquipo: async () => {} },
};

const team = require('./teamController');

function makeRes() {
  const out = { statusCode: 200, body: null };
  return {
    out,
    status(c) { out.statusCode = c; return this; },
    json(b) { out.body = b; return this; },
  };
}

test('admin completo del negocio puede asignar puesto/subrol a un Staff creado por el dueño', async () => {
  mockCallerRole = 'admin';
  mockCallerEsAdminFull = true;
  mockAssignment = {
    id: '57',
    user_id: '99',
    scope_type: 'business',
    scope_id: '10',
    role: 'staff',
    granted_by_user_id: '1',
    alias: 'Juan',
    custom_role_id: null,
    subrol: null,
    permissions: {},
  };
  mockCustomRoleRows = [{ id: 12, base_role: 'staff' }];

  const req = {
    user: { id: 14 },
    params: { assignmentId: '57' },
    body: { role: 'staff', customRoleId: 12, sectorIds: [] },
  };
  const res = makeRes();
  await team.updateAssignment(req, res, (e) => { throw e; });

  assert.equal(res.out.statusCode, 200);
  assert.equal(res.out.body?.ok, true);
});

test('admin completo del negocio puede cambiar rol de Staff a Administración o rol a medida (ej. Gerente)', async () => {
  mockCallerRole = 'admin';
  mockCallerEsAdminFull = true;
  mockAssignment = {
    id: '57',
    user_id: '99',
    scope_type: 'business',
    scope_id: '10',
    role: 'staff',
    granted_by_user_id: '1',
    alias: 'Juan',
    custom_role_id: 12,
    subrol: null,
    permissions: {},
  };
  mockCustomRoleRows = [{ id: 20, base_role: 'admin' }];

  const req = {
    user: { id: 14 },
    params: { assignmentId: '57' },
    body: { role: 'admin', customRoleId: 20, sectorIds: [] },
  };
  const res = makeRes();
  await team.updateAssignment(req, res, (e) => { throw e; });

  assert.equal(res.out.statusCode, 200);
  assert.equal(res.out.body?.ok, true);
});

test('admin completo del negocio puede editar otro Admin aunque lo haya creado el dueño', async () => {
  mockCallerRole = 'admin';
  mockCallerEsAdminFull = true;
  mockAssignment = {
    id: '59',
    user_id: '77',
    scope_type: 'business',
    scope_id: '10',
    role: 'admin',
    granted_by_user_id: '1',
    alias: 'Otro Admin',
    custom_role_id: null,
    subrol: null,
    permissions: {},
  };

  const req = {
    user: { id: 14 },
    params: { assignmentId: '59' },
    body: { role: 'staff', customRoleId: null, sectorIds: [] },
  };
  const res = makeRes();
  await team.updateAssignment(req, res, (e) => { throw e; });

  assert.equal(res.out.statusCode, 200);
  assert.equal(res.out.body?.ok, true);
});

test('admin completo NO puede modificar ni asignar rol Dueño', async () => {
  mockCallerRole = 'admin';
  mockCallerEsAdminFull = true;
  mockAssignment = {
    id: '61',
    user_id: '99',
    scope_type: 'business',
    scope_id: '10',
    role: 'staff',
    granted_by_user_id: '1',
  };

  const req = {
    user: { id: 14 },
    params: { assignmentId: '61' },
    body: { role: 'owner' },
  };
  const res = makeRes();
  await team.updateAssignment(req, res, (e) => { throw e; });

  assert.equal(res.out.statusCode, 403);
  assert.equal(res.out.body?.error, 'only_owner_assigns_owner');
});

test('admin con rol a medida NO puede editar a otro admin creado por el dueño', async () => {
  mockCallerRole = 'admin';
  mockCallerEsAdminFull = false;
  mockAssignment = {
    id: '59',
    user_id: '77',
    scope_type: 'business',
    scope_id: '10',
    role: 'admin',
    granted_by_user_id: '1',
    alias: 'Otro Admin',
    custom_role_id: null,
    subrol: null,
    permissions: {},
  };

  const req = {
    user: { id: 14 },
    params: { assignmentId: '59' },
    body: { alias: 'Cambio' },
  };
  const res = makeRes();
  await team.updateAssignment(req, res, (e) => { throw e; });

  assert.equal(res.out.statusCode, 403);
  assert.equal(res.out.body?.error, 'forbidden');
});

test('revokeAssignment bloquea autorevocación aunque user_id venga como string BIGINT', async () => {
  mockCallerRole = 'admin';
  mockCallerEsAdminFull = true;
  mockAssignment = {
    id: '60',
    user_id: '14',
    scope_type: 'business',
    scope_id: '10',
    role: 'admin',
    granted_by_user_id: '1',
  };

  const req = {
    user: { id: 14 },
    params: { assignmentId: '60' },
  };
  const res = makeRes();
  await team.revokeAssignment(req, res, (e) => { throw e; });

  assert.equal(res.out.statusCode, 403);
  assert.equal(res.out.body?.error, 'cannot_revoke_self');
});
