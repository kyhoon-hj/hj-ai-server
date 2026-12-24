import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import {
  Injectable,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { isAmanoIdentifier, type AmanoScope } from './amano-scope.contract';

const instant =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/;
export const timestamp = (value: unknown): value is string =>
  typeof value === 'string' &&
  instant.test(value) &&
  Number.isFinite(Date.parse(value));

export type Revision = {
  revisionId: string;
  effectiveFrom: string;
  effectiveTo: string | null;
  sourceId?: string;
  sourceLocation: string;
  status: 'APPROVED' | 'WITHDRAWN' | 'DRAFT';
} & (
  | { content: string; contentHash?: never }
  | { content?: never; contentHash: string }
);

export type Policy = {
  synthetic?: boolean;
  policyId: string;
  parkingId: string;
  productCode: string | null;
  searchTerms?: string[];
  revisions: Revision[];
};

export function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function isRevision(value: unknown): value is Revision {
  return (
    isRecord(value) &&
    isAmanoIdentifier(value.revisionId) &&
    (value.sourceId === undefined || isAmanoIdentifier(value.sourceId)) &&
    timestamp(value.effectiveFrom) &&
    (value.effectiveTo === null ||
      (timestamp(value.effectiveTo) &&
        Date.parse(value.effectiveFrom) < Date.parse(value.effectiveTo))) &&
    typeof value.sourceLocation === 'string' &&
    value.sourceLocation.length > 0 &&
    typeof value.content === 'string' &&
    value.content.length > 0 &&
    (value.status === 'APPROVED' ||
      value.status === 'WITHDRAWN' ||
      value.status === 'DRAFT')
  );
}

function isPolicy(value: unknown): value is Policy {
  return (
    isRecord(value) &&
    isAmanoIdentifier(value.policyId) &&
    isAmanoIdentifier(value.parkingId) &&
    (value.productCode === null || isAmanoIdentifier(value.productCode)) &&
    (value.searchTerms === undefined ||
      (Array.isArray(value.searchTerms) &&
        value.searchTerms.length > 0 &&
        value.searchTerms.every(
          (term) => typeof term === 'string' && term.trim().length > 0,
        ))) &&
    Array.isArray(value.revisions) &&
    value.revisions.length > 0 &&
    value.revisions.every(isRevision) &&
    new Set(value.revisions.map((revision) => revision.revisionId)).size ===
      value.revisions.length
  );
}

export function evidence(policy: Policy, revision: Revision) {
  return {
    ref: {
      policyId: policy.policyId,
      revisionId: revision.revisionId,
      sourceId: revision.sourceId ?? revision.revisionId,
      contentHash:
        revision.content === undefined
          ? revision.contentHash
          : createHash('sha256').update(revision.content).digest('hex'),
    },
    position: 'MATCH',
    effectiveFrom: revision.effectiveFrom,
    effectiveTo: revision.effectiveTo,
    sourceLocation: revision.sourceLocation,
  };
}

@Injectable()
export class AmanoPolicyFixture {
  constructor(private readonly config: ConfigService) {}

  async list(scope: AmanoScope): Promise<Policy[]> {
    const path = this.config.get<string>('AMANO_POLICY_FIXTURE_PATH');
    const environment = this.config.get<string>('NODE_ENV');
    if (!path || (environment !== 'development' && environment !== 'test'))
      throw new NotFoundException();
    try {
      const data: unknown = JSON.parse(await readFile(path, 'utf8'));
      if (
        !isRecord(data) ||
        data.synthetic !== true ||
        !Array.isArray(data.policies) ||
        !data.policies.every(isPolicy) ||
        new Set(data.policies.map((policy) => policy.policyId)).size !==
          data.policies.length
      ) {
        throw new Error('Invalid synthetic policy registry');
      }
      return data.policies.filter(
        (policy) =>
          policy.parkingId === scope.parkingId &&
          (policy.productCode === null ||
            policy.productCode === scope.productCode),
      );
    } catch {
      throw new ServiceUnavailableException({
        code: 'AMANO_POLICY_FIXTURE_UNAVAILABLE',
      });
    }
  }
}

export function activeRevisions(policy: Policy, at: number) {
  return policy.revisions.filter(
    (revision) =>
      revision.status === 'APPROVED' &&
      Date.parse(revision.effectiveFrom) <= at &&
      (revision.effectiveTo === null || at < Date.parse(revision.effectiveTo)),
  );
}
