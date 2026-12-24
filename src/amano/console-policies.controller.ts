import {
  Body,
  Controller,
  Get,
  Header,
  HttpCode,
  Param,
  ParseUUIDPipe,
  Post,
  Req,
  UseGuards,
} from '@nestjs/common';
import { ConsolePermissionGuard } from '../console/security/console-permission.guard';
import { ConsolePermissions } from '../console/security/console-permissions.decorator';
import type { ConsoleRequest } from '../console/security/console-identity-context';
import { AmanoPolicyAdminService } from './amano-policy-admin.service';

@Controller('console-api/v1/apps/:appId/policies')
@UseGuards(ConsolePermissionGuard)
@ConsolePermissions('policies:read')
export class ConsolePoliciesController {
  constructor(private readonly policies: AmanoPolicyAdminService) {}

  @Get()
  @Header('Cache-Control', 'no-store')
  list(@Req() req: ConsoleRequest, @Param('appId', ParseUUIDPipe) app: string) {
    return this.policies.list(req.consoleIdentity!, app);
  }

  @Post()
  @ConsolePermissions('policies:read', 'policies:write')
  register(
    @Req() req: ConsoleRequest,
    @Param('appId', ParseUUIDPipe) app: string,
    @Body() input: unknown,
  ) {
    return this.policies.register(req.consoleIdentity!, app, input);
  }

  @Get(':policy/revisions')
  @Header('Cache-Control', 'no-store')
  history(
    @Req() req: ConsoleRequest,
    @Param('appId') app: string,
    @Param('policy') policy: string,
  ) {
    return this.policies.history(req.consoleIdentity!, app, policy);
  }

  @Get(':policy/revisions/:revision')
  @Header('Cache-Control', 'no-store')
  detail(
    @Req() req: ConsoleRequest,
    @Param('appId') app: string,
    @Param('policy') policy: string,
    @Param('revision') revision: string,
  ) {
    return this.policies.detail(req.consoleIdentity!, app, policy, revision);
  }

  @Post(':policy/revisions')
  @ConsolePermissions('policies:read', 'policies:write')
  draft(
    @Req() req: ConsoleRequest,
    @Param('appId') app: string,
    @Param('policy') policy: string,
    @Body() input: unknown,
  ) {
    return this.policies.draft(req.consoleIdentity!, app, policy, input);
  }

  @Post(':policy/revisions/:revision/approve')
  @HttpCode(200)
  @ConsolePermissions('policies:read', 'policies:approve')
  approve(
    @Req() req: ConsoleRequest,
    @Param('appId') app: string,
    @Param('policy') policy: string,
    @Param('revision') revision: string,
    @Body() input: unknown,
  ) {
    return this.policies.approve(
      req.consoleIdentity!,
      app,
      policy,
      revision,
      input,
    );
  }

  @Post(':policy/revisions/:revision/withdraw')
  @HttpCode(200)
  @ConsolePermissions('policies:read', 'policies:approve')
  withdraw(
    @Req() req: ConsoleRequest,
    @Param('appId') app: string,
    @Param('policy') policy: string,
    @Param('revision') revision: string,
    @Body() input: unknown,
  ) {
    return this.policies.withdraw(
      req.consoleIdentity!,
      app,
      policy,
      revision,
      input,
    );
  }

  @Post(':policy/search')
  @HttpCode(200)
  search(
    @Req() req: ConsoleRequest,
    @Param('appId') app: string,
    @Param('policy') policy: string,
    @Body() input: unknown,
  ) {
    return this.policies.search(req.consoleIdentity!, app, policy, input);
  }
}
