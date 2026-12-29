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
  getFirestoreEmulatorEndpointForDiagnostics,
} from '../../../firebase/config';

import type {
  Family,
  FamilyStatus,
} from '../types/family.types';
import { assertFamilyStatusTransition } from '../utils/family-lifecycle';
import { resolveMyAccess } from '../../access/services/resolved-access.service';

const FAMILIES_COLLECTION = 'families';

function logFamilyAccessDiagnostic(
  operation: string,
  result: 'success' | 'error',
  code: string | null = null,
): void {
  console.info('[family-access-diagnostic]', { operation, result, code });
}

function getSafeFamilyAccessErrorCode(error: unknown): string {
  const code = error !== null && typeof error === 'object' && 'code' in error
    ? error.code
    : undefined;
  return typeof code === 'string'
    && /^[a-z][a-z0-9-]*(?:\/[a-z][a-z0-9-]*)?$/i.test(code)
    ? code
    : 'unknown';
}

function requireAuthenticatedUserId(): string {
  const userId = auth.currentUser?.uid;
  if (!userId) {
    throw new Error('An authenticated user is required to manage families.');
  }
  return userId;
}

async function logFirestoreIdentityDiagnostics(): Promise<void> {
  const authProjectId = auth.app.options.projectId ?? null;
  const firestoreProjectId = db.app.options.projectId ?? null;
  const endpoint = getFirestoreEmulatorEndpointForDiagnostics();

  try {
    const user = auth.currentUser;
    const tokenResult = user
      ? await user.getIdTokenResult(false)
      : null;
    const firebaseClaim = tokenResult?.claims.firebase;
    const signInProvider = (
      firebaseClaim !== null
      && typeof firebaseClaim === 'object'
      && 'sign_in_provider' in firebaseClaim
      && typeof firebaseClaim.sign_in_provider === 'string'
    ) ? firebaseClaim.sign_in_provider : null;

    console.info('[firestore-client-identity-diagnostic]', {
      stage: 'listFamilies.beforeListMyFamilyIds',
      authProjectId,
      firestoreProjectId,
      sameProject: authProjectId !== null && authProjectId === firestoreProjectId,
      firestoreEmulatorHost: endpoint?.host ?? null,
      firestoreEmulatorPort: endpoint?.port ?? null,
      emailVerifiedClaim: tokenResult?.claims.email_verified === true,
      signInProvider,
    });
  } catch {
    console.info('[firestore-client-identity-diagnostic]', {
      stage: 'listFamilies.beforeListMyFamilyIds',
      authProjectId,
      firestoreProjectId,
      sameProject: authProjectId !== null && authProjectId === firestoreProjectId,
      firestoreEmulatorHost: endpoint?.host ?? null,
      firestoreEmulatorPort: endpoint?.port ?? null,
      tokenClaimsReadable: false,
    });
  }
}

function isFamily(data: unknown, familyId: string): data is Family {
  if (!data || typeof data !== 'object') {
    return false;
  }

  const family = data as Record<string, unknown>;
  return family.id === familyId
    && (family.displayName === undefined || (typeof family.displayName === 'string' && family.displayName.trim().length > 0 && family.displayName.length <= 100))
    && (family.status === 'active' || family.status === 'archived')
    && typeof family.createdBy === 'string'
    && family.createdAt instanceof Timestamp
    && (family.archivedAt === undefined || family.archivedAt instanceof Timestamp)
    && family.updatedAt instanceof Timestamp;
}

export function createFamilyIdempotencyKey(): string {
  return doc(collection(db, FAMILIES_COLLECTION)).id;
}

