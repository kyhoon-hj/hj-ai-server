import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Prisma, type AmanoPolicyRevision } from '@prisma/client';
import { isISO8601, isUUID } from 'class-validator';
import { createHash } from 'node:crypto';
import { PrismaService } from '../prisma/prisma.service';
import type { AdminRequest } from '../common/guards/admin-api-key.guard';
import { isAmanoIdentifier } from './amano-scope.contract';
import { isRecord, timestamp } from './amano-policy-fixture';
import { AmanoPolicyRegistry, policyInstant } from './amano-policy-registry';
import { isSelection, searchPolicies } from './amano-policy-search';
import type { ConsoleIdentityContext } from '../console/security/console-identity-context';

type PolicyActor = AdminRequest | ConsoleIdentityContext;

type Tx = Prisma.TransactionClient;
type Context = {
  tx: Tx;
  appcode: string;
  organizationId: string;
  actor: string;
  accessLevels: string[];
};
function invalid(): never {
  throw new BadRequestException('Invalid policy input');
}
function fields(
  value: unknown,
  required: string[],
  optional: string[] = [],
): value is Record<string, unknown> {
  return (
    isRecord(value) &&
    required.every((k) => Object.hasOwn(value, k)) &&
    Object.keys(value).every(
      (k) => required.includes(k) || optional.includes(k),
    )
  );
}
const nonempty = (v: unknown): v is string =>
  typeof v === 'string' && v.trim().length > 0;
const sha = (value: Uint8Array | string) =>
  createHash('sha256').update(value).digest('hex');
function epoch(v: unknown) {
  if (
    !timestamp(v) ||
    !isISO8601(v, { strict: true, strictSeparator: true }) ||
    /\.\d{4}/.test(v)
  )
    invalid();
  return BigInt(Date.parse(v));
}
const omitSnapshot = { originalBytes: true, content: true } as const;
function summary(row: Omit<AmanoPolicyRevision, 'originalBytes' | 'content'>) {
  const { fromMs, toMs, closedAtMs, ...meta } = row;
  const end = closedAtMs ?? toMs;
  const now = BigInt(Date.now());
  const phase =
    row.status !== 'APPROVED'
      ? row.status
      : now < fromMs
        ? 'SCHEDULED'
        : end !== null && now >= end
          ? 'EXPIRED'
          : 'EFFECTIVE';
  return {
    ...meta,
    phase,
    effectiveFrom: policyInstant(fromMs),
    effectiveTo: end === null ? null : policyInstant(end),
    registeredEffectiveTo: toMs === null ? null : policyInstant(toMs),
  };
}
@Injectable()
export class AmanoPolicyAdminService {
  constructor(
    private readonly db: PrismaService,
    private readonly config: ConfigService,
    private readonly registry: AmanoPolicyRegistry,
  ) {}
  private async scoped<T>(
    request: PolicyActor,
    appId: string,
    work: (c: Context) => Promise<T>,
  ) {
    const organizationId = this.config.get<string>(
      'AMANO_SCOPE_ORGANIZATION_ID',
    );
    if (
      this.config.get('AMANO_POLICY_SOURCE') !== 'database' ||
      this.config.get('AMANO_SCOPE_ENABLED') !== 'true' ||
      appId !== this.config.get('AMANO_SCOPE_APP_ID') ||
      !organizationId ||
      ('identityId' in request
        ? request.organizationId !== organizationId
        : !request.admin)
    )
      throw new NotFoundException();
    const actor =
      'identityId' in request
        ? 'console:' + request.identityId
        : request.admin!.role + ':' + request.admin!.credentialSlot;
    try {
      return await this.db.$transaction(
        async (tx) => {
          const [owner] = await tx.$queryRaw<
            { appcode: string; accessLevels: string[] }[]
          >`
        SELECT a.appcode, a.allowed_access_levels::text[] AS "accessLevels" FROM console_app_ownership o
        JOIN appinfo a ON a.id=o.app_info_id JOIN console_organization g ON g.id=o.organization_id
        WHERE o.app_info_id=${appId}::uuid AND o.organization_id=${organizationId}::uuid
          AND a.status='active' AND g.status='ACTIVE' FOR SHARE OF o,a,g`;
          if (!owner) throw new NotFoundException();
          return work({ tx, organizationId, actor, ...owner });
        },
        { isolationLevel: 'ReadCommitted' },
      );
    } catch (e) {
      if (
        e instanceof Prisma.PrismaClientKnownRequestError &&
        e.code === 'P2002'
      )
        throw new ConflictException(
          'Policy, revision or source identifier already exists',
        );
      throw e;
    }
  }
  private async document(
    c: Context,
    appId: string,
    policyId: string,
    lock = false,
  ) {
    const doc = await c.tx.amanoPolicyDocument.findUnique({
      where: {
        appId_organizationId_policyId: {
          appId,
          organizationId: c.organizationId,
          policyId,
        },
      },
    });
    if (!doc) throw new NotFoundException();
    // Serialize all writes to a lineage before reading its revisions, including approvals on different rows.
    if (lock)
      await c.tx
        .$queryRaw`SELECT id FROM amano_policy_document WHERE id=${doc.id}::uuid FOR UPDATE`;
    return doc;
  }
  list(req: ConsoleIdentityContext, appId: string) {
    return this.scoped(req, appId, (c) =>
      c.tx.amanoPolicyDocument.findMany({
        where: { appId, organizationId: c.organizationId },
        select: { policyId: true, parkingId: true, productCode: true },
        orderBy: { createdAt: 'desc' },
      }),
    );
  }

