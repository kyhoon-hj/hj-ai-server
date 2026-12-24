import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  GatewayTimeoutException,
  Injectable,
  Logger,
  NotFoundException,
  ServiceUnavailableException,
  UnprocessableEntityException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { type AmanoOperation, type Prisma } from '@prisma/client';
import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { PrismaService } from '../prisma/prisma.service';
import { measuredTokenCount } from '../usage-quota/usage-quota-policy';
import {
  AmanoConsoleGeneration,
  prepareEvidence,
  type ConsoleOutcome,
  type PolicyClause,
} from './amano-console-generation';
import { activeRevisions, evidence, isRecord } from './amano-policy-fixture';
import {
  consoleGenerationVersion,
  parseGeneration,
  type GenerationInput,
} from './amano-generation-contract';
import {
  AmanoSyntheticModel,
  ConfirmedProviderFailure,
  grounded,
  supportedSentences,
  type Completion,
  type Sentence,
} from './amano-synthetic-model';
import type { AmanoScopeRequest } from './amano-scope.guard';
import { AmanoPolicyRegistry } from './amano-policy-registry';
import { searchContractVersion } from './amano-search-http';

type Body = Prisma.JsonObject;
type OperationBody = Body & {
  contractVersion: string;
  jobId: string;
  operationId: string;
  kind: string;
  status: string;
};
type HoldReason = 'NO_EVIDENCE' | 'CONFLICTING_EVIDENCE';
const unknownUsage = { status: 'UNKNOWN', totalTokens: null };
const notCalled = { status: 'NOT_CALLED', totalTokens: 0 };
const executionWindowMs = 30_000;

function hash(value: unknown) {
  const json = JSON.stringify(value, (_key, item: unknown): unknown =>
    isRecord(item)
      ? Object.fromEntries(
          Object.keys(item)
            .sort()
            .map((key) => [key, item[key]]),
        )
      : item,
  );
  return createHash('sha256').update(json).digest('hex');
}
function binding(request: AmanoScopeRequest) {
  const s = request.amanoScope;
  return hash([
    request.amanoAppId,
    request.amanoOrganizationId,
    s.jobId,
    s.inquiryRef,
    s.parkingId,
    s.productCode,
    s.allowCommon,
    s.channel,
  ]);
}
function snapshot(
  jobId: string,
  operationId: string,
  status: string,
  extra: Body = {},
  contractVersion = searchContractVersion,
): OperationBody {
  return {
    contractVersion,
    kind: 'GENERATION',
    jobId,
    operationId,
    status,
    usage: unknownUsage,
    ...extra,
  };
}
function postResult(row: AmanoOperation) {
  const body = row.body as OperationBody;
  switch (row.status) {
    case 'FAILED':
      throw new ServiceUnavailableException();
    case 'UNKNOWN':
      throw new GatewayTimeoutException();
    case 'HELD':
      throw new UnprocessableEntityException({ code: body.reason });
    default:
      return body;
  }
}

@Injectable()
export class AmanoOperationsService {
  private readonly log = new Logger(AmanoOperationsService.name);
  constructor(
    private readonly db: PrismaService,
    private readonly config: ConfigService,
    private readonly policies: AmanoPolicyRegistry,
    private readonly model: AmanoSyntheticModel,
    private readonly consoleGeneration: AmanoConsoleGeneration,
  ) {}

  private enabled(version: string) {
    const flag =
      version === searchContractVersion
        ? 'AMANO_SYNTHETIC_GENERATION_ENABLED'
        : 'AMANO_CONSOLE_GENERATION_ENABLED';
    return (
      ['test', 'development'].includes(
        this.config.get<string>('NODE_ENV') ?? '',
      ) && this.config.get<string>(flag) === 'true'
    );
  }
  private checkEnabled() {
    if (
      !this.enabled(searchContractVersion) &&
      !this.enabled(consoleGenerationVersion)
    )
      throw new NotFoundException();
  }

