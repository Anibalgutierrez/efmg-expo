import { createHash } from 'node:crypto';
import { getAuth } from 'firebase-admin/auth';
import {
  getFirestore,
  Timestamp,
  type Firestore,
  type Transaction,
} from 'firebase-admin/firestore';
import { HttpsError, onCall } from 'firebase-functions/v2/https';
import { logger } from 'firebase-functions';
import { requireEFMGAdminPermission } from './access-authorization';
import { hasEFMGAdminPermission } from './access-policy';
import {
  isVerifiedGoogleIdentity,
  type CallableAuthIdentity,
  type GoogleIdentityUser,
} from './google-identity';

export type AccessType = 'family' | 'coach' | 'publisher' | 'collaborator';
export type AccessStatus = 'active' | 'revoked';

export interface AccessAssignment {
  accessType: AccessType;
  status: AccessStatus;
  permissions: string[];
  categoryIds: string[];
}

interface AccessInput extends AccessAssignment {
  email: string;
  reason: string;
}

interface AuthUser extends GoogleIdentityUser {
  uid: string;
  email?: string;
  emailVerified: boolean;
  disabled: boolean;
  providerData: Array<{ providerId: string }>;
}

const ACCESS_TYPES = new Set<AccessType>([
  'family',
  'coach',
  'publisher',
  'collaborator',
]);

const PERMISSIONS: Record<AccessType, Set<string>> = {
  family: new Set([
    'family.read',
    'family.contact.update',
    'treasury.read',
    'treasury.payment.report',
    'feed.read',
    'feed.comment',
    'communication.acknowledge',
  ]),
  coach: new Set([
    'students.read',
    'sports-profile.read',
    'attendance.manage',
    'feed.publish',
    'feed.comment.moderate.own',
  ]),
  publisher: new Set([
    'feed.publish',
    'feed.comment',
  ]),
  collaborator: new Set([
    'students.manage',
    'payments.register',
    'payments.verify',
    'posts.publish',
    'comments.moderate',
    'communications.manage',
  ]),
};

function isNonEmptyString(value: unknown, max = 140): value is string {
  return (
    typeof value === 'string'
    && value.trim().length > 0
    && value.length <= max
  );
}

/** Resolves a guardian only when both account indexes and the active profile agree. */
export async function resolveActiveGuardianIdInTransaction(
  transaction: Transaction,
  db: Firestore,
  uid: string,
  hasGoogleFamilyIdentity: boolean,
): Promise<string | null> {
  if (!hasGoogleFamilyIdentity) return null;

  const accountSnapshot = await transaction.get(
    db.collection('guardianAccountLinks').doc(uid),
  );
  if (!accountSnapshot.exists) return null;

  const account = accountSnapshot.data() ?? {};
  const guardianId = account.guardianId;
  if (
    account.uid !== uid
    || account.status !== 'active'
    || typeof account.verifiedEmailHash !== 'string'
    || !/^[0-9a-f]{64}$/.test(account.verifiedEmailHash)
    || !isNonEmptyString(guardianId)
    || guardianId.includes('/')
    || !isNonEmptyString(account.lastOperationId)
  ) return null;

  const activeAccountSnapshot = await transaction.get(
    db.collection('guardianActiveAccountByGuardian').doc(guardianId),
  );
  const activeAccount = activeAccountSnapshot.data() ?? {};
  if (
    !activeAccountSnapshot.exists
    || activeAccount.guardianId !== guardianId
    || activeAccount.uid !== uid
    || activeAccount.status !== 'active'
    || activeAccount.lastOperationId !== account.lastOperationId
  ) return null;

  const guardianSnapshot = await transaction.get(
    db.collection('guardians').doc(guardianId),
  );
  const guardian = guardianSnapshot.data() ?? {};
  if (
    !guardianSnapshot.exists
    || guardian.id !== guardianId
    || guardian.status !== 'active'
  ) return null;

  return guardianId;
}

export function normalizeEmail(value: unknown): string {
  if (typeof value !== 'string') {
    throw new HttpsError('invalid-argument', 'email is invalid.');
  }

  const email = value.trim().toLowerCase();

  if (
    email.length > 254
    || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)
  ) {
    throw new HttpsError('invalid-argument', 'email is invalid.');
  }

  return email;
}

export function getEmailHash(email: string): string {
  return createHash('sha256')
    .update(normalizeEmail(email), 'utf8')
    .digest('hex');
}

function isAccessType(value: unknown): value is AccessType {
  return ACCESS_TYPES.has(value as AccessType);
}

/**
 * Convierte registros anteriores de esquema 1 a una asignación.
 * No modifica documentos: solamente permite que la siguiente operación
 * administrativa los actualice al esquema 2.
 */
