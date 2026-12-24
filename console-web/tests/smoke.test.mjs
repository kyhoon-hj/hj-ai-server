import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { checkConsoleSmoke } from '../../scripts/check-console-smoke.mjs';
import { createConsoleWebServer } from '../server.mjs';

const listen = (server) => new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(`http://127.0.0.1:${server.address().port}`)));
const close = (server) => new Promise((resolve) => { server.closeAllConnections(); server.close(resolve); });
const cli = (origin) => new Promise((resolve, reject) => {
  const child = spawn(process.execPath, [fileURLToPath(new URL('../../scripts/check-console-smoke.mjs', import.meta.url)), origin]);
  let stdout = ''; let stderr = '';
  child.stdout.on('data', (data) => { stdout += data; });
  child.stderr.on('data', (data) => { stderr += data; });
  child.on('error', reject);
  child.on('close', (code) => resolve({ code, stdout, stderr }));
});

test('smoke checks real BFF headers and anonymous guards without issuing login or provider requests', async (context) => {
  const received = [];
  const upstream = createServer((request, response) => {
    received.push({ path: request.url, method: request.method, cookie: request.headers.cookie, authorization: request.headers.authorization, appkey: request.headers.appkey });
    response.writeHead(401, { 'content-type': 'application/json' });
    response.end(JSON.stringify({ code: 'AUTHENTICATION_REQUIRED' }));
  });
  const server = createConsoleWebServer({ aiServerOrigin: await listen(upstream) });
  const origin = await listen(server);
  context.after(async () => { await close(server); await close(upstream); });
  const result = await checkConsoleSmoke({ origin });
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.results.length, 9);
  assert.deepEqual(received.map((request) => request.path).sort(), ['/console-api/v1/apps', '/console-api/v1/auth/session']);
  assert.ok(received.every((request) => request.method === 'GET' && !request.cookie && !request.authorization && !request.appkey));
  const command = await cli(origin);
  assert.equal(command.code, 0, command.stderr);
  assert.equal(JSON.parse(command.stdout).ok, true);
});

test('smoke rejects fail-open routes, missing policies, and unexpected JSON without logging bodies or cookies', async (context) => {
  const server = createServer((request, response) => {
    response.writeHead(request.url.includes('session') ? 401 : 200, {
      'content-type': 'application/json', 'set-cookie': 'secret-cookie',
    });
    response.end('{"secret":"upstream-private-body"}');
  });
  const origin = await listen(server);
  context.after(() => server.listening ? close(server) : undefined);
  const result = await checkConsoleSmoke({ origin });
  assert.equal(result.ok, false);
  assert.equal(result.results.find((probe) => probe.id === 'anonymous-apps').checks.status, false);
  assert.equal(result.results.find((probe) => probe.id === 'anonymous-session').checks.csp, false);
  assert.equal(result.results.find((probe) => probe.id === 'playground-key').checks.content, false);
  assert.doesNotMatch(JSON.stringify(result), /secret-cookie|upstream-private-body/);
  const command = await cli(origin);
  assert.equal(command.code, 1);
  assert.doesNotMatch(command.stdout + command.stderr, /secret-cookie|upstream-private-body/);
});

test('smoke reports redirects without following them', async (context) => {
  let followed = 0;
  const destination = createServer((_request, response) => { followed++; response.end('private'); });
  const target = await listen(destination);
  const server = createServer((_request, response) => {
    response.writeHead(302, { location: `${target}/?code=private-code&state=private-state` });
    response.end();
  });
  const origin = await listen(server);
  context.after(async () => { await close(server); await close(destination); });
  const result = await checkConsoleSmoke({ origin });
  assert.equal(result.ok, false);
  assert.ok(result.results.every((probe) => probe.status === 302));
  assert.equal(followed, 0);
  assert.doesNotMatch(JSON.stringify(result), /private-code|private-state/);
});

test('smoke checks every proxy CSP policy and honors the first duplicate directive', async (context) => {
  const safe = "default-src 'self'; script-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'self'; form-action 'self'";
  let policy = `${safe}, ${safe}`;
  const server = createServer((_request, response) => {
    response.writeHead(401, { 'content-type': 'application/json', 'content-security-policy': policy });
    response.end('{}');
  });
  const origin = await listen(server);
  context.after(() => close(server));
  const csp = async () => (await checkConsoleSmoke({ origin })).results[0].checks.csp;
  assert.equal(await csp(), true);
  policy = `script-src *; ${safe}`;
  assert.equal(await csp(), false);
  policy = `${safe}, default-src *`;
  assert.equal(await csp(), false);
});

test('smoke bounds response time and sanitizes transport errors', async (context) => {
  const server = createServer(() => {});
  const origin = await listen(server);
  context.after(() => close(server));
  const result = await checkConsoleSmoke({ origin, timeoutMs: 100 });
  assert.equal(result.ok, false);
  assert.ok(result.results.every((probe) => probe.error === 'TIMEOUT'));
  await close(server);
  const unavailable = await checkConsoleSmoke({ origin });
  assert.ok(unavailable.results.every((probe) => probe.error === 'REQUEST_FAILED'));
});

test('smoke rejects credentials, paths, remote HTTP and invalid timeouts before connecting', async () => {
  for (const origin of ['not-url', 'file:///console', 'http://example.com', 'https://user:password@example.com', 'https://example.com/console', 'https://example.com?secret=x', 'https://example.com#secret']) {
    await assert.rejects(checkConsoleSmoke({ origin }), /INVALID_ORIGIN/);
  }
  for (const timeoutMs of [0, -1, 30_001, NaN]) {
    await assert.rejects(checkConsoleSmoke({ origin: 'https://example.com', timeoutMs }), /INVALID_TIMEOUT/);
  }
  const command = await cli('https://user:password@example.com');
  assert.equal(command.code, 2);
  assert.doesNotMatch(command.stdout + command.stderr, /password/);
});
