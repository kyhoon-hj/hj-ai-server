import { ConfigService } from '@nestjs/config';
import { validateSync } from 'class-validator';
import { parkingDiagnosticDelay } from '../../scripts/bedrock-parking-pacing';
import { KnowledgeService } from './knowledge.service';
import { KnowledgeRagResponseDto } from './dto/knowledge-rag-response.dto';
import {
  createParkingJointOutput,
  parseParkingJointResponse,
} from './parking-joint-contract';

const envelope = (extra: Record<string, unknown> = {}) => ({
  answerable: true,
  answer: '등록된 근거의 안내입니다.',
  sourceIndexes: [1],
  inquiryClassification: {
    category: 'shipping_order',
    reason: 'clear',
  },
  ...extra,
});

function fixture(hasSources = true) {
  const log = jest.fn(
    (input: {
      data: {
        totaltokens: number;
        execution: { inquiryClassification: unknown };
      };
    }) => {
      void input;
      return Promise.resolve({});
    },
  );
  const jev = {
    classifyInquiry: jest.fn(),
    evaluateRag: jest.fn(),
  };
  const config = {
    get: (key: string) =>
      key === 'BEDROCK_MODEL_ID' ? 'model-fixture' : undefined,
  };
  const service = new KnowledgeService(
    config as unknown as ConfigService,
    { knowledgeQueryLog: { create: log } } as never,
    {} as never,
    {} as never,
    {} as never,
    { getDefaultEmbeddingModelId: () => 'embed-fixture' } as never,
    undefined,
    jev as never,
  );
  const send = jest
    .fn((command: { input: unknown }): Promise<unknown> => {
      void command;
      return Promise.resolve();
    })
    .mockResolvedValue({
      output: {
        message: {
          content: [
            {
              text: JSON.stringify(
                envelope(
                  hasSources
                    ? {}
                    : {
                        answerable: false,
                        answer: '확인 가능한 자료가 없습니다.',
                        sourceIndexes: [],
                      },
                ),
              ),
            },
          ],
        },
      },
      stopReason: 'end_turn',
      usage: { inputTokens: 20, outputTokens: 10, totalTokens: 30 },
      $metadata: { attempts: 1 },
    });
  Object.defineProperty(service, 'parkingBedrockClient', { value: { send } });
  const legacy = jest.fn();
  Object.defineProperty(service, 'bedrockClient', { value: { send: legacy } });
  Object.defineProperty(service, 'findMatches', {
    value: jest.fn().mockResolvedValue(
      hasSources
        ? [
            {
              id: 'chunk',
              fileId: 'file',
              fileName: 'policy',
              key: 'fixture',
              content: '검수한 합성 정책',
              score: 0.9,
              metadata: null,
            },
          ]
        : [],
    ),
  });
  return { service, send, legacy, jev, log };
}

