import { Injectable, ServiceUnavailableException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { PrismaService } from '../prisma/prisma.service';
import { AmanoPolicyFixture, type Policy } from './amano-policy-fixture';
import type { AmanoScopeRequest } from './amano-scope.guard';
import type { Prisma } from '@prisma/client';

// Keep the approved exchange's KST representation while comparing absolute instants.
export function policyInstant(ms: bigint): string {
  return new Date(Number(ms) + 9 * 3600000)
    .toISOString()
    .replace(/(?:\.000)?Z$/, '+09:00');
}
@Injectable()
export class AmanoPolicyRegistry {
  constructor(
    private readonly db: PrismaService,
    private readonly config: ConfigService,
    private readonly fixture: AmanoPolicyFixture,
  ) {}
  async list(
    request: AmanoScopeRequest,
    includeContent = false,
  ): Promise<Policy[]> {
    const mode = this.config.get<string>('AMANO_POLICY_SOURCE') ?? 'fixture';
    if (mode === 'fixture') return this.fixture.list(request.amanoScope);
    if (mode !== 'database')
      throw new ServiceUnavailableException({
        code: 'AMANO_POLICY_SOURCE_INVALID',
      });
    return this.listDatabase(
      this.db,
      request.amanoAppId,
      request.amanoOrganizationId,
      request.amanoScope,
      includeContent,
    );
  }

  async listDatabase(
    db: Prisma.TransactionClient,
    appId: string,
    organizationId: string,
    {
      parkingId,
      productCode,
    }: { parkingId: string; productCode: string | null },
    includeContent = false,
  ): Promise<Policy[]> {
    try {
      const docs = await db.amanoPolicyDocument.findMany({
        where: {
          appId,
          organizationId,
          parkingId,
          OR: [{ productCode: null }, { productCode }],
        },
        orderBy: { policyId: 'asc' },
        select: {
          policyId: true,
          parkingId: true,
          productCode: true,
          searchTerms: true,
          synthetic: true,
          revisions: {
            where: { status: { in: ['APPROVED', 'WITHDRAWN'] } },
            orderBy: { fromMs: 'asc' },
            select: {
              revisionId: true,
              sourceId: true,
              sourceLocation: true,
              contentHash: true,
              content: includeContent,
              fromMs: true,
              toMs: true,
              closedAtMs: true,
              status: true,
            },
          },
        },
      });
      return docs.map(({ revisions, ...doc }) => ({
        ...doc,
        revisions: revisions.map((r) => {
          const end = r.closedAtMs ?? r.toMs;
          return {
            revisionId: r.revisionId,
            sourceId: r.sourceId,
            sourceLocation: r.sourceLocation,
            ...(includeContent
              ? { content: r.content }
              : { contentHash: r.contentHash }),
            status: r.status === 'APPROVED' ? 'APPROVED' : 'WITHDRAWN',
            effectiveFrom: policyInstant(r.fromMs),
            effectiveTo: end === null ? null : policyInstant(end),
          };
        }),
      }));
    } catch {
      throw new ServiceUnavailableException({
        code: 'AMANO_POLICY_DB_UNAVAILABLE',
      });
    }
  }
}
