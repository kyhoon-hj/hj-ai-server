import {
  BadRequestException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { Prisma } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { SecurityAuditService } from '../../security/security-audit.service';
import type { ConsoleIdentityContext } from '../security/console-identity-context';

@Injectable()
export class ConsoleModelSettingsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly config: ConfigService,
    private readonly audit: SecurityAuditService,
  ) {}

  async get(
    organizationId: string,
    db: Pick<Prisma.TransactionClient, 'consoleOrganization'> = this.prisma,
  ) {
    const organization = await db.consoleOrganization.findUnique({
      where: { id: organizationId },
      select: { generationModelIds: true },
    });
    if (!organization) throw new NotFoundException('조직을 찾을 수 없습니다.');

    const serverDefaultModelId =
      this.config.get<string>('BEDROCK_MODEL_ID')?.trim() || null;
    const configured =
      this.config.get<string>('CONSOLE_GENERATION_MODEL_IDS') ?? '';
    const catalogModelIds = [
      ...new Set(
        [
          serverDefaultModelId ?? '',
          ...configured.split(',').map((id) => id.trim()),
        ].filter(Boolean),
      ),
    ];
    const modelIds = organization.generationModelIds;
    return {
      serverDefaultModelId,
      catalogModelIds,
      modelIds,
      allowedModelIds: modelIds.length
        ? catalogModelIds.filter((id) => modelIds.includes(id))
        : catalogModelIds,
    };
  }

  async update(
    identity: ConsoleIdentityContext,
    modelIds: string[],
    requestId?: string,
  ) {
    const settings = await this.prisma.$transaction(async (transaction) => {
      await this.lock(transaction, identity.organizationId);
      const current = await this.get(identity.organizationId, transaction);
      if (modelIds.some((id) => !current.catalogModelIds.includes(id))) {
        throw new BadRequestException(
          '운영자가 제공한 모델만 선택할 수 있습니다.',
        );
      }
      await transaction.consoleOrganization.update({
        where: { id: identity.organizationId },
        data: { generationModelIds: modelIds },
      });
      return this.get(identity.organizationId, transaction);
    });
    await this.audit.recordConsole({
      identity,
      requestId,
      eventType: 'CONSOLE_GENERATION_MODELS_UPDATED',
      metadata: { modelIds: modelIds.join(',') },
    });
    return settings;
  }

  async lock(transaction: Prisma.TransactionClient, organizationId: string) {
    await transaction.$queryRaw`SELECT id FROM console_organization WHERE id = ${organizationId}::uuid FOR UPDATE`;
  }

  async select(
    organizationId: string,
    modelId?: string | null,
    transaction?: Prisma.TransactionClient,
  ) {
    const settings = await this.get(organizationId, transaction);
    const selected = modelId ?? settings.serverDefaultModelId;
    if (!selected || !settings.allowedModelIds.includes(selected)) {
      throw new BadRequestException(
        '이 조직에서 사용할 수 있는 생성 모델을 선택하세요.',
      );
    }
    return selected;
  }
}
