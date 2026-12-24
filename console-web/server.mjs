import { createReadStream } from 'node:fs';
import { access, readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { extname, join, normalize } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { redirectAuthError, serveAuthError } from './auth-error.mjs';
import { AI_SERVER_STANDARD_PORT, CONSOLE_WEB_PORT } from './port.config.mjs';

const publicDirectory = fileURLToPath(new URL('./public/', import.meta.url));
const contentTypes = new Map([
  ['.css', 'text/css; charset=utf-8'],
  ['.html', 'text/html; charset=utf-8'],
  ['.js', 'text/javascript; charset=utf-8'],
  ['.svg', 'image/svg+xml'],
]);

function isConsoleDocument(pathname) {
  return pathname === '/console' || pathname.startsWith('/console/');
}

function publicFile(pathname) {
  if (!pathname.startsWith('/console-assets/')) return null;
  const relativePath = normalize(pathname.slice('/console-assets/'.length));
  if (
    !relativePath ||
    relativePath.startsWith('..') ||
    relativePath.includes(':')
  ) {
    return null;
  }
  return join(publicDirectory, relativePath);
}

async function serveFile(response, path, cacheControl) {
  try {
    await access(path);
    response.writeHead(200, {
      'content-type':
        contentTypes.get(extname(path)) ?? 'application/octet-stream',
      'cache-control': cacheControl,
      'x-content-type-options': 'nosniff',
    });
    createReadStream(path).pipe(response);
    return true;
  } catch {
    return false;
  }
}

async function readRequestBody(request, maxBytes = 1_048_576) {
  const chunks = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > maxBytes) throw new Error('REQUEST_BODY_TOO_LARGE');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

async function proxyConsoleApi(request, response, aiServerOrigin) {
  const authDocument = request.method === 'GET' && ['/console/auth/login', '/console/auth/callback'].includes(new URL(request.url, 'http://console.local').pathname);
  const requestPath = request.url.startsWith('/console/auth/')
    ? request.url.replace('/console/auth/', '/console-api/v1/auth/')
    : request.url;
  const incoming = new URL(requestPath, 'http://console.local');
  const target = new URL(aiServerOrigin);
  target.pathname = incoming.pathname;
  target.search = incoming.search;
  const upload =
    request.method === 'POST' &&
    /^\/console-api\/v1\/apps\/[0-9a-f-]+\/knowledge\/files$/i.test(
      target.pathname,
    );
  const configuredUploadMb = Number(process.env.KNOWLEDGE_MAX_FILE_SIZE_MB ?? 30);
  const uploadMb =
    Number.isInteger(configuredUploadMb) &&
    configuredUploadMb >= 1 &&
    configuredUploadMb <= 100
      ? configuredUploadMb
      : 30;
  const controller = new AbortController();
  const worksRoundTrips = target.pathname === '/console-api/v1/auth/callback' ||
    /^\/console-api\/v1\/members(?:\/|$)/.test(target.pathname);
  const timeout = setTimeout(() => controller.abort(), upload ? 120_000 : worksRoundTrips ? 25_000 : 10_000);
  try {
    const body = ['GET', 'HEAD'].includes(request.method)
      ? undefined
      : await readRequestBody(
          request,
          upload ? uploadMb * 1024 * 1024 + 65_536 : 1_048_576,
        );
    const upstream = await fetch(target, {
      method: request.method,
      headers: {
        accept: request.headers.accept ?? 'application/json',
        ...(request.headers['content-type']
          ? { 'content-type': request.headers['content-type'] }
          : {}),
        'x-correlation-id': request.headers['x-correlation-id'] ?? randomUUID(),
        ...(request.headers.cookie ? { cookie: request.headers.cookie } : {}),
        ...(request.headers.origin ? { origin: request.headers.origin } : {}),
      },
      body,
      redirect: 'manual',
      signal: controller.signal,
    });
    const payload = Buffer.from(await upstream.arrayBuffer());
    if (authDocument && upstream.status >= 400) {
      let code;
      try { code = JSON.parse(payload.toString('utf8')).code; } catch { /* Never render upstream error bodies. */ }
      redirectAuthError(response, upstream.status, code, upstream.headers.getSetCookie());
      return;
    }
    response.writeHead(upstream.status, {
      'content-type':
        upstream.headers.get('content-type') ?? 'application/json',
      'cache-control': 'no-store',
      ...(upstream.headers.get('x-correlation-id')
        ? { 'x-correlation-id': upstream.headers.get('x-correlation-id') }
        : {}),
      ...(upstream.headers.getSetCookie().length
        ? { 'set-cookie': upstream.headers.getSetCookie() }
        : {}),
      ...(upstream.headers.get('location') ? { location: upstream.headers.get('location') } : {}),
      ...(upstream.headers.get('retry-after') ? { 'retry-after': upstream.headers.get('retry-after') } : {}),
      'referrer-policy': 'no-referrer',
      ...(upstream.headers.get('content-disposition')
        ? { 'content-disposition': upstream.headers.get('content-disposition') }
        : {}),
      ...(upstream.headers.get('x-export-row-count')
        ? { 'x-export-row-count': upstream.headers.get('x-export-row-count') }
        : {}),
      ...(upstream.headers.get('x-export-truncated')
        ? { 'x-export-truncated': upstream.headers.get('x-export-truncated') }
        : {}),
    });
    response.end(payload);
  } catch (error) {
    if (authDocument) {
      redirectAuthError(response, 502);
      return;
    }
    const timedOut = error?.name === 'AbortError';
    const tooLarge = error?.message === 'REQUEST_BODY_TOO_LARGE';
    response.writeHead(tooLarge ? 413 : timedOut ? 504 : 502, {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
    });
    response.end(
      JSON.stringify({
        code: tooLarge
          ? 'CONSOLE_REQUEST_BODY_TOO_LARGE'
          : timedOut
          ? 'CONSOLE_UPSTREAM_TIMEOUT'
          : 'CONSOLE_UPSTREAM_UNAVAILABLE',
        message: tooLarge
          ? '파일 크기 제한을 초과했습니다.'
          : timedOut
          ? 'AI Server 응답 시간이 초과되었습니다.'
          : 'AI Server에 연결할 수 없습니다.',
      }),
    );
  } finally {
    clearTimeout(timeout);
  }
}

function singleHeader(value) {
  return Array.isArray(value) ? value[0] : value;
}

async function proxyPlaygroundAnswer(request, response, aiServerOrigin) {
  if (request.method !== 'POST') {
    response.writeHead(405, {
      allow: 'POST',
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
    });
    response.end(
      JSON.stringify({
        code: 'METHOD_NOT_ALLOWED',
        message: 'Playground 답변 실행은 POST 요청만 허용합니다.',
      }),
    );
    return;
  }

  const appkey = singleHeader(request.headers['x-console-playground-appkey']);
  if (!appkey) {
    response.writeHead(400, {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
    });
    response.end(
      JSON.stringify({
        code: 'PLAYGROUND_APPKEY_REQUIRED',
        message: '실행할 API Key를 입력하세요.',
      }),
    );
    return;
  }

  const target = new URL('/console-api/v1/playground/answers', aiServerOrigin);
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 60_000);
  try {
    const body = await readRequestBody(request);
    const upstream = await fetch(target, {
      method: 'POST',
      headers: {
        accept: 'application/json',
        'content-type': 'application/json',
        appkey,
        'x-correlation-id': request.headers['x-correlation-id'] ?? randomUUID(),
        ...(request.headers.cookie ? { cookie: request.headers.cookie } : {}),
        ...(request.headers.origin ? { origin: request.headers.origin } : {}),
        ...(request.headers['x-console-playground-app-id']
          ? { 'x-console-playground-app-id': singleHeader(request.headers['x-console-playground-app-id']) }
          : {}),
      },
      body,
      redirect: 'manual',
      signal: controller.signal,
    });
    const payload = Buffer.from(await upstream.arrayBuffer());
    response.writeHead(upstream.status, {
      'content-type':
        upstream.headers.get('content-type') ?? 'application/json',
      'cache-control': 'no-store',
      ...(upstream.headers.get('x-correlation-id')
        ? { 'x-correlation-id': upstream.headers.get('x-correlation-id') }
        : {}),
    });
    response.end(payload);
  } catch (error) {
    const timedOut = error?.name === 'AbortError';
    response.writeHead(timedOut ? 504 : 502, {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
    });
    response.end(
      JSON.stringify({
        code: timedOut
          ? 'PLAYGROUND_UPSTREAM_TIMEOUT'
          : 'PLAYGROUND_UPSTREAM_UNAVAILABLE',
        message: timedOut
          ? '답변 생성 시간이 초과되었습니다.'
          : 'AI Server에 연결할 수 없습니다.',
      }),
    );
  } finally {
    clearTimeout(timeout);
  }
}

