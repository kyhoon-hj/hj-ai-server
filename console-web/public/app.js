import {
  appsApi,
  auditApi,
  ConsoleApiError,
  credentialsApi,
  knowledgeApi,
  membersApi,
  modelSettingsApi,
  playgroundApi,
  requestLogsApi,
  usageApi,
} from './api.js';
import { renderPolicyLedger } from './policies.js';

const view = document.querySelector('#app-view');
const breadcrumb = document.querySelector('#breadcrumb-current');
const createDialog = document.querySelector('#create-dialog');
const createForm = document.querySelector('#create-form');
const createError = document.querySelector('#create-error');
const createSubmit = document.querySelector('#create-submit');
const remark = createForm.elements.remark;
const remarkCount = document.querySelector('#remark-count');
const toastRegion = document.querySelector('#toast-region');
const sidebar = document.querySelector('#sidebar');
const mobileMenu = document.querySelector('.mobile-menu');
const mobileNavBackdrop = document.querySelector('#mobile-nav-backdrop');
const mobileNavigationMedia = window.matchMedia('(max-width: 900px)');
const credentialDialog = document.querySelector('#credential-dialog');
const credentialForm = document.querySelector('#credential-form');
const credentialError = document.querySelector('#credential-error');
const credentialSubmit = document.querySelector('#credential-submit');
const gracePeriodField = document.querySelector('#grace-period-field');
const keyRevealDialog = document.querySelector('#key-reveal-dialog');
const issuedKey = document.querySelector('#issued-key');
const copyKey = document.querySelector('#copy-key');
const keySavedConfirmation = document.querySelector('#key-saved-confirmation');
const closeKeyReveal = document.querySelector('#close-key-reveal');
const revokeDialog = document.querySelector('#revoke-dialog');
const revokeForm = document.querySelector('#revoke-form');
const revokeTarget = document.querySelector('#revoke-target');
const revokeError = document.querySelector('#revoke-error');
const revokeSubmit = document.querySelector('#revoke-submit');

const state = {
  apps: [],
  query: '',
  status: 'all',
  credentialMode: 'issue',
  credentialAppId: null,
  revokeCredentialId: null,
  usageDays: 30,
  usageEndpoint: '',
  requestLogs: [],
  requestLogApps: [],
  requestLogFilters: {
    days: 30,
    appId: '',
    status: '',
    requestId: '',
    errorCode: '',
    endpoint: '',
    modelId: '',
    appcode: '',
    period: '',
  },
  requestLogNextCursor: null,
  auditEvents: [],
  auditApps: [],
  auditFilters: {
    days: 30,
    eventType: '',
    appId: '',
    worksUserId: '',
  },
  auditNextCursor: null,
  knowledgeApp: null,
  knowledgeFiles: [],
  knowledgeSelectedFileId: null,
  knowledgeJobs: [],
  knowledgeJobsError: null,
  knowledgeIncludeArchived: false,
};

function escapeHtml(value = '') {
  return String(value)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#039;');
}

function formatDate(value, includeTime = false) {
  if (!value) return '—';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '—';
  return new Intl.DateTimeFormat('ko-KR', {
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    ...(includeTime ? { hour: '2-digit', minute: '2-digit' } : {}),
  }).format(date);
}

function showToast(message, kind = 'success') {
  const toast = document.createElement('div');
  toast.className = `toast ${kind === 'error' ? 'error' : ''}`;
  toast.textContent = message;
  toastRegion.append(toast);
  setTimeout(() => toast.remove(), 3500);
}

function navigate(path) {
  closeMobileNavigation(true);
  if (window.location.pathname !== path) history.pushState({}, '', path);
  void renderRoute();
}

function closeMobileNavigation(restoreFocus = false) {
  sidebar.classList.remove('open');
  mobileNavBackdrop.classList.remove('open');
  mobileMenu.setAttribute('aria-expanded', 'false');
  if (restoreFocus && mobileNavigationMedia.matches) mobileMenu.focus();
  sidebar.inert = mobileNavigationMedia.matches;
}

function toggleMobileNavigation() {
  const open = !sidebar.classList.contains('open');
  sidebar.classList.toggle('open', open);
  mobileNavBackdrop.classList.toggle('open', open);
  mobileMenu.setAttribute('aria-expanded', String(open));
  sidebar.inert = mobileNavigationMedia.matches && !open;
  if (open) sidebar.querySelector('.brand').focus();
  else mobileMenu.focus();
}

function setActiveNavigation(name) {
  document.querySelectorAll('.nav-item').forEach((item) => {
    const href = item.getAttribute('href');
    item.classList.toggle(
      'active',
      name === 'home'
        ? href === '/console'
        : name === 'settings'
          ? href === '/console/settings'
        : name === 'members'
          ? href === '/console/members'
        : name === 'audit'
          ? href === '/console/audit'
        : name === 'usage'
          ? href === '/console/usage'
          : name === 'request-logs' || name === 'request-log-detail'
            ? href === '/console/request-logs'
            : href === '/console/apps',
    );
  });
}

function errorMarkup(error, retry) {
  const loginPending = error instanceof ConsoleApiError && error.status === 401;
  return `<div class="error-state"><div class="state-copy"><div class="state-icon">${loginPending ? '◎' : '!'}</div><h2>${loginPending ? 'Console 로그인이 필요합니다' : error.status === 403 ? '접근 권한이 없습니다' : '정보를 불러오지 못했습니다'}</h2><p>${escapeHtml(loginPending ? 'HJ-Works에서 사용할 조직을 선택한 뒤 로그인해 주세요. 세션이 만료된 경우 다시 로그인할 수 있습니다.' : error.message)}</p>${error.correlationId ? `<span class="correlation">Request ${escapeHtml(error.correlationId)}</span>` : ''}${loginPending ? '<a class="button primary" href="/console/auth/login">HJ-Works 로그인</a>' : `<button class="button secondary" data-action="${retry}">다시 시도</button>`}</div></div>`;
}

function loadingMarkup(rows = true) {
  if (!rows)
    return '<div class="loading-state"><div class="state-copy"><div class="state-icon">◇</div><h2>앱 정보를 불러오는 중입니다</h2><p>조직 소유권과 앱 설정을 확인하고 있습니다.</p></div></div>';
  return `<div class="panel"><div class="panel-toolbar"><div class="skeleton" style="width:260px;height:36px"></div></div>${Array.from({ length: 4 }, () => '<div style="height:73px;padding:18px;border-top:1px solid #edf0ee"><div class="skeleton" style="width:42%;height:12px"></div><div class="skeleton" style="width:28%;height:8px;margin-top:9px"></div></div>').join('')}</div>`;
}

function detailTabs(appId, active) {
  const tab = (name, label, path) =>
    `<a class="${active === name ? 'active' : ''}" href="/console/apps/${appId}/${path}" data-link>${label}</a>`;
  return `<nav class="detail-tabs" aria-label="앱 설정">${tab('overview', '개요', 'overview')}${tab('credentials', 'API Credential', 'credentials')}${tab('playground', 'Playground', 'playground')}${tab('knowledge', '지식 관리', 'knowledge')}<a data-policy-app="${appId}" href="/console/apps/${appId}/policies" class="${active === 'policies' ? 'active' : ''}" hidden>정책 관리</a></nav>`;
}

function filteredApps() {
  const query = state.query.trim().toLocaleLowerCase('ko');
  return state.apps.filter((app) => {
    const statusMatches = state.status === 'all' || app.status === state.status;
    const queryMatches =
      !query ||
      `${app.appname} ${app.appcode} ${app.remark ?? ''}`
        .toLocaleLowerCase('ko')
        .includes(query);
    return statusMatches && queryMatches;
  });
}

function listMarkup() {
  const rows = filteredApps();
  const activeCount = state.apps.filter(
    (app) => app.status === 'active',
  ).length;
  const expiringCount = state.apps.filter((app) => {
    if (!app.appkeyExpiresAt) return false;
    const remaining = new Date(app.appkeyExpiresAt).getTime() - Date.now();
    return remaining > 0 && remaining < 30 * 24 * 60 * 60 * 1000;
  }).length;
  return `
    <div class="page-heading"><div><p class="eyebrow">APPLICATIONS</p><h1>AI 애플리케이션</h1><p>조직에서 사용하는 AI 앱과 연결 상태를 관리합니다.</p></div><button class="button primary" data-action="create">＋ 새 앱 만들기</button></div>
    <div class="summary-grid"><div class="summary-card highlight"><span>전체 앱</span><strong>${state.apps.length}</strong><small>applications</small></div><div class="summary-card"><span>활성 앱</span><strong>${activeCount}</strong><small>active</small></div><div class="summary-card"><span>30일 내 Key 만료</span><strong>${expiringCount}</strong><small>attention</small></div></div>
    <div class="panel">
      <div class="panel-toolbar"><label class="search"><span class="sr-only">앱 검색</span><input id="app-search" value="${escapeHtml(state.query)}" placeholder="이름, 앱 코드로 검색" /></label><div class="filter-group"><select id="status-filter" class="filter" aria-label="상태 필터"><option value="all" ${state.status === 'all' ? 'selected' : ''}>모든 상태</option><option value="active" ${state.status === 'active' ? 'selected' : ''}>활성</option><option value="inactive" ${state.status === 'inactive' ? 'selected' : ''}>비활성</option></select></div></div>
      ${rows.length ? `<table class="app-table apps-list"><thead><tr><th>애플리케이션</th><th style="width:26%">앱 코드</th><th style="width:86px">상태</th><th style="width:100px">채팅 API</th><th style="width:16%">최근 수정</th><th style="width:4%"></th></tr></thead><tbody>${rows.map((app) => `<tr tabindex="0" data-app-id="${app.id}"><td><div class="app-name"><span class="app-glyph">◇</span><span><strong>${escapeHtml(app.appname)}</strong><small>${escapeHtml(app.remark || '설명이 없습니다.')}</small></span></div></td><td class="mono">${escapeHtml(app.appcode)}</td><td><span class="status ${app.status === 'active' ? '' : 'inactive'}">${app.status === 'active' ? '활성' : '비활성'}</span></td><td><span class="status ${app.chatEnabled ? '' : 'inactive'}">${app.chatEnabled ? '허용' : '허용 안 함'}</span></td><td>${formatDate(app.updateat)}</td><td class="row-arrow">›</td></tr>`).join('')}</tbody></table>` : `<div class="empty-state"><div class="state-copy"><div class="state-icon">◇</div><h2>${state.apps.length ? '검색 결과가 없습니다' : '첫 번째 AI 앱을 만들어 보세요'}</h2><p>${state.apps.length ? '검색어나 상태 필터를 변경해 다시 확인하세요.' : '앱을 만들면 API 호출에 사용할 앱 코드와 관리 공간이 생성됩니다.'}</p>${state.apps.length ? '' : '<button class="button primary" data-action="create">＋ 새 앱 만들기</button>'}</div></div>`}
    </div>`;
}

async function renderList() {
  breadcrumb.textContent = '애플리케이션';
  document.title = '애플리케이션 · HJ AI Console';
  view.innerHTML = `<div class="page-heading"><div><p class="eyebrow">APPLICATIONS</p><h1>AI 애플리케이션</h1><p>조직에서 사용하는 AI 앱과 연결 상태를 관리합니다.</p></div></div>${loadingMarkup()}`;
  try {
    state.apps = await appsApi.list();
    view.innerHTML = listMarkup();
  } catch (error) {
    view.innerHTML = `<div class="page-heading"><div><p class="eyebrow">APPLICATIONS</p><h1>AI 애플리케이션</h1><p>조직에서 사용하는 AI 앱과 연결 상태를 관리합니다.</p></div></div><div class="panel">${errorMarkup(error, 'reload-list')}</div>`;
  }
}

function parseMonthlyLimit(value) {
  const text = String(value ?? '').trim();
  if (!text) return null;
  if (!/^\d+$/.test(text)) throw new Error('월 한도는 0 이상의 정수로 입력하세요.');
  const limit = Number(text);
  if (!Number.isSafeInteger(limit) || limit > 2147483647) throw new Error('월 한도는 2,147,483,647 이하로 입력하세요.');
  return limit;
}

function chatPermissionMarkup(app) {
  const enabled = app.chatEnabled === true;
  return `<label><span>채팅 API</span>
    <select name="chatEnabled" data-current-chat="${enabled}">
      <option value="false" ${enabled ? '' : 'selected'}>허용 안 함</option>
      <option value="true" ${enabled ? 'selected' : ''}>허용</option>
    </select>
    <small>저장하면 이 앱의 기존 API Key에도 적용됩니다. 일반 채팅과 HJ Works 채팅을 함께 설정합니다.</small>
  </label>`;
}

function appLimitsMarkup(app) {
  return `<fieldset class="form-grid"><legend>월간 AI 사용 한도</legend><p>UTC 매월 1일에 새 기간이 시작됩니다. 빈 값은 앱 한도 없음, 0은 사용 차단입니다. 조직 한도도 함께 적용됩니다.</p><div class="form-grid two"><label><span>월 답변 요청 횟수</span><input name="monthlyRequestLimit" type="number" min="0" max="2147483647" step="1" value="${escapeHtml(app.monthlyRequestLimit ?? '')}" placeholder="무제한" /></label><label><span>월 생성 토큰 수</span><input name="monthlyTokenLimit" type="number" min="0" max="2147483647" step="1" value="${escapeHtml(app.monthlyTokenLimit ?? '')}" placeholder="무제한" /></label></div><small>입력·출력 토큰 합계와 진행 중 예약을 계산합니다. 요청은 성공·실패를 포함하며 생성 예상 토큰이 잔여량보다 크면 실행을 차단합니다. Jev·embedding 사용량은 이 토큰 한도에 합산하지 않습니다. 저장 후 새 요청에 적용되며 이미 실행 중인 생성은 중단하지 않습니다.</small><a href="/console/usage" data-link>이번 달 사용량·잔여 한도 확인 →</a></fieldset>`;
}

