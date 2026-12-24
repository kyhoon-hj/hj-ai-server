import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  GatewayTimeoutException,
  HttpException,
  Injectable,
  NotFoundException,
  ServiceUnavailableException,
  UnauthorizedException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { ConverseCommandOutput } from '@aws-sdk/client-bedrock-runtime';
import { Prisma, type AmanoOperation } from '@prisma/client';
import { createHash, randomUUID, timingSafeEqual } from 'node:crypto';
import type { Request, Response } from 'express';
import { AppInfoService } from '../app-info/app-info.service';
import { BedrockService } from '../bedrock/bedrock.service';
import { PrismaService } from '../prisma/prisma.service';
import { measuredTokenCount } from '../usage-quota/usage-quota-policy';
import {
  AmanoConsoleGeneration,
  type ConsoleOutcome,
  providerRejections,
} from './amano-console-generation';

const hash = (value: string) =>
  createHash('sha256').update(value).digest('hex');
const routes = {
  FAQ: ['CUSTOMER', 'faq:decide', 'faq-decisions'],
  INTENT: ['CUSTOMER', 'inquiry:decide', 'inquiry-decisions'],
  ASSIST: ['ADMIN', 'inquiry:draft', 'inquiry-drafts'],
} as const;
type Route = keyof typeof routes;
export type DeskAuth = {
  amanoAppId: string;
  amanoOrganizationId: string;
  scopeHash: string;
  expectedModel?: string;
};
export type DeskPlan = {
  input: { requestId: string };
  system: string;
  message: string;
  maxTokens: number;
  read: (output: ConverseCommandOutput, modelId: string) => DeskResult;
  validate?: () => Promise<void>;
};
type DeskResult = Prisma.InputJsonObject &
  ({ decision: string } | { status: string });
function single(req: Request, name: string) {
  const values = req.headersDistinct[name];
  return values?.length === 1 ? values[0] : undefined;
}

@Injectable()
export class AmanoDeskExecution {
  constructor(
    private readonly config: ConfigService,
    private readonly apps: AppInfoService,
    private readonly db: PrismaService,
    private readonly generation: AmanoConsoleGeneration,
    private readonly bedrock: BedrockService,
  ) {}

  private async authorize(req: Request, route: Route): Promise<DeskAuth> {
    const environment = this.config.get<string>('NODE_ENV');
    if (environment !== 'development' && environment !== 'test')
      throw new NotFoundException();
    const prefix = 'AMANO_' + route;
    const expectedModel =
      route === 'FAQ'
        ? undefined
        : this.config.get<string>(prefix + '_MODEL_ID');
    if (route !== 'FAQ') {
      if (
        this.config.get<string>(prefix + '_ENABLED') !== 'true' ||
        !expectedModel
      )
        throw new NotFoundException();
      if (!req.secure) throw new ForbiddenException();
    }
    const digest = this.config.get<string>(prefix + '_TOKEN_SHA256') ?? '';
    const expires = this.config.get<string>(prefix + '_TOKEN_EXPIRES_AT') ?? '';
    const amanoOrganizationId = this.config.get<string>(
      'AMANO_SCOPE_ORGANIZATION_ID',
    );
    if (!amanoOrganizationId || !/^[a-f0-9]{64}$/.test(digest))
      throw new NotFoundException();
    const key = single(req, 'x-app-key');
    const token = single(req, 'authorization')?.match(
      /^Bearer ([A-Za-z0-9_-]{43})$/i,
    )?.[1];
    if (
      !key ||
      key.includes(',') ||
      !token ||
      req.headersDistinct.appkey ||
      req.headersDistinct['x-appkey'] ||
      !(Date.parse(expires) > Date.now())
    )
      throw new UnauthorizedException();
    const amanoAppId = this.config.getOrThrow<string>('AMANO_SCOPE_APP_ID');
    const binding = (role: Route) =>
      hash(
        [
          routes[role][0],
          routes[role][1],
          amanoOrganizationId,
          amanoAppId,
        ].join(':'),
      );
    const scopeHash = binding(route);
    if (
      !timingSafeEqual(
        Buffer.from(digest),
        Buffer.from(hash([scopeHash, expires, token].join(':'))),
      )
    )
      throw new UnauthorizedException();
    // Fail closed if a new credential accidentally reuses a customer secret.
    if (route !== 'FAQ') {
      for (const other of Object.keys(routes) as Route[]) {
        if (other === route) continue;
        const name = 'AMANO_' + other;
        const otherExpiry = this.config.get<string>(name + '_TOKEN_EXPIRES_AT');
        if (
          otherExpiry &&
          this.config.get<string>(name + '_TOKEN_SHA256') ===
            hash([binding(other), otherExpiry, token].join(':'))
        )
          throw new ForbiddenException();
      }
    }
    const app = await this.apps.validateAppKey(key, 'amano');
    if (!app) throw new UnauthorizedException();
    if (
      app.status !== 'active' ||
      app.id !== amanoAppId ||
      !(await this.db.consoleAppOwnership.findFirst({
        where: {
          appInfoId: app.id,
          organizationId: amanoOrganizationId,
          organization: { status: 'ACTIVE' },
        },
      }))
    )
      throw new ForbiddenException();
    return { amanoAppId, amanoOrganizationId, scopeHash, expectedModel };
  }

