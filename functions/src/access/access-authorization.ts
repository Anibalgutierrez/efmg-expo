import {
  getFirestore,
  type Firestore,
} from 'firebase-admin/firestore';
import { HttpsError } from 'firebase-functions/v2/https';
import {
  hasEFMGAdminPermission,
  type EFMGAdminPermission,
} from './access-policy';

export interface AuthenticatedCallableRequest {
  auth?: { uid: string };
}

/**
 * Administrative authority is resolved from the server-managed EFMG 2.0
 * record. Authentication claims are intentionally not consulted.
 */
export async function requireEFMGAdminPermission(
  request: AuthenticatedCallableRequest,
  permission: EFMGAdminPermission,
  db: Firestore = getFirestore(),
): Promise<string> {
  const uid = request.auth?.uid;
  if (!uid) {
    throw new HttpsError('unauthenticated', 'Authentication is required.');
  }

  const snapshot = await db.collection('efmg2AdminAccess').doc(uid).get();
  if (!hasEFMGAdminPermission(snapshot.data(), uid, permission)) {
    throw new HttpsError(
      'permission-denied',
      'This account lacks the required EFMG 2.0 permission.',
    );
  }

  return uid;
}

export async function requireEFMGAdminAnyPermission(
  request: AuthenticatedCallableRequest,
  permissions: readonly EFMGAdminPermission[],
  db: Firestore = getFirestore(),
): Promise<string> {
  const uid = request.auth?.uid;
  if (!uid) {
    throw new HttpsError('unauthenticated', 'Authentication is required.');
  }
  if (permissions.length === 0) {
    throw new HttpsError('internal', 'At least one EFMG 2.0 permission is required.');
  }

  const snapshot = await db.collection('efmg2AdminAccess').doc(uid).get();
  if (!permissions.some((permission) => (
    hasEFMGAdminPermission(snapshot.data(), uid, permission)
  ))) {
    throw new HttpsError(
      'permission-denied',
      'This account lacks the required EFMG 2.0 permission.',
    );
  }

  return uid;
}
