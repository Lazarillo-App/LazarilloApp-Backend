// db/migrations.test.js
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { conCandadoMigraciones, CANDADO_MIGRACIONES } = require('./migrations');

test('conCandadoMigraciones toma pg_advisory_lock antes de correr y lo libera al terminar', async () => {
  const eventos = [];
  const dbMock = {
    connect: async () => ({
      query: async (sql, params) => {
        if (/pg_advisory_lock/.test(sql)) {
          assert.deepEqual(params, [CANDADO_MIGRACIONES]);
          eventos.push('lock');
        } else if (/pg_advisory_unlock/.test(sql)) {
          assert.deepEqual(params, [CANDADO_MIGRACIONES]);
          eventos.push('unlock');
        }
        return { rows: [] };
      },
      release: () => { eventos.push('release'); },
    }),
  };

  const res = await conCandadoMigraciones(dbMock, async () => {
    eventos.push('migrate');
    return 'ok';
  });

  assert.equal(res, 'ok');
  assert.deepEqual(eventos, ['lock', 'migrate', 'unlock', 'release']);
});

test('conCandadoMigraciones libera el candado y suelta el cliente aunque una migración falle', async () => {
  const eventos = [];
  const dbMock = {
    connect: async () => ({
      query: async (sql) => {
        if (/pg_advisory_lock/.test(sql)) eventos.push('lock');
        if (/pg_advisory_unlock/.test(sql)) eventos.push('unlock');
        return { rows: [] };
      },
      release: () => { eventos.push('release'); },
    }),
  };

  await assert.rejects(
    () => conCandadoMigraciones(dbMock, async () => {
      eventos.push('boom');
      throw new Error('fallo_sql');
    }),
    /fallo_sql/
  );

  assert.deepEqual(eventos, ['lock', 'boom', 'unlock', 'release']);
});

test('conCandadoMigraciones serializa dos arranques simultáneos (prod + testing) sin pisarse', async () => {
  let ocupado = false;
  const cola = [];
  const orden = [];

  const dbMock = {
    connect: async () => ({
      query: async (sql) => {
        if (/pg_advisory_lock/.test(sql)) {
          if (ocupado) await new Promise((resolve) => cola.push(resolve));
          ocupado = true;
        } else if (/pg_advisory_unlock/.test(sql)) {
          ocupado = false;
          const sig = cola.shift();
          if (sig) sig();
        }
        return { rows: [] };
      },
      release: () => {},
    }),
  };

  await Promise.all([
    conCandadoMigraciones(dbMock, async () => {
      orden.push('prod:start');
      await new Promise((r) => setTimeout(r, 30));
      orden.push('prod:end');
    }),
    conCandadoMigraciones(dbMock, async () => {
      orden.push('testing:start');
      await new Promise((r) => setTimeout(r, 10));
      orden.push('testing:end');
    }),
  ]);

  assert.deepEqual(orden, ['prod:start', 'prod:end', 'testing:start', 'testing:end']);
});
