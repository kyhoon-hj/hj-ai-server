import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { createServer as createSecureServer } from 'node:https';
import { setTimeout as delay } from 'node:timers/promises';
import { Client } from 'pg';
import { faqGrant } from './faq-grant.mjs';

const database = new URL(process.env.DATABASE_URL);
assert.ok(
  ['127.0.0.1', 'localhost', '[::1]'].includes(database.hostname) &&
    /^\/queue_e2e_[a-f0-9]{32}$/.test(database.pathname),
);
const f = JSON.parse(
  await readFile(
    new URL(
      '../../fixtures/amano/generation-r4-exchanges.json',
      import.meta.url,
    ),
  ),
);
const db = new Client({ connectionString: database.href });
const secret = () => randomBytes(32).toString('base64url');
const serviceKey = secret(),
  signingKey = secret(),
  organizationId = randomUUID();
const grants = new Map(),
  children = new Set(),
  dispatches = new Map();
let outage = false;
const policyDb = process.argv.includes('--policy-db');
const inquiry = process.argv.includes('--inquiry');
if (inquiry) assert.ok(!process.argv.some(flag=>flag.startsWith('--live')));
const faq = process.argv.includes('--faq') || process.argv.includes('--live-faq');
const liveConsole = process.argv.includes('--live-console') || process.argv.includes('--live-faq');
const consoleMode = inquiry || faq || liveConsole || process.argv.includes('--console-generation');
const tls = liveConsole ? {
  key: await readFile(process.env.AMANO_LOCAL_TLS_KEY),
  cert: await readFile(process.env.NODE_EXTRA_CA_CERTS),
} : undefined;
const managementKeys = { operator: secret(), admin: secret() };
function grant(appId, permission, claims = {}) {
  const token = secret(),
    now = Math.floor(Date.now() / 1000);
  grants.set(token, {
    contractVersion: 'amano-scope-v1',
    active: true,
    issuer: 'amano-local',
    audience: 'hj-local',
    appId,
    organizationId,
    issuedAt: now - 1,
    expiresAt: now + 180,
    grantId: randomUUID(),
    jobId: f.generation.jobId,
    inquiryRef: 'inquiry-r4',
    parkingId: 'synthetic-parking-001',
    productCode: null,
    allowCommon: true,
    channel: 'ADMIN',
    permissions: [permission],
    ...claims,
  });
  return token;
}
async function introspect(req, res) {
  let raw = '';
  for await (const chunk of req) raw += chunk;
  if (
    req.method !== 'POST' ||
    req.url !== '/introspect' ||
    req.headers.authorization !== 'Bearer ' + serviceKey ||
    outage
  ) {
    res.writeHead(503).end();
    return;
  }
  const input = JSON.parse(raw);
  assert.equal(input.contractVersion, 'amano-scope-v1');
  res.setHeader('Content-Type', 'application/json');
  res.end(
    JSON.stringify(
      grants.get(input.token) ?? {
        contractVersion: 'amano-scope-v1',
        active: false,
      },
    ),
  );
}
const issuer = tls ? createSecureServer(tls, introspect) : createServer(introspect);
async function listen(server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return 'http://127.0.0.1:' + server.address().port;
}
async function close(server) {
  await new Promise((resolve) => {
    server.close(resolve);
    server.closeAllConnections();
  });
}
const issuerOrigin = (await listen(issuer)).replace(/^http:/, tls ? 'https:' : 'http:');
function account(orgId = organizationId) {
  const id = randomUUID();
  return {
    id,
    organizationId: orgId,
    consoleToken: secret(),
    faqToken: secret(),
    create: grant(id, 'generation:create', { organizationId: orgId }),
    read: grant(id, 'operations:read', { organizationId: orgId }),
    search: grant(id, 'policies:search', { organizationId: orgId }),
  };
}
async function start(account) {
  const child = fork(new URL('./server.mjs', import.meta.url), [], {
    env: {
      ...process.env,
      NODE_ENV: 'test',
      APPKEY_JWT_SECRET: signingKey,
      AMANO_SCOPE_ENABLED: 'true',
      AMANO_SCOPE_APP_ID: account.id,
      ...((faq || inquiry) && faqGrant(account)),
      ...(inquiry && { ...account.inquiryEnv, AMANO_INQUIRY_FIXTURE: 'true' }),
      AMANO_TEST_FAQ_INDEX: String(account.faqIndex ?? 0),
      AMANO_SCOPE_ORGANIZATION_ID: account.organizationId ?? organizationId,
      AMANO_SCOPE_ISSUER: 'amano-local',
      AMANO_SCOPE_AUDIENCE: 'hj-local',
      AMANO_SCOPE_INTROSPECTION_KEY: serviceKey,
      AMANO_SCOPE_INTROSPECTION_URL: issuerOrigin + '/introspect',
      AMANO_POLICY_FIXTURE_PATH: 'fixtures/amano/policy-revisions.json',
      AMANO_POLICY_SOURCE: policyDb || consoleMode ? 'database' : 'fixture',
      ADMIN_API_KEY: managementKeys.admin,
      KNOWLEDGE_OPERATOR_API_KEY: managementKeys.operator,
      AMANO_SYNTHETIC_GENERATION_ENABLED: 'true',
      AMANO_SYNTHETIC_MODEL_FIXTURE_PATH: 'fixtures/amano/synthetic-model.json',
      AMANO_CONSOLE_GENERATION_ENABLED: String(consoleMode),
      AMANO_TEST_CONSOLE_TOKEN: account.consoleToken,
      AMANO_LOCAL_REAL_MODEL: String(liveConsole),
      ...(consoleMode && !liveConsole && {
        BEDROCK_MODEL_ID: 'fixture-model-a',
        CONSOLE_GENERATION_MODEL_IDS: 'fixture-model-b',
        AWS_REQUEST_TIMEOUT_MS: '100',
      }),
    },
  });
  children.add(child);
  await new Promise((resolve, reject) => {
    child.once('exit', (code) => {
      children.delete(child);
      reject(new Error('Fixture process exited ' + code));
    });
    child.on('message', (msg) => {
      if (msg.kind === 'ready') {
        account.origin = msg.origin;
        account.key ??= msg.key;
        resolve();
      }
      if (msg.kind === 'dispatch') {
        const k = account.id + ':' + msg.id;
        dispatches.set(k, (dispatches.get(k) ?? 0) + 1);
      }
    });
  });
  account.child = child;
}
async function kill(account) {
  const done = once(account.child, 'exit');
  account.child.kill();
  await done;
}
const generations = '/v1/amano/generations',
  operations = '/v1/amano/operations/';
