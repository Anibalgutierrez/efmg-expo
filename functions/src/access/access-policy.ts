export type AccessType =
  | 'family'
  | 'coach'
  | 'publisher'
  | 'collaborator';

export type AccessStatus = 'active' | 'revoked';

export interface AccessAssignment {
  accessType: AccessType;
  status: AccessStatus;
  permissions: string[];
  categoryIds: string[];
}

export interface AccessRecord {
  uid: string;
  assignments: AccessAssignment[];
  guardianId?: string | null;
}

export const EFMG_ADMIN_PERMISSIONS = [
  'system.admin',
  'access.manage',
  'families.manage',
  'families.guardians.manage',
  'treasury.ledger.read',
  'treasury.charges.create',
  'treasury.payments.record',
  'treasury.payments.reverse',
  'treasury.rates.manage',
  'treasury.diagnostics.read',
  'treasury.summaries.backfill',
] as const;

export type EFMGAdminPermission = (typeof EFMG_ADMIN_PERMISSIONS)[number];

export interface EFMGAdminAuthorization {
  uid: string;
  status: 'active' | 'revoked';
  permissions: EFMGAdminPermission[];
  schemaVersion: 1;
}

const ACCESS_TYPES = new Set<AccessType>([
  'family',
  'coach',
  'publisher',
  'collaborator',
]);

function isNonEmptyString(value: unknown): value is string {
  return (
    typeof value === 'string'
    && value.trim().length > 0
    && value.length <= 140
  );
}

function isAssignment(value: unknown): value is AccessAssignment {
  if (
    value === null
    || typeof value !== 'object'
    || Array.isArray(value)
  ) {
    return false;
  }

  const assignment = value as Record<string, unknown>;

  if (
    !ACCESS_TYPES.has(assignment.accessType as AccessType)
    || (assignment.status !== 'active' && assignment.status !== 'revoked')
    || !Array.isArray(assignment.permissions)
    || !assignment.permissions.every(isNonEmptyString)
    || !Array.isArray(assignment.categoryIds)
    || !assignment.categoryIds.every(isNonEmptyString)
  ) {
    return false;
  }

  if (new Set(assignment.permissions).size !== assignment.permissions.length) {
    return false;
  }

  if (new Set(assignment.categoryIds).size !== assignment.categoryIds.length) {
    return false;
  }

  if (
    assignment.accessType !== 'coach'
    && assignment.categoryIds.length > 0
  ) {
    return false;
  }

  if (
    assignment.accessType === 'coach'
    && assignment.status === 'active'
    && assignment.categoryIds.length === 0
  ) {
    return false;
  }

  return true;
}

export function isAccessRecord(value: unknown): value is AccessRecord {
  if (
    value === null
    || typeof value !== 'object'
    || Array.isArray(value)
  ) {
    return false;
  }

  const record = value as Record<string, unknown>;

  if (
    !isNonEmptyString(record.uid)
    || !Array.isArray(record.assignments)
    || !record.assignments.every(isAssignment)
    || (
      record.guardianId !== undefined
      && record.guardianId !== null
      && !isNonEmptyString(record.guardianId)
    )
  ) {
    return false;
  }

  const types = record.assignments.map(
    (assignment) => (assignment as AccessAssignment).accessType,
  );

  return new Set(types).size === types.length;
}

export function isActiveAccess(value: unknown): value is AccessRecord {
  return (
    isAccessRecord(value)
    && value.assignments.some(
      (assignment) => assignment.status === 'active',
    )
  );
}

export function isEFMGAdminAuthorization(
  value: unknown,
  expectedUid?: string,
): value is EFMGAdminAuthorization {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return false;
  }

  const record = value as Record<string, unknown>;
  if (
    !isNonEmptyString(record.uid)
    || (expectedUid !== undefined && record.uid !== expectedUid)
    || (record.status !== 'active' && record.status !== 'revoked')
    || record.schemaVersion !== 1
    || !Array.isArray(record.permissions)
    || !record.permissions.every((permission) => (
      typeof permission === 'string'
      && EFMG_ADMIN_PERMISSIONS.includes(permission as EFMGAdminPermission)
    ))
  ) {
    return false;
  }

  const allowedFields = new Set([
    'uid', 'email', 'status', 'permissions', 'schemaVersion',
    'createdAt', 'updatedAt', 'createdBy', 'reason',
  ]);
  return (
    Object.keys(record).every((key) => allowedFields.has(key))
    && new Set(record.permissions).size === record.permissions.length
  );
}

export function hasEFMGAdminPermission(
  value: unknown,
  uid: string,
  permission: EFMGAdminPermission,
): boolean {
  return (
    isEFMGAdminAuthorization(value, uid)
    && value.status === 'active'
    && value.permissions.includes(permission)
  );
}

export function hasPermission(
  access: unknown,
  permission: string,
): boolean {
  if (!isNonEmptyString(permission)) {
    return false;
  }

  return (
    isActiveAccess(access)
    && access.assignments.some(
      (assignment) => (
        assignment.status === 'active'
        && assignment.permissions.includes(permission)
      ),
    )
  );
}

export function canAccessFamily(
  access: unknown,
  familyId: unknown,
  link: unknown,
): boolean {
  if (!isNonEmptyString(familyId)) {
    return false;
  }

  if (
    !isAccessRecord(access)
    || !isNonEmptyString(access.guardianId)
  ) {
    return false;
  }

  if (
    link === null
    || typeof link !== 'object'
    || Array.isArray(link)
  ) {
    return false;
  }

  const familyLink = link as Record<string, unknown>;

  return (
    familyLink.familyId === familyId
    && familyLink.guardianId === access.guardianId
    && familyLink.status === 'active'
  );
}

export function canAccessAssignedCategory(
  access: unknown,
  categoryId: unknown,
  permission: string,
): boolean {
  if (
    !isNonEmptyString(categoryId)
    || !isNonEmptyString(permission)
  ) {
    return false;
  }

  if (!isActiveAccess(access)) {
    return false;
  }

  return access.assignments.some(
    (assignment) => (
      assignment.accessType === 'coach'
      && assignment.status === 'active'
      && assignment.categoryIds.includes(categoryId)
      && assignment.permissions.includes(permission)
    ),
  );
}
