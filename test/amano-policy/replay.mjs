import assert from 'node:assert/strict';
import { randomUUID, createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
const sample = async (name) =>
  JSON.parse(
    await readFile(new URL('../../fixtures/amano/' + name, import.meta.url)),
  );
const sha = (v) => createHash('sha256').update(v).digest('hex');

export async function verifyPolicyLedger({
  db,
  account,
  start,
  kill,
  grant,
  send,
  managementKeys,
  organizationId,
  verifySelectedOrder,
}) {
  const cases = await sample('search-r4-exchanges.json');
  const policy = (await sample('policy-revisions.json')).policies.find(
    (p) => p.policyId === cases.compare.selection.before.policyId,
  );
  const [r1, r2] = policy.revisions;
  const a = account(),
    operator = managementKeys.operator,
    admin = managementKeys.admin;
  await start(a);
  const h05Token = grant(a.id, 'policies:revalidate');
  const searchPath = '/v1/amano/policies/search',
    h05Path = '/v1/amano/policies/revalidate';
  const base = '/admin/amano/apps/' + a.id + '/policies';
  async function manage(
    path,
    body,
    key = operator,
    status = 201,
    client = a,
    target = base,
  ) {
    const res = await fetch(client.origin + target + path, {
      method: body === undefined ? 'GET' : 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Admin-Key': key },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const data = await res.json();
    assert.equal(
      res.status,
      status,
      JSON.stringify({ path, status, res: res.status, message: data.message }),
    );
    return data;
  }
  async function search(
    body,
    expected,
    status = 200,
    token = a.search,
    client = a,
  ) {
    const attempt = randomUUID(),
      res = await send(client, 'POST', searchPath, token, attempt, body);
    assert.equal(res.status, status);
    assert.equal(res.headers.get('x-request-id'), attempt);
    const data = await res.json();
    if (status === 200) assert.deepEqual(data, expected);
    else
      assert.deepEqual(data, {
        contractVersion: cases.search.contractVersion,
        requestId: attempt,
        code: expected,
      });
  }
  async function revalidate(ref, expected, token = h05Token, status = 200) {
    const { policyId, revisionId, sourceId, contentHash } = ref;
    const res = await send(a, 'POST', h05Path, token, randomUUID(), {
      contractVersion: '0.1.0-draft',
      operationId: randomUUID(),
      policy: {
        selection: { mode: 'CURRENT' },
        policyRefs: [{ policyId, revisionId, sourceId, contentHash }],
      },
    });
    assert.equal(res.status, status);
    if (status === 200) {
      const data = await res.json();
      assert.deepEqual(Object.keys(data).sort(), [
        'checkedAt',
        'contractVersion',
        'reason',
        'requestId',
        'status',
      ]);
      assert.equal(data.contractVersion, '0.1.0-draft');
      assert.equal(data.status, expected ? 'INVALID' : 'VALID');
      assert.equal(data.reason, expected);
    }
  }
  const doc = (
    policyId,
    parkingId = policy.parkingId,
    productCode = null,
    terms = policy.searchTerms,
  ) => ({
    policyId,
    parkingId,
    productCode,
    searchTerms: terms,
    synthetic: true,
  });
  const draft = (r, previousRevisionId, source = { content: r.content }) => ({
    revisionId: r.revisionId,
    previousRevisionId,
    sourceId: r.sourceId,
    sourceLocation: r.sourceLocation,
    effectiveFrom: r.effectiveFrom,
    effectiveTo: r.effectiveTo,
    changeReason: '합성 개정 등록',
    source,
  });
  const path = '/' + policy.policyId + '/revisions';
  async function indexed(r) {
    const fileId = randomUUID(),
      chunkId = randomUUID(),
      bytes = Buffer.from('# 합성 원본\n' + r.content + '\n');
    await db.query(
      `INSERT INTO knowledge_file(id,appcode,bucket,key,original_name,mimetype,size,checksum,status,business_status,updated_at) VALUES
      ($1,$2,'s2-test',$3,'policy.md','text/markdown',$4,$5,'indexed','PUBLISHED',now())`,
      [fileId, a.id, r.revisionId, bytes.length, sha(bytes)],
    );
    await db.query(
      `INSERT INTO knowledge_chunk(id,file_id,appcode,chunk_no,content,content_hash,index_provenance)
      VALUES($1,$2,$3,0,$4,$5,$6)`,
      [
        chunkId,
        fileId,
        a.id,
        r.content,
        sha(r.content),
        { generation: 's2-g1' },
      ],
    );
    return { fileId, chunkId, originalBase64: bytes.toString('base64') };
  }
  const source1 = await indexed(r1),
    source2 = await indexed(r2);
  await search(cases.search, 'NO_EVIDENCE', 422);
  await manage('', doc(policy.policyId), 'invalid-key', 401);
  await manage('', doc(policy.policyId));
  await manage('', doc(policy.policyId), operator, 409);
  await manage(
    path,
    draft(r1, null, {
      ...source1,
      originalBase64: Buffer.from('wrong').toString('base64'),
    }),
    operator,
    409,
  );
  await manage(path, draft(r1, null, source1));
  await manage(path, draft(r2, r1.revisionId, source2));
  await search(cases.explicit, 'NO_EVIDENCE', 422);
  await manage(path + '/' + r1.revisionId + '/approve', {}, operator, 403);
  await manage(path + '/' + r1.revisionId + '/approve', {}, admin, 200);
  await manage(path + '/' + r2.revisionId + '/approve', {}, admin, 200);
  await search(cases.search, cases.matches);
  await search(cases.explicit, cases.explicitResult);
  await search(cases.compare, cases.compareResult);
  for (const [asOf, expectedRef] of [
    ['2026-10-31T14:59:59.999Z', cases.compareResult.result.before],
    ['2026-11-01T00:00:00+09:00', cases.compareResult.result.after],
  ]) {
    const operationId = randomUUID();
    await search(
      { ...cases.search, operationId, selection: { mode: 'AS_OF', asOf } },
      { ...cases.matches, operationId, result: { policyRefs: [expectedRef] } },
    );
  }
  const after = cases.compareResult.result.after;
  await revalidate(after, null);
  await revalidate(cases.compareResult.result.before, 'POLICY_CHANGED');
  // Reproduce the indexer's delete/insert generation change and then remove the mutable source.
  await db.query('BEGIN');
  await db.query('DELETE FROM knowledge_chunk WHERE id=$1', [source1.chunkId]);
  await db.query(
    'INSERT INTO knowledge_chunk(id,file_id,appcode,chunk_no,content) VALUES ($1,$2,$3,0,$4)',
    [randomUUID(), source1.fileId, a.id, 'reindexed'],
  );
  await db.query('COMMIT');
  const detail = () =>
    manage(path + '/' + r1.revisionId, undefined, operator, 200);
  let old = await detail();
  assert.equal(old.content, r1.content);
  assert.equal(old.originalBase64, source1.originalBase64);
  assert.equal(old.knowledgeSource.chunkId, source1.chunkId);
  assert.deepEqual(old.knowledgeSource.indexProvenance, {
    generation: 's2-g1',
  });
  await db.query('DELETE FROM knowledge_file WHERE id=$1', [source1.fileId]);
  await assert.rejects(
    db.query('UPDATE amano_policy_revision SET content=$1 WHERE id=$2', [
      'overwrite',
      old.id,
    ]),
    /new policy revision/,
  );
  const beforeRestart = await manage(path, undefined, operator, 200);
  const oldPid = a.child.pid;
  await kill(a);
  await start(a);
  assert.notEqual(a.child.pid, oldPid);
  assert.deepEqual(await detail(), old);
  assert.deepEqual(await manage(path, undefined, operator, 200), beforeRestart);
  await search(cases.compare, cases.compareResult);
  console.log(
    'DB registry: approved CURRENT, EXPLICIT_REVISION, COMPARE and both AS_OF boundaries; original bytes, extracted text, SHA and history survive reindex/delete/process restart: PASS',
  );

  // Same search terms in other parking/product/organization must not add matches.
  for (const [id, parking, product] of [
    ['other-lot', 'another-lot', null],
    ['product-policy', policy.parkingId, 'product-a'],
  ]) {
    await manage('', doc(id, parking, product));
    const d = '/' + id + '/revisions';
    await manage(
      d,
      draft(r2, null, { content: '다른 적용 범위' }),
      operator,
      409,
    );
    await manage(
      d,
      draft({ ...r2, sourceId: id + '-source' }, null, {
        content: '다른 적용 범위',
      }),
    );
    await manage(d + '/' + r2.revisionId + '/approve', {}, admin, 200);
    await search(
      {
        ...cases.explicit,
        operationId: randomUUID(),
        selection: { ...cases.explicit.selection, policyId: id },
      },
      'NO_EVIDENCE',
      422,
    );
  }
  await search(cases.search, cases.matches);
  await search(
    cases.compare,
    'NO_EVIDENCE',
    422,
    grant(a.id, 'policies:search', { parkingId: 'other' }),
  );
  await revalidate(
    after,
    null,
    grant(a.id, 'policies:revalidate', { parkingId: 'other' }),
    404,
  );
  const b = account();
  b.organizationId = randomUUID();
  await start(b);
  await manage('', doc('not-owned'), admin, 404, b);
  const bBase = '/admin/amano/apps/' + b.id + '/policies';
  await manage('', doc(policy.policyId), operator, 201, b, bBase);
  await manage(path, draft(r2, null, source2), operator, 404, b, bBase);
  await manage(
    path,
    draft(r2, null, { content: '다른 조직 원문' }),
    operator,
    201,
    b,
    bBase,
  );
  await manage(
    path + '/' + r2.revisionId + '/approve',
    {},
    admin,
    200,
    b,
    bBase,
  );
  await search(cases.search, cases.matches);
  // Simulate reassignment of this exact app ID; old organization's history remains isolated.
  await db.query(
    'UPDATE console_app_ownership SET organization_id=$1 WHERE app_info_id=$2',
    [b.organizationId, a.id],
  );
  await manage(path, undefined, operator, 404);
  await kill(a);
  a.organizationId = b.organizationId;
  await start(a);
  await manage(path, undefined, operator, 404);
  await search(
    cases.compare,
    'NO_EVIDENCE',
    422,
    grant(a.id, 'policies:search', { organizationId: b.organizationId }),
  );
  await db.query(
    'UPDATE console_app_ownership SET organization_id=$1 WHERE app_info_id=$2',
    [organizationId, a.id],
  );
  await kill(a);
  a.organizationId = organizationId;
  await start(a);

  const correction = {
    ...r2,
    revisionId: 'payment-r3',
    sourceId: 'payment-r3-section-1',
    effectiveFrom: '2026-11-15T00:00:00+09:00',
    content: '정정된 합성 결제 정책',
  };
  await manage(path, draft(correction, r2.revisionId));
  await manage(path + '/payment-r3/approve', {}, admin, 409);
  await assert.rejects(
    db.query(
      `UPDATE amano_policy_revision SET status='APPROVED',"approvedBy"='test',"approvedAt"=now()
    WHERE "revisionId"='payment-r3' AND "appId"=$1`,
      [a.id],
    ),
    { code: '23P01' },
  );
  assert.equal(
    (await manage(path + '/payment-r3', undefined, operator, 200)).status,
    'DRAFT',
  );
  await manage(
    path + '/payment-r3/approve',
    { closePrevious: true },
    admin,
    200,
  );
  await revalidate(after, 'POLICY_CHANGED');
  const old2 = await manage(
    path + '/' + r2.revisionId,
    undefined,
    operator,
    200,
  );
  assert.equal(old2.effectiveTo, correction.effectiveFrom);
  assert.equal(old2.registeredEffectiveTo, null);
  assert.equal(old2.contentHash, after.contentHash);
  await manage(
    path + '/' + r2.revisionId + '/withdraw',
    { reason: '합성 철회' },
    operator,
    403,
  );
  await manage(
    path + '/' + r2.revisionId + '/withdraw',
    { reason: '합성 철회' },
    admin,
    200,
  );
  await revalidate(after, 'POLICY_WITHDRAWN');
  await search(cases.explicit, 'NO_EVIDENCE', 422);
  await search(cases.compare, 'NO_EVIDENCE', 422);
  await search(cases.search, 'IDEMPOTENCY_CONFLICT', 409);
  const current = await manage(path + '/payment-r3', undefined, operator, 200);
  await revalidate({ ...current, policyId: policy.policyId }, null);
  await verifySelectedOrder(a);

  const future = new Date(Date.now() + 7 * 86400000).toISOString();
  for (const id of ['scheduled-a', 'scheduled-b']) {
    await manage(
      path,
      draft(
        {
          ...r2,
          revisionId: id,
          sourceId: id + '-section',
          effectiveFrom: future,
        },
        'payment-r3',
      ),
    );
  }
  const race = await Promise.all(
    ['scheduled-a', 'scheduled-b'].map((id) =>
      fetch(a.origin + base + path + '/' + id + '/approve', {
        method: 'POST',
        headers: { 'X-Admin-Key': admin, 'Content-Type': 'application/json' },
        body: JSON.stringify({ closePrevious: true }),
      }),
    ),
  );
  assert.deepEqual(race.map((v) => v.status).sort(), [200, 409]);
  for (const res of race) await res.json();
  const history = await manage(path, undefined, operator, 200);
  assert.equal(
    history.revisions.filter((r) => r.phase === 'SCHEDULED').length,
    1,
  );
  const winner = history.revisions.find((r) => r.phase === 'SCHEDULED');
  await search(
    {
      ...cases.explicit,
      operationId: randomUUID(),
      selection: { ...cases.explicit.selection, revisionId: winner.revisionId },
    },
    'NO_EVIDENCE',
    422,
  );
  // Outage while a valid matching fixture and a prior completed operation both exist.
  await db.query(
    'ALTER TABLE amano_policy_document RENAME TO amano_policy_s2_outage',
  );
  try {
    await search(cases.search, 'PROVIDER_FAILURE', 503);
    await revalidate(after, null, h05Token, 503);
  } finally {
    await db.query(
      'ALTER TABLE amano_policy_s2_outage RENAME TO amano_policy_document',
    );
  }
  await revalidate({ ...current, policyId: policy.policyId }, null);
  console.log(
    'Scope and role isolation, duplicate/overlap rejection, one concurrent scheduled successor, H05 VALID/CHANGED/WITHDRAWN and DB outage/recovery without fixture fallback: PASS',
  );
}
