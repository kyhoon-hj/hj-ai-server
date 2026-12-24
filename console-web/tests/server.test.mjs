import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import test from 'node:test';
import { createConsoleWebServer } from '../server.mjs';

async function listen(server) {
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  return `http://127.0.0.1:${address.port}`;
}

async function close(server) {
  await new Promise((resolve, reject) =>
    server.close((error) => (error ? reject(error) : resolve())),
  );
}

test('Console 문서 경로와 정적 asset을 제공한다', async (context) => {
  const server = createConsoleWebServer();
  const origin = await listen(server);
  context.after(() => close(server));

  const documentResponse = await fetch(
    `${origin}/console/apps/app-id/overview`,
  );
  assert.equal(documentResponse.status, 200);
  assert.match(documentResponse.headers.get('content-type'), /text\/html/);
  assert.match(await documentResponse.text(), /HJ AI Console/);
  assert.equal(documentResponse.headers.get('cache-control'), 'no-store');

  const assetResponse = await fetch(`${origin}/console-assets/api.js`);
  assert.equal(assetResponse.status, 200);
  assert.match(assetResponse.headers.get('content-type'), /text\/javascript/);
  assert.equal(assetResponse.headers.get('cache-control'), 'no-cache');
  assert.match(await assetResponse.text(), /appsApi/);
});

test('Works callback preserves redirect, separate cookies and browser Origin through BFF', async (context) => {
  const received = [];
  const upstream = createServer((request, response) => {
    received.push({ url: request.url, origin: request.headers.origin });
    response.writeHead(302, { location: '/console', 'set-cookie': ['hj_console_state=; Max-Age=0; HttpOnly; Secure; SameSite=Lax', 'hj_console_session=opaque; HttpOnly; Secure; SameSite=Lax'] });
    response.end();
  });
  const server = createConsoleWebServer({ aiServerOrigin: await listen(upstream) });
  const origin = await listen(server);
  context.after(async () => { await close(server); await close(upstream); });
  const callback = await fetch(`${origin}/console/auth/callback?code=test-code&state=test-state`, { redirect: 'manual' });
  assert.equal(callback.status, 302);
  assert.equal(callback.headers.get('location'), '/console');
  assert.equal(callback.headers.getSetCookie().length, 2);
  assert.equal(callback.headers.get('referrer-policy'), 'no-referrer');
  await fetch(`${origin}/console-api/v1/auth/logout`, { method: 'POST', headers: { origin } , redirect: 'manual' });
  assert.deepEqual(received, [{ url: '/console-api/v1/auth/callback?code=test-code&state=test-state', origin: undefined }, { url: '/console-api/v1/auth/logout', origin }]);
});

test('Works browser failures redirect to fixed error screens without callback codes or upstream content', async (context) => {
  let status = 403;
  let code = 'WORKS_SYSTEM_MANAGER_ACCESS_UNSUPPORTED';
  const upstream = createServer((request, response) => {
    response.writeHead(status, { 'content-type': 'application/json', 'set-cookie': 'hj_console_state=; Max-Age=0; HttpOnly' });
    response.end(JSON.stringify({ code, message: '<script>provider-secret</script>' }));
  });
  const server = createConsoleWebServer({ aiServerOrigin: await listen(upstream) });
  const origin = await listen(server);
  context.after(async () => { await close(server); await close(upstream); });
  for (const [nextStatus, nextCode, reason, text] of [
    [403, 'WORKS_SYSTEM_MANAGER_ACCESS_UNSUPPORTED', 'system-manager', '회사 계정으로 로그인'],
    [403, 'ACCESS_DENIED', 'access-denied', 'Console 접근 승인'],
    [401, 'AUTHENTICATION_REQUIRED', 'expired', '로그인을 다시 시작'],
    [503, 'INTERNAL_ERROR', 'unavailable', '로그인 서비스에 연결'],
  ]) {
    status = nextStatus; code = nextCode;
    const result = await fetch(`${origin}/console/auth/callback?code=one-time-secret&state=private-state`, { redirect: 'manual' });
    assert.equal(result.status, 303);
    assert.equal(result.headers.get('location'), `/console/auth/error?reason=${reason}`);
    assert.equal(result.headers.get('cache-control'), 'no-store');
    assert.equal(result.headers.get('referrer-policy'), 'no-referrer');
    assert.equal(result.headers.getSetCookie().length, 1);
    const page = await fetch(new URL(result.headers.get('location'), origin));
    const html = await page.text();
    assert.equal(page.status, 200);
    assert.ok(html.includes(text));
    assert.doesNotMatch(html, /provider-secret|one-time-secret|private-state|<script/);
    assert.match(html, /href="\/console\/auth\/login"/);
  }
  const api = await fetch(`${origin}/console-api/v1/auth/callback?code=test&state=test`, { redirect: 'manual' });
  assert.equal(api.status, 503);
  assert.equal((await api.json()).code, 'INTERNAL_ERROR');
  const unknown = await fetch(`${origin}/console/auth/error?reason=${encodeURIComponent('<script>alert(1)</script>')}`);
  assert.doesNotMatch(await unknown.text(), /<script/);
});

test('Works login transport failures also offer a retry screen', async (context) => {
  const upstream = createServer();
  const upstreamOrigin = await listen(upstream);
  await close(upstream);
  const server = createConsoleWebServer({ aiServerOrigin: upstreamOrigin });
  const origin = await listen(server);
  context.after(() => close(server));
  const result = await fetch(`${origin}/console/auth/login`, { redirect: 'manual' });
  assert.equal(result.status, 303);
  assert.equal(result.headers.get('location'), '/console/auth/error?reason=unavailable');
});

