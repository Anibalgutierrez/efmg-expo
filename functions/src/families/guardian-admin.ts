import { createHash } from 'node:crypto';
import { getAuth } from 'firebase-admin/auth';
import {
  FieldValue,
  getFirestore,
  Timestamp,
  type Firestore,
} from 'firebase-admin/firestore';
import { HttpsError, onCall } from 'firebase-functions/v2/https';
import { resolveActiveGuardianIdInTransaction } from '../access/access-admin';
import { requireEFMGAdminAnyPermission } from '../access/access-authorization';
import {
  isVerifiedGoogleIdentity,
  type CallableAuthIdentity,
  type GoogleIdentityUser,
} from '../access/google-identity';
import {
  cancelGuardianPendingInvitation,
  revokeGuardianAccountAndPendingInvitation,
} from './guardian-account-links';

const GUARDIANS = 'guardians';
const FAMILIES = 'families';
const FAMILY_GUARDIAN_LINKS = 'familyGuardianLinks';
const PROFILE_OPERATIONS = 'guardianProfileCreationOperations';
const PROFILE_AUDIT = 'guardianProfileAudit';
const LINK_OPERATIONS = 'familyGuardianLinkCreationOperations';
const LINK_AUDIT = 'familyGuardianLinkAudit';
const GUARDIAN_PERMISSIONS = ['families.manage', 'families.guardians.manage'] as const;

type CallableRequest = {
  auth?: CallableAuthIdentity;
  data: unknown;
};

interface AuthUser extends GoogleIdentityUser {
  emailVerified: boolean;
  disabled: boolean;
  providerData: Array<{ providerId: string }>;
}

/** Lists active family IDs for the verified guardian account making the call. */
export async function listMyFamilyIdsHandler(
  request: CallableRequest,
  db: Firestore = getFirestore(),
  getAuthUser: (uid: string) => Promise<AuthUser> = async (uid) => (
    getAuth().getUser(uid)
  ),
): Promise<{ familyIds: string[] }> {
  if (!request.auth?.uid) {
    throw new HttpsError('unauthenticated', 'Authentication is required.');
  }
  if (request.data !== undefined && request.data !== null) {
    throw new HttpsError('invalid-argument', 'This operation does not accept data.');
  }

  const uid = request.auth.uid;
  let authUser: AuthUser;
  try {
    authUser = await getAuthUser(uid);
  } catch {
    throw new HttpsError('unauthenticated', 'The authenticated account could not be verified.');
  }
  if (!isVerifiedGoogleIdentity(request.auth, authUser, uid)) {
    throw new HttpsError('permission-denied', 'A verified Google account is required.');
  }

  const familyIds = await db.runTransaction(async (transaction) => {
    const guardianId = await resolveActiveGuardianIdInTransaction(
      transaction,
      db,
      uid,
      true,
    );
    if (!guardianId) return [];

    const linksSnapshot = await transaction.get(
      db.collectionGroup(FAMILY_GUARDIAN_LINKS)
        .where('guardianId', '==', guardianId),
    );
    const canonicalFamilyIds = new Set<string>();
    for (const linkSnapshot of linksSnapshot.docs) {
      const segments = linkSnapshot.ref.path.split('/');
      if (
        segments.length !== 4
        || segments[0] !== FAMILIES
        || segments[2] !== FAMILY_GUARDIAN_LINKS
        || segments[3] !== guardianId
        || linkSnapshot.id !== guardianId
      ) continue;

      const familyId = segments[1];
      const link = linkSnapshot.data() ?? {};
      if (
        link.id !== guardianId
        || link.guardianId !== guardianId
        || link.familyId !== familyId
        || link.status !== 'active'
      ) continue;
      canonicalFamilyIds.add(familyId);
    }

    const activeFamilyIds: string[] = [];
    for (const familyId of canonicalFamilyIds) {
      const familySnapshot = await transaction.get(
        db.collection(FAMILIES).doc(familyId),
      );
      const family = familySnapshot.data() ?? {};
      if (
        familySnapshot.exists
        && family.id === familyId
        && family.status === 'active'
      ) activeFamilyIds.push(familyId);
    }
    return activeFamilyIds;
  });

  return { familyIds };
}

function requireObject(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new HttpsError('invalid-argument', 'Request data must be an object.');
  }
  return value as Record<string, unknown>;
}

