import {
  BadRequestException,
  UnprocessableEntityException,
} from '@nestjs/common';
import { isISO8601, isRFC3339 } from 'class-validator';
import { searchContractVersion } from './amano-search-http';
import {
  activeRevisions,
  evidence,
  isRecord,
  type Policy,
  type Revision,
} from './amano-policy-fixture';

type RevisionKey = { policyId: string; revisionId: string };
type Selection =
  | { mode: 'CURRENT' }
  | { mode: 'AS_OF'; asOf: string }
  | ({ mode: 'EXPLICIT_REVISION' } & RevisionKey)
  | { mode: 'COMPARE'; before: RevisionKey; after: RevisionKey };

const nonempty = (value: unknown): value is string =>
  typeof value === 'string' && value.length > 0;

function isRevisionKey(value: unknown): value is RevisionKey {
  return (
    isRecord(value) &&
    Object.keys(value).length === 2 &&
    nonempty(value.policyId) &&
    nonempty(value.revisionId)
  );
}

export function isSelection(value: unknown): value is Selection {
  if (!isRecord(value)) return false;
  const size = Object.keys(value).length;
  switch (value.mode) {
    case 'CURRENT':
      return size === 1;
    case 'AS_OF':
      return (
        size === 2 &&
        typeof value.asOf === 'string' &&
        isRFC3339(value.asOf) &&
        isISO8601(value.asOf.toUpperCase(), {
          strict: true,
          strictSeparator: true,
        }) &&
        Number.isFinite(Date.parse(value.asOf))
      );
    case 'EXPLICIT_REVISION':
      return (
        size === 3 && nonempty(value.policyId) && nonempty(value.revisionId)
      );
    case 'COMPARE':
      return (
        size === 3 &&
        isRevisionKey(value.before) &&
        isRevisionKey(value.after) &&
        value.before.policyId === value.after.policyId &&
        value.before.revisionId !== value.after.revisionId
      );
    default:
      return false;
  }
}

export function parseSearch(input: unknown) {
  if (
    !isRecord(input) ||
    Object.keys(input).length !== 5 ||
    input.contractVersion !== searchContractVersion ||
    !nonempty(input.jobId) ||
    !nonempty(input.operationId) ||
    !nonempty(input.question) ||
    !isSelection(input.selection)
  )
    throw new BadRequestException();
  return {
    jobId: input.jobId,
    operationId: input.operationId,
    question: input.question,
    selection: input.selection,
  };
}

function policyRef(policy: Policy, revision: Revision) {
  const { ref, effectiveFrom, effectiveTo, sourceLocation } = evidence(
    policy,
    revision,
  );
  return {
    ...ref,
    effectiveFrom,
    effectiveTo,
    sourceLocation,
    parkingId: policy.parkingId,
    approval: 'APPROVED',
  };
}

function noEvidence(): never {
  throw new UnprocessableEntityException({ code: 'NO_EVIDENCE' });
}

function conflictingEvidence(): never {
  throw new UnprocessableEntityException({ code: 'CONFLICTING_EVIDENCE' });
}

function historicalRef(policies: Policy[], key: RevisionKey, now: number) {
  const policy = policies.find((p) => p.policyId === key.policyId);
  const revision = policy?.revisions.find(
    (r) => r.revisionId === key.revisionId,
  );
  if (
    !policy ||
    !revision ||
    revision.status !== 'APPROVED' ||
    Date.parse(revision.effectiveFrom) > now
  )
    return noEvidence();
  return policyRef(policy, revision);
}

export function searchPolicies(
  policies: Policy[],
  question: string,
  selection: Selection,
  now: number,
) {
  if (selection.mode === 'EXPLICIT_REVISION')
    return { policyRefs: [historicalRef(policies, selection, now)] };

  if (selection.mode === 'COMPARE') {
    const before = historicalRef(policies, selection.before, now);
    const after = historicalRef(policies, selection.after, now);
    if (Date.parse(before.effectiveFrom) >= Date.parse(after.effectiveFrom))
      throw new BadRequestException();
    if (
      !before.effectiveTo ||
      Date.parse(before.effectiveTo) > Date.parse(after.effectiveFrom)
    )
      return conflictingEvidence();
    return { before, after };
  }

  const at = selection.mode === 'AS_OF' ? Date.parse(selection.asOf) : now;
  const policyRefs = policies.flatMap((policy) => {
    if (!policy.searchTerms?.some((term) => question.includes(term))) return [];
    const active = activeRevisions(policy, at);
    if (active.length > 1) return conflictingEvidence();
    return active.map((revision) => policyRef(policy, revision));
  });
  if (!policyRefs.length) return noEvidence();
  return { policyRefs };
}
