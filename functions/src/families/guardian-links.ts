import {
  getFirestore,
  Timestamp,
  type Firestore,
} from 'firebase-admin/firestore';
import { HttpsError, onCall } from 'firebase-functions/v2/https';

type LinkStatus = 'active' | 'revoked';

function requireAdmin(request: { auth?: { uid: string; token: Record<string, unknown> } }): void {
  if (!request.auth || request.auth.token.admin !== true) {
    throw new HttpsError('permission-denied', 'An administrator claim is required.');
  }
}

function requireId(value: unknown, fieldName: string): string {
  if (
    typeof value !== 'string'
    || value.trim().length === 0
    || value.length > 140
    || value.includes('/')
  ) {
    throw new HttpsError('invalid-argument', `${fieldName} is invalid.`);
  }
  return value.trim();
}

export async function updateFamilyGuardianLinkHandler(
  request: {
    auth?: { uid: string; token: Record<string, unknown> };
    data: unknown;
  },
  db: Firestore = getFirestore(),
) {
  requireAdmin(request);
  const data = request.data as Record<string, unknown> | null;
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    throw new HttpsError('invalid-argument', 'Request data must be an object.');
  }
  if (Object.keys(data).some((key) => (
    !['familyId', 'guardianId', 'status', 'relationship'].includes(key)
  ))) {
    throw new HttpsError('invalid-argument', 'Request data contains unsupported fields.');
  }

  const familyId = requireId(data.familyId, 'familyId');
  const guardianId = requireId(data.guardianId, 'guardianId');
  const status = data.status;
  const relationship = data.relationship;
  if (
    status === undefined
    && relationship === undefined
  ) {
    throw new HttpsError('invalid-argument', 'At least one link field must be provided.');
  }
  if (status !== undefined && status !== 'active' && status !== 'revoked') {
    throw new HttpsError('invalid-argument', 'status must be active or revoked.');
  }
  if (
    relationship !== undefined
    && (
      typeof relationship !== 'string'
      || relationship.trim().length === 0
      || relationship.length > 80
    )
  ) {
    throw new HttpsError('invalid-argument', 'relationship must contain 1 to 80 characters.');
  }

  const familyRef = db.collection('families').doc(familyId);
  const guardianRef = db.collection('guardians').doc(guardianId);
  const linkRef = familyRef.collection('familyGuardianLinks').doc(guardianId);

  return db.runTransaction(async (transaction) => {
    const [familySnapshot, guardianSnapshot, linkSnapshot] = await Promise.all([
      transaction.get(familyRef),
      transaction.get(guardianRef),
      transaction.get(linkRef),
    ]);

    if (!familySnapshot.exists || !guardianSnapshot.exists || !linkSnapshot.exists) {
      throw new HttpsError('not-found', 'Family, guardian, or family link does not exist.');
    }

    const family = familySnapshot.data() ?? {};
    const guardian = guardianSnapshot.data() ?? {};
    const link = linkSnapshot.data() ?? {};
    if (
      link.id !== guardianId
      || link.familyId !== familyId
      || link.guardianId !== guardianId
      || typeof link.relationship !== 'string'
      || link.relationship.trim().length === 0
      || link.relationship.length > 80
      || (link.status !== 'active' && link.status !== 'revoked')
      || (link.isPrimaryPayer !== undefined && typeof link.isPrimaryPayer !== 'boolean')
      || !(link.createdAt instanceof Timestamp)
      || typeof link.createdBy !== 'string'
      || link.createdBy.trim().length === 0
    ) {
      throw new HttpsError('failed-precondition', 'Family guardian link has an invalid shape.');
    }

    if (family.status !== 'active') {
      throw new HttpsError(
        'failed-precondition',
        'Cannot modify family guardian links for an archived family.',
      );
    }

    const nextStatus: LinkStatus = status ?? link.status;
    if (nextStatus === 'active') {
      if (family.status !== 'active' || guardian.status !== 'active') {
        throw new HttpsError(
          'failed-precondition',
          'Only active families and guardians can have active links.',
        );
      }
    }

    const updates: Record<string, unknown> = {};
    if (status !== undefined) updates.status = status;
    if (relationship !== undefined) updates.relationship = relationship.trim();
    if (nextStatus === 'revoked' && link.isPrimaryPayer === true) {
      updates.isPrimaryPayer = false;
    }
    if (Object.keys(updates).length > 0) {
      transaction.update(linkRef, updates);
    }

    return { familyId, guardianId };
  });
}

export const updateFamilyGuardianLink = onCall(
  (request) => updateFamilyGuardianLinkHandler(request),
);
