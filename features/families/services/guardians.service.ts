import {
  Timestamp,
  collection,
  doc,
  getDoc,
  getDocs,
  query,
} from 'firebase/firestore';
import { getFunctions, httpsCallable } from 'firebase/functions';

import {
  auth,
  db,
} from '../../../firebase/config';

import type {
  FamilyGuardianLink,
  FamilyGuardianLinkStatus,
} from '../types/family-guardian-link.types';
import type {
  Guardian,
  GuardianStatus,
} from '../types/guardian.types';
import {
  resolveMyAccess,
} from '../../access/services/resolved-access.service';

const FAMILIES_COLLECTION = 'families';
const GUARDIANS_COLLECTION = 'guardians';
const FAMILY_GUARDIAN_LINKS_COLLECTION = 'familyGuardianLinks';

export type CreateFamilyGuardianLinkInput = {
  familyId: string;
  guardianId: string;
  relationship: string;
};

export type UpdateFamilyGuardianLinkInput = {
  status?: FamilyGuardianLinkStatus;
  relationship?: string;
};

export type CreateGuardianProfileInput = {
  firstName: string;
  lastName: string;
  phone: string;
  email?: string;
  allowPotentialDuplicates?: boolean;
};

export type UpdateGuardianProfileInput = {
  firstName?: string;
  lastName?: string;
  phone?: string;
  email?: string | null;
  confirmEmail?: boolean;
  status?: 'active' | 'inactive';
};

export type GuardianAccountLinkState = {
  guardianId: string;
  account: {
    uid: string;
    lastOperationId: string;
  } | null;
  invitation: {
    operationId: string;
    status: 'pending' | 'expired';
    expiresAtMillis: number;
  } | null;
};

export type GuardianAccountLinkOperation = {
  operationId: string;
  operationType: 'link' | 'change' | 'revoke';
  status: 'pending' | 'completed' | 'expired' | 'rejected' | 'cancelled';
  guardianId: string;
};

export type GuardianAccountLinkResult = {
  guardianId: string;
  status: 'active' | 'revoked';
  previousUid: string | null;
  uid: string | null;
};

function hasOnlyKeys(
  value: Record<string, unknown>,
  allowed: readonly string[],
): boolean {
  return Object.keys(value).every((key) => allowed.includes(key));
}

function requireAuthenticatedUserId(): string {
  const userId = auth.currentUser?.uid;
  if (!userId) {
    throw new Error('An authenticated user is required to manage guardians.');
  }
  return userId;
}

function assertId(value: string, field: string, maxLength = 140): void {
  if (
    typeof value !== 'string' ||
    value.trim().length === 0 ||
    value.length > maxLength ||
    value.includes('/')
  ) {
    throw new Error(`${field} must be a valid document ID.`);
  }
}

function assertRelationship(relationship: string): void {
  if (
    typeof relationship !== 'string' ||
    relationship.trim().length === 0 ||
    relationship.length > 80
  ) {
    throw new Error('relationship must contain between 1 and 80 characters.');
  }
}

function assertGuardianStatus(status: GuardianStatus): void {
  if (status !== 'active' && status !== 'inactive' && status !== 'disabled') {
    throw new Error('Invalid guardian status.');
  }
}

function assertGuardianProfile(input: {
  firstName: string;
  lastName: string;
  phone: string;
  email?: string | null;
}): void {
  for (const [field, value] of [
    ['firstName', input.firstName],
    ['lastName', input.lastName],
  ] as const) {
    if (typeof value !== 'string' || value.trim().length === 0 || value.trim().length > 100) {
      throw new Error(`${field} must contain between 1 and 100 characters.`);
    }
  }

  const phone = input.phone.trim();
  const phoneDigits = phone.replace(/\D/g, '');
  if (
    phone.length < 7
    || phone.length > 30
    || !/^\+?[\d\s().-]+$/.test(phone)
    || phoneDigits.length < 7
    || phoneDigits.length > 15
  ) {
    throw new Error('phone must contain 7 to 15 digits and only common phone formatting characters.');
  }

  if (input.email !== undefined && input.email !== null) {
    const email = input.email.trim();
    if (
      email.length > 254
      || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)
    ) {
      throw new Error('email must be a valid email address of at most 254 characters.');
    }
  }
}

