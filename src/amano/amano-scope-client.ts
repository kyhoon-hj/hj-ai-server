import { Injectable, ServiceUnavailableException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
  AMANO_SCOPE_MAX_TTL_SECONDS,
  AMANO_SCOPE_VERSION,
  isAmanoIdentifier,
  isAmanoPermission,
  type AmanoScope,
} from './amano-scope.contract';

const INTROSPECTION_TIMEOUT_MS = 2000;
const MAX_INTROSPECTION_RESPONSE_BYTES = 8192;

@Injectable()
export class AmanoScopeClient {
  constructor(private readonly config: ConfigService) {}

  async introspect(
    token: string,
    appId: string,
    organizationId: string,
    requestSignal?: AbortSignal,
  ): Promise<AmanoScope | null> {
    const timeout = AbortSignal.timeout(INTROSPECTION_TIMEOUT_MS);
    const signal = requestSignal
      ? AbortSignal.any([requestSignal, timeout])
      : timeout;
    try {
      const response = await fetch(
        this.config.getOrThrow<string>('AMANO_SCOPE_INTROSPECTION_URL'),
        {
          method: 'POST',
          headers: {
            authorization:
              'Bearer ' +
              this.config.getOrThrow<string>('AMANO_SCOPE_INTROSPECTION_KEY'),
            'content-type': 'application/json',
            accept: 'application/json',
          },
          body: JSON.stringify({ contractVersion: AMANO_SCOPE_VERSION, token }),
          signal,
          redirect: 'error',
          cache: 'no-store',
        },
      );
      if (response.status !== 200) {
        await response.body?.cancel();
        throw new Error('Unexpected introspection HTTP status');
      }
      const payload = await this.readResponse(response);
      signal.throwIfAborted();
      return this.parseScope(payload, appId, organizationId);
    } catch {
      throw new ServiceUnavailableException({
        code: 'AMANO_SCOPE_UNAVAILABLE',
        message: '범위 증표 상태를 확인할 수 없습니다.',
      });
    }
  }

  private async readResponse(response: Response): Promise<unknown> {
    if (
      !response.body ||
      !/^application\/json(?:\s*;|$)/i.test(
        response.headers.get('content-type') ?? '',
      )
    ) {
      await response.body?.cancel();
      throw new Error('Unexpected introspection response type');
    }
    const reader = response.body.getReader();
    const decoder = new TextDecoder('utf-8', { fatal: true });
    let body = '';
    let bytes = 0;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) return JSON.parse(body + decoder.decode()) as unknown;
        bytes += value.byteLength;
        if (bytes > MAX_INTROSPECTION_RESPONSE_BYTES) {
          throw new Error('Introspection response exceeds size limit');
        }
        body += decoder.decode(value, { stream: true });
      }
    } finally {
      await reader.cancel();
    }
  }

  private parseScope(
    value: unknown,
    appId: string,
    organizationId: string,
  ): AmanoScope | null {
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
      throw new Error('Invalid introspection response');
    }
    const data = value as Record<string, unknown>;
    if (
      data.contractVersion !== AMANO_SCOPE_VERSION ||
      typeof data.active !== 'boolean'
    ) {
      throw new Error('Invalid introspection envelope');
    }
    if (!data.active) return null;

    const {
      issuer,
      audience,
      issuedAt,
      expiresAt,
      grantId,
      jobId,
      inquiryRef,
      parkingId,
      productCode,
      allowCommon,
      channel,
      permissions,
    } = data;
    if (
      issuer !== this.config.getOrThrow<string>('AMANO_SCOPE_ISSUER') ||
      audience !== this.config.getOrThrow<string>('AMANO_SCOPE_AUDIENCE') ||
      data.appId !== appId ||
      data.organizationId !== organizationId
    )
      return null;

    if (
      typeof issuedAt !== 'number' ||
      !Number.isSafeInteger(issuedAt) ||
      typeof expiresAt !== 'number' ||
      !Number.isSafeInteger(expiresAt) ||
      !isAmanoIdentifier(grantId) ||
      !isAmanoIdentifier(jobId) ||
      !isAmanoIdentifier(inquiryRef) ||
      !isAmanoIdentifier(parkingId) ||
      (productCode !== null && !isAmanoIdentifier(productCode)) ||
      typeof allowCommon !== 'boolean' ||
      channel !== 'ADMIN' ||
      !Array.isArray(permissions) ||
      permissions.length === 0 ||
      !permissions.every(isAmanoPermission) ||
      new Set(permissions).size !== permissions.length
    )
      throw new Error('Invalid active scope');

    const now = Math.floor(Date.now() / 1000);
    if (
      issuedAt > now ||
      expiresAt <= now ||
      expiresAt - issuedAt > AMANO_SCOPE_MAX_TTL_SECONDS
    )
      return null;

    return {
      grantId,
      jobId,
      inquiryRef,
      parkingId,
      productCode,
      allowCommon,
      channel,
      permissions,
    };
  }
}
