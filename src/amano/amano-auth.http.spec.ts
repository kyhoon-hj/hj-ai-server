import { type INestApplication, ValidationPipe } from '@nestjs/common';
import { ConfigModule, ConfigService } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import { type Prisma } from '@prisma/client';
import type { Server } from 'node:http';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtemp, readFile, unlink, rmdir, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import request from 'supertest';
import { AwsMetricsInterceptor } from '../common/http/aws-metrics.interceptor';
import type { Policy } from './amano-policy-fixture';
import { AppInfoModule } from '../app-info/app-info.module';
import { AppInfoService } from '../app-info/app-info.service';
import { StructuredHttpExceptionFilter } from '../common/http/structured-http-exception.filter';
import { KnowledgeController } from '../knowledge/knowledge.controller';
import { KnowledgeService } from '../knowledge/knowledge.service';
import { PrismaService } from '../prisma/prisma.service';
import { SecurityModule } from '../security/security.module';
import { AmanoAuthModule } from './amano-auth.module';
import { AMANO_SCOPE_VERSION } from './amano-scope.contract';

const route = '/v1/amano/auth/verify';
const introspectionUrl =
  'https://amano.test/internal/hj-ai/scope-grants/introspect';
const appId = '2aba2ca9-a243-4c27-9b2e-ab42b0f27f51';
const otherId = '08cbe581-2cef-4d3b-a842-d9e66b588d3b';
const organizationId = '3bb96780-581e-48f3-83ac-8e6c7e087605';
const registryPath = resolve(
  __dirname,
  '../../fixtures/amano/policy-revisions.json',
);
const config = {
  AMANO_SCOPE_ENABLED: 'true',
  AMANO_SCOPE_APP_ID: appId,
  AMANO_SCOPE_ORGANIZATION_ID: organizationId,
  AMANO_SCOPE_ISSUER: 'amano-dev',
  AMANO_SCOPE_AUDIENCE: 'hj-ai-amano-dev',
  AMANO_SCOPE_INTROSPECTION_URL: introspectionUrl,
  AMANO_SCOPE_INTROSPECTION_KEY: randomBytes(32).toString('base64url'),
  APPKEY_JWT_SECRET: randomBytes(32).toString('hex'),
  AMANO_POLICY_FIXTURE_PATH: registryPath,
  NODE_ENV: 'test',
};
const token = randomBytes(32).toString('base64url');
const input = { jobId: 'job-1', permission: 'policies:search' };

function claims(overrides: Record<string, unknown> = {}) {
  const now = Math.floor(Date.now() / 1000);
  return {
    active: true,
    contractVersion: AMANO_SCOPE_VERSION,
    issuer: config.AMANO_SCOPE_ISSUER,
    audience: config.AMANO_SCOPE_AUDIENCE,
    appId,
    organizationId,
    issuedAt: now - 1,
    expiresAt: now + 180,
    grantId: 'grant-1',
    jobId: input.jobId,
    inquiryRef: 'inquiry-1',
    parkingId: 'parking-1',
    productCode: null,
    allowCommon: true,
    channel: 'ADMIN',
    permissions: ['policies:search'],
    ...overrides,
  };
}

