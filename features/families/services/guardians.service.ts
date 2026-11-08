import {
  Timestamp,
  collection,
  deleteField,
  doc,
  getDoc,
  getDocs,
  query,
  runTransaction,
  serverTimestamp,
  setDoc,
  updateDoc,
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
};

export type UpdateGuardianProfileInput = {
  firstName?: string;
  lastName?: string;
  phone?: string;
  email?: string | null;
  status?: 'active' | 'inactive';
};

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

function familyRef(familyId: string) {
  return doc(db, FAMILIES_COLLECTION, familyId);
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

export async function getGuardianProfile(guardianId: string): Promise<Guardian | null> {
  requireAuthenticatedUserId();
  assertId(guardianId, 'guardianId');
  const snapshot = await getDoc(guardianRef(guardianId));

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
): Promise<string> {
  const createdBy = requireAuthenticatedUserId();
  assertGuardianProfile(input);
  const ref = doc(collection(db, GUARDIANS_COLLECTION));

  await setDoc(ref, {
    id: ref.id,
    firstName: input.firstName.trim(),
    lastName: input.lastName.trim(),
    phone: input.phone.trim(),
    ...(input.email !== undefined ? { email: input.email.trim().toLowerCase() } : {}),
    status: 'active',
    createdAt: serverTimestamp(),
    updatedAt: serverTimestamp(),
    createdBy,
  });

  return ref.id;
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

  const updates: Record<string, unknown> = {
    firstName: firstName.trim(),
    lastName: lastName.trim(),
    phone: phone.trim(),
    updatedAt: serverTimestamp(),
  };
  if (input.email === null) {
    updates.email = deleteField();
  } else if (input.email !== undefined) {
    updates.email = input.email.trim().toLowerCase();
  }
  if (input.status !== undefined) {
    updates.status = input.status;
  }

  await updateDoc(ref, updates);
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

  await updateDoc(ref, {
    status,
    updatedAt: serverTimestamp(),
  });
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
): Promise<void> {
  const createdBy = requireAuthenticatedUserId();
  assertId(input.familyId, 'familyId');
  assertId(input.guardianId, 'guardianId');
  assertRelationship(input.relationship);

  const ref = familyGuardianLinkRef(input.familyId, input.guardianId);
  await runTransaction(db, async (transaction) => {
    const [existingLink, familySnapshot, guardianSnapshot] = await Promise.all([
      transaction.get(ref),
      transaction.get(familyRef(input.familyId)),
      transaction.get(guardianRef(input.guardianId)),
    ]);

    if (existingLink.exists()) {
      throw new Error(
        `Family guardian link ${input.familyId}/${input.guardianId} already exists.`,
      );
    }
    if (!familySnapshot.exists() || familySnapshot.data().status !== 'active') {
      throw new Error(`Family ${input.familyId} does not exist or is not active.`);
    }
    if (!guardianSnapshot.exists() || guardianSnapshot.data().status !== 'active') {
      throw new Error(`Guardian ${input.guardianId} does not exist or is not active.`);
    }

    transaction.set(ref, {
      id: input.guardianId,
      familyId: input.familyId,
      guardianId: input.guardianId,
      relationship: input.relationship.trim(),
      status: 'active',
      createdAt: serverTimestamp(),
      createdBy,
    });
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
