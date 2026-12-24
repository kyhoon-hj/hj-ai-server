import { BadRequestException } from '@nestjs/common';
import { isISO8601, isRFC3339 } from 'class-validator';
import { isRecord } from './amano-policy-fixture';
import { searchContractVersion } from './amano-search-http';

export const consoleGenerationVersion = 's1-console-generation-r1';

type Obj = Record<string, unknown>;
type Target = { kind: 'ORDER' | 'SUBSCRIPTION'; reference: string };
type Proof = {
  evidenceId: string;
  section: string;
  sourceApi: string;
  targetRef: string;
  availability: string;
};
type Fact = {
  factId: string;
  evidenceId: string;
  kind: string;
  availability: string;
  value: string | number | boolean;
};
type Missing = {
  unknownId: string;
  kind: string;
  evidenceId: string;
  reason: string;
};
export type PolicyRef = {
  policyId: string;
  revisionId: string;
  sourceId: string;
  parkingId: string;
  effectiveFrom: string;
  effectiveTo: string | null;
  approval: 'APPROVED';
  sourceLocation: string;
  contentHash: string;
};
export type GenerationInput = {
  contractVersion: string;
  jobId: string;
  operationId: string;
  question: string;
  tradeFacts: {
    target: Target;
    evidence: Proof[];
    verifiedFacts: Fact[];
    unknownFacts: Missing[];
  };
  policyRefs: PolicyRef[];
};

function fields(value: unknown, names: string): value is Obj {
  const keys = names.split(' ');
  return (
    isRecord(value) &&
    Object.keys(value).length === keys.length &&
    keys.every((k) => Object.hasOwn(value, k))
  );
}
const string = (v: unknown): v is string =>
  typeof v === 'string' && v.length > 0;
const instant = (v: unknown): v is string =>
  string(v) &&
  isRFC3339(v) &&
  isISO8601(v.toUpperCase(), { strict: true, strictSeparator: true }) &&
  Number.isFinite(Date.parse(v));
function invalid(): never {
  throw new BadRequestException();
}
const sectionByKind: Record<string, string> = {
  ORDER_STATUS: 'purchase',
  ORDER_FINAL_AMOUNT: 'purchase',
  PAYMENT_AMOUNT: 'payment',
  PAYMENT_STATUS: 'payment',
  REFUND_STATUS: 'refund',
  REFUND_AMOUNT: 'refund',
  SUBSCRIPTION_STATUS: 'selected',
  AUTO_RENEWAL: 'selected',
  SCHEDULED_BILLING_DATE: 'cycle',
  BILLING_ATTEMPT_STATUS: 'attempt',
  BILLING_ATTEMPT_CODE: 'attempt',
};
const unknownReasons = new Set([
  'SOURCE_NULL',
  'FIELD_MISSING',
  'SECTION_MISSING',
  'NOT_QUERIED',
  'TRUNCATED',
  'SOURCE_UNAVAILABLE',
  'INVALID_VALUE',
  'INVALID_RESPONSE',
  'SUBJECT_MISMATCH',
]);

