import {
  BadRequestException,
  Body,
  Controller,
  Get,
  Header,
  Param,
  Post,
  Req,
  Res,
  UseGuards,
} from '@nestjs/common';
import { ApiExcludeController } from '@nestjs/swagger';
import type { Response } from 'express';
import { PreserveResponseBody } from '../common/http/aws-metrics.interceptor';
import { AmanoScopeGuard, type AmanoScopeRequest } from './amano-scope.guard';
import { searchRequestId } from './amano-search-http';
import { AmanoOperationsService } from './amano-operations.service';

function attempt(request: AmanoScopeRequest, response: Response) {
  const id = searchRequestId(request);
  if (!id) throw new BadRequestException();
  response.setHeader('X-Request-Id', id);
  return id;
}
@ApiExcludeController()
@Controller('v1/amano')
@UseGuards(AmanoScopeGuard)
export class AmanoGenerationController {
  constructor(private readonly operations: AmanoOperationsService) {}
  @Post('generations')
  @PreserveResponseBody()
  @Header('Cache-Control', 'no-store')
  async submit(
    @Req() request: AmanoScopeRequest,
    @Res({ passthrough: true }) response: Response,
    @Body() input: unknown,
  ) {
    const body = await this.operations.submit(
      request,
      input,
      attempt(request, response),
    );
    if (!body) throw new Error('Missing durable operation');
    if (body.status === 'ACCEPTED' || body.status === 'RUNNING') {
      response
        .status(202)
        .setHeader(
          'Location',
          '/v1/amano/operations/' + encodeURIComponent(body.operationId),
        );
    } else response.status(200);
    return body;
  }
  @Get('operations/:operationId')
  @PreserveResponseBody()
  @Header('Cache-Control', 'no-store')
  lookup(
    @Req() request: AmanoScopeRequest,
    @Res({ passthrough: true }) response: Response,
    @Param('operationId') id: string,
  ) {
    attempt(request, response);
    return this.operations.lookup(request, id);
  }
}