  private where(request: AmanoScopeRequest, operationId: string) {
    return { appId_operationId: { appId: request.amanoAppId, operationId } };
  }
  private async existing(request: AmanoScopeRequest, operationId: string) {
    const row = await this.db.amanoOperation.findUnique({
      where: this.where(request, operationId),
    });
    if (!row) return null;
    if (row.scopeHash !== binding(request))
      throw new NotFoundException({ code: 'OPERATION_NOT_FOUND' });
    if (
      row.kind === 'GENERATION' &&
      !this.enabled((row.body as OperationBody).contractVersion)
    )
      throw new NotFoundException({ code: 'OPERATION_NOT_FOUND' });
    // An abandoned dispatch may have reached its provider. Never dispatch it again.
    if (
      row.status === 'RUNNING' &&
      row.deadlineEpochMs !== null &&
      row.deadlineEpochMs <= BigInt(Date.now())
    ) {
      if (
        (row.body as OperationBody).contractVersion === consoleGenerationVersion
      )
        await this.finishConsole(row, {});
      else await this.transition(row, 'UNKNOWN');
      return this.db.amanoOperation.findUniqueOrThrow({
        where: { id: row.id },
      });
    }
    return row;
  }
  async lookup(request: AmanoScopeRequest, operationId: string) {
    this.checkEnabled();
    if (!request.amanoScope.permissions.includes('operations:read'))
      throw new ForbiddenException();
    const row = await this.existing(request, operationId);
    if (!row) throw new NotFoundException({ code: 'OPERATION_NOT_FOUND' });
    return row.body;
  }
  private async replay(
    request: AmanoScopeRequest,
    operationId: string,
    inputHash: string,
  ) {
    let prior: AmanoOperation | null;
    try {
      prior = await this.existing(request, operationId);
    } catch (error) {
      if (error instanceof NotFoundException) throw new ForbiddenException();
      throw error;
    }
    if (!prior) return null;
    if (prior.inputHash !== inputHash) throw new ConflictException();
    return postResult(prior);
  }
  // ON CONFLICT DO NOTHING serializes the first claimant across workers and restarts.
  private async insert(
    request: AmanoScopeRequest,
    inputHash: string,
    requestId: string,
    body: OperationBody,
    db: Prisma.TransactionClient = this.db,
    windowMs = executionWindowMs,
  ) {
    const running = body.status === 'RUNNING';
    const data = {
      appId: request.amanoAppId,
      scopeHash: binding(request),
      inputHash,
      requestId,
      jobId: body.jobId,
      operationId: body.operationId,
      kind: body.kind,
      status: body.status,
      executions: running ? 1 : 0,
      deadlineEpochMs: running ? BigInt(Date.now() + windowMs) : null,
      body,
    };
    const rows = await db.amanoOperation.createManyAndReturn({
      data,
      skipDuplicates: true,
    });
    return rows[0];
  }

  async recordSearch(
    request: AmanoScopeRequest,
    input: unknown,
    requestId: string,
    body: OperationBody,
  ) {
    if (
      !this.enabled(searchContractVersion) &&
      !this.enabled(consoleGenerationVersion)
    )
      return body;
    const digest = hash(input);
    const row = await this.insert(request, digest, requestId, body);
    if (row) return body;
    const prior = await this.replay(request, body.operationId, digest);
    if (!isDeepStrictEqual(prior, body)) throw new ConflictException();
    return body;
  }

  private async checkPolicies(
    request: AmanoScopeRequest,
    input: GenerationInput,
    includeContent = false,
  ): Promise<{ reason: HoldReason } | { clauses: PolicyClause[] }> {
    const policies = await this.policies.list(request, includeContent);
    const seen = new Set<string>();
    const sourceIds = new Set<string>();
    const clauses: PolicyClause[] = [];
    const now = Date.now();
    for (const ref of input.policyRefs) {
      const p = policies.find((policy) => policy.policyId === ref.policyId);
      if (!p) return { reason: 'NO_EVIDENCE' };
      const active = activeRevisions(p, now);
      if (active.length > 1 || seen.has(p.policyId))
        return { reason: 'CONFLICTING_EVIDENCE' };
      seen.add(p.policyId);
      if (!active.length) return { reason: 'NO_EVIDENCE' };
      const r = active[0];
      const expected = {
        ...evidence(p, r).ref,
        parkingId: p.parkingId,
        effectiveFrom: r.effectiveFrom,
        effectiveTo: r.effectiveTo,
        approval: r.status,
        sourceLocation: r.sourceLocation,
      };
      if (!isDeepStrictEqual(ref, expected)) return { reason: 'NO_EVIDENCE' };
      if (includeContent) {
        if (sourceIds.has(ref.sourceId))
          return { reason: 'CONFLICTING_EVIDENCE' };
        if (!r.content?.trim()) return { reason: 'NO_EVIDENCE' };
        sourceIds.add(ref.sourceId);
        clauses.push({ sourceId: ref.sourceId, text: r.content });
      }
    }
    return { clauses };
  }

