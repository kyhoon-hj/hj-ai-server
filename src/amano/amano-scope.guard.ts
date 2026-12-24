import {
  ForbiddenException,
  Injectable,
  NotFoundException,
  UnauthorizedException,
  type CanActivate,
  type ExecutionContext,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { AppInfoService } from '../app-info/app-info.service';
import type { AbortableRequest } from '../common/http/request-abort.middleware';
import { PrismaService } from '../prisma/prisma.service';
import { AmanoScopeClient } from './amano-scope-client';
import type { AmanoScope } from './amano-scope.contract';

export type AmanoScopeRequest = AbortableRequest & {
  amanoScope: AmanoScope;
  amanoAppId: string;
  amanoOrganizationId: string;
};

@Injectable()
export class AmanoScopeGuard implements CanActivate {
  constructor(
    private readonly config: ConfigService,
    private readonly apps: AppInfoService,
    private readonly prisma: PrismaService,
    private readonly scopes: AmanoScopeClient,
  ) {}

  async canActivate(context: ExecutionContext) {
    if (this.config.get<string>('AMANO_SCOPE_ENABLED') !== 'true') {
      throw new NotFoundException();
    }

    const request = context.switchToHttp().getRequest<AmanoScopeRequest>();
    const appKeys = request.headersDistinct['x-app-key'];
    const authorizations = request.headersDistinct.authorization;
    const grant = authorizations?.[0]?.match(
      /^Bearer ([A-Za-z0-9_-]{43})$/i,
    )?.[1];
    if (
      appKeys?.length !== 1 ||
      !appKeys[0] ||
      appKeys[0].includes(',') ||
      authorizations?.length !== 1 ||
      !grant ||
      request.headersDistinct.appkey ||
      request.headersDistinct['x-appkey']
    )
      throw new UnauthorizedException();

    const app = await this.apps.validateAppKey(appKeys[0], 'amano');
    if (!app) throw new UnauthorizedException();
    if (app.status !== 'active') throw new ForbiddenException();

    const ownership = await this.prisma.consoleAppOwnership.findUnique({
      where: { appInfoId: app.id },
      select: {
        organizationId: true,
        organization: { select: { status: true } },
      },
    });
    if (
      !ownership ||
      ownership.organization.status !== 'ACTIVE' ||
      ownership.organizationId !==
        this.config.getOrThrow<string>('AMANO_SCOPE_ORGANIZATION_ID')
    )
      throw new ForbiddenException();

    const scope = await this.scopes.introspect(
      grant,
      app.id,
      ownership.organizationId,
      request.abortSignal,
    );
    if (!scope) throw new UnauthorizedException();
    request.amanoScope = scope;
    request.amanoAppId = app.id;
    request.amanoOrganizationId = ownership.organizationId;
    return true;
  }
}
