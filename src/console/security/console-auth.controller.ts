import {
  Controller,
  Get,
  Inject,
  Post,
  Req,
  Res,
  UnauthorizedException,
} from '@nestjs/common';
import type { Request, Response } from 'express';
import { ConfigService } from '@nestjs/config';
import { ConsoleWorksAuthService } from './console-works-auth.service';
import type {
  ConsoleIdentityContext,
  ConsoleRequest,
} from './console-identity-context';
import {
  CONSOLE_IDENTITY_CONTEXT_RESOLVER,
  type ConsoleIdentityContextResolver,
} from './console-identity-context.resolver';

@Controller('console-api/v1/auth')
export class ConsoleAuthController {
  constructor(
    private readonly auth: ConsoleWorksAuthService,
    private readonly config: ConfigService,
    @Inject(CONSOLE_IDENTITY_CONTEXT_RESOLVER)
    private readonly identities: ConsoleIdentityContextResolver,
  ) {}

  @Get('login')
  login(@Res() response: Response) {
    return this.auth.login(response);
  }

  @Get('callback')
  callback(@Req() request: Request, @Res() response: Response) {
    return this.auth.callback(request, response);
  }

  @Get('session')
  async session(
    @Req() request: ConsoleRequest,
    @Res({ passthrough: true }) response: Response,
  ): Promise<ConsoleIdentityContext & { policyAppId?: string }> {
    response.setHeader('Cache-Control', 'no-store');
    const identity = await this.identities.resolve(request);
    if (!identity)
      throw new UnauthorizedException('Console 로그인이 필요합니다.');
    if (
      identity.permissions.includes('policies:read') &&
      this.config.get('AMANO_SCOPE_ENABLED') === 'true' &&
      this.config.get('AMANO_POLICY_SOURCE') === 'database' &&
      this.config.get('AMANO_SCOPE_ORGANIZATION_ID') === identity.organizationId
    ) {
      return {
        ...identity,
        policyAppId: this.config.get<string>('AMANO_SCOPE_APP_ID'),
      };
    }
    return identity;
  }

  @Post('logout')
  logout(@Req() request: Request, @Res() response: Response) {
    return this.auth.logout(request, response);
  }
}