  async submit(request: AmanoScopeRequest, value: unknown, requestId: string) {
    this.checkEnabled();
    if (!request.amanoScope.permissions.includes('generation:create'))
      throw new ForbiddenException();
    const input = parseGeneration(value);
    if (!this.enabled(input.contractVersion)) throw new NotFoundException();
    if (input.jobId !== request.amanoScope.jobId)
      throw new ForbiddenException();
    // Ensure the opaque ID can round-trip as a single Location segment.
    if (
      ['.', '..'].includes(input.operationId) ||
      input.operationId.includes('\u0000')
    )
      throw new BadRequestException();
    const digest = hash(value);
    const previous = await this.replay(request, input.operationId, digest);
    if (previous) return previous;
    if (input.contractVersion === consoleGenerationVersion)
      return this.submitConsole(request, input, digest, requestId);
    const sentences = supportedSentences(input);
    const policies = await this.checkPolicies(request, input);
    const reason =
      'reason' in policies
        ? policies.reason
        : !sentences.length
          ? 'NO_EVIDENCE'
          : null;
    const state = reason
      ? snapshot(input.jobId, input.operationId, 'HELD', {
          reason,
          usage: notCalled,
        })
      : snapshot(input.jobId, input.operationId, 'RUNNING');
    const row = await this.insert(request, digest, requestId, state);
    if (!row) return this.replay(request, input.operationId, digest);
    if (reason) return postResult(row);
    let completion: Promise<Completion>;
    try {
      completion = this.model.start(input).completion;
    } catch (error) {
      await this.providerError(row, error);
      if (error instanceof ConfirmedProviderFailure)
        throw new ServiceUnavailableException();
      throw new GatewayTimeoutException();
    }
    // The HTTP socket is not the lifetime of this accepted operation.
    void this.finish(row, completion, sentences).catch(() => {
      this.log.error(
        'AMANO result persistence failed; the durable dispatch will expire as UNKNOWN',
      );
    });
    return snapshot(input.jobId, input.operationId, 'ACCEPTED');
  }

  private async submitConsole(
    request: AmanoScopeRequest,
    input: GenerationInput,
    digest: string,
    requestId: string,
  ) {
    const policy = await this.checkPolicies(request, input, true);
    const draft =
      'clauses' in policy ? prepareEvidence(input, policy.clauses) : null;
    const state = (status: string, extra?: Body) =>
      snapshot(
        input.jobId,
        input.operationId,
        status,
        extra,
        input.contractVersion,
      );
    if (!draft) {
      const body = state('HELD', {
        usage: notCalled,
        reason: 'reason' in policy ? policy.reason : 'NO_EVIDENCE',
      });
      const row = await this.insert(request, digest, requestId, body);
      return row
        ? postResult(row)
        : this.replay(request, input.operationId, digest);
    }
    // A rejected admission rolls back the claim. It can be retried after a
    // Console settings change, since there was no provider dispatch.
    const accepted = await this.db.$transaction(async (db) => {
      const row = await this.insert(
        request,
        digest,
        requestId,
        state('RUNNING'),
        db,
        this.consoleGeneration.executionWindowMs(),
      );
      if (!row) return null;
      const modelId = await this.consoleGeneration.admit(
        db,
        request,
        row.id,
        draft,
      );
      return { row, modelId };
    });
    if (!accepted) return this.replay(request, input.operationId, digest);
    const { row, modelId } = accepted;
    void this.runConsole(request, input, row, modelId, draft).catch(() => {
      this.log.error(
        'AMANO Console result persistence failed; the operation will expire as UNKNOWN',
      );
    });
    return state('ACCEPTED');
  }

