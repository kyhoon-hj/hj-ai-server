import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';

const sample = async (name) =>
  JSON.parse(await readFile(new URL('../../fixtures/amano/' + name, import.meta.url)));
const generations = '/v1/amano/generations';
const operations = '/v1/amano/operations/';

export async function consoleFixture({ grant, managementKeys }, useApprovedClause = false) {
  const { selected003 } = await sample('selected-order-refund.proposed.json');
  const { generation: partial } = await sample('generation-r4-exchanges.json');
  const { policies } = await sample('policy-revisions.json');
  const { policyId, parkingId, searchTerms, revisions } = policies.find(
    (p) => p.policyId === selected003.request.policyRefs[0].policyId,
  );
  const ref = useApprovedClause ? partial.policyRefs[0] : selected003.request.policyRefs[0];
  const { revisionId, sourceId, sourceLocation, effectiveFrom, effectiveTo, contentHash } = ref;
  const content = useApprovedClause
    ? revisions.find((revision) => revision.revisionId === revisionId).content
    : '정정된 합성 결제 정책';
  assert.equal(createHash('sha256').update(content).digest('hex'), contentHash);

  async function consoleRequest(client, path, body, status = 200) {
    const response = await fetch(client.origin + '/console-api/v1' + path, {
      method: body === undefined ? 'GET' : 'PATCH',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer ' + client.consoleToken,
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const data = await response.json();
    assert.equal(response.status, status, JSON.stringify(data));
    return data;
  }
  const settings = (client, modelIds) => consoleRequest(client, '/model-settings', { modelIds });
  const app = (client, patch) => consoleRequest(client, '/apps/' + client.id, patch);
  const monthly = (client) => consoleRequest(client, '/usage/monthly');
  async function policyWrite(client, path, body, approver = false) {
    const response = await fetch(client.origin + '/admin/amano/apps/' + client.id + '/policies' + path, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Admin-Key': approver ? managementKeys.admin : managementKeys.operator,
      },
      body: JSON.stringify(body),
    });
    const data = await response.json();
    assert.equal(response.status, approver ? 200 : 201, JSON.stringify(data));
    return data;
  }
  async function seed(client) {
    await policyWrite(client, '', { policyId, parkingId, productCode: null, searchTerms, synthetic: true });
    await policyWrite(client, '/' + policyId + '/revisions', {
      revisionId, sourceId, sourceLocation, effectiveFrom, effectiveTo,
      previousRevisionId: null, changeReason: 'AMANO 13 isolated test', source: { content },
    });
    await policyWrite(client, '/' + policyId + '/revisions/' + revisionId + '/approve', {}, true);
  }
  const input = (id, base = selected003.request, tag = true) => ({
    ...structuredClone(base),
    contractVersion: 's1-console-generation-r1',
    policyRefs: [structuredClone(ref)],
    operationId: id,
    question: tag ? base.question + ' [fixture:' + id + ']' : base.question,
  });
  const token = (client, body, permission) => grant(client.id, permission, {
    organizationId: client.organizationId, jobId: body.jobId, inquiryRef: 'inquiry-' + body.jobId,
  });
  const create = (client, body) => token(client, body, 'generation:create');
  const read = (client, body) => token(client, body, 'operations:read');
  return { app, consoleRequest, content, create, input, monthly, partial, policyId,
    policyWrite, read, revisionId, seed, settings, sourceId };
}

