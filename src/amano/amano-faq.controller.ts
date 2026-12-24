import {
  Body,
  Controller,
  Header,
  HttpCode,
  Post,
  Req,
  Res,
} from '@nestjs/common';
import { ApiExcludeController } from '@nestjs/swagger';
import type { Request, Response } from 'express';
import { PreserveResponseBody } from '../common/http/aws-metrics.interceptor';
import { AmanoDeskExecution } from './amano-desk-execution';
import { contractVersion, faqSystem, parseFaq, prepareFaq } from './amano-faq';

@ApiExcludeController()
@Controller('v1/amano')
export class AmanoFaqController {
  constructor(private readonly desk: AmanoDeskExecution) {}
  @Post('faq-decisions')
  @HttpCode(200)
  @PreserveResponseBody()
  @Header('Cache-Control', 'no-store')
  async decide(
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
    @Body() value: unknown,
  ) {
    return this.desk.execute(req, res, 'FAQ', () => {
      const input = parseFaq(value);
      const faq = prepareFaq(input);
      return {
        input,
        system: faqSystem,
        message: faq.message,
        maxTokens: 48 + input.candidates.length * 24,
        read(output, modelVersion) {
          const ref = faq.read(output);
          return {
            contractVersion,
            requestId: input.requestId,
            version: input.version,
            decision: ref ? 'MATCH' : 'REVIEW',
            ref,
            modelVersion,
          };
        },
      };
    });
  }
}
