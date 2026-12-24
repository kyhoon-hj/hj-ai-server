export const AMANO_SCOPE_VERSION = 'amano-scope-v1';
export const AMANO_SCOPE_MAX_TTL_SECONDS = 300;
export const AMANO_SCOPE_IDENTIFIER = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

export const AMANO_PERMISSIONS = [
  'policies:search',
  'policies:revalidate',
  'generation:create',
  'operations:read',
] as const;

export type AmanoPermission = (typeof AMANO_PERMISSIONS)[number];

export type AmanoScope = {
  grantId: string;
  jobId: string;
  inquiryRef: string;
  parkingId: string;
  productCode: string | null;
  allowCommon: boolean;
  channel: 'ADMIN';
  permissions: AmanoPermission[];
};

export function isAmanoIdentifier(value: unknown): value is string {
  return typeof value === 'string' && AMANO_SCOPE_IDENTIFIER.test(value);
}

export function isAmanoPermission(value: unknown): value is AmanoPermission {
  return AMANO_PERMISSIONS.some((permission) => permission === value);
}
