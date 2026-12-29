import { createHash } from 'node:crypto';
import {
  FieldValue,
  getFirestore,
  type Firestore,
} from 'firebase-admin/firestore';
import { HttpsError, onCall } from 'firebase-functions/v2/https';
import { requireEFMGAdminPermission } from '../access/access-authorization';

type CreateFamilyRequest = { auth?: { uid: string }; data: unknown };

function parseInput(value: unknown): { displayName: string; status: 'active' | 'archived'; idempotencyKey: string } {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new HttpsError('invalid-argument', 'Request data must be an object.');
  }
  const data = value as Record<string, unknown>;
  if (Object.keys(data).some((key) => !['displayName', 'status', 'idempotencyKey'].includes(key))) {
    throw new HttpsError('invalid-argument', 'Request data contains unsupported fields.');
  }
  const status = data.status;
  if (status !== 'active' && status !== 'archived') {
    throw new HttpsError('invalid-argument', 'status must be active or archived.');
  }
  if (typeof data.displayName !== 'string') {
    throw new HttpsError('invalid-argument', 'displayName is required.');
  }
  const displayName = data.displayName.trim();
  if (displayName.length === 0 || displayName.length > 100) {
    throw new HttpsError('invalid-argument', 'displayName must contain 1 to 100 characters.');
  }
  const idempotencyKey = data.idempotencyKey;
  if (typeof idempotencyKey !== 'string' || !/^[A-Za-z0-9_-]{20,128}$/.test(idempotencyKey)) {
    throw new HttpsError('invalid-argument', 'idempotencyKey must contain 20 to 128 safe characters.');
  }
  return { displayName, status, idempotencyKey };
}

export async function createFamilyHandler(
  request: CreateFamilyRequest,
  db: Firestore = getFirestore(),
): Promise<{ familyId: string; status: 'active' | 'archived' }> {
  const actorUid = await requireEFMGAdminPermission(request, 'families.manage', db);
  const { displayName, status, idempotencyKey } = parseInput(request.data);
  const operationId = createHash('sha256').update(idempotencyKey, 'utf8').digest('hex');
  const operationRef = db.collection('familyCreationOperations').doc(operationId);
  const familyRef = db.collection('families').doc();
  const auditRef = db.collection('familyAudit').doc(`familyCreated_${operationId}`);
  const requestHash = createHash('sha256').update(JSON.stringify({ actorUid, displayName, status }), 'utf8').digest('hex');

  return db.runTransaction(async (transaction) => {
    const operation = await transaction.get(operationRef);
    if (operation.exists) {
      const prior = operation.data() ?? {};
      if (prior.actorUid !== actorUid || prior.requestHash !== requestHash
        || typeof prior.familyId !== 'string'
        || (prior.status !== 'active' && prior.status !== 'archived')) {
        throw new HttpsError('already-exists', 'Idempotency key was already used with different data.');
      }
      return { familyId: prior.familyId, status: prior.status };
    }

    const now = FieldValue.serverTimestamp();
    transaction.create(familyRef, {
      id: familyRef.id,
      displayName,
      status,
      createdAt: now,
      updatedAt: now,
      createdBy: actorUid,
      ...(status === 'archived' ? { archivedAt: now } : {}),
    });
    transaction.create(operationRef, {
      actorUid,
      familyId: familyRef.id,
      status,
      requestHash,
      createdAt: now,
    });
    transaction.create(auditRef, {
      eventId: auditRef.id,
      action: 'family.created',
      familyId: familyRef.id,
      status,
      actorUid,
      createdAt: now,
    });
    return { familyId: familyRef.id, status };
  });
}

export const createFamily = onCall((request) => createFamilyHandler(request));
