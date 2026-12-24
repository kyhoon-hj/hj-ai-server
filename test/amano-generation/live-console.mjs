import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { consoleFixture } from './console-generation.mjs';

export async function verifyLiveConsole(h) {
  const { db, account, start, send, error } = h;
  const { app, content, create, input, monthly, read, seed, settings, sourceId } =
    await consoleFixture(h, true);
  const configured = process.env.BEDROCK_MODEL_ID;
  assert.ok(configured && process.env.AMANO_LOCAL_EVIDENCE_PATH);
  const a = account(randomUUID());
  await start(a);
  assert.match(a.origin, /^https:\/\/127\.0\.0\.1:/);
  await seed(a);
  await settings(a, [configured]);
  await app(a, { defaultModelId: configured, monthlyRequestLimit: 1, monthlyTokenLimit: 10_000 });
  const saved = await app(a);
  assert.equal(saved.defaultModelId, configured);
  assert.equal(saved.monthlyRequestLimit, 1);
  assert.equal(saved.monthlyTokenLimit, 10_000);

  const body = input('live-selected-order-003', undefined, false);
  const generations = '/v1/amano/generations';
  const operation = '/v1/amano/operations/' + body.operationId;
  const post = await send(a, 'POST', generations, create(a, body), randomUUID(), body);
  assert.equal(post.status, 202, await post.text());
  assert.equal(post.headers.get('location'), operation);
  let result;
  for (let attempt = 0; attempt < 100; attempt++) {
    const res = await send(a, 'GET', operation, read(a, body), randomUUID());
    assert.equal(res.status, 200);
    result = await res.json();
    if (result.status !== 'RUNNING') break;
    await delay(500);
  }
  const later = { ...body, operationId: 'live-monthly-quota' };
  await error(a, 'POST', generations, create(a, later), 429, 'RATE_LIMITED', later);
  const replay = await send(a, 'POST', generations, create(a, body), randomUUID(), body);
  const replayBody = await replay.json();
  const usage = await monthly(a);
  const { rows: [execution] } = await db.query(
    `SELECT o.id, o.executions, o.status, s."totalTokens" AS settled,
            l.totaltokens, l.model_id, l.request_id, r.state,
            count(*) OVER ()::int AS "logCount"
       FROM amano_operation o
       JOIN console_usage_reservation r ON r.id=o.id
       JOIN bedrock_search_log l ON l.request_id=o.id::text AND l.id=r.usage_log_id
       LEFT JOIN amano_settlement s ON s."operationKey"=o.id
      WHERE o."appId"=$1 AND o."operationId"=$2`,
    [a.id, body.operationId],
  );
  const { rows: [{ count: rejectedAdmissions }] } = await db.query(
    'SELECT count(*)::int AS count FROM amano_operation WHERE "appId"=$1 AND "operationId"=$2',
    [a.id, later.operationId],
  );
  const evidence = {
    appId: a.id,
    organizationId: a.organizationId,
    testedOrigin: a.origin,
    settings: { model: saved.defaultModelId, monthlyRequestLimit: 1, monthlyTokenLimit: 10_000 },
    operation: result,
    execution,
    monthly: usage.apps[0],
    rejectedAdmissions,
    replayStatus: replay.status,
  };
  await writeFile(process.env.AMANO_LOCAL_EVIDENCE_PATH, JSON.stringify(evidence, null, 2) + '\n', { flag: 'wx' });
  assert.equal(result.status, 'COMPLETED', JSON.stringify({ status: result.status, error: result.error, usage: result.usage }));
  assert.equal(replay.status, 200);
  assert.deepEqual(replayBody, result);
  assert.equal(result.result.modelVersion, configured);
  assert.equal(result.result.promptVersion, 'amano-evidence-selection-v1');
  const facts = body.tradeFacts.verifiedFacts;
  for (const [kind, text] of [['PAYMENT_AMOUNT', '9500원'], ['REFUND_AMOUNT', '0원']]) {
    const fact = facts.find((item) => item.kind === kind);
    const sentence = result.result.sentences.find((item) => item.factIds.includes(fact.factId));
    assert.ok(sentence?.text.endsWith(text + '.'));
  }
  assert.ok(result.result.sentences.some((sentence) =>
    sentence.text === content && sentence.sourceIds.includes(sourceId)));
  assert.equal(execution.executions, 1);
  assert.equal(execution.logCount, 1);
  assert.equal(execution.request_id, execution.id);
  assert.equal(execution.model_id, configured);
  assert.equal(execution.state, 'SETTLED');
  assert.equal(execution.settled, result.usage.totalTokens);
  assert.equal(execution.totaltokens, result.usage.totalTokens);
  assert.equal(usage.apps[0].requests.used, 1);
  assert.equal(usage.apps[0].tokens.used, result.usage.totalTokens);
  assert.equal(rejectedAdmissions, 0);
  console.log(`PASS: local HTTPS and actual Bedrock; app ${a.id}, organization ${a.organizationId}, ${result.usage.totalTokens} tokens, one execution, one Console charge, next submission HTTP 429`);
}