function readStoredAssignments(record: Record<string, unknown>): AccessAssignment[] {
  const stored = record.assignments;

  if (Array.isArray(stored)) {
    return stored.map((item) => {
      if (
        item === null
        || typeof item !== 'object'
        || Array.isArray(item)
      ) {
        throw new HttpsError('internal', 'Stored access assignment is invalid.');
      }

      const assignment = item as Record<string, unknown>;

      if (
        !isAccessType(assignment.accessType)
        || (assignment.status !== 'active' && assignment.status !== 'revoked')
        || !Array.isArray(assignment.permissions)
        || !assignment.permissions.every((p) => isNonEmptyString(p, 100))
        || !Array.isArray(assignment.categoryIds)
        || !assignment.categoryIds.every((id) => isNonEmptyString(id))
      ) {
        throw new HttpsError('internal', 'Stored access assignment is invalid.');
      }

      return {
        accessType: assignment.accessType,
        status: assignment.status,
        permissions: assignment.permissions as string[],
        categoryIds: assignment.categoryIds as string[],
      };
    });
  }

  // Compatibilidad con el documento anterior, que tenía una sola función.
  if (
    isAccessType(record.accessType)
    && (record.status === 'active' || record.status === 'revoked')
    && Array.isArray(record.permissions)
    && record.permissions.every((p) => isNonEmptyString(p, 100))
  ) {
    const categoryIds = Array.isArray(record.categoryIds)
      ? record.categoryIds
      : [];

    if (!categoryIds.every((id) => isNonEmptyString(id))) {
      throw new HttpsError('internal', 'Legacy category assignments are invalid.');
    }

    return [{
      accessType: record.accessType,
      status: record.status,
      permissions: record.permissions as string[],
      categoryIds: categoryIds as string[],
    }];
  }

  return [];
}

export function validateAccessInput(value: unknown): AccessInput {
  if (
    value === null
    || typeof value !== 'object'
    || Array.isArray(value)
  ) {
    throw new HttpsError('invalid-argument', 'Request data must be an object.');
  }

  const data = value as Record<string, unknown>;
  const allowedFields = [
    'email',
    'accessType',
    'status',
    'permissions',
    'categoryIds',
    'reason',
  ];

  if (Object.keys(data).some((key) => !allowedFields.includes(key))) {
    throw new HttpsError('invalid-argument', 'Unsupported request fields.');
  }

  const email = normalizeEmail(data.email);

  if (!isAccessType(data.accessType)) {
    throw new HttpsError('invalid-argument', 'accessType is invalid.');
  }

  if (data.status !== 'active' && data.status !== 'revoked') {
    throw new HttpsError('invalid-argument', 'status is invalid.');
  }

  if (!Array.isArray(data.permissions) || data.permissions.length > 30) {
    throw new HttpsError('invalid-argument', 'permissions must be an array.');
  }

  const permissions = data.permissions as unknown[];

  if (
    !permissions.every((permission) => isNonEmptyString(permission, 100))
    || new Set(permissions).size !== permissions.length
  ) {
    throw new HttpsError(
      'invalid-argument',
      'permissions contain invalid or duplicate entries.',
    );
  }

  const accessType = data.accessType;
  const allowedPermissions = PERMISSIONS[accessType];

  if (
    permissions.some(
      (permission) => !allowedPermissions.has(permission as string),
    )
  ) {
    throw new HttpsError(
      'permission-denied',
      'One or more permissions are not allowed for this access type.',
    );
  }

  const categoryIds = data.categoryIds === undefined
    ? []
    : data.categoryIds;

  if (
    !Array.isArray(categoryIds)
    || categoryIds.length > 50
    || !categoryIds.every(
      (id) => isNonEmptyString(id) && !id.includes('/'),
    )
    || new Set(categoryIds).size !== categoryIds.length
  ) {
    throw new HttpsError('invalid-argument', 'categoryIds are invalid.');
  }

  if (
    data.status === 'active'
    && accessType === 'coach'
    && categoryIds.length === 0
  ) {
    throw new HttpsError(
      'invalid-argument',
      'A coach must have at least one assigned category.',
    );
  }

  if (accessType !== 'coach' && categoryIds.length > 0) {
    throw new HttpsError(
      'invalid-argument',
      'Only coaches can receive category assignments.',
    );
  }

  if (!isNonEmptyString(data.reason, 500) || data.reason.trim().length < 5) {
    throw new HttpsError(
      'invalid-argument',
      'A reason of at least 5 characters is required.',
    );
  }

  return {
    email,
    accessType,
    status: data.status,
    permissions: permissions as string[],
    categoryIds: categoryIds as string[],
    reason: data.reason.trim(),
  };
}