describe('AMANO server scope verification HTTP', () => {
  let app: INestApplication;
  let key: string;
  let otherKey: string;
  let fetchIssuer: jest.SpiedFunction<typeof fetch>;
  const findFirst = jest.fn<unknown, [{ where: Prisma.AppInfoWhereInput }]>();
  const findOwnership = jest.fn();
  const listKnowledgeFiles = jest.fn().mockResolvedValue([]);

  const server = () => request(app.getHttpServer() as Server);
  const verify = (appKey = key, grant = token) =>
    server()
      .post(route)
      .set('X-App-Key', appKey)
      .set('Authorization', 'Bearer ' + grant);

  it.each(['faq-decisions', 'inquiry-decisions', 'inquiry-drafts'])(
    'keeps %s closed in production even with forwarded TLS',
    async (path) => {
      const original = { ...config };
      const flags = {
        AMANO_FAQ_ENABLED: 'true',
        AMANO_FAQ_MODEL_ID: 'pilot',
        AMANO_INTENT_ENABLED: 'true',
        AMANO_INTENT_MODEL_ID: 'pilot',
        AMANO_ASSIST_ENABLED: 'true',
        AMANO_ASSIST_MODEL_ID: 'pilot',
      };
      Object.assign(config, flags, {
        NODE_ENV: 'production',
        AMANO_SCOPE_ENABLED: 'false',
      });
      const post = () =>
        server()
          .post('/v1/amano/' + path)
          .set('X-Forwarded-Proto', 'https');
      try {
        await post().expect(404);
        config.AMANO_SCOPE_ENABLED = 'true';
        await post().expect(404);
      } finally {
        for (const name of Object.keys(flags))
          Reflect.deleteProperty(config, name);
        Object.assign(config, original);
      }
    },
  );

  beforeAll(async () => {
    const testModule = await Test.createTestingModule({
      imports: [
        ConfigModule.forRoot({ isGlobal: true, ignoreEnvFile: true }),
        SecurityModule,
        AppInfoModule,
        AmanoAuthModule,
      ],
      controllers: [KnowledgeController],
      providers: [
        { provide: KnowledgeService, useValue: { listKnowledgeFiles } },
      ],
    })
      .overrideProvider(ConfigService)
      .useValue(new ConfigService(config))
      .overrideProvider(PrismaService)
      .useValue({
        appInfo: { findFirst, update: jest.fn().mockResolvedValue(undefined) },
        consoleAppOwnership: { findUnique: findOwnership },
      })
      .compile();

    const apps = testModule.get(AppInfoService);
    const dedicated = apps.createAppKeyMaterial({
      id: appId,
      appname: 'AMANO',
      appcode: 'AMANO',
    });
    const other = apps.createAppKeyMaterial({
      id: otherId,
      appname: 'Other',
      appcode: 'OTHER',
    });
    key = dedicated.appkey;
    otherKey = other.appkey;
    const rows = [
      {
        id: appId,
        appcode: 'AMANO',
        appkeyHash: dedicated.appkeyHash,
        appkeyExpiresAt: dedicated.expiresAt,
        status: 'active',
      },
      {
        id: otherId,
        appcode: 'OTHER',
        appkeyHash: other.appkeyHash,
        appkeyExpiresAt: other.expiresAt,
        status: 'active',
      },
    ];
    findFirst.mockImplementation(
      ({ where }) =>
        rows.find((row) =>
          where.OR?.some(
            (condition) => condition.appkeyHash === row.appkeyHash,
          ),
        ) ?? null,
    );

    app = testModule.createNestApplication();
    app.useGlobalInterceptors(new AwsMetricsInterceptor());
    app.useGlobalFilters(new StructuredHttpExceptionFilter());
    app.useGlobalPipes(
      new ValidationPipe({
        transform: true,
        whitelist: true,
        forbidNonWhitelisted: true,
      }),
    );
    await app.init();
  });

  beforeEach(() => {
    config.AMANO_SCOPE_ENABLED = 'true';
    findOwnership.mockReset().mockResolvedValue({
      organizationId,
      organization: { status: 'ACTIVE' },
    });
    listKnowledgeFiles.mockClear();
    fetchIssuer = jest
      .spyOn(globalThis, 'fetch')
      .mockImplementation(() => Promise.resolve(Response.json(claims())));
  });

  afterEach(() => fetchIssuer.mockRestore());
  afterAll(async () => {
    await app?.close();
  });

  it('accepts the bound app, grant, job and permission via the fixed issuer endpoint', async () => {
    const response = await verify().send(input).expect(204);
    expect(response.text).toBe('');
    expect(response.headers['cache-control']).toBe('no-store');
    expect(fetchIssuer).toHaveBeenCalledTimes(1);
    const [url, options] = fetchIssuer.mock.calls[0];
    expect(url).toBe(introspectionUrl);
    expect(options?.method).toBe('POST');
    expect(new Headers(options?.headers).get('authorization')).toBe(
      'Bearer ' + config.AMANO_SCOPE_INTROSPECTION_KEY,
    );
    expect(options?.body).toBe(
      JSON.stringify({ contractVersion: AMANO_SCOPE_VERSION, token }),
    );
    expect(options?.redirect).toBe('error');
    expect(options?.cache).toBe('no-store');
    expect(options?.signal).toBeInstanceOf(AbortSignal);
    expect(findOwnership).toHaveBeenCalledWith(
      expect.objectContaining({ where: { appInfoId: appId } }),
    );
  });

  it('rejects a missing key or grant, malformed grant and alternate key header before contacting the issuer', async () => {
    await server()
      .post(route)
      .set('Authorization', 'Bearer ' + token)
      .send(input)
      .expect(401);
    await server().post(route).set('X-App-Key', key).send(input).expect(401);
    await verify(key, 'invalid').send(input).expect(401);
    await verify().set('appkey', otherKey).send(input).expect(401);
    // Superagent sends header arrays, although its type only declares Cookie arrays.
    await verify()
      .set('X-App-Key', [key, otherKey] as unknown as string)
      .send(input)
      .expect(401);
    expect(fetchIssuer).not.toHaveBeenCalled();
  });

  it('rejects a tampered key and a valid other-app key and keeps the dedicated key out of general RAG', async () => {
    await verify('0' + key)
      .send(input)
      .expect(401);
    await verify(otherKey).send(input).expect(401);
    await server().get('/knowledge/files').set('X-App-Key', key).expect(401);
    expect(listKnowledgeFiles).not.toHaveBeenCalled();
    await server()
      .get('/knowledge/files')
      .set('X-App-Key', otherKey)
      .expect(200, []);
    expect(listKnowledgeFiles).toHaveBeenCalledWith('OTHER', {
      includeArchived: false,
    });
    expect(fetchIssuer).not.toHaveBeenCalled();
  });

  it('rechecks app-key revocation before calling the issuer', async () => {
    await verify().send(input).expect(204);
    findFirst.mockReturnValueOnce(null);
    await verify().send(input).expect(401);
    expect(fetchIssuer).toHaveBeenCalledTimes(1);
  });

  it('hides the route by default and maintains key isolation when disabled', async () => {
    config.AMANO_SCOPE_ENABLED = 'false';
    await verify().send(input).expect(404);
    await server().get('/knowledge/files').set('X-App-Key', key).expect(401);
    expect(fetchIssuer).not.toHaveBeenCalled();
  });

  it.each([
    null,
    { organizationId: otherId, organization: { status: 'ACTIVE' } },
    { organizationId, organization: { status: 'SUSPENDED' } },
  ])('denies missing, moved, or inactive ownership (%j)', async (ownership) => {
    findOwnership.mockResolvedValue(ownership);
    await verify().send(input).expect(403);
    expect(fetchIssuer).not.toHaveBeenCalled();
  });

  it.each([
    { issuer: 'other-issuer' },
    { audience: 'production-only' },
    { appId: otherId },
    { organizationId: otherId },
    { expiresAt: 1 },
    { issuedAt: Number.MAX_SAFE_INTEGER, expiresAt: Number.MAX_SAFE_INTEGER },
    { issuedAt: 1 },
  ])('rejects mismatched or expired grants (%j)', async (override) => {
    fetchIssuer.mockResolvedValueOnce(Response.json(claims(override)));
    await verify().send(input).expect(401);
  });

  it('introspects again on the next request and denies a revoked grant', async () => {
    await verify().send(input).expect(204);
    fetchIssuer.mockResolvedValueOnce(
      Response.json({ contractVersion: AMANO_SCOPE_VERSION, active: false }),
    );
    await verify().send(input).expect(401);
    expect(fetchIssuer).toHaveBeenCalledTimes(2);
  });

  it('conceals another job, checks permission and forbids body scope/override values', async () => {
    await verify()
      .send({ ...input, jobId: 'other-job' })
      .expect(404);
    await verify()
      .send({ ...input, permission: 'generation:create' })
      .expect(403);
    await verify()
      .send({ ...input, parkingId: 'other-parking' })
      .expect(400);
    await verify()
      .send({
        ...input,
        modelId: 'other-model',
        system: 'other-prompt',
        strict: 'false',
      })
      .expect(400);
  });

  it.each([
    () => Response.json(claims({ permissions: ['forged-permission'] })),
    () =>
      Response.json(
        claims({ permissions: ['policies:search', 'policies:search'] }),
      ),
    () => Response.json(claims({ allowCommon: 'false' })),
    () => Response.json(claims({ productCode: '' })),
    () => Response.json(claims({ channel: 'PUBLIC' })),
    () => Response.json(claims({ contractVersion: 'other-version' })),
    () => Response.json({ error: 'private details' }, { status: 401 }),
    () => Response.json({}, { status: 503 }),
    () => Response.json({ oversized: 'x'.repeat(8192) }),
    () => new Response('unexpected issuer error'),
  ])(
    'fails closed when the issuer or its response is invalid',
    async (issuerResponse) => {
      fetchIssuer.mockResolvedValueOnce(issuerResponse());
      const response = await verify().send(input).expect(503);
      expect(response.body).toMatchObject({ code: 'AMANO_SCOPE_UNAVAILABLE' });
      expect(response.text).not.toContain('private details');
      expect(response.text).not.toContain(token);
    },
  );

  it('fails closed when the issuer times out', async () => {
    fetchIssuer.mockImplementationOnce(
      (_url, options) =>
        new Promise((_resolve, reject) =>
          options?.signal?.addEventListener(
            'abort',
            () => reject(new Error('aborted')),
            { once: true },
          ),
        ),
    );
    await verify().send(input).expect(503);
  });

  describe('approved r4 policy exchanges', () => {
    type Ref = {
      policyId: string;
      revisionId: string;
      sourceId: string;
      contentHash: string;
    };
    type Query = {
      contractVersion: string;
      jobId: string;
      operationId: string;
      question: string;
      selection: object;
    };
    const examples = jest.requireActual<{
      search: Query;
      explicit: Query;
      compare: Query & {
        selection: {
          before: Pick<Ref, 'policyId' | 'revisionId'>;
          after: Pick<Ref, 'policyId' | 'revisionId'>;
        };
      };
      matches: object;
      explicitResult: object;
      compareResult: { result: { before: Ref; after: Ref } };
      h05: { policy: { policyRefs: Ref[] } };
      h05Valid: object;
      scopeSearch: {
        request: { headers: Record<string, string>; body: Query };
        response: { status: number; body: object };
      };
    }>('../../fixtures/amano/search-r4-exchanges.json');
    const path = '/v1/amano/policies/search';
    let attempt: string;
    const post = (url = path) =>
      server()
        .post(url)
        .set('X-App-Key', key)
        .set('Authorization', 'Bearer ' + token);
    const search = (body: object) =>
      post().set('X-Request-Id', attempt).send(body);
    const expectedError = (code: string) => ({
      contractVersion: 's1-synthetic-r4',
      requestId: attempt,
      code,
    });
    const scope = (overrides: Record<string, unknown> = {}) =>
      fetchIssuer.mockImplementation(() =>
        Promise.resolve(
          Response.json(
            claims({
              jobId: examples.search.jobId,
              parkingId: 'synthetic-parking-001',
              ...overrides,
            }),
          ),
        ),
      );

    beforeEach(() => {
      attempt = randomUUID();
      config.AMANO_POLICY_FIXTURE_PATH = registryPath;
      scope();
    });

    it.each([
      ['CURRENT', examples.search, examples.matches],
      ['EXPLICIT_REVISION', examples.explicit, examples.explicitResult],
      ['COMPARE', examples.compare, examples.compareResult],
    ] as const)(
      'returns the complete approved %s exchange',
      async (_name, body, expected) => {
        await search(body)
          .expect('X-Request-Id', attempt)
          .expect('Cache-Control', 'no-store')
          .expect(200, expected);
      },
    );

    it.each([
      ['2026-10-31T14:59:59.999Z', 'before'],
      ['2026-11-01T00:00:00+09:00', 'after'],
    ] as const)('selects the scoped revision AS_OF %s', async (asOf, side) => {
      await search({
        ...examples.search,
        selection: { mode: 'AS_OF', asOf },
      }).expect(200, {
        ...examples.matches,
        result: { policyRefs: [examples.compareResult.result[side]] },
      });
    });

    it('returns an explicitly requested historical revision', async () => {
      await search({
        ...examples.explicit,
        selection: {
          mode: 'EXPLICIT_REVISION',
          ...examples.compare.selection.before,
        },
      }).expect(200, {
        ...examples.explicitResult,
        result: { policyRefs: [examples.compareResult.result.before] },
      });
    });

    it.each([
      { ...examples.search, parkingId: 'other' },
      { ...examples.search, productCode: 'other' },
      { ...examples.search, contractVersion: '0.1.0-draft' },
      { ...examples.search, question: '' },
      {
        ...examples.search,
        selection: { mode: 'CURRENT', asOf: '2026-11-24' },
      },
      {
        ...examples.search,
        selection: { mode: 'AS_OF', asOf: '2026-02-30T10:00:00Z' },
      },
      {
        ...examples.explicit,
        selection: { mode: 'EXPLICIT_REVISION', revisionId: 'payment-r1' },
      },
      {
        ...examples.compare,
        selection: {
          mode: 'COMPARE',
          before: examples.compare.selection.after,
          after: examples.compare.selection.before,
        },
      },
      {
        ...examples.compare,
        selection: {
          mode: 'COMPARE',
          before: examples.compare.selection.before,
          after: examples.compare.selection.before,
        },
      },
      {
        ...examples.compare,
        selection: {
          mode: 'COMPARE',
          before: examples.compare.selection.before,
          after: {
            ...examples.compare.selection.after,
            policyId: 'other-policy',
          },
        },
      },
    ])('rejects invalid r4 input %#', async (body) => {
      await search(body)
        .expect('X-Request-Id', attempt)
        .expect(400, expectedError('INVALID_INPUT'));
    });

    it('rejects malformed JSON and missing attempt IDs', async () => {
      await post()
        .set('X-Request-Id', attempt)
        .type('json')
        .send('{')
        .expect(400, expectedError('INVALID_INPUT'));
      const res = await post().send(examples.search).expect(400);
      expect(res.headers['x-request-id']).toEqual(expect.any(String));
      expect(res.body).toEqual({
        ...expectedError('INVALID_INPUT'),
        requestId: res.headers['x-request-id'],
      });
    });

    it.each([
      [{ jobId: 'other-job' }, 403, 'SCOPE_DENIED'],
      [{ permissions: ['policies:revalidate'] }, 403, 'SCOPE_DENIED'],
      [{ appId: otherId }, 401, 'UNAUTHENTICATED'],
      [{ organizationId: otherId }, 401, 'UNAUTHENTICATED'],
      [{ expiresAt: 1 }, 401, 'UNAUTHENTICATED'],
      [{ parkingId: 'other-parking' }, 422, 'NO_EVIDENCE'],
    ] as const)(
      'enforces grant binding %j',
      async (overrides, status, code) => {
        scope(overrides);
        await search(examples.compare)
          .expect('X-Request-Id', attempt)
          .expect(status, expectedError(code));
      },
    );

    it('rechecks revocation on a successful request repeated with the same operation', async () => {
      await search(examples.search).expect(200, examples.matches);
      fetchIssuer.mockResolvedValueOnce(
        Response.json({ contractVersion: AMANO_SCOPE_VERSION, active: false }),
      );
      await search(examples.search).expect(
        401,
        expectedError('UNAUTHENTICATED'),
      );
    });

    it('returns the approved introspection outage exchange', async () => {
      fetchIssuer.mockRejectedValueOnce(new Error('introspection offline'));
      const exchange = examples.scopeSearch;
      await post()
        .set(exchange.request.headers)
        .send(exchange.request.body)
        .expect('X-Request-Id', exchange.request.headers['X-Request-Id'])
        .expect(exchange.response.status, exchange.response.body);
    });

    it.each([
      { ...examples.search, question: '대상 없음' },
      {
        ...examples.explicit,
        selection: {
          mode: 'EXPLICIT_REVISION',
          policyId: 'synthetic-policy-001',
          revisionId: 'payment-r2',
        },
      },
      {
        ...examples.explicit,
        selection: {
          mode: 'EXPLICIT_REVISION',
          policyId: 'synthetic-payment-policy',
          revisionId: 'missing',
        },
      },
      {
        ...examples.compare,
        selection: {
          ...examples.compare.selection,
          after: { ...examples.compare.selection.after, revisionId: 'missing' },
        },
      },
    ])('hides missing or mismatched evidence %#', async (body) => {
      await search(body).expect(422, expectedError('NO_EVIDENCE'));
    });

    it('isolates product-specific evidence and rejects overlapping or withdrawn revisions', async () => {
      const directory = await mkdtemp(resolve(__dirname, '../../.amano-http-'));
      const fixture = join(directory, 'policies.json');
      const data = JSON.parse(await readFile(registryPath, 'utf8')) as {
        policies: Policy[];
      };
      const policy = data.policies.find(
        (p) => p.policyId === examples.compare.selection.before.policyId,
      )!;
      policy.productCode = 'product-a';
      // Revision IDs are unique only within their own policy lineage.
      const other = structuredClone(policy);
      other.policyId = 'other-payment-policy';
      other.searchTerms = ['별도'];
      for (const revision of other.revisions) {
        revision.content = '다른 정책 원문';
        revision.sourceId = 'other-section';
      }
      data.policies.unshift(other);
      try {
        await writeFile(fixture, JSON.stringify(data));
        config.AMANO_POLICY_FIXTURE_PATH = fixture;
        scope({ productCode: 'product-a' });
        await search(examples.explicit).expect(200, examples.explicitResult);
        await search(examples.compare).expect(200, examples.compareResult);
        scope({ productCode: 'product-b' });
        await search(examples.compare).expect(
          422,
          expectedError('NO_EVIDENCE'),
        );
        scope();
        await search(examples.explicit).expect(
          422,
          expectedError('NO_EVIDENCE'),
        );
        scope({ productCode: 'product-a' });
        policy.revisions[0].effectiveTo = null;
        await writeFile(fixture, JSON.stringify(data));
        await search(examples.search).expect(
          422,
          expectedError('CONFLICTING_EVIDENCE'),
        );
        await search(examples.compare).expect(
          422,
          expectedError('CONFLICTING_EVIDENCE'),
        );
        policy.revisions[0].status = 'WITHDRAWN';
        await writeFile(fixture, JSON.stringify(data));
        await search(examples.compare).expect(
          422,
          expectedError('NO_EVIDENCE'),
        );
      } finally {
        config.AMANO_POLICY_FIXTURE_PATH = registryPath;
        await unlink(fixture);
        await rmdir(directory);
      }
    });

    it('preserves the version and H05 draft evidence and response fields', async () => {
      scope({ permissions: ['policies:search', 'policies:revalidate'] });
      const ref = examples.h05.policy.policyRefs[0];
      const version = await server()
        .get('/v1/amano/policies/' + ref.policyId + '/version')
        .query({ asOf: '2026-11-01T00:00:00+09:00' })
        .set('X-App-Key', key)
        .set('Authorization', 'Bearer ' + token)
        .expect(200);
      expect(version.body).toMatchObject({
        contractVersion: '0.1.0-draft',
        synthetic: true,
        evidence: { ref },
      });
      const h05 = '/v1/amano/policies/revalidate';
      const valid = await post(h05).send(examples.h05).expect(200);
      const validBody = valid.body as { requestId: string; checkedAt: string };
      expect(validBody.requestId).toMatch(/^[0-9a-f-]{36}$/);
      expect(new Date(validBody.checkedAt).toISOString()).toBe(
        validBody.checkedAt,
      );
      expect(validBody).toEqual({
        ...examples.h05Valid,
        requestId: validBody.requestId,
        checkedAt: validBody.checkedAt,
      });
      const stale = await post(h05)
        .send({
          ...examples.h05,
          policy: {
            ...examples.h05.policy,
            policyRefs: [{ ...ref, contentHash: '0'.repeat(64) }],
          },
        })
        .expect(200);
      expect(stale.body).toMatchObject({
        status: 'INVALID',
        reason: 'POLICY_CHANGED',
      });
      scope();
      await post(h05).send(examples.h05).expect(403);
    });
  });
});
