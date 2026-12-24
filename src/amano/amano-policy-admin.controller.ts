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
import { ApiExcludeController } from '@nestjs/swagger';
import {
  AdminApiKeyGuard,
  type AdminRequest,
} from '../common/guards/admin-api-key.guard';
import { AdminRoles } from '../common/guards/admin-roles.decorator';
import { AmanoPolicyAdminService } from './amano-policy-admin.service';

@ApiExcludeController()
@Controller('admin/amano/apps/:appId/policies')
@UseGuards(AdminApiKeyGuard)
@AdminRoles('knowledge-operator', 'platform-admin')
export class AmanoPolicyAdminController {
  constructor(private readonly policies: AmanoPolicyAdminService) {}
  @Post()
  register(
    @Req() req: AdminRequest,
    @Param('appId', ParseUUIDPipe) appId: string,
    @Body() input: unknown,
  ) {
    return this.policies.register(req, appId, input);
  }
  @Post(':policyId/revisions')
  draft(
    @Req() req: AdminRequest,
    @Param('appId', ParseUUIDPipe) appId: string,
    @Param('policyId') policyId: string,
    @Body() input: unknown,
  ) {
    return this.policies.draft(req, appId, policyId, input);
  }
  @Post(':policyId/revisions/:revisionId/approve')
  @AdminRoles('platform-admin')
  @HttpCode(200)
  approve(
    @Req() req: AdminRequest,
    @Param('appId', ParseUUIDPipe) appId: string,
    @Param('policyId') policyId: string,
    @Param('revisionId') id: string,
    @Body() input: unknown,
  ) {
    return this.policies.approve(req, appId, policyId, id, input);
  }
  @Post(':policyId/revisions/:revisionId/withdraw')
  @AdminRoles('platform-admin')
  @HttpCode(200)
  withdraw(
    @Req() req: AdminRequest,
    @Param('appId', ParseUUIDPipe) appId: string,
    @Param('policyId') policyId: string,
    @Param('revisionId') id: string,
    @Body() input: unknown,
  ) {
    return this.policies.withdraw(req, appId, policyId, id, input);
  }
  @Get(':policyId/revisions')
  @Header('Cache-Control', 'no-store')
  history(
    @Req() req: AdminRequest,
    @Param('appId', ParseUUIDPipe) appId: string,
    @Param('policyId') policyId: string,
  ) {
    return this.policies.history(req, appId, policyId);
  }
  @Get(':policyId/revisions/:revisionId')
  @Header('Cache-Control', 'no-store')
  detail(
    @Req() req: AdminRequest,
    @Param('appId', ParseUUIDPipe) appId: string,
    @Param('policyId') policyId: string,
    @Param('revisionId') id: string,
  ) {
    return this.policies.detail(req, appId, policyId, id);
  }
}