function upsertAssignment(
  assignments: AccessAssignment[],
  input: AccessAssignment,
): AccessAssignment[] {
  const existingIndex = assignments.findIndex(
    (assignment) => assignment.accessType === input.accessType,
  );

  if (existingIndex === -1) {
    return [...assignments, input];
  }

  return assignments.map((assignment, index) => (
    index === existingIndex ? input : assignment
  ));
}

/**
 * Administración crea o modifica una función sin alterar las demás.
 */
export async function setUserAccessHandler(
  request: {
    auth?: { uid: string };
    data: unknown;
  },
  db: Firestore = getFirestore(),
) {
  const actorUid = await requireEFMGAdminPermission(request, 'access.manage', db);
  const input = validateAccessInput(request.data);
  const emailHash = getEmailHash(input.email);

  const invitationRef = db.collection('accessInvitations').doc(emailHash);
  const auditRef = db.collection('accessAudit').doc();
  const now = Timestamp.now();

  let linked = false;

  await db.runTransaction(async (transaction) => {
    const invitationSnapshot = await transaction.get(invitationRef);
    const previous = invitationSnapshot.exists
      ? invitationSnapshot.data() ?? {}
      : {};

    const claimedUid = typeof previous.claimedUid === 'string'
      ? previous.claimedUid
      : null;

    const accessRef = claimedUid
      ? db.collection('userAccess').doc(claimedUid)
      : null;

    const accessSnapshot = accessRef
      ? await transaction.get(accessRef)
      : null;

    const previousAssignments = readStoredAssignments(previous);

    const nextAssignment: AccessAssignment = {
      accessType: input.accessType,
      status: input.status,
      permissions: input.permissions,
      categoryIds: input.categoryIds,
    };

    const nextAssignments = upsertAssignment(
      previousAssignments,
      nextAssignment,
    );

    const nextRecord = {
      emailNormalized: input.email,
      emailHash,
      assignments: nextAssignments,
      claimedUid,
      schemaVersion: 2,
      createdAt: previous.createdAt ?? now,
      createdBy: previous.createdBy ?? actorUid,
      updatedAt: now,
      updatedBy: actorUid,
    };

    transaction.set(invitationRef, nextRecord);

    if (accessRef && accessSnapshot) {
      const previousAccess = accessSnapshot.exists
        ? accessSnapshot.data() ?? {}
        : {};

      const accessAssignments = readStoredAssignments(previousAccess);
      const synchronizedAssignments = upsertAssignment(
        accessAssignments,
        nextAssignment,
      );

      transaction.set(accessRef, {
        uid: claimedUid,
        emailHash,
        assignments: synchronizedAssignments,
        schemaVersion: 2,
        createdAt: previousAccess.createdAt ?? now,
        createdBy: previousAccess.createdBy ?? actorUid,
        updatedAt: now,
        updatedBy: actorUid,
      });
    }

    linked = Boolean(claimedUid);

    transaction.set(auditRef, {
      action: input.status === 'revoked'
        ? 'access.assignment.revoked'
        : previousAssignments.some(
          (assignment) => assignment.accessType === input.accessType,
        )
          ? 'access.assignment.updated'
          : 'access.assignment.created',
      targetEmailHash: emailHash,
      targetUid: claimedUid,
      accessType: input.accessType,
      actorUid,
      reason: input.reason,
      before: previousAssignments.find(
        (assignment) => assignment.accessType === input.accessType,
      ) ?? null,
      after: nextAssignment,
      createdAt: now,
    });
  });

  return {
    emailHash,
    accessType: input.accessType,
    status: input.status,
    linked,
  };
}

/**
 * Resuelve todas las funciones activas de la cuenta autenticada.
 */
