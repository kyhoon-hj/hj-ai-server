import 'reflect-metadata';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { ConfigModule, ConfigService } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import { AmanoAuthModule } from '../../dist/src/amano/amano-auth.module.js';
import { AmanoSyntheticModel } from '../../dist/src/amano/amano-synthetic-model.js';
import { PrismaService } from '../../dist/src/prisma/prisma.service.js';
import { AppInfoService } from '../../dist/src/app-info/app-info.service.js';
import { BedrockService } from '../../dist/src/bedrock/bedrock.service.js';
import { runAwsRequest } from '../../dist/src/common/aws/aws-request-control.js';
import { ConsoleUsageModule } from '../../dist/src/console/usage/console-usage.module.js';
import { ConsoleAppsModule } from '../../dist/src/console/apps/console-apps.module.js';
import { CONSOLE_IDENTITY_CONTEXT_RESOLVER } from '../../dist/src/console/security/console-identity-context.resolver.js';
import { SecurityModule } from '../../dist/src/security/security.module.js';
import { AwsMetricsInterceptor } from '../../dist/src/common/http/aws-metrics.interceptor.js';
import { StructuredHttpExceptionFilter } from '../../dist/src/common/http/structured-http-exception.filter.js';

const url = new URL(process.env.DATABASE_URL);
if (
  !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname) ||
  !/^\/queue_e2e_[a-f0-9]{32}$/.test(url.pathname) ||
  !process.send
)
  throw new Error('Requires the isolated AMANO test runner');
const config = new ConfigService(process.env);
const model = new AmanoSyntheticModel(config);
const gates = new Map();
const consoleMode = process.env.AMANO_CONSOLE_GENERATION_ENABLED === 'true';
const live = consoleMode && process.env.AMANO_LOCAL_REAL_MODEL === 'true';
const inquiry = process.env.AMANO_INQUIRY_FIXTURE === 'true';
if (inquiry && (!consoleMode || live)) throw new Error('Inquiry fixture requires a model double');
let answer;
if (inquiry) process.on('message', msg=>{
  if(msg.answer){
    answer=msg.answer;
    process.send({kind:'configured'});
  }
});
const appId = process.env.AMANO_SCOPE_APP_ID,
  organizationId = process.env.AMANO_SCOPE_ORGANIZATION_ID;
let consoleIdentity;
const testModule = Test.createTestingModule({
  imports: [
    ConfigModule.forRoot({ isGlobal: true, ignoreEnvFile: true }),
    SecurityModule,
    AmanoAuthModule,
    ...(consoleMode ? [ConsoleAppsModule, ConsoleUsageModule] : []),
  ],
});
if (consoleMode) {
  testModule
    .overrideProvider(CONSOLE_IDENTITY_CONTEXT_RESOLVER)
    .useValue({
      resolve: (request) =>
        request.headers.authorization === 'Bearer ' + process.env.AMANO_TEST_CONSOLE_TOKEN
          ? consoleIdentity
          : null,
    });
}
if (consoleMode && !live) {
  testModule.overrideProvider(BedrockService)
    .useValue({
      async converseOnce(input, timeoutMs) {
        const payload = JSON.parse(input.messages[0].content[0].text);
        if (inquiry && (payload.options || payload.lines)) {
          const script=answer;
          process.send({kind:'inference'});
          if(script.timeout) return runAwsRequest(signal => new Promise((_,reject) => {
            signal.addEventListener('abort', () => reject(signal.reason), {once:true});
          }), {timeoutMs});
          if(script.wait) await new Promise(resolve=>gates.set('inquiry',resolve));
          if(script.error)throw Object.assign(new Error(),{name:script.error});
          const items=payload.options??payload.lines;
          const text=script.raw??JSON.stringify(script.labels.map(label=>
            typeof label==='number'?items[label]?.id:label));
          return {stopReason:'end_turn',output:{message:{content:[{text}]}},
            usage:script.noUsage?undefined:{inputTokens:100,outputTokens:10,totalTokens:110}};
        }
        if (payload.candidates) {
          const { question, candidates } = payload;
          if (question === 'timeout') {
            return runAwsRequest(signal => new Promise((_,reject) => {
              signal.addEventListener('abort', () => reject(signal.reason), {once:true});
            }), {timeoutMs});
          }
          if (question === 'delay') await new Promise(resolve => setTimeout(resolve, 250));
          if (question === 'reject') throw Object.assign(new Error(), { name: 'ValidationException' });
          if (question === 'lost') throw new Error();
          const text = JSON.stringify(Object.fromEntries(candidates.map(({id},i)=>[
            question === 'foreign' && !i ? 'foreign' : id,
            i === Number(process.env.AMANO_TEST_FAQ_INDEX) || question === 'multiple'
          ])));
          return { stopReason: 'end_turn', output: { message: { content: [{ text: question==='malformed' ? text+'!' : text }] } },
            usage: question === 'unknown' ? undefined : { inputTokens: 40, outputTokens: 10, totalTokens: 50 } };
        }
        const { question, required, evidence } = JSON.parse(input.messages[0].content[0].text);
        const id = /\[fixture:([a-z-]+)\]$/.exec(question)?.[1];
        process.send({ kind: 'dispatch', id, modelId: input.modelId });
        if (id === 'real-crash' || id === 'real-loss' || id === 'real-withdraw') {
          await new Promise((resolve) => gates.set(id, resolve));
        }
        if (id === 'real-rejected')
          throw Object.assign(new Error(), { name: 'ValidationException' });
        if (id === 'real-unknown') throw new Error('lost provider transport');
        const { sourceId } = evidence.find((entry) => entry.sourceId);
        const sentences = [...required, { sourceId }];
        if (id === 'real-foreign-fact') sentences[0].factId = 'another-order';
        if (id === 'real-foreign-source') sentences.at(-1).sourceId = 'another-policy';
        if (id === 'real-omit') sentences.shift();
        if (id === 'real-invent') sentences[1].value = 10_000;
        const json = JSON.stringify({ sentences });
        const text = id === 'real-success' ? '\x60\x60\x60json\n' + json + '\n\x60\x60\x60' : json;
        return {
          stopReason: 'end_turn',
          output: { message: { content: [{ text }] } },
          usage: id === 'real-unmeasured'
            ? undefined
            : { inputTokens: 20, outputTokens: 7, totalTokens: 27 },
        };
      },
    });
}
const module = await testModule
  .overrideProvider(AmanoSyntheticModel)
  .useValue({
    start(input) {
      const id = input.operationId;
      process.send({ kind: 'dispatch', id });
      const { completion } = model.start(input);
      // Only the test process controls the order of completion and injects bad model output.
      if (id === 'synthetic-generation-01' || id === 'crash-in-flight') {
        let release;
        const gate = new Promise((resolve) => {
          release = resolve;
        });
        gates.set(id, release);
        return { completion: gate.then(() => completion) };
      }
      return {
        completion: completion.then((out) => {
          const [payment, refund] = out.result.sentences;
          if (id === 'selected-omit-refund') out.result.sentences.pop();
          if (id === 'selected-omit-citation') refund.factIds = [];
          if (id === 'selected-foreign-fact')
            refund.factIds = ['other-order:REFUND_AMOUNT'];
          if (id === 'selected-foreign-source')
            refund.sourceIds = ['unrelated-policy-section'];
          if (id === 'invented-refund') refund.text = '환불 금액은 0원입니다.';
          if (id === 'selected-unverified-zero')
            refund.text = '시험 주문에서 확인된 환불액은 0원입니다.';
          if (id === 'foreign-source')
            payment.sourceIds = ['unrelated-policy-section'];
          if (id === 'foreign-fact')
            payment.factIds = ['other-trade:PAYMENT_AMOUNT'];
          if (id === 'wrong-unknown')
            refund.unknownIds = [input.tradeFacts.unknownFacts[0].unknownId];
          return out;
        }),
      };
    },
  })
  .compile();