function modelSelectMarkup(name, currentModelId, settings, playground = false) {
  const defaultId = settings.serverDefaultModelId;
  const effectiveId = currentModelId ?? defaultId;
  const allowed = settings.allowedModelIds;
  const defaultAllowed = allowed.includes(playground ? effectiveId : defaultId);
  const defaultLabel = playground ? '앱 기본값' : '서버 기본값';
  const selected = playground ? null : currentModelId;
  const defaultText = playground ? effectiveId : defaultId;
  const placeholder = playground && !defaultAllowed ? '모델을 선택하세요' : `${defaultLabel}${defaultText ? ` (${defaultText})` : ''}`;
  const oldOption = selected && !allowed.includes(selected)
    ? `<option value="${escapeHtml(selected)}" selected disabled>${escapeHtml(selected)} (현재 설정)</option>`
    : '';
  return `<label><span>${playground ? '테스트 생성 모델' : '기본 생성 모델'}</span><select name="${name}" data-current-model="${escapeHtml(selected ?? '')}" ${playground && !defaultAllowed ? 'required' : ''}><option value="" ${selected ? '' : 'selected'} ${defaultAllowed ? '' : 'disabled'}>${escapeHtml(placeholder)}</option>${oldOption}${allowed.map((id) => `<option value="${escapeHtml(id)}" ${id === selected ? 'selected' : ''}>${escapeHtml(id)}</option>`).join('')}</select></label>`;
}

async function renderModelSettings() {
  breadcrumb.textContent = '설정';
  document.title = '설정 · HJ AI Console';
  view.innerHTML = `<div class="panel">${loadingMarkup(false)}</div>`;
  try {
    const settings = await modelSettingsApi.get();
    const selected = settings.modelIds.length ? settings.modelIds : settings.catalogModelIds;
    const choices = settings.catalogModelIds.map((id) =>
      `<label><input type="checkbox" name="modelId" value="${escapeHtml(id)}" ${selected.includes(id) ? 'checked' : ''} /><span>${escapeHtml(id)}</span></label>`);
    view.innerHTML = `<section class="panel detail-card"><h1>조직 모델 설정</h1><form id="model-settings-form" class="form-grid"><p>앱 설정과 Playground에서 선택할 수 있는 생성 모델을 지정합니다.</p><label class="playground-options"><input type="checkbox" name="restrictModels" ${settings.modelIds.length ? 'checked' : ''} /><span>선택한 모델만 허용</span></label><fieldset id="organization-model-choices" class="playground-options" ${settings.modelIds.length ? '' : 'disabled'}><legend>생성 모델</legend>${choices.join('') || '<p>운영자가 등록한 모델이 없습니다.</p>'}</fieldset><div id="model-settings-error" class="inline-error" hidden></div><div class="form-actions"><button type="submit" class="button primary">변경사항 저장</button></div></form></section>`;
  } catch (error) {
    view.innerHTML = `<div class="panel">${errorMarkup(error, 'reload-model-settings')}</div>`;
  }
}

function detailMarkup(app, settings) {
  return `<a class="detail-back" href="/console/apps" data-link>← 애플리케이션으로 돌아가기</a>
    ${detailTabs(app.id, 'overview')}
    <div class="detail-layout"><section class="panel detail-card"><div class="detail-header"><div class="detail-title"><span class="app-glyph">◇</span><div><h1>${escapeHtml(app.appname)}</h1><p class="mono">${escapeHtml(app.appcode)}</p></div></div><span class="status ${app.status === 'active' ? '' : 'inactive'}">${app.status === 'active' ? '활성' : '비활성'}</span></div>
      <form id="detail-form" class="form-grid"><div class="form-grid two"><label><span>앱 이름</span><input name="appname" maxlength="200" required value="${escapeHtml(app.appname)}" /></label><label><span>상태</span><select name="status"><option value="active" ${app.status === 'active' ? 'selected' : ''}>활성</option><option value="inactive" ${app.status === 'inactive' ? 'selected' : ''}>비활성</option></select></label></div><label><span>앱 코드</span><input class="mono" readonly value="${escapeHtml(app.appcode)}" /><small>앱 코드는 생성 후 변경할 수 없습니다.</small></label><label><span>설명</span><textarea name="remark" maxlength="1000" rows="5" placeholder="앱의 용도와 사용 대상을 입력하세요.">${escapeHtml(app.remark ?? '')}</textarea></label>${modelSelectMarkup('defaultModelId', app.defaultModelId, settings)}${chatPermissionMarkup(app)}${appLimitsMarkup(app)}<div id="detail-error" class="inline-error" hidden></div><div class="form-actions"><button class="button secondary" type="reset">변경 취소</button><button class="button primary" id="detail-submit" type="submit">변경사항 저장</button></div></form>
    </section><aside><div class="panel side-card"><h3>앱 정보</h3><p>이 조직에서 소유한 AI 애플리케이션입니다.</p><div class="info-list"><div class="info-row"><span>생성일</span><strong>${formatDate(app.createat, true)}</strong></div><div class="info-row"><span>최근 수정</span><strong>${formatDate(app.updateat, true)}</strong></div><div class="info-row"><span>API Key 만료</span><strong>${formatDate(app.appkeyExpiresAt)}</strong></div></div></div><div class="panel side-card"><h3>API Credential</h3><p>앱의 서버 전용 Key를 발급하고 안전하게 회전합니다.</p><a class="button secondary full-button" href="/console/apps/${app.id}/credentials" data-link>Key 관리 열기 →</a></div><div class="panel side-card"><h3>API 테스트</h3><p>발급한 Key로 지식 기반 답변을 바로 실행합니다.</p><a class="button secondary full-button" href="/console/apps/${app.id}/playground" data-link>Playground 열기 →</a></div></aside></div>`;
}

async function renderDetail(appId) {
  breadcrumb.textContent = '앱 상세';
  document.title = '앱 상세 · HJ AI Console';
  view.innerHTML = `<a class="detail-back" href="/console/apps" data-link>← 애플리케이션으로 돌아가기</a><div class="panel">${loadingMarkup(false)}</div>`;
  try {
    const [app, settings] = await Promise.all([appsApi.get(appId), modelSettingsApi.get()]);
    document.title = `${app.appname} · HJ AI Console`;
    view.innerHTML = detailMarkup(app, settings);
  } catch (error) {
    view.innerHTML = `<a class="detail-back" href="/console/apps" data-link>← 애플리케이션으로 돌아가기</a><div class="panel">${errorMarkup(error, 'reload-detail')}</div>`;
  }
}

function sourceUrl(appId, fileId, position = {}) {
  const query = new URLSearchParams(position).toString();
  return `/console/apps/${encodeURIComponent(appId)}/knowledge/source/${encodeURIComponent(fileId)}${query ? '?' + query : ''}`;
}

async function renderKnowledgeSource(appId, fileId) {
  const location = window.location.href;
  const query = new URL(location).searchParams;
  const position = query.has('chunkId')
    ? { chunkId: query.get('chunkId') }
    : { chunkNo: query.get('chunkNo') ?? '0' };
  breadcrumb.textContent = '추출 원문';
  document.title = '추출 원문 · HJ AI Console';
  view.innerHTML = loadingMarkup(false);
  try {
    const source = await knowledgeApi.source(appId, fileId, position);
    if (window.location.href !== location) return;
    const pageLink = (index, label) => `<a data-link href="${escapeHtml(sourceUrl(appId, fileId, { chunkNo: index }))}">${label}</a>`;
    view.innerHTML = `<a data-link href="/console/apps/${encodeURIComponent(appId)}/knowledge">← 지식 관리</a><section class="panel detail-card"><h1>${escapeHtml(source.fileName)}</h1><p>문서 ID ${escapeHtml(source.fileId)}</p><h2>추출 원문 · ${source.chunkNo + 1}/${source.chunkCount}</h2><div class="answer-copy">${escapeHtml(source.content)}</div><nav aria-label="원문 위치">${source.chunkNo > 0 ? pageLink(source.chunkNo - 1, '이전 원문') : ''} ${source.chunkNo + 1 < source.chunkCount ? pageLink(source.chunkNo + 1, '다음 원문') : ''}</nav></section>`;
  } catch (error) {
    if (window.location.href === location) view.innerHTML = `<section class="panel"><a data-link href="/console/apps/${encodeURIComponent(appId)}/knowledge">← 지식 관리</a><p>${escapeHtml(error.message)}</p></section>`;
  }
}

function knowledgeJobsMarkup(file) {
  const jobs = state.knowledgeJobs;
  const latest = jobs[0];
  const active = jobs.some((job) => ['queued', 'processing'].includes(job.status));
  const reindex = file.status === 'indexed' || latest;
  const rows = jobs.map((job) => `
    <li><div>
      <strong>${job.operation === 'reindex' ? '재색인' : '색인'} · ${knowledgeStatus(job.status)}</strong>
      <small>${formatDate(job.requestedAt, true)} · 시도 ${Number(job.attempt)}/${Number(job.maxAttempts)}</small>
      ${job.errorCode ? `<small class="knowledge-job-error">${escapeHtml(job.errorCode)} · ${escapeHtml(job.errorMessage ?? '')}</small>` : ''}
      ${job.nextAttemptAt ? `<small>다음 자동 시도 ${formatDate(job.nextAttemptAt, true)}</small>` : ''}
    </div>${job.status === 'failed' && job.retryable && job.attempt < job.maxAttempts ? `<button type="button" class="button secondary compact" data-action="retry-knowledge-job" data-job-id="${escapeHtml(job.id)}">재시도</button>` : ''}</li>`).join('');
  return `<section class="knowledge-jobs">
    <div class="knowledge-section-head"><h3>색인 작업</h3>
      <div class="knowledge-actions">
        <button type="button" class="button secondary compact" data-action="reload-knowledge-jobs">새로고침</button>
        <button type="button" class="button secondary compact" data-action="${reindex ? 'reindex-knowledge' : 'index-knowledge'}" ${active ? 'disabled' : ''}>${reindex ? '재색인' : '색인 시작'}</button>
      </div>
    </div>
    ${state.knowledgeJobsError ? `<div class="inline-error">${escapeHtml(state.knowledgeJobsError)}</div>` : jobs.length
      ? `<details class="knowledge-history" ${active || latest.status === 'failed' ? 'open' : ''}><summary>작업 이력 ${jobs.length}건 · 최근 ${knowledgeStatus(latest.status)}</summary><ul class="home-list">${rows}</ul></details>`
      : '<p class="knowledge-meta">색인 작업이 없습니다.</p>'}
    <div id="knowledge-job-error" class="inline-error" hidden></div>
  </section>`;
}

function knowledgeStatus(value) {
  const names = {
    uploaded: '업로드 완료', queued: '대기 중', processing: '처리 중', indexing: '색인 중',
    indexed: '색인 완료', failed: '실패', archived: '보관', completed: '완료',
    DRAFT: '초안', PUBLISHED: '게시 중', RETIRED: '게시 종료',
  };
  return escapeHtml(Object.hasOwn(names, value) ? names[value] : value || '—');
}

function knowledgeLifecycleMarkup(file) {
  if (file.status !== 'archived') {
    return `<details class="knowledge-lifecycle"><summary>보관 및 원본 삭제</summary>
      <p class="knowledge-meta">보관하면 검색에서 제외되고 색인 청크가 삭제됩니다.</p>
      <div class="knowledge-actions"><button type="button" class="button secondary" data-action="archive-knowledge">파일 보관</button>
      <button type="button" class="button danger" data-action="delete-knowledge-object">보관하고 S3 원본 삭제</button></div></details>`;
  }
  const action = file.deletedObject
    ? '<p class="knowledge-meta">S3 원본 삭제가 완료됐습니다.</p>'
    : file.deleteObjectRequested
      ? '<button type="button" class="button secondary" data-action="retry-knowledge-cleanup">원본 삭제 재시도</button>'
      : '<button type="button" class="button danger" data-action="delete-knowledge-object">S3 원본 삭제</button>';
  return `<section class="knowledge-lifecycle"><h3>보관된 파일</h3><p class="knowledge-meta">검색 제외 · 원본 정리 상태 ${escapeHtml(file.objectCleanupStatus ?? 'not_requested')}</p>${action}</section>`;
}

function knowledgePolicyMarkup(file) {
  const codes = (file.productCodes ?? []).join(', ');
  return `<form id="knowledge-policy-form" class="form-grid knowledge-settings">
    <h3>게시 설정</h3>
    <div class="knowledge-fields">
      <label><span>게시 상태</span><select name="businessStatus">
        <option value="DRAFT" ${file.businessStatus === 'DRAFT' ? 'selected' : ''}>초안</option>
        <option value="PUBLISHED" ${file.businessStatus === 'PUBLISHED' ? 'selected' : ''}>게시</option>
        <option value="RETIRED" ${file.businessStatus === 'RETIRED' ? 'selected' : ''}>게시 종료</option>
      </select></label>
      <label><span>접근 수준</span><select name="accessLevel">
        <option value="PUBLIC" ${file.accessLevel === 'PUBLIC' ? 'selected' : ''}>공개 (PUBLIC)</option>
        <option value="INTERNAL" ${file.accessLevel === 'INTERNAL' ? 'selected' : ''}>내부 (INTERNAL)</option>
        <option value="RESTRICTED" ${file.accessLevel === 'RESTRICTED' ? 'selected' : ''}>제한 (RESTRICTED)</option>
      </select></label>
    </div>
    <details class="knowledge-conditions" ${codes || file.effectiveFrom || file.effectiveTo ? 'open' : ''}><summary>상품 코드 및 유효 기간</summary>
      <label><span>상품 코드</span><input name="productCodes" value="${escapeHtml(codes)}" placeholder="쉼표로 구분" /></label>
      <div class="knowledge-fields"><label><span>유효 시작 (UTC)</span><input name="effectiveFrom" value="${escapeHtml(file.effectiveFrom ?? '')}" placeholder="2026-10-01T00:00:00.000Z" /></label>
      <label><span>유효 종료 (UTC)</span><input name="effectiveTo" value="${escapeHtml(file.effectiveTo ?? '')}" placeholder="2027-01-01T00:00:00.000Z" /></label></div>
    </details>
    <div id="knowledge-policy-error" class="inline-error" hidden></div>
    <div class="knowledge-save"><small>게시하고 색인을 완료한 파일이 답변에 사용됩니다.</small><button class="button primary" type="submit">정책 저장</button></div>
  </form>`;
}

