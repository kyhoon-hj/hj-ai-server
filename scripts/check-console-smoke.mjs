import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';

const probes = [
  { id: 'document', path: '/console', status: 200, type: 'text/html', noStore: true, marker: 'HJ AI Console' },
  { id: 'auth-error', path: '/console/auth/error?reason=expired', status: 200, type: 'text/html', noStore: true, marker: 'HJ-Works 로그인 다시 시작' },
  { id: 'script', path: '/console-assets/app.js', status: 200, type: 'text/javascript' },
  { id: 'stylesheet', path: '/console-assets/styles.css', status: 200, type: 'text/css' },
  { id: 'anonymous-session', path: '/console-api/v1/auth/session', status: 401, type: 'application/json', noStore: true },
  { id: 'anonymous-apps', path: '/console-api/v1/apps', status: 401, type: 'application/json', noStore: true },
  { id: 'playground-method', path: '/console-playground-api/knowledge/answers', status: 405, type: 'application/json', noStore: true, code: 'METHOD_NOT_ALLOWED' },
  { id: 'playground-key', path: '/console-playground-api/knowledge/answers', method: 'POST', status: 400, type: 'application/json', noStore: true, code: 'PLAYGROUND_APPKEY_REQUIRED' },
  { id: 'playground-path', path: '/console-playground-api/knowledge/search', status: 404, type: 'text/plain', noStore: true },
];

function validateOrigin(input) {
  let url;
  try { url = new URL(input); } catch { throw new Error('CONSOLE_SMOKE_INVALID_ORIGIN'); }
  const loopback = ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname);
  if (
    !['http:', 'https:'].includes(url.protocol) ||
    (url.protocol === 'http:' && !loopback) ||
    url.username || url.password || url.pathname !== '/' || url.search || url.hash
  ) throw new Error('CONSOLE_SMOKE_INVALID_ORIGIN');
  return url.origin;
}

function safeCsp(value) {
  // Nginx may add a second policy; browsers enforce each policy independently.
  return (value ?? '').split(',').every(safeCspPolicy);
}

function safeCspPolicy(value) {
  const directives = new Map();
  for (const part of value.split(';')) {
    const [name, ...sources] = part.trim().split(/\s+/);
    // Browsers use the first occurrence of a directive in a policy.
    if (!directives.has(name.toLowerCase())) directives.set(name.toLowerCase(), sources);
  }
  const only = (name, allowed, fallback = false) => {
    const sources = directives.get(name) ?? (fallback ? directives.get('default-src') : undefined);
    return sources?.length === 1 && allowed.includes(sources[0]);
  };
  return only('default-src', ["'self'", "'none'"]) &&
    only('script-src', ["'self'", "'none'"], true) &&
    only('connect-src', ["'self'", "'none'"], true) &&
    only('frame-ancestors', ["'none'"]) &&
    only('base-uri', ["'self'", "'none'"]) &&
    only('form-action', ["'self'", "'none'"]);
}

// No cookies, credentials, login/callback, admin endpoints, or provider calls.
export async function checkConsoleSmoke({ origin: input, timeoutMs = 5000 }) {
  const origin = validateOrigin(input);
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 30_000) {
    throw new Error('CONSOLE_SMOKE_INVALID_TIMEOUT');
  }
  const results = await Promise.all(probes.map(async (probe) => {
    const started = performance.now();
    let status = null;
    try {
      const response = await fetch(new URL(probe.path, origin), {
        method: probe.method ?? 'GET',
        redirect: 'manual',
        credentials: 'omit',
        signal: AbortSignal.timeout(timeoutMs),
      });
      status = response.status;
      const body = await response.text();
      let content = !probe.marker || body.includes(probe.marker);
      if (probe.type === 'application/json') {
        try {
          const data = JSON.parse(body);
          content = data !== null && typeof data === 'object' && !Array.isArray(data) &&
            (!probe.code || data.code === probe.code);
        } catch { content = false; }
      }
      const checks = {
        status: status === probe.status,
        contentType: response.headers.get('content-type')?.split(';')[0].trim() === probe.type,
        noStore: !probe.noStore || /(?:^|,)\s*no-store\s*(?:,|$)/i.test(response.headers.get('cache-control') ?? ''),
        nosniff: response.headers.get('x-content-type-options') === 'nosniff',
        referrerPolicy: response.headers.get('referrer-policy') === 'no-referrer',
        csp: safeCsp(response.headers.get('content-security-policy')),
        content,
      };
      return { id: probe.id, status, durationMs: Math.round(performance.now() - started), ok: Object.values(checks).every(Boolean), checks };
    } catch (error) {
      // Never print raw errors, redirect locations, response bodies, or cookies.
      return { id: probe.id, status, durationMs: Math.round(performance.now() - started), ok: false,
        error: ['TimeoutError', 'AbortError'].includes(error?.name) ? 'TIMEOUT' : 'REQUEST_FAILED' };
    }
  }));
  return { checkedAt: new Date().toISOString(), origin, ok: results.every((result) => result.ok), results };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [origin, option, timeout, ...extra] = process.argv.slice(2);
  if (!origin || (option && (option !== '--timeout-ms' || !timeout)) || extra.length) {
    process.stderr.write('Usage: node scripts/check-console-smoke.mjs <origin> [--timeout-ms 5000]\n');
    process.exitCode = 2;
  } else {
    try {
      const report = await checkConsoleSmoke({ origin, timeoutMs: timeout === undefined ? 5000 : Number(timeout) });
      process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
      process.exitCode = report.ok ? 0 : 1;
    } catch {
      process.stderr.write('CONSOLE_SMOKE_INVALID_CONFIGURATION\n');
      process.exitCode = 2;
    }
  }
}