function assertFamilyGuardianLinkStatus(status: FamilyGuardianLinkStatus): void {
  if (status !== 'active' && status !== 'revoked') {
    throw new Error('Invalid family guardian link status.');
  }
}

function isGuardian(data: unknown, guardianId: string): data is Guardian {
  if (!data || typeof data !== 'object') {
    return false;
  }

  const guardian = data as Record<string, unknown>;
  return guardian.id === guardianId
    && (
      guardian.status === 'active'
      || guardian.status === 'inactive'
      || guardian.status === 'disabled'
    )
    && (guardian.firstName === undefined || typeof guardian.firstName === 'string')
    && (guardian.lastName === undefined || typeof guardian.lastName === 'string')
    && (guardian.phone === undefined || typeof guardian.phone === 'string')
    && (guardian.email === undefined || typeof guardian.email === 'string')
    && (guardian.emailConfirmedByAdminAt === undefined
      || guardian.emailConfirmedByAdminAt instanceof Timestamp)
    && (guardian.emailConfirmedByAdminUid === undefined
      || typeof guardian.emailConfirmedByAdminUid === 'string')
    && guardian.createdAt instanceof Timestamp
    && guardian.updatedAt instanceof Timestamp
    && typeof guardian.createdBy === 'string';
}

function isFamilyGuardianLink(
  data: unknown,
  familyId: string,
  guardianId: string,
): data is FamilyGuardianLink {
  if (!data || typeof data !== 'object') {
    return false;
  }

  const link = data as Record<string, unknown>;
  return link.id === guardianId
    && link.familyId === familyId
    && link.guardianId === guardianId
    && typeof link.relationship === 'string'
    && (link.status === 'active' || link.status === 'revoked')
    && (link.isPrimaryPayer === undefined || typeof link.isPrimaryPayer === 'boolean')
    && link.createdAt instanceof Timestamp
    && typeof link.createdBy === 'string';
}

function guardianRef(guardianId: string) {
  return doc(db, GUARDIANS_COLLECTION, guardianId);
}

export function createGuardianProfileIdempotencyKey(): string {
  return doc(collection(db, 'guardianProfileCreationOperations')).id;
}

export function createFamilyGuardianLinkIdempotencyKey(): string {
  return doc(collection(db, 'familyGuardianLinkCreationOperations')).id;
}

export function createGuardianAccountLinkIdempotencyKey(): string {
  return doc(collection(db, 'guardianAccountLinkOperations')).id;
}

function familyGuardianLinkRef(familyId: string, guardianId: string) {
  return doc(
    db,
    FAMILIES_COLLECTION,
    familyId,
    FAMILY_GUARDIAN_LINKS_COLLECTION,
    guardianId,
  );
}

export async function getGuardianProfile(guardianId?: string): Promise<Guardian | null> {
  requireAuthenticatedUserId();
  const resolvedAccess = await resolveMyAccess();
  let profileId: string;
  if (resolvedAccess.canManageFamilyGuardians) {
    if (!guardianId) throw new Error('guardianId is required for administrative profile reads.');
    profileId = guardianId;
  } else {
    if (!resolvedAccess.guardianId) return null;
    if (guardianId !== undefined && guardianId !== resolvedAccess.guardianId) {
      throw new Error('A family account can only read its resolved guardian profile.');
    }
    profileId = resolvedAccess.guardianId;
  }
  assertId(profileId, 'guardianId');
  const snapshot = await getDoc(guardianRef(profileId));

  if (!snapshot.exists()) {
    return null;
  }

  const data: unknown = snapshot.data();
  if (!isGuardian(data, snapshot.id)) {
    throw new Error(`Guardian ${snapshot.id} has an invalid document shape.`);
  }

  return data;
}