function knowledgeMarkup(app, files) {
  const selected = files.find((file) => file.id === state.knowledgeSelectedFileId) ?? files[0];
  const usedBytes = files.reduce((sum, file) => sum + (file.status === 'archived' ? 0 : Number(file.size || 0)), 0);
  const fileRows = files.map((file) => `
    <button class="knowledge-file" type="button" data-action="select-knowledge-file" data-file-id="${escapeHtml(file.id)}" aria-pressed="${selected?.id === file.id}">
      <strong>${escapeHtml(file.originalName)}</strong>
      <small><span class="knowledge-state">${knowledgeStatus(file.businessStatus)}</span> · ${knowledgeStatus(file.status)}</small>
      <small>${Number(file.size).toLocaleString()} B · ${formatDate(file.createdAt)}</small>
    </button>`).join('');
  const detail = selected ? `
    <div class="knowledge-detail">
      <div class="knowledge-section-head"><h2>${escapeHtml(selected.originalName)}</h2>
        ${selected.status === 'indexed' && selected.chunkCount > 0 ? `<a class="button secondary compact knowledge-source-link" data-link href="${escapeHtml(sourceUrl(app.id, selected.id))}">추출 원문 열기</a>` : ''}
      </div>
      <p class="knowledge-meta">${escapeHtml(selected.mimetype)} · ${Number(selected.size).toLocaleString()} B · 청크 ${Number(selected.chunkCount)}개</p>
      <dl class="knowledge-facts"><div><dt>파일 상태</dt><dd>${knowledgeStatus(selected.status)}</dd></div>
      <div><dt>게시 상태</dt><dd>${knowledgeStatus(selected.businessStatus)}</dd></div><div><dt>색인 시각</dt><dd>${formatDate(selected.indexedAt, true)}</dd></div></dl>
    </div>
    ${selected.status === 'archived' ? '' : knowledgePolicyMarkup(selected) + knowledgeJobsMarkup(selected)}
    ${knowledgeLifecycleMarkup(selected)}<div id="knowledge-lifecycle-error" class="inline-error" hidden></div>` : '<p class="home-empty">선택된 파일이 없습니다.</p>';
  return `<div class="knowledge-page">
    <a class="detail-back" href="/console/apps" data-link>← 애플리케이션으로 돌아가기</a>
    <header class="page-heading"><div><p class="knowledge-app-name">${escapeHtml(app.appname)}</p><h1>지식 관리</h1></div></header>
    ${detailTabs(app.id, 'knowledge')}
    <section class="panel knowledge-upload">
      <div><h2>파일 업로드</h2><p class="knowledge-meta" id="knowledge-formats">TXT, MD, JSON, CSV, XLSX, PDF, DOCX</p></div>
      <form id="knowledge-upload-form" class="knowledge-upload-form">
        <label><span class="sr-only">지식 파일</span><input name="file" type="file" aria-describedby="knowledge-formats" accept=".txt,.md,.json,.csv,.xlsx,.pdf,.docx" required /></label>
        <button class="button primary" type="submit">파일 업로드</button><div id="knowledge-upload-error" class="inline-error" hidden></div>
      </form>
    </section>
    <div class="knowledge-layout">
      <section class="panel knowledge-list"><div class="knowledge-list-head">
        <div class="knowledge-section-head"><h2>파일 목록 <span>${files.length}</span></h2>
        <button type="button" class="button secondary compact" data-action="toggle-archived-knowledge" aria-pressed="${state.knowledgeIncludeArchived}">${state.knowledgeIncludeArchived ? '보관 파일 숨기기' : '보관 파일 보기'}</button></div>
        <p class="knowledge-meta">${usedBytes.toLocaleString()} B 사용 · ${app.maxStorageMb ? `한도 ${escapeHtml(app.maxStorageMb)} MB` : '저장 한도 미설정'}</p></div>
        ${fileRows || '<p class="home-empty">등록된 지식 파일이 없습니다.</p>'}
      </section>
      <section class="panel knowledge-policy">${detail}</section>
    </div></div>`;
}

async function renderKnowledge(appId) {
  breadcrumb.textContent = '지식 관리';
  document.title = '지식 관리 · HJ AI Console';
  view.innerHTML = `<div class="panel">${loadingMarkup(false)}</div>`;
  try {
    const [app, files] = await Promise.all([
      appsApi.get(appId),
      knowledgeApi.list(appId, state.knowledgeIncludeArchived),
    ]);
    state.knowledgeApp = app;
    state.knowledgeFiles = files;
    state.knowledgeSelectedFileId =
      files.find((file) => file.id === state.knowledgeSelectedFileId)?.id ?? files[0]?.id ?? null;
    state.knowledgeJobs = [];
    state.knowledgeJobsError = null;
    if (state.knowledgeSelectedFileId && files.find((file) => file.id === state.knowledgeSelectedFileId)?.status !== 'archived') {
      try {
        state.knowledgeJobs = await knowledgeApi.jobs(appId, state.knowledgeSelectedFileId);
      } catch (error) {
        state.knowledgeJobsError = error.message;
      }
    }
    document.title = `${app.appname} 지식 관리 · HJ AI Console`;
    view.innerHTML = knowledgeMarkup(app, files);
  } catch (error) {
    view.innerHTML = `<div class="panel">${errorMarkup(error, 'reload-knowledge')}</div>`;
  }
}

async function selectKnowledgeFile(appId, fileId) {
  state.knowledgeSelectedFileId = fileId;
  state.knowledgeJobs = [];
  state.knowledgeJobsError = null;
  view.innerHTML = knowledgeMarkup(state.knowledgeApp, state.knowledgeFiles);
  if (state.knowledgeFiles.find((file) => file.id === fileId)?.status !== 'archived') {
    try {
      state.knowledgeJobs = await knowledgeApi.jobs(appId, fileId);
    } catch (error) {
      state.knowledgeJobsError = error.message;
    }
  }
  if (route().name === 'knowledge' && state.knowledgeSelectedFileId === fileId) {
    view.innerHTML = knowledgeMarkup(state.knowledgeApp, state.knowledgeFiles);
  }
}

function shortId(value) {
  return value ? `${value.slice(0, 8)}…${value.slice(-4)}` : '—';
}

function credentialCard(credential) {
  const expired = credential.status === 'expired';
  const slotLabel = credential.slot === 'current' ? '현재 Key' : '이전 Key';
  return `<article class="credential-card"><div class="credential-card-header"><div><span class="credential-slot">${slotLabel}</span><h3 class="mono">${escapeHtml(shortId(credential.id))}</h3></div><span class="status ${expired ? 'inactive' : ''}">${expired ? '만료됨' : '활성'}</span></div><dl class="credential-metadata"><div><dt>발급일</dt><dd>${formatDate(credential.issuedAt, true)}</dd></div><div><dt>마지막 사용</dt><dd>${credential.lastUsedAt ? formatDate(credential.lastUsedAt, true) : '사용 기록 없음'}</dd></div><div><dt>${credential.slot === 'previous' ? '유예 종료' : '만료일'}</dt><dd>${formatDate(credential.expiresAt, true)}</dd></div><div><dt>발급자</dt><dd class="mono">${escapeHtml(shortId(credential.issuedByIdentityId))}</dd></div></dl><div class="credential-actions">${credential.slot === 'current' ? '<button class="button secondary" data-action="rotate-credential">Key 회전</button>' : ''}<button class="button danger ghost-danger" data-action="revoke-credential" data-credential-id="${credential.id}">폐기</button></div></article>`;
}

function credentialsMarkup(app, credentials) {
  const hasCurrent = credentials.some(
    (credential) => credential.slot === 'current',
  );
  return `<a class="detail-back" href="/console/apps" data-link>← 애플리케이션으로 돌아가기</a>
    <div class="credential-heading"><div class="detail-title"><span class="app-glyph">◇</span><div><p class="eyebrow">API CREDENTIALS</p><h1>${escapeHtml(app.appname)}</h1><p class="mono">${escapeHtml(app.appcode)}</p></div></div>${hasCurrent ? '<button class="button primary" data-action="rotate-credential">↻ Key 회전</button>' : '<button class="button primary" data-action="issue-credential">＋ 첫 Key 발급</button>'}</div>
    ${detailTabs(app.id, 'credentials')}
    <section class="panel credentials-panel"><div class="credentials-intro"><div><h2>API Key</h2><p>서버에서 AI API를 호출할 때 사용하는 비밀 Key입니다. 원문은 발급 직후 한 번만 표시됩니다.</p></div><span class="security-chip">브라우저 저장 안 함</span></div>${credentials.length ? `<div class="credential-grid">${credentials.map(credentialCard).join('')}</div>` : '<div class="empty-state credential-empty"><div class="state-copy"><div class="state-icon">⌁</div><h2>발급된 API Key가 없습니다</h2><p>첫 Key를 발급하면 원문을 한 번 확인한 뒤 서버 측 secret manager에 저장할 수 있습니다.</p><button class="button primary" data-action="issue-credential">＋ 첫 Key 발급</button></div></div>'}</section>
    <div class="credential-guidance"><div><strong>Key 원문은 복구할 수 없습니다</strong><span>분실하거나 노출된 경우 기존 Key를 폐기하고 새 Key로 회전하세요.</span></div><div><strong>회전 중 무중단 전환</strong><span>유예기간을 설정하면 이전 Key로 실행 중인 서비스를 안전하게 교체할 수 있습니다.</span></div></div>`;
}

async function renderCredentials(appId) {
  breadcrumb.textContent = 'API Credential';
  document.title = 'API Credential · HJ AI Console';
  view.innerHTML = `<a class="detail-back" href="/console/apps" data-link>← 애플리케이션으로 돌아가기</a><div class="panel">${loadingMarkup(false)}</div>`;
  try {
    const [app, credentials] = await Promise.all([
      appsApi.get(appId),
      credentialsApi.list(appId),
    ]);
    document.title = `${app.appname} API Key · HJ AI Console`;
    view.innerHTML = credentialsMarkup(app, credentials);
  } catch (error) {
    view.innerHTML = `<a class="detail-back" href="/console/apps" data-link>← 애플리케이션으로 돌아가기</a><div class="panel">${errorMarkup(error, 'reload-credentials')}</div>`;
  }
}

function quickstartMarkup(app) {
  const body = JSON.stringify(
    {
      query: '등록된 자료를 기준으로 답변해 주세요.',
      strict: true,
      includeSources: true,
      answerStyle: 'concise',
    },
    null,
    2,
  );
  const endpoint = 'https://YOUR_API_HOST/knowledge/answers';
  const curl = `curl -X POST "${endpoint}" \\\n  -H "Content-Type: application/json" \\\n  -H "appkey: YOUR_API_KEY" \\\n  -d '${body.replaceAll("'", "'\\''")}'`;
  const javascript = `const response = await fetch('${endpoint}', {\n  method: 'POST',\n  headers: {\n    'Content-Type': 'application/json',\n    appkey: process.env.HJ_AI_APPKEY,\n  },\n  body: JSON.stringify(${body}),\n});\n\nconst result = await response.json();`;
  const python = `import os\nimport requests\n\nresponse = requests.post(\n    '${endpoint}',\n    headers={'appkey': os.environ['HJ_AI_APPKEY']},\n    json=${body.replaceAll('true', 'True')},\n    timeout=60,\n)\nresult = response.json()`;
  return `<section class="panel quickstart-panel"><div class="credentials-intro"><div><h2>빠른 시작</h2><p>${escapeHtml(app.appname)} 연동에 사용할 서버 측 호출 예제입니다. 실제 Key는 환경변수나 secret manager에서 읽으세요.</p></div><span class="security-chip">Key 포함 안 함</span></div><div class="quickstart-grid"><article><h3>cURL</h3><pre><code>${escapeHtml(curl)}</code></pre></article><article><h3>JavaScript</h3><pre><code>${escapeHtml(javascript)}</code></pre></article><article><h3>Python</h3><pre><code>${escapeHtml(python)}</code></pre></article></div></section>`;
}

function playgroundMarkup(app, settings) {
  return `<a class="detail-back" href="/console/apps" data-link>← 애플리케이션으로 돌아가기</a>
    <div class="credential-heading"><div class="detail-title"><span class="app-glyph">▷</span><div><p class="eyebrow">PLAYGROUND</p><h1>${escapeHtml(app.appname)}</h1><p class="mono">${escapeHtml(app.appcode)}</p></div></div><span class="security-chip">입력 Key 저장 안 함</span></div>
    ${detailTabs(app.id, 'playground')}
    <div class="playground-grid"><section class="panel playground-request"><div class="credentials-intro"><div><h2>지식 기반 답변 실행</h2><p>현재 앱의 API Key와 선택한 모델로 지식 기반 답변을 테스트합니다.</p></div></div><form id="playground-form" class="form-grid"><label><span>API Key <b>*</b></span><input name="appkey" type="password" required autocomplete="off" spellcheck="false" placeholder="발급 시 복사한 API Key" /><small>Key는 이 입력란의 메모리에만 유지되며 저장되지 않습니다.</small></label><label><span>질문 <b>*</b></span><textarea name="query" required maxlength="4000" rows="6" placeholder="등록된 지식에 대해 질문하세요."></textarea></label><div class="form-grid two"><label><span>답변 형식</span><select name="answerStyle"><option value="concise">간결하게</option><option value="detailed">상세하게</option><option value="report">보고서 형식</option></select></label><label><span>검색 개수</span><select name="limit"><option value="3">3개</option><option value="5" selected>5개</option><option value="10">10개</option></select></label></div>${modelSelectMarkup('modelId', app.defaultModelId, settings, true)}<div class="playground-options"><label><input name="strict" type="checkbox" checked /><span>근거가 없으면 답변하지 않기</span></label><label><input name="includeSources" type="checkbox" checked /><span>출처 포함</span></label></div><div id="playground-error" class="inline-error" hidden></div><div class="form-actions"><button class="button secondary" type="reset">초기화</button><button class="button primary" id="playground-submit" type="submit">▷ 답변 실행</button></div></form></section><section class="panel playground-response" aria-live="polite"><div class="playground-placeholder"><span>◇</span><h2>실행 결과</h2><p>질문을 실행하면 답변, 판정, 출처와 처리시간이 여기에 표시됩니다.</p></div></section></div>
    ${quickstartMarkup(app)}`;
}

