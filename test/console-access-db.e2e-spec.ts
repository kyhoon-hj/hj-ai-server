import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { INestApplication, ValidationPipe } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { ConfigService } from '@nestjs/config';
import { ConsoleWorksAuthService } from '../src/console/security/console-works-auth.service';
import request from 'supertest';
import type { Server } from 'node:http';
import { AppModule } from '../src/app.module';
import { PrismaService } from '../src/prisma/prisma.service';
import { StorageService } from '../src/storage/storage.service';
import { EmbeddingService } from '../src/knowledge/embedding.service';
import { KnowledgeService } from '../src/knowledge/knowledge.service';
import { KnowledgeIndexJobService } from '../src/knowledge/knowledge-index-job.service';
import { AppInfoService } from '../src/app-info/app-info.service';
import {
  CONSOLE_IDENTITY_CONTEXT_RESOLVER,
  type ConsoleIdentityContextResolver,
} from '../src/console/security/console-identity-context.resolver';
import {
  worksCommonAccess,
  type ConsoleIdentityContext,
  type ConsolePermission,
  type ConsoleRequest,
} from '../src/console/security/console-identity-context';
import { DEVELOPMENT_CONSOLE_IDENTITY } from '../src/console/security/console-development-fixture';
import { validateEnvironment } from '../src/config/environment';
import { WORKS_COMMON_VERSION } from '../src/console/security/works-common-client';

const suite =
  process.env.RUN_CONSOLE_ACCESS_DB === 'true' ? describe : describe.skip;

type IdentityName =
  | 'admin-a'
  | 'developer-a'
  | 'writer-a'
  | 'knowledge-a'
  | 'viewer-a'
  | 'admin-b'
  | 'disabled-user'
  | 'disabled-organization'
  | 'removed-membership';

const ADMIN_PERMISSIONS: ConsolePermission[] = [
  'apps:read',
  'apps:write',
  'credentials:read',
  'credentials:rotate',
  'credentials:revoke',
  'usage:read',
  'logs:read',
  'knowledge:read',
  'knowledge:write',
  'members:read',
  'members:manage',
  'billing:read',
  'billing:manage',
  'audit:read',
];