function validRef(v: unknown): v is PolicyRef {
  return (
    fields(
      v,
      'policyId revisionId parkingId effectiveFrom effectiveTo approval sourceId sourceLocation contentHash',
    ) &&
    [v.policyId, v.revisionId, v.parkingId, v.sourceId, v.sourceLocation].every(
      string,
    ) &&
    instant(v.effectiveFrom) &&
    (v.effectiveTo === null || instant(v.effectiveTo)) &&
    v.approval === 'APPROVED' &&
    string(v.contentHash) &&
    /^[0-9a-f]{64}$/.test(v.contentHash)
  );
}
function proofIndex(rows: unknown[], target: Target) {
  const proofs = new Map<string, Proof>();
  const order = target.kind === 'ORDER';
  for (const row of rows) {
    if (
      !fields(
        row,
        'evidenceId sourceSystem sourceApi section availability fetchedAt checkedAt sourceVersion targetRef',
      ) ||
      !string(row.evidenceId) ||
      proofs.has(row.evidenceId) ||
      row.targetRef !== target.reference ||
      row.sourceSystem !== 'PARKINGHUB_MOCK' ||
      row.sourceApi !== (order ? 'P03' : 'P08') ||
      !string(row.section) ||
      !(
        order
          ? ['purchase', 'payment', 'refund']
          : ['selected', 'cycle', 'attempt']
      ).includes(row.section) ||
      !string(row.availability) ||
      !['AVAILABLE', 'TRUNCATED', 'UNAVAILABLE'].includes(row.availability) ||
      !instant(row.fetchedAt) ||
      !(row.checkedAt === null || instant(row.checkedAt)) ||
      !(row.sourceVersion === null || typeof row.sourceVersion === 'string')
    )
      invalid();
    proofs.set(row.evidenceId, row as Proof);
  }
  return proofs;
}
function matchesType(row: Obj, kind: string) {
  if (kind.endsWith('_AMOUNT'))
    return (
      row.unit === 'CURRENCY' &&
      row.currency === 'KRW' &&
      typeof row.value === 'number' &&
      Number.isSafeInteger(row.value) &&
      row.value >= 0
    );
  if (kind === 'AUTO_RENEWAL')
    return row.unit === 'BOOLEAN' && typeof row.value === 'boolean';
  if (kind === 'SCHEDULED_BILLING_DATE')
    return (
      row.unit === 'DATE' &&
      string(row.value) &&
      /^\d{4}-\d{2}-\d{2}$/.test(row.value) &&
      isISO8601(row.value, { strict: true })
    );
  return row.unit === 'CODE' && string(row.value);
}
function validateFacts(
  rows: unknown[],
  proofs: Map<string, Proof>,
  unknown: boolean,
  kinds: Set<string>,
) {
  const ids = new Set<string>();
  for (const row of rows) {
    if (
      !isRecord(row) ||
      !string(row.kind) ||
      !Object.hasOwn(sectionByKind, row.kind) ||
      !string(row.evidenceId)
    )
      invalid();
    const proof = proofs.get(row.evidenceId);
    const id = unknown ? row.unknownId : row.factId;
    if (
      !proof ||
      proof.section !== sectionByKind[row.kind] ||
      !string(id) ||
      ids.has(id) ||
      kinds.has(row.kind)
    )
      invalid();
    ids.add(id);
    kinds.add(row.kind);
    if (unknown) {
      if (
        !fields(row, 'kind unknownId reason evidenceId') ||
        !string(row.reason) ||
        !unknownReasons.has(row.reason) ||
        (row.reason === 'TRUNCATED' && proof.availability !== 'TRUNCATED') ||
        (row.reason === 'SOURCE_UNAVAILABLE' &&
          proof.availability !== 'UNAVAILABLE')
      )
        invalid();
    } else if (
      !fields(
        row,
        'kind factId evidenceId availability value unit' +
          (row.kind.endsWith('_AMOUNT') ? ' currency' : ''),
      ) ||
      proof.availability === 'UNAVAILABLE' ||
      row.availability !== proof.availability ||
      !matchesType(row, row.kind)
    )
      invalid();
  }
}
export function parseGeneration(input: unknown): GenerationInput {
  if (
    !fields(
      input,
      'contractVersion jobId operationId question tradeFacts policyRefs',
    ) ||
    (input.contractVersion !== searchContractVersion &&
      input.contractVersion !== consoleGenerationVersion) ||
    ![input.jobId, input.operationId, input.question].every(string) ||
    !Array.isArray(input.policyRefs) ||
    !input.policyRefs.length ||
    !input.policyRefs.every(validRef)
  )
    invalid();
  const trade = input.tradeFacts;
  if (
    !fields(
      trade,
      'synthetic schemaVersion target verifiedFacts evidence unknownFacts',
    ) ||
    trade.synthetic !== true ||
    trade.schemaVersion !== 'amano-trade-facts-mock-v1' ||
    !fields(trade.target, 'kind reference') ||
    !['ORDER', 'SUBSCRIPTION'].includes(String(trade.target.kind)) ||
    !string(trade.target.reference) ||
    !Array.isArray(trade.evidence) ||
    !Array.isArray(trade.verifiedFacts) ||
    !Array.isArray(trade.unknownFacts)
  )
    invalid();
  const proofs = proofIndex(trade.evidence, trade.target as Target);
  const kinds = new Set<string>();
  validateFacts(trade.verifiedFacts, proofs, false, kinds);
  validateFacts(trade.unknownFacts, proofs, true, kinds);
  return input as GenerationInput;
}
