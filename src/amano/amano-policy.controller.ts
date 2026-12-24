import { randomUUID } from 'node:crypto';
import {
  BadRequestException,
  Body,
  ConflictException,
  Controller,
  ForbiddenException,
  Get,
  Header,
  HttpCode,
  NotFoundException,
  Param,
  Post,
  Query,
  Req,
  Res,
  UseGuards,
} from '@nestjs/common';
import type { Response } from 'express';
import { PreserveResponseBody } from '../common/http/aws-metrics.interceptor';
import {
  AmanoPolicyFixture,
  activeRevisions,
  evidence,
  isRecord,
  timestamp,
} from './amano-policy-fixture';
import { searchPolicies, parseSearch } from './amano-policy-search';
import { AmanoOperationsService } from './amano-operations.service';
import { AmanoPolicyRegistry } from './amano-policy-registry';
import { searchContractVersion, searchRequestId } from './amano-search-http';
import { ApiExcludeController } from '@nestjs/swagger';
import { AmanoScopeGuard, type AmanoScopeRequest } from './amano-scope.guard';
import {
  isAmanoIdentifier,
  type AmanoPermission,
} from './amano-scope.contract';

export { AmanoPolicyFixture };

const contractVersion = '0.1.0-draft';
type EvidenceRef = ReturnType<typeof evidence>['ref'];

function isEvidenceRef(value: unknown): value is EvidenceRef {
  return (
    isRecord(value) &&
    Object.keys(value).length === 4 &&
    isAmanoIdentifier(value.policyId) &&
    isAmanoIdentifier(value.revisionId) &&
    isAmanoIdentifier(value.sourceId) &&
    typeof value.contentHash === 'string' &&
    /^[0-9a-f]{64}$/.test(value.contentHash)
  );
}

@ApiExcludeController()
@Controller('v1/amano/policies')
@UseGuards(AmanoScopeGuard)
export class AmanoPolicyController {
  constructor(
    private readonly registry: AmanoPolicyRegistry,
    private readonly operations: AmanoOperationsService,
  ) {}

  private checkPermission(
    request: AmanoScopeRequest,
    permission: AmanoPermission,
  ): void {
    if (!request.amanoScope.permissions.includes(permission))
      throw new ForbiddenException();
  }

  @Get(':policyId/version')
  @Header('Cache-Control', 'no-store')
  async version(
    @Req() request: AmanoScopeRequest,
    @Param('policyId') policyId: string,
    @Query('asOf') asOf?: string,
  ) {
    this.checkPermission(request, 'policies:search');
    if (
      !isAmanoIdentifier(policyId) ||
      (asOf !== undefined && !timestamp(asOf))
    )
      throw new BadRequestException();
    const policy = (await this.registry.list(request)).find(
      (item) => item.policyId === policyId,
    );
    if (!policy) throw new NotFoundException();
    const active = activeRevisions(
      policy,
      asOf === undefined ? Date.now() : Date.parse(asOf),
    );
    if (active.length > 1)
      throw new ConflictException({ code: 'CONFLICTING_EVIDENCE' });
    if (!active[0]) throw new NotFoundException();
    return {
      contractVersion,
      synthetic: policy.synthetic ?? true,
      evidence: evidence(policy, active[0]),
    };
  }

  @Post('search')
  @HttpCode(200)
  @PreserveResponseBody()
  @Header('Cache-Control', 'no-store')
  async search(
    @Req() request: AmanoScopeRequest,
    @Res({ passthrough: true }) response: Response,
    @Body() input: unknown,
  ) {
    const requestId = searchRequestId(request);
    if (!requestId) throw new BadRequestException();
    response.setHeader('X-Request-Id', requestId);
    this.checkPermission(request, 'policies:search');
    const { jobId, operationId, question, selection } = parseSearch(input);
    if (jobId !== request.amanoScope.jobId) throw new ForbiddenException();
    const now = Date.now();
    const policies = await this.registry.list(request);
    return this.operations.recordSearch(request, input, requestId, {
      contractVersion: searchContractVersion,
      jobId,
      operationId,
      kind: 'POLICY_SEARCH',
      status: 'COMPLETED',
      result: searchPolicies(policies, question, selection, now),
      usage: { status: 'NOT_CALLED', totalTokens: 0 },
    });
  }

  @Post('revalidate')
  @PreserveResponseBody()
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  async revalidate(@Req() request: AmanoScopeRequest, @Body() input: unknown) {
    this.checkPermission(request, 'policies:revalidate');
    if (
      !isRecord(input) ||
      Object.keys(input).length !== 3 ||
      input.contractVersion !== contractVersion ||
      !isAmanoIdentifier(input.operationId) ||
      !isRecord(input.policy) ||
      Object.keys(input.policy).length !== 2 ||
      !isRecord(input.policy.selection) ||
      Object.keys(input.policy.selection).length !== 1 ||
      input.policy.selection.mode !== 'CURRENT' ||
      !Array.isArray(input.policy.policyRefs) ||
      input.policy.policyRefs.length < 1 ||
      input.policy.policyRefs.length > 20 ||
      !input.policy.policyRefs.every(isEvidenceRef)
    ) {
      throw new BadRequestException();
    }
    const policies = await this.registry.list(request);
    const checkedAt = new Date();
    const response = {
      contractVersion,
      requestId: randomUUID(),
      checkedAt: checkedAt.toISOString(),
    };
    const refs = input.policy.policyRefs;
    // Confirm the entire scope before exposing the reason for any stale reference.
    const entries = refs.map((ref) => {
      const policy = policies.find((item) => item.policyId === ref.policyId);
      if (!policy) throw new NotFoundException();
      return { ref, policy };
    });
    for (const { ref, policy } of entries) {
      const previous = policy.revisions.find(
        (revision) => revision.revisionId === ref.revisionId,
      );
      if (previous?.status === 'WITHDRAWN')
        return { ...response, status: 'INVALID', reason: 'POLICY_WITHDRAWN' };
      const active = activeRevisions(policy, checkedAt.getTime());
      if (active.length > 1)
        return {
          ...response,
          status: 'INVALID',
          reason: 'CONFLICTING_EVIDENCE',
        };
      const current = active[0] ? evidence(policy, active[0]).ref : null;
      if (
        !current ||
        current.revisionId !== ref.revisionId ||
        current.sourceId !== ref.sourceId ||
        current.contentHash !== ref.contentHash
      ) {
        return { ...response, status: 'INVALID', reason: 'POLICY_CHANGED' };
      }
    }
    return { ...response, status: 'VALID', reason: null };
  }
}
