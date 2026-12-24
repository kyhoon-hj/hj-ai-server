// Loopback-only interactive acceptance environment. Run from the HJ repository root after building.
import 'reflect-metadata';
import { randomBytes, createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { createServer } from 'node:http';
import { ConfigModule } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import { ConsoleAppsModule } from '../../dist/src/console/apps/console-apps.module.js';
import { AmanoAuthModule } from '../../dist/src/amano/amano-auth.module.js';
import { SecurityModule } from '../../dist/src/security/security.module.js';
import { PrismaService } from '../../dist/src/prisma/prisma.service.js';
import { ConsoleWorksAuthService } from '../../dist/src/console/security/console-works-auth.service.js';
import { CONSOLE_IDENTITY_CONTEXT_RESOLVER } from '../../dist/src/console/security/console-identity-context.resolver.js';
import { createConsoleWebServer } from '../../console-web/server.mjs';

const appId = 'a6060000-0000-4000-8000-000000000006';
const organizationId = '06000000-0000-4000-8000-000000000001';
const privateDir = 'work/policy-06-local';
await mkdir(privateDir, { recursive: true });
const passwordFile = privateDir + '/db-password';
try {
  await writeFile(passwordFile, randomBytes(32).toString('hex'), { flag: 'wx', mode: 0o600 });
} catch (error) { if (error.code !== 'EEXIST') throw error; }
const password = await readFile(passwordFile, 'utf8');
if (!/^[a-f0-9]{64}$/.test(password)) throw new Error('Invalid local DB configuration');
const options = { stdio: 'inherit', windowsHide: true };
execFileSync('docker', ['compose', '-f', 'test/amano-policy/compose.local.yml', 'up', '-d', '--wait'], {
  ...options, env: { ...process.env, HJ_POLICY06_DB_PASSWORD: password },
});
Object.assign(process.env, {
  NODE_ENV: 'development', ENABLE_CONSOLE_DEV_IDENTITY: 'false', CONSOLE_WORKS_SSO_ENABLED: 'true',
  CONSOLE_PUBLIC_ORIGIN: 'http://127.0.0.1:11006',
  WORKS_PUBLIC_ORIGIN: 'https://works.invalid', WORKS_API_ORIGIN: 'https://works.invalid',
  WORKS_CONSOLE_CLIENT_ID: 'policy06-local', WORKS_CONSOLE_CLIENT_SECRET: randomBytes(32).toString('hex'),
  AMANO_SCOPE_ENABLED: 'true', AMANO_POLICY_SOURCE: 'database', AMANO_SCOPE_APP_ID: appId,
  AMANO_SCOPE_ORGANIZATION_ID: organizationId, AWS_REGION: 'ap-northeast-2',
  KNOWLEDGE_INDEX_WORKER_ENABLED: 'false', JEV_AI_RAG_MODE: 'off',
  DATABASE_URL: 'postgresql://hjpolicy06:' + password + '@127.0.0.1:15406/hj_policy06',
});
execFileSync(process.execPath, ['node_modules/prisma/build/index.js', 'migrate', 'deploy'], options);

const module = await Test.createTestingModule({
  imports: [ConfigModule.forRoot({ isGlobal: true, ignoreEnvFile: true }), SecurityModule, ConsoleAppsModule, AmanoAuthModule],
}).overrideProvider(CONSOLE_IDENTITY_CONTEXT_RESOLVER).useFactory({
  inject: [ConsoleWorksAuthService],
  factory: (sessions) => ({ async resolve(req) {
    const identity = await sessions.resolve(req);
    return identity && { ...identity, authenticationSource: 'test-fixture' };
  } }),
}).compile();
const api = module.createNestApplication({ logger: false });
await api.listen(0, '127.0.0.1');
const db = api.get(PrismaService);
const now = new Date();
await db.consoleOrganization.upsert({
  where: { id: organizationId }, update: {}, create: {
    id: organizationId, worksOrganizationId: organizationId, displayName: 'AMANO 06 로컬', lastSyncedAt: now,
  },
});

for (const [port, displayName, permission, suffix] of [
  [11006, '06 시험 작성자', 'policies:write', '2'],
  [11007, '06 시험 승인자', 'policies:approve', '3'],
]) {
  const id = '06000000-0000-4000-8000-00000000000' + suffix;
  const identity = await db.consoleIdentity.upsert({
    where: { id }, update: {}, create: { id, worksUserId: id, displayName, lastSyncedAt: now },
  });
  const rights = ['apps:read', 'policies:read', permission];
  const membership = await db.consoleMembership.upsert({
    where: { organizationId_identityId: { organizationId, identityId: id } },
    update: { permissions: rights }, create: {
      identityId: identity.id, organizationId, worksRole: 'MEMBER', permissions: rights, lastSyncedAt: now,
    },
  });
  if (permission === 'policies:write') {
    await db.appInfo.upsert({
      where: { id: appId }, update: {}, create: { id: appId, appcode: 'AMANO_POLICY_06', appname: 'AMANO 정책 06 로컬 검수',
        consoleOwnership: { create: { organizationId, createdByIdentityId: id } } },
    });
  }
  const token = randomBytes(32).toString('base64url');
  await db.consoleSession.create({ data: {
    hash: createHash('sha256').update(token).digest('hex'), membershipId: membership.id, worksRole: membership.worksRole,
    expiresAt: new Date(Date.now() + 24 * 3600_000),
  } });
  const handler = createConsoleWebServer({ aiServerOrigin: await api.getUrl() }).listeners('request')[0];
  const origin = 'http://127.0.0.1:' + port;
  const web = createServer((req, res) => {
    if (req.headers.host !== '127.0.0.1:' + port || (req.headers.origin && req.headers.origin !== origin) ||
      (!['HEAD', 'GET'].includes(req.method) && req.headers.origin !== origin) ||
      (req.headers['sec-fetch-site'] === 'cross-site' && req.headers['sec-fetch-mode'] !== 'navigate')) {
      res.writeHead(403).end();
      return;
    }
    if (req.url.startsWith('/console-api/v1/auth/') && req.url !== '/console-api/v1/auth/session' ||
        req.url.startsWith('/console/auth/')) { res.writeHead(404).end(); return; }
    req.headers.cookie = 'hj_console_session=' + token;
    if (req.headers.origin) req.headers.origin = process.env.CONSOLE_PUBLIC_ORIGIN;
    void handler(req, res);
  });
  await new Promise((resolve, reject) => web.once('error', reject).listen(port, '127.0.0.1', resolve));
  console.log(displayName, origin + '/console/apps/' + appId + '/policies');
}