test('Console API 요청만 AI Server로 전달한다', async (context) => {
  const received = [];
  const upstream = createServer(async (request, response) => {
    let body = '';
    for await (const chunk of request) body += chunk;
    received.push({
      url: request.url,
      method: request.method,
      body,
      correlationId: request.headers['x-correlation-id'],
    });
    response.writeHead(201, {
      'content-type': 'application/json',
      'x-correlation-id': 'upstream-1',
    });
    response.end(JSON.stringify({ id: 'created-app' }));
  });
  const upstreamOrigin = await listen(upstream);
  const server = createConsoleWebServer({ aiServerOrigin: upstreamOrigin });
  const origin = await listen(server);
  context.after(async () => {
    await close(server);
    await close(upstream);
  });

  const response = await fetch(`${origin}/console-api/v1/apps?status=active`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-correlation-id': 'browser-1',
    },
    body: JSON.stringify({ appname: 'Support' }),
  });

  assert.equal(response.status, 201);
  assert.equal(response.headers.get('x-correlation-id'), 'upstream-1');
  assert.deepEqual(await response.json(), { id: 'created-app' });
  assert.deepEqual(received, [
    {
      url: '/console-api/v1/apps?status=active',
      method: 'POST',
      body: JSON.stringify({ appname: 'Support' }),
      correlationId: 'browser-1',
    },
  ]);
});

test('1MB가 넘는 지식 multipart 업로드를 AI Server로 전달한다', async (context) => {
  let received;
  const upstream = createServer(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    received = { size: Buffer.concat(chunks).length, type: request.headers['content-type'] };
    response.writeHead(201, { 'content-type': 'application/json' });
    response.end(JSON.stringify({ id: 'file-1' }));
  });
  const upstreamOrigin = await listen(upstream);
  const server = createConsoleWebServer({ aiServerOrigin: upstreamOrigin });
  const origin = await listen(server);
  context.after(async () => { await close(server); await close(upstream); });
  const form = new FormData();
  form.append('file', new File([Buffer.alloc(1_100_000, 65)], 'large.txt', { type: 'text/plain' }));
  const response = await fetch(`${origin}/console-api/v1/apps/00000000-0000-4000-8000-000000000001/knowledge/files`, { method: 'POST', body: form });
  assert.equal(response.status, 201);
  assert.ok(received.size > 1_048_576);
  assert.match(received.type, /^multipart\/form-data; boundary=/);
});

test('CSV 다운로드에 필요한 제한된 응답 header를 전달한다', async (context) => {
  const upstream = createServer((request, response) => {
    response.writeHead(200, {
      'content-type': 'text/csv; charset=utf-8',
      'content-disposition': 'attachment; filename="request-logs.csv"',
      'x-export-row-count': '1',
      'x-export-truncated': 'false',
      'x-internal-secret': 'do-not-forward',
    });
    response.end('status\r\nsuccess\r\n');
  });
  const upstreamOrigin = await listen(upstream);
  const server = createConsoleWebServer({ aiServerOrigin: upstreamOrigin });
  const origin = await listen(server);
  context.after(async () => {
    await close(server);
    await close(upstream);
  });

  const response = await fetch(
    `${origin}/console-api/v1/request-logs/export.csv`,
  );
  assert.equal(
    response.headers.get('content-disposition'),
    'attachment; filename="request-logs.csv"',
  );
  assert.equal(response.headers.get('x-export-row-count'), '1');
  assert.equal(response.headers.get('x-export-truncated'), 'false');
  assert.equal(response.headers.get('x-internal-secret'), null);
});

test('Playground는 허용된 답변 경로에만 API Key를 전달한다', async (context) => {
  const received = [];
  const upstream = createServer(async (request, response) => {
    let body = '';
    for await (const chunk of request) body += chunk;
    received.push({
      url: request.url,
      method: request.method,
      appkey: request.headers.appkey,
      cookie: request.headers.cookie,
      origin: request.headers.origin,
      appId: request.headers['x-console-playground-app-id'],
      body,
    });
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end(JSON.stringify({ answerable: true, answer: '완료' }));
  });
  const upstreamOrigin = await listen(upstream);
  const server = createConsoleWebServer({ aiServerOrigin: upstreamOrigin });
  const origin = await listen(server);
  context.after(async () => {
    await close(server);
    await close(upstream);
  });

  const input = { query: '등록된 정책은?', strict: true, modelId: 'approved-model' };
  const response = await fetch(
    `${origin}/console-playground-api/knowledge/answers`,
    {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-console-playground-appkey': 'temporary-key',
        'x-console-playground-app-id': 'selected-app',
        cookie: 'console-session=opaque',
        origin,
      },
      body: JSON.stringify(input),
    },
  );

  assert.equal(response.status, 200);
  assert.deepEqual(received, [
    {
      url: '/console-api/v1/playground/answers',
      method: 'POST',
      appkey: 'temporary-key',
      appId: 'selected-app',
      cookie: 'console-session=opaque',
      origin,
      body: JSON.stringify(input),
    },
  ]);

  assert.equal(
    (
      await fetch(`${origin}/console-playground-api/knowledge/search`, {
        method: 'POST',
        headers: { 'x-console-playground-appkey': 'temporary-key' },
      })
    ).status,
    404,
  );
  assert.equal(
    (
      await fetch(`${origin}/console-playground-api/knowledge/answers`, {
        method: 'POST',
      })
    ).status,
    400,
  );
});

test('Console 이외 경로와 존재하지 않는 asset은 노출하지 않는다', async (context) => {
  const server = createConsoleWebServer();
  const origin = await listen(server);
  context.after(() => close(server));

  assert.equal((await fetch(`${origin}/admin`)).status, 404);
  assert.equal(
    (await fetch(`${origin}/console-assets/missing.js`)).status,
    404,
  );
});
