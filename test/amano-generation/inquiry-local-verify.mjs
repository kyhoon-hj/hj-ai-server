import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { readFile, rm } from 'node:fs/promises';
import { get } from 'node:https';
import { resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { ConfigService } from '@nestjs/config';
import { Client } from 'pg';
import {
  dbUrl,
  digest,
  excerpt,
  model,
  origin,
  read,
  replace,
  root,
} from './inquiry-local.mjs';

const fixtureFile = (name) => new URL(name, root);
const localSource = 'verification-amano-source.json';
const client = await read('local.client');
const config = await read('server.json');
const original = await read('approvals.internal.json');
const exported = await read('approvals.export.json');
const [approval] = exported;
assert.deepEqual(original, exported);
assert.deepEqual(Object.keys(approval).sort(), [
  'active',
  'appId',
  'from',
  'organizationId',
  'sha256',
  'until',
  'version',
]);
assert.equal(approval.sha256, digest(excerpt));
assert.equal(approval.active, true);

const credential = (channel) => ({
  origin,
  key: client[`AMANO_DESK_HJ_${channel}_APP_KEY`],
  token: client[`AMANO_DESK_HJ_${channel}_TOKEN`],
  model,
});
const customer = credential('INTENT');
const admin = credential('ASSIST');
assert.ok(customer.key !== admin.key && customer.token !== admin.token);
const source = { sourceId: 'p1', version: 'v3', excerpt };
const intent = (question = '먼저 남긴 문의에 달린 답변 확인 방법') => ({
  contractVersion: 'amano-desk-intent-r1',
  requestId: randomUUID(),
  version: 3,
  subject: '합성 분류',
  question,
  candidates: [{ ref: 'f1', question: '내 문의 답변은 어디서 확인하나요?' }],
  policyCandidates: [],
});
const draft = (overrides = {}) => ({
  contractVersion: 'amano-desk-assist-r1',
  requestId: randomUUID(),
  version: 3,
  subject: '합성 정책 문의',
  question: '환불 신청 접수 방법은요?',
  facts: [],
  unknownFacts: [],
  sources: [source],
  ...overrides,
});

async function post(body, status = 200, options = {}) {
  const isDraft = body.contractVersion === 'amano-desk-assist-r1';
  const auth = isDraft ? admin : customer;
  const response = await fetch(
    origin + '/v1/amano/inquiry-' + (isDraft ? 'drafts' : 'decisions'),
    {
      method: 'POST',
      redirect: 'error',
      signal: options.signal ?? AbortSignal.timeout(9000),
      headers: {
        'Content-Type': 'application/json',
        'X-App-Key': options.key ?? auth.key,
        Authorization: 'Bearer ' + (options.token ?? auth.token),
        'X-Request-Id': body.requestId,
        'Idempotency-Key': options.idempotencyKey ?? body.requestId,
      },
      body: JSON.stringify(body),
    },
  );
  assert.equal(response.status, status);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  if (status !== 200) {
    await response.body?.cancel();
    return;
  }
  assert.equal(response.headers.get('x-request-id'), body.requestId);
  const value = await response.json();
  const meta = [
    'contractVersion',
    'modelVersion',
    'promptVersion',
    'requestId',
    'version',
  ];
  const result = isDraft
    ? ['reason', 'sentences', 'status', 'unknownFacts']
    : ['decision', 'intent', 'ref', 'slot'];
  assert.deepEqual(Object.keys(value).sort(), [...meta, ...result].sort());
  assert.deepEqual(
    meta.map((k) => value[k]),
    [body.contractVersion, model, 'r1', body.requestId, 3],
  );
  return value;
}

const db = new Client({ connectionString: await dbUrl() });
const foreignOrg = randomUUID();
const foreignApp = randomUUID();
const localPolicy = {
  ...approval,
  title: '시험 정기권 환불',
  excerpt,
  approved: true,
  customerSafe: true,
  revoked: false,
};
const dispatchCount = async () =>
  (
    await readFile(fixtureFile('dispatch.log'), 'utf8').catch((e) => {
      if (e.code === 'ENOENT') return '';
      throw e;
    })
  )
    .trim()
    .split(/\s+/)
    .filter(Boolean).length;
const amano = process.argv[2] ? resolve(process.argv[2]) : null;

function auditExport(revoked) {
  if (!amano) return;
  const run = spawnSync(
    process.execPath,
    [
      resolve(amano, 'scripts/check-desk-approvals.mjs'),
      approval.organizationId,
      approval.appId,
      fileURLToPath(fixtureFile(localSource)),
      fileURLToPath(fixtureFile('approvals.export.json')),
    ],
    { cwd: amano, encoding: 'utf8' },
  );
  assert.equal(run.status, revoked ? 1 : 0);
  const value = JSON.parse(run.stdout);
  assert.equal(value.ok, !revoked);
  if (revoked) assert.equal(value.issues[0]?.reason, 'INACTIVE_APPROVAL');
  else assert.deepEqual(value.eligibleRows, [1]);
  console.log(`PASS AMANO export comparison ${revoked ? 'revoked' : 'active'}`);
}

async function ledger(requestId) {
  const { rows } = await db.query(
    `SELECT o.status, o.executions, s."totalTokens" AS tokens,
    r.state, l.searchword FROM amano_operation o
    LEFT JOIN amano_settlement s ON s."operationKey"=o.id
    LEFT JOIN console_usage_reservation r ON r.id=o.id
    LEFT JOIN bedrock_search_log l ON l.request_id=o.id::text
    WHERE o."appId"=$1 AND o."requestId"=$2`,
    [approval.appId, requestId],
  );
  return rows;
}

async function waitFor(predicate) {
  for (let i = 0; i < 100; i++) {
    if (await predicate()) return;
    await delay(25);
  }
  throw new Error('Fixture checkpoint did not occur');
}

await db.connect();
try {
  await assert.rejects(
    new Promise((resolveRequest, rejectRequest) => {
      get(origin, { ca: [] }, resolveRequest).on('error', rejectRequest);
    }),
    { code: 'UNABLE_TO_VERIFY_LEAF_SIGNATURE' },
  );
  const faqPath = await fetch(origin + '/v1/amano/faq-decisions', {
    method: 'POST',
  });
  assert.equal(faqPath.status, 404);
  console.log(
    'PASS TLS rejects untrusted CA and the fixture excludes the FAQ path',
  );

  await replace(localSource, [localPolicy]);
  auditExport(false);
  const callsBefore = await dispatchCount();
  const a = intent();
  const b = draft();
  await post(a, 401, { token: randomBytes(32).toString('base64url') });
  await post(b, 401, { key: 'invalid' });
  await post(a, 401, { token: admin.token });
  await post(b, 401, { token: customer.token });
  await post(a, 401, { key: admin.key });
  await post(b, 401, { key: customer.key });
  await post(a, 400, { idempotencyKey: randomUUID() });

  const { AppInfoService } = await import(
    new URL('dist/src/app-info/app-info.service.js', root).href
  );
  const keys = new AppInfoService(
    null,
    new ConfigService({ APPKEY_JWT_SECRET: config.signingKey }),
    null,
  );
  const other = keys.createAppKeyMaterial({
    id: foreignApp,
    appname: 'Synthetic foreign app',
    appcode: foreignApp,
  });
  await db.query(
    'INSERT INTO appinfo(id, appname, appcode, appkey_hash, appkey_expires_at, updateat) VALUES ($1::uuid,$2,$1::uuid::text,$3,$4,now())',
    [foreignApp, 'Synthetic foreign app', other.appkeyHash, other.expiresAt],
  );
  await post(a, 401, { key: other.appkey });
  await db.query(
    `INSERT INTO console_organization(id, works_organization_id, display_name, last_synced_at, updated_at)
    VALUES ($1,$2,'Synthetic foreign org',now(),now())`,
    [foreignOrg, randomUUID()],
  );
  await db.query(
    'UPDATE console_app_ownership SET organization_id=$1 WHERE app_info_id=$2',
    [foreignOrg, approval.appId],
  );
  try {
    await post(a, 403);
    await post(b, 403);
  } finally {
    await db.query(
      'UPDATE console_app_ownership SET organization_id=$1 WHERE app_info_id=$2',
      [approval.organizationId, approval.appId],
    );
  }
  assert.equal(await dispatchCount(), callsBefore);
  console.log(
    'PASS invalid and crossed credentials, foreign app and owner, UUID headers, zero dispatches',
  );

  const classified = await post(a);
  assert.deepEqual(
    [classified.decision, classified.intent, classified.ref, classified.slot],
    ['FAQ_MATCH', 'FAQ', 'f1', null],
  );
  const quoted = await post(b);
  assert.equal(quoted.status, 'ALLOWED');
  assert.deepEqual(
    quoted.sentences,
    excerpt
      .split('\r\n')
      .map((text) => ({ text, sourceIds: ['p1'], factIds: [] })),
  );
  assert.deepEqual(await post(a), classified);
  assert.deepEqual(await post(b), quoted);
  await post({ ...a, question: '합성 입력 변경' }, 409);
  await post(draft({ requestId: a.requestId }), 409);
  assert.equal(await dispatchCount(), callsBefore + 2);
  console.log(
    'PASS classification and exact quotations, stored replays, input and path conflicts',
  );

  await post(
    draft({ sources: [{ ...source, excerpt: excerpt.trimEnd() }] }),
    403,
  );
  await post(
    draft({ sources: [{ ...source, excerpt: excerpt.replace('\r\n', '\n') }] }),
    403,
  );
  for (const entries of [
    [],
    [{ ...approval, version: 'v4' }],
    [{ ...approval, appId: foreignApp }],
    [{ ...approval, organizationId: foreignOrg }],
    [approval, { ...approval, active: false }],
    [{ ...approval, until: new Date().toISOString() }],
    [{ ...approval, from: approval.until }],
  ]) {
    await replace('approvals.internal.json', entries);
    await post(draft(), 403);
  }
  await replace('approvals.internal.json', {});
  await post(draft(), 503);
  await replace('approvals.internal.json', original);

  // Check the exact boundary instants with the real approval validator and a fixed clock.
  const { prepareAssist } = await import(
    new URL('dist/src/amano/amano-inquiry.js', root).href
  );
  const { validate } = prepareAssist(
    draft(),
    {
      amanoAppId: approval.appId,
      amanoOrganizationId: approval.organizationId,
    },
    fileURLToPath(fixtureFile('approvals.internal.json')),
  );
  const clock = Date.now;
  try {
    Date.now = () => Date.parse(approval.from);
    await validate();
    Date.now = () => Date.parse(approval.until);
    await assert.rejects(validate, { status: 403 });
  } finally {
    Date.now = clock;
  }
  assert.equal(await dispatchCount(), callsBefore + 2);
  console.log(
    'PASS approval scope, missing, duplicate, expired, future, whitespace/CRLF, invalid file and exact UTC boundaries',
  );

  const inFlight = draft({ question: '합성 처리 중 철회 확인' });
  const inFlightResult = post(inFlight, 403);
  await waitFor(async () => (await dispatchCount()) === callsBefore + 3);
  execFileSync(process.execPath, [
    'test/amano-generation/inquiry-local.mjs',
    'revoke',
  ]);
  const revoked = [{ ...approval, active: false }];
  assert.deepEqual(await read('approvals.export.json'), revoked);
  assert.deepEqual(await read('approvals.internal.json'), revoked);
  auditExport(true);
  await inFlightResult;
  await post(b, 403);
  await post(draft(), 403);
  assert.equal(await dispatchCount(), callsBefore + 3);
  await replace('approvals.internal.json', original);
  await replace('approvals.export.json', exported);
  auditExport(false);
  assert.deepEqual(await post(b), quoted);

  const lost = intent('합성 응답 유실 확인');
  const controller = new AbortController();
  const disconnected = assert.rejects(
    post(lost, 200, { signal: controller.signal }),
    { name: 'AbortError' },
  );
  await waitFor(async () => (await dispatchCount()) === callsBefore + 4);
  await post(lost, 409);
  controller.abort();
  await disconnected;
  await waitFor(
    async () => (await ledger(lost.requestId))[0]?.state === 'SETTLED',
  );
  assert.equal((await post(lost)).decision, 'FAQ_MATCH');
  for (const request of [a, b, inFlight, lost]) {
    const rows = await ledger(request.requestId);
    assert.equal(rows.length, 1);
    assert.deepEqual(
      [rows[0].executions, rows[0].state, rows[0].tokens, rows[0].searchword],
      [1, 'SETTLED', 110, '[CONTENT_OMITTED]'],
    );
  }
  assert.equal(await dispatchCount(), callsBefore + 4);
  console.log(
    'PASS in-flight and cached-result revocation, concurrent 409, client disconnect and one settlement per UUID',
  );

  if (amano) {
    const { DeskIntent, DeskPolicyAssist } = await import(
      pathToFileURL(resolve(amano, 'apps/api/dist/desk-intent.js')).href
    );
    const input = {
      subject: '합성 문의',
      question: '시험 정기권 환불 신청 절차가 궁금해요',
      deidentified: true,
    };
    const settings = {
      version: 3,
      approved_by: 'synthetic',
      config: { enabled: true, faqs: [] },
    };
    let attempts = 0;
    const transport = (...args) => {
      attempts++;
      return fetch(...args);
    };
    assert.equal(
      (
        await new DeskIntent(customer, transport).decide(input, settings, [
          localPolicy,
        ])
      ).result.kind,
      'ASSIST',
    );
    const rendered = await new DeskPolicyAssist(admin, transport).draft(
      input,
      3,
      localPolicy,
    );
    assert.equal(rendered.kind, 'OPERATOR_DRAFT');
    assert.equal(rendered.draft, excerpt.replace('\r\n', '\n'));
    assert.equal(
      (
        await new DeskIntent(
          { ...customer, token: admin.token },
          transport,
        ).decide(input, settings, [localPolicy])
      ).result.kind,
      'HUMAN_REVIEW',
    );
    assert.equal(attempts, 3);
    assert.equal(await dispatchCount(), callsBefore + 6);
    console.log(
      'PASS read-only AMANO adapters over actual HTTPS, exact draft and 401 manual review with one attempt',
    );
  }
} finally {
  await replace('approvals.internal.json', original);
  await replace('approvals.export.json', exported);
  await db.query('DELETE FROM appinfo WHERE id=$1', [foreignApp]);
  await db.query('DELETE FROM console_organization WHERE id=$1', [foreignOrg]);
  await db.end();
  await rm(fixtureFile(localSource), { force: true });
}