export async function listGuardianProfiles(): Promise<Guardian[]> {
  requireAuthenticatedUserId();
  const snapshot = await getDocs(query(collection(db, GUARDIANS_COLLECTION)));

  return snapshot.docs.map((guardianSnapshot) => {
    const data: unknown = guardianSnapshot.data();
    if (!isGuardian(data, guardianSnapshot.id)) {
      throw new Error(`Guardian ${guardianSnapshot.id} has an invalid document shape.`);
    }
    return data;
  });
}

export async function createGuardianProfile(
  input: CreateGuardianProfileInput,
  idempotencyKey = createGuardianProfileIdempotencyKey(),
): Promise<string> {
  requireAuthenticatedUserId();
  assertGuardianProfile(input);
  const create = httpsCallable<
    CreateGuardianProfileInput & { idempotencyKey: string },
    { guardianId: string }
  >(getFunctions(auth.app), 'createGuardianProfile');
  const result = await create({
    ...input,
    firstName: input.firstName.trim(),
    lastName: input.lastName.trim(),
    phone: input.phone.trim(),
    ...(input.email !== undefined ? { email: input.email.trim().toLowerCase() } : {}),
    idempotencyKey,
  });
  return result.data.guardianId;
}

export async function updateGuardianProfile(
  guardianId: string,
  input: UpdateGuardianProfileInput,
): Promise<void> {
  requireAuthenticatedUserId();
  assertId(guardianId, 'guardianId');
  if (input.status !== undefined) {
    if (input.status !== 'active' && input.status !== 'inactive') {
      throw new Error('Invalid guardian status for a profile update.');
    }
  }

  if (Object.keys(input).length === 0) {
    throw new Error('At least one guardian profile field must be provided for update.');
  }

  const ref = guardianRef(guardianId);
  const snapshot = await getDoc(ref);
  if (!snapshot.exists()) {
    throw new Error(`Guardian ${guardianId} does not exist or is not readable.`);
  }
  const current: unknown = snapshot.data();
  if (!isGuardian(current, snapshot.id)) {
    throw new Error(`Guardian ${snapshot.id} has an invalid document shape.`);
  }

  const firstName = input.firstName ?? current.firstName;
  const lastName = input.lastName ?? current.lastName;
  const phone = input.phone ?? current.phone;
  if (firstName === undefined || lastName === undefined || phone === undefined) {
    throw new Error('Legacy guardian profiles require first name, last name, and phone to be supplied.');
  }
  assertGuardianProfile({
    firstName,
    lastName,
    phone,
    ...(input.email === undefined
      ? current.email === undefined ? {} : { email: current.email }
      : { email: input.email }),
  });

  const update = httpsCallable<
    {
      guardianId: string;
      firstName: string;
      lastName: string;
      phone: string;
      email?: string | null;
      confirmEmail?: boolean;
      status?: 'active' | 'inactive';
    },
    { guardianId: string }
  >(getFunctions(auth.app), 'updateGuardianProfile');
  await update({
    guardianId,
    firstName: firstName.trim(),
    lastName: lastName.trim(),
    phone: phone.trim(),
    ...(input.email !== undefined ? { email: input.email } : {}),
    ...(input.confirmEmail !== undefined ? { confirmEmail: input.confirmEmail } : {}),
    ...(input.status !== undefined ? { status: input.status } : {}),
  });
}

function isGuardianAccountLinkState(value: unknown, guardianId: string): value is GuardianAccountLinkState {
  if (!value || typeof value !== 'object') return false;
  const state = value as Record<string, unknown>;
  if (
    state.guardianId !== guardianId
    || !hasOnlyKeys(state, ['guardianId', 'account', 'invitation'])
    || !Object.prototype.hasOwnProperty.call(state, 'account')
    || !Object.prototype.hasOwnProperty.call(state, 'invitation')
  ) return false;
  if (state.account !== null) {
    if (!state.account || typeof state.account !== 'object') return false;
    const account = state.account as Record<string, unknown>;
    if (
      !hasOnlyKeys(account, ['uid', 'lastOperationId'])
      || typeof account.uid !== 'string'
      || typeof account.lastOperationId !== 'string'
    ) return false;
  }
  if (state.invitation !== null) {
    if (!state.invitation || typeof state.invitation !== 'object') return false;
    const invitation = state.invitation as Record<string, unknown>;
    if (
      !hasOnlyKeys(invitation, ['operationId', 'status', 'expiresAtMillis'])
      || typeof invitation.operationId !== 'string'
      || (invitation.status !== 'pending' && invitation.status !== 'expired')
      || typeof invitation.expiresAtMillis !== 'number'
      || !Number.isFinite(invitation.expiresAtMillis)
    ) {
      return false;
    }
  }
  return true;
}

