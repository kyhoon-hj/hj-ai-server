import { consoleRequest } from './api.js';

const esc = (value) => String(value ?? '').replace(/[&<>"']/g, ch => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
})[ch]);
const enc = encodeURIComponent;
const statusName = { DRAFT: '초안', SCHEDULED: '시행 예정', EXPIRED: '시행 종료', EFFECTIVE: '시행 중', WITHDRAWN: '철회' };
const field = (name, label, required = true, value = '') =>
  `<label>${label}<input name="${name}" value="${esc(value)}" ${required ? 'required' : ''}></label>`;
const labelButton = (text) => `<button class="button primary" type="submit">${text}</button>`;
const kst = (value) => value ? new Intl.DateTimeFormat('ko-KR', {
  timeZone: 'Asia/Seoul', dateStyle: 'short', timeStyle: 'medium',
}).format(new Date(value)) : '—';

export async function renderPolicyLedger(view, appId, tabs) {
  const root = document.createElement('div');
  view.replaceChildren(root);
  root.className = 'policy-ledger';
  const base = '/console-api/v1/apps/' + enc(appId) + '/policies';
  const page = '/console/apps/' + enc(appId) + '/policies';
  const link = (policy, revision) => page + '?' + new URLSearchParams(
    revision ? { policy, revision } : { policy },
  );
  const query = new URLSearchParams(location.search);
  root.innerHTML = `<header class="page-heading"><h1>정책 관리</h1></header>${tabs}<p role="status"></p><div class="policy-body"></div>`;
  const body = root.querySelector('.policy-body');
  const message = root.querySelector('[role=status]');
  const showError = (error) => { message.textContent = error.message; };
  try {
    const [identity, docs] = await Promise.all([
      consoleRequest('/console-api/v1/auth/session'), consoleRequest(base),
    ]);
    const canWrite = identity.permissions.includes('policies:write');
    const canApprove = identity.permissions.includes('policies:approve');
    const selected = query.get('policy') ?? docs[0]?.policyId;
    const revisions = base + '/' + enc(selected) + '/revisions';
    const revision = query.get('revision');
    if (revision && selected) {
      const source = await consoleRequest(revisions + '/' + enc(revision));
      body.innerHTML = `<section class="panel detail-card"><a href="${esc(link(selected))}">← 정책 이력</a>
        <h2>${esc(source.sourceLocation)}</h2><p>${esc(selected)} / ${esc(source.revisionId)} · ${esc(source.sourceId)}</p>
        <pre class="answer-copy">${esc(source.content)}</pre><small>SHA-256 · ${esc(source.contentHash)}</small></section>`;
      return;
    }
    const doc = selected ? await consoleRequest(revisions) : null;
    const sourceLink = (policy, rev, label) =>
      `<a href="${esc(link(policy, rev))}">${esc(label)}</a>`;
    const rows = doc?.revisions.map(r => {
      const action = canApprove && r.status === 'DRAFT' && r.createdBy !== 'console:' + identity.identityId
        ? `<form data-kind="approve" data-revision="${esc(r.revisionId)}">${labelButton('승인')}</form>`
        : canApprove && r.status === 'APPROVED'
          ? `<details><summary>개정 철회</summary><form data-kind="withdraw" data-revision="${esc(r.revisionId)}">${field('reason','철회 사유')}${labelButton('철회 확정')}</form></details>` : '';
      return `<article class="panel detail-card" data-row="${esc(r.revisionId)}"><h3>${esc(r.revisionId)} · ${esc(statusName[r.phase] ?? r.phase)}</h3>
        <p>시행 ${esc(r.effectiveFrom)} 이상 · ${r.effectiveTo ? esc(r.effectiveTo) + ' 미만' : '종료 미지정'}</p>
        <p>${sourceLink(selected, r.revisionId, r.sourceLocation)}</p>
        <details><summary>작성·승인·철회 이력</summary><dl>
        <dt>작성</dt><dd>${esc(kst(r.createdAt))} · ${esc(r.createdBy)} · ${esc(r.changeReason)}</dd>
        ${r.approvedAt ? `<dt>승인</dt><dd>${esc(kst(r.approvedAt))} · ${esc(r.approvedBy)}</dd>` : ''}
        ${r.withdrawnAt ? `<dt>철회</dt><dd>${esc(kst(r.withdrawnAt))} · ${esc(r.withdrawnBy)} · ${esc(r.withdrawalReason)}</dd>` : ''}</dl></details>${action}</article>`;
    }).join('') ?? '';
    body.innerHTML = `<section class="panel detail-card"><h2>정책 목록</h2>
      ${docs.length ? `<ul>${docs.map(d => `<li><a href="${esc(link(d.policyId))}">${esc(d.policyId)}</a> · ${esc(d.parkingId)} / ${esc(d.productCode ?? '공통')}</li>`).join('')}</ul>` : '<p>등록된 정책이 없습니다.</p>'}
      ${canWrite ? `<details><summary>시험 정책 등록</summary><form data-kind="register" class="form-grid">
        ${field('policyId','정책 ID')}${field('parkingId','주차장 ID')}${field('productCode','상품 코드')}${field('terms','검색어 (쉼표 구분)')}${labelButton('정책 등록')}</form></details>` : ''}</section>
      ${doc ? `<section class="panel detail-card"><h2>${esc(selected)}</h2><p>주차장 ${esc(doc.parkingId)} · 상품 ${esc(doc.productCode ?? '공통')}</p>
      ${canWrite ? `<details><summary>개정 작성</summary><form data-kind="draft" class="form-grid">
      ${field('revisionId','개정 ID')}${field('previousRevisionId','이전 개정 ID',false, doc.revisions.at(-1)?.revisionId)}
      ${field('sourceId','출처 ID')}${field('sourceLocation','원문 위치')}<label>원문<textarea required name="content"></textarea></label>
      ${field('effectiveFrom','시행 시작 (시간대 포함)')}${field('effectiveTo','시행 종료 (시간대 포함)', false)}
      ${field('changeReason','개정 사유')}${labelButton('초안 저장')}</form></details>` : ''}</section>
      ${rows}<section class="panel detail-card"><h2>상담 정책 검색</h2><form data-kind="search" class="form-grid">
      ${field('question','상담 질문')}<label>검색 기준<select name="mode"><option value="AS_OF">구매 기준 시각</option><option value="EXPLICIT_REVISION">개정 지정</option></select></label>
      ${field('asOf','구매 시각 (시간대 포함)')}<label hidden>지정 개정<select name="revision">${doc.revisions.map(r => `<option>${esc(r.revisionId)}</option>`).join('')}</select></label>
      ${labelButton('검색')}</form><div aria-live="polite" data-results></div></section>` : ''}`;
    const search = body.querySelector('[data-kind=search]');
    search?.elements.mode.addEventListener('change', () => {
      const asOf = search.elements.mode.value === 'AS_OF';
      search.elements.asOf.required = asOf;
      search.elements.asOf.parentElement.hidden = !asOf;
      search.elements.revision.parentElement.hidden = asOf;
    });
    body.addEventListener('submit', async event => {
      event.preventDefault();
      const form = event.target;
      const kind = form.dataset.kind;
      const data = Object.fromEntries(new FormData(form));
      const submit = form.querySelector('button');
      const post = (path, payload) => consoleRequest(path, { method: 'POST', body: payload });
      submit.disabled = true;
      message.textContent = '';
      try {
        if (kind === 'search') {
          const results = body.querySelector('[data-results]');
          results.replaceChildren();
          const selection = data.mode === 'AS_OF' ? { mode: data.mode, asOf: data.asOf } :
            { mode: data.mode, policyId: selected, revisionId: data.revision };
          const { policyRefs } = await post(base + '/' + enc(selected) + '/search', { question: data.question, selection });
          const target = policyRefs.filter(r => r.policyId === selected).length;
          results.innerHTML = `<h3>대상 정책 ${target}건 · 다른 정책 ${policyRefs.length - target}건</h3><ul>${policyRefs.map(r =>
            `<li>${esc(r.policyId)} / ${esc(r.revisionId)} · ${sourceLink(r.policyId, r.revisionId, r.sourceLocation)}</li>`).join('')}</ul>`;
        } else if (kind === 'register') {
          await post(base, { policyId: data.policyId, parkingId: data.parkingId, productCode: data.productCode, searchTerms: data.terms.split(',').map(t => t.trim()).filter(Boolean), synthetic: true });
          location.assign(link(data.policyId));
        } else {
          if (kind === 'draft') {
            const { content, ...meta } = data;
            await post(revisions, { ...meta, previousRevisionId: meta.previousRevisionId || null, effectiveTo: meta.effectiveTo || null, source: { content } });
          } else {
            await post(revisions + '/' + enc(form.dataset.revision) + '/' + kind, kind === 'withdraw' ? { reason: data.reason } : {});
          }
          location.assign(link(selected));
        }
      } catch (error) { showError(error); }
      finally { submit.disabled = false; }
    });
  } catch (error) { showError(error); }
}
