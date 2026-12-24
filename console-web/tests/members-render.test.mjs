import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import vm from 'node:vm';

const source = await readFile(new URL('../public/app.js', import.meta.url), 'utf8');
const section = (start, end) => source.slice(source.indexOf(start), source.indexOf(end));
const userId = '0f197bac-dc38-4bc9-a69e-d633db3b8ec3';

function renderMembers(member, { source = 'works', editing = false } = {}) {
  const page = {
    company: { name: 'HJ Solution <테스트>' },
    source,
    worksEnabled: true,
    items: [{
      userId,
      displayName: '김멤버',
      membershipRole: 'MEMBER',
      consoleStatus: 'ACTIVE',
      permissions: ['apps:read'],
      canEdit: true,
      canRevoke: true,
      ...member,
    }],
    permissions: ['apps:read'],
  };
  const context = vm.createContext({ page, editing, userId });
  return vm.runInContext(
    [
      section('function escapeHtml(', 'function showToast('),
      section('const memberPermissionLabels', 'async function renderMembers('),
      "if (editing) memberEditor = { userId, mode: 'edit' };",
      'membersMarkup(page);',
    ].join('\n'),
    context,
  );
}

test('회사 이름과 직원 프로필을 표시하고 권한 버튼에 UUID를 넣지 않는다', () => {
  const html = renderMembers({ department: '개발 & 운영', position: '<수석>' });
  assert.match(html, /<h2 id="members-list-heading">HJ Solution &lt;테스트&gt; 멤버<\/h2>/);
  assert.match(html, /<strong>김멤버<\/strong>/);
  assert.match(html, /<small>개발 &amp; 운영 · &lt;수석&gt;<\/small>/);
  assert.match(html, /data-action="edit-member" data-member-index="0"/);
  assert.match(html, /data-action="revoke-member" data-member-index="0"/);
  assert.ok(!html.includes(userId));
  assert.doesNotMatch(html, /Works 회사 명단|<수석>/);
});

test('프로필이 없는 기존 응답에서도 권한 폼에 UUID가 드러나지 않는다', () => {
  const html = renderMembers({ displayName: '', email: null }, { source: 'console', editing: true });
  assert.match(html, /HJ Solution &lt;테스트&gt; Console 등록 멤버/);
  assert.match(html, /<h2>이름 미등록 Console 권한<\/h2>/);
  assert.match(html, /<strong>이름 미등록<\/strong>/);
  assert.doesNotMatch(html, /<small>|undefined|null/);
  assert.ok(!html.includes(userId));
});

test('Works가 부서나 직위를 null로 반환하면 입력된 프로필 값만 표시한다', () => {
  assert.match(renderMembers({ department: '품질관리', position: null }), /<small>품질관리<\/small>/);
  assert.match(renderMembers({ department: null, position: '매니저' }), /<small>매니저<\/small>/);
  assert.doesNotMatch(renderMembers({ department: null, position: null }), /<small>|undefined|null/);
});
