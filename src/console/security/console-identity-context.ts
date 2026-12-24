import type { CorrelatedRequest } from '../../common/http/correlation-id.middleware';

export const CONSOLE_PERMISSIONS = [
  'apps:read',
  'apps:write',
  'credentials:read',
  'credentials:rotate',
  'credentials:revoke',
  'usage:read',
  'logs:read',
  'knowledge:read',
  'knowledge:write',
  'policies:read',
  'policies:write',
  'policies:approve',
  'members:read',
  'members:manage',
  'billing:read',
  'billing:manage',
  'audit:read',
] as const;

export type ConsolePermission = (typeof CONSOLE_PERMISSIONS)[number];

export const worksCommonAccess = Symbol('worksCommonAccess');

export interface ConsoleIdentityContext {
  [worksCommonAccess]?: { bindingId: string; canReadDirectory: boolean };
  authenticationSource: 'works-session' | 'test-fixture';
  identityId: string;
  worksUserId: string;
  identityStatus: 'ACTIVE' | 'DISABLED';
  organizationId: string;
  worksOrganizationId: string;
  organizationStatus: 'ACTIVE' | 'DISABLED';
  membershipId: string;
  membershipStatus: 'ACTIVE' | 'REMOVED';
  permissions: readonly ConsolePermission[];
  displayName?: string;
  organizationName?: string;
}

export type ConsoleRequest = CorrelatedRequest & {
  params?: Record<string, string | undefined>;
  consoleIdentity?: ConsoleIdentityContext;
};