async function renderPlayground(appId) {
  breadcrumb.textContent = 'Playground';
  document.title = 'Playground · HJ AI Console';
  view.innerHTML = `<a class="detail-back" href="/console/apps" data-link>← 애플리케이션으로 돌아가기</a><div class="panel">${loadingMarkup(false)}</div>`;
  try {
    const [app, settings] = await Promise.all([appsApi.get(appId), modelSettingsApi.get()]);
    document.title = `${app.appname} Playground · HJ AI Console`;
    view.innerHTML = playgroundMarkup(app, settings);
  } catch (error) {
    view.innerHTML = `<a class="detail-back" href="/console/apps" data-link>← 애플리케이션으로 돌아가기</a><div class="panel">${errorMarkup(error, 'reload-playground')}</div>`;
  }
}

function homeLimitCopy(metric) {
  const usage = `확정 ${metric.used.toLocaleString()} · 예약 ${metric.reserved.toLocaleString()}`;
  if (metric.limit === null) return `${usage} · 무제한`;
  if (metric.limit === 0) return `${usage} · 사용 불가 (0 한도)`;
  if (metric.remaining === null) return `${usage} · 잔여 미측정`;
  return `${usage} · 잔여 ${metric.remaining.toLocaleString()} / 한도 ${metric.limit.toLocaleString()}`;
}

function homeUnavailable(message) {
  return `<div class="home-empty home-error"><strong>정보를 불러오지 못했습니다</strong><p>${escapeHtml(message)}</p><button class="button secondary compact" type="button" data-action="reload-home">다시 시도</button></div>`;
}

function homeAlertsMarkup(alerts, unavailable = false) {
  if (unavailable) {
    return homeUnavailable('사용량 알림을 다시 조회해 주세요.');
  }
  const rows = (alerts?.items ?? [])
    .map((alert) => {
      const metric = alert.metric === 'TOKENS' ? 'Token' : '요청';
      const status = alert.severity === 'critical' ? 'danger' : alert.severity === 'warning' ? 'warning' : '';
      return `<li><div><strong>${metric} 한도 ${alert.thresholdPercent.toLocaleString()}% 도달</strong><small>관측 ${alert.observedValue.toLocaleString()} / 한도 ${alert.limitValue.toLocaleString()}</small></div><div><span class="status ${status}">${alert.thresholdPercent.toLocaleString()}%</span><time>${formatDate(alert.createdAt, true)}</time></div></li>`;
    })
    .join('');
  return rows
    ? `<ul class="home-list">${rows}</ul>`
    : '<div class="home-empty"><strong>이번 달 사용량 알림이 없습니다</strong><p>70%, 90%, 100% 임계치에 도달하면 여기에 표시됩니다.</p></div>';
}

function homeMarkup(monthly, apps, recentErrors, alerts = { items: [] }, failures = {}, now = Date.now(), indexFailures = null) {
  const expires = apps
    .filter((app) => app.appkeyExpiresAt)
    .map((app) => ({
      ...app,
      expiresAtMs: new Date(app.appkeyExpiresAt).getTime(),
    }))
    .filter((app) => !Number.isNaN(app.expiresAtMs))
    .sort((left, right) => left.expiresAtMs - right.expiresAtMs)
    .slice(0, 5);
  const expiryRows = expires
    .map((app) => {
      const days = Math.ceil((app.expiresAtMs - now) / 86_400_000);
      const label =
        days < 0
          ? `${Math.abs(days)}일 경과`
          : days === 0
            ? '오늘 만료'
            : `${days}일 남음`;
      const status = days <= 30 ? 'danger' : '';
      return `<li><div><strong>${escapeHtml(app.appname)}</strong><small class="mono">${escapeHtml(app.appcode)}</small></div><div><span class="status ${status}">${label}</span><a href="/console/apps/${encodeURIComponent(app.id)}/credentials" data-link>관리</a></div></li>`;
    })
    .join('');
  const errorRows = recentErrors
    .slice(0, 5)
    .map(
      (log) =>
        `<li><a href="/console/request-logs/${encodeURIComponent(log.id)}" data-link><div><strong>${escapeHtml(log.app?.appname ?? '알 수 없는 앱')}</strong><small class="mono">${escapeHtml(log.endpoint ?? 'unknown')}</small></div><div><span>${escapeHtml(log.errorCode ?? log.result ?? 'UNKNOWN_ERROR')}</span><time>${formatDate(log.occurredAt, true)}</time></div></a></li>`,
    )
    .join('');
  const successRate =
    monthly.outcome.successRate === null
      ? '미측정'
      : `${monthly.outcome.successRate.toLocaleString()}%`;
  const p95 =
    monthly.latency.p95Ms === null
      ? '미측정'
      : `${monthly.latency.p95Ms.toLocaleString()} ms`;
  return `<div class="page-heading home-heading"><div><p class="eyebrow">OVERVIEW</p><h1>조직 홈</h1><p>UTC ${escapeHtml(monthly.period.key)} 사용량과 운영 주의 항목을 한눈에 확인합니다.</p></div><a class="button secondary" href="/console/usage" data-link>상세 사용량 보기</a></div>
    <div class="summary-grid home-summary"><div class="summary-card highlight"><span>이번 달 요청</span><strong>${monthly.limits.requests.committed.toLocaleString()}</strong><small>${homeLimitCopy(monthly.limits.requests)}</small></div><div class="summary-card"><span>이번 달 Token</span><strong>${monthly.limits.tokens.committed.toLocaleString()}</strong><small>${homeLimitCopy(monthly.limits.tokens)}</small></div><div class="summary-card"><span>이번 달 성공률</span><strong>${successRate}</strong><small>${monthly.outcome.measuredRequests.toLocaleString()}건 결과 측정</small></div><div class="summary-card"><span>이번 달 p95</span><strong>${p95}</strong><small>${monthly.latency.measuredRequests.toLocaleString()}건 지연 측정</small></div></div>
    <section class="panel home-panel usage-alerts" data-channel="console-inbox"><div class="home-panel-heading"><div><p class="eyebrow">USAGE ALERTS</p><h2>사용량 알림</h2></div><span class="status inactive">읽기 전용</span></div><p class="muted-copy">내부 Console 알림함이며 활성 <span class="mono">usage:read</span> 권한 사용자가 조회합니다. 같은 이벤트는 고유 ID로 중복 없이 다시 조회됩니다.</p>${homeAlertsMarkup(alerts, failures.alerts)}</section>
    <div class="home-grid"><section class="panel home-panel"><div class="home-panel-heading"><div><p class="eyebrow">RECENT ERRORS</p><h2>최근 오류</h2></div><a href="/console/request-logs?period=month&status=failed" data-link>전체 보기</a></div>${failures.errors ? homeUnavailable('최근 오류를 다시 조회해 주세요.') : errorRows ? `<ul class="home-list error-list">${errorRows}</ul>` : '<div class="home-empty"><strong>이번 달 오류가 없습니다</strong><p>결과가 실패로 측정된 요청이 없습니다.</p></div>'}</section>
    <section class="panel home-panel"><div class="home-panel-heading"><div><p class="eyebrow">KEY EXPIRY</p><h2>API Key 만료</h2></div><a href="/console/apps" data-link>앱 보기</a></div>${failures.apps ? homeUnavailable('API Key 만료 정보를 다시 조회해 주세요.') : expiryRows ? `<ul class="home-list">${expiryRows}</ul>` : '<div class="home-empty"><strong>만료일이 설정된 Key가 없습니다</strong><p>앱별 Credential 화면에서 새 Key를 발급할 수 있습니다.</p></div>'}</section></div>
    <section class="panel home-panel knowledge-index-contract" data-contract="knowledge-index-failures-v1"><div class="home-panel-heading"><div><p class="eyebrow">KNOWLEDGE INDEX</p><h2>지식 색인 실패</h2></div><a href="/console/apps" data-link>앱 보기</a></div>${failures.indexFailures ? homeUnavailable('지식 색인 상태를 다시 조회해 주세요.') : indexFailures ? `<div class="summary-grid"><div class="summary-card"><span>failedJobs</span><strong>${Number(indexFailures.failedJobs).toLocaleString()}</strong></div><div class="summary-card"><span>affectedApps</span><strong>${Number(indexFailures.affectedApps).toLocaleString()}</strong></div><div class="summary-card"><span>lastFailureAt</span><strong>${formatDate(indexFailures.lastFailureAt, true)}</strong></div></div>` : '<div class="home-empty"><strong>현재는 미측정 상태입니다</strong></div>'}</section>`;
}

async function renderHome() {
  breadcrumb.textContent = '홈';
  document.title = '홈 · HJ AI Console';
  view.innerHTML = `<div class="page-heading"><div><p class="eyebrow">OVERVIEW</p><h1>조직 홈</h1><p>이번 달 운영 현황을 불러오고 있습니다.</p></div></div>${loadingMarkup()}`;
  try {
    const [monthlyResult, appsResult, errorsResult, alertsResult, indexFailuresResult] = await Promise.allSettled([
      usageApi.monthly(),
      appsApi.list(),
      requestLogsApi.list({ period: 'month', status: 'failed', limit: 5 }),
      usageApi.alerts(),
      knowledgeApi.indexFailures(),
    ]);
    if (monthlyResult.status === 'rejected') throw monthlyResult.reason;
    view.innerHTML = homeMarkup(
      monthlyResult.value,
      appsResult.status === 'fulfilled' ? appsResult.value : [],
      errorsResult.status === 'fulfilled' ? errorsResult.value.items ?? [] : [],
      alertsResult.status === 'fulfilled' ? alertsResult.value : { items: [] },
      {
        apps: appsResult.status === 'rejected',
        errors: errorsResult.status === 'rejected',
        alerts: alertsResult.status === 'rejected',
        indexFailures: indexFailuresResult.status === 'rejected',
      },
      Date.now(),
      indexFailuresResult.status === 'fulfilled' ? indexFailuresResult.value : null,
    );
  } catch (error) {
    view.innerHTML = `<div class="page-heading"><div><p class="eyebrow">OVERVIEW</p><h1>조직 홈</h1></div></div><div class="panel">${errorMarkup(error, 'reload-home')}</div>`;
  }
}

function metricValue(measurement, suffix = '') {
  return measurement?.value === null || measurement?.value === undefined
    ? '미측정'
    : `${Number(measurement.value).toLocaleString()}${suffix}`;
}

const endpoints = ['/bedrock/converse', '/bedrock/text-response', '/bedrock/general-answers', '/knowledge/answers', '/conversation/v1/turns', '/bedrock', 'unknown'];
function endpointOptions(selected) {
  return '<option value="">모든 Endpoint</option>' + endpoints.map((value) => `<option value="${value}" ${value === selected ? 'selected' : ''}>${value}</option>`).join('');
}
function logsLink(filters, label = '요청 로그 보기') {
  const query = new URLSearchParams(Object.entries(filters).filter(([, value]) => value !== '' && value != null));
  return `<a href="/console/request-logs?${escapeHtml(query.toString())}" data-link>${escapeHtml(label)}</a>`;
}
function monthlyUsageMarkup(monthly) {
  const metric = (label, value) => `<div class="summary-card"><span>${label}</span><strong>${value.used.toLocaleString()}</strong><small>예약 ${value.reserved.toLocaleString()} · 한도 ${value.limit === null ? '무제한' : value.limit.toLocaleString()}<br>잔여 ${value.remaining === null ? (value.limit === null ? '무제한' : '미측정') : value.remaining.toLocaleString()} · 사용률 ${value.utilizationPercent === null ? '—' : `${value.utilizationPercent}%`}${value.limit === 0 ? ' · 사용 불가(0 한도)' : ''}${value.unmeasuredRequests ? ` · ${value.unmeasuredRequests}건 미측정` : ''}</small></div>`;
  return `<section class="panel"><div class="credentials-intro"><div><h2>이번 달 사용량·한도 (UTC ${escapeHtml(monthly.period.key)})</h2><p>승인 월 기준 사용량입니다. 진행 중 예약은 별도 표시하며 사용률에 포함합니다. ${logsLink({ period: 'month' })}</p></div></div><div class="summary-grid">${metric('월 요청', monthly.limits.requests)}${metric('월 Token', monthly.limits.tokens)}</div><p class="muted-copy">앱별 한도는 앱 개요에서 변경할 수 있습니다. 조직 한도는 플랫폼 관리자에게 요청하세요. 앱과 조직 한도가 함께 적용됩니다.</p>${monthly.apps.length ? `<div class="table-scroll"><table class="app-table"><thead><tr><th>앱</th><th>요청 사용 / 예약</th><th>요청 한도 / 잔여</th><th>Token 사용 / 예약</th><th>Token 한도 / 잔여</th></tr></thead><tbody>${monthly.apps.map((app) => `<tr><td><a href="/console/apps/${app.id}/overview" data-link>${escapeHtml(app.appname)}</a> ${logsLink({ period: 'month', appId: app.id })}</td><td>${app.requests?.used ?? '—'} / ${app.requests?.reserved ?? '—'}</td><td>${app.requests?.limit ?? '무제한'} / ${app.requests?.remaining ?? (app.requests?.limit == null ? '무제한' : '미측정')}</td><td>${app.tokens.used} / ${app.tokens.reserved}</td><td>${app.tokens.limit ?? '무제한'} / ${app.tokens.remaining ?? (app.tokens.limit === null ? '무제한' : app.tokens.state === 'organization-changed' ? '조직 이동 · 관리자 확인' : '미측정')}</td></tr>`).join('')}</tbody></table></div>` : ''}</section>`;
}
function dimensionsMarkup(breakdown) {
  return `<section class="panel"><h2>Endpoint · 모델 · 결과별 사용량</h2><div class="table-scroll"><table class="app-table"><thead><tr><th>구분</th><th>대상</th><th>요청</th><th>Token</th><th>p50 / p95 (ms)</th></tr></thead><tbody>${(breakdown.dimensions ?? []).map((item) => `<tr><td>${escapeHtml(item.dimension)}</td><td>${logsLink({ days: state.usageDays, endpoint: state.usageEndpoint, [item.dimension === 'model' ? 'modelId' : item.dimension]: item.value }, item.value)}</td><td>${item.requestCount}</td><td>${metricValue(item.tokens.total)}</td><td>${item.latency.p50Ms ?? '미측정'} / ${item.latency.p95Ms ?? '미측정'}</td></tr>`).join('')}</tbody></table></div></section>`;
}

