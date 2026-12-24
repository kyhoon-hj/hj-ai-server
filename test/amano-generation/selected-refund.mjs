import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';

const fixture = async (name) =>
  JSON.parse(
    await readFile(new URL('../../fixtures/amano/' + name, import.meta.url)),
  );

export async function verifySelectedRefund(
  a,
  { grant, send, waitStatus, assertLedger },
) {
  const { selected003, partial001, holdCases } = await fixture(
    'selected-order-refund.proposed.json',
  );
  const approved = await fixture(partial001.approvedFixture);
  const search = (await fixture('search-r4-exchanges.json')).search;
  const { jobId, operationId } = selected003.request;

  async function call(method, path, permission, job, body) {
    const attempt = randomUUID();
    const token = grant(a.id, permission, {
      jobId: job,
      inquiryRef: 'inquiry-' + job,
    });
    const res = await send(a, method, path, token, attempt, body);
    assert.equal(res.headers.get('x-request-id'), attempt);
    return {
      status: res.status,
      data: await res.json(),
      location: res.headers.get('location'),
      attempt,
    };
  }
  const found = await call(
    'POST',
    '/v1/amano/policies/search',
    'policies:search',
    jobId,
    { ...search, jobId, operationId: randomUUID() },
  );
  assert.equal(found.status, 200);
  assert.deepEqual(
    found.data.result.policyRefs,
    selected003.request.policyRefs,
  );
  const policyRefs = found.data.result.policyRefs;

  async function verify(input, terminal) {
    const { jobId, operationId, contractVersion } = input;
    const location = '/v1/amano/operations/' + operationId;
    const post = () =>
      call('POST', '/v1/amano/generations', 'generation:create', jobId, input);
    const get = () => call('GET', location, 'operations:read', jobId);
    const called = terminal.usage.status === 'CONFIRMED';
    const completed = terminal.status === 'COMPLETED';
    function checkHeld(res) {
      assert.equal(res.status, 422);
      assert.deepEqual(res.data, {
        contractVersion,
        requestId: res.attempt,
        code: terminal.reason,
      });
    }
    const first = await post();
    if (called) {
      assert.equal(first.status, 202, JSON.stringify(first.data));
      assert.equal(first.location, location);
      assert.deepEqual(first.data, {
        ...selected003.accepted,
        operationId,
        jobId,
      });
    } else checkHeld(first);
    await waitStatus(a, operationId, terminal.status);
    const expectedLedger = {
      jobId,
      operationId,
      generations: called ? 1 : 0,
      settlements: called ? 1 : 0,
      totalTokens: called ? 27 : null,
    };
    await assertLedger(a, expectedLedger);
    for (let n = 0; n < 2; n++) {
      const lookup = await get();
      assert.equal(lookup.status, 200);
      assert.deepEqual(lookup.data, terminal);
      const replay = await post();
      if (completed) {
        assert.equal(replay.status, 200);
        assert.deepEqual(replay.data, terminal);
      } else checkHeld(replay);
    }
    await assertLedger(a, expectedLedger);
  }
  const selected = { ...selected003.request, policyRefs };
  await verify(selected, selected003.completed);

  // The next selection has an opaque new reference and a different verified amount.
  const newTarget = randomUUID();
  const replaceTarget = (obj) =>
    JSON.parse(
      JSON.stringify(obj).replaceAll(
        selected.tradeFacts.target.reference,
        newTarget,
      ),
    );
  const other = replaceTarget(selected);
  other.operationId = randomUUID();
  other.tradeFacts.verifiedFacts.find((f) => f.kind === 'REFUND_AMOUNT').value =
    3500;
  other.tradeFacts.verifiedFacts.find((f) => f.kind === 'REFUND_STATUS').value =
    'PARTIAL';
  const otherResult = replaceTarget(selected003.completed);
  otherResult.operationId = other.operationId;
  otherResult.result.sentences[1].text =
    '시험 주문에서 확인된 환불액은 3500원입니다.';
  await verify(other, otherResult);

  const partial = {
    ...approved[partial001.requestRef],
    policyRefs,
    operationId: 'partial-001-current-r3',
  };
  const partialResult = structuredClone(approved[partial001.completedRef]);
  partialResult.operationId = partial.operationId;
  for (const sentence of partialResult.result.sentences)
    sentence.sourceIds = [policyRefs[0].sourceId];
  await verify(partial, partialResult);

  for (const hold of holdCases) {
    const input = structuredClone(
      hold.operationId === 'selected-unverified-zero' ? partial : selected,
    );
    input.operationId = hold.operationId;
    if (hold.reason === 'NO_EVIDENCE') {
      input.tradeFacts.verifiedFacts = input.tradeFacts.verifiedFacts.filter(
        (f) => f.kind !== 'REFUND_AMOUNT',
      );
    }
    await verify(input, {
      contractVersion: input.contractVersion,
      kind: 'GENERATION',
      jobId: input.jobId,
      operationId: hold.operationId,
      status: hold.status,
      reason: hold.reason,
      usage: hold.usage,
    });
  }
  for (const invalid of [
    { currency: 'USD' },
    { value: null },
    { evidenceId: 'other-order:P03:refund' },
  ]) {
    const bad = structuredClone(selected);
    bad.operationId = randomUUID();
    Object.assign(
      bad.tradeFacts.verifiedFacts.find((f) => f.kind === 'REFUND_AMOUNT'),
      invalid,
    );
    const res = await call(
      'POST',
      '/v1/amano/generations',
      'generation:create',
      jobId,
      bad,
    );
    assert.equal(res.status, 400);
    assert.deepEqual(res.data, {
      contractVersion: bad.contractVersion,
      requestId: res.attempt,
      code: 'INVALID_INPUT',
    });
    const get = await call(
      'GET',
      '/v1/amano/operations/' + bad.operationId,
      'operations:read',
      jobId,
    );
    assert.equal(get.status, 404);
    assert.equal(get.data.code, 'OPERATION_NOT_FOUND');
  }
  console.log(
    'Selected-order HTTP + DB: ' +
      operationId +
      ', dynamic reference/nonzero refund, partial 001, 3 invalid inputs, ' +
      holdCases.length +
      ' holds; repeated GET/POST added 0 executions and 0 settlements: PASS',
  );
}