export async function createFamily(
  displayName: string,
  status: FamilyStatus = 'active',
  idempotencyKey = createFamilyIdempotencyKey(),
): Promise<string> {
  requireAuthenticatedUserId();
  if (status !== 'active' && status !== 'archived') {
    throw new Error('Invalid family status.');
  }
  const normalizedDisplayName = typeof displayName === 'string' ? displayName.trim() : '';
  if (normalizedDisplayName.length === 0 || normalizedDisplayName.length > 100) {
    throw new Error('Nombre de referencia debe tener entre 1 y 100 caracteres.');
  }
  // A stable key per call lets a caller safely retry after a lost response.
  const create = httpsCallable<
    { displayName: string; status: FamilyStatus; idempotencyKey: string },
    { familyId: string; status: FamilyStatus }
  >(getFunctions(auth.app), 'createFamily');
  const result = await create({ displayName: normalizedDisplayName, status, idempotencyKey });
  return result.data.familyId;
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
  let access: Awaited<ReturnType<typeof resolveMyAccess>>;
  try {
    access = await resolveMyAccess();
    logFamilyAccessDiagnostic('resolveMyAccess', 'success');
  } catch (error) {
    logFamilyAccessDiagnostic('resolveMyAccess', 'error', getSafeFamilyAccessErrorCode(error));
    throw error;
  }
  if (access.canManageFamilies) {
    const familiesQuery = query(
      collection(db, FAMILIES_COLLECTION),
      orderBy('createdAt', 'desc'),
    );
    const snapshot = await getDocs(familiesQuery);
    return mapFamilySnapshots(snapshot.docs);
  }

  const guardianId = access.guardianId;
  if (!guardianId) return [];

  await logFirestoreIdentityDiagnostics();
  const listMyFamilyIds = httpsCallable<undefined, { familyIds: string[] }>(
    getFunctions(auth.app),
    'listMyFamilyIds',
  );
  let familyIds: string[];
  try {
    const result = await listMyFamilyIds();
    if (
      !result.data
      || !Array.isArray(result.data.familyIds)
      || !result.data.familyIds.every(
        (familyId) => typeof familyId === 'string'
          && familyId.length > 0
          && !familyId.includes('/'),
      )
    ) {
      throw new Error('The family access response is invalid.');
    }
    familyIds = [...new Set(result.data.familyIds)];
    logFamilyAccessDiagnostic('listMyFamilyIds', 'success');
  } catch (error) {
    logFamilyAccessDiagnostic('listMyFamilyIds', 'error', getSafeFamilyAccessErrorCode(error));
    throw error;
  }
  if (familyIds.length === 0) return [];

  const families: Family[] = [];
  for (const familyId of familyIds) {
    let linkSnapshot;
    try {
      linkSnapshot = await getDoc(
        doc(db, FAMILIES_COLLECTION, familyId, 'familyGuardianLinks', guardianId),
      );
      logFamilyAccessDiagnostic('readCanonicalFamilyGuardianLink', 'success');
    } catch (error) {
      logFamilyAccessDiagnostic(
        'readCanonicalFamilyGuardianLink',
        'error',
        getSafeFamilyAccessErrorCode(error),
      );
      if (getSafeFamilyAccessErrorCode(error).endsWith('permission-denied')) continue;
      throw error;
    }
    const link = linkSnapshot.data();
    if (
      !linkSnapshot.exists()
      || !link
      || link.id !== guardianId
      || link.familyId !== familyId
      || link.guardianId !== guardianId
      || link.status !== 'active'
    ) continue;

    let familySnapshot;
    try {
      familySnapshot = await getDoc(doc(db, FAMILIES_COLLECTION, familyId));
      logFamilyAccessDiagnostic('readFamilyDocument', 'success');
    } catch (error) {
      logFamilyAccessDiagnostic('readFamilyDocument', 'error', getSafeFamilyAccessErrorCode(error));
      if (getSafeFamilyAccessErrorCode(error).endsWith('permission-denied')) continue;
      throw error;
    }
    if (!familySnapshot.exists()) continue;
    const family = familySnapshot.data();
    if (isFamily(family, familyId) && family.status === 'active') families.push(family);
  }
  return families.sort((left, right) => right.createdAt.toMillis() - left.createdAt.toMillis());
}

function mapFamilySnapshots(docs: Array<{ id: string; data(): unknown }>): Family[] {
  return docs.map((familySnapshot) => {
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