export async function verifyConsoleGeneration(h) {
  const { db, account, start, kill, send, error, waitStatus, assertLedger,
    dispatches, listen, close } = h;
  const { app, consoleRequest, content, create, input, monthly, partial, policyId,
    policyWrite, read, revisionId, seed, settings, sourceId } = await consoleFixture(h);
  const a = account(randomUUID());
  const b = account(randomUUID());
  await start(a);
  await start(b);
  await seed(a);
  await seed(b);
  const submit = (client, body, origin) =>
    send(client, 'POST', generations, create(client, body), randomUUID(), body, origin);
  async function lookup(client, body, expected, status = 200) {
    const response = await send(client, 'GET', operations + body.operationId, read(client, body), randomUUID());
    assert.equal(response.status, status);
    const data = await response.json();
    if (status === 200) {
      assert.equal(data.operationId, body.operationId);
      assert.equal(data.contractVersion, body.contractVersion);
      assert.equal(data.status, expected);
      assert.equal(Object.hasOwn(data, 'result'), expected === 'COMPLETED');
    }
    return data;
  }
  async function matchingUsage(client, body, count, tokens, state, model) {
    await assertLedger(client, {
      jobId: body.jobId, operationId: body.operationId, generations: count,
      settlements: tokens === null ? 0 : 1, totalTokens: tokens,
    });
    const { rows } = await db.query(
      `SELECT r.state, r.organization_id, r.actual_tokens,
              r.reserved_requests, r.reserved_tokens, r.usage_log_source,
              l.request_id, l.id AS log_id, l.appcode, l.totaltokens,
              l.endpoint, l.model_id, l.searchword
         FROM amano_operation o JOIN console_usage_reservation r ON r.id=o.id
         JOIN bedrock_search_log l ON l.request_id=o.id::text AND l.id=r.usage_log_id
        WHERE o."appId"=$1 AND o."operationId"=$2`,
      [client.id, body.operationId],
    );
    assert.equal(rows.length, count);
    if (count) {
      const [item] = rows;
      assert.equal(item.organization_id, client.organizationId);
      assert.equal(item.appcode, client.id);
      assert.equal(item.state, state);
      assert.equal(item.totaltokens, tokens);
      assert.equal(item.actual_tokens, tokens);
      assert.equal(item.reserved_requests, 0);
      assert.equal(item.reserved_tokens > 0, state === 'UNCERTAIN');
      assert.equal(item.usage_log_source, 'bedrock');
      assert.equal(item.endpoint, '/v1/amano/generations');
      assert.equal(item.model_id, model);
      assert.equal(item.searchword, '[CONTENT_OMITTED]');
    }
  }
  async function verify(client, body, expected, model = 'fixture-model-b') {
    const accepted = await submit(client, body);
    assert.equal(accepted.status, 202, await accepted.text());
    await waitStatus(client, body.operationId, expected);
    const terminal = await lookup(client, body, expected);
    const measured = expected === 'COMPLETED' || expected === 'HELD';
    assert.deepEqual(terminal.usage,
      measured ? { status: 'CONFIRMED', totalTokens: 27 } : { status: 'UNKNOWN', totalTokens: null });
    await matchingUsage(client, body, 1, measured ? 27 : null, measured ? 'SETTLED' : 'UNCERTAIN', model);
    return terminal;
  }
  async function deny(client, body, status, code) {
    await error(client, 'POST', generations, create(client, body), status, code, body);
    assert.equal(dispatches.get(client.id + ':' + body.operationId) ?? 0, 0);
    assert.equal((await db.query(
      'SELECT count(*)::int AS count FROM amano_operation WHERE "appId"=$1 AND "operationId"=$2',
      [client.id, body.operationId],
    )).rows[0].count, 0);
  }
  const example = input('real-success');
  const monetaryFacts = example.tradeFacts.verifiedFacts.filter(
    ({ kind }) => ['PAYMENT_AMOUNT', 'REFUND_AMOUNT'].includes(kind),
  );
  for (const client of [a, b]) {
    await settings(client, ['fixture-model-b']);
    await deny(client, input('real-default-disallowed'), 400, 'INVALID_INPUT');
    await settings(client, ['fixture-model-a', 'fixture-model-b']);
    const { result: fallback } = await verify(client, input('real-fallback'), 'COMPLETED', 'fixture-model-a');
    assert.equal(fallback.modelVersion, 'fixture-model-a');
    await app(client, { defaultModelId: 'fixture-model-b', monthlyRequestLimit: 2, monthlyTokenLimit: 10_000 });
    const { result } = await verify(client, example, 'COMPLETED');
    assert.deepEqual(result, {
      modelVersion: 'fixture-model-b',
      promptVersion: 'amano-evidence-selection-v1',
      sentences: [
        ...monetaryFacts.map(({ factId, kind, value }) => ({
          text: `확인된 ${kind === 'PAYMENT_AMOUNT' ? '결제액' : '환불액'}: ${value}원.`,
          factIds: [factId], unknownIds: [], sourceIds: [],
        })),
        { text: content, factIds: [], unknownIds: [], sourceIds: [sourceId] },
      ],
    });
    const usage = await monthly(client);
    assert.deepEqual(usage.apps.map(({ id }) => id), [client.id]);
    assert.equal(usage.apps[0].requests.used, 2);
    assert.equal(usage.apps[0].tokens.used, 54);
    await deny(client, input('real-request-limit'), 429, 'RATE_LIMITED');
    await app(client, { monthlyRequestLimit: null, monthlyTokenLimit: 300 });
    await deny(client, input('real-estimate-limit'), 429, 'RATE_LIMITED');
    await app(client, { monthlyTokenLimit: 10_000 });
    await db.query('UPDATE console_organization SET monthly_request_limit=2 WHERE id=$1', [client.organizationId]);
    await deny(client, input('real-org-limit'), 429, 'RATE_LIMITED');
    await db.query('UPDATE console_organization SET monthly_request_limit=NULL, monthly_token_limit=300 WHERE id=$1', [client.organizationId]);
    await deny(client, input('real-org-token-limit'), 429, 'RATE_LIMITED');
    await db.query('UPDATE console_organization SET monthly_token_limit=NULL WHERE id=$1', [client.organizationId]);
  }
  await consoleRequest(b, '/apps/' + a.id, { defaultModelId: 'fixture-model-a' }, 404);
  await settings(a, ['fixture-model-a']);
  assert.deepEqual((await consoleRequest(b, '/model-settings')).allowedModelIds, ['fixture-model-a', 'fixture-model-b']);
  await deny(a, input('real-allowlist'), 400, 'INVALID_INPUT');
  await verify(b, input('real-allowlist'), 'COMPLETED');
  await settings(a, ['fixture-model-b']);
  const different = input('real-isolation');
  await verify(a, different, 'COMPLETED');
  await lookup(b, different, undefined, 404);
  await error(a, 'GET', operations + different.operationId, read(b, different), 401, 'UNAUTHENTICATED');
  await error(a, 'POST', generations, create(b, different), 401, 'UNAUTHENTICATED', different);
  console.log('PASS: two trial organizations, Console settings and aggregates, quota admission, and isolation');

  const missingRefund = input('real-partial', partial);
  const unknown = missingRefund.tradeFacts.unknownFacts.find(({ kind }) => kind === 'REFUND_AMOUNT');
  const { result } = await verify(a, missingRefund, 'COMPLETED');
  assert.deepEqual(result.sentences[1].unknownIds, [unknown.unknownId]);
  assert.deepEqual(result.sentences[1].factIds, []);
  assert.doesNotMatch(result.sentences[1].text, /0원/);
  for (const id of ['real-foreign-fact', 'real-foreign-source', 'real-omit', 'real-invent'])
    await verify(a, input(id), 'HELD');
  const stale = input('real-stale');
  stale.policyRefs[0].contentHash = '0'.repeat(64);
  await error(a, 'POST', generations, create(a, stale), 422, 'NO_EVIDENCE', stale);
  await lookup(a, stale, 'HELD');
  await matchingUsage(a, stale, 0, null);
  await verify(a, input('real-rejected'), 'FAILED');
  await verify(a, input('real-unknown'), 'UNKNOWN');
  await verify(a, input('real-unmeasured'), 'UNKNOWN');
  const withdrawal = input('real-withdraw');
  assert.equal((await submit(b, withdrawal)).status, 202);
  await policyWrite(b, '/' + policyId + '/revisions/' + revisionId + '/withdraw', {
    reason: 'isolated in-flight withdrawal',
  }, true);
  b.child.send({ release: withdrawal.operationId });
  await waitStatus(b, withdrawal.operationId, 'HELD');
  await lookup(b, withdrawal, 'HELD');
  await matchingUsage(b, withdrawal, 1, 27, 'SETTLED', 'fixture-model-b');
  console.log('PASS: 003 verified payment/refund, unknown refund, corrupted citations, withdrawal, provider rejection and unknown usage');

  const lost = input('real-loss');
  const proxy = createServer(async (_req, res) => {
    try {
      const upstream = await submit(a, lost);
      assert.equal(upstream.status, 202);
      assert.equal(upstream.headers.get('location'), operations + lost.operationId);
      await upstream.json();
      res.destroy();
    } catch (failure) {
      res.writeHead(502).end(String(failure));
    }
  });
  const origin = await listen(proxy);
  try {
    await assert.rejects(submit(a, lost, origin));
  } finally {
    await close(proxy);
  }
  const running = await Promise.all(Array.from({ length: 8 }, () => submit(a, lost)));
  for (const response of running) {
    assert.equal(response.status, 202);
    assert.equal((await response.json()).status, 'RUNNING');
  }
  a.child.send({ release: lost.operationId });
  await waitStatus(a, lost.operationId, 'COMPLETED');
  await kill(a);
  await start(a);
  const recovered = await lookup(a, lost, 'COMPLETED');
  const replay = await submit(a, lost);
  assert.equal(replay.status, 200);
  assert.deepEqual(await replay.json(), recovered);
  await matchingUsage(a, lost, 1, 27, 'SETTLED', 'fixture-model-b');

  const fresh = input('real-concurrent-first');
  const concurrent = await Promise.all(Array.from({ length: 8 }, () => submit(a, fresh)));
  for (const response of concurrent) {
    assert.ok([200, 202].includes(response.status));
    const accepted = await response.json();
    assert.equal(accepted.operationId, fresh.operationId);
  }
  await waitStatus(a, fresh.operationId, 'COMPLETED');
  await matchingUsage(a, fresh, 1, 27, 'SETTLED', 'fixture-model-b');

  const crash = input('real-crash');
  assert.equal((await submit(a, crash)).status, 202);
  await kill(a);
  await start(a);
  const { rows: [{ deadlineEpochMs }] } = await db.query(
    'SELECT "deadlineEpochMs" FROM amano_operation WHERE "appId"=$1 AND "operationId"=$2',
    [a.id, crash.operationId],
  );
  await delay(Math.max(0, Number(deadlineEpochMs) - Date.now()) + 25);
  const afterCrash = await lookup(a, crash, 'UNKNOWN');
  assert.deepEqual(afterCrash.usage, { status: 'UNKNOWN', totalTokens: null });
  await error(a, 'POST', generations, create(a, crash), 504, 'OUTCOME_UNKNOWN', crash);
  await matchingUsage(a, crash, 1, null, 'UNCERTAIN', null);
  console.log('PASS: lost 202, 8 concurrent replays, restart recovery, and process crash with one Console event per operation');
}