function send(a, method, path, token, id, body, origin = a.origin) {
  const headers = {
    'X-App-Key': a.key,
    Authorization: 'Bearer ' + token,
    'X-Request-Id': id,
    'Content-Type': 'application/json',
  };
  return fetch(origin + path, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(7000),
  });
}
async function check(res, status, body, headers) {
  assert.equal(res.status, status, JSON.stringify(body));
  for (const [key, value] of Object.entries(headers))
    assert.equal(res.headers.get(key), value, key);
  assert.deepEqual(await res.json(), body);
}
async function exchange(a, e, token, body) {
  const { request: q, response: s } = e;
  const result = await send(
    a,
    q.method,
    q.path,
    token,
    q.headers['X-Request-Id'],
    body ?? q.body ?? f[q.bodyRef],
  );
  await check(result, s.status, s.body ?? f[s.bodyRef], s.headers);
}
async function error(a, method, path, token, status, code, body) {
  const id = randomUUID();
  await check(
    await send(a, method, path, token, id, body),
    status,
    { contractVersion: 's1-synthetic-r4', requestId: id, code },
    { 'X-Request-Id': id },
  );
}
async function ledger(a, op) {
  const result = await db.query(
    `SELECT o."jobId",o."operationId",o.executions AS generations,
    count(s."operationKey")::int AS settlements,max(s."totalTokens") AS "totalTokens"
    FROM amano_operation o LEFT JOIN amano_settlement s ON s."operationKey"=o.id
    WHERE o."appId"=$1 AND o."operationId"=$2 GROUP BY o.id`,
    [a.id, op],
  );
  return result.rows[0];
}
async function waitStatus(a, id, status) {
  for (let n = 0; n < 100; n++) {
    const { rows } = await db.query(
      'SELECT status FROM amano_operation WHERE "appId"=$1 AND "operationId"=$2',
      [a.id, id],
    );
    if (rows[0]?.status === status) return;
    await delay(25);
  }
  assert.fail('Expected durable ' + status + ' for ' + id);
}
async function assertLedger(a, entry) {
  assert.deepEqual(await ledger(a, entry.operationId), entry);
  assert.equal(
    dispatches.get(a.id + ':' + entry.operationId) ?? 0,
    entry.generations,
  );
}
async function lost(a, trace) {
  // The proxy observes HJ's complete 202, then closes its downstream socket without forwarding any bytes.
  let observe, fail;
  const observed = new Promise((resolve, reject) => {
    observe = resolve;
    fail = reject;
  });
  const proxy = createServer(async (req, res) => {
    try {
      let raw = '';
      for await (const chunk of req) raw += chunk;
      const upstream = await fetch(a.origin + req.url, {
        method: req.method,
        headers: {
          'Content-Type': 'application/json',
          'X-App-Key': req.headers['x-app-key'],
          Authorization: req.headers.authorization,
          'X-Request-Id': req.headers['x-request-id'],
        },
        body: raw,
      });
      await check(
        upstream,
        trace.httpStatus,
        f[trace.serverBody],
        trace.headers,
      );
      observe();
    } catch (e) {
      fail(e);
    } finally {
      res.destroy();
    }
  });
  const origin = await listen(proxy);
  try {
    await Promise.all([
      assert.rejects(
        send(
          a,
          'POST',
          generations,
          a.create,
          trace.requestId,
          f.generation,
          origin,
        ),
      ),
      observed,
    ]);
  } finally {
    await close(proxy);
  }
}
async function run() {
  await db.connect();
  if(inquiry){
    const {verifyInquiry}=await import('./inquiry.mjs');
    return verifyInquiry({db,account,start,kill,grant,managementKeys});
  }
  if (faq) {
    const { verifyFaq } = await import('./faq.mjs');
    return verifyFaq({ db, account, start, kill, grant, managementKeys, signingKey, liveConsole });
  }
  if (liveConsole) {
    const { verifyLiveConsole } = await import('./live-console.mjs');
    return verifyLiveConsole({ db, account, start, grant, send, error, managementKeys });
  }
  if (consoleMode) {
    const { verifyConsoleGeneration } = await import('./console-generation.mjs');
    return verifyConsoleGeneration({
      db, account, start, kill, grant, send, error, waitStatus, assertLedger,
      dispatches, listen, close, managementKeys,
    });
  }
  if (policyDb) {
    const { verifyPolicyLedger } = await import('../amano-policy/replay.mjs');
    const { verifySelectedRefund } = await import('./selected-refund.mjs');
    return verifyPolicyLedger({
      db,
      account,
      start,
      kill,
      grant,
      send,
      managementKeys,
      organizationId,
      verifySelectedOrder: (a) =>
        verifySelectedRefund(a, { grant, send, waitStatus, assertLedger }),
    });
  }
  const a = account(),
    b = account();
  await start(a);
  await start(b);
  const [first, ...replays] = f.recoveryTrace;
  const main = f.generation.operationId,
    zero = f.zeroGeneration.operationId;
  await lost(a, first);
  a.child.send({ release: main });
  await waitStatus(a, main, 'COMPLETED');
  await assertLedger(a, f.ledgerExpectations[0]);
  // Start a new OS process with the original signing key, app key and DB.
  const oldPid = a.child.pid;
  await kill(a);
  await start(a);
  assert.notEqual(a.child.pid, oldPid);
  for (const step of replays) {
    const token = step.caller
      ? grant(a.id, 'operations:read', { parkingId: 'other-parking' })
      : step.action === 'lookup'
        ? a.read
        : a.create;
    const body =
      step.action === 'submit'
        ? { ...f[step.input], ...step.replace }
        : undefined;
    await check(
      await send(
        a,
        step.request.method,
        step.request.path,
        token,
        step.requestId,
        body,
      ),
      step.httpStatus,
      f[step.outcome],
      step.headers,
    );
    await assertLedger(a, f.ledgerExpectations[0]);
  }
  await exchange(a, f.submissionExchanges[2], a.create);
  await waitStatus(a, zero, 'COMPLETED');
  await exchange(a, f.submissionExchanges[3], a.create);
  await assertLedger(a, f.ledgerExpectations[1]);
  console.log(
    'recoveryTrace 5/5 across process restart; actual dispatches and DB settlements:',
    JSON.stringify(f.ledgerExpectations),
  );

  // A second registered app isolates the first-submission scenario with the same published operation IDs.
  await error(b, 'GET', operations + main, b.read, 404, 'OPERATION_NOT_FOUND');
  await exchange(b, f.submissionExchanges[0], b.create);
  await exchange(b, f.submissionExchanges[1], b.create);
  const duplicates = await Promise.all(
    Array.from({ length: 10 }, async () => {
      const id = randomUUID();
      await check(
        await send(b, 'POST', generations, b.create, id, f.generation),
        202,
        f.running,
        { 'X-Request-Id': id, Location: operations + main },
      );
    }),
  );
  assert.equal(duplicates.length, 10);
  b.child.send({ release: main });
  await waitStatus(b, main, 'COMPLETED');
  await exchange(b, f.submissionExchanges[2], b.create);
  await waitStatus(b, zero, 'COMPLETED');
  await exchange(b, f.submissionExchanges[3], b.create);
  for (const expected of f.ledgerExpectations) await assertLedger(b, expected);
  console.log(
    'submissionExchanges 4/4; 10 concurrent replays, unchanged model/settlement counts',
  );

  const race = { ...f.generation, operationId: 'concurrent-first' };
  const results = await Promise.all(
    Array.from({ length: 12 }, () =>
      send(a, 'POST', generations, a.create, randomUUID(), race),
    ),
  );
  for (const res of results) {
    assert.ok([200, 202].includes(res.status));
    await res.json();
  }
  await waitStatus(a, race.operationId, 'COMPLETED');
  await assertLedger(a, {
    ...f.ledgerExpectations[0],
    operationId: race.operationId,
  });
  const compareId = randomUUID();
  await check(
    await send(
      a,
      'POST',
      '/v1/amano/policies/search',
      a.search,
      compareId,
      f.compare,
    ),
    200,
    f.compareResult,
    { 'X-Request-Id': compareId },
  );
  for (const scenario of ['provider-failed', 'outcome-unknown'])
    await exchange(a, f.faults[scenario], a.create);
  const held = {
    ...f.generation,
    operationId: f.held.operationId,
    policyRefs: [
      { ...f.generation.policyRefs[0], contentHash: '0'.repeat(64) },
    ],
  };
  await error(a, 'POST', generations, a.create, 422, 'NO_EVIDENCE', held);
  for (const row of f.lookupExchanges) await exchange(a, row, a.read);
  for (const scenario of ['provider-failed', 'outcome-unknown']) {
    const e = f.faults[scenario];
    await error(
      a,
      'POST',
      generations,
      a.create,
      e.response.status,
      e.response.body.code,
      e.request.body,
    );
    const entry = await ledger(a, e.request.body.operationId);
    assert.equal(entry.settlements, 0);
    assert.equal(entry.generations, 1);
  }
  console.log(
    'lookupExchanges 4/4 including search, original failure ID, UNKNOWN/null and HELD',
  );
  for (const claims of [
    { jobId: 'other-job' },
    { parkingId: 'other-parking' },
    { productCode: 'other-product' },
  ])
    await error(
      a,
      'GET',
      operations + main,
      grant(a.id, 'operations:read', claims),
      404,
      'OPERATION_NOT_FOUND',
    );
  await error(a, 'GET', operations + main, a.create, 403, 'SCOPE_DENIED');
  await error(
    a,
    'POST',
    generations,
    a.read,
    403,
    'SCOPE_DENIED',
    f.generation,
  );
  await error(
    a,
    'POST',
    generations,
    grant(a.id, 'generation:create', { jobId: 'other-job' }),
    403,
    'SCOPE_DENIED',
    f.generation,
  );
  for (const [method, path, permission, body] of [
    ['GET', operations + main, 'operations:read'],
    ['POST', generations, 'generation:create', f.generation],
  ]) {
    const revoked = grant(a.id, permission);
    grants.delete(revoked);
    await error(a, method, path, revoked, 401, 'UNAUTHENTICATED', body);
    await error(
      a,
      method,
      path,
      grant(a.id, permission, { expiresAt: 1 }),
      401,
      'UNAUTHENTICATED',
      body,
    );
  }
  outage = true;
  await exchange(a, f.faults['scope-outage'], a.create);
  await exchange(a, f.faults['scope-read'], a.read);
  outage = false;
  for (const id of [
    'invented-refund',
    'foreign-fact',
    'foreign-source',
    'wrong-unknown',
  ]) {
    const res = await send(a, 'POST', generations, a.create, randomUUID(), {
      ...f.generation,
      operationId: id,
    });
    assert.equal(res.status, 202);
    await res.json();
    await waitStatus(a, id, 'HELD');
    const get = await send(a, 'GET', operations + id, a.read, randomUUID());
    assert.equal(get.status, 200);
    const state = await get.json();
    assert.equal(state.status, 'HELD');
    assert.equal(state.reason, 'CONFLICTING_EVIDENCE');
    assert.ok(!Object.hasOwn(state, 'result'));
    await assertLedger(a, { ...f.ledgerExpectations[0], operationId: id });
  }
  for (const mutate of [
    (t) => {
      t.evidence[1].targetRef = 'other-order';
    },
    (t) => {
      t.verifiedFacts[2].evidenceId = t.evidence[0].evidenceId;
    },
    (t) => {
      t.verifiedFacts[2].value = true;
    },
    (t) => {
      t.evidence[1].evidenceId = t.evidence[0].evidenceId;
    },
    (t) => {
      t.unknownFacts[2].evidenceId = 'missing';
    },
  ]) {
    const body = structuredClone(f.generation);
    body.operationId = randomUUID();
    mutate(body.tradeFacts);
    await error(a, 'POST', generations, a.create, 400, 'INVALID_INPUT', body);
    assert.equal(await ledger(a, body.operationId), undefined);
  }
  const crash = { ...f.generation, operationId: 'crash-in-flight' };
  const pending = await send(
    a,
    'POST',
    generations,
    a.create,
    randomUUID(),
    crash,
  );
  assert.equal(pending.status, 202);
  await pending.json();
  await kill(a);
  await start(a);
  // Wait for the persisted deadline across an actual process restart.
  const {
    rows: [{ deadlineEpochMs }],
  } = await db.query(
    'SELECT "deadlineEpochMs" FROM amano_operation WHERE "appId"=$1 AND "operationId"=$2',
    [a.id, crash.operationId],
  );
  await delay(Math.max(0, Number(deadlineEpochMs) - Date.now()) + 50);
  const afterCrash = await send(
    a,
    'GET',
    operations + crash.operationId,
    a.read,
    randomUUID(),
  );
  assert.equal((await afterCrash.json()).status, 'UNKNOWN');
  await error(a, 'POST', generations, a.create, 504, 'OUTCOME_UNKNOWN', crash);
  assert.equal(dispatches.get(a.id + ':' + crash.operationId), 1);
  assert.equal((await ledger(a, crash.operationId)).settlements, 0);
  console.log(
    'PASS: fresh concurrent submissions, grant/scope failures, evidence binding, invalid model sentences and in-flight crash recovery',
  );
}
try {
  await run();
} finally {
  await Promise.all(
    [...children].map(async (child) => {
      const done = once(child, 'exit');
      child.kill();
      await done;
    }),
  );
  await close(issuer);
  await db.end();
}