function usageMarkup(summary, timeseries, breakdown, monthly) {
  const maxRequests = Math.max(
    1,
    ...timeseries.points.map((point) => point.requestCount),
  );
  const chart = timeseries.points
    .map(
      (point) =>
        `<div class="usage-bar-item" title="${escapeHtml(point.date)} · ${point.requestCount.toLocaleString()}건"><div class="usage-bar-track"><i style="height:${Math.max(point.requestCount ? 5 : 0, (point.requestCount / maxRequests) * 100)}%"></i></div><span>${escapeHtml(point.date.slice(5).replace('-', '/'))}</span></div>`,
    )
    .join('');
  const rows = breakdown.apps
    .map(
      (app) =>
        `<tr><td><div class="app-name"><span class="app-glyph">◇</span><span><strong>${escapeHtml(app.appname)}</strong><small class="mono">${escapeHtml(app.appcode)}</small></span></div></td><td>${logsLink({ days: state.usageDays, appcode: app.appcode, endpoint: state.usageEndpoint }, app.requestCount.toLocaleString())}</td><td>${metricValue(app.tokens.total)}</td><td>${app.embeddings.operations.toLocaleString()}</td><td>${app.latency.averageMs === null ? '미측정' : `${app.latency.averageMs.toLocaleString()} ms`}</td></tr>`,
    )
    .join('');
  const unmeasuredTokens =
    summary.requestCount - summary.tokens.total.measuredRequests;
  return `<div class="page-heading"><div><p class="eyebrow">USAGE</p><h1>사용량</h1><p>조직 소유 앱의 요청, token, embedding과 응답 지연을 확인합니다.</p></div><label class="range-select"><span>조회 기간</span><select id="usage-range"><option value="7" ${state.usageDays === 7 ? 'selected' : ''}>최근 7일</option><option value="30" ${state.usageDays === 30 ? 'selected' : ''}>최근 30일</option><option value="90" ${state.usageDays === 90 ? 'selected' : ''}>최근 90일</option></select></label><label class="range-select"><span>Endpoint</span><select id="usage-endpoint">${endpointOptions(state.usageEndpoint)}</select></label></div>
    ${monthlyUsageMarkup(monthly)}<h2>최근 ${state.usageDays}일 운영 지표</h2><p>성공률 = 성공 / 결과 측정 요청 (${summary.outcome.measuredRequests}건). 결과 미측정 ${summary.measurement.outcomeUnmeasuredRequests}건. ${logsLink({ days: state.usageDays, endpoint: state.usageEndpoint })}</p>
    <div class="summary-grid usage-summary"><div class="summary-card highlight"><span>전체 요청</span><strong>${summary.requestCount.toLocaleString()}</strong><small>${summary.appCount.toLocaleString()} applications</small></div><div class="summary-card"><span>성공률</span><strong>${summary.outcome.successRate === null ? '미측정' : `${summary.outcome.successRate.toLocaleString()}%`}</strong><small>${summary.outcome.measuredRequests.toLocaleString()} measured requests</small></div><div class="summary-card"><span>총 Token</span><strong>${metricValue(summary.tokens.total)}</strong><small>${unmeasuredTokens ? `${unmeasuredTokens.toLocaleString()}건 미측정` : 'all measured'}</small></div><div class="summary-card"><span>Embedding</span><strong>${summary.embeddings.operations.toLocaleString()}</strong><small>index ${summary.embeddings.indexOperations.toLocaleString()} · search ${summary.embeddings.searchOperations.toLocaleString()}</small></div><div class="summary-card"><span>평균 지연</span><strong>${summary.latency.averageMs === null ? '미측정' : `${summary.latency.averageMs.toLocaleString()} ms`}</strong><small>${summary.latency.measuredRequests.toLocaleString()} measured requests</small></div></div>
    <p>지연 p50 ${summary.latency.p50Ms ?? '미측정'} ms · p95 ${summary.latency.p95Ms ?? '미측정'} ms. Embedding은 Family INDEX/SEARCH 작업 수만 별도 집계하며 생성 요청·Token에 합산하지 않습니다. 그 외 embedding 경로는 미측정입니다. Endpoint 필터 사용 시 별도 embedding 집계는 제외됩니다.</p>${dimensionsMarkup(breakdown)}
    <section class="panel usage-chart-panel"><div class="credentials-intro"><div><h2>일별 요청</h2><p>UTC 날짜를 기준으로 집계합니다. 요청이 없는 날은 0으로 표시됩니다.</p></div><span class="security-chip">질문 원문 제외</span></div><div class="usage-chart" role="img" aria-label="일별 요청 수 막대 차트">${chart}</div></section>
    <section class="panel usage-breakdown"><div class="credentials-intro"><div><h2>앱별 사용량</h2><p>요청 승인 당시 조직 귀속을 적용합니다. 예약 없는 과거 기록은 현재 소유 조직 기준입니다.</p></div></div>${rows ? `<div class="table-scroll"><table class="app-table"><thead><tr><th>애플리케이션</th><th>요청</th><th>Token</th><th>Embedding</th><th>평균 지연</th></tr></thead><tbody>${rows}</tbody></table></div>` : '<div class="empty-state"><div class="state-copy"><h2>집계할 앱이 없습니다</h2><p>앱을 생성하고 API 요청을 실행하면 사용량이 표시됩니다.</p></div></div>'}</section>`;
}

async function renderUsage() {
  breadcrumb.textContent = '사용량';
  document.title = '사용량 · HJ AI Console';
  view.innerHTML = `<div class="page-heading"><div><p class="eyebrow">USAGE</p><h1>사용량</h1><p>조직 소유 앱의 사용량을 집계하고 있습니다.</p></div></div>${loadingMarkup()}`;
  try {
    const [summary, timeseries, breakdown, monthly] = await Promise.all([
      usageApi.summary(state.usageDays, state.usageEndpoint),
      usageApi.timeseries(state.usageDays, state.usageEndpoint),
      usageApi.breakdown(state.usageDays, state.usageEndpoint),
      usageApi.monthly(),
    ]);
    view.innerHTML = usageMarkup(summary, timeseries, breakdown, monthly);
  } catch (error) {
    view.innerHTML = `<div class="page-heading"><div><p class="eyebrow">USAGE</p><h1>사용량</h1></div></div><div class="panel">${errorMarkup(error, 'reload-usage')}</div>`;
  }
}

function requestLogListMarkup() {
  const filters = state.requestLogFilters;
  const rows = state.requestLogs
    .map(
      (log) =>
        `<tr tabindex="0" data-log-id="${escapeHtml(log.id)}"><td><strong>${formatDate(log.occurredAt, true)}</strong><small class="mono">${escapeHtml(log.requestId ?? 'Request ID 미측정')}</small></td><td><strong>${escapeHtml(log.app.appname)}</strong><small class="mono">${escapeHtml(log.app.appcode)}</small></td><td><span class="mono">${escapeHtml(log.endpoint)}</span><small>${({ knowledge: '지식 답변', conversation: 'Family 대화', recovery: '사용량 복구', bedrock: '생성 호출' })[log.source] ?? '미측정'}</small></td><td><span class="status ${log.status === 'failed' ? 'danger' : ''}">${log.status === 'success' ? '성공' : log.status === 'failed' ? '실패' : '미측정'}</span><small>${escapeHtml(log.errorCode ?? log.result)}</small></td><td>${log.latencyMs === null ? '미측정' : `${Number(log.latencyMs).toLocaleString()} ms`}</td><td>${log.tokens.total === null ? '미측정' : Number(log.tokens.total).toLocaleString()}</td><td class="row-arrow">›</td></tr>`,
    )
    .join('');
  const appOptions = state.requestLogApps
    .map(
      (app) =>
        `<option value="${app.id}" ${filters.appId === app.id ? 'selected' : ''}>${escapeHtml(app.appname)}</option>`,
    )
    .join('');
  return `<div class="page-heading"><div><p class="eyebrow">REQUEST LOGS</p><h1>요청 로그</h1><p>조직 소유 앱의 실행 결과를 원문 없이 진단합니다.</p></div><span class="security-chip">질문·응답 원문 제외</span></div>
    <section class="panel request-log-panel"><form id="request-log-filters" class="request-log-filters"><label><span>조회 기간</span><select name="days"><option value="month" ${filters.period === 'month' ? 'selected' : ''}>이번 달 (UTC)</option><option value="7" ${!filters.period && filters.days === 7 ? 'selected' : ''}>최근 7일</option><option value="30" ${!filters.period && filters.days === 30 ? 'selected' : ''}>최근 30일</option><option value="90" ${!filters.period && filters.days === 90 ? 'selected' : ''}>최근 90일</option></select></label><label><span>애플리케이션</span><select name="appId"><option value="">모든 앱</option>${appOptions}</select></label><label><span>상태</span><select name="status"><option value="">모든 상태</option><option value="success" ${filters.status === 'success' ? 'selected' : ''}>성공</option><option value="failed" ${filters.status === 'failed' ? 'selected' : ''}>실패</option><option value="unknown" ${filters.status === 'unknown' ? 'selected' : ''}>미측정</option></select></label><label><span>Endpoint</span><select name="endpoint">${endpointOptions(filters.endpoint)}</select></label><label><span>모델</span><input name="modelId" value="${escapeHtml(filters.modelId)}" /></label><label><span>앱 코드</span><input name="appcode" value="${escapeHtml(filters.appcode)}" /></label><label class="request-id-filter"><span>Request ID</span><input name="requestId" value="${escapeHtml(filters.requestId)}" placeholder="정확한 Request ID" /></label><label><span>오류 코드</span><input name="errorCode" value="${escapeHtml(filters.errorCode)}" placeholder="UPSTREAM_TIMEOUT" /></label><div class="request-log-actions"><button class="button primary" type="submit">조회</button><a class="button secondary" href="${requestLogsApi.exportUrl(filters)}" download>CSV 내보내기</a></div></form>
      ${rows ? `<div class="table-scroll"><table class="app-table request-log-table"><thead><tr><th>발생 시각</th><th>애플리케이션</th><th>Endpoint</th><th>결과</th><th>지연</th><th>Token</th><th></th></tr></thead><tbody>${rows}</tbody></table></div>${state.requestLogNextCursor ? '<div class="load-more"><button class="button secondary" data-action="load-more-request-logs">더 보기</button></div>' : ''}` : '<div class="empty-state"><div class="state-copy"><div class="state-icon">≡</div><h2>조건에 맞는 요청이 없습니다</h2><p>필터를 변경하거나 앱에서 API 요청을 실행해 보세요.</p></div></div>'}
    </section>`;
}

async function loadRequestLogs(append = false) {
  const result = await requestLogsApi.list({
    ...state.requestLogFilters,
    limit: 25,
    ...(append && state.requestLogNextCursor
      ? { cursor: state.requestLogNextCursor }
      : {}),
  });
  state.requestLogs = append
    ? [...state.requestLogs, ...result.items]
    : result.items;
  state.requestLogNextCursor = result.nextCursor;
}

async function renderRequestLogs() {
  const params = new URLSearchParams(window.location.search);
  if (params.size) {
    for (const key of Object.keys(state.requestLogFilters)) state.requestLogFilters[key] = key === 'days' ? Number(params.get(key) ?? 30) : (params.get(key) ?? '');
  }
  breadcrumb.textContent = '요청 로그';
  document.title = '요청 로그 · HJ AI Console';
  view.innerHTML = `<div class="page-heading"><div><p class="eyebrow">REQUEST LOGS</p><h1>요청 로그</h1><p>조직 범위 요청을 불러오고 있습니다.</p></div></div>${loadingMarkup()}`;
  try {
    if (!state.requestLogApps.length) {
      state.requestLogApps = await appsApi.list();
    }
    await loadRequestLogs();
    view.innerHTML = requestLogListMarkup();
  } catch (error) {
    view.innerHTML = `<div class="page-heading"><div><p class="eyebrow">REQUEST LOGS</p><h1>요청 로그</h1></div></div><div class="panel">${errorMarkup(error, 'reload-request-logs')}</div>`;
  }
}

const memberPermissionLabels = {
  'policies:read': '정책 원장 조회·검색', 'policies:write': '정책 개정 작성', 'policies:approve': '정책 승인·철회',
  'apps:read': '앱·모델 조회 및 Playground', 'apps:write': '앱·모델 설정 변경',
  'credentials:read': 'API Key 정보 조회', 'credentials:rotate': 'API Key 발급·회전',
  'credentials:revoke': 'API Key 폐기', 'usage:read': '사용량 조회', 'logs:read': '요청 로그 조회',
  'knowledge:read': '지식 조회', 'knowledge:write': '지식 관리', 'members:read': '멤버 조회',
  'members:manage': '멤버 권한 관리', 'billing:read': '결제 조회', 'billing:manage': '결제 관리', 'audit:read': '활동·보안 조회',
};

