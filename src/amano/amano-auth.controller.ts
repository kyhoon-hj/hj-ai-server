import {
  Body,
  Controller,
  ForbiddenException,
  Header,
  HttpCode,
  NotFoundException,
  Post,
  Req,
  UseGuards,
} from '@nestjs/common';
import { ApiExcludeController } from '@nestjs/swagger';
import { IsIn, IsString, Matches } from 'class-validator';
import { AmanoScopeGuard, type AmanoScopeRequest } from './amano-scope.guard';
import {
  AMANO_PERMISSIONS,
  AMANO_SCOPE_IDENTIFIER,
  type AmanoPermission,
} from './amano-scope.contract';

class VerifyAmanoScopeDto {
  @IsString()
  @Matches(AMANO_SCOPE_IDENTIFIER)
  jobId!: string;

  @IsIn(AMANO_PERMISSIONS)
  permission!: AmanoPermission;
}

@ApiExcludeController()
@Controller('v1/amano/auth')
@UseGuards(AmanoScopeGuard)
export class AmanoAuthController {
  @Post('verify')
  @HttpCode(204)
  @Header('Cache-Control', 'no-store')
  verify(
    @Body() input: VerifyAmanoScopeDto,
    @Req() request: AmanoScopeRequest,
  ): void {
    const scope = request.amanoScope;
    if (scope.jobId !== input.jobId) throw new NotFoundException();
    if (!scope.permissions.includes(input.permission))
      throw new ForbiddenException();
  }
}
