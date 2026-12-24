const messages = {
  'system-manager': ['회사 계정으로 로그인해 주세요', '현재 시스템 관리자 계정은 HJ-Works 정책에 따라 AI Console에 로그인할 수 없습니다. 시스템 관리자가 아닌 회사 계정으로 로그인해 주세요.'],
  'access-denied': ['Console 접근 승인이 필요합니다', '선택한 회사의 Console 멤버십과 역할 승인이 필요합니다. 회사 선택을 확인하거나 Console 관리자에게 권한을 요청해 주세요.'],
  expired: ['로그인을 다시 시작해 주세요', '로그인 요청이 만료되었거나 확인에 실패했습니다. HJ-Works에서 사용할 회사를 선택한 뒤 다시 로그인해 주세요.'],
  unavailable: ['로그인 서비스에 연결할 수 없습니다', '잠시 후 다시 로그인해 주세요. 문제가 계속되면 Console 관리자에게 문의해 주세요.'],
};

export function redirectAuthError(response, status, code, cookies = []) {
  const reason = status >= 500 ? 'unavailable'
    : status === 403 ? (code === 'WORKS_SYSTEM_MANAGER_ACCESS_UNSUPPORTED' ? 'system-manager' : 'access-denied')
    : 'expired';
  response.writeHead(303, {
    location: `/console/auth/error?reason=${reason}`,
    'cache-control': 'no-store',
    'referrer-policy': 'no-referrer',
    ...(cookies.length ? { 'set-cookie': cookies } : {}),
  });
  response.end();
}

export function serveAuthError(response, reason) {
  const [title, message] = Object.hasOwn(messages, reason) ? messages[reason] : messages.expired;
  response.writeHead(200, {
    'content-type': 'text/html; charset=utf-8',
    'cache-control': 'no-store',
    'referrer-policy': 'no-referrer',
    'x-content-type-options': 'nosniff',
    'content-security-policy': "default-src 'none'; style-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
  });
  response.end(`<!doctype html><html lang="ko"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>로그인 안내 · HJ AI Console</title><link rel="stylesheet" href="/console-assets/styles.css"></head><body><main class="auth-error-page"><section class="panel"><p class="eyebrow">HJ AI CONSOLE</p><h1>${title}</h1><p>${message}</p><p>다른 회사나 계정을 사용하려면 HJ-Works에서 먼저 변경한 뒤 다시 로그인하세요.</p><a class="button primary" href="/console/auth/login">HJ-Works 로그인 다시 시작</a> <a class="button secondary" href="/console">Console 홈</a></section></main></body></html>`);
}
