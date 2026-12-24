import {
  ForbiddenException,
  Logger,
  UnauthorizedException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { ModuleRef } from '@nestjs/core';
import type { Request, Response as ExpressResponse } from 'express';
import { ConsoleWorksAuthService } from './console-works-auth.service';
import { WorksCommonClient } from './works-common-client';

describe('Works exchange failure diagnostics', () => {
  const state = 'a'.repeat(43);
  const secret = 'server-secret-never-log';
  const code = 'authorization-code-never-log';
  let warning: jest.SpyInstance;
  let fetchMock: jest.SpyInstance;
  let service: ConsoleWorksAuthService;

  beforeEach(() => {
    warning = jest.spyOn(Logger.prototype, 'warn').mockImplementation();
    fetchMock = jest.spyOn(globalThis, 'fetch');
    const config = new ConfigService({
      CONSOLE_WORKS_SSO_ENABLED: 'true',
      CONSOLE_PUBLIC_ORIGIN: 'https://console.test',
      WORKS_API_ORIGIN: 'https://works.test',
      WORKS_PUBLIC_ORIGIN: 'https://works.test',
      WORKS_CONSOLE_CLIENT_ID: 'client',
      WORKS_CONSOLE_CLIENT_SECRET: secret,
    });
    service = new ConsoleWorksAuthService(
      config,
      {
        get: () => ({
          consoleAuthState: { deleteMany: () => ({ count: 1 }) },
        }),
      } as unknown as ModuleRef,
      new WorksCommonClient(config),
    );
  });

  afterEach(() => jest.restoreAllMocks());

  async function rejectCallback(expected = UnauthorizedException) {
    const response = { cookie: jest.fn(), setHeader: jest.fn() };
    await expect(
      service.callback(
        {
          headers: { cookie: `hj_console_state=${state}` },
          query: { state, code },
        } as unknown as Request,
        response as unknown as ExpressResponse,
      ),
    ).rejects.toThrow(expected);
    const logs = JSON.stringify(warning.mock.calls);
    expect(logs).not.toContain(secret);
    expect(logs).not.toContain(code);
    expect(logs).not.toContain(state);
  }

  it('preserves the Works system-manager restriction as an actionable 403', async () => {
    fetchMock.mockResolvedValue(
      new Response(
        JSON.stringify({
          error: { code: 'SYSTEM_MANAGER_ACCESS_UNSUPPORTED', message: secret },
        }),
        { status: 403 },
      ),
    );
    const response = { cookie: jest.fn(), setHeader: jest.fn() };
    const failure = await service
      .callback(
        {
          headers: { cookie: `hj_console_state=${state}` },
          query: { state, code },
        } as unknown as Request,
        response as unknown as ExpressResponse,
      )
      .catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(ForbiddenException);
    expect((failure as ForbiddenException).getStatus()).toBe(403);
    const body = (failure as ForbiddenException).getResponse() as {
      code: string;
      message: string;
    };
    expect(body.code).toBe('WORKS_SYSTEM_MANAGER_ACCESS_UNSUPPORTED');
    expect(body.message).toContain('시스템 관리자가 아닌 회사 계정');
    expect(JSON.stringify(failure)).not.toContain(secret);
    expect(response.cookie.mock.calls).toHaveLength(1);
    expect(response.cookie).toHaveBeenCalledWith(
      'hj_console_state',
      '',
      expect.objectContaining({ maxAge: 0 }),
    );
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('records status and provider code without echoing the body', async () => {
    fetchMock.mockResolvedValue(
      new Response(
        JSON.stringify({
          error: {
            code: 'SERVICE_CODE_INVALID',
            message: secret,
            details: code,
          },
        }),
        { status: 401 },
      ),
    );
    await rejectCallback();
    expect(warning).toHaveBeenCalledWith(
      'Works SSO exchange rejected: status=401 code=SERVICE_CODE_INVALID',
    );
  });

  it('discards malformed identifiers and unparseable bodies', async () => {
    fetchMock.mockResolvedValue(
      new Response(JSON.stringify({ error: { code: secret } }), {
        status: 403,
      }),
    );
    await rejectCallback();
    expect(warning).toHaveBeenCalledWith(
      'Works SSO exchange rejected: status=403 code=UNKNOWN',
    );
    fetchMock.mockResolvedValue(
      new Response('<html>unavailable</html>', { status: 502 }),
    );
    await rejectCallback();
    expect(warning).toHaveBeenCalledWith(
      'Works SSO exchange rejected: status=502 code=UNKNOWN',
    );
  });

  it('distinguishes transport and JSON failures without exception text', async () => {
    fetchMock.mockRejectedValue(new Error(secret));
    await rejectCallback();
    expect(warning).toHaveBeenCalledWith(
      'Works SSO exchange failed: phase=request status=none',
    );
    fetchMock.mockResolvedValue(new Response('not-json', { status: 200 }));
    await rejectCallback();
    expect(warning).toHaveBeenCalledWith(
      'Works SSO exchange failed: phase=json status=200',
    );
  });
});
