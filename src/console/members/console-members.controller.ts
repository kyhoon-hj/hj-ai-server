import {
  Body,
  Controller,
  Delete,
  Get,
  Header,
  HttpCode,
  Param,
  ParseUUIDPipe,
  Put,
  Query,
  Req,
  UseGuards,
} from '@nestjs/common';
import {
  ArrayUnique,
  IsArray,
  IsIn,
  IsOptional,
  IsString,
  MaxLength,
} from 'class-validator';
import {
  CONSOLE_PERMISSIONS,
  type ConsolePermission,
  type ConsoleRequest,
} from '../security/console-identity-context';
import { ConsolePermissionGuard } from '../security/console-permission.guard';
import { ConsoleMembersService } from './console-members.service';
import { MAX_CONSOLE_DIRECTORY_CURSOR_LENGTH } from './works-company-directory.service';

class ListConsoleMembersDto {
  @IsOptional()
  @IsIn(['works', 'console'])
  source?: 'works' | 'console';

  @IsOptional()
  @IsString()
  @MaxLength(MAX_CONSOLE_DIRECTORY_CURSOR_LENGTH)
  cursor?: string;
}

class SetConsoleMemberPermissionsDto {
  @IsArray()
  @ArrayUnique()
  @IsIn(CONSOLE_PERMISSIONS, { each: true })
  permissions!: ConsolePermission[];
}

@Controller('console-api/v1/members')
@UseGuards(ConsolePermissionGuard)
export class ConsoleMembersController {
  constructor(private readonly members: ConsoleMembersService) {}

  @Get()
  @Header('Cache-Control', 'private, no-store')
  list(@Query() query: ListConsoleMembersDto, @Req() request: ConsoleRequest) {
    return this.members.list(
      request.consoleIdentity!,
      query.source,
      query.cursor,
    );
  }

  @Put(':worksUserId/permissions')
  @Header('Cache-Control', 'private, no-store')
  update(
    @Param('worksUserId', ParseUUIDPipe) worksUserId: string,
    @Body() dto: SetConsoleMemberPermissionsDto,
    @Req() request: ConsoleRequest,
  ) {
    return this.members.update(
      request.consoleIdentity!,
      worksUserId,
      dto.permissions,
      request.correlationId,
    );
  }

  @Delete(':worksUserId/permissions')
  @HttpCode(204)
  @Header('Cache-Control', 'private, no-store')
  async revoke(
    @Param('worksUserId', ParseUUIDPipe) worksUserId: string,
    @Req() request: ConsoleRequest,
  ) {
    await this.members.update(
      request.consoleIdentity!,
      worksUserId,
      null,
      request.correlationId,
    );
  }
}
