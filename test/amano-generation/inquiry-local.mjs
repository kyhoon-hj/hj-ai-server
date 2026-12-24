import 'reflect-metadata';
import {
  createHash,
  randomBytes,
  randomUUID,
  timingSafeEqual,
} from 'node:crypto';
import { appendFile, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';

export const root = new URL('../../work/amano14-inquiry/', import.meta.url);
export const origin = 'https://127.0.0.1:15417';
export const model = 'fixture-model-a';
export const excerpt =
  '시험 정기권 환불 신청 안내\r\n  관리실 방문 또는 앱 문의로 접수합니다.  ';
const expectedHash =
  '456f0e24c63f9c0f85e3f9b16bd21795b383584bde2e82639c246174a471b015';
export const digest = (value) =>
  createHash('sha256').update(value, 'utf8').digest('hex');
const secret = () => randomBytes(32).toString('base64url');
const file = (name) => new URL(name, root);
export const read = async (name) =>
  JSON.parse(await readFile(file(name), 'utf8'));
const channels = {
  INTENT: {
    path: '/v1/amano/inquiry-decisions',
    scope: 'CUSTOMER:inquiry:decide',
  },
  ASSIST: { path: '/v1/amano/inquiry-drafts', scope: 'ADMIN:inquiry:draft' },
};

export async function replace(name, value) {
  const tmp = file(`${name}.${randomUUID()}.tmp`);
  await writeFile(tmp, JSON.stringify(value, null, 2) + '\n', {
    flag: 'wx',
    mode: 0o600,
  });
  try {
    await rename(tmp, file(name));
  } finally {
    await rm(tmp, { force: true });
  }
}

export async function dbUrl() {
  const url = new URL(await readFile(file('db-url'), 'utf8'));
  if (
    url.protocol !== 'postgresql:' ||
    url.hostname !== '127.0.0.1' ||
    url.port !== '15418' ||
    url.username !== 'hj_inquiry_fixture' ||
    !/^[a-f0-9]{64}$/.test(url.password) ||
    !/^\/queue_e2e_[a-f0-9]{32}$/.test(url.pathname) ||
    url.search ||
    url.hash
  ) {
    throw new Error('Invalid dedicated database');
  }
  return url.href;
}

async function load(signingKey, channelConfig) {
  // The Nest process receives these values only from the dedicated fixture directory.
  for (const name of Object.keys(process.env)) {
    if (/^(AWS_|AMANO_|BEDROCK_|APPKEY_)/i.test(name)) delete process.env[name];
  }
  Object.assign(process.env, {
    DATABASE_URL: await dbUrl(),
    NODE_ENV: 'test',
    APPKEY_JWT_SECRET: signingKey,
    BEDROCK_MODEL_ID: model,
    APPKEY_TTL_DAYS: '1',
    ...channelConfig,
  });
  const compiled = (name) => import(new URL(`dist/src/${name}.js`, root).href);
  const [
    { ConfigModule },
    { Test },
    { AmanoAuthModule },
    { BedrockService },
    { AppInfoService },
    { PrismaService },
    { SecurityModule },
    { AwsMetricsInterceptor },
    { StructuredHttpExceptionFilter },
  ] = await Promise.all([
    import('@nestjs/config'),
    import('@nestjs/testing'),
    compiled('amano/amano-auth.module'),
    compiled('bedrock/bedrock.service'),
    compiled('app-info/app-info.service'),
    compiled('prisma/prisma.service'),
    compiled('security/security.module'),
    compiled('common/http/aws-metrics.interceptor'),
    compiled('common/http/structured-http-exception.filter'),
  ]);
  const module = await Test.createTestingModule({
    imports: [
      ConfigModule.forRoot({ isGlobal: true, ignoreEnvFile: true }),
      SecurityModule,
      AmanoAuthModule,
    ],
  })
    .setLogger(false)
    .overrideProvider(BedrockService)
    .useValue(fixtureModel)
    .compile();
  if (module.get(BedrockService) !== fixtureModel)
    throw new Error('Model double missing');
  return {
    module,
    PrismaService,
    AppInfoService,
    AwsMetricsInterceptor,
    StructuredHttpExceptionFilter,
  };
}

const fixtureModel = {
  async converseOnce(input) {
    if (input.modelId !== model) throw new Error('Invalid fixture model');
    const { question, options, lines } = JSON.parse(
      input.messages[0].content[0].text,
    );
    let labels;
    if (Array.isArray(options)) {
      labels = options.length === 1 ? [options[0].id] : ['HUMAN_REVIEW'];
    } else if (Array.isArray(lines)) {
      labels = lines.length
        ? ['ALLOWED', ...lines.map((line) => line.id)]
        : ['HUMAN_REVIEW'];
    } else {
      throw new Error('Invalid fixture payload');
    }
    await appendFile(file('dispatch.log'), options ? 'INTENT\n' : 'ASSIST\n', {
      mode: 0o600,
    });
    if (
      question === '합성 응답 유실 확인' ||
      question === '합성 처리 중 철회 확인'
    )
      await delay(1200);
    return {
      stopReason: 'end_turn',
      output: { message: { content: [{ text: JSON.stringify(labels) }] } },
      usage: { inputTokens: 100, outputTokens: 10, totalTokens: 110 },
    };
  },
};

async function initialize() {
  if (digest(excerpt) !== expectedHash)
    throw new Error('Fixture content hash mismatch');
  const signingKey = secret();
  const appId = randomUUID();
  const organizationId = randomUUID();
  const { module, PrismaService, AppInfoService } = await load(signingKey, {});
  const db = module.get(PrismaService);
  const apps = module.get(AppInfoService);
  try {
    const app = {
      id: appId,
      appname: 'AMANO Inquiry HTTPS Fixture',
      appcode: appId,
    };
    const intentKey = apps.createAppKeyMaterial(app, 1);
    const assistKey = apps.createAppKeyMaterial(app, 1);
    const now = new Date();
    const expiry = new Date(
      Math.floor(intentKey.expiresAt.getTime() / 1000) * 1000,
    );
    const expiresAt = expiry.toISOString();
    const server = { signingKey, appId, organizationId, expiresAt, grants: {} };
    const client = {
      AMANO_DESK_HJ_INQUIRY_ORIGIN: origin,
      AMANO_DESK_HJ_INQUIRY_APP_ID: appId,
      AMANO_DESK_HJ_INQUIRY_ORGANIZATION_ID: organizationId,
      AMANO_DESK_HJ_INQUIRY_PROMPT_VERSION: 'r1',
    };
    for (const [name, key] of Object.entries({
      INTENT: intentKey,
      ASSIST: assistKey,
    })) {
      const token = secret();
      const binding = digest(
        [channels[name].scope, organizationId, appId].join(':'),
      );
      server.grants[name] = {
        keyHash: digest(key.appkey),
        tokenHash: digest([binding, expiresAt, token].join(':')),
      };
      const prefix = `AMANO_DESK_HJ_${name}_`;
      Object.assign(client, {
        [prefix + 'APP_KEY']: key.appkey,
        [prefix + 'TOKEN']: token,
        [prefix + 'MODEL']: model,
        [prefix + 'EXPIRES_AT']: expiresAt,
      });
    }
    await db.$transaction(async (tx) => {
      if (await tx.appInfo.count())
        throw new Error('Initialization requires an empty dedicated database');
      const identity = await tx.consoleIdentity.create({
        data: {
          worksUserId: randomUUID(),
          displayName: 'Synthetic inquiry issuer',
          lastSyncedAt: now,
        },
      });
      await tx.consoleOrganization.create({
        data: {
          id: organizationId,
          worksOrganizationId: randomUUID(),
          displayName: 'Synthetic AMANO inquiry',
          lastSyncedAt: now,
          generationModelIds: [model],
        },
      });
      await tx.appInfo.create({
        data: {
          ...app,
          appkeyId: assistKey.credentialId,
          appkeyHash: assistKey.appkeyHash,
          appkeyExpiresAt: expiry,
          appkeyRotatedAt: assistKey.issuedAt,
          // Use the existing previous-key slot to keep two signed keys on the same app.
          previousAppkeyId: intentKey.credentialId,
          previousAppkeyHash: intentKey.appkeyHash,
          previousAppkeyIssuedAt: intentKey.issuedAt,
          previousAppkeyValidUntil: expiry,
          defaultModelId: model,
          monthlyRequestLimit: 200,
          monthlyTokenLimit: 1000000,
        },
      });
      await tx.consoleAppOwnership.create({
        data: {
          appInfoId: appId,
          organizationId,
          createdByIdentityId: identity.id,
        },
      });
    });
    await publish({
      organizationId,
      appId,
      version: 'v3',
      sha256: expectedHash,
      active: true,
      from: now.toISOString(),
      until: expiresAt,
    });
    await replace('local.client', client);
    await replace('server.json', server);
    console.log('Initialized dedicated inquiry app and export');
  } finally {
    await module.close();
  }
}

async function publish(row) {
  await replace('approvals.internal.json', [row]);
  const { organizationId, appId, version, sha256, active, from, until } = row;
  await replace('approvals.export.json', [
    { organizationId, appId, version, sha256, active, from, until },
  ]);
}

async function revoke() {
  const { appId, organizationId } = await read('server.json');
  const [row] = await read('approvals.export.json');
  if (
    row?.appId !== appId ||
    row.organizationId !== organizationId ||
    row.sha256 !== expectedHash ||
    row.version !== 'v3'
  ) {
    throw new Error('Unexpected fixture approval');
  }
  await publish({ ...row, active: false });
  console.log('Revoked dedicated approval and replaced export');
}

async function serve() {
  const cfg = await read('server.json');
  const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
  const hex = /^[a-f0-9]{64}$/;
  if (
    !uuid.test(cfg.appId) ||
    !uuid.test(cfg.organizationId) ||
    !/^[\w-]{43}$/.test(cfg.signingKey) ||
    !(Date.parse(cfg.expiresAt) > Date.now())
  ) {
    throw new Error('Missing or expired dedicated configuration');
  }
  const channelConfig = {
    AMANO_SCOPE_APP_ID: cfg.appId,
    AMANO_SCOPE_ORGANIZATION_ID: cfg.organizationId,
    AMANO_ASSIST_APPROVAL_PATH: fileURLToPath(file('approvals.internal.json')),
  };
  for (const name of Object.keys(channels)) {
    const grant = cfg.grants?.[name];
    if (!hex.test(grant?.keyHash) || !hex.test(grant?.tokenHash))
      throw new Error('Missing channel grant');
    Object.assign(channelConfig, {
      [`AMANO_${name}_ENABLED`]: 'true',
      [`AMANO_${name}_MODEL_ID`]: model,
      [`AMANO_${name}_TOKEN_SHA256`]: grant.tokenHash,
      [`AMANO_${name}_TOKEN_EXPIRES_AT`]: cfg.expiresAt,
    });
  }
  if (cfg.grants.INTENT.keyHash === cfg.grants.ASSIST.keyHash)
    throw new Error('Duplicate fixture app key');
  const { module, AwsMetricsInterceptor, StructuredHttpExceptionFilter } =
    await load(cfg.signingKey, channelConfig);
  const app = module.createNestApplication({
    logger: false,
    httpsOptions: {
      key: await readFile(file('server-key.pem')),
      cert: await readFile(file('server.pem')),
      minVersion: 'TLSv1.2',
    },
  });
  app.use((req, res, next) => {
    const name = Object.keys(channels).find(
      (channel) => channels[channel].path === req.url,
    );
    if (req.method !== 'POST' || !name) return res.status(404).end();
    res.setHeader('Cache-Control', 'no-store');
    const [key] = req.headersDistinct['x-app-key'] ?? [];
    // Bind the separately issued app keys to their fixture paths before normal HJ authentication.
    if (
      !key ||
      !timingSafeEqual(
        Buffer.from(digest(key), 'hex'),
        Buffer.from(cfg.grants[name].keyHash, 'hex'),
      )
    ) {
      return res.status(401).json({ statusCode: 401, message: 'Unauthorized' });
    }
    next();
  });
  app.useGlobalInterceptors(new AwsMetricsInterceptor());
  app.useGlobalFilters(new StructuredHttpExceptionFilter());
  const marker = randomUUID();
  const shutdown = file(`stop-${marker}`);
  let watcher;
  try {
    await app.listen(15417, '127.0.0.1');
    await replace('ready.json', { pid: process.pid, origin, marker });
    console.log('Dedicated inquiry HTTPS ready');
    await new Promise((resolve) => {
      process.once('SIGINT', resolve);
      process.once('SIGTERM', resolve);
      watcher = setInterval(async () => {
        if (await readFile(shutdown).catch(() => null)) resolve();
      }, 250);
    });
  } finally {
    clearInterval(watcher);
    await app.close();
    if ((await read('ready.json').catch(() => null))?.marker === marker) {
      await rm(file('ready.json'), { force: true });
    }
    await rm(shutdown, { force: true });
  }
}

async function stop() {
  const active = await read('ready.json');
  if (!/^[a-f0-9-]{36}$/.test(active.marker))
    throw new Error('Invalid shutdown marker');
  await writeFile(file(`stop-${active.marker}`), '', { mode: 0o600 });
  for (let attempt = 0; attempt < 60; attempt++) {
    if (
      (await read('ready.json').catch(() => null))?.marker !== active.marker
    ) {
      console.log('Dedicated inquiry HTTPS stopped');
      return;
    }
    await delay(250);
  }
  throw new Error('Dedicated server did not stop');
}

if (
  process.argv[1] &&
  pathToFileURL(process.argv[1]).href === import.meta.url
) {
  const command = process.argv[2];
  try {
    if (command === 'init') await initialize();
    else if (command === 'serve') await serve();
    else if (command === 'stop') await stop();
    else if (command === 'revoke') await revoke();
    else throw new Error('Unknown command');
  } catch {
    console.error(
      'Dedicated inquiry command failed. Check the private configuration, database, build and port.',
    );
    process.exitCode = 1;
  }
}