const memberStatuses = {
  ACTIVE: '승인됨', UNREGISTERED: '미승인', REMOVED: '권한 회수됨',
  DISABLED: '비활성', ROLE_CHANGED: 'Works 역할 변경됨',
};

const memberRoles = { OWNER: '소유자', ADMIN: '관리자', MEMBER: '일반 사용자' };
let memberPage = null;
let memberEditor = null;
let memberLoad = 0;

function memberEditorMarkup(member, permissions) {
  if (!member) return '';
  const revoke = memberEditor.mode === 'revoke';
  const choices = permissions.filter((permission) => permission !== 'members:manage' || member.membershipRole === 'ADMIN');
  return `<section class="panel detail-card"><h2>${escapeHtml(member.displayName || '이름 미등록')} ${revoke ? '접근권한 회수' : 'Console 권한'}</h2>
    <form id="member-permissions-form" class="form-grid">
      ${revoke ? '<p>권한을 회수하면 이 멤버의 Console 세션이 종료됩니다.</p>' : `<fieldset class="playground-options"><legend>부여할 권한</legend>${choices.map((permission) => `<label><input name="permission" type="checkbox" value="${escapeHtml(permission)}" ${member.permissions.includes(permission) ? 'checked' : ''} /><span>${escapeHtml(memberPermissionLabels[permission] ?? permission)}</span></label>`).join('')}</fieldset>`}
      <p class="inline-error" role="alert" hidden></p>
      <div class="form-actions"><button type="button" class="button secondary" data-action="close-member-editor">취소</button><button type="submit" class="button primary">${revoke ? '권한 회수' : '권한 저장'}</button></div>
    </form></section>`;
}

function memberRowMarkup(member, index) {
  const profile = [member.department, member.position].filter(Boolean).join(' · ');
  const permissions = member.permissions.map((permission) => memberPermissionLabels[permission] ?? permission);
  return `<tr>
    <td><div class="member-person">
      <strong>${escapeHtml(member.displayName || '이름 미등록')}</strong>
      ${profile ? `<small>${escapeHtml(profile)}</small>` : ''}
      ${member.email ? `<small>${escapeHtml(member.email)}</small>` : ''}
    </div></td>
    <td>${escapeHtml(memberRoles[member.membershipRole] ?? member.membershipRole)}</td>
    <td>${escapeHtml(memberStatuses[member.consoleStatus] ?? member.consoleStatus)}</td>
    <td>${escapeHtml(permissions.join(', ') || '—')}</td>
    <td><div class="member-actions">
      ${member.canEdit ? `<button type="button" class="button secondary compact" data-action="edit-member" data-member-index="${index}">${member.consoleStatus === 'ACTIVE' ? '권한 편집' : '권한 부여'}</button>` : ''}
      ${member.canRevoke ? `<button type="button" class="button secondary compact" data-action="revoke-member" data-member-index="${index}">회수</button>` : ''}
    </div></td>
  </tr>`;
}

function membersMarkup(page) {
  const { company, source, worksEnabled, items, nextCursor, permissions } = page;
  const editor = items.find((member) => member.userId === memberEditor?.userId);
  const rows = items.map(memberRowMarkup).join('');
  const title = source === 'works' ? '멤버' : 'Console 등록 멤버';
  return `<div class="page-heading"><h1>멤버</h1>${worksEnabled ? `<button type="button" class="button secondary" data-action="switch-members-source">${source === 'works' ? 'Console 등록 멤버 보기' : '회사 전체 멤버 보기'}</button>` : ''}</div>
    ${memberEditorMarkup(editor, permissions)}
    <section class="panel detail-card"><h2 id="members-list-heading">${escapeHtml(company.name)} ${title}</h2>
      ${worksEnabled ? '' : '<p>Works 회사 명단 연동을 설정하면 회사 사용자에게 새 권한을 부여할 수 있습니다.</p>'}
      ${rows ? `<table class="app-table members-table" aria-labelledby="members-list-heading"><thead><tr><th scope="col">이름 · 소속</th><th scope="col">Works 역할</th><th scope="col">Console 접근</th><th scope="col">Console 권한</th><th scope="col">관리</th></tr></thead><tbody>${rows}</tbody></table>` : '<p>표시할 멤버가 없습니다.</p>'}
      ${nextCursor ? '<button type="button" class="button secondary" data-action="load-more-members">더 보기</button>' : ''}</section>`;
}

async function renderMembers(source = 'works', cursor) {
  const load = ++memberLoad;
  breadcrumb.textContent = '멤버';
  document.title = '멤버 · HJ AI Console';
  if (!cursor) {
    memberPage = null;
    memberEditor = null;
    view.innerHTML = '<div class="panel detail-card" role="status">회사 멤버를 불러오는 중입니다.</div>';
  }
  try {
    const page = await membersApi.list(source, cursor);
    if (load !== memberLoad || route().name !== 'members') return;
    if (cursor && memberPage?.source === page.source) page.items = [...new Map([...memberPage.items, ...page.items].map((item) => [item.userId, item])).values()];
    memberPage = page;
    view.innerHTML = membersMarkup(page);
  } catch (error) {
    if (load !== memberLoad || route().name !== 'members') return;
    view.innerHTML = `<div class="panel detail-card">${errorMarkup(error, source === 'works' ? 'reload-members' : 'show-console-members')}${source === 'works' && error.status !== 401 && error.status !== 403 ? '<button type="button" class="button secondary" data-action="show-console-members">Console 등록 멤버 보기</button>' : ''}</div>`;
  }
}

const auditEventLabels = {
  CONSOLE_MEMBER_PERMISSIONS_UPDATED: '멤버 권한 변경',
  CONSOLE_MEMBER_ACCESS_REVOKED: '멤버 접근 회수',
  CONSOLE_APP_CREATED: '앱 생성',
  CONSOLE_APP_UPDATED: '앱 설정 변경',
  CONSOLE_GENERATION_MODELS_UPDATED: '조직 모델 설정 변경',
  CONSOLE_APPKEY_ISSUED: 'API Key 발급',
  CONSOLE_APPKEY_ROTATED: 'API Key 회전',
  CONSOLE_APPKEY_REVOKED: 'API Key 폐기',
};

function auditDetails(details = {}) {
  const values = Object.entries(details);
  return values.length
    ? values
        .map(
          ([key, value]) =>
            `<span><b>${escapeHtml(key)}</b> ${escapeHtml(value)}</span>`,
        )
        .join('')
    : '<span>추가 진단 정보 없음</span>';
}

function auditMarkup() {
  const filters = state.auditFilters;
  const appOptions = state.auditApps
    .map(
      (app) =>
        `<option value="${app.id}" ${filters.appId === app.id ? 'selected' : ''}>${escapeHtml(app.appname)}</option>`,
    )
    .join('');
  const rows = state.auditEvents
    .map(
      (item) =>
        `<tr><td><strong>${formatDate(item.createdAt, true)}</strong><small class="mono">${escapeHtml(item.requestId ?? 'Request ID 없음')}</small></td><td><strong>${escapeHtml(auditEventLabels[item.eventType] ?? item.eventType)}</strong><small class="mono">${escapeHtml(item.eventType)}</small></td><td><strong>${escapeHtml(item.app?.appcode ?? '조직 공통')}</strong><small class="mono">${escapeHtml(item.app?.id ? shortId(item.app.id) : '—')}</small></td><td><strong>${escapeHtml(item.actor.type)}</strong><small class="mono">${escapeHtml(shortId(item.actor.worksUserId ?? item.actor.consoleIdentityId))}</small></td><td><div class="audit-details">${auditDetails(item.details)}</div></td></tr>`,
    )
    .join('');
  return `<div class="page-heading"><div><p class="eyebrow">ACTIVITY & SECURITY</p><h1>활동·보안 감사</h1><p>조직의 관리 작업을 원문과 credential 정보 없이 조회합니다.</p></div><span class="security-chip">조직 범위 · metadata only</span></div>
    <section class="panel request-log-panel"><form id="audit-filters" class="request-log-filters audit-filters"><label><span>조회 기간</span><select name="days"><option value="7" ${filters.days === 7 ? 'selected' : ''}>최근 7일</option><option value="30" ${filters.days === 30 ? 'selected' : ''}>최근 30일</option><option value="90" ${filters.days === 90 ? 'selected' : ''}>최근 90일</option></select></label><label><span>이벤트</span><select name="eventType"><option value="">모든 이벤트</option>${Object.entries(auditEventLabels).map(([value, label]) => `<option value="${value}" ${filters.eventType === value ? 'selected' : ''}>${label}</option>`).join('')}</select></label><label><span>애플리케이션</span><select name="appId"><option value="">모든 앱</option>${appOptions}</select></label><label><span>Works 사용자 ID</span><input name="worksUserId" value="${escapeHtml(filters.worksUserId)}" placeholder="UUID 정확히 입력" /></label><div class="request-log-actions"><button class="button primary" type="submit">조회</button></div></form>
    ${rows ? `<div class="table-scroll"><table class="app-table audit-table"><thead><tr><th>발생 시각</th><th>활동</th><th>앱</th><th>행위자</th><th>안전한 상세</th></tr></thead><tbody>${rows}</tbody></table></div>${state.auditNextCursor ? '<div class="load-more"><button class="button secondary" data-action="load-more-audit">더 보기</button></div>' : ''}` : '<div class="empty-state"><div class="state-copy"><div class="state-icon">◎</div><h2>조건에 맞는 감사 기록이 없습니다</h2><p>기간이나 필터를 변경해 보세요.</p></div></div>'}</section>`;
}

async function loadAuditEvents(append = false) {
  const result = await auditApi.list({
    ...state.auditFilters,
    limit: 25,
    ...(append && state.auditNextCursor
      ? { cursor: state.auditNextCursor }
      : {}),
  });
  state.auditEvents = append
    ? [...state.auditEvents, ...result.items]
    : result.items;
  state.auditNextCursor = result.nextCursor;
}

async function renderAudit() {
  breadcrumb.textContent = '활동·보안 감사';
  document.title = '활동·보안 감사 · HJ AI Console';
  view.innerHTML = `<div class="page-heading"><div><p class="eyebrow">ACTIVITY & SECURITY</p><h1>활동·보안 감사</h1><p>조직 범위 감사 기록을 불러오고 있습니다.</p></div></div>${loadingMarkup()}`;
  try {
    if (!state.auditApps.length) state.auditApps = await appsApi.list();
    await loadAuditEvents();
    view.innerHTML = auditMarkup();
  } catch (error) {
    view.innerHTML = `<div class="page-heading"><div><p class="eyebrow">ACTIVITY & SECURITY</p><h1>활동·보안 감사</h1></div></div><div class="panel">${errorMarkup(error, 'reload-audit')}</div>`;
  }
}

function requestLogDetailMarkup(log) {
  const execution = log.execution
    ? `<pre><code>${escapeHtml(JSON.stringify(log.execution, null, 2))}</code></pre>`
    : '<p class="muted-copy">수집된 실행 metadata가 없습니다.</p>';
  return `<a class="detail-back" href="/console/request-logs" data-link>← 요청 로그로 돌아가기</a>
    <div class="credential-heading"><div class="detail-title"><span class="app-glyph">≡</span><div><p class="eyebrow">REQUEST DETAIL</p><h1>${escapeHtml(log.app.appname)}</h1><p class="mono">${escapeHtml(log.requestId ?? log.id)}</p></div></div><span class="status ${log.status === 'failed' ? 'danger' : ''}">${log.status === 'success' ? '성공' : log.status === 'failed' ? '실패' : '미측정'}</span></div>
    <p>집계 귀속 시각 ${formatDate(log.occurredAt, true)} · 원본 기록 시각 ${formatDate(log.originalAt, true)} · Token 근거 ${escapeHtml(log.tokenSource)}${log.recovered ? ' · 복구 반영' : ''}</p><div class="request-log-detail-grid"><section class="panel detail-card"><h2>실행 정보</h2><dl class="request-log-metadata"><div><dt>발생 시각</dt><dd>${formatDate(log.occurredAt, true)}</dd></div><div><dt>Endpoint</dt><dd class="mono">${escapeHtml(log.endpoint)}</dd></div><div><dt>결과</dt><dd>${escapeHtml(log.result)}</dd></div><div><dt>오류 코드</dt><dd class="mono">${escapeHtml(log.errorCode ?? '—')}</dd></div><div><dt>실패 단계</dt><dd>${escapeHtml(log.failureStage ?? '—')}</dd></div><div><dt>모델</dt><dd class="mono">${escapeHtml(log.modelId ?? '미측정')}</dd></div><div><dt>Embedding 모델</dt><dd class="mono">${escapeHtml(log.embeddingModel ?? '미측정')}</dd></div><div><dt>응답 지연</dt><dd>${log.latencyMs === null ? '미측정' : `${Number(log.latencyMs).toLocaleString()} ms`}</dd></div><div><dt>검색 결과</dt><dd>${Number(log.matchedChunkCount).toLocaleString()}개</dd></div></dl></section>
      <aside><section class="panel side-card"><h3>Token</h3><div class="info-list"><div class="info-row"><span>Input</span><strong>${log.tokens.input === null ? '미측정' : Number(log.tokens.input).toLocaleString()}</strong></div><div class="info-row"><span>Output</span><strong>${log.tokens.output === null ? '미측정' : Number(log.tokens.output).toLocaleString()}</strong></div><div class="info-row"><span>Total</span><strong>${log.tokens.total === null ? '미측정' : Number(log.tokens.total).toLocaleString()}</strong></div></div></section><section class="panel side-card"><h3>콘텐츠 보호</h3><p>질문과 응답 원문은 Console API에서 반환하지 않습니다.</p><span class="security-chip">metadata only</span></section></aside>
    </div><section class="panel execution-panel"><div class="credentials-intro"><div><h2>실행 Metadata</h2><p>허용된 진단 필드만 표시합니다.</p></div></div>${execution}</section>`;
}