export function createConsoleWebServer(options = {}) {
  const aiServerOrigin =
    options.aiServerOrigin ??
    process.env.AI_SERVER_ORIGIN ??
    `http://127.0.0.1:${AI_SERVER_STANDARD_PORT}`;
  return createServer(async (request, response) => {
    response.setHeader('Referrer-Policy', 'no-referrer');
    response.setHeader('X-Content-Type-Options', 'nosniff');
    response.setHeader('Content-Security-Policy', "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'self'; form-action 'self'");
    const url = new URL(request.url ?? '/', 'http://console.local');
    if (request.method === 'GET' && url.pathname === '/console/auth/error') {
      serveAuthError(response, url.searchParams.get('reason'));
      return;
    }
    if (url.pathname.startsWith('/console-api/') || ['/console/auth/login', '/console/auth/callback'].includes(url.pathname)) {
      await proxyConsoleApi(request, response, aiServerOrigin);
      return;
    }

    if (url.pathname === '/console-playground-api/knowledge/answers') {
      await proxyPlaygroundAnswer(request, response, aiServerOrigin);
      return;
    }

    const asset = publicFile(url.pathname);
    if (asset && (await serveFile(response, asset, 'no-cache'))) {
      return;
    }

    if (isConsoleDocument(url.pathname)) {
      await serveFile(
        response,
        join(publicDirectory, 'index.html'),
        'no-store',
      );
      return;
    }

    response.writeHead(404, {
      'content-type': 'text/plain; charset=utf-8',
      'cache-control': 'no-store',
    });
    response.end('Not Found');
  });
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const server = createConsoleWebServer();
  server.listen(CONSOLE_WEB_PORT, '127.0.0.1', () => {
    process.stdout.write(
      `HJ AI Console: http://127.0.0.1:${CONSOLE_WEB_PORT}/console/apps\n`,
    );
  });
}
