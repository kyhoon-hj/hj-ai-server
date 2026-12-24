import {
  createCipheriv,
  createDecipheriv,
  createHmac,
  randomBytes,
} from 'node:crypto';
import {
  BadRequestException,
  ForbiddenException,
  HttpException,
  Injectable,
  ServiceUnavailableException,
  UnauthorizedException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
  worksCommonAccess,
  type ConsoleIdentityContext,
} from '../security/console-identity-context';
import {
  WorksCommonClient,
  worksName,
  worksRecord,
  worksRole,
  worksUuid,
} from '../security/works-common-client';

export const WORKS_DIRECTORY_PAGE_SIZE = 50;
const MAX_WORKS_CURSOR_LENGTH = 1500;
export const MAX_CONSOLE_DIRECTORY_CURSOR_LENGTH = 2040;

function profileLabel(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const label = value.trim();
  return label && label.length <= 120 ? label : null;
}

@Injectable()
export class WorksCompanyDirectoryService {
  constructor(
    private readonly config: ConfigService,
    private readonly common: WorksCommonClient,
  ) {}

  enabled(identity: ConsoleIdentityContext) {
    return (
      this.configured() &&
      identity[worksCommonAccess]?.canReadDirectory === true
    );
  }

  private configured() {
    return (
      this.common.enabled() &&
      this.config.get<string>('CONSOLE_WORKS_DIRECTORY_ENABLED') === 'true'
    );
  }

  async query(
    identity: ConsoleIdentityContext,
    input: { cursor?: string; userId?: string } = {},
  ) {
    if (!this.configured())
      throw new ServiceUnavailableException(
        'Works 회사 명단 연동이 설정되지 않았습니다.',
      );
    const access = identity[worksCommonAccess];
    if (!access)
      throw new UnauthorizedException('Works에 다시 로그인해 주세요.');
    if (!access.canReadDirectory)
      throw new ForbiddenException('Works 회사 명단을 조회할 권한이 없습니다.');

    const query = new URLSearchParams({
      limit: String(WORKS_DIRECTORY_PAGE_SIZE),
    });
    const { bindingId } = access;
    if (input.cursor !== undefined)
      query.set('cursor', this.unwrapCursor(input.cursor, bindingId));
    const path = 'company/members';
    try {
      const response = await this.common.request(
        input.userId ? path + '/' + encodeURIComponent(input.userId) : path,
        { bindingId, query: input.userId ? undefined : query },
      );
      if (input.userId && response.status === 404)
        return { name: '', members: [], nextCursor: null };
      if (response.status === 401)
        throw new UnauthorizedException('Works에 다시 로그인해 주세요.');
      if (response.status === 403)
        throw new ForbiddenException(
          'Works 회사 명단을 조회할 권한이 없습니다.',
        );
      if (response.status === 400 && input.cursor)
        throw new BadRequestException('멤버 목록을 다시 조회해 주세요.');
      if (!response.ok) throw this.common.unavailable(response);

      const data = worksRecord(await response.json());
      const company = worksRecord(data.company);
      const rows = input.userId ? [data.member] : data.members;
      if (
        worksUuid(company.tenantId) !== identity.worksOrganizationId ||
        !Array.isArray(rows) ||
        rows.length > WORKS_DIRECTORY_PAGE_SIZE
      )
        throw new Error('Invalid Works directory');
      const name = worksName(company.name);
      const members = rows.map((value: unknown) => {
        const row = worksRecord(value);
        return {
          userId: worksUuid(row.userId),
          displayName: worksName(row.name),
          department: profileLabel(row.department),
          position: profileLabel(row.position),
          email: null,
          membershipRole: worksRole(row.membershipRole),
        };
      });
      if (
        new Set(members.map((member) => member.userId)).size !==
          members.length ||
        (input.userId && members[0].userId !== input.userId)
      )
        throw new Error('Invalid Works directory selection');
      const nextCursor =
        input.userId || data.nextCursor === null
          ? null
          : this.wrapCursor(data.nextCursor, bindingId);
      return { name, members, nextCursor };
    } catch (error) {
      if (error instanceof HttpException) throw error;
      throw this.common.unavailable();
    }
  }

  private cursorKey() {
    return createHmac(
      'sha256',
      this.config.getOrThrow<string>('WORKS_CONSOLE_CLIENT_SECRET'),
    )
      .update('console-works-directory-cursor')
      .digest();
  }

  private wrapCursor(value: unknown, bindingId: string) {
    // The upstream cursor can encode the binding. Keep both opaque to the browser.
    if (
      typeof value !== 'string' ||
      !value ||
      Buffer.byteLength(value) > MAX_WORKS_CURSOR_LENGTH
    )
      throw new Error('Invalid Works directory cursor');
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', this.cursorKey(), iv);
    cipher.setAAD(Buffer.from(bindingId));
    const encrypted = Buffer.concat([
      cipher.update(value, 'utf8'),
      cipher.final(),
    ]);
    return Buffer.concat([iv, cipher.getAuthTag(), encrypted]).toString(
      'base64url',
    );
  }

  private unwrapCursor(value: string, bindingId: string) {
    try {
      const cursor = Buffer.from(value, 'base64url');
      if (cursor.length <= 28 || cursor.toString('base64url') !== value)
        throw new Error('Invalid Console directory cursor');
      const decipher = createDecipheriv(
        'aes-256-gcm',
        this.cursorKey(),
        cursor.subarray(0, 12),
      );
      decipher.setAuthTag(cursor.subarray(12, 28));
      decipher.setAAD(Buffer.from(bindingId));
      return Buffer.concat([
        decipher.update(cursor.subarray(28)),
        decipher.final(),
      ]).toString('utf8');
    } catch {
      throw new BadRequestException('멤버 목록을 다시 조회해 주세요.');
    }
  }
}
