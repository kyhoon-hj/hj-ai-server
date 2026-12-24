import { randomUUID } from 'node:crypto';
import type { Server } from 'node:http';
import {
  HttpException,
  type INestApplication,
  ValidationPipe,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import type { ConverseCommand } from '@aws-sdk/client-bedrock-runtime';
import type { Prisma } from '@prisma/client';
import request from 'supertest';
import { AppInfoService } from '../app-info/app-info.service';
import { BedrockService } from '../bedrock/bedrock.service';
import { AwsMetricsInterceptor } from '../common/http/aws-metrics.interceptor';
import { StructuredHttpExceptionFilter } from '../common/http/structured-http-exception.filter';
import { ChatController, WorksChatController } from './chat.controller';
import { ChatService } from './chat.service';

const usage = { inputTokens: 12, outputTokens: 4, totalTokens: 16 };
const reply = {
  output: { message: { content: [{ text: '연결 확인' }] } },
  usage,
};
const appInfo = {
  appcode: 'works-app',
  status: 'active',
  chatEnabled: true,
  defaultModelId: 'configured-model',
  systemPrompt: '서버에서 설정한 프롬프트',
};

function worksTurn(text = '연결 확인입니다.') {
  return {
    contractVersion: 'works-agent-v1',
    requestId: randomUUID(),
    sessionRef: randomUUID(),
    messages: Array.from(
      { length: Math.ceil(text.length / 4000) },
      (_, index) => ({
        role: 'user',
        text: text.slice(index * 4000, (index + 1) * 4000),
      }),
    ),
    context: {
      tenantRef: 'a'.repeat(64),
      projectRef: 'b'.repeat(64),
      locale: 'ko-KR',
      timeZone: 'Asia/Seoul',
      currentView: 'requests',
      capabilities: [],
    },
    toolResults: [],
  };
}

describe('shared chat HTTP contract', () => {
  let app: INestApplication;
  let server: Server;
  const log = jest.fn().mockResolvedValue({});
  const send = jest.fn<Promise<unknown>, [ConverseCommand]>();
  const quota = {
    begin: jest.fn(),
    reserveTokens: jest.fn().mockResolvedValue(undefined),
    settle: jest.fn().mockResolvedValue(undefined),
    markUncertain: jest.fn().mockResolvedValue(undefined),
    recordUsage: jest.fn(
      (
        _reservation: unknown,
        write: (tx: Prisma.TransactionClient) => Promise<unknown>,
      ) =>
        write({
          bedrockSearchLog: { create: log },
        } as unknown as Prisma.TransactionClient),
    ),
  };

  beforeAll(async () => {
    const bedrock = new BedrockService(
      new ConfigService({ BEDROCK_MODEL_ID: 'fallback-model' }),
      {} as never,
      quota as never,
    );
    Object.defineProperty(bedrock, 'client', { value: { send } });
    const module = await Test.createTestingModule({
      controllers: [ChatController, WorksChatController],
      providers: [
        ChatService,
        { provide: BedrockService, useValue: bedrock },
        {
          provide: AppInfoService,
          useValue: {
            validateAppKey: jest.fn((key: string) => {
              switch (key) {
                case 'works-key':
                  return appInfo;
                case 'pending-key':
                  return { ...appInfo, chatEnabled: false };
                case 'inactive-key':
                  return { ...appInfo, status: 'inactive' };
                case 'another-key':
                  return {
                    ...appInfo,
                    appcode: 'another-app',
                    defaultModelId: null,
                  };
                default:
                  return null;
              }
            }),
          },
        },
      ],
    }).compile();
    app = module.createNestApplication();
    app.useGlobalPipes(
      new ValidationPipe({
        transform: true,
        whitelist: true,
        forbidNonWhitelisted: true,
      }),
    );
    app.useGlobalInterceptors(new AwsMetricsInterceptor());
    app.useGlobalFilters(new StructuredHttpExceptionFilter());
    await app.init();
    server = app.getHttpServer() as Server;
  });

  beforeEach(() => {
    jest.clearAllMocks();
    quota.begin.mockResolvedValue({ id: 'reserved' });
    send.mockResolvedValue(reply);
  });

  afterAll(async () => {
    await app?.close();
  });

  it.each([
    ['/chat/v1/turns', { messages: [{ role: 'user', text: '안녕' }] }],
    ['/works-agent/v1/turns', worksTurn()],
  ])(
    'requires an active credential and explicit permission for %s',
    async (path, body) => {
      await request(server).post(path).send(body).expect(401);
      await request(server)
        .post(path)
        .set('appkey', 'pending-key')
        .send(body)
        .expect(403);
      await request(server)
        .post(path)
        .set('appkey', 'inactive-key')
        .send(body)
        .expect(403);
      expect(send).not.toHaveBeenCalled();
      expect(quota.begin).not.toHaveBeenCalled();
    },
  );

  it('returns exactly the Works schema and rejoins a split surrogate pair', async () => {
    const prompt = `${'a'.repeat(3999)}🚀 연결 확인`;
    const dto = worksTurn(prompt);
    const response = await request(server)
      .post('/works-agent/v1/turns')
      .set('appkey', 'works-key')
      .send(dto)
      .expect(200);
    expect(response.body).toEqual({
      contractVersion: 'works-agent-v1',
      requestId: dto.requestId,
      kind: 'message',
      message: '연결 확인',
      proposals: [],
      usage,
    });
    expect(send.mock.calls[0]?.[0].input).toEqual({
      modelId: appInfo.defaultModelId,
      system: [{ text: appInfo.systemPrompt }],
      messages: [{ role: 'user', content: [{ text: prompt }] }],
      inferenceConfig: { maxTokens: 2048 },
    });
    expect(quota.begin).toHaveBeenCalledWith({
      appcode: appInfo.appcode,
      operationKey: dto.requestId,
      operationScope: 'chat.v1/turns',
    });
    expect(quota.reserveTokens).toHaveBeenCalledWith(
      { id: 'reserved' },
      2048 + Math.ceil((prompt.length + appInfo.systemPrompt.length) / 4),
    );
    expect(quota.settle).toHaveBeenCalledWith({ id: 'reserved' }, 16);
    expect(log).toHaveBeenCalledWith({
      data: expect.objectContaining({
        endpoint: '/chat/v1/turns',
        searchword: '[CONTENT_OMITTED]',
        requestId: dto.requestId,
      }) as unknown,
    });
    expect(JSON.stringify(log.mock.calls)).not.toContain('연결 확인');
  });

  it('supports another app and retains normal assistant history through the public API', async () => {
    const messages = [
      { role: 'user', text: '한국의 수도는?' },
      { role: 'assistant', text: '서울입니다.' },
      { role: 'user', text: '다른 이름도 있나요?' },
    ];
    const response = await request(server)
      .post('/chat/v1/turns')
      .set('appkey', 'another-key')
      .send({ messages })
      .expect(200);
    expect(response.body).toEqual({
      requestId: expect.any(String) as unknown,
      message: '연결 확인',
      usage,
    });
    expect(send.mock.calls[0]?.[0].input.modelId).toBe('fallback-model');
    expect(send.mock.calls[0]?.[0].input.messages).toEqual(
      messages.map(({ role, text }) => ({ role, content: [{ text }] })),
    );
    expect(quota.begin).toHaveBeenCalledWith(
      expect.objectContaining({ appcode: 'another-app' }),
    );
  });

  it('rejects caller model overrides, long input, and Works tool or scope violations', async () => {
    const dto = worksTurn();
    for (const body of [
      { ...dto, toolResults: [{ text: 'tool data' }] },
      { ...dto, context: { ...dto.context, capabilities: ['requests.read'] } },
      { ...dto, context: { ...dto.context, tenantRef: 'raw-tenant-id' } },
      { ...dto, context: undefined },
      worksTurn('a'.repeat(24001)),
    ]) {
      await request(server)
        .post('/works-agent/v1/turns')
        .set('appkey', 'works-key')
        .send(body)
        .expect(400);
    }
    await request(server)
      .post('/chat/v1/turns')
      .set('appkey', 'works-key')
      .send({ messages: dto.messages, modelId: 'caller-model' })
      .expect(400);
    await request(server)
      .post('/chat/v1/turns')
      .set('appkey', 'works-key')
      .send({ messages: [dto.messages[0], [], dto.messages[0]] })
      .expect(400);
    expect(send).not.toHaveBeenCalled();
  });

  it('omits missing usage and never returns provider internals as an answer', async () => {
    send.mockResolvedValueOnce({ output: reply.output });
    const body = worksTurn();
    const response = await request(server)
      .post('/works-agent/v1/turns')
      .set('appkey', 'works-key')
      .send(body)
      .expect(200);
    expect(response.body).not.toHaveProperty('usage');
    send.mockResolvedValueOnce({
      output: {
        message: { content: [{ reasoningContent: { text: 'internal' } }] },
      },
    });
    const failure = await request(server)
      .post('/chat/v1/turns')
      .set('appkey', 'works-key')
      .send({ messages: body.messages })
      .expect(502);
    expect(failure.body).toHaveProperty(
      'code',
      'CHAT_PROVIDER_RESPONSE_INVALID',
    );
    expect(JSON.stringify(failure.body)).not.toContain('internal');
  });

  it('blocks generation when the app quota is exhausted', async () => {
    quota.begin.mockRejectedValueOnce(
      new HttpException({ code: 'APP_MONTHLY_TOKEN_LIMIT_EXCEEDED' }, 429),
    );
    await request(server)
      .post('/works-agent/v1/turns')
      .set('appkey', 'works-key')
      .send(worksTurn())
      .expect(429);
    expect(send).not.toHaveBeenCalled();
  });
});
