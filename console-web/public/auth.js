import { consoleRequest } from './api.js';

const logout = document.querySelector('#session-logout');
try {
  const session = await consoleRequest('/console-api/v1/auth/session');
  const local = session.authenticationSource === 'test-fixture';
  document.querySelector('#session-user').textContent = session.displayName || (local ? '로컬 검수자' : 'Works 사용자');
  document.querySelector('#session-organization').textContent = session.organizationName || (local ? '로컬 개발 조직' : '선택 조직');
  document.querySelector('#session-role').textContent = 'Console';
  document.querySelector('.environment').textContent = local ? '로컬 개발' : 'HJ-Works';
  logout.hidden = local;
  const permissions = new Set(session.permissions);
  const required = {
    create: 'apps:write',
    'issue-credential': 'credentials:rotate',
    'rotate-credential': 'credentials:rotate',
    'revoke-credential': 'credentials:revoke',
    'index-knowledge': 'knowledge:write',
    'reindex-knowledge': 'knowledge:write',
    'retry-knowledge-job': 'knowledge:write',
    'archive-knowledge': 'knowledge:write',
    'delete-knowledge-object': 'knowledge:write',
    'retry-knowledge-cleanup': 'knowledge:write',
  };
  const applyPermissions = () => {
    for (const link of document.querySelectorAll('a[data-policy-app]')) {
      if (link.dataset.policyApp) link.hidden = link.dataset.policyApp !== session.policyAppId;
    }
    for (const element of document.querySelectorAll('[data-action]')) {
      const permission = required[element.dataset.action];
      if (permission) element.hidden = !permissions.has(permission);
    }
    for (const selector of ['#knowledge-upload-form', '#knowledge-policy-form']) {
      const form = document.querySelector(selector);
      if (form) form.hidden = !permissions.has('knowledge:write');
    }
    if (!permissions.has('apps:write')) {
      for (const selector of ['#detail-form', '#model-settings-form']) {
        const form = document.querySelector(selector);
        if (form) {
          for (const input of form.querySelectorAll('input, textarea, select, button')) input.disabled = true;
        }
      }
    }
  };
  applyPermissions();
  new MutationObserver(applyPermissions).observe(document.querySelector('#app-view'), { childList: true, subtree: true });
} catch {
  // API views show the login or unavailable state; never display a fictitious identity.
  document.querySelector('#session-organization').textContent = '미선택';
}

logout.addEventListener('click', async () => {
  logout.disabled = true;
  try {
    await consoleRequest('/console-api/v1/auth/logout', { method: 'POST' });
    window.location.replace('/console');
  } catch {
    logout.disabled = false;
    document.querySelector('#session-role').textContent = '로그아웃 실패 · 다시 시도';
  }
});