suite('Console M3 organization and permission HTTP contracts', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let server: Server;
  const identities = new Map<IdentityName, ConsoleIdentityContext>();
  let appA: { id: string; appcode: string };
  let appB: { id: string; appcode: string };
  let logBId: string;
  let knowledgeFileAId: string;
  let knowledgeFileBId: string;
  const faqTitle = '개발 검수 FAQ · 게시 공지';
  const faqQuestion =
    '게시 공지의 종료 일시가 비어 있으면 AMANO 화면에 어떻게 표시되나요?';
  const faqAnswer =
    '게시 공지 상세의 ‘게시 종료’ 항목에 ‘미기재’로 표시됩니다.';
  const objects = new Map<string, Buffer>();
  const vector = Array.from({ length: 1024 }, (_, index) =>
    index === 0 ? 1 : 0,
  );

  const resolver: ConsoleIdentityContextResolver = {
    resolve(request: ConsoleRequest) {
      const headers = (
        request as ConsoleRequest & {
          headers?: Record<string, string | string[] | undefined>;
        }
      ).headers;
      const name = headers?.['x-test-console-identity'];
      if (typeof name !== 'string')
        return app.get(ConsoleWorksAuthService).resolve(request);
      return Promise.resolve(
        typeof name === 'string'
          ? (identities.get(name as IdentityName) ?? null)
          : null,
      );
    },
  };

  function as(name: IdentityName) {
    return { 'x-test-console-identity': name };
  }

  beforeAll(async () => {
    const url = new URL(process.env.DATABASE_URL!);
    expect(['localhost', '127.0.0.1', '[::1]']).toContain(url.hostname);
    expect(url.pathname).toMatch(/^\/queue_e2e_[a-f0-9]{32}$/);

    expect(process.env.NODE_ENV).toBe('production');
    expect(process.env.ENABLE_CONSOLE_DEV_IDENTITY).toBe('false');
    expect(() =>
      validateEnvironment({
        ...process.env,
        NODE_ENV: 'production',
        ENABLE_CONSOLE_DEV_IDENTITY: 'true',
      }),
    ).toThrow(
      'ENABLE_CONSOLE_DEV_IDENTITY may only be true when NODE_ENV is development',
    );
    const productionModule = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();
    const productionApp = productionModule.createNestApplication({
      logger: false,
    });
    await productionApp.init();
    const productionPrisma = productionApp.get(PrismaService);
    await request(productionApp.getHttpServer() as Server)
      .get('/console-api/v1/apps')
      .expect(401);
    expect(
      await productionPrisma.consoleIdentity.count({
        where: { id: DEVELOPMENT_CONSOLE_IDENTITY.identityId },
      }),
    ).toBe(0);
    expect(
      await productionPrisma.consoleOrganization.count({
        where: { id: DEVELOPMENT_CONSOLE_IDENTITY.organizationId },
      }),
    ).toBe(0);
    await productionApp.close();

    const module = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(CONSOLE_IDENTITY_CONTEXT_RESOLVER)
      .useValue(resolver)
      .overrideProvider(StorageService)
      .useValue({
        uploadFile: jest.fn(
          async (file: Express.Multer.File, appcode: string) => {
            const key = `${appcode}/${randomUUID()}`;
            objects.set(key, file.buffer ?? (await readFile(file.path)));
            return {
              bucket: 'internal-test-bucket',
              key,
              url: null,
              originalName: file.originalname,
              mimetype: file.mimetype,
              size: file.size,
            };
          },
        ),
        deleteFile: jest.fn().mockResolvedValue(undefined),
        downloadFileBuffer: jest.fn((key: string) =>
          Promise.resolve({
            body: objects.get(key),
            contentType: 'text/plain',
          }),
        ),
      })
      .overrideProvider(EmbeddingService)
      .useValue({
        getDefaultEmbeddingModelId: () => 'fixed-vector',
        createEmbedding: jest.fn().mockResolvedValue(vector),
      })
      .compile();
    app = module.createNestApplication({ logger: false });
    app.get(ConfigService).set('BEDROCK_MODEL_ID', 'test-converse');
    app.useGlobalPipes(
      new ValidationPipe({
        transform: true,
        whitelist: true,
        forbidNonWhitelisted: true,
      }),
    );
    await app.init();
    server = app.getHttpServer() as Server;
    prisma = app.get(PrismaService);

    const now = new Date();
    const organizationA = await prisma.consoleOrganization.create({
      data: {
        worksOrganizationId: randomUUID(),
        displayName: 'M3 Organization A',
        lastSyncedAt: now,
        monthlyRequestLimit: 100,
        monthlyTokenLimit: 10_000,
      },
    });
    const organizationB = await prisma.consoleOrganization.create({
      data: {
        worksOrganizationId: randomUUID(),
        displayName: 'M3 Organization B',
        lastSyncedAt: now,
        monthlyRequestLimit: 100,
        monthlyTokenLimit: 10_000,
      },
    });

    const createIdentity = async (
      name: IdentityName,
      organization: typeof organizationA,
      permissions: ConsolePermission[],
      worksRole: 'ADMIN' | 'MEMBER',
    ) => {
      const actor = await prisma.consoleIdentity.create({
        data: {
          worksUserId: randomUUID(),
          displayName: name,
          lastSyncedAt: now,
        },
      });
      const membership = await prisma.consoleMembership.create({
        data: {
          organizationId: organization.id,
          identityId: actor.id,
          worksRole,
          permissions,
          lastSyncedAt: now,
        },
      });
      const identity: ConsoleIdentityContext = {
        authenticationSource: 'test-fixture',
        identityId: actor.id,
        worksUserId: actor.worksUserId,
        identityStatus: 'ACTIVE',
        organizationId: organization.id,
        worksOrganizationId: organization.worksOrganizationId,
        organizationStatus: 'ACTIVE',
        membershipId: membership.id,
        membershipStatus: 'ACTIVE',
        permissions,
      };
      identities.set(name, identity);
      return identity;
    };

    const adminA = await createIdentity(
      'admin-a',
      organizationA,
      ADMIN_PERMISSIONS,
      'ADMIN',
    );
    await createIdentity(
      'developer-a',
      organizationA,
      [
        'apps:read',
        'credentials:read',
        'credentials:rotate',
        'credentials:revoke',
        'usage:read',
        'logs:read',
      ],
      'MEMBER',
    );
    await createIdentity(
      'knowledge-a',
      organizationA,
      ['apps:read', 'knowledge:read', 'knowledge:write'],
      'MEMBER',
    );
    await createIdentity(
      'viewer-a',
      organizationA,
      ['apps:read', 'usage:read'],
      'MEMBER',
    );
    await createIdentity('admin-b', organizationB, ADMIN_PERMISSIONS, 'ADMIN');
    identities.set('writer-a', {
      ...identities.get('developer-a')!,
      permissions: ['apps:read', 'apps:write'],
    });
    identities.set('disabled-user', {
      ...adminA,
      identityStatus: 'DISABLED',
    });
    identities.set('disabled-organization', {
      ...adminA,
      organizationStatus: 'DISABLED',
    });
    identities.set('removed-membership', {
      ...adminA,
      membershipStatus: 'REMOVED',
    });
    const periodKey = now.toISOString().slice(0, 7);
    await prisma.consoleUsageThresholdEvent.createMany({
      data: [
        {
          organizationId: organizationA.id,
          periodKey,
          metric: 'REQUESTS',
          thresholdPercent: 70,
          limitValue: 100,
          observedValue: 70,
        },
        {
          organizationId: organizationB.id,
          periodKey,
          metric: 'TOKENS',
          thresholdPercent: 90,
          limitValue: 10_000,
          observedValue: 9_000,
        },
      ],
    });

    appA = await prisma.appInfo.create({
      data: {
        appname: 'Organization A App',
        appcode: `M3_A_${randomUUID()}`,
        consoleOwnership: {
          create: {
            organizationId: organizationA.id,
            createdByIdentityId: adminA.identityId,
          },
        },
      },
      select: { id: true, appcode: true },
    });
    appB = await prisma.appInfo.create({
      data: {
        appname: 'Organization B App',
        appcode: `M3_B_${randomUUID()}`,
        consoleOwnership: {
          create: {
            organizationId: organizationB.id,
            createdByIdentityId: identities.get('admin-b')!.identityId,
          },
        },
      },
      select: { id: true, appcode: true },
    });
    const fileA = await prisma.knowledgeFile.create({
      data: {
        appcode: appA.appcode,
        bucket: 'internal-test-bucket',
        key: 'ORGANIZATION_A_PRIVATE_S3_KEY',
        originalName: 'Organization A policy.txt',
        mimetype: 'text/plain',
        size: 24,
        metadata: { secret: 'ORGANIZATION_A_PRIVATE_METADATA' },
      },
    });
    knowledgeFileAId = fileA.id;
    const fileB = await prisma.knowledgeFile.create({
      data: {
        appcode: appB.appcode,
        bucket: 'internal-test-bucket',
        key: 'ORGANIZATION_B_PRIVATE_S3_KEY',
        originalName: 'Organization B policy.txt',
        mimetype: 'text/plain',
        size: 24,
      },
    });
    knowledgeFileBId = fileB.id;
    await prisma.securityAuditEvent.createMany({
      data: [
        {
          eventType: 'CONSOLE_TEST_A',
          actorType: 'console-user',
          actorId: adminA.worksUserId,
          appId: appA.id,
          appcode: appA.appcode,
          consoleIdentityId: adminA.identityId,
          consoleOrganizationId: adminA.organizationId,
          worksUserId: adminA.worksUserId,
          worksOrganizationId: adminA.worksOrganizationId,
          consoleSessionIdHash: 'a'.repeat(64),
          metadata: {
            changedFields: 'remark',
            recoveryKey: 'ORGANIZATION_A_PRIVATE_RECOVERY_KEY',
            secret: 'ORGANIZATION_A_PRIVATE_AUDIT_SECRET',
          },
        },
        {
          eventType: 'CONSOLE_TEST_B',
          actorType: 'console-user',
          actorId: identities.get('admin-b')!.worksUserId,
          appId: appB.id,
          appcode: appB.appcode,
          consoleIdentityId: identities.get('admin-b')!.identityId,
          consoleOrganizationId: identities.get('admin-b')!.organizationId,
          worksUserId: identities.get('admin-b')!.worksUserId,
          worksOrganizationId: identities.get('admin-b')!.worksOrganizationId,
          metadata: { secret: 'ORGANIZATION_B_PRIVATE_AUDIT_SECRET' },
        },
      ],
    });
    await prisma.bedrockSearchLog.create({
      data: {
        appcode: appA.appcode,
        searchword: 'ORGANIZATION_A_PRIVATE',
        responsetime: 100,
        inputtokens: 10,
        outputtokens: 5,
        totaltokens: 15,
        requestId: randomUUID(),
        endpoint: '/bedrock/converse',
        status: 'success',
        result: 'completed',
      },
    });
    const logB = await prisma.bedrockSearchLog.create({
      data: {
        appcode: appB.appcode,
        searchword: 'ORGANIZATION_B_PRIVATE',
        responsetime: 200,
        inputtokens: 20,
        outputtokens: 10,
        totaltokens: 30,
        requestId: randomUUID(),
        endpoint: '/bedrock/converse',
        status: 'success',
        result: 'completed',
      },
    });
    logBId = logB.id;
  });

  afterAll(async () => app?.close());

  it('fails closed for missing or inactive identity context', async () => {
    await request(server).get('/console-api/v1/apps').expect(401);
    for (const identity of [
      'disabled-user',
      'disabled-organization',
      'removed-membership',
    ] as const) {
      await request(server)
        .get('/console-api/v1/apps')
        .set(as(identity))
        .expect(403);
    }
  });

  it('enforces app read/write permissions and stores organization ownership', async () => {
    const viewerList = await request(server)
      .get('/console-api/v1/apps')
      .set(as('viewer-a'))
      .expect(200);
    expect(viewerList.body).toEqual([
      expect.objectContaining({ id: appA.id, appcode: appA.appcode }),
    ]);
    expect(JSON.stringify(viewerList.body)).not.toContain(appB.appcode);

    await request(server)
      .post('/console-api/v1/apps')
      .set(as('viewer-a'))
      .send({ appname: 'Viewer must not create' })
      .expect(403);

    const created = await request(server)
      .post('/console-api/v1/apps')
      .set(as('admin-a'))
      .send({ appname: 'Created through HTTP', remark: 'M3-02' })
      .expect(201);
    expect(created.body).toMatchObject({ chatEnabled: false });
    const createdBody = created.body as unknown as { id: string };
    expect(
      await prisma.consoleAppOwnership.findUnique({
        where: { appInfoId: createdBody.id },
        select: { organizationId: true, createdByIdentityId: true },
      }),
    ).toEqual({
      organizationId: identities.get('admin-a')!.organizationId,
      createdByIdentityId: identities.get('admin-a')!.identityId,
    });

    await request(server)
      .get(`/console-api/v1/apps/${appB.id}`)
      .set(as('admin-a'))
      .expect(404);
  });

  it('scopes chat settings to app writers in each organization', async () => {
    const path = '/console-api/v1/apps';
    for (const writer of ['writer-a', 'admin-b'] as const) {
      const other = writer === 'writer-a' ? 'admin-b' : 'writer-a';
      const created = await request(server)
        .post(path)
        .set(as(writer))
        .send({ appname: 'Chat settings', chatEnabled: true })
        .expect(201);
      const { id } = created.body as { id: string };
      expect(created.body).toMatchObject({ chatEnabled: true });
      const url = path + '/' + id;
      await request(server)
        .patch(url)
        .set(as(other))
        .send({ chatEnabled: false })
        .expect(404);
      if (writer === 'writer-a') {
        await request(server)
          .patch(url)
          .set(as('viewer-a'))
          .send({ chatEnabled: false })
          .expect(403);
      }
      for (const chatEnabled of [null, 'false', 0]) {
        await request(server)
          .patch(url)
          .set(as(writer))
          .send({ chatEnabled })
          .expect(400);
      }
      await request(server)
        .patch(url)
        .set(as(writer))
        .send({ remark: 'Keep chat' })
        .expect(200);
      const list = await request(server).get(path).set(as(writer)).expect(200);
      expect(list.body).toContainEqual(
        expect.objectContaining({ id, chatEnabled: true }),
      );
      await request(server)
        .patch(url)
        .set(as(writer))
        .send({ chatEnabled: false })
        .expect(200);
      const detail = await request(server).get(url).set(as(writer)).expect(200);
      expect(detail.body).toMatchObject({
        chatEnabled: false,
        remark: 'Keep chat',
      });
      await request(server)
        .patch(url)
        .set(as(writer))
        .send({ chatEnabled: true })
        .expect(200);
      expect(
        await prisma.appInfo.findUniqueOrThrow({ where: { id } }),
      ).toMatchObject({ chatEnabled: true });
    }
  });

  it('separates credential permissions, ownership and secret storage', async () => {
    await request(server)
      .get(`/console-api/v1/apps/${appA.id}/credentials`)
      .set(as('viewer-a'))
      .expect(403);
    await request(server)
      .get(`/console-api/v1/apps/${appA.id}/credentials`)
      .set(as('knowledge-a'))
      .expect(403);

    const issued = await request(server)
      .post(`/console-api/v1/apps/${appA.id}/credentials`)
      .set(as('developer-a'))
      .send({ ttlDays: 30 })
      .expect(201);
    const issuedBody = issued.body as unknown as { appkey: string };
    expect(issuedBody.appkey).toEqual(expect.any(String));
    const appRow = await prisma.appInfo.findUniqueOrThrow({
      where: { id: appA.id },
      select: { appkey: true, appkeyHash: true, appkeyId: true },
    });
    expect(appRow.appkey).toBeNull();
    expect(appRow.appkeyHash).toEqual(expect.any(String));
    expect(appRow.appkeyHash).not.toBe(issuedBody.appkey);

    const listed = await request(server)
      .get(`/console-api/v1/apps/${appA.id}/credentials`)
      .set(as('developer-a'))
      .expect(200);
    const listedBody = listed.body as unknown as Array<Record<string, unknown>>;
    expect(listedBody).toEqual([
      expect.objectContaining({ id: appRow.appkeyId, slot: 'current' }),
    ]);
    expect(JSON.stringify(listedBody)).not.toContain(issuedBody.appkey);
    expect(JSON.stringify(listedBody)).not.toContain(appRow.appkeyHash!);

    await request(server)
      .post(`/console-api/v1/apps/${appB.id}/credentials`)
      .set(as('developer-a'))
      .send({ ttlDays: 30 })
      .expect(404);
  });

  it('isolates usage and request logs by organization and permission', async () => {
    const summary = await request(server)
      .get('/console-api/v1/usage/summary?days=30')
      .set(as('viewer-a'))
      .expect(200);
    expect(summary.body).toMatchObject({
      requestCount: 1,
      tokens: { total: { value: 15 } },
    });

    const alerts = await request(server)
      .get('/console-api/v1/usage/alerts')
      .set(as('viewer-a'))
      .expect(200);
    expect(alerts.body).toMatchObject({
      channel: {
        type: 'console-inbox',
        recipientPermission: 'usage:read',
        redeliveryPolicy: 'idempotent-refetch',
      },
      readOnly: true,
      items: [
        {
          metric: 'REQUESTS',
          thresholdPercent: 70,
          limitValue: 100,
          observedValue: 70,
          severity: 'notice',
        },
      ],
    });
    expect(JSON.stringify(alerts.body)).not.toContain('TOKENS');
    const repeatedAlerts = await request(server)
      .get('/console-api/v1/usage/alerts')
      .set(as('viewer-a'))
      .expect(200);
    const alertItems = (alerts.body as unknown as { items: unknown[] }).items;
    const repeatedItems = (
      repeatedAlerts.body as unknown as { items: unknown[] }
    ).items;
    expect(repeatedItems).toEqual(alertItems);
    expect(
      await prisma.consoleUsageThresholdEvent.count({
        where: { organizationId: identities.get('viewer-a')!.organizationId },
      }),
    ).toBe(1);
    await request(server)
      .get('/console-api/v1/usage/alerts')
      .set(as('knowledge-a'))
      .expect(403);

    await request(server)
      .get('/console-api/v1/request-logs')
      .set(as('viewer-a'))
      .expect(403);
    const logs = await request(server)
      .get('/console-api/v1/request-logs?days=30')
      .set(as('developer-a'))
      .expect(200);
    const logsBody = logs.body as unknown as {
      items: Array<{ app: { appcode: string } }>;
    };
    expect(logsBody.items).toHaveLength(1);
    expect(logsBody.items[0]).toMatchObject({
      app: { appcode: appA.appcode },
    });
    expect(JSON.stringify(logsBody)).not.toContain(appB.appcode);
    expect(JSON.stringify(logsBody)).not.toMatch(/ORGANIZATION_[AB]_PRIVATE/);

    await request(server)
      .get(`/console-api/v1/request-logs/bedrock:${logBId}`)
      .set(as('developer-a'))
      .expect(404);
  });

  it('isolates audit events and returns only safe metadata to audit readers', async () => {
    await request(server)
      .get('/console-api/v1/audit-events')
      .set(as('developer-a'))
      .expect(403);

    const response = await request(server)
      .get(
        `/console-api/v1/audit-events?days=7&eventType=CONSOLE_TEST_A&appId=${appA.id}&worksUserId=${identities.get('admin-a')!.worksUserId}`,
      )
      .set(as('admin-a'))
      .expect(200);
    expect(response.body).toMatchObject({
      items: [
        {
          eventType: 'CONSOLE_TEST_A',
          app: { id: appA.id, appcode: appA.appcode },
          actor: { worksUserId: identities.get('admin-a')!.worksUserId },
          details: { changedFields: 'remark' },
        },
      ],
      nextCursor: null,
    });
    const serialized = JSON.stringify(response.body);
    expect(serialized).not.toMatch(
      /ORGANIZATION_[AB]_PRIVATE|recoveryKey|consoleSessionIdHash|metadata/,
    );

    const other = await request(server)
      .get('/console-api/v1/audit-events?days=7&eventType=CONSOLE_TEST_B')
      .set(as('admin-a'))
      .expect(200);
    expect(other.body).toMatchObject({ items: [], nextCursor: null });
    const crossOrganizationApp = await request(server)
      .get(`/console-api/v1/audit-events?days=7&appId=${appB.id}`)
      .set(as('admin-a'))
      .expect(200);
    expect(crossOrganizationApp.body).toMatchObject({
      items: [],
      nextCursor: null,
    });
  });

  it('uses Console knowledge permission and app ownership for file reads', async () => {
    await request(server)
      .get(`/console-api/v1/apps/${appA.id}/knowledge/files`)
      .set(as('viewer-a'))
      .expect(403);

    const listed = await request(server)
      .get(`/console-api/v1/apps/${appA.id}/knowledge/files`)
      .set(as('knowledge-a'))
      .expect(200);
    expect(listed.body).toMatchObject([
      { id: knowledgeFileAId, originalName: 'Organization A policy.txt' },
    ]);
    expect(JSON.stringify(listed.body)).not.toMatch(
      /ORGANIZATION_[AB]_PRIVATE|internal-test-bucket|metadata|bucket|key/,
    );

    await request(server)
      .get(`/console-api/v1/apps/${appB.id}/knowledge/files`)
      .set(as('knowledge-a'))
      .expect(404);
    await request(server)
      .get(
        `/console-api/v1/apps/${appA.id}/knowledge/files/${knowledgeFileBId}`,
      )
      .set(as('knowledge-a'))
      .expect(404);

    const detail = await request(server)
      .get(
        `/console-api/v1/apps/${appA.id}/knowledge/files/${knowledgeFileAId}`,
      )
      .set(as('knowledge-a'))
      .expect(200);
    expect(detail.body).toMatchObject({
      id: knowledgeFileAId,
      chunkCount: 0,
    });
    expect(JSON.stringify(detail.body)).not.toMatch(
      /ORGANIZATION_[AB]_PRIVATE|internal-test-bucket|metadata|bucket|key/,
    );

    await request(server)
      .post(
        `/console-api/v1/apps/${appA.id}/knowledge/files/${knowledgeFileAId}/index-jobs`,
      )
      .set(as('viewer-a'))
      .expect(403);
    await request(server)
      .post(
        `/console-api/v1/apps/${appA.id}/knowledge/files/${knowledgeFileBId}/index-jobs`,
      )
      .set(as('knowledge-a'))
      .expect(404);
    const jobPath = `/console-api/v1/apps/${appA.id}/knowledge/files/${knowledgeFileAId}/index-jobs`;
    const submitted = await request(server)
      .post(jobPath)
      .set(as('knowledge-a'))
      .set('idempotency-key', 'M5-01-index')
      .expect(202);
    const repeated = await request(server)
      .post(jobPath)
      .set(as('knowledge-a'))
      .set('idempotency-key', 'M5-01-index')
      .expect(202);
    expect(repeated.body).toEqual(submitted.body);
    expect(submitted.body).toMatchObject({
      fileId: knowledgeFileAId,
      operation: 'index',
      status: 'queued',
    });
    expect(JSON.stringify(submitted.body)).not.toContain('M5-01-index');
    expect(
      await prisma.knowledgeIndexJob.count({
        where: { fileId: knowledgeFileAId },
      }),
    ).toBe(1);
  });

  it('uploads and publishes owned knowledge files with server-side limits', async () => {
    const uploadPath = `/console-api/v1/apps/${appA.id}/knowledge/files`;
    await request(server).post(uploadPath).set(as('knowledge-a')).expect(400);
    await request(server)
      .post(uploadPath)
      .set(as('viewer-a'))
      .attach('file', Buffer.from('viewer file'), 'viewer.txt')
      .expect(403);
    await request(server)
      .post(`/console-api/v1/apps/${appB.id}/knowledge/files`)
      .set(as('knowledge-a'))
      .attach('file', Buffer.from('foreign file'), 'foreign.txt')
      .expect(404);
    await request(server)
      .post(uploadPath)
      .set(as('knowledge-a'))
      .attach('file', Buffer.from('invalid file'), 'invalid.exe')
      .expect(400);

    const uploaded = await request(server)
      .post(uploadPath)
      .set(as('knowledge-a'))
      .attach('file', Buffer.from('M5-02 test content'), 'm5-02.txt')
      .expect(201);
    expect(uploaded.body).toMatchObject({
      originalName: 'm5-02.txt',
      status: 'uploaded',
      businessStatus: 'DRAFT',
    });
    expect(JSON.stringify(uploaded.body)).not.toMatch(/bucket|key|checksum/);
    const uploadedFileId = String((uploaded.body as { id: string }).id);

    const policyPath = `${uploadPath}/${uploadedFileId}/policy`;
    await request(server)
      .patch(policyPath)
      .set(as('viewer-a'))
      .send({ businessStatus: 'PUBLISHED' })
      .expect(403);
    await request(server)
      .patch(`${uploadPath}/${knowledgeFileBId}/policy`)
      .set(as('knowledge-a'))
      .send({ businessStatus: 'PUBLISHED' })
      .expect(404);
    await request(server)
      .patch(policyPath)
      .set(as('knowledge-a'))
      .send({ businessStatus: 'INVALID' })
      .expect(400);
    const published = await request(server)
      .patch(policyPath)
      .set(as('knowledge-a'))
      .send({
        accessLevel: 'PUBLIC',
        businessStatus: 'PUBLISHED',
        productCodes: ['PRODUCT_A'],
      })
      .expect(200);
    expect(published.body).toMatchObject({
      businessStatus: 'PUBLISHED',
      productCodes: ['PRODUCT_A'],
    });
    expect(
      await prisma.knowledgeFile.findUnique({ where: { id: uploadedFileId } }),
    ).toMatchObject({ businessStatus: 'PUBLISHED' });

    await prisma.appInfo.update({
      where: { id: appA.id },
      data: { maxStorageMb: 1 },
    });
    await prisma.knowledgeFile.update({
      where: { id: uploadedFileId },
      data: { size: 1_048_576 },
    });
    await request(server)
      .post(uploadPath)
      .set(as('knowledge-a'))
      .attach('file', Buffer.from('over quota'), 'over-quota.txt')
      .expect(400);
  });

  it('scopes index jobs and failure summary to the Console organization', async () => {
    const base = `/console-api/v1/apps/${appA.id}/knowledge`;
    const foreignBase = `/console-api/v1/apps/${appB.id}/knowledge`;
    const requestedAt = new Date('2026-10-02T01:00:00.000Z');
    const failedA = await prisma.knowledgeIndexJob.create({
      data: {
        fileId: knowledgeFileAId,
        appcode: appA.appcode,
        operation: 'index',
        status: 'failed',
        attempt: 1,
        maxAttempts: 3,
        retryable: true,
        errorCode: 'UPSTREAM_TIMEOUT',
        errorMessage: '외부 서비스 응답 시간이 초과되었습니다.',
        requestedAt,
        completedAt: requestedAt,
      },
    });
    const failedB = await prisma.knowledgeIndexJob.create({
      data: {
        fileId: knowledgeFileBId,
        appcode: appB.appcode,
        operation: 'index',
        status: 'failed',
        attempt: 3,
        maxAttempts: 3,
        retryable: false,
        errorCode: 'INVALID_INDEX_REQUEST',
        requestedAt,
        completedAt: requestedAt,
      },
    });
    const listPath = `${base}/files/${knowledgeFileAId}/index-jobs`;
    await request(server).get(listPath).set(as('viewer-a')).expect(403);
    await request(server)
      .get(`${base}/files/${knowledgeFileBId}/index-jobs`)
      .set(as('knowledge-a'))
      .expect(404);
    await request(server)
      .get(`${foreignBase}/files/${knowledgeFileBId}/index-jobs`)
      .set(as('knowledge-a'))
      .expect(404);
    const listed = await request(server)
      .get(listPath)
      .set(as('knowledge-a'))
      .expect(200);
    expect(listed.body).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: failedA.id,
          attempt: 1,
          errorCode: 'UPSTREAM_TIMEOUT',
        }),
      ]),
    );
    expect(JSON.stringify(listed.body)).not.toMatch(
      /idempotencyKey|leaseExpiresAt|appcode/,
    );

    await request(server)
      .get(`${base}/index-jobs/${failedB.id}`)
      .set(as('knowledge-a'))
      .expect(404);
    await request(server)
      .post(`${base}/index-jobs/${failedB.id}/retry`)
      .set(as('knowledge-a'))
      .expect(404);
    const summary = await request(server)
      .get('/console-api/v1/knowledge/index-failures')
      .set(as('knowledge-a'))
      .expect(200);
    expect(summary.body).toMatchObject({
      failedJobs: 1,
      lastFailureAt: requestedAt.toISOString(),
      affectedApps: 1,
    });
    await request(server)
      .get('/console-api/v1/knowledge/index-failures')
      .set(as('viewer-a'))
      .expect(403);

    const retried = await request(server)
      .post(`${base}/index-jobs/${failedA.id}/retry`)
      .set(as('knowledge-a'))
      .expect(202);
    expect(retried.body).toMatchObject({
      id: failedA.id,
      status: 'queued',
      attempt: 1,
    });
    await request(server)
      .post(`${base}/index-jobs/${failedA.id}/retry`)
      .set(as('knowledge-a'))
      .expect(400);
    const emptySummary = await request(server)
      .get('/console-api/v1/knowledge/index-failures')
      .set(as('knowledge-a'))
      .expect(200);
    expect(emptySummary.body).toMatchObject({
      failedJobs: 0,
      lastFailureAt: null,
      affectedApps: 0,
    });

    const uploaded = await prisma.knowledgeFile.findFirstOrThrow({
      where: { appcode: appA.appcode, originalName: 'm5-02.txt' },
      select: { id: true },
    });
    await request(server)
      .post(`${base}/files/${uploaded.id}/reindex-jobs`)
      .set(as('viewer-a'))
      .expect(403);
    const reindexed = await request(server)
      .post(`${base}/files/${uploaded.id}/reindex-jobs`)
      .set(as('knowledge-a'))
      .expect(202);
    expect(reindexed.body).toMatchObject({
      fileId: uploaded.id,
      operation: 'reindex',
      status: 'queued',
    });
    const detail = await request(server)
      .get(
        `${base}/index-jobs/${String((reindexed.body as { id: string }).id)}`,
      )
      .set(as('knowledge-a'))
      .expect(200);
    expect(detail.body).toMatchObject({
      operation: 'reindex',
      status: 'queued',
    });
  });

  it('archives safely, audits changes, and recovers failed object cleanup', async () => {
    const file = await prisma.knowledgeFile.create({
      data: {
        appcode: appA.appcode,
        bucket: 'internal-test-bucket',
        key: `m5-04/${randomUUID()}.txt`,
        originalName: 'm5-04.txt',
        mimetype: 'text/plain',
        size: 32,
        status: 'indexed',
      },
    });
    const path = `/console-api/v1/apps/${appA.id}/knowledge/files/${file.id}`;
    const foreignPath = `/console-api/v1/apps/${appB.id}/knowledge/files/${file.id}`;
    await request(server).delete(path).set(as('viewer-a')).expect(403);
    await request(server)
      .delete(foreignPath)
      .set(as('knowledge-a'))
      .expect(404);
    await request(server)
      .post(`${path}/object-cleanup/retry`)
      .set(as('knowledge-a'))
      .expect(400);

    const policy = await request(server)
      .patch(`${path}/policy`)
      .set(as('knowledge-a'))
      .send({ businessStatus: 'PUBLISHED' })
      .expect(200);
    expect(policy.body).toMatchObject({ businessStatus: 'PUBLISHED' });
    await request(server)
      .patch(`${path}/policy`)
      .set(as('knowledge-a'))
      .send({ businessStatus: 'PUBLISHED' })
      .expect(200);
    expect(
      await prisma.securityAuditEvent.count({
        where: {
          eventType: 'CONSOLE_KNOWLEDGE_POLICY_UPDATED',
          appId: appA.id,
          metadata: { path: ['fileId'], equals: file.id },
        },
      }),
    ).toBe(1);

    const active = await prisma.knowledgeIndexJob.create({
      data: { fileId: file.id, appcode: appA.appcode, operation: 'index' },
    });
    await request(server).delete(path).set(as('knowledge-a')).expect(409);
    await prisma.knowledgeIndexJob.update({
      where: { id: active.id },
      data: { status: 'completed', completedAt: new Date() },
    });
    const archived = await request(server)
      .delete(path)
      .set(as('knowledge-a'))
      .expect(200);
    expect(archived.body).toMatchObject({
      id: file.id,
      status: 'archived',
      businessStatus: 'RETIRED',
      objectCleanupStatus: 'not_requested',
    });
    expect(JSON.stringify(archived.body)).not.toMatch(/bucket|key|metadata/);
    await request(server).delete(path).set(as('knowledge-a')).expect(200);
    expect(
      await prisma.securityAuditEvent.count({
        where: { eventType: 'CONSOLE_KNOWLEDGE_ARCHIVED', appId: appA.id },
      }),
    ).toBe(1);
    await request(server)
      .patch(`${path}/policy`)
      .set(as('knowledge-a'))
      .send({ businessStatus: 'PUBLISHED' })
      .expect(400);
    await request(server)
      .post(`${path}/index-jobs`)
      .set(as('knowledge-a'))
      .expect(400);

    const defaultList = await request(server)
      .get(`/console-api/v1/apps/${appA.id}/knowledge/files`)
      .set(as('knowledge-a'))
      .expect(200);
    expect(defaultList.body).not.toEqual(
      expect.arrayContaining([expect.objectContaining({ id: file.id })]),
    );
    const archivedList = await request(server)
      .get(
        `/console-api/v1/apps/${appA.id}/knowledge/files?includeArchived=true`,
      )
      .set(as('knowledge-a'))
      .expect(200);
    expect(archivedList.body).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: file.id, status: 'archived' }),
      ]),
    );

    const storage = app.get(StorageService);
    const deleteMock = jest.spyOn(storage, 'deleteFile');
    const callsBefore = deleteMock.mock.calls.length;
    deleteMock.mockRejectedValueOnce(new Error('S3 test failure'));
    await request(server)
      .delete(`${path}?deleteObject=true`)
      .set(as('knowledge-a'))
      .expect(500);
    const failed = await request(server)
      .get(path)
      .set(as('knowledge-a'))
      .expect(200);
    expect(failed.body).toMatchObject({
      status: 'archived',
      deleteObjectRequested: true,
      deletedObject: false,
      objectCleanupStatus: 'failed',
    });
    await request(server)
      .post(`${path}/object-cleanup/retry`)
      .set(as('viewer-a'))
      .expect(403);
    await request(server)
      .post(`${foreignPath}/object-cleanup/retry`)
      .set(as('knowledge-a'))
      .expect(404);
    const recovered = await request(server)
      .post(`${path}/object-cleanup/retry`)
      .set(as('knowledge-a'))
      .expect(201);
    expect(recovered.body).toMatchObject({
      status: 'archived',
      deletedObject: true,
      objectCleanupStatus: 'completed',
    });
    await request(server)
      .post(`${path}/object-cleanup/retry`)
      .set(as('knowledge-a'))
      .expect(400);
    await request(server)
      .delete(`${path}?deleteObject=true`)
      .set(as('knowledge-a'))
      .expect(200);
    expect(deleteMock.mock.calls.length - callsBefore).toBe(2);
    expect(
      await prisma.securityAuditEvent.count({
        where: {
          eventType: 'CONSOLE_KNOWLEDGE_OBJECT_CLEANUP_FAILED',
          appId: appA.id,
        },
      }),
    ).toBe(1);
    expect(
      await prisma.securityAuditEvent.count({
        where: {
          eventType: 'CONSOLE_KNOWLEDGE_OBJECT_CLEANUP_COMPLETED',
          appId: appA.id,
        },
      }),
    ).toBe(1);
  });
  it('completes upload, index, answer, reindex and archive through scoped HTTP contracts', async () => {
    const manager = identities.get('knowledge-a')!;
    const appA = await prisma.appInfo.create({
      data: {
        appname: 'M5 isolated lifecycle',
        appcode: `M5_LIFECYCLE_${randomUUID()}`,
        consoleOwnership: {
          create: {
            organizationId: manager.organizationId,
            createdByIdentityId: manager.identityId,
          },
        },
      },
    });
    await prisma.appInfo.update({
      where: { id: appA.id },
      data: {
        maxStorageMb: 10,
        defaultModelId: 'test-converse',
        defaultEmbeddingModelId: 'fixed-vector',
        allowedAccessLevels: ['INTERNAL'],
      },
    });
    const credential = app.get(AppInfoService).createAppKeyMaterial({
      id: appA.id,
      appname: 'Organization A App',
      appcode: appA.appcode,
    });
    await prisma.appInfo.update({
      where: { id: appA.id },
      data: {
        appkeyHash: credential.appkeyHash,
        appkeyId: credential.credentialId,
        appkeyExpiresAt: credential.expiresAt,
      },
    });
    const send = jest.fn().mockResolvedValue({
      output: {
        message: {
          content: [
            {
              text: JSON.stringify({
                answerable: true,
                answer: faqAnswer,
                sourceIndexes: [1],
              }),
            },
          ],
        },
      },
      stopReason: 'end_turn',
    });
    Object.defineProperty(app.get(KnowledgeService), 'bedrockClient', {
      value: { send },
      configurable: true,
    });

    const base = `/console-api/v1/apps/${appA.id}/knowledge`;
    const uploaded = await request(server)
      .post(`${base}/files`)
      .set(as('knowledge-a'))
      .attach('file', resolve('fixtures', 'amano', `${faqTitle}.txt`))
      .expect(201);
    expect(uploaded.body).toMatchObject({
      originalName: `${faqTitle}.txt`,
      businessStatus: 'DRAFT',
    });
    const fileId = String((uploaded.body as { id: string }).id);
    const filePath = `${base}/files/${fileId}`;
    const index = await request(server)
      .post(`${filePath}/index-jobs`)
      .set(as('knowledge-a'))
      .expect(202);
    const indexId = String((index.body as { id: string }).id);
    await app.get(KnowledgeIndexJobService).drain(appA.appcode);
    await request(server)
      .get(`${base}/index-jobs/${indexId}`)
      .set(as('knowledge-a'))
      .expect(200)
      .expect(({ body }) =>
        expect(body).toMatchObject({ status: 'completed' }),
      );
    expect(
      await prisma.knowledgeChunk.count({ where: { fileId } }),
    ).toBeGreaterThan(0);
    const sourcePath = `${filePath}/source`;
    const source = await request(server)
      .get(sourcePath)
      .set(as('knowledge-a'))
      .expect(200);
    expect(source.body).toMatchObject({
      fileId,
      chunkNo: 0,
      chunkCount: 1,
      content: `${faqTitle}\n\n질문: ${faqQuestion}\n답변: ${faqAnswer}`,
    });
    await request(server).get(sourcePath).set(as('viewer-a')).expect(403);
    await request(server).get(sourcePath).set(as('admin-b')).expect(404);
    const askPlayground = () =>
      request(server)
        .post('/console-api/v1/playground/answers')
        .set(as('knowledge-a'))
        .set('appkey', credential.appkey)
        .set('x-console-playground-app-id', appA.id)
        .send({ query: faqQuestion, strict: true, includeSources: true });
    const draft = await askPlayground().expect(200);
    expect(draft.body).toMatchObject({ sources: [], retrieval: { count: 0 } });
    expect(send).not.toHaveBeenCalled();
    await request(server)
      .patch(`${filePath}/policy`)
      .set(as('knowledge-a'))
      .send({ businessStatus: 'PUBLISHED' })
      .expect(200);
    const published = await askPlayground().expect(200);
    const chunkId = (source.body as { id: string }).id;
    expect(published.body).toMatchObject({
      answer: faqAnswer,
      sources: [{ fileId, chunkId }],
    });
    await request(server)
      .get(sourcePath)
      .query({ chunkId })
      .set(as('knowledge-a'))
      .expect(200)
      .expect(({ body }) => expect(body).toEqual(source.body));

    const answer = await request(server)
      .post('/knowledge/answers')
      .set('appkey', credential.appkey)
      .send({
        query: faqQuestion,
        strict: true,
        includeSources: true,
      })
      .expect(200);
    expect(answer.body).toMatchObject({
      answerable: true,
      answerStatus: 'answered',
    });
    expect(JSON.stringify(answer.body)).toContain(fileId);
    expect(send).toHaveBeenCalledTimes(2);

    const reindex = await request(server)
      .post(`${filePath}/reindex-jobs`)
      .set(as('knowledge-a'))
      .expect(202);
    await app.get(KnowledgeIndexJobService).drain(appA.appcode);
    await request(server)
      .get(`${base}/index-jobs/${String((reindex.body as { id: string }).id)}`)
      .set(as('knowledge-a'))
      .expect(200)
      .expect(({ body }) =>
        expect(body).toMatchObject({
          status: 'completed',
          operation: 'reindex',
        }),
      );

    await request(server).get(filePath).set(as('admin-b')).expect(404);
    await request(server)
      .get(`${base}/index-jobs/${indexId}`)
      .set(as('admin-b'))
      .expect(404);
    await request(server).delete(filePath).set(as('viewer-a')).expect(403);
    await request(server).delete(filePath).set(as('knowledge-a')).expect(200);
    expect(await prisma.knowledgeChunk.count({ where: { fileId } })).toBe(0);
    const afterArchive = await request(server)
      .post('/knowledge/answers')
      .set('appkey', credential.appkey)
      .send({
        query: faqQuestion,
        strict: true,
        includeSources: true,
      })
      .expect(200);
    expect(afterArchive.body).toMatchObject({ answerable: false, sources: [] });
    expect(send).toHaveBeenCalledTimes(2);
  });

  it('applies role permissions and DB revocation to real sessions across two organizations', async () => {
    const config = app.get(ConfigService);
    config.set('CONSOLE_WORKS_SSO_ENABLED', 'true');
    config.set('CONSOLE_PUBLIC_ORIGIN', 'https://console.test');
    config.set('WORKS_PUBLIC_ORIGIN', 'https://works.test');
    config.set('WORKS_API_ORIGIN', 'https://works-api.test');
    config.set('WORKS_CONSOLE_CLIENT_ID', 'console-client');
    config.set('WORKS_CONSOLE_CLIENT_SECRET', 'server-only-secret');
    const fetchMock = jest.spyOn(globalThis, 'fetch');
    try {
      for (const name of ['viewer-a', 'knowledge-a', 'admin-b'] as const) {
        const identity = identities.get(name)!;
        fetchMock.mockImplementation(() =>
          Promise.resolve(
            new Response(
              JSON.stringify({
                userId: identity.worksUserId,
                tenantId: identity.worksOrganizationId,
                membershipRole: name === 'admin-b' ? 'ADMIN' : 'MEMBER',
                user: {
                  id: identity.worksUserId,
                  email: 'test@example.com',
                  displayName: name,
                },
                tenant: {
                  id: identity.worksOrganizationId,
                  name: 'Test organization',
                  slug: 'test-org',
                },
                expiresAt: new Date(Date.now() + 300_000).toISOString(),
              }),
              { status: 200 },
            ),
          ),
        );
        const login = await request(server)
          .get('/console-api/v1/auth/login')
          .expect(302);
        const state = new URL(String(login.headers.location)).searchParams.get(
          'state',
        )!;
        const callback = await request(server)
          .get(`/console-api/v1/auth/callback?code=test-code&state=${state}`)
          .set('Cookie', `hj_console_state=${state}`)
          .expect(302);
        const cookie = (callback.headers['set-cookie'] as unknown as string[])
          .find((value) => value.startsWith('hj_console_session='))!
          .split(';')[0];
        const session = await request(server)
          .get('/console-api/v1/auth/session')
          .set('Cookie', cookie)
          .expect(200);
        expect(
          (session.body as { permissions: ConsolePermission[] }).permissions,
        ).toEqual(identity.permissions);
        const ownApp = name === 'admin-b' ? appB : appA;
        const foreignApp = name === 'admin-b' ? appA : appB;
        await request(server)
          .get(`/console-api/v1/apps/${ownApp.id}`)
          .set('Cookie', cookie)
          .expect(200);
        await request(server)
          .get(`/console-api/v1/apps/${foreignApp.id}`)
          .set('Cookie', cookie)
          .expect(404);
        await request(server)
          .get(`/console-api/v1/apps/${ownApp.id}/knowledge/files`)
          .set('Cookie', cookie)
          .expect(name === 'viewer-a' ? 403 : 200);
        if (name !== 'admin-b') {
          await request(server)
            .patch(`/console-api/v1/apps/${ownApp.id}`)
            .set('Cookie', cookie)
            .set('Origin', 'https://console.test')
            .send({ appname: 'Denied mutation' })
            .expect(403);
        }
        await prisma.consoleMembership.update({
          where: { id: identity.membershipId },
          data: { permissions: [] },
        });
        await request(server)
          .get('/console-api/v1/apps')
          .set('Cookie', cookie)
          .expect(403);
        await prisma.consoleMembership.update({
          where: { id: identity.membershipId },
          data: {
            permissions: [...identity.permissions],
            worksRole: name === 'admin-b' ? 'MEMBER' : 'ADMIN',
          },
        });
        await request(server)
          .get('/console-api/v1/auth/session')
          .set('Cookie', cookie)
          .expect(401);
        await prisma.consoleMembership.update({
          where: { id: identity.membershipId },
          data: { worksRole: name === 'admin-b' ? 'ADMIN' : 'MEMBER' },
        });
        await request(server)
          .get('/console-api/v1/auth/session')
          .set('Cookie', cookie)
          .expect(401);
      }
    } finally {
      fetchMock.mockRestore();
      config.set('CONSOLE_WORKS_SSO_ENABLED', 'false');
      for (const name of ['viewer-a', 'knowledge-a', 'admin-b'] as const) {
        const identity = identities.get(name)!;
        await prisma.consoleMembership.update({
          where: { id: identity.membershipId },
          data: {
            permissions: [...identity.permissions],
            worksRole: name === 'admin-b' ? 'ADMIN' : 'MEMBER',
          },
        });
      }
    }
  });

  it('approves Works directory members only within the company and revokes their sessions', async () => {
    const admin = identities.get('admin-a')!;
    const otherAdmin = identities.get('admin-b')!;
    const userId = randomUUID();
    const otherUserId = randomUUID();
    const bindingA = randomUUID();
    const bindingB = randomUUID();
    const worksCursor =
      Buffer.from(JSON.stringify({ binding: bindingA })).toString('base64url') +
      '.signature';
    const membersPath = '/console-api/v1/members';
    const permissionsPath = (id: string) => `${membersPath}/${id}/permissions`;
    const config = app.get(ConfigService);
    const settings = {
      CONSOLE_WORKS_DIRECTORY_ENABLED: 'true',
      CONSOLE_WORKS_COMMON_API_ENABLED: 'true',
      CONSOLE_WORKS_SSO_ENABLED: 'true',
      CONSOLE_PUBLIC_ORIGIN: 'https://console.test',
      WORKS_API_ORIGIN: 'https://directory.test',
      WORKS_CONSOLE_CLIENT_ID: 'fixture-client',
      WORKS_CONSOLE_CLIENT_SECRET: 'fixture-secret',
    };
    const previous = Object.fromEntries(
      Object.keys(settings).map((key) => [key, config.get<string>(key)]),
    );
    const directory = jest
      .spyOn(globalThis, 'fetch')
      .mockImplementation((url, init) => {
        if (!(url instanceof URL))
          throw new Error('Unexpected directory request');
        const headers = new Headers(init?.headers);
        expect(headers.get('authorization')).toBe(
          'Basic ' +
            Buffer.from('fixture-client:fixture-secret').toString('base64'),
        );
        expect(headers.get('x-contract-version')).toBe(WORKS_COMMON_VERSION);
        const binding = headers.get('x-delegation-binding');
        expect([bindingA, bindingB]).toContain(binding);
        const isCompanyA = binding === bindingA;
        const path = '/api/v1/integrations/v1/company/members';
        expect(url.origin).toBe('https://directory.test');
        expect(init?.method).toBe('GET');
        expect(init?.body).toBeUndefined();
        const company = {
          tenantId: isCompanyA
            ? admin.worksOrganizationId
            : otherAdmin.worksOrganizationId,
          name: isCompanyA ? 'Works company A' : 'Works company B',
        };
        const member = {
          userId: isCompanyA ? userId : otherUserId,
          name: 'Works registered member',
          membershipRole: 'MEMBER',
          ...(isCompanyA && { department: ' Platform ', position: 'Lead' }),
        };
        if (url.pathname !== path) {
          expect(url.pathname.startsWith(path + '/')).toBe(true);
          expect(url.search).toBe('');
          return Promise.resolve(
            url.pathname === path + '/' + member.userId
              ? Response.json({ company, member })
              : new Response(null, { status: 404 }),
          );
        }
        expect(url.searchParams.get('limit')).toBe('50');
        const cursor = url.searchParams.get('cursor');
        if (cursor) expect(cursor).toBe(worksCursor);
        return Promise.resolve(
          Response.json({
            company,
            members: cursor ? [] : [member],
            nextCursor: isCompanyA && !cursor ? worksCursor : null,
          }),
        );
      });
    try {
      for (const [key, value] of Object.entries(settings))
        config.set(key, value);
      admin[worksCommonAccess] = {
        bindingId: bindingA,
        canReadDirectory: true,
      };
      otherAdmin[worksCommonAccess] = {
        bindingId: bindingB,
        canReadDirectory: true,
      };
      await request(server).get(membersPath).expect(401);
      await request(server).get(membersPath).set(as('viewer-a')).expect(403);
      const page = await request(server)
        .get(membersPath)
        .set(as('admin-a'))
        .expect(200)
        .expect(({ body }) => {
          expect(body).toMatchObject({
            company: { name: 'Works company A' },
            source: 'works',
            items: [
              {
                userId,
                department: 'Platform',
                position: 'Lead',
                consoleStatus: 'UNREGISTERED',
                canEdit: true,
              },
            ],
          });
        });
      const { nextCursor } = page.body as { nextCursor: string };
      expect(nextCursor).toBeTruthy();
      expect(nextCursor).not.toContain(worksCursor);
      expect(
        Buffer.from(nextCursor, 'base64url').toString('utf8'),
      ).not.toContain(bindingA);
      await request(server)
        .get(membersPath)
        .set(as('admin-a'))
        .query({ cursor: nextCursor })
        .expect(200)
        .expect(({ body }) =>
          expect(body).toMatchObject({ items: [], nextCursor: null }),
        );
      await request(server)
        .get(membersPath)
        .set(as('admin-b'))
        .query({ cursor: nextCursor })
        .expect(400);
      await request(server)
        .get(membersPath)
        .set(as('admin-b'))
        .expect(200)
        .expect(({ body }) =>
          expect(body).toMatchObject({
            items: [{ userId: otherUserId, department: null, position: null }],
          }),
        );
      await request(server)
        .put(permissionsPath(userId))
        .set(as('viewer-a'))
        .send({ permissions: ['apps:read'] })
        .expect(403);
      await request(server)
        .put(permissionsPath(otherUserId))
        .set(as('admin-a'))
        .send({ permissions: ['apps:read'] })
        .expect(404);
      await request(server)
        .put(permissionsPath(admin.worksUserId))
        .set(as('admin-a'))
        .send({ permissions: ['apps:read'] })
        .expect(403);
      await request(server)
        .put(permissionsPath(userId))
        .set(as('admin-a'))
        .send({ permissions: ['members:manage'] })
        .expect(403);
      await request(server)
        .put(permissionsPath(userId))
        .set(as('admin-a'))
        .send({ permissions: ['apps:read'] })
        .expect(200)
        .expect(({ body }) => {
          expect(body).toMatchObject({
            status: 'ACTIVE',
            permissions: ['apps:read'],
          });
        });
      const membership = await prisma.consoleMembership.findFirstOrThrow({
        where: {
          organizationId: admin.organizationId,
          identity: { worksUserId: userId },
        },
      });
      expect(membership.worksRole).toBe('MEMBER');
      const token = randomBytes(32).toString('base64url');
      await prisma.consoleSession.create({
        data: {
          hash: createHash('sha256').update(token).digest('hex'),
          membershipId: membership.id,
          worksRole: 'MEMBER',
          expiresAt: new Date(Date.now() + 120_000),
        },
      });
      const cookie = `hj_console_session=${token}`;
      await request(server)
        .get('/console-api/v1/auth/session')
        .set('Cookie', cookie)
        .expect(200);
      await request(server)
        .delete(permissionsPath(userId))
        .set(as('admin-b'))
        .expect(404);
      config.set('CONSOLE_WORKS_DIRECTORY_ENABLED', 'false');
      await request(server)
        .get(membersPath)
        .set(as('admin-a'))
        .expect(200)
        .expect(({ body }) => {
          expect(body).toMatchObject({
            source: 'console',
            worksEnabled: false,
          });
          const { items } = body as { items: { userId: string }[] };
          expect(items.find((item) => item.userId === userId)).toMatchObject({
            canEdit: false,
            canRevoke: true,
          });
        });
      await request(server)
        .delete(permissionsPath(userId))
        .set(as('admin-a'))
        .expect(204);
      await request(server)
        .get('/console-api/v1/auth/session')
        .set('Cookie', cookie)
        .expect(401);
      expect(
        await prisma.consoleSession.count({
          where: { membershipId: membership.id },
        }),
      ).toBe(0);
      expect(
        await prisma.consoleMembership.findUnique({
          where: { id: membership.id },
        }),
      ).toMatchObject({ status: 'REMOVED', permissions: [] });
      expect(
        await prisma.securityAuditEvent.count({
          where: {
            consoleOrganizationId: admin.organizationId,
            eventType: 'CONSOLE_MEMBER_ACCESS_REVOKED',
          },
        }),
      ).toBe(1);
    } finally {
      delete admin[worksCommonAccess];
      delete otherAdmin[worksCommonAccess];
      directory.mockRestore();
      for (const [key, value] of Object.entries(previous))
        config.set(key, value);
    }
  });

  it('requires live Works scope and Console read permission for a MEMBER to see the company directory', async () => {
    const config = app.get(ConfigService);
    const settings = {
      CONSOLE_WORKS_SSO_ENABLED: 'true',
      CONSOLE_WORKS_COMMON_API_ENABLED: 'true',
      CONSOLE_WORKS_DIRECTORY_ENABLED: 'true',
      CONSOLE_PUBLIC_ORIGIN: 'https://console.test',
      WORKS_PUBLIC_ORIGIN: 'https://works.test',
      WORKS_API_ORIGIN: 'https://works-api.test',
      WORKS_CONSOLE_IDENTITY_ISSUER: 'https://issuer.test',
      WORKS_CONSOLE_CLIENT_ID: 'console-client',
      WORKS_CONSOLE_CLIENT_SECRET: 'server-only-secret',
    };
    const previous = Object.fromEntries(
      Object.keys(settings).map((key) => [key, config.get<string>(key)]),
    );
    const viewer = identities.get('viewer-a')!;
    const bindingId = randomUUID();
    const staffId = randomUUID();
    const token = randomBytes(32).toString('base64url');
    const hash = createHash('sha256').update(token).digest('hex');
    const expiresAt = new Date(Date.now() + 120_000);
    const membership = { id: viewer.membershipId };
    const path = '/console-api/v1/members';
    const staffPath = `${path}/${staffId}/permissions`;
    const cookie = `hj_console_session=${token}`;
    let scopes = ['company-directory:read'];
    const directory = jest.fn(() =>
      Response.json({
        company: { tenantId: viewer.worksOrganizationId, name: 'Company A' },
        members: [
          {
            userId: staffId,
            name: 'Unregistered employee',
            membershipRole: 'MEMBER',
            department: 'Quality',
            position: null,
          },
        ],
        nextCursor: null,
      }),
    );
    const fetchMock = jest
      .spyOn(globalThis, 'fetch')
      .mockImplementation((input, init) => {
        if (!(input instanceof URL))
          throw new Error('Unexpected Works request');
        expect(new Headers(init?.headers).get('x-delegation-binding')).toBe(
          bindingId,
        );
        if (input.pathname === '/api/v1/integrations/v1/company/members')
          return Promise.resolve(directory());
        expect(input.pathname).toBe('/api/v1/integrations/v1/introspect');
        return Promise.resolve(
          Response.json({
            active: true,
            contractVersion: WORKS_COMMON_VERSION,
            bindingId,
            identityIssuer: settings.WORKS_CONSOLE_IDENTITY_ISSUER,
            userId: viewer.worksUserId,
            tenantId: viewer.worksOrganizationId,
            membershipRole: 'MEMBER',
            accessContext: { mode: 'MEMBER', directoryVisible: true },
            scopes,
            expiresAt: expiresAt.toISOString(),
          }),
        );
      });

    try {
      for (const [key, value] of Object.entries(settings))
        config.set(key, value);
      await prisma.consoleSession.create({
        data: {
          hash,
          membershipId: membership.id,
          worksRole: 'MEMBER',
          worksBindingId: bindingId,
          expiresAt,
        },
      });
      const list = () => request(server).get(path).set('Cookie', cookie);
      await list().expect(403);
      expect(directory).not.toHaveBeenCalled();

      await prisma.consoleMembership.update({
        where: membership,
        data: { permissions: [...viewer.permissions, 'members:read'] },
      });
      await list()
        .expect(200)
        .expect(({ body }) => {
          expect(body).toMatchObject({
            source: 'works',
            worksEnabled: true,
            canManage: false,
            permissions: [],
            items: [
              {
                userId: staffId,
                department: 'Quality',
                position: null,
                canEdit: false,
                canRevoke: false,
              },
            ],
          });
        });
      await request(server)
        .put(staffPath)
        .set('Cookie', cookie)
        .set('Origin', settings.CONSOLE_PUBLIC_ORIGIN)
        .send({ permissions: ['apps:read'] })
        .expect(403);
      await request(server)
        .delete(staffPath)
        .set('Cookie', cookie)
        .set('Origin', settings.CONSOLE_PUBLIC_ORIGIN)
        .expect(403);

      scopes = [];
      await list()
        .expect(200)
        .expect(({ body, text }) => {
          expect(body).toMatchObject({
            source: 'console',
            worksEnabled: false,
          });
          expect(text).not.toContain(staffId);
        });
      expect(directory).toHaveBeenCalledTimes(1);
    } finally {
      fetchMock.mockRestore();
      for (const [key, value] of Object.entries(previous))
        config.set(key, value);
      await prisma.consoleSession.deleteMany({ where: { hash } });
      await prisma.consoleMembership.update({
        where: membership,
        data: { permissions: [...viewer.permissions] },
      });
    }
  });

  it('uses the Works common binding for live access and revokes only that binding on logout', async () => {
    const config = app.get(ConfigService);
    const settings = {
      CONSOLE_WORKS_SSO_ENABLED: 'true',
      CONSOLE_WORKS_COMMON_API_ENABLED: 'true',
      CONSOLE_PUBLIC_ORIGIN: 'https://console.test',
      WORKS_PUBLIC_ORIGIN: 'https://works.test',
      WORKS_API_ORIGIN: 'https://works-api.test',
      WORKS_CONSOLE_IDENTITY_ISSUER: 'https://issuer.test',
      WORKS_CONSOLE_CLIENT_ID: 'console-client',
      WORKS_CONSOLE_CLIENT_SECRET: 'server-only-secret',
    };
    const previous = Object.fromEntries(
      Object.keys(settings).map((key) => [key, config.get<string>(key)]),
    );
    const actor = identities.get('admin-a')!;
    const code = 'c'.repeat(43);
    let bindingId = randomUUID();
    let role = 'ADMIN';
    let issuer = settings.WORKS_CONSOLE_IDENTITY_ISSUER;
    let status = 200;
    const revoked: string[] = [];
    const mock = jest
      .spyOn(globalThis, 'fetch')
      .mockImplementation((input, init) => {
        if (!(input instanceof URL))
          throw new Error('Unexpected Works request');
        const url = input;
        const headers = new Headers(init?.headers);
        expect(url.origin).toBe(settings.WORKS_API_ORIGIN);
        expect(headers.get('authorization')).toBe(
          'Basic ' +
            Buffer.from('console-client:server-only-secret').toString('base64'),
        );
        const endpoint = url.pathname.split('/').at(-1);
        expect(url.pathname).toBe('/api/v1/integrations/v1/' + endpoint);
        const payload = {
          contractVersion: WORKS_COMMON_VERSION,
          bindingId,
          identityIssuer: issuer,
          userId: actor.worksUserId,
          tenantId: actor.worksOrganizationId,
          membershipRole: role,
          accessContext: { mode: 'MEMBER' },
          scopes: ['company-directory:read'],
          checkedAt: new Date().toISOString(),
          expiresAt: new Date(Date.now() + 180_000).toISOString(),
        };
        if (endpoint === 'exchange') {
          expect(init?.method).toBe('POST');
          if (typeof init?.body !== 'string')
            throw new Error('Missing Works request body');
          expect(JSON.parse(init.body)).toEqual({
            contractVersion: WORKS_COMMON_VERSION,
            code,
            redirectUri:
              settings.CONSOLE_PUBLIC_ORIGIN + '/console/auth/callback',
          });
          return Promise.resolve(Response.json(payload));
        }
        expect(headers.get('x-delegation-binding')).toBe(bindingId);
        expect(headers.get('x-contract-version')).toBe(WORKS_COMMON_VERSION);
        if (endpoint === 'identity') {
          expect(init?.method).toBe('GET');
          return Promise.resolve(
            Response.json({
              user: {
                userId: actor.worksUserId,
                name: 'Company-specific name',
                position: null,
              },
              tenant: {
                tenantId: actor.worksOrganizationId,
                name: 'Works company name',
              },
              accessMode: 'MEMBER',
            }),
          );
        }
        expect(init?.method).toBe('POST');
        if (typeof init?.body !== 'string')
          throw new Error('Missing Works request body');
        expect(JSON.parse(init.body)).toEqual({
          contractVersion: WORKS_COMMON_VERSION,
        });
        if (endpoint === 'revoke') {
          revoked.push(bindingId);
          return Promise.resolve(new Response(null, { status: 204 }));
        }
        expect(endpoint).toBe('introspect');
        if (status !== 200)
          return Promise.resolve(
            new Response(null, {
              status,
              headers: { 'retry-after': '12' },
            }),
          );
        return Promise.resolve(Response.json({ active: true, ...payload }));
      });

    async function callback(expected: number) {
      const login = await request(server)
        .get('/console-api/v1/auth/login')
        .expect(302);
      const state = new URL(String(login.headers.location)).searchParams.get(
        'state',
      );
      return request(server)
        .get('/console-api/v1/auth/callback')
        .query({ code, state })
        .set('Cookie', `hj_console_state=${state}`)
        .expect(expected);
    }

    try {
      for (const [key, value] of Object.entries(settings))
        config.set(key, value);
      issuer = 'https://another-issuer.test';
      await callback(401);
      issuer = settings.WORKS_CONSOLE_IDENTITY_ISSUER;
      const login = await callback(302);
      const getSessionCookie = (response: typeof login) =>
        (response.headers['set-cookie'] as unknown as string[])
          .find((cookie) => cookie.startsWith('hj_console_session='))!
          .split(';')[0];
      const cookie = getSessionCookie(login);
      const session = () =>
        request(server)
          .get('/console-api/v1/auth/session')
          .set('Cookie', cookie);
      await session()
        .expect(200)
        .expect(({ body, text }) => {
          expect(body).toMatchObject({
            displayName: 'Company-specific name',
            organizationName: 'Works company name',
            organizationId: actor.organizationId,
          });
          expect(text).not.toContain(bindingId);
        });
      expect(String(login.headers['set-cookie'])).not.toContain(bindingId);
      status = 503;
      await session().expect(503);
      status = 429;
      await session().expect(429);
      status = 200;
      await session().expect(200);
      role = 'MEMBER';
      await session().expect(401);
      role = 'ADMIN';
      await session().expect(401);
      bindingId = randomUUID();
      const nextCookie = getSessionCookie(await callback(302));
      await request(server)
        .post('/console-api/v1/auth/logout')
        .set('Origin', settings.CONSOLE_PUBLIC_ORIGIN)
        .set('Cookie', nextCookie)
        .expect(204);
      expect(revoked).toEqual([bindingId]);
      await request(server)
        .get('/console-api/v1/auth/session')
        .set('Cookie', nextCookie)
        .expect(401);
    } finally {
      mock.mockRestore();
      for (const [key, value] of Object.entries(previous))
        config.set(key, value);
    }
  });

  it('exchanges Works SSO once, enforces browser state and origin, and revokes DB sessions', async () => {
    const config = app.get(ConfigService);
    config.set('CONSOLE_WORKS_SSO_ENABLED', 'true');
    config.set('CONSOLE_PUBLIC_ORIGIN', 'https://console.test');
    config.set('WORKS_PUBLIC_ORIGIN', 'https://works.test');
    config.set('WORKS_API_ORIGIN', 'https://works-api.test');
    config.set('WORKS_CONSOLE_CLIENT_ID', 'console-client');
    config.set('WORKS_CONSOLE_CLIENT_SECRET', 'server-only-secret');
    const identity = identities.get('admin-a')!;
    const payload = {
      userId: identity.worksUserId,
      tenantId: identity.worksOrganizationId,
      membershipRole: 'ADMIN',
      user: {
        id: identity.worksUserId,
        email: 'admin@example.com',
        displayName: 'Works Admin',
      },
      tenant: {
        id: identity.worksOrganizationId,
        name: 'Organization A',
        slug: 'org-a',
      },
      expiresAt: new Date(Date.now() + 300_000).toISOString(),
    };
    const fetchMock = jest
      .spyOn(globalThis, 'fetch')
      .mockImplementation(() =>
        Promise.resolve(new Response(JSON.stringify(payload), { status: 200 })),
      );
    try {
      const login = await request(server)
        .get('/console-api/v1/auth/login')
        .expect(302);
      const location = new URL(String(login.headers.location));
      expect(location.origin).toBe('https://works.test');
      const state = location.searchParams.get('state')!;
      const stateCookie = `hj_console_state=${state}`;
      expect(String(login.headers['set-cookie'])).toContain('HttpOnly');
      expect(String(login.headers['set-cookie'])).toContain('Secure');
      await request(server)
        .get(`/console-api/v1/auth/callback?code=code&state=${state}`)
        .expect(401);
      const callback = await request(server)
        .get(`/console-api/v1/auth/callback?code=code&state=${state}`)
        .set('Cookie', stateCookie)
        .expect(302);
      const cookies = callback.headers['set-cookie'] as unknown as string[];
      const sessionCookie = cookies
        .find((cookie) => cookie.startsWith('hj_console_session='))!
        .split(';')[0];
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(JSON.stringify(callback.body)).not.toContain('server-only-secret');
      await request(server)
        .get(`/console-api/v1/auth/callback?code=code&state=${state}`)
        .set('Cookie', stateCookie)
        .expect(401);
      expect(fetchMock).toHaveBeenCalledTimes(1);
      const session = await request(server)
        .get('/console-api/v1/auth/session')
        .set('Cookie', sessionCookie)
        .expect(200);
      expect(session.body).toMatchObject({
        authenticationSource: 'works-session',
        organizationId: identity.organizationId,
      });
      await request(server)
        .get('/console-api/v1/apps')
        .set('Cookie', sessionCookie)
        .expect(200);
      await request(server)
        .post('/console-api/v1/apps')
        .set('Cookie', sessionCookie)
        .set('Origin', 'https://evil.test')
        .send({ appname: 'Blocked' })
        .expect(403);
      await request(server)
        .post('/console-api/v1/auth/logout')
        .set('Cookie', sessionCookie)
        .expect(403);
      await prisma.consoleMembership.update({
        where: { id: identity.membershipId },
        data: { status: 'REMOVED' },
      });
      await request(server)
        .get('/console-api/v1/auth/session')
        .set('Cookie', sessionCookie)
        .expect(401);
      await prisma.consoleMembership.update({
        where: { id: identity.membershipId },
        data: { status: 'ACTIVE' },
      });
      await request(server)
        .get('/console-api/v1/auth/session')
        .set('Cookie', sessionCookie)
        .expect(401);
      const nextLogin = await request(server)
        .get('/console-api/v1/auth/login')
        .expect(302);
      const nextState = new URL(
        String(nextLogin.headers.location),
      ).searchParams.get('state')!;
      const race = await Promise.all(
        [0, 1].map(() =>
          request(server)
            .get(
              `/console-api/v1/auth/callback?code=next-code&state=${nextState}`,
            )
            .set('Cookie', `hj_console_state=${nextState}`),
        ),
      );
      expect(race.map((result) => result.status).sort()).toEqual([302, 401]);
      const freshCookie = (
        race.find((result) => result.status === 302)!.headers[
          'set-cookie'
        ] as unknown as string[]
      )
        .find((cookie) => cookie.startsWith('hj_console_session='))!
        .split(';')[0];
      await request(server)
        .get('/console-api/v1/auth/session')
        .set('Cookie', freshCookie)
        .expect(200);
      await request(server)
        .post('/console-api/v1/auth/logout')
        .set('Cookie', freshCookie)
        .set('Origin', 'https://console.test')
        .expect(204);
      await request(server)
        .get('/console-api/v1/auth/session')
        .set('Cookie', freshCookie)
        .expect(401);
      const expireLogin = await request(server)
        .get('/console-api/v1/auth/login')
        .expect(302);
      const expireState = new URL(
        String(expireLogin.headers.location),
      ).searchParams.get('state')!;
      const expiring = await request(server)
        .get(
          `/console-api/v1/auth/callback?code=expire-code&state=${expireState}`,
        )
        .set('Cookie', `hj_console_state=${expireState}`)
        .expect(302);
      const expiredCookie = (
        expiring.headers['set-cookie'] as unknown as string[]
      )
        .find((cookie) => cookie.startsWith('hj_console_session='))!
        .split(';')[0];
      await prisma.consoleSession.updateMany({
        where: { membershipId: identity.membershipId },
        data: { expiresAt: new Date(Date.now() - 1000) },
      });
      await request(server)
        .get('/console-api/v1/auth/session')
        .set('Cookie', expiredCookie)
        .expect(401);
    } finally {
      fetchMock.mockRestore();
      config.set('CONSOLE_WORKS_SSO_ENABLED', 'false');
    }
  });

  it('scopes model settings, app defaults and Playground execution to the organization', async () => {
    const config = app.get(ConfigService);
    const previousDefault = config.get<string>('BEDROCK_MODEL_ID');
    const previousCatalog = config.get<string>('CONSOLE_GENERATION_MODEL_IDS');
    const primary = 'test.generation-primary-v1';
    const alternate = 'test.generation-alternate-v1';
    config.set('BEDROCK_MODEL_ID', primary);
    config.set('CONSOLE_GENERATION_MODEL_IDS', alternate);
    const generate = jest.spyOn(app.get(KnowledgeService), 'createRagResponse');
    generate.mockResolvedValue({ answer: 'fixture' } as Awaited<
      ReturnType<KnowledgeService['createRagResponse']>
    >);
    const settingsPath = '/console-api/v1/model-settings';
    const playgroundPath = '/console-api/v1/playground/answers';
    try {
      const allModels = await request(server)
        .get(settingsPath)
        .set(as('viewer-a'))
        .expect(200);
      expect(allModels.body).toMatchObject({
        serverDefaultModelId: primary,
        modelIds: [],
        allowedModelIds: [primary, alternate],
      });
      await request(server)
        .patch(settingsPath)
        .set(as('viewer-a'))
        .send({ modelIds: [primary] })
        .expect(403);
      await request(server)
        .patch(settingsPath)
        .set(as('admin-a'))
        .send({ modelIds: ['unapproved'] })
        .expect(400);

      const created = await request(server)
        .post('/console-api/v1/apps')
        .set(as('admin-a'))
        .send({ appname: 'Model scope fixture' })
        .expect(201);
      const id = (created.body as { id: string }).id;
      const path = `/console-api/v1/apps/${id}`;
      const issued = await request(server)
        .post(`${path}/credentials`)
        .set(as('admin-a'))
        .send({ ttlDays: 30 })
        .expect(201);
      const appkey = (issued.body as { appkey: string }).appkey;
      await request(server)
        .patch(path)
        .set(as('admin-a'))
        .send({ defaultModelId: alternate })
        .expect(200);
      await request(server)
        .patch(settingsPath)
        .set(as('admin-a'))
        .send({ modelIds: [primary] })
        .expect(200);
      const settingsB = await request(server)
        .get(settingsPath)
        .set(as('admin-b'))
        .expect(200);
      expect(settingsB.body).toMatchObject({
        modelIds: [],
        allowedModelIds: [primary, alternate],
      });

      await request(server)
        .patch(path)
        .set(as('admin-a'))
        .send({ defaultModelId: alternate })
        .expect(400);
      const unchanged = await request(server)
        .patch(path)
        .set(as('admin-a'))
        .send({ remark: 'Other fields can still be edited' })
        .expect(200);
      expect(unchanged.body).toMatchObject({ defaultModelId: alternate });

      const input = { query: 'Synthetic model scope test', modelId: primary };
      await request(server)
        .post(playgroundPath)
        .set('appkey', appkey)
        .send(input)
        .expect(401);
      await request(server)
        .post(playgroundPath)
        .set(as('admin-a'))
        .send(input)
        .expect(401);
      await request(server)
        .post(playgroundPath)
        .set(as('admin-b'))
        .set('appkey', appkey)
        .send(input)
        .expect(404);
      await request(server)
        .post(playgroundPath)
        .set(as('admin-a'))
        .set('appkey', appkey)
        .set('x-console-playground-app-id', appB.id)
        .send(input)
        .expect(404);
      await request(server)
        .post(playgroundPath)
        .set(as('admin-a'))
        .set('appkey', appkey)
        .send({ query: input.query })
        .expect(400);
      await request(server)
        .post(playgroundPath)
        .set(as('admin-a'))
        .set('appkey', appkey)
        .send({ ...input, modelId: alternate })
        .expect(400);
      expect(generate).not.toHaveBeenCalled();

      await request(server)
        .post(playgroundPath)
        .set(as('admin-a'))
        .set('appkey', appkey)
        .set('x-console-playground-app-id', id)
        .send(input)
        .expect(200);
      expect(generate.mock.calls[0][0]).toMatchObject({ modelId: primary });
      expect(generate.mock.calls[0][1]).toMatchObject({ id });
      const stillAlternate = await request(server)
        .get(path)
        .set(as('admin-a'))
        .expect(200);
      expect(stillAlternate.body).toMatchObject({ defaultModelId: alternate });
      const cleared = await request(server)
        .patch(path)
        .set(as('admin-a'))
        .send({ defaultModelId: null })
        .expect(200);
      expect(cleared.body).toMatchObject({ defaultModelId: null });
      await request(server)
        .post(playgroundPath)
        .set(as('admin-a'))
        .set('appkey', appkey)
        .send({ query: input.query })
        .expect(200);
      expect(generate.mock.calls[1][0]).toMatchObject({ modelId: primary });
    } finally {
      generate.mockRestore();
      config.set('BEDROCK_MODEL_ID', previousDefault);
      config.set('CONSOLE_GENERATION_MODEL_IDS', previousCatalog);
    }
  });
});