async function renderRequestLogDetail(logId) {
  breadcrumb.textContent = '요청 로그 상세';
  document.title = '요청 로그 상세 · HJ AI Console';
  view.innerHTML = `<a class="detail-back" href="/console/request-logs" data-link>← 요청 로그로 돌아가기</a><div class="panel">${loadingMarkup(false)}</div>`;
  try {
    const log = await requestLogsApi.get(logId);
    view.innerHTML = requestLogDetailMarkup(log);
  } catch (error) {
    view.innerHTML = `<a class="detail-back" href="/console/request-logs" data-link>← 요청 로그로 돌아가기</a><div class="panel">${errorMarkup(error, 'reload-request-log-detail')}</div>`;
  }
}

function renderPlaygroundResult(result, elapsedMs, appId) {
  const target = document.querySelector('.playground-response');
  if (!target) return;
  const sources = Array.isArray(result.sources) ? result.sources : [];
  target.innerHTML = `<div class="response-heading"><div><p class="eyebrow">RESULT</p><h2>${result.answerable ? '답변 완료' : '답변 불가'}</h2></div><span class="status ${result.answerable ? '' : 'inactive'}">${escapeHtml(result.answerStatus ?? 'unknown')}</span></div><div class="answer-copy">${escapeHtml(result.answer ?? result.response ?? '응답 내용이 없습니다.')}</div><dl class="response-metrics"><div><dt>전체 처리</dt><dd>${Number(result.latencyMs ?? elapsedMs).toLocaleString()} ms</dd></div><div><dt>검색 결과</dt><dd>${Number(result.retrieval?.count ?? sources.length)}개</dd></div><div><dt>Request ID</dt><dd class="mono">${escapeHtml(result.requestId ?? '—')}</dd></div></dl><div class="source-list"><h3>사용한 출처</h3>${sources.length ? sources.map((source) => `<article><strong>${escapeHtml(source.fileName ?? source.title ?? `출처 ${source.index}`)}</strong><span>유사도 ${Number(source.score ?? 0).toFixed(3)}</span>${source.sourceType === 'KNOWLEDGE_DOCUMENT' && source.fileId && source.chunkId ? `<a target="_blank" rel="noopener" href="${escapeHtml(sourceUrl(appId, source.fileId, { chunkId: source.chunkId }))}">인용 원문 열기</a>` : ''}${source.content ? `<p>${escapeHtml(source.content)}</p>` : ''}</article>`).join('') : '<p class="muted-copy">응답에 포함된 출처가 없습니다.</p>'}</div>`;
}

function openCredentialDialog(mode, appId) {
  state.credentialMode = mode;
  state.credentialAppId = appId;
  credentialForm.reset();
  credentialError.hidden = true;
  gracePeriodField.hidden = mode !== 'rotate';
  document.querySelector('#credential-dialog-eyebrow').textContent =
    mode === 'rotate' ? 'ROTATE CREDENTIAL' : 'NEW CREDENTIAL';
  document.querySelector('#credential-dialog-title').textContent =
    mode === 'rotate' ? 'API Key 회전' : '새 API Key 발급';
  document.querySelector('#credential-dialog-description').textContent =
    mode === 'rotate'
      ? '새 Key를 발급하고 이전 Key의 유예기간을 설정합니다.'
      : 'Key 원문은 발급 직후 한 번만 표시됩니다.';
  credentialSubmit.textContent = mode === 'rotate' ? '새 Key 발급' : 'Key 발급';
  credentialDialog.showModal();
}

function showIssuedKey(value) {
  issuedKey.value = value;
  keySavedConfirmation.checked = false;
  closeKeyReveal.disabled = true;
  copyKey.textContent = '복사';
  keyRevealDialog.showModal();
}

function openRevokeDialog(appId, credentialId) {
  state.credentialAppId = appId;
  state.revokeCredentialId = credentialId;
  revokeTarget.textContent = credentialId;
  revokeError.hidden = true;
  revokeDialog.showModal();
}

function route() {
  if (/^\/console\/members\/?$/i.test(window.location.pathname)) return { name: 'members' };
  if (/^\/console\/settings\/?$/i.test(window.location.pathname)) return { name: 'settings' };
  if (/^\/console\/?$/i.test(window.location.pathname)) {
    return { name: 'home' };
  }
  const requestLogDetail = window.location.pathname.match(
    /^\/console\/request-logs\/(.+)\/?$/i,
  );
  if (requestLogDetail) {
    return {
      name: 'request-log-detail',
      logId: decodeURIComponent(requestLogDetail[1].replace(/\/$/, '')),
    };
  }
  if (/^\/console\/request-logs\/?$/i.test(window.location.pathname)) {
    return { name: 'request-logs' };
  }
  if (/^\/console\/audit\/?$/i.test(window.location.pathname)) {
    return { name: 'audit' };
  }
  if (/^\/console\/usage\/?$/i.test(window.location.pathname)) {
    return { name: 'usage' };
  }
  const policies = window.location.pathname.match(/^\/console\/apps\/([0-9a-f-]+)\/policies\/?$/i);
  if (policies) return { name: 'policies', appId: policies[1] };
  const playground = window.location.pathname.match(
    /^\/console\/apps\/([0-9a-f-]+)\/playground\/?$/i,
  );
  if (playground) return { name: 'playground', appId: playground[1] };
  const knowledge = window.location.pathname.match(
    /^\/console\/apps\/([0-9a-f-]+)\/knowledge\/?$/i,
  );
  if (knowledge) return { name: 'knowledge', appId: knowledge[1] };
  const source = window.location.pathname.match(/^\/console\/apps\/([0-9a-f-]+)\/knowledge\/source\/([0-9a-f-]+)\/?$/i);
  if (source) return { name: 'knowledge-source', appId: source[1], fileId: source[2] };
  const credentials = window.location.pathname.match(
    /^\/console\/apps\/([0-9a-f-]+)\/credentials\/?$/i,
  );
  if (credentials) return { name: 'credentials', appId: credentials[1] };
  const detail = window.location.pathname.match(
    /^\/console\/apps\/([0-9a-f-]+)\/overview\/?$/i,
  );
  return detail ? { name: 'detail', appId: detail[1] } : { name: 'list' };
}

async function renderRoute() {
  const current = route();
  setActiveNavigation(current.name);
  if (current.name === 'home') await renderHome();
  else if (current.name === 'members') await renderMembers();
  else if (current.name === 'settings') await renderModelSettings();
  else if (current.name === 'audit') await renderAudit();
  else if (current.name === 'request-log-detail')
    await renderRequestLogDetail(current.logId);
  else if (current.name === 'request-logs') await renderRequestLogs();
  else if (current.name === 'usage') await renderUsage();
  else if (current.name === 'policies') {
    breadcrumb.textContent = '정책 관리';
    document.title = '정책 관리 · HJ AI Console';
    await renderPolicyLedger(view, current.appId, detailTabs(current.appId, 'policies'));
  }
  else if (current.name === 'playground') await renderPlayground(current.appId);
  else if (current.name === 'knowledge') await renderKnowledge(current.appId);
  else if (current.name === 'knowledge-source') await renderKnowledgeSource(current.appId, current.fileId);
  else if (current.name === 'credentials')
    await renderCredentials(current.appId);
  else if (current.name === 'detail') await renderDetail(current.appId);
  else await renderList();
}

view.addEventListener('change', (event) => {
  const input = event.target;
  if (input.name === 'restrictModels' && input.form?.id === 'model-settings-form') {
    input.form.querySelector('#organization-model-choices').disabled = !input.checked;
  }
});

view.addEventListener('click', (event) => {
  const link = event.target.closest('[data-link]');
  if (link) {
    event.preventDefault();
    navigate(link.getAttribute('href'));
    return;
  }
  const row = event.target.closest('[data-app-id]');
  if (row) {
    navigate(`/console/apps/${row.dataset.appId}/overview`);
    return;
  }
  const logRow = event.target.closest('[data-log-id]');
  if (logRow) {
    navigate(
      `/console/request-logs/${encodeURIComponent(logRow.dataset.logId)}`,
    );
    return;
  }
  const actionElement = event.target.closest('[data-action]');
  const action = actionElement?.dataset.action;
  if (action === 'reload-members') void renderMembers();
  if (action === 'show-console-members') void renderMembers('console');
  if (action === 'switch-members-source' && memberPage) void renderMembers(memberPage.source === 'works' ? 'console' : 'works');
  if (action === 'load-more-members' && memberPage?.nextCursor) {
    actionElement.disabled = true;
    void renderMembers(memberPage.source, memberPage.nextCursor);
  }
  if ((action === 'edit-member' || action === 'revoke-member') && memberPage) {
    const member = memberPage.items[actionElement.dataset.memberIndex];
    if (!member) return;
    memberEditor = { userId: member.userId, mode: action === 'edit-member' ? 'edit' : 'revoke' };
    view.innerHTML = membersMarkup(memberPage);
    view.querySelector('#member-permissions-form button')?.focus();
  }
  if (action === 'close-member-editor' && memberPage) {
    memberEditor = null;
    view.innerHTML = membersMarkup(memberPage);
  }
  if (action === 'create') {
    createError.hidden = true;
    createForm.reset();
    remarkCount.textContent = '0';
    createDialog.showModal();
  }
  if (action === 'reload-list') void renderList();
  if (action === 'reload-home') void renderHome();
  if (action === 'reload-audit') void renderAudit();
  if (action === 'reload-detail') void renderRoute();
  if (action === 'reload-model-settings') void renderRoute();
  if (action === 'reload-credentials') void renderRoute();
  if (action === 'reload-playground') void renderRoute();
  if (action === 'reload-knowledge') void renderRoute();
  if (action === 'select-knowledge-file') {
    const current = route();
    if (current.name === 'knowledge')
      void selectKnowledgeFile(current.appId, event.target.closest('[data-file-id]').dataset.fileId);
  }
  if (action === 'toggle-archived-knowledge') {
    const current = route();
    if (current.name === 'knowledge') {
      state.knowledgeIncludeArchived = !state.knowledgeIncludeArchived;
      void renderKnowledge(current.appId);
    }
  }
  if (['archive-knowledge', 'delete-knowledge-object', 'retry-knowledge-cleanup'].includes(action)) {
    const current = route();
    if (current.name !== 'knowledge' || !state.knowledgeSelectedFileId) return;
    const file = state.knowledgeFiles.find((item) => item.id === state.knowledgeSelectedFileId);
    if (!file) return;
    const message = action === 'archive-knowledge'
      ? `"${file.originalName}" 파일을 보관하고 검색에서 제외할까요?`
      : action === 'delete-knowledge-object'
        ? `"${file.originalName}"의 S3 원본을 삭제할까요? 삭제 후 복구할 수 없습니다.`
        : `"${file.originalName}"의 원본 삭제를 다시 시도할까요?`;
    if (!window.confirm(message)) return;
    const button = event.target.closest('button');
    const errorBox = view.querySelector('#knowledge-lifecycle-error');
    button.disabled = true;
    errorBox.hidden = true;
    const operation = action === 'retry-knowledge-cleanup'
      ? knowledgeApi.retryObjectCleanup(current.appId, file.id)
      : knowledgeApi.archive(current.appId, file.id, action === 'delete-knowledge-object');
    operation.then(async () => {
      state.knowledgeIncludeArchived = true;
      state.knowledgeSelectedFileId = file.id;
      showToast('지식 파일 상태를 변경했습니다.');
      await renderKnowledge(current.appId);
    }).catch(async (error) => {
      errorBox.textContent = error.message;
      errorBox.hidden = false;
      button.disabled = false;
      if (action !== 'archive-knowledge') {
        state.knowledgeIncludeArchived = true;
        await renderKnowledge(current.appId);
        showToast(error.message, 'error');
      }
    });
  }
  if (['reload-knowledge-jobs', 'index-knowledge', 'reindex-knowledge', 'retry-knowledge-job'].includes(action)) {
    const current = route();
    if (current.name !== 'knowledge' || !state.knowledgeSelectedFileId) return;
    if (action === 'reload-knowledge-jobs') {
      void renderKnowledge(current.appId);
      return;
    }
    const button = event.target.closest('button');
    const errorBox = view.querySelector('#knowledge-job-error');
    button.disabled = true;
    errorBox.hidden = true;
    const operation = action === 'index-knowledge'
      ? knowledgeApi.submitIndex(current.appId, state.knowledgeSelectedFileId)
      : action === 'reindex-knowledge'
        ? knowledgeApi.submitReindex(current.appId, state.knowledgeSelectedFileId)
        : knowledgeApi.retry(current.appId, button.dataset.jobId);
    operation.then(async () => {
      showToast('색인 작업을 접수했습니다.');
      await renderKnowledge(current.appId);
    }).catch((error) => {
      errorBox.textContent = error.message;
      errorBox.hidden = false;
      button.disabled = false;
    });
  }
  if (action === 'reload-usage') void renderRoute();
  if (action === 'reload-request-logs') void renderRoute();
  if (action === 'reload-request-log-detail') void renderRoute();
  if (action === 'load-more-request-logs') {
    const button = event.target.closest('button');
    button.disabled = true;
    loadRequestLogs(true)
      .then(() => {
        view.innerHTML = requestLogListMarkup();
      })
      .catch((error) => showToast(error.message, 'error'));
  }
  if (action === 'load-more-audit') {
    const button = event.target.closest('button');
    button.disabled = true;
    loadAuditEvents(true)
      .then(() => {
        view.innerHTML = auditMarkup();
      })
      .catch((error) => showToast(error.message, 'error'));
  }
  if (action === 'issue-credential') {
    const current = route();
    if (current.name === 'credentials')
      openCredentialDialog('issue', current.appId);
  }
  if (action === 'rotate-credential') {
    const current = route();
    if (current.name === 'credentials')
      openCredentialDialog('rotate', current.appId);
  }
  if (action === 'revoke-credential') {
    const current = route();
    if (current.name === 'credentials')
      openRevokeDialog(
        current.appId,
        event.target.closest('[data-credential-id]').dataset.credentialId,
      );
  }
});

