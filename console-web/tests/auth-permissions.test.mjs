import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import vm from 'node:vm';

const source = (await readFile(new URL('../public/auth.js', import.meta.url), 'utf8')).replace(/^import[^\n]+\n/, '');

for (const [role, permissions] of [
  ['viewer', ['apps:read', 'knowledge:read']],
  ['knowledge-manager', ['apps:read', 'knowledge:read', 'knowledge:write']],
  ['app-manager', ['apps:read', 'apps:write', 'credentials:rotate']],
]) {
  test(`session permissions constrain ${role} controls, including app status select`, async () => {
    const controls = ['input', 'textarea', 'select', 'button'].map(tag => ({ tag, disabled: false }));
    const actions = ['create', 'issue-credential', 'index-knowledge', 'archive-knowledge'].map(action => ({ dataset: { action }, hidden: false }));
    const elements = new Map();
    for (const id of ['#session-logout', '#session-user', '#session-organization', '#session-role', '.environment', '#app-view', '#knowledge-upload-form', '#knowledge-policy-form']) elements.set(id, { hidden: true, addEventListener() {} });
    elements.set('#detail-form', { querySelectorAll(selector) { return controls.filter(el => selector.split(',').map(s => s.trim()).includes(el.tag)); } });
    let observer;
    const context = vm.createContext({
      consoleRequest: async () => ({ displayName: '테스트 사용자', organizationName: '테스트 조직', permissions }),
      document: { querySelector: selector => elements.get(selector), querySelectorAll: () => actions },
      MutationObserver: class { constructor(callback) { observer = callback; } observe() {} },
    });
    await vm.runInContext(`(async () => {${source}})()`, context);
    assert.equal(elements.get('#session-user').textContent, '테스트 사용자');
    assert.equal(controls.every(el => el.disabled), !permissions.includes('apps:write'));
    assert.equal(actions[0].hidden, !permissions.includes('apps:write'));
    assert.equal(actions[1].hidden, !permissions.includes('credentials:rotate'));
    assert.equal(actions[2].hidden, !permissions.includes('knowledge:write'));
    assert.equal(elements.get('#knowledge-upload-form').hidden, !permissions.includes('knowledge:write'));
    if (permissions.includes('apps:write')) {
      controls[3].disabled = true;
      observer();
      assert.equal(controls[3].disabled, true, 'permission projection must not re-enable an in-flight submit');
    }
  });
}
