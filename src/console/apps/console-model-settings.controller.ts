import {
  Body,
  Controller,
  Get,
  Headers,
  HttpCode,
  HttpStatus,
  NotFoundException,
  Patch,
  Post,
  Req,
  UseGuards,
} from '@nestjs/common';
import {
  AppkeyGuard,
  type AppkeyRequest,
} from '../../common/guards/appkey.guard';
import { KnowledgeRagResponseDto } from '../../knowledge/dto/knowledge-rag-response.dto';
import { KnowledgeService } from '../../knowledge/knowledge.service';
import { PrismaService } from '../../prisma/prisma.service';
import type { ConsoleRequest } from '../security/console-identity-context';
import { ConsolePermissionGuard } from '../security/console-permission.guard';
import { ConsolePermissions } from '../security/console-permissions.decorator';
import { ConsoleModelSettingsService } from './console-model-settings.service';
import { UpdateConsoleModelSettingsDto } from './dto/update-console-model-settings.dto';

@Controller('console-api/v1')
@UseGuards(ConsolePermissionGuard)
export class ConsoleModelSettingsController {
  constructor(
    private readonly models: ConsoleModelSettingsService,
    private readonly prisma: PrismaService,
    private readonly knowledge: KnowledgeService,
  ) {}

  @Get('model-settings')
  @ConsolePermissions('apps:read')
  get(@Req() request: ConsoleRequest) {
    return this.models.get(request.consoleIdentity!.organizationId);
  }

  @Patch('model-settings')
  @ConsolePermissions('apps:write')
  update(
    @Body() dto: UpdateConsoleModelSettingsDto,
    @Req() request: ConsoleRequest,
  ) {
    return this.models.update(
      request.consoleIdentity!,
      dto.modelIds,
      request.correlationId,
    );
  }

  @Post('playground/answers')
  @HttpCode(HttpStatus.OK)
  @ConsolePermissions('apps:read')
  @UseGuards(AppkeyGuard)
  async answer(
    @Body() dto: KnowledgeRagResponseDto,
    @Headers('x-console-playground-app-id') selectedAppId: string | undefined,
    @Req() request: ConsoleRequest & AppkeyRequest,
  ) {
    const app = request.appInfo!;
    const { organizationId } = request.consoleIdentity!;
    if (
      (selectedAppId !== undefined && selectedAppId !== app.id) ||
      !(await this.prisma.consoleAppOwnership.findFirst({
        where: { organizationId, appInfoId: app.id },
        select: { appInfoId: true },
      }))
    )
      throw new NotFoundException('요청한 앱을 찾을 수 없습니다.');

    const modelId = await this.models.select(
      organizationId,
      dto.modelId ?? app.defaultModelId,
    );
    return this.knowledge.createRagResponse(
      {
        ...dto,
        modelId,
        filters: { ...dto.filters, businessStatuses: ['PUBLISHED'] },
      },
      app,
      request.correlationId,
      request.abortSignal,
    );
  }
}