function isGuardianAccountLinkOperation(
  value: unknown,
  expectedGuardianId?: string,
): value is GuardianAccountLinkOperation {
  if (!value || typeof value !== 'object') return false;
  const operation = value as Record<string, unknown>;
  return hasOnlyKeys(operation, [
    'operationId',
    'operationType',
    'status',
    'guardianId',
    'expiresAt',
    'acceptedByUid',
    'result',
    'rejectionCode',
  ])
    && typeof operation.guardianId === 'string'
    && (expectedGuardianId === undefined || operation.guardianId === expectedGuardianId)
    && typeof operation.operationId === 'string'
    && ['link', 'change', 'revoke'].includes(String(operation.operationType))
    && ['pending', 'completed', 'expired', 'rejected', 'cancelled'].includes(String(operation.status));
}

function isGuardianAccountLinkResult(value: unknown): value is GuardianAccountLinkResult {
  if (!value || typeof value !== 'object') return false;
  const result = value as Record<string, unknown>;
  return hasOnlyKeys(result, ['guardianId', 'status', 'previousUid', 'uid'])
    && typeof result.guardianId === 'string'
    && (result.status === 'active' || result.status === 'revoked')
    && (result.previousUid === null || typeof result.previousUid === 'string')
    && (result.uid === null || typeof result.uid === 'string');
}

export async function getGuardianAccountLinkState(
  guardianId: string,
): Promise<GuardianAccountLinkState> {
  requireAuthenticatedUserId();
  assertId(guardianId, 'guardianId');
  const getState = httpsCallable<
    { guardianId: string },
    GuardianAccountLinkState
  >(getFunctions(auth.app), 'getGuardianAccountLinkState');
  const result = await getState({ guardianId });
  if (!isGuardianAccountLinkState(result.data, guardianId)) {
    throw new Error('The guardian account-link state response is invalid.');
  }
  return result.data;
}

export async function startGuardianAccountLink(
  guardianId: string,
  idempotencyKey = createGuardianAccountLinkIdempotencyKey(),
): Promise<GuardianAccountLinkOperation> {
  requireAuthenticatedUserId();
  assertId(guardianId, 'guardianId');
  const start = httpsCallable<
    { guardianId: string; idempotencyKey: string },
    GuardianAccountLinkOperation
  >(getFunctions(auth.app), 'startGuardianAccountLink');
  const result = await start({ guardianId, idempotencyKey });
  if (!isGuardianAccountLinkOperation(result.data, guardianId)) {
    throw new Error('The guardian invitation response is invalid.');
  }
  return result.data;
}

export type ManualGuardianInvitationResponse = {
  operation: GuardianAccountLinkOperation;
  invitationUrl: string | null;
};

export async function startManualGuardianAccountLink(
  guardianId: string,
  idempotencyKey = createGuardianAccountLinkIdempotencyKey(),
): Promise<ManualGuardianInvitationResponse> {
  requireAuthenticatedUserId();
  assertId(guardianId, 'guardianId');
  const start = httpsCallable<
    { guardianId: string; idempotencyKey: string },
    ManualGuardianInvitationResponse
  >(getFunctions(auth.app), 'startManualGuardianAccountLink');
  const result = await start({ guardianId, idempotencyKey });
  const payload = result.data;
  if (
    !payload
    || typeof payload !== 'object'
    || !isGuardianAccountLinkOperation(payload.operation, guardianId)
    || !(payload.invitationUrl === null || typeof payload.invitationUrl === 'string')
  ) {
    throw new Error('The manual guardian invitation response is invalid.');
  }
  if (payload.invitationUrl !== null) {
    let invitationUrl: URL;
    try {
      invitationUrl = new URL(payload.invitationUrl);
    } catch {
      throw new Error('The manual guardian invitation response is invalid.');
    }
    if (
      invitationUrl.protocol !== 'https:'
      || invitationUrl.pathname !== '/guardian-invitation'
      || invitationUrl.searchParams.get('operationId') !== payload.operation.operationId
      || !/^#token=[A-Za-z0-9_-]{43}$/.test(invitationUrl.hash)
    ) {
      throw new Error('The manual guardian invitation response is invalid.');
    }
  }
  return payload;
}