describe('parking single-call contract', () => {
  it('paces fast responses below the account request quota without resending', () => {
    const starts: number[] = [];
    let now = 0;
    for (let i = 0; i < 200; i++) {
      now += parkingDiagnosticDelay(starts, now, 8000, 8);
      expect(starts.filter((start) => now - start < 60000).length).toBeLessThan(
        8,
      );
      if (starts.length)
        expect(now - starts[starts.length - 1]).toBeGreaterThanOrEqual(8000);
      starts.push(now);
      now += 1;
    }
    expect(starts).toHaveLength(200);
    expect(parkingDiagnosticDelay([0, 1, 2, 3, 4, 5, 6, 7], 8, 0, 8)).toBe(
      60242,
    );
    expect(parkingDiagnosticDelay([0], 120000, 8000, 8)).toBe(0);
  });
  it('classifies and answers in one call, skips both Jev paths, records usage once', async () => {
    const { service, send, legacy, jev, log } = fixture();
    const response = await service.createRagResponse(
      {
        query: '신청 상태를 확인해 주세요',
        inquiryMode: 'parking_joint_v1',
        includeClassification: true,
      },
      'fixture-app',
    );
    expect(send).toHaveBeenCalledTimes(1);
    expect(legacy).not.toHaveBeenCalled();
    expect(jev.classifyInquiry).not.toHaveBeenCalled();
    expect(jev.evaluateRag).not.toHaveBeenCalled();
    expect(send.mock.calls[0][0].input).toMatchObject({
      outputConfig: { textFormat: { type: 'json_schema' } },
      inferenceConfig: { maxTokens: 1024 },
    });
    expect(response).toMatchObject({
      answerStatus: 'answered',
      inquiryClassification: {
        status: 'classified',
        category: 'shipping_order',
      },
      classification: { status: 'skipped' },
      usage: { totalTokens: 30 },
    });
    expect(response.inquiryClassification).not.toHaveProperty('usage');
    expect(log).toHaveBeenCalledTimes(1);
    expect(log.mock.calls[0][0].data).toMatchObject({
      totaltokens: 30,
      execution: { inquiryClassification: response.inquiryClassification },
    });
  });

  it('keeps strict no-source calls free and explicitly skips joint classification', async () => {
    const { service, send, jev, log } = fixture(false);
    const result = await service.createRagResponse(
      { query: '문의', inquiryMode: 'parking_joint_v1' },
      'fixture',
    );
    expect(send).not.toHaveBeenCalled();
    expect(jev.classifyInquiry).not.toHaveBeenCalled();
    expect(result).toMatchObject({
      answerStatus: 'insufficient_evidence',
      inquiryClassification: { status: 'skipped', reviewRequired: true },
    });
    expect(log.mock.calls[0][0].data.totaltokens).toBe(0);
  });

  it('can diagnose classification with strict=false without inventing an answer', async () => {
    const { service, send } = fixture(false);
    const result = await service.createRagResponse(
      { query: '승인 문의', inquiryMode: 'parking_joint_v1', strict: false },
      'fixture',
    );
    expect(send).toHaveBeenCalledTimes(1);
    expect(result).toMatchObject({
      answerable: false,
      answerStatus: 'insufficient_evidence',
      inquiryClassification: { status: 'classified' },
      sources: [],
    });
  });

  it.each(['missing', 'invalid', 'truncated', 'unsupported-source'])(
    'holds both parts for %s output',
    async (kind) => {
      const { service, send } = fixture();
      const raw = envelope();
      if (kind === 'missing')
        delete (raw as Partial<typeof raw>).inquiryClassification;
      if (kind === 'invalid')
        (raw.inquiryClassification as { category: string }).category =
          'execute_refund';
      if (kind === 'unsupported-source') raw.sourceIndexes = [999];
      send.mockResolvedValueOnce({
        output: { message: { content: [{ text: JSON.stringify(raw) }] } },
        stopReason: kind === 'truncated' ? 'max_tokens' : 'end_turn',
        usage: { inputTokens: 20, outputTokens: 10, totalTokens: 30 },
      });
      const result = await service.createRagResponse(
        { query: '문의', inquiryMode: 'parking_joint_v1' },
        'fixture',
      );
      expect(result.answerable).toBe(false);
      expect(result.inquiryClassification).toMatchObject({
        status: 'unavailable',
        category: null,
        reviewRequired: true,
      });
      expect(send).toHaveBeenCalledTimes(1);
    },
  );

  it('always holds other and never turns a reported confidence into permission', () => {
    const result = parseParkingJointResponse(
      JSON.stringify(
        envelope({
          inquiryClassification: {
            category: 'other',
            reason: 'clear',
          },
        }),
      ),
      1,
      '보류',
      'end_turn',
    );
    expect(result.classification.reviewRequired).toBe(true);
    expect(result.classification).not.toHaveProperty('confidence');
  });

  it('constrains an empty retrieval to the configured refusal before generation', () => {
    const output = createParkingJointOutput(0, '승인 자료가 필요합니다.');
    const text = output?.textFormat?.structure?.jsonSchema?.schema;
    if (typeof text !== 'string') throw new Error('missing_schema');
    const schema: unknown = JSON.parse(text);
    expect(schema).toMatchObject({
      properties: {
        answerable: { const: false },
        answer: { const: '승인 자료가 필요합니다.' },
        sourceIndexes: { type: 'array' },
        inquiryClassification: { required: ['category', 'reason'] },
      },
    });
    const grounded = createParkingJointOutput(1, '보류');
    const groundedText = grounded?.textFormat?.structure?.jsonSchema?.schema;
    expect(groundedText).not.toContain('"const"');
  });

  it.each(['clear', 'ambiguous', 'multiple_intents', 'out_of_scope'])(
    'derives review from %s independently of answer evidence',
    (reason) => {
      const result = parseParkingJointResponse(
        JSON.stringify(
          envelope({
            answerable: false,
            sourceIndexes: [],
            inquiryClassification: { category: 'technical_support', reason },
          }),
        ),
        0,
        '보류',
        'end_turn',
      );
      expect(result.decision.answerable).toBe(false);
      expect(result.classification).toMatchObject({
        status: 'classified',
        reviewRequired: reason !== 'clear',
        reason,
      });
    },
  );

  it.each([
    [
      { category: 'product', reason: 'clear', reviewRequired: false },
      'invalid_classification_fields',
    ],
    [
      { category: 'product', reason: 'clear', confidence: 1 },
      'invalid_classification_fields',
    ],
    [{ category: 'product', reason: 'approved' }, 'invalid_reason'],
    [{ category: 'execute_refund', reason: 'clear' }, 'invalid_category'],
  ])(
    'rejects unsupported classification fields without a repair call',
    (value, reason) => {
      const result = parseParkingJointResponse(
        JSON.stringify(envelope({ inquiryClassification: value })),
        1,
        '보류',
        'end_turn',
      );
      expect(result.decision.answerable).toBe(false);
      expect(result.classification).toMatchObject({
        status: 'unavailable',
        reviewRequired: true,
        category: null,
        reason,
      });
    },
  );

  it('logs generation failure as unavailable without a second provider call', async () => {
    const { service, send, jev, log } = fixture();
    send.mockRejectedValueOnce(new Error('provider fixture failure'));
    await expect(
      service.createRagResponse(
        { query: '문의', inquiryMode: 'parking_joint_v1' },
        'fixture',
      ),
    ).rejects.toThrow('provider fixture failure');
    expect(send).toHaveBeenCalledTimes(1);
    expect(jev.evaluateRag).not.toHaveBeenCalled();
    expect(
      log.mock.calls[0][0].data.execution.inquiryClassification,
    ).toMatchObject({
      status: 'unavailable',
      reviewRequired: true,
      reason: 'request_failed',
    });
  });

  it('accepts only the documented optional mode', () => {
    for (const mode of [null, true, 'unrestricted']) {
      expect(
        validateSync(
          Object.assign(new KnowledgeRagResponseDto(), {
            query: '문의',
            inquiryMode: mode,
          }),
        ).length,
      ).toBeGreaterThan(0);
    }
    expect(
      validateSync(
        Object.assign(new KnowledgeRagResponseDto(), {
          query: '문의',
          inquiryMode: 'parking_joint_v1',
        }),
      ),
    ).toHaveLength(0);
  });
});
