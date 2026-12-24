import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { readFileSync } from 'node:fs';
import { isRecord } from './amano-policy-fixture';
import { isDeepStrictEqual } from 'node:util';
import type { GenerationInput } from './amano-generation-contract';

export type Sentence = {
  text: string;
  factIds: string[];
  unknownIds: string[];
  sourceIds: string[];
};
export type ModelResult = {
  sentences: Sentence[];
  modelVersion: string;
  promptVersion: string;
};
export type Completion = { result: ModelResult; totalTokens: number };
export class ConfirmedProviderFailure extends Error {}

// The parser has already checked the order, P03 section and KRW amount.
export function supportedSentences(input: GenerationInput): Sentence[] {
  const refs = input.policyRefs.filter(
    (p) => p.policyId === 'synthetic-payment-policy',
  );
  if (refs.length !== 1 || input.tradeFacts.target.kind !== 'ORDER') return [];
  const sourceIds = [refs[0].sourceId];
  const sentences: Sentence[] = [];
  const amount = input.tradeFacts.verifiedFacts.find(
    (f) => f.kind === 'PAYMENT_AMOUNT',
  );
  const refund = input.tradeFacts.verifiedFacts.find(
    (f) => f.kind === 'REFUND_AMOUNT',
  );
  const unknown = input.tradeFacts.unknownFacts.find(
    (f) => f.kind === 'REFUND_AMOUNT',
  );
  if (
    input.question.includes('결제') &&
    input.question.includes('환불') &&
    (!amount || (!refund && !unknown))
  )
    return [];
  if (amount)
    sentences.push({
      text: `시험 주문에서 확인된 결제액은 ${amount.value}원입니다.`,
      factIds: [amount.factId],
      unknownIds: [],
      sourceIds,
    });
  if (refund)
    sentences.push({
      text: `시험 주문에서 확인된 환불액은 ${refund.value}원입니다.`,
      factIds: [refund.factId],
      unknownIds: [],
      sourceIds,
    });
  else if (unknown)
    sentences.push({
      text: '환불 금액은 확인할 수 없습니다.',
      factIds: [],
      unknownIds: [unknown.unknownId],
      sourceIds,
    });
  return sentences;
}

export function grounded(completion: Completion, allowed: Sentence[]) {
  const result = completion.result;
  return (
    isRecord(result) &&
    result.modelVersion === 'synthetic-model-v1' &&
    result.promptVersion === 'synthetic-prompt-v1' &&
    Object.keys(result).length === 3 &&
    Array.isArray(result.sentences) &&
    result.sentences.length === allowed.length &&
    allowed.every((sentence) =>
      result.sentences.some((candidate) =>
        isDeepStrictEqual(candidate, sentence),
      ),
    )
  );
}

@Injectable()
export class AmanoSyntheticModel {
  constructor(private readonly config: ConfigService) {}
  start(input: GenerationInput): { completion: Promise<Completion> } {
    const path = this.config.get<string>('AMANO_SYNTHETIC_MODEL_FIXTURE_PATH');
    let totalTokens = 27;
    if (path) {
      const fixture: unknown = JSON.parse(readFileSync(path, 'utf8'));
      if (
        !isRecord(fixture) ||
        fixture.synthetic !== true ||
        !isRecord(fixture.outcomes)
      )
        throw new ConfirmedProviderFailure('Invalid synthetic model fixture');
      const setting = Object.hasOwn(fixture.outcomes, input.operationId)
        ? fixture.outcomes[input.operationId]
        : 27;
      if (setting === 'FAILED') throw new ConfirmedProviderFailure();
      if (setting === 'UNKNOWN') throw new Error('Synthetic outcome unknown');
      if (
        typeof setting !== 'number' ||
        !Number.isSafeInteger(setting) ||
        setting < 0 ||
        setting > 2147483647
      )
        throw new ConfirmedProviderFailure('Invalid synthetic token count');
      totalTokens = setting;
    }
    return {
      completion: Promise.resolve({
        totalTokens,
        result: {
          sentences: supportedSentences(input),
          modelVersion: 'synthetic-model-v1',
          promptVersion: 'synthetic-prompt-v1',
        },
      }),
    };
  }
}