export async function cancelGuardianAccountLinkOperation(
  operationId: string,
): Promise<GuardianAccountLinkOperation> {
  requireAuthenticatedUserId();
  assertId(operationId, 'operationId');
  const cancel = httpsCallable<
    { operationId: string },
    GuardianAccountLinkOperation
  >(getFunctions(auth.app), 'cancelGuardianAccountLinkOperation');
  const result = await cancel({ operationId });
  if (!isGuardianAccountLinkOperation(result.data)) {
    throw new Error('The guardian invitation cancellation response is invalid.');
  }
  return result.data;
}

export async function revokeGuardianAccount(
  guardianId: string,
  uid: string,
  expectedLastOperationId: string,
  idempotencyKey = createGuardianAccountLinkIdempotencyKey(),
): Promise<GuardianAccountLinkResult> {
  requireAuthenticatedUserId();
  assertId(guardianId, 'guardianId');
  assertId(uid, 'uid');
  assertId(expectedLastOperationId, 'expectedLastOperationId');
  const revoke = httpsCallable<
    {
      guardianId: string;
      uid: string;
      expectedLastOperationId: string;
      idempotencyKey: string;
    },
    GuardianAccountLinkResult
  >(getFunctions(auth.app), 'revokeGuardianAccount');
  const result = await revoke({
    guardianId,
    uid,
    expectedLastOperationId,
    idempotencyKey,
  });
  if (!isGuardianAccountLinkResult(result.data) || result.data.guardianId !== guardianId) {
    throw new Error('The guardian account-revocation response is invalid.');
  }
  return result.data;
}

export async function acceptGuardianAccountLink(
  operationId: string,
  invitationToken: string,
): Promise<GuardianAccountLinkResult> {
  requireAuthenticatedUserId();
  assertId(operationId, 'operationId');
  if (typeof invitationToken !== 'string' || invitationToken.length === 0) {
    throw new Error('A guardian invitation token is required.');
  }
  const accept = httpsCallable<
    { operationId: string; invitationToken: string },
    GuardianAccountLinkResult
  >(getFunctions(auth.app), 'acceptGuardianAccountLinkOperation');
  const result = await accept({ operationId, invitationToken });
  if (!isGuardianAccountLinkResult(result.data) || result.data.uid !== auth.currentUser?.uid) {
    throw new Error('The guardian account-link acceptance response is invalid.');
  }
  return result.data;
}

export async function updateGuardianStatus(
  guardianId: string,
  status: GuardianStatus,
): Promise<void> {
  requireAuthenticatedUserId();
  assertId(guardianId, 'guardianId');
  assertGuardianStatus(status);

  const ref = guardianRef(guardianId);
  const snapshot = await getDoc(ref);
  if (!snapshot.exists()) {
    throw new Error(`Guardian ${guardianId} does not exist or is not readable.`);
  }
  const current: unknown = snapshot.data();
  if (!isGuardian(current, snapshot.id)) {
    throw new Error(`Guardian ${snapshot.id} has an invalid document shape.`);
  }

  const hasProfileFields = [
    current.firstName,
    current.lastName,
    current.phone,
    current.email,
  ].some((value) => value !== undefined);
  if (hasProfileFields && status === 'disabled') {
    throw new Error('Only legacy guardian profiles can use the disabled status.');
  }

  const update = httpsCallable<
    { guardianId: string; status: GuardianStatus },
    { guardianId: string }
  >(getFunctions(auth.app), 'updateGuardianProfile');
  await update({ guardianId, status });
}

