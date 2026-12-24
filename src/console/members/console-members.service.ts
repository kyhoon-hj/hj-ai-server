import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import { isUUID } from 'class-validator';
import { PrismaService } from '../../prisma/prisma.service';
import {
  CONSOLE_PERMISSIONS,
  type ConsoleIdentityContext,
  type ConsolePermission,
} from '../security/console-identity-context';
import {
  WORKS_DIRECTORY_PAGE_SIZE,
  WorksCompanyDirectoryService,
} from './works-company-directory.service';

const MEMBERSHIP_SELECT = {
  id: true,
  status: true,
  worksRole: true,
  permissions: true,
  identity: {
    select: {
      id: true,
      worksUserId: true,
      status: true,
      displayName: true,
      email: true,
    },
  },
  organization: {
    select: { displayName: true, status: true, worksOrganizationId: true },
  },
} satisfies Prisma.ConsoleMembershipSelect;

type Membership = Prisma.ConsoleMembershipGetPayload<{
  select: typeof MEMBERSHIP_SELECT;
}>;

@Injectable()
export class ConsoleMembersService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly directory: WorksCompanyDirectoryService,
  ) {}

  async list(
    identity: ConsoleIdentityContext,
    source = 'works',
    cursor?: string,
  ) {
    const actor = await this.actor(this.prisma, identity);
    const canManage = this.canManage(actor);
    const permissions = this.assignablePermissions(actor);
    const worksEnabled = this.directory.enabled(identity);
    const company = {
      id: actor.organization.worksOrganizationId,
      name: actor.organization.displayName,
    };

    if (source === 'works' && worksEnabled) {
      const page = await this.directory.query(identity, { cursor });
      const bindings = await this.prisma.consoleMembership.findMany({
        where: {
          organizationId: identity.organizationId,
          identity: {
            worksUserId: { in: page.members.map((member) => member.userId) },
          },
        },
        select: MEMBERSHIP_SELECT,
      });
      const byUser = new Map(
        bindings.map((row) => [row.identity.worksUserId, row]),
      );
      return {
        company: { ...company, name: page.name },
        source: 'works',
        worksEnabled,
        canManage,
        permissions,
        nextCursor: page.nextCursor,
        items: page.members.map((member) => {
          const binding = byUser.get(member.userId);
          const status = !binding
            ? 'UNREGISTERED'
            : binding.status === 'REMOVED'
              ? 'REMOVED'
              : binding.worksRole !== member.membershipRole
                ? 'ROLE_CHANGED'
                : 'ACTIVE';
          return {
            ...member,
            consoleStatus:
              binding?.identity.status === 'DISABLED' ? 'DISABLED' : status,
            permissions: binding?.permissions ?? [],
            canEdit:
              binding?.identity.status !== 'DISABLED' &&
              this.canEdit(
                actor,
                member.userId,
                binding,
                member.membershipRole,
              ),
            canRevoke:
              binding?.status === 'ACTIVE' &&
              this.canEdit(
                actor,
                member.userId,
                binding,
                member.membershipRole,
              ),
          };
        }),
      };
    }

    if (cursor && !isUUID(cursor))
      throw new BadRequestException('멤버 목록 위치가 올바르지 않습니다.');
    const bindings = await this.prisma.consoleMembership.findMany({
      where: {
        organizationId: identity.organizationId,
        ...(cursor ? { id: { gt: cursor } } : {}),
      },
      orderBy: { id: 'asc' },
      take: WORKS_DIRECTORY_PAGE_SIZE + 1,
      select: MEMBERSHIP_SELECT,
    });
    return {
      company,
      source: 'console',
      worksEnabled,
      canManage,
      permissions,
      nextCursor:
        bindings.length > WORKS_DIRECTORY_PAGE_SIZE
          ? bindings[WORKS_DIRECTORY_PAGE_SIZE - 1].id
          : null,
      items: bindings.slice(0, WORKS_DIRECTORY_PAGE_SIZE).map((binding) => ({
        userId: binding.identity.worksUserId,
        displayName: binding.identity.displayName ?? '',
        email: binding.identity.email,
        membershipRole: binding.worksRole,
        consoleStatus:
          binding.identity.status === 'DISABLED' ? 'DISABLED' : binding.status,
        permissions: binding.permissions,
        canEdit: false,
        canRevoke:
          binding.status === 'ACTIVE' &&
          this.canEdit(actor, binding.identity.worksUserId, binding),
      })),
    };
  }

  async update(
    identity: ConsoleIdentityContext,
    worksUserId: string,
    permissions: ConsolePermission[] | null,
    requestId?: string,
  ) {
    worksUserId = worksUserId.toLowerCase();
    const actor = await this.actor(this.prisma, identity);
    if (!this.canManage(actor) || actor.identity.worksUserId === worksUserId)
      throw new ForbiddenException('다른 멤버의 권한만 관리할 수 있습니다.');
    if (permissions && !permissions.length)
      throw new BadRequestException('권한을 하나 이상 선택하세요.');
    const member =
      permissions === null
        ? undefined
        : (await this.directory.query(identity, { userId: worksUserId }))
            .members[0];
    if (permissions !== null && !member)
      throw new NotFoundException(
        '현재 회사의 Works 사용자로 확인되지 않았습니다.',
      );

    return this.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM console_organization WHERE id = ${identity.organizationId}::uuid FOR UPDATE`;
      const currentActor = await this.actor(tx, identity);
      const target = await tx.consoleMembership.findFirst({
        where: {
          organizationId: identity.organizationId,
          identity: { worksUserId },
        },
        select: MEMBERSHIP_SELECT,
      });
      if (!target && !member)
        throw new NotFoundException('Console 멤버십을 찾을 수 없습니다.');
      if (
        !this.canEdit(currentActor, worksUserId, target, member?.membershipRole)
      )
        throw new ForbiddenException('이 멤버의 권한을 관리할 수 없습니다.');
      if (
        permissions?.some(
          (permission) =>
            !this.assignablePermissions(currentActor).includes(permission) ||
            (permission === 'members:manage' &&
              member?.membershipRole !== 'ADMIN'),
        )
      )
        throw new ForbiddenException(
          '이 멤버에게 부여할 수 없는 권한이 포함되어 있습니다.',
        );
      if (permissions === null && target?.status === 'REMOVED')
        return { status: 'REMOVED', permissions: [] };

      const now = new Date();
      const nextPermissions = CONSOLE_PERMISSIONS.filter((permission) =>
        permissions?.includes(permission),
      );
      let bindingId: string;
      if (member) {
        const targetIdentity = await tx.consoleIdentity.upsert({
          where: { worksUserId },
          create: {
            worksUserId,
            displayName: member.displayName,
            email: member.email,
            lastSyncedAt: now,
          },
          update: {
            displayName: member.displayName,
            lastSyncedAt: now,
          },
          select: { id: true, status: true },
        });
        if (targetIdentity.status !== 'ACTIVE')
          throw new ForbiddenException('비활성화된 Console 사용자입니다.');
        if (
          target?.status === 'ACTIVE' &&
          target.worksRole === member.membershipRole &&
          nextPermissions.length === target.permissions.length &&
          nextPermissions.every((permission) =>
            target.permissions.includes(permission),
          )
        )
          return { status: 'ACTIVE', permissions: nextPermissions };
        const data = {
          worksRole: member.membershipRole,
          status: 'ACTIVE' as const,
          permissions: nextPermissions,
          lastSyncedAt: now,
        };
        const membership = await tx.consoleMembership.upsert({
          where: {
            organizationId_identityId: {
              organizationId: identity.organizationId,
              identityId: targetIdentity.id,
            },
          },
          create: {
            ...data,
            organizationId: identity.organizationId,
            identityId: targetIdentity.id,
          },
          update: data,
          select: { id: true },
        });
        bindingId = membership.id;
      } else {
        bindingId = target!.id;
        await tx.consoleMembership.update({
          where: { id: bindingId },
          data: { status: 'REMOVED', permissions: [] },
        });
      }
      await tx.consoleSession.deleteMany({
        where: { membershipId: bindingId },
      });
      await tx.securityAuditEvent.create({
        data: {
          eventType: member
            ? 'CONSOLE_MEMBER_PERMISSIONS_UPDATED'
            : 'CONSOLE_MEMBER_ACCESS_REVOKED',
          actorType: 'console-user',
          actorId: identity.worksUserId,
          requestId,
          consoleIdentityId: identity.identityId,
          consoleOrganizationId: identity.organizationId,
          worksUserId: identity.worksUserId,
          worksOrganizationId: identity.worksOrganizationId,
          metadata: {
            targetWorksUserId: worksUserId,
            previousState: target?.status ?? 'UNREGISTERED',
            changedFields: 'permissions,status',
            permissions: nextPermissions.join(','),
          },
        },
      });
      return {
        status: member ? 'ACTIVE' : 'REMOVED',
        permissions: nextPermissions,
      };
    });
  }

  private async actor(
    db: Pick<Prisma.TransactionClient, 'consoleMembership'>,
    identity: ConsoleIdentityContext,
  ) {
    const actor = await db.consoleMembership.findFirst({
      where: {
        id: identity.membershipId,
        organizationId: identity.organizationId,
        identityId: identity.identityId,
      },
      select: MEMBERSHIP_SELECT,
    });
    if (
      !actor ||
      actor.status !== 'ACTIVE' ||
      actor.identity.status !== 'ACTIVE' ||
      actor.organization.status !== 'ACTIVE' ||
      actor.organization.worksOrganizationId !== identity.worksOrganizationId ||
      actor.identity.worksUserId !== identity.worksUserId ||
      (!this.canManage(actor) && !actor.permissions.includes('members:read'))
    )
      throw new ForbiddenException('회사 멤버를 조회할 권한이 없습니다.');
    return actor;
  }

  private canManage(actor: Membership) {
    return (
      actor.worksRole === 'OWNER' ||
      (actor.worksRole === 'ADMIN' &&
        actor.permissions.includes('members:manage'))
    );
  }

  private canEdit(
    actor: Membership,
    userId: string,
    target?: Membership | null,
    worksRole?: Membership['worksRole'],
  ) {
    if (
      !this.canManage(actor) ||
      actor.identity.worksUserId === userId ||
      target?.worksRole === 'OWNER' ||
      worksRole === 'OWNER'
    )
      return false;
    if (actor.worksRole === 'OWNER') return true;
    return (
      target?.worksRole !== 'ADMIN' &&
      worksRole !== 'ADMIN' &&
      (target?.permissions.every((permission) =>
        actor.permissions.includes(permission),
      ) ??
        true)
    );
  }

  private assignablePermissions(actor: Membership): ConsolePermission[] {
    if (actor.worksRole === 'OWNER') return [...CONSOLE_PERMISSIONS];
    if (!this.canManage(actor)) return [];
    return CONSOLE_PERMISSIONS.filter(
      (permission) =>
        permission !== 'members:manage' &&
        actor.permissions.includes(permission),
    );
  }
}