view.addEventListener('keydown', (event) => {
  if (event.key === 'Enter' && event.target.matches('[data-app-id]'))
    event.target.click();
});

view.addEventListener('input', (event) => {
  if (event.target.id === 'app-search') {
    state.query = event.target.value;
    view.innerHTML = listMarkup();
    document.querySelector('#app-search')?.focus();
  }
});
view.addEventListener('change', (event) => {
  if (event.target.id === 'status-filter') {
    state.status = event.target.value;
    view.innerHTML = listMarkup();
  }
  if (event.target.id === 'usage-endpoint') {
    state.usageEndpoint = event.target.value;
    void renderUsage();
  }
  if (event.target.id === 'usage-range') {
    state.usageDays = Number(event.target.value);
    void renderUsage();
  }
});

view.addEventListener('submit', async (event) => {
  if (event.target.id === 'member-permissions-form') {
    event.preventDefault();
    if (!memberPage || !memberEditor) return;
    const { source } = memberPage;
    const { userId, mode } = memberEditor;
    const form = event.target;
    const submit = form.querySelector('button[type="submit"]');
    const errorBox = form.querySelector('.inline-error');
    submit.disabled = true;
    errorBox.hidden = true;
    try {
      if (mode === 'revoke') await membersApi.revoke(userId);
      else {
        const permissions = new FormData(form).getAll('permission');
        if (!permissions.length) throw new Error('권한을 하나 이상 선택하세요.');
        await membersApi.update(userId, permissions);
      }
      showToast(mode === 'revoke' ? 'Console 접근권한을 회수했습니다.' : 'Console 권한을 저장했습니다.');
      if (route().name === 'members') await renderMembers(source);
    } catch (error) {
      errorBox.textContent = error.message;
      errorBox.hidden = false;
      submit.disabled = false;
    }
    return;
  }
  if (event.target.id === 'knowledge-upload-form') {
    event.preventDefault();
    const current = route();
    if (current.name !== 'knowledge') return;
    const form = event.target;
    const submit = form.querySelector('button[type="submit"]');
    const errorBox = form.querySelector('#knowledge-upload-error');
    submit.disabled = true;
    errorBox.hidden = true;
    try {
      const file = new FormData(form).get('file');
      const created = await knowledgeApi.upload(current.appId, file);
      state.knowledgeSelectedFileId = created.id;
      showToast('지식 파일을 업로드했습니다.');
      await renderKnowledge(current.appId);
    } catch (error) {
      errorBox.textContent = error.message;
      errorBox.hidden = false;
      submit.disabled = false;
    }
    return;
  }
  if (event.target.id === 'knowledge-policy-form') {
    event.preventDefault();
    const current = route();
    if (current.name !== 'knowledge') return;
    const form = event.target;
    const submit = form.querySelector('button[type="submit"]');
    const errorBox = form.querySelector('#knowledge-policy-error');
    const file = state.knowledgeFiles.find((item) => item.id === state.knowledgeSelectedFileId) ?? state.knowledgeFiles[0];
    if (!file) return;
    submit.disabled = true;
    errorBox.hidden = true;
    try {
      const data = new FormData(form);
      const date = (name) => {
        const value = data.get(name).trim();
        if (!value) return null;
        const parsed = new Date(value);
        if (Number.isNaN(parsed.getTime())) throw new Error('유효 기간은 ISO 날짜 형식으로 입력하세요.');
        return parsed.toISOString();
      };
      await knowledgeApi.updatePolicy(current.appId, file.id, {
        accessLevel: data.get('accessLevel'),
        businessStatus: data.get('businessStatus'),
        productCodes: data.get('productCodes').split(',').map((code) => code.trim()).filter(Boolean),
        effectiveFrom: date('effectiveFrom'),
        effectiveTo: date('effectiveTo'),
      });
      state.knowledgeSelectedFileId = file.id;
      showToast('지식 파일 정책을 저장했습니다.');
      await renderKnowledge(current.appId);
    } catch (error) {
      errorBox.textContent = error.message;
      errorBox.hidden = false;
      submit.disabled = false;
    }
    return;
  }
  if (event.target.id === 'audit-filters') {
    event.preventDefault();
    const data = new FormData(event.target);
    state.auditFilters = {
      days: Number(data.get('days')),
      eventType: data.get('eventType'),
      appId: data.get('appId'),
      worksUserId: data.get('worksUserId').trim(),
    };
    view.innerHTML = `${auditMarkup()}<div class="loading-overlay">조회 중…</div>`;
    try {
      await loadAuditEvents();
      view.innerHTML = auditMarkup();
    } catch (error) {
      showToast(error.message, 'error');
      view.innerHTML = auditMarkup();
    }
    return;
  }
  if (event.target.id === 'request-log-filters') {
    event.preventDefault();
    const data = new FormData(event.target);
    state.requestLogFilters = {
      days: data.get('days') === 'month' ? 30 : Number(data.get('days')),
      period: data.get('days') === 'month' ? 'month' : '',
      endpoint: data.get('endpoint'),
      modelId: data.get('modelId').trim(),
      appcode: data.get('appcode').trim(),
      appId: data.get('appId'),
      status: data.get('status'),
      requestId: data.get('requestId').trim(),
      errorCode: data.get('errorCode').trim().toUpperCase(),
    };
    window.history.replaceState({}, '', `/console/request-logs?${new URLSearchParams(Object.entries(state.requestLogFilters).filter(([, value]) => value !== ''))}`);
    view.innerHTML = `${requestLogListMarkup()}<div class="loading-overlay">조회 중…</div>`;
    try {
      await loadRequestLogs();
      view.innerHTML = requestLogListMarkup();
    } catch (error) {
      showToast(error.message, 'error');
      view.innerHTML = requestLogListMarkup();
    }
    return;
  }
  if (event.target.id === 'playground-form') {
    event.preventDefault();
    const current = route();
    if (current.name !== 'playground') return;
    const form = event.target;
    const submit = form.querySelector('#playground-submit');
    const errorBox = form.querySelector('#playground-error');
    const responsePanel = document.querySelector('.playground-response');
    submit.disabled = true;
    submit.textContent = '답변 생성 중…';
    errorBox.hidden = true;
    responsePanel.innerHTML =
      '<div class="playground-placeholder"><span class="spinner">◇</span><h2>답변을 생성하고 있습니다</h2><p>지식 검색과 모델 응답을 기다리는 중입니다.</p></div>';
    const startedAt = performance.now();
    try {
      const data = new FormData(form);
      const result = await playgroundApi.answer(data.get('appkey'), {
        query: data.get('query').trim(),
        answerStyle: data.get('answerStyle'),
        limit: Number(data.get('limit')),
        strict: data.has('strict'),
        includeSources: data.has('includeSources'),
        includeSourceContent: false,
        ...(data.get('modelId') ? { modelId: data.get('modelId') } : {}),
      }, current.appId);
      renderPlaygroundResult(result, Math.round(performance.now() - startedAt), current.appId);
    } catch (error) {
      errorBox.textContent = error.message;
      errorBox.hidden = false;
      responsePanel.innerHTML = `<div class="playground-placeholder error-placeholder"><span>!</span><h2>실행하지 못했습니다</h2><p>${escapeHtml(error.message)}</p>${error.correlationId ? `<small class="correlation">Request ${escapeHtml(error.correlationId)}</small>` : ''}</div>`;
    } finally {
      submit.disabled = false;
      submit.textContent = '▷ 답변 실행';
    }
    return;
  }
  if (event.target.id === 'model-settings-form') {
    event.preventDefault();
    const form = event.target;
    const submit = form.querySelector('button[type="submit"]');
    const errorBox = form.querySelector('#model-settings-error');
    submit.disabled = true;
    errorBox.hidden = true;
    try {
      const data = new FormData(form);
      const modelIds = data.has('restrictModels') ? data.getAll('modelId') : [];
      if (data.has('restrictModels') && !modelIds.length) throw new Error('모델을 하나 이상 선택하세요.');
      await modelSettingsApi.update(modelIds);
      showToast('조직 모델 설정을 저장했습니다.');
      if (route().name === 'settings') await renderModelSettings();
    } catch (error) {
      errorBox.textContent = error.message;
      errorBox.hidden = false;
      submit.disabled = false;
    }
    return;
  }
  if (event.target.id !== 'detail-form') return;
  event.preventDefault();
  const current = route();
  if (current.name !== 'detail') return;
  const form = event.target;
  const submit = form.querySelector('#detail-submit');
  const errorBox = form.querySelector('#detail-error');
  submit.disabled = true;
  submit.textContent = '저장 중…';
  errorBox.hidden = true;
  try {
    const data = new FormData(form);
    const model = data.get('defaultModelId');
    const chat = data.get('chatEnabled');
    const currentChat = form.elements?.namedItem('chatEnabled')?.dataset.currentChat;
    const currentModel = form.elements?.namedItem('defaultModelId')?.dataset.currentModel;
    await appsApi.update(current.appId, {
      appname: data.get('appname').trim(),
      remark: data.get('remark').trim(),
      status: data.get('status'),
      ...(typeof chat === 'string' && chat !== currentChat ? { chatEnabled: chat === 'true' } : {}),
      monthlyRequestLimit: parseMonthlyLimit(data.get('monthlyRequestLimit')),
      monthlyTokenLimit: parseMonthlyLimit(data.get('monthlyTokenLimit')),
      ...(typeof model === 'string' && model !== currentModel ? { defaultModelId: model || null } : {}),
    });
    showToast('앱 설정을 저장했습니다.');
    await renderDetail(current.appId);
  } catch (error) {
    errorBox.textContent = error.message;
    errorBox.hidden = false;
    submit.disabled = false;
    submit.textContent = '변경사항 저장';
  }
});

createForm.addEventListener('submit', async (event) => {
  event.preventDefault();
  createSubmit.disabled = true;
  createSubmit.textContent = '생성 중…';
  createError.hidden = true;
  try {
    const data = new FormData(createForm);
    const app = await appsApi.create({
      chatEnabled: data.get('chatEnabled') === 'true',
      appname: data.get('appname').trim(),
      remark: data.get('remark').trim() || undefined,
    });
    createDialog.close();
    showToast('새 AI 앱을 만들었습니다.');
    navigate(`/console/apps/${app.id}/overview`);
  } catch (error) {
    createError.textContent = error.message;
    createError.hidden = false;
  } finally {
    createSubmit.disabled = false;
    createSubmit.textContent = '앱 만들기';
  }
});

credentialForm.addEventListener('submit', async (event) => {
  event.preventDefault();
  if (!state.credentialAppId) return;
  credentialSubmit.disabled = true;
  credentialSubmit.textContent = '발급 중…';
  credentialError.hidden = true;
  try {
    const data = new FormData(credentialForm);
    const input = { ttlDays: Number(data.get('ttlDays')) };
    if (state.credentialMode === 'rotate') {
      input.gracePeriodSeconds = Number(data.get('gracePeriodSeconds'));
    }
    const appId = state.credentialAppId;
    const result =
      state.credentialMode === 'rotate'
        ? await credentialsApi.rotate(appId, input)
        : await credentialsApi.issue(appId, input);
    credentialDialog.close();
    showIssuedKey(result.appkey);
    await renderCredentials(appId);
  } catch (error) {
    credentialError.textContent = error.message;
    credentialError.hidden = false;
  } finally {
    credentialSubmit.disabled = false;
    credentialSubmit.textContent =
      state.credentialMode === 'rotate' ? '새 Key 발급' : 'Key 발급';
  }
});

revokeForm.addEventListener('submit', async (event) => {
  event.preventDefault();
  if (!state.credentialAppId || !state.revokeCredentialId) return;
  revokeSubmit.disabled = true;
  revokeSubmit.textContent = '폐기 중…';
  revokeError.hidden = true;
  try {
    const appId = state.credentialAppId;
    await credentialsApi.revoke(appId, state.revokeCredentialId);
    revokeDialog.close();
    state.revokeCredentialId = null;
    showToast('API Key를 폐기했습니다.');
    await renderCredentials(appId);
  } catch (error) {
    revokeError.textContent = error.message;
    revokeError.hidden = false;
  } finally {
    revokeSubmit.disabled = false;
    revokeSubmit.textContent = 'Key 폐기';
  }
});

copyKey.addEventListener('click', async () => {
  try {
    await navigator.clipboard.writeText(issuedKey.value);
    copyKey.textContent = '복사됨 ✓';
  } catch {
    issuedKey.select();
    document.execCommand('copy');
    copyKey.textContent = '복사됨 ✓';
  }
});
keySavedConfirmation.addEventListener('change', () => {
  closeKeyReveal.disabled = !keySavedConfirmation.checked;
});
keyRevealDialog.addEventListener('cancel', (event) => event.preventDefault());
keyRevealDialog.addEventListener('close', () => {
  issuedKey.value = '';
  keySavedConfirmation.checked = false;
  closeKeyReveal.disabled = true;
});

remark.addEventListener('input', () => {
  remarkCount.textContent = String(remark.value.length);
});
mobileMenu.addEventListener('click', toggleMobileNavigation);
mobileNavBackdrop.addEventListener('click', () => closeMobileNavigation(true));
document.addEventListener('keydown', (event) => {
  if (event.key === 'Escape' && sidebar.classList.contains('open')) {
    closeMobileNavigation(true);
  }
});
mobileNavigationMedia.addEventListener('change', () => closeMobileNavigation());
closeMobileNavigation();
document.addEventListener('click', (event) => {
  const closeTarget = event.target.closest('[data-dialog-close]');
  if (closeTarget) {
    document.querySelector(`#${closeTarget.dataset.dialogClose}`)?.close();
    return;
  }
  const link = event.target.closest('[data-link]');
  if (link && !view.contains(link)) {
    event.preventDefault();
    navigate(link.getAttribute('href'));
  }
});
window.addEventListener('popstate', () => void renderRoute());
void renderRoute();
