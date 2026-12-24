import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const script = fileURLToPath(new URL('../../deploy/deploy-production.mjs', import.meta.url));
const runtime = 'postgresql://hj_ai_runtime:runtime-fixture@db.rds.amazonaws.com/hj-ai?sslmode=require';
const migration = 'postgresql://hj_ai_migrator:migration-fixture@db.rds.amazonaws.com/hj-ai?sslmode=require';

function deploy({ service = 'app', mode = 'success', migrationUrl = migration } = {}) {
  const directory = mkdtempSync(join(tmpdir(), 'hj-ai-db-deploy-'));
  const runtimeFile = join(directory, 'runtime');
  const migrationFile = join(directory, 'migration');
  const log = join(directory, 'calls');
  const stub = join(directory, 'docker.mjs');
  writeFileSync(runtimeFile, runtime, { mode: 0o600 });
  writeFileSync(migrationFile, migrationUrl, { mode: 0o600 });
  writeFileSync(log, '');
  writeFileSync(
    stub,
    String.raw`
import { appendFileSync } from 'node:fs';
const step = process.argv.slice(3).find((value) => ['config', 'run', 'up'].includes(value));
const service = process.env.TEST_SERVICE;
const runtimeRole = new URL(process.env.HJ_AI_RUNTIME_DATABASE_URL).username;
const databaseRole = process.env.DATABASE_URL ? new URL(process.env.DATABASE_URL).username : null;
appendFileSync(process.env.TEST_LOG, JSON.stringify({ step, runtimeRole, databaseRole }) + '\n');
if (step === 'config') {
  const command = process.env.TEST_MODE === 'bad-command'
    ? ['node', 'config/start-container.mjs'] : ['node', 'dist/src/main.js'];
  console.log(JSON.stringify({ services: {
    [service]: { command, environment: { DATABASE_URL: process.env.HJ_AI_RUNTIME_DATABASE_URL } },
  }}));
}
if (step === 'run' && process.env.TEST_MODE === 'migration-fail') process.exitCode = 1;
`,
  );
  writeFileSync(join(directory, 'docker'), '#!/bin/sh\nexec node "' + stub + '" "$@"\n', { mode: 0o700 });
  try {
    const result = spawnSync(
      process.execPath,
      [script, service, runtimeFile, service === 'app' ? migrationFile : '-', '--', '-f', 'fixture.yml'],
      {
        env: {
          ...process.env,
          PATH: directory + delimiter + process.env.PATH,
          TEST_LOG: log,
          TEST_SERVICE: service,
          TEST_MODE: mode,
          DATABASE_URL: migration,
        },
        encoding: 'utf8',
        timeout: 10_000,
      },
    );
    assert.equal(result.error, undefined);
    return { ...result, calls: readFileSync(log, 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse) };
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

const posix = { skip: process.platform === 'win32' ? 'Run deployment smoke tests on Linux' : false };

test('HJ AI runs migrations before startup and confines the migrator URL to the one-off process', posix, () => {
  const result = deploy();
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(result.calls.map(({ step, databaseRole }) => [step, databaseRole]), [
    ['config', null], ['run', 'hj_ai_migrator'], ['up', null],
  ]);
  assert.ok(result.calls.every(({ runtimeRole }) => runtimeRole === 'hj_ai_runtime'));
});

test('customer inquiry starts without requesting a migration credential', posix, () => {
  const result = deploy({ service: 'customer-inquiry', migrationUrl: '' });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(result.calls.map(({ step, databaseRole }) => [step, databaseRole]), [
    ['config', null], ['up', null],
  ]);
});

test('HJ AI rejects incorrect credentials and the old startup command before touching the app', posix, () => {
  const badUrl = deploy({ migrationUrl: migration.replace('db.rds', 'other.rds') });
  assert.equal(badUrl.status, 1);
  assert.deepEqual(badUrl.calls, []);
  const badCommand = deploy({ mode: 'bad-command' });
  assert.equal(badCommand.status, 1);
  assert.deepEqual(badCommand.calls.map(({ step }) => step), ['config']);
});

test('failed migration stops deployment before the application is replaced', posix, () => {
  const result = deploy({ mode: 'migration-fail' });
  assert.equal(result.status, 1);
  assert.deepEqual(result.calls.map(({ step }) => step), ['config', 'run']);
  assert.doesNotMatch(result.stderr, /fixture|postgresql:\/\//);
});
