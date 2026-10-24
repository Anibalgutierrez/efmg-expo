import {
  Timestamp,
  collection,
  doc,
  getDoc,
  getDocs,
  orderBy,
  query,
  serverTimestamp,
  setDoc,
  updateDoc,
} from 'firebase/firestore';

import {
  auth,
  db,
} from '../../../firebase/config';

import type {
  Family,
  FamilyStatus,
} from '../types/family.types';

const FAMILIES_COLLECTION = 'families';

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
    && family.updatedAt instanceof Timestamp;
}

export async function createFamily(status: FamilyStatus = 'active'): Promise<string> {
  const createdBy = requireAuthenticatedUserId();
  if (status !== 'active' && status !== 'archived') {
    throw new Error('Invalid family status.');
  }

  const familyRef = doc(collection(db, FAMILIES_COLLECTION));

  await setDoc(familyRef, {
    id: familyRef.id,
    status,
    createdAt: serverTimestamp(),
    updatedAt: serverTimestamp(),
    createdBy,
  });

  return familyRef.id;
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
  if (status !== 'active' && status !== 'archived') {
    throw new Error('Invalid family status.');
  }

  await updateDoc(doc(db, FAMILIES_COLLECTION, familyId), {
    status,
    updatedAt: serverTimestamp(),
  });
}