export async function resolveMyAccessHandler(
  request: {
    auth?: CallableAuthIdentity;
  },
  db: Firestore = getFirestore(),
  getAuthUser: (uid: string) => Promise<AuthUser> = async (uid) => (
    getAuth().getUser(uid)
  ),
) {
  if (!request.auth?.uid) {
    throw new HttpsError('unauthenticated', 'Authentication is required.');
  }

  const uid = request.auth.uid;
  let authUser: AuthUser;

  try {
    authUser = await getAuthUser(uid);
  } catch {
    throw new HttpsError(
      'unauthenticated',
      'The authenticated account could not be verified.',
    );
  }

  if (
    authUser.uid !== uid
    || authUser.disabled
    || authUser.emailVerified !== true
    || !authUser.email
  ) {
    throw new HttpsError(
      'permission-denied',
      'A verified Google account email is required.',
    );
  }

  const email = normalizeEmail(authUser.email);
  const emailHash = getEmailHash(email);
  let tokenEmailMatchesAuthEmail = false;
  try {
    tokenEmailMatchesAuthEmail = (
      normalizeEmail(request.auth.token?.email) === email
    );
  } catch {
    tokenEmailMatchesAuthEmail = false;
  }
  logger.info('resolveMyAccess identity diagnostics', {
    stage: 'resolveMyAccess.googleIdentity',
    emailVerifiedClaim: request.auth.token?.email_verified === true,
    googleSignInProviderClaim:
      request.auth.token?.firebase?.sign_in_provider === 'google.com',
    googleProviderPresentInAuthUser: authUser.providerData.some(
      (provider) => provider.providerId === 'google.com',
    ),
    tokenEmailMatchesAuthEmail,
  });
  const hasGoogleFamilyIdentity = isVerifiedGoogleIdentity(
    request.auth,
    authUser,
    uid,
  );

  const invitationRef = db.collection('accessInvitations').doc(emailHash);
  const accessRef = db.collection('userAccess').doc(uid);
  const adminAccessRef = db.collection('efmg2AdminAccess').doc(uid);
  const auditRef = db.collection('accessAudit').doc();
  const now = Timestamp.now();

  let result: {
    uid: string;
    assignments: AccessAssignment[];
    guardianId: string | null;
    canManageFamilies: boolean;
    canManageFamilyGuardians: boolean;
  } | null = null;

  await db.runTransaction(async (transaction) => {
    const invitationSnapshot = await transaction.get(invitationRef);
    const accessSnapshot = await transaction.get(accessRef);
    const adminAccessSnapshot = await transaction.get(adminAccessRef);
    const canManageFamilies = hasEFMGAdminPermission(
      adminAccessSnapshot.data(),
      uid,
      'families.manage',
    );
    const canManageFamilyGuardians = canManageFamilies
      || hasEFMGAdminPermission(
        adminAccessSnapshot.data(),
        uid,
        'families.guardians.manage',
      );
    const guardianId = await resolveActiveGuardianIdInTransaction(
      transaction,
      db,
      uid,
      hasGoogleFamilyIdentity,
    );

    if (!invitationSnapshot.exists) {
      result = {
        uid,
        assignments: [],
        guardianId,
        canManageFamilies,
        canManageFamilyGuardians,
      };
      return;
    }

    const invitation = invitationSnapshot.data() ?? {};
    const assignments = readStoredAssignments(invitation);
    const resolvedAssignments = hasGoogleFamilyIdentity
      ? assignments
      : assignments.filter((assignment) => assignment.accessType !== 'family');

    if (!assignments.some((assignment) => assignment.status === 'active')) {
      throw new HttpsError(
        'permission-denied',
        'This account has no active authorization.',
      );
    }

    if (
      invitation.claimedUid
      && invitation.claimedUid !== uid
    ) {
      throw new HttpsError(
        'permission-denied',
        'This authorization is already linked to another account.',
      );
    }

    const previousAccess = accessSnapshot.exists
      ? accessSnapshot.data() ?? {}
      : {};

    if (
      previousAccess.emailHash
      && previousAccess.emailHash !== emailHash
    ) {
      throw new HttpsError(
        'permission-denied',
        'The account is linked to a different authorization.',
      );
    }

    const previousAssignments = readStoredAssignments(previousAccess);
    const firstClaim = invitation.claimedUid !== uid;

    transaction.set(invitationRef, {
      ...invitation,
      assignments,
      claimedUid: uid,
      claimedAt: invitation.claimedAt ?? now,
      schemaVersion: 2,
      updatedAt: now,
    });

    transaction.set(accessRef, {
      uid,
      emailHash,
      assignments,
      schemaVersion: 2,
      createdAt: previousAccess.createdAt ?? now,
      createdBy: previousAccess.createdBy ?? 'system',
      updatedAt: now,
      updatedBy: 'system',
    });

    if (firstClaim) {
      transaction.set(auditRef, {
        action: 'access.claimed',
        targetEmailHash: emailHash,
        targetUid: uid,
        actorUid: uid,
        reason: 'First verified account binding',
        before: {
          claimedUid: invitation.claimedUid ?? null,
        },
        after: {
          claimedUid: uid,
          assignments,
        },
        createdAt: now,
      });
    }

    result = {
      uid,
      assignments: resolvedAssignments,
      guardianId,
      canManageFamilies,
      canManageFamilyGuardians,
    };
  });

  if (!result) {
    throw new HttpsError('internal', 'Access resolution failed.');
  }

  return result;
}

export const setUserAccess = onCall(
  (request) => setUserAccessHandler(request),
);

export const resolveMyAccess = onCall(
  (request) => resolveMyAccessHandler(request),
);