  private async runConsole(
    request: AmanoScopeRequest,
    input: GenerationInput,
    row: AmanoOperation,
    modelId: string,
    draft: NonNullable<ReturnType<typeof prepareEvidence>>,
  ) {
    const outcome = await this.consoleGeneration.run(modelId, draft);
    let reason: HoldReason = 'CONFLICTING_EVIDENCE';
    if (outcome.result && outcome.totalTokens !== undefined) {
      // Withdrawn or replaced policies cannot support a completed draft.
      try {
        const checked = await this.checkPolicies(request, input, true);
        if ('reason' in checked) {
          reason = checked.reason;
          delete outcome.result;
        }
      } catch {
        reason = 'NO_EVIDENCE';
        delete outcome.result;
      }
    }
    await this.finishConsole(row, outcome, reason);
  }

  private async finishConsole(
    row: AmanoOperation,
    outcome: ConsoleOutcome,
    reason: HoldReason = 'CONFLICTING_EVIDENCE',
  ) {
    const { result, totalTokens, providerRejected } = outcome;
    const version = consoleGenerationVersion;
    const state = (status: string, extra?: Body) =>
      snapshot(row.jobId, row.operationId, status, extra, version);
    const body =
      totalTokens === undefined
        ? providerRejected
          ? state('FAILED', {
              error: {
                contractVersion: version,
                code: 'PROVIDER_FAILURE',
                requestId: row.requestId,
              },
            })
          : state('UNKNOWN')
        : state(result ? 'COMPLETED' : 'HELD', {
            usage: { status: 'CONFIRMED', totalTokens },
            ...(result ? { result } : { reason }),
          });
    await this.db.$transaction(async (db) => {
      const updated = await db.amanoOperation.updateMany({
        where: { id: row.id, status: 'RUNNING' },
        data: { status: body.status, deadlineEpochMs: null, body },
      });
      if (!updated.count) return;
      await this.consoleGeneration.account(db, row, body.status, outcome);
      if (totalTokens !== undefined)
        await db.amanoSettlement.create({
          data: { operationKey: row.id, totalTokens },
        });
    });
  }

  private async transition(
    row: AmanoOperation,
    status: string,
    extra: Body = {},
  ) {
    return this.db.amanoOperation.updateMany({
      where: { id: row.id, status: 'RUNNING' },
      data: {
        status,
        deadlineEpochMs: null,
        body: snapshot(row.jobId, row.operationId, status, extra),
      },
    });
  }
  private async providerError(row: AmanoOperation, error: unknown) {
    if (error instanceof ConfirmedProviderFailure) {
      await this.transition(row, 'FAILED', {
        error: {
          contractVersion: searchContractVersion,
          code: 'PROVIDER_FAILURE',
          requestId: row.requestId,
        },
      });
    } else await this.transition(row, 'UNKNOWN');
  }
  private async finish(
    row: AmanoOperation,
    completion: Promise<Completion>,
    allowed: Sentence[],
  ) {
    let outcome: Completion;
    try {
      outcome = await completion;
    } catch (error) {
      await this.providerError(row, error);
      return;
    }
    if (measuredTokenCount(outcome?.totalTokens) === undefined) {
      await this.transition(row, 'UNKNOWN');
      return;
    }
    const { totalTokens, result } = outcome;
    const valid = grounded(outcome, allowed);
    const status = valid ? 'COMPLETED' : 'HELD';
    const body = snapshot(row.jobId, row.operationId, status, {
      usage: { status: 'CONFIRMED', totalTokens },
      ...(valid ? { result } : { reason: 'CONFLICTING_EVIDENCE' }),
    });
    await this.db.$transaction(async (tx) => {
      const updated = await tx.amanoOperation.updateMany({
        where: { id: row.id, status: 'RUNNING' },
        data: {
          status,
          deadlineEpochMs: null,
          body,
        },
      });
      if (updated.count === 1)
        await tx.amanoSettlement.create({
          data: { operationKey: row.id, totalTokens },
        });
    });
  }
}