  async execute(
    req: Request,
    res: Response,
    route: Route,
    prepare: (auth: DeskAuth) => DeskPlan,
  ) {
    const startedAt = Date.now();
    const deadline = startedAt + 7800;
    const auth = await this.authorize(req, route);
    const prepared = prepare(auth);
    const { input, system, maxTokens } = prepared;
    const { requestId } = input;
    const path = routes[route][2];
    const endpoint = '/v1/amano/' + path;
    if (
      !req.is('application/json') ||
      single(req, 'x-request-id') !== requestId ||
      single(req, 'idempotency-key') !== requestId
    )
      throw new BadRequestException();
    res.setHeader('X-Request-Id', requestId);
    const operationId =
      (route === 'FAQ' ? 'faq:' : 'inquiry:') + requestId.toLowerCase();
    const appId = auth.amanoAppId;
    const inputHash = hash(JSON.stringify(input));
    const id = randomUUID();
    let stage = 'begin';
    const row = await this.db
      .$transaction(async (tx) => {
        // Limit only this transaction, before Prisma's 5s interactive timeout.
        await tx.$executeRaw`SET LOCAL lock_timeout = '4s'`;
        stage = 'claim';
        const created = await tx.amanoOperation.createMany({
          skipDuplicates: true,
          data: [
            {
              id,
              appId,
              operationId,
              requestId,
              jobId: requestId,
              inputHash,
              scopeHash: auth.scopeHash,
              kind: route,
              status: 'RUNNING',
              executions: 1,
              deadlineEpochMs: BigInt(deadline + 5000),
              body: {},
            },
          ],
        });
        if (!created.count)
          return tx.amanoOperation.findUniqueOrThrow({
            where: { appId_operationId: { appId, operationId } },
          });
        await prepared.validate?.();
        stage = 'model-and-quota';
        const modelId = await this.generation.reserve(
          tx,
          auth,
          id,
          'amano.' + path,
          Buffer.byteLength(system + prepared.message) + maxTokens,
        );
        if (auth.expectedModel && modelId !== auth.expectedModel)
          throw new ForbiddenException();
        stage = 'commit';
        if (Date.now() >= deadline) throw new GatewayTimeoutException();
        return tx.amanoOperation.update({
          where: { id },
          data: { body: { modelVersion: modelId } },
        });
      })
      .catch((error: unknown) => {
        if (error instanceof HttpException) throw error;
        const code =
          error instanceof Prisma.PrismaClientKnownRequestError
            ? error.code
            : 'UNEXPECTED';
        // The local HTTPS runner disables Nest logging. Never print raw DB errors.
        console.error(
          JSON.stringify({
            event: route.toLowerCase() + '_admission_failed',
            requestId,
            stage,
            code,
            elapsedMs: Date.now() - startedAt,
          }),
        );
        if (
          [
            'P2010',
            'P2024',
            'P2028',
            'P2034',
            'P1001',
            'P1002',
            'P1008',
          ].includes(code)
        )
          throw new ServiceUnavailableException(
            route + '_ADMISSION_UNAVAILABLE',
          );
        throw error;
      });
    if (
      row.scopeHash !== auth.scopeHash ||
      row.inputHash !== inputHash ||
      row.kind !== route
    )
      throw new ConflictException();
    const modelId = (row.body as { modelVersion: string }).modelVersion;
    if (row.id !== id) {
      if (auth.expectedModel && modelId !== auth.expectedModel)
        throw new ForbiddenException();
      if (
        [
          'MATCH',
          'REVIEW',
          'FAQ_MATCH',
          'CLARIFY',
          'ASSIST',
          'HUMAN_REVIEW',
          'BLOCKED',
          'ALLOWED',
          'PARTIAL',
        ].includes(row.status)
      ) {
        await prepared.validate?.();
        return row.body;
      }
      if (row.status === 'RUNNING') {
        if (Number(row.deadlineEpochMs) > Date.now())
          throw new ConflictException();
        await this.finish(row, endpoint, { modelId });
      }
      if (row.status === 'FAILED') throw new ServiceUnavailableException();
      throw new GatewayTimeoutException();
    }
    const outcome: ConsoleOutcome = { modelId };
    let body: DeskResult | undefined;
    try {
      const remaining = deadline - Date.now();
      if (remaining <= 0) throw new GatewayTimeoutException();
      const output = await this.bedrock.converseOnce(
        {
          modelId,
          system: [{ text: system }],
          messages: [{ role: 'user', content: [{ text: prepared.message }] }],
          inferenceConfig: { maxTokens, temperature: 0 },
        },
        remaining,
      );
      outcome.inputTokens = measuredTokenCount(output.usage?.inputTokens);
      outcome.outputTokens = measuredTokenCount(output.usage?.outputTokens);
      outcome.totalTokens =
        measuredTokenCount(output.usage?.totalTokens) || undefined;
      body = prepared.read(output, modelId);
    } catch (error) {
      outcome.providerRejected =
        error instanceof Error && providerRejections.has(error.name);
    }
    await this.finish(row, endpoint, outcome, body);
    if (outcome.providerRejected) throw new ServiceUnavailableException();
    if (!outcome.totalTokens) throw new GatewayTimeoutException();
    if (!body) throw new ServiceUnavailableException();
    await prepared.validate?.();
    return body;
  }

  private async finish(
    row: AmanoOperation,
    endpoint: string,
    outcome: ConsoleOutcome,
    body?: DeskResult,
  ) {
    const { totalTokens } = outcome;
    const status =
      totalTokens && body
        ? typeof body.decision === 'string'
          ? body.decision
          : (body.status as string)
        : outcome.providerRejected
          ? 'FAILED'
          : 'UNKNOWN';
    await this.db.$transaction(async (tx) => {
      const updated = await tx.amanoOperation.updateMany({
        where: { id: row.id, status: 'RUNNING' },
        data: {
          status,
          deadlineEpochMs: null,
          ...(totalTokens && body ? { body } : {}),
        },
      });
      if (!updated.count) throw new GatewayTimeoutException();
      await this.generation.account(tx, row, status, outcome, endpoint);
      if (totalTokens)
        await tx.amanoSettlement.create({
          data: { operationKey: row.id, totalTokens },
        });
    });
  }
}