  search(
    req: ConsoleIdentityContext,
    appId: string,
    policyId: string,
    input: unknown,
  ) {
    if (
      !fields(input, ['question', 'selection']) ||
      !nonempty(input.question) ||
      !isSelection(input.selection) ||
      !['AS_OF', 'EXPLICIT_REVISION'].includes(input.selection.mode)
    )
      invalid();
    const { question, selection } = input;
    return this.scoped(req, appId, async (c) => {
      const scope = await this.document(c, appId, policyId);
      const policies = await this.registry.listDatabase(
        c.tx,
        appId,
        c.organizationId,
        scope,
      );
      try {
        return searchPolicies(policies, question, selection, Date.now());
      } catch (error) {
        if (error instanceof UnprocessableEntityException) {
          const body = error.getResponse();
          if (isRecord(body) && body.code === 'NO_EVIDENCE')
            return { policyRefs: [] };
        }
        throw error;
      }
    });
  }

  register(req: PolicyActor, appId: string, input: unknown) {
    if (
      !fields(input, [
        'policyId',
        'parkingId',
        'productCode',
        'searchTerms',
        'synthetic',
      ]) ||
      !isAmanoIdentifier(input.policyId) ||
      !isAmanoIdentifier(input.parkingId) ||
      !(input.productCode === null || isAmanoIdentifier(input.productCode)) ||
      typeof input.synthetic !== 'boolean' ||
      !Array.isArray(input.searchTerms) ||
      !input.searchTerms.length ||
      !input.searchTerms.every(nonempty)
    )
      invalid();
    const { policyId, parkingId, productCode, searchTerms, synthetic } = input;
    return this.scoped(req, appId, (c) =>
      c.tx.amanoPolicyDocument.create({
        data: {
          appId,
          organizationId: c.organizationId,
          policyId,
          parkingId,
          productCode,
          searchTerms,
          synthetic,
          createdBy: c.actor,
        },
      }),
    );
  }
  private async snapshot(c: Context, product: string | null, source: unknown) {
    if (fields(source, ['content']) && nonempty(source.content)) {
      return {
        content: source.content,
        originalBytes: Uint8Array.from(Buffer.from(source.content)),
        originalHash: sha(source.content),
      };
    }
    if (
      !fields(source, ['fileId', 'chunkId', 'originalBase64']) ||
      !isUUID(source.fileId) ||
      !isUUID(source.chunkId) ||
      !nonempty(source.originalBase64)
    )
      invalid();
    const bytes = Buffer.from(source.originalBase64, 'base64');
    if (!bytes.length || bytes.toString('base64') !== source.originalBase64)
      invalid();
    const links = await c.tx.$queryRaw<
      { id: string }[]
    >`SELECT k.id FROM knowledge_chunk k JOIN knowledge_file f ON f.id=k.file_id
    WHERE f.id=${source.fileId}::uuid AND k.id=${source.chunkId}::uuid AND f.appcode=${c.appcode} AND k.appcode=${c.appcode} FOR SHARE OF k,f`;
    if (!links.length) throw new NotFoundException();
    const chunk = await c.tx.knowledgeChunk.findUniqueOrThrow({
      where: { id: links[0].id },
      include: { file: true },
    });
    const file = chunk.file;
    if (
      (c.accessLevels.length && !c.accessLevels.includes(file.accessLevel)) ||
      (file.productCodes.length &&
        (!product || !file.productCodes.includes(product)))
    )
      throw new NotFoundException();
    if (
      file.status === 'archived' ||
      !nonempty(chunk.content) ||
      sha(bytes) !== file.checksum ||
      bytes.length !== file.size ||
      (chunk.contentHash && sha(chunk.content) !== chunk.contentHash)
    )
      throw new ConflictException('Knowledge source or checksum changed');
    return {
      content: chunk.content,
      originalBytes: Uint8Array.from(bytes),
      originalHash: sha(bytes),
      knowledgeSource: {
        fileId: file.id,
        chunkId: chunk.id,
        chunkNo: chunk.chunkNo,
        page: chunk.page,
        bucket: file.bucket,
        key: file.key,
        originalName: file.originalName,
        mimetype: file.mimetype,
        indexedAt: file.indexedAt?.toISOString() ?? null,
        indexProvenance: chunk.indexProvenance,
        embeddingModel: chunk.embeddingModel,
      } as Prisma.InputJsonObject,
    };
  }
  draft(req: PolicyActor, appId: string, policyId: string, input: unknown) {
    if (
      !fields(input, [
        'revisionId',
        'previousRevisionId',
        'sourceId',
        'sourceLocation',
        'source',
        'changeReason',
        'effectiveFrom',
        'effectiveTo',
      ]) ||
      !isAmanoIdentifier(input.revisionId) ||
      !isAmanoIdentifier(input.sourceId) ||
      !(
        input.previousRevisionId === null ||
        isAmanoIdentifier(input.previousRevisionId)
      ) ||
      !nonempty(input.changeReason) ||
      !nonempty(input.sourceLocation)
    )
      invalid();
    const {
      revisionId,
      previousRevisionId,
      sourceId,
      sourceLocation,
      changeReason,
    } = input;
    const fromMs = epoch(input.effectiveFrom),
      toMs = input.effectiveTo === null ? null : epoch(input.effectiveTo);
    if (toMs !== null && toMs <= fromMs) invalid();
    return this.scoped(req, appId, async (c) => {
      const doc = await this.document(c, appId, policyId, true);
      if (previousRevisionId === null) {
        if (
          await c.tx.amanoPolicyRevision.count({
            where: { documentId: doc.id },
          })
        )
          throw new ConflictException('A predecessor is required');
      } else if (
        !(await c.tx.amanoPolicyRevision.findUnique({
          where: {
            documentId_revisionId: {
              documentId: doc.id,
              revisionId: previousRevisionId,
            },
          },
          select: { id: true },
        }))
      )
        throw new NotFoundException();
      const snapshot = await this.snapshot(c, doc.productCode, input.source);
      const row = await c.tx.amanoPolicyRevision.create({
        data: {
          documentId: doc.id,
          appId,
          organizationId: c.organizationId,
          revisionId,
          previousRevisionId,
          sourceId,
          sourceLocation,
          fromMs,
          toMs,
          changeReason,
          ...snapshot,
          contentHash: sha(snapshot.content),
          createdBy: c.actor,
        },
        omit: omitSnapshot,
      });
      return summary(row);
    });
  }
  approve(
    req: PolicyActor,
    appId: string,
    policyId: string,
    revisionId: string,
    input: unknown,
  ) {
    if (
      !fields(input ?? {}, [], ['closePrevious']) ||
      (isRecord(input) &&
        Object.hasOwn(input, 'closePrevious') &&
        typeof input.closePrevious !== 'boolean')
    )
      invalid();
    const closePrevious = isRecord(input) && input.closePrevious === true;
    return this.scoped(req, appId, async (c) => {
      const doc = await this.document(c, appId, policyId, true);
      const where = { documentId: doc.id };
      const revision = await c.tx.amanoPolicyRevision.findUnique({
        where: { documentId_revisionId: { ...where, revisionId } },
        omit: omitSnapshot,
      });
      if (!revision) throw new NotFoundException();
      if ('identityId' in req && revision.createdBy === c.actor)
        throw new ForbiddenException(
          '다른 작성자의 개정만 승인할 수 있습니다.',
        );
      if (revision.status !== 'DRAFT')
        throw new ConflictException('Revision is not a draft');
      const published = await c.tx.amanoPolicyRevision.findMany({
        where: { ...where, status: 'APPROVED' },
        select: {
          id: true,
          revisionId: true,
          fromMs: true,
          toMs: true,
          closedAtMs: true,
        },
      });
      const previous = published.find(
        (r) => r.revisionId === revision.previousRevisionId,
      );
      if (closePrevious) {
        if (
          !previous ||
          previous.toMs !== null ||
          previous.closedAtMs !== null ||
          previous.fromMs >= revision.fromMs
        )
          throw new ConflictException(
            'Expected an open-ended approved predecessor',
          );
        await c.tx.amanoPolicyRevision.update({
          where: { id: previous.id },
          data: { closedAtMs: revision.fromMs, closedByRevisionId: revisionId },
          select: { id: true },
        });
      }
      for (const other of published) {
        if (closePrevious && other === previous) continue;
        const end = other.closedAtMs ?? other.toMs;
        if (
          (end === null || revision.fromMs < end) &&
          (revision.toMs === null || other.fromMs < revision.toMs)
        )
          throw new ConflictException('Overlapping approved periods');
      }
      return summary(
        await c.tx.amanoPolicyRevision.update({
          where: { id: revision.id },
          data: {
            status: 'APPROVED',
            approvedBy: c.actor,
            approvedAt: new Date(),
          },
          omit: omitSnapshot,
        }),
      );
    });
  }
  withdraw(
    req: PolicyActor,
    appId: string,
    policyId: string,
    revisionId: string,
    input: unknown,
  ) {
    if (!fields(input, ['reason']) || !nonempty(input.reason)) invalid();
    const reason = input.reason;
    return this.scoped(req, appId, async (c) => {
      const doc = await this.document(c, appId, policyId, true);
      const where = {
        documentId_revisionId: { documentId: doc.id, revisionId },
      };
      const row = await c.tx.amanoPolicyRevision.findUnique({
        where,
        select: { status: true },
      });
      if (!row) throw new NotFoundException();
      if (row.status !== 'APPROVED')
        throw new ConflictException('Revision is not approved');
      return summary(
        await c.tx.amanoPolicyRevision.update({
          where,
          data: {
            status: 'WITHDRAWN',
            withdrawnAt: new Date(),
            withdrawnBy: c.actor,
            withdrawalReason: reason,
          },
          omit: omitSnapshot,
        }),
      );
    });
  }
  history(req: PolicyActor, appId: string, policyId: string) {
    return this.scoped(req, appId, async (c) => {
      const doc = await this.document(c, appId, policyId);
      const rows = await c.tx.amanoPolicyRevision.findMany({
        where: { documentId: doc.id },
        orderBy: [{ createdAt: 'asc' }, { revisionId: 'asc' }],
        omit: omitSnapshot,
      });
      return { ...doc, revisions: rows.map(summary) };
    });
  }
  detail(
    req: PolicyActor,
    appId: string,
    policyId: string,
    revisionId: string,
  ) {
    return this.scoped(req, appId, async (c) => {
      const doc = await this.document(c, appId, policyId);
      const row = await c.tx.amanoPolicyRevision.findUnique({
        where: { documentId_revisionId: { documentId: doc.id, revisionId } },
      });
      if (!row) throw new NotFoundException();
      const { content, originalBytes, ...metadata } = row;
      return {
        policyId,
        ...summary(metadata),
        content,
        originalBase64: Buffer.from(originalBytes).toString('base64'),
      };
    });
  }
}
