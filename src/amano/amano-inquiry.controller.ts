import {
  Body,
  Controller,
  GatewayTimeoutException,
  HttpCode,
  Post,
  Req,
  Res,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { ApiExcludeController } from '@nestjs/swagger';
import type { Request, Response } from 'express';
import { PreserveResponseBody } from '../common/http/aws-metrics.interceptor';
import { AmanoDeskExecution } from './amano-desk-execution';
import { prepareAssist, prepareIntent } from './amano-inquiry';

@ApiExcludeController()
@Controller('v1/amano')
export class AmanoInquiryController {
  constructor(
    private readonly desk: AmanoDeskExecution,
    private readonly config: ConfigService,
  ) {}

  @Post('inquiry-decisions')
  @HttpCode(200)
  @PreserveResponseBody()
  decide(
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
    @Body() value: unknown,
  ) {
    return this.run(req, res, 'INTENT', value);
  }

  @Post('inquiry-drafts')
  @HttpCode(200)
  @PreserveResponseBody()
  draft(
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
    @Body() value: unknown,
  ) {
    return this.run(req, res, 'ASSIST', value);
  }

  private async run(
    req: Request,
    res: Response,
    route: 'INTENT' | 'ASSIST',
    value: unknown,
  ) {
    res.setHeader('Cache-Control', 'no-store');
    let timer: NodeJS.Timeout | undefined;
    // An HTTP timeout does not cancel settlement of a dispatched operation.
    try {
      return await Promise.race([
        this.desk.execute(req, res, route, (auth) =>
          route === 'INTENT'
            ? prepareIntent(value)
            : prepareAssist(
                value,
                auth,
                this.config.get<string>('AMANO_ASSIST_APPROVAL_PATH'),
              ),
        ),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new GatewayTimeoutException()), 8500);
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  }
}
