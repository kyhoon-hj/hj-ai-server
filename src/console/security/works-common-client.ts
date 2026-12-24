import {
  HttpException,
  Injectable,
  ServiceUnavailableException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { isUUID } from 'class-validator';
import {
  HJ_WORKS_MEMBERSHIP_ROLES,
  type HjWorksMembershipRole,
} from '../contracts/hj-works-identity.contract';

export const WORKS_COMMON_VERSION = 'HJW-SERVICE-INTEGRATION 1.0.0';

export function worksRecord(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new Error('Invalid Works response');
  return value as Record<string, unknown>;
}

export function worksName(value: unknown) {
  if (typeof value !== 'string' || !value.trim() || value.length > 200)
    throw new Error('Invalid Works name');
  return value;
}

export function worksUuid(value: unknown) {
  if (typeof value !== 'string' || !isUUID(value))
    throw new Error('Invalid Works identifier');
  return value.toLowerCase();
}

export function worksRole(value: unknown): HjWorksMembershipRole {
  if (!HJ_WORKS_MEMBERSHIP_ROLES.includes(value as HjWorksMembershipRole))
    throw new Error('Invalid Works membership role');
  return value as HjWorksMembershipRole;
}

@Injectable()
export class WorksCommonClient {
  constructor(private readonly config: ConfigService) {}

  enabled() {
    return (
      this.config.get<string>('CONSOLE_WORKS_COMMON_API_ENABLED') === 'true'
    );
  }

  request(
    path: string,
    options: {
      bindingId?: string;
      body?: Record<string, unknown>;
      query?: URLSearchParams;
    } = {},
  ) {
    const clientId = this.config.getOrThrow<string>('WORKS_CONSOLE_CLIENT_ID');
    const secret = this.config.getOrThrow<string>(
      'WORKS_CONSOLE_CLIENT_SECRET',
    );
    const endpoint = new URL(
      '/api/v1/integrations/v1/' + path,
      this.config.getOrThrow<string>('WORKS_API_ORIGIN'),
    );
    if (options.query) endpoint.search = options.query.toString();
    const headers = {
      authorization:
        'Basic ' + Buffer.from(clientId + ':' + secret).toString('base64'),
      accept: 'application/json',
      ...(options.bindingId && {
        'x-delegation-binding': options.bindingId,
        'x-contract-version': WORKS_COMMON_VERSION,
      }),
      ...(options.body && { 'content-type': 'application/json' }),
    };
    return fetch(endpoint, {
      method: options.body ? 'POST' : 'GET',
      headers,
      body:
        options.body &&
        JSON.stringify({
          ...options.body,
          contractVersion: WORKS_COMMON_VERSION,
        }),
      signal: AbortSignal.timeout(7000),
      redirect: 'error',
    });
  }

  parseBinding(value: unknown) {
    const data = worksRecord(value);
    const expiresAt = new Date(
      typeof data.expiresAt === 'string' ? data.expiresAt : '',
    );
    const issuer = this.config.getOrThrow<string>(
      'WORKS_CONSOLE_IDENTITY_ISSUER',
    );
    if (
      data.contractVersion !== WORKS_COMMON_VERSION ||
      data.identityIssuer !== issuer ||
      worksRecord(data.accessContext).mode !== 'MEMBER' ||
      !Array.isArray(data.scopes) ||
      !Number.isFinite(expiresAt.getTime()) ||
      expiresAt.getTime() <= Date.now()
    )
      throw new Error('Invalid Works binding');
    const membershipRole = worksRole(data.membershipRole);
    return {
      bindingId: worksUuid(data.bindingId),
      worksUserId: worksUuid(data.userId),
      worksOrganizationId: worksUuid(data.tenantId),
      membershipRole,
      expiresAt,
      canReadDirectory: data.scopes.includes('company-directory:read'),
    };
  }

  async profile(binding: ReturnType<WorksCommonClient['parseBinding']>) {
    const response = await this.request('identity', {
      bindingId: binding.bindingId,
    });
    if (!response.ok) throw new Error('Works identity rejected');
    const data = worksRecord(await response.json());
    const user = worksRecord(data.user);
    const tenant = worksRecord(data.tenant);
    if (
      data.accessMode !== 'MEMBER' ||
      worksUuid(user.userId) !== binding.worksUserId ||
      worksUuid(tenant.tenantId) !== binding.worksOrganizationId
    )
      throw new Error('Invalid Works profile');
    return {
      displayName: worksName(user.name),
      organizationName: worksName(tenant.name),
    };
  }

  async introspect(bindingId: string) {
    try {
      const response = await this.request('introspect', {
        bindingId,
        body: {},
      });
      if (response.status === 401 || response.status === 403) return null;
      if (!response.ok) throw this.unavailable(response);
      const data = worksRecord(await response.json());
      if (
        data.contractVersion === WORKS_COMMON_VERSION &&
        data.active === false
      )
        return null;
      if (data.active !== true) throw new Error('Invalid Works access result');
      return this.parseBinding(data);
    } catch (error) {
      if (error instanceof HttpException) throw error;
      throw this.unavailable();
    }
  }

  unavailable(response?: Response) {
    const retryAfter = response?.headers.get('retry-after');
    if (response?.status === 429)
      return new HttpException(
        {
          statusCode: 429,
          message: 'Works 요청이 많습니다. 잠시 후 다시 시도해 주세요.',
          ...(retryAfter &&
            /^\d{1,6}$/.test(retryAfter) && {
              retryAfterSeconds: Number(retryAfter),
            }),
        },
        429,
      );
    return new ServiceUnavailableException(
      'Works 연결을 확인하지 못했습니다. 잠시 후 다시 시도해 주세요.',
    );
  }
}
