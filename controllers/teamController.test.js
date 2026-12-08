'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

// Mock de módulos antes de requerir teamController (sin tocar DB real).
const root = path.resolve(__dirname, '..');
let mockAssignment = null;
let mockCallerRole = 'admin';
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

test('admin puede asignar puesto/subrol a un Staff creado por el dueño (BIGINT como string)', async () => {
  mockCallerRole = 'admin';
  mockAssignment = {
    id: '57',
    user_id: '99',
    scope_type: 'business',
    scope_id: '10',
    role: 'staff',
    granted_by_user_id: '1', // dueño (distinto al admin uid=14)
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

test('admin puede editar un admin que él mismo creó aunque granted_by_user_id venga como string BIGINT', async () => {
  mockCallerRole = 'admin';
  mockAssignment = {
    id: '58',
    user_id: '88',
    scope_type: 'business',
    scope_id: '10',
    role: 'admin',
    granted_by_user_id: '14', // string BIGINT igual a req.user.id numérico 14
    alias: 'Ana',
    custom_role_id: null,
    subrol: null,
    permissions: {},
  };

  const req = {
    user: { id: 14 },
    params: { assignmentId: '58' },
    body: { alias: 'Ana Maria' },
  };
  const res = makeRes();
  await team.updateAssignment(req, res, (e) => { throw e; });

  assert.equal(res.out.statusCode, 200);
  assert.equal(res.out.body?.ok, true);
});

test('admin NO puede editar a otro admin creado por el dueño', async () => {
  mockCallerRole = 'admin';
  mockAssignment = {
    id: '59',
    user_id: '77',
    scope_type: 'business',
    scope_id: '10',
    role: 'admin',
    granted_by_user_id: '1', // dueño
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
  mockAssignment = {
    id: '60',
    user_id: '14', // mismo usuario pero string BIGINT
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
