import 'reflect-metadata';
import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
import { ConfigModule } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import { AmanoAuthModule } from '../../dist/src/amano/amano-auth.module.js';
import { SecurityModule } from '../../dist/src/security/security.module.js';
import { StructuredHttpExceptionFilter } from '../../dist/src/common/http/structured-http-exception.filter.js';
import { AwsMetricsInterceptor } from '../../dist/src/common/http/aws-metrics.interceptor.js';
import { faqGrant } from './faq-grant.mjs';

const base = process.env.AMANO_LOCAL_EVIDENCE_PATH;
assert.ok(base);
const db = new URL(process.env.DATABASE_URL);
assert.equal(db.hostname, '127.0.0.1');
assert.match(db.pathname, /^\/queue_e2e_[a-f0-9]{32}$/);
const server = JSON.parse(await readFile(base + '.server', 'utf8'));
if (process.argv.includes('--rotate')) {
  const client = JSON.parse(await readFile(base + '.client', 'utf8'));
  client.AMANO_DESK_HJ_TOKEN = randomBytes(32).toString('base64url');
  Object.assign(
    server,
    faqGrant({
      id: server.AMANO_SCOPE_APP_ID,
      organizationId: server.AMANO_SCOPE_ORGANIZATION_ID,
      faqToken: client.AMANO_DESK_HJ_TOKEN,
    }),
  );
  await writeFile(base + '.client', JSON.stringify(client));
  await writeFile(base + '.server', JSON.stringify(server));
}
Object.assign(process.env, server, {
  NODE_ENV: 'development',
  AMANO_SCOPE_ENABLED: 'false',
});
assert.equal(process.env.AWS_REGION, 'us-west-2');
assert.equal(process.env.BEDROCK_MODEL_ID, 'us.anthropic.claude-sonnet-4-6');
const module = await Test.createTestingModule({
  imports: [
    ConfigModule.forRoot({ isGlobal: true, ignoreEnvFile: true }),
    SecurityModule,
    AmanoAuthModule,
  ],
}).compile();
const app = module.createNestApplication({
  logger: false,
  httpsOptions: {
    key: await readFile(process.env.AMANO_LOCAL_TLS_KEY),
    cert: await readFile(process.env.NODE_EXTRA_CA_CERTS),
  },
});
const paths = new Set(['/v1/amano/faq-decisions']);
if (process.env.AMANO_INTENT_ENABLED === 'true')
  paths.add('/v1/amano/inquiry-decisions');
if (process.env.AMANO_ASSIST_ENABLED === 'true')
  paths.add('/v1/amano/inquiry-drafts');
app.use((req, res, next) => {
  if (req.method === 'POST' && paths.has(req.url)) next();
  else res.status(404).end();
});
app.useGlobalInterceptors(new AwsMetricsInterceptor());
app.useGlobalFilters(new StructuredHttpExceptionFilter());
await app.listen(15416, '127.0.0.1');
console.log('AMANO FAQ local HTTPS ready');
