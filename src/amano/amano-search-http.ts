import { randomUUID } from 'node:crypto';
import type { Request, Response } from 'express';

export const searchContractVersion = 's1-synthetic-r4';

export function searchRequestId(request: Request) {
  const values = request.headersDistinct['x-request-id'];
  return values?.length === 1 && values[0].length > 0 ? values[0] : undefined;
}

// Parser and guard failures can occur before the controller runs.
export function writeAmanoContractError(
  request: Request,
  response: Response,
  status: number,
  cause: unknown,
): boolean {
  const lookup =
    request.method === 'GET' &&
    /\/v1\/amano\/operations\/[^/]+\/?$/i.test(request.path);
  const submit =
    request.method === 'POST' &&
    /\/v1\/amano\/(policies\/search|generations)\/?$/i.test(request.path);
  if (!submit && !lookup) return false;
  const codes: Partial<Record<number, string>> = {
    400: 'INVALID_INPUT',
    401: 'UNAUTHENTICATED',
    403: 'SCOPE_DENIED',
    ...(lookup && cause === 'OPERATION_NOT_FOUND'
      ? { 404: 'OPERATION_NOT_FOUND' }
      : {}),
    409: 'IDEMPOTENCY_CONFLICT',
    422:
      cause === 'CONFLICTING_EVIDENCE' ? 'CONFLICTING_EVIDENCE' : 'NO_EVIDENCE',
    429: 'RATE_LIMITED',
    503:
      cause === 'AMANO_SCOPE_UNAVAILABLE'
        ? 'AMANO_SCOPE_UNAVAILABLE'
        : 'PROVIDER_FAILURE',
    504: 'OUTCOME_UNKNOWN',
  };
  const code = codes[status];
  if (!code) return false;
  const requestId = searchRequestId(request) ?? randomUUID();
  response.setHeader('X-Request-Id', requestId);
  response.setHeader('Cache-Control', 'no-store');
  response
    .status(status)
    .json({ contractVersion: searchContractVersion, requestId, code });
  return true;
}