const app = module.createNestApplication({
  logger: false,
  ...((live || inquiry) && {
    httpsOptions: {
      key: await readFile(process.env.AMANO_LOCAL_TLS_KEY),
      cert: await readFile(process.env.NODE_EXTRA_CA_CERTS),
    },
  }),
});
app.useGlobalInterceptors(new AwsMetricsInterceptor());
app.useGlobalFilters(new StructuredHttpExceptionFilter());
const db = app.get(PrismaService);
if (live) {
  const bedrock = app.get(BedrockService);
  const sendConverse = bedrock.converseOnce.bind(bedrock);
  bedrock.converseOnce = async (input, timeout) => {
    const output = await sendConverse(input, timeout);
    const blocks = output.output?.message?.content ?? [];
    const text = blocks.map((block) => block.text ?? '').join('').trim();
    console.log('Bedrock response format', JSON.stringify({
      stopReason: output.stopReason,
      blockTypes: blocks.map((block) => Object.keys(block)),
      format: text.startsWith('\x60\x60\x60') ? 'fenced' : text.startsWith('{') ? 'json' : 'other',
    }));
    return output;
  };
}
let key;
if (!(await db.appInfo.findUnique({ where: { id: appId } }))) {
  const material = app
    .get(AppInfoService)
    .createAppKeyMaterial({ id: appId, appname: 'AMANO', appcode: appId });
  key = material.appkey;
  await db.$transaction(async (tx) => {
    const org = await tx.consoleOrganization.upsert({
      where: { id: organizationId },
      update: {},
      create: {
        id: organizationId,
        worksOrganizationId: randomUUID(),
        displayName: 'Synthetic AMANO',
        lastSyncedAt: new Date(),
      },
    });
    const user = await tx.consoleIdentity.create({
      data: {
        worksUserId: randomUUID(),
        displayName: 'Fixture issuer',
        lastSyncedAt: new Date(),
      },
    });
    await tx.appInfo.create({
      data: {
        id: appId,
        appname: 'AMANO',
        appcode: appId,
        appkeyHash: material.appkeyHash,
        appkeyExpiresAt: material.expiresAt,
      },
    });
    await tx.consoleAppOwnership.create({
      data: {
        organizationId: org.id,
        appInfoId: appId,
        createdByIdentityId: user.id,
      },
    });
  });
}
if (consoleMode) {
  const ownership = await db.consoleAppOwnership.findUniqueOrThrow({
    where: { appInfoId: appId },
  });
  consoleIdentity = {
    authenticationSource: 'test-fixture',
    identityId: ownership.createdByIdentityId,
    identityStatus: 'ACTIVE',
    organizationId,
    organizationStatus: 'ACTIVE',
    membershipStatus: 'ACTIVE',
    permissions: ['apps:read', 'apps:write', 'usage:read'],
  };
}
await app.listen(0, '127.0.0.1');
process.send({ kind: 'ready', origin: await app.getUrl(), key });
process.on('message', async (message) => {
  if (message.release) {
    gates.get(message.release)?.();
    gates.delete(message.release);
  }
  if (message.stop) {
    await app.close();
    process.disconnect();
  }
});