function requireOnlyKeys(data: Record<string, unknown>, allowed: readonly string[]): void {
  if (Object.keys(data).some((key) => !allowed.includes(key))) {
    throw new HttpsError('invalid-argument', 'Request data contains unsupported fields.');
  }
}

function requireId(value: unknown, field: string): string {
  if (
    typeof value !== 'string'
    || value.trim().length === 0
    || value.length > 140
    || value.includes('/')
  ) {
    throw new HttpsError('invalid-argument', `${field} is invalid.`);
  }
  return value.trim();
}

function requireIdempotencyKey(value: unknown): string {
  if (typeof value !== 'string' || !/^[A-Za-z0-9_-]{20,128}$/.test(value)) {
    throw new HttpsError(
      'invalid-argument',
      'idempotencyKey must contain 20 to 128 safe characters.',
    );
  }
  return value;
}

function hash(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

function normalizedPhone(value: string): string {
  return value.replace(/\D/g, '');
}

function normalizedEmail(value: string | undefined): string | undefined {
  const email = value?.trim().toLowerCase();
  return email || undefined;
}

function validatePhone(value: unknown): string {
  if (typeof value !== 'string') {
    throw new HttpsError('invalid-argument', 'phone is required.');
  }
  const phone = value.trim();
  const digits = normalizedPhone(phone);
  if (
    phone.length < 7
    || phone.length > 30
    || !/^\+?[\d\s().-]+$/.test(phone)
    || digits.length < 7
    || digits.length > 15
  ) {
    throw new HttpsError(
      'invalid-argument',
      'phone must contain 7 to 15 digits and only common phone formatting characters.',
    );
  }
  return phone;
}

function validateEmail(value: unknown): string | undefined {
  if (value === undefined || value === null || value === '') return undefined;
  if (typeof value !== 'string') {
    throw new HttpsError('invalid-argument', 'email must be a valid email address.');
  }
  const email = value.trim().toLowerCase();
  if (email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    throw new HttpsError('invalid-argument', 'email must be valid and at most 254 characters.');
  }
  return email;
}

function validateName(value: unknown, field: string): string {
  const name = typeof value === 'string' ? value.trim() : '';
  if (!name || name.length > 100) {
    throw new HttpsError(
      'invalid-argument',
      `${field} must contain 1 to 100 characters.`,
    );
  }
  return name;
}

function parseCreateProfileInput(value: unknown) {
  const data = requireObject(value);
  requireOnlyKeys(data, [
    'firstName',
    'lastName',
    'phone',
    'email',
    'confirmEmail',
    'allowPotentialDuplicates',
    'idempotencyKey',
  ]);
  if (
    data.confirmEmail !== undefined
    && typeof data.confirmEmail !== 'boolean'
  ) {
    throw new HttpsError('invalid-argument', 'confirmEmail must be a boolean.');
  }
  if (
    data.allowPotentialDuplicates !== undefined
    && typeof data.allowPotentialDuplicates !== 'boolean'
  ) {
    throw new HttpsError('invalid-argument', 'allowPotentialDuplicates must be a boolean.');
  }

  const email = validateEmail(data.email);
  const confirmEmail = data.confirmEmail === true;
  if (confirmEmail && !email) {
    throw new HttpsError('invalid-argument', 'An email is required to confirm it.');
  }

  return {
    firstName: validateName(data.firstName, 'firstName'),
    lastName: validateName(data.lastName, 'lastName'),
    phone: validatePhone(data.phone),
    email,
    confirmEmail,
    allowPotentialDuplicates: data.allowPotentialDuplicates === true,
    idempotencyKey: requireIdempotencyKey(data.idempotencyKey),
  };
}

export async function createGuardianProfileHandler(
  request: CallableRequest,
  db: Firestore = getFirestore(),
): Promise<{ guardianId: string }> {
  const actorUid = await requireEFMGAdminAnyPermission(
    request,
    GUARDIAN_PERMISSIONS,
    db,
  );
  const input = parseCreateProfileInput(request.data);
  const operationId = hash(input.idempotencyKey);
  const requestHash = hash(JSON.stringify({
    actorUid,
    firstName: input.firstName,
    lastName: input.lastName,
    phone: input.phone,
    email: input.email ?? null,
    ...(input.confirmEmail ? { confirmEmail: true } : {}),
    allowPotentialDuplicates: input.allowPotentialDuplicates,
  }));
  const operationRef = db.collection(PROFILE_OPERATIONS).doc(operationId);
  const guardianRef = db.collection(GUARDIANS).doc();
  const auditRef = db.collection(PROFILE_AUDIT).doc(`guardianCreated_${operationId}`);

  return db.runTransaction(async (transaction) => {
    const operationSnapshot = await transaction.get(operationRef);
    if (operationSnapshot.exists) {
      const previous = operationSnapshot.data() ?? {};
      if (
        previous.actorUid !== actorUid
        || previous.requestHash !== requestHash
        || typeof previous.guardianId !== 'string'
      ) {
        throw new HttpsError(
          'already-exists',
          'Idempotency key was already used with different data.',
        );
      }
      return { guardianId: previous.guardianId };
    }

    const existingGuardians = await transaction.get(db.collection(GUARDIANS));
    const phone = normalizedPhone(input.phone);
    const email = normalizedEmail(input.email);
    const duplicateGuardianIds = existingGuardians.docs
      .filter((snapshot) => {
        const existing = snapshot.data();
        const existingPhone = typeof existing.phone === 'string'
          ? normalizedPhone(existing.phone)
          : '';
        const existingEmail = typeof existing.email === 'string'
          ? normalizedEmail(existing.email)
          : undefined;
        return (
          (phone.length > 0 && phone === existingPhone)
          || Boolean(email && existingEmail && email === existingEmail)
        );
      })
      .map((snapshot) => snapshot.id)
      .sort();
    if (duplicateGuardianIds.length > 0 && !input.allowPotentialDuplicates) {
      throw new HttpsError(
        'already-exists',
        'A guardian with the same phone or email already exists.',
        { duplicateGuardianIds },
      );
    }

    const now = FieldValue.serverTimestamp();
    transaction.create(guardianRef, {
      id: guardianRef.id,
      firstName: input.firstName,
      lastName: input.lastName,
      phone: input.phone,
      ...(input.email ? { email: input.email } : {}),
      ...(input.confirmEmail
        ? {
          emailConfirmedByAdminAt: now,
          emailConfirmedByAdminUid: actorUid,
        }
        : {}),
      status: 'active',
      createdAt: now,
      updatedAt: now,
      createdBy: actorUid,
    });
    transaction.create(operationRef, {
      actorUid,
      guardianId: guardianRef.id,
      requestHash,
      createdAt: now,
      duplicateGuardianIds,
    });
    transaction.create(auditRef, {
      eventId: auditRef.id,
      action: 'guardian.profile.created',
      guardianId: guardianRef.id,
      actorUid,
      duplicateOverride: duplicateGuardianIds.length > 0,
      duplicateGuardianIds,
      emailConfirmedByAdmin: input.confirmEmail,
      createdAt: now,
    });
    return { guardianId: guardianRef.id };
  });
}

function parseCreateLinkInput(value: unknown) {
  const data = requireObject(value);
  requireOnlyKeys(data, ['familyId', 'guardianId', 'relationship', 'idempotencyKey']);
  const relationship = typeof data.relationship === 'string'
    ? data.relationship.trim()
    : '';
  if (!relationship || relationship.length > 80) {
    throw new HttpsError(
      'invalid-argument',
      'relationship must contain 1 to 80 characters.',
    );
  }
  return {
    familyId: requireId(data.familyId, 'familyId'),
    guardianId: requireId(data.guardianId, 'guardianId'),
    relationship,
    idempotencyKey: requireIdempotencyKey(data.idempotencyKey),
  };
}

export async function createFamilyGuardianLinkHandler(
  request: CallableRequest,
  db: Firestore = getFirestore(),
): Promise<{ familyId: string; guardianId: string }> {
  const actorUid = await requireEFMGAdminAnyPermission(
    request,
    GUARDIAN_PERMISSIONS,
    db,
  );
  const input = parseCreateLinkInput(request.data);
  const operationId = hash(input.idempotencyKey);
  const requestHash = hash(JSON.stringify({
    actorUid,
    familyId: input.familyId,
    guardianId: input.guardianId,
    relationship: input.relationship,
  }));
  const operationRef = db.collection(LINK_OPERATIONS).doc(operationId);
  const familyRef = db.collection(FAMILIES).doc(input.familyId);
  const guardianRef = db.collection(GUARDIANS).doc(input.guardianId);
  const linkRef = familyRef.collection(FAMILY_GUARDIAN_LINKS).doc(input.guardianId);
  const auditRef = db.collection(LINK_AUDIT).doc(`familyGuardianLinked_${operationId}`);

  return db.runTransaction(async (transaction) => {
    const operationSnapshot = await transaction.get(operationRef);
    if (operationSnapshot.exists) {
      const previous = operationSnapshot.data() ?? {};
      if (
        previous.actorUid !== actorUid
        || previous.requestHash !== requestHash
        || previous.familyId !== input.familyId
        || previous.guardianId !== input.guardianId
      ) {
        throw new HttpsError(
          'already-exists',
          'Idempotency key was already used with different data.',
        );
      }
      return { familyId: input.familyId, guardianId: input.guardianId };
    }

    const [familySnapshot, guardianSnapshot, linkSnapshot] = await Promise.all([
      transaction.get(familyRef),
      transaction.get(guardianRef),
      transaction.get(linkRef),
    ]);
    if (
      !familySnapshot.exists
      || familySnapshot.get('id') !== input.familyId
    ) {
      throw new HttpsError('not-found', 'The requested family does not exist.');
    }
    if (familySnapshot.get('status') !== 'active') {
      throw new HttpsError('failed-precondition', 'Cannot link a guardian to an archived family.');
    }
    if (
      !guardianSnapshot.exists
      || guardianSnapshot.get('id') !== input.guardianId
    ) {
      throw new HttpsError('not-found', 'The requested guardian does not exist.');
    }
    if (guardianSnapshot.get('status') !== 'active') {
      throw new HttpsError('failed-precondition', 'Only active guardians can be linked.');
    }
    if (linkSnapshot.exists) {
      throw new HttpsError('already-exists', 'This guardian is already linked to the family.');
    }

    const now = FieldValue.serverTimestamp();
    transaction.create(linkRef, {
      id: input.guardianId,
      familyId: input.familyId,
      guardianId: input.guardianId,
      relationship: input.relationship,
      status: 'active',
      createdAt: now,
      createdBy: actorUid,
    });
    transaction.create(operationRef, {
      actorUid,
      familyId: input.familyId,
      guardianId: input.guardianId,
      requestHash,
      createdAt: now,
    });
    transaction.create(auditRef, {
      eventId: auditRef.id,
      action: 'family.guardian.linked',
      familyId: input.familyId,
      guardianId: input.guardianId,
      relationship: input.relationship,
      actorUid,
      createdAt: now,
    });
    return { familyId: input.familyId, guardianId: input.guardianId };
  });
}

function parseProfileUpdate(value: unknown) {
  const data = requireObject(value);
  requireOnlyKeys(data, [
    'guardianId', 'firstName', 'lastName', 'phone', 'email', 'confirmEmail', 'status',
  ]);
  const guardianId = requireId(data.guardianId, 'guardianId');
  if (
    data.confirmEmail !== undefined
    && typeof data.confirmEmail !== 'boolean'
  ) {
    throw new HttpsError('invalid-argument', 'confirmEmail must be a boolean.');
  }
  if (Object.keys(data).every((key) => key === 'guardianId')) {
    throw new HttpsError('invalid-argument', 'At least one profile field must be provided.');
  }
  if (data.status !== undefined && !['active', 'inactive', 'disabled'].includes(String(data.status))) {
    throw new HttpsError('invalid-argument', 'status is invalid.');
  }
  return { data, guardianId };
}

export async function updateGuardianProfileHandler(
  request: CallableRequest,
  db: Firestore = getFirestore(),
): Promise<{ guardianId: string }> {
  const actorUid = await requireEFMGAdminAnyPermission(
    request,
    GUARDIAN_PERMISSIONS,
    db,
  );
  const { data, guardianId } = parseProfileUpdate(request.data);
  const guardianRef = db.collection(GUARDIANS).doc(guardianId);
  const auditRef = db.collection(PROFILE_AUDIT).doc();

  await db.runTransaction(async (transaction) => {
    const snapshot = await transaction.get(guardianRef);
    const current = snapshot.data() ?? {};
    if (!snapshot.exists || current.id !== guardianId) {
      throw new HttpsError('not-found', 'Guardian profile does not exist.');
    }
    const nextFirstName = data.firstName === undefined
      ? current.firstName
      : validateName(data.firstName, 'firstName');
    const nextLastName = data.lastName === undefined
      ? current.lastName
      : validateName(data.lastName, 'lastName');
    const nextPhone = data.phone === undefined
      ? current.phone
      : validatePhone(data.phone);
    const nextEmail = data.email === undefined
      ? current.email
      : data.email === null ? undefined : validateEmail(data.email);
    if (data.confirmEmail === true && !nextEmail) {
      throw new HttpsError('invalid-argument', 'An email is required to confirm it.');
    }
    const emailChanged = data.email !== undefined
      && normalizedEmail(nextEmail) !== normalizedEmail(
        typeof current.email === 'string' ? current.email : undefined,
      );
    const currentEmailConfirmed = current.emailConfirmedByAdminAt instanceof Timestamp
      && typeof current.emailConfirmedByAdminUid === 'string';
    const nextEmailConfirmed = data.confirmEmail === true
      || (
        data.confirmEmail === undefined
        && !emailChanged
        && currentEmailConfirmed
      );
    const hasProfileFields = [
      current.firstName, current.lastName, current.phone, current.email,
    ].some((field) => field !== undefined);
    const nextStatus = data.status === undefined ? current.status : data.status;
    if (nextStatus === 'disabled') {
      if (hasProfileFields || data.firstName !== undefined || data.lastName !== undefined
        || data.phone !== undefined || data.email !== undefined) {
        throw new HttpsError(
          'failed-precondition',
          'Only legacy guardian profiles can use the disabled status.',
        );
      }
    } else {
      if (typeof nextFirstName !== 'string' || typeof nextLastName !== 'string') {
        throw new HttpsError('failed-precondition', 'Legacy profiles require names and phone.');
      }
      validateName(nextFirstName, 'firstName');
      validateName(nextLastName, 'lastName');
      validatePhone(nextPhone);
      if (nextEmail !== undefined) validateEmail(nextEmail);
    }

    const updates: Record<string, unknown> = {
      updatedAt: FieldValue.serverTimestamp(),
    };
    if (data.firstName !== undefined) updates.firstName = nextFirstName;
    if (data.lastName !== undefined) updates.lastName = nextLastName;
    if (data.phone !== undefined) updates.phone = nextPhone;
    if (data.email !== undefined) {
      updates.email = data.email === null ? FieldValue.delete() : nextEmail;
    }
    if (data.confirmEmail === true) {
      updates.emailConfirmedByAdminAt = FieldValue.serverTimestamp();
      updates.emailConfirmedByAdminUid = actorUid;
    } else if (
      data.confirmEmail === false
      || emailChanged
      || (data.email !== undefined && nextEmail === undefined)
    ) {
      updates.emailConfirmedByAdminAt = FieldValue.delete();
      updates.emailConfirmedByAdminUid = FieldValue.delete();
    }
    if (data.status !== undefined) updates.status = nextStatus;
    const statusChanged = current.status !== nextStatus;
    const emailConfirmationChanged = currentEmailConfirmed !== nextEmailConfirmed;
    if (statusChanged) {
      await revokeGuardianAccountAndPendingInvitation(
        transaction,
        db,
        guardianId,
        actorUid,
        Timestamp.now(),
        nextStatus === 'active'
          ? 'guardian_status_changed'
          : 'guardian_deactivated',
      );
    } else if (emailChanged || emailConfirmationChanged) {
      await cancelGuardianPendingInvitation(
        transaction,
        db,
        guardianId,
        actorUid,
        Timestamp.now(),
        emailChanged
          ? 'guardian_email_changed'
          : 'guardian_email_confirmation_changed',
      );
    }
    transaction.update(guardianRef, updates);
    transaction.create(auditRef, {
      eventId: auditRef.id,
      action: 'guardian.profile.updated',
      guardianId,
      actorUid,
      changedFields: Object.keys(updates).filter((field) => field !== 'updatedAt'),
      emailConfirmedByAdmin: data.confirmEmail === true,
      createdAt: FieldValue.serverTimestamp(),
    });
  });

  return { guardianId };
}

export const createGuardianProfile = onCall((request) => (
  createGuardianProfileHandler(request)
));
export const createFamilyGuardianLink = onCall((request) => (
  createFamilyGuardianLinkHandler(request)
));
export const updateGuardianProfile = onCall((request) => (
  updateGuardianProfileHandler(request)
));
export const listMyFamilyIds = onCall((request) => (
  listMyFamilyIdsHandler(request)
));
