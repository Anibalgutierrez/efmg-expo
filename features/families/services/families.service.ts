import {
  Timestamp,
  collection,
  doc,
  getDoc,
  getDocs,
  orderBy,
  query,
} from 'firebase/firestore';
import { getFunctions, httpsCallable } from 'firebase/functions';

import {
  auth,
  db,
} from '../../../firebase/config';

import type {
  Family,
  FamilyStatus,
} from '../types/family.types';
import { assertFamilyStatusTransition } from '../utils/family-lifecycle';

const FAMILIES_COLLECTION = 'families';

export const FAMILY_CREATION_BLOCKED_MESSAGE =
  'El alta de familias está temporalmente bloqueada: requiere el nuevo mecanismo administrativo.';

function requireAuthenticatedUserId(): string {
  const userId = auth.currentUser?.uid;
  if (!userId) {
    throw new Error('An authenticated user is required to manage families.');
  }
  return userId;
}

function isFamily(data: unknown, familyId: string): data is Family {
  if (!data || typeof data !== 'object') {
    return false;
  }

  const family = data as Record<string, unknown>;
  return family.id === familyId
    && (family.status === 'active' || family.status === 'archived')
    && typeof family.createdBy === 'string'
    && family.createdAt instanceof Timestamp
    && (family.archivedAt === undefined || family.archivedAt instanceof Timestamp)
    && family.updatedAt instanceof Timestamp;
}

export async function createFamily(_status: FamilyStatus = 'active'): Promise<string> {
  throw new Error(FAMILY_CREATION_BLOCKED_MESSAGE);
}

export async function getFamily(familyId: string): Promise<Family | null> {
  requireAuthenticatedUserId();
  const snapshot = await getDoc(doc(db, FAMILIES_COLLECTION, familyId));

  if (!snapshot.exists()) {
    return null;
  }

  const data: unknown = snapshot.data();
  if (!isFamily(data, snapshot.id)) {
    throw new Error(`Family ${snapshot.id} has an invalid document shape.`);
  }

  return data;
}

export async function listFamilies(): Promise<Family[]> {
  requireAuthenticatedUserId();
  const familiesQuery = query(
    collection(db, FAMILIES_COLLECTION),
    orderBy('createdAt', 'desc'),
  );
  const snapshot = await getDocs(familiesQuery);

  return snapshot.docs.map((familySnapshot) => {
    const data: unknown = familySnapshot.data();
    if (!isFamily(data, familySnapshot.id)) {
      throw new Error(`Family ${familySnapshot.id} has an invalid document shape.`);
    }
    return data;
  });
}

export async function updateFamilyStatus(
  familyId: string,
  status: FamilyStatus,
): Promise<void> {
  requireAuthenticatedUserId();
  if (typeof familyId !== 'string' || familyId.trim().length === 0 || familyId.includes('/')) {
    throw new Error('familyId must be a valid document ID.');
  }
  if (status !== 'active' && status !== 'archived') {
    throw new Error('Invalid family status.');
  }

  const family = await getFamily(familyId);
  if (!family) {
    throw new Error(`Family ${familyId} does not exist or is not readable.`);
  }
  assertFamilyStatusTransition(family.status, family.archivedAt, status);
  if (family.status === status) return;

  const updateStatus = httpsCallable<
    { familyId: string; status: FamilyStatus },
    { familyId: string; status: FamilyStatus }
  >(getFunctions(auth.app), 'updateFamilyStatus');
  await updateStatus({ familyId, status });
}

export async function archiveFamily(familyId: string): Promise<void> {
  await updateFamilyStatus(familyId, 'archived');
}

export async function reactivateFamily(familyId: string): Promise<void> {
  await updateFamilyStatus(familyId, 'active');
}