export async function getFamilyGuardianLink(
  familyId: string,
  guardianId: string,
): Promise<FamilyGuardianLink | null> {
  requireAuthenticatedUserId();
  assertId(familyId, 'familyId');
  assertId(guardianId, 'guardianId');
  const snapshot = await getDoc(familyGuardianLinkRef(familyId, guardianId));

  if (!snapshot.exists()) {
    return null;
  }

  const data: unknown = snapshot.data();
  if (!isFamilyGuardianLink(data, familyId, guardianId)) {
    throw new Error(
      `Family guardian link ${familyId}/${guardianId} has an invalid document shape.`,
    );
  }

  return data;
}

export async function listFamilyGuardianLinks(
  familyId: string,
): Promise<FamilyGuardianLink[]> {
  requireAuthenticatedUserId();
  assertId(familyId, 'familyId');
  const linksQuery = query(collection(
    db,
    FAMILIES_COLLECTION,
    familyId,
    FAMILY_GUARDIAN_LINKS_COLLECTION,
  ));
  const snapshot = await getDocs(linksQuery);

  return snapshot.docs.map((linkSnapshot) => {
    const data: unknown = linkSnapshot.data();
    if (!isFamilyGuardianLink(data, familyId, linkSnapshot.id)) {
      throw new Error(
        `Family guardian link ${familyId}/${linkSnapshot.id} has an invalid document shape.`,
      );
    }
    return data;
  });
}

export async function createFamilyGuardianLink(
  input: CreateFamilyGuardianLinkInput,
  idempotencyKey = createFamilyGuardianLinkIdempotencyKey(),
): Promise<void> {
  requireAuthenticatedUserId();
  assertId(input.familyId, 'familyId');
  assertId(input.guardianId, 'guardianId');
  assertRelationship(input.relationship);
  const create = httpsCallable<
    CreateFamilyGuardianLinkInput & { idempotencyKey: string },
    { familyId: string; guardianId: string }
  >(getFunctions(auth.app), 'createFamilyGuardianLink');
  await create({
    ...input,
    relationship: input.relationship.trim(),
    idempotencyKey,
  });
}

export async function setPrimaryPayerForFamily(
  familyId: string,
  guardianId: string | null,
): Promise<void> {
  requireAuthenticatedUserId();
  assertId(familyId, 'familyId');
  if (guardianId !== null) {
    assertId(guardianId, 'guardianId');
  }

  const setPrimaryPayer = httpsCallable<
    { familyId: string; guardianId: string | null },
    { familyId: string; guardianId: string | null }
  >(getFunctions(auth.app), 'setFamilyPrimaryPayer');
  await setPrimaryPayer({ familyId, guardianId });
}

export async function updateFamilyGuardianLink(
  familyId: string,
  guardianId: string,
  input: UpdateFamilyGuardianLinkInput,
): Promise<void> {
  requireAuthenticatedUserId();
  assertId(familyId, 'familyId');
  assertId(guardianId, 'guardianId');

  const updates: {
    status?: FamilyGuardianLinkStatus;
    relationship?: string;
  } = {};
  if (input.status !== undefined) {
    assertFamilyGuardianLinkStatus(input.status);
    updates.status = input.status;
  }
  if (input.relationship !== undefined) {
    assertRelationship(input.relationship);
    updates.relationship = input.relationship.trim();
  }
  if (Object.keys(updates).length === 0) {
    throw new Error('At least one link field must be provided for update.');
  }

  const updateLink = httpsCallable<
    {
      familyId: string;
      guardianId: string;
      status?: FamilyGuardianLinkStatus;
      relationship?: string;
    },
    { familyId: string; guardianId: string }
  >(getFunctions(auth.app), 'updateFamilyGuardianLink');
  await updateLink({ familyId, guardianId, ...updates });
}

export async function revokeFamilyGuardianLink(
  familyId: string,
  guardianId: string,
): Promise<void> {
  await updateFamilyGuardianLink(familyId, guardianId, {
    status: 'revoked',
  });
}

export async function unlinkGuardianFromFamily(
  familyId: string,
  guardianId: string,
): Promise<void> {
  await revokeFamilyGuardianLink(familyId, guardianId);
}
