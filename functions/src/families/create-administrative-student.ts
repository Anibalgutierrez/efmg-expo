import { createHash } from 'node:crypto';
import {
  FieldValue,
  getFirestore,
  Timestamp,
  type Firestore,
} from 'firebase-admin/firestore';
import { HttpsError, onCall } from 'firebase-functions/v2/https';
import { requireEFMGAdminPermission } from '../access/access-authorization';

type CreateAdministrativeStudentRequest = {
  auth?: { uid: string };
  data: unknown;
};

type CreateAdministrativeStudentInput = {
  familyId: string;
  firstName: string;
  lastName: string;
  categoryId: string;
  status: 'active' | 'withdrawn' | 'archived';
  enrollmentDateMillis: number;
  withdrawalDateMillis?: number;
  sportsPlayerId?: string;
  idempotencyKey: string;
};

const STUDENTS_COLLECTION = 'administrativeStudents';
const OPERATIONS_COLLECTION = 'administrativeStudentCreationOperations';
const AUDIT_COLLECTION = 'administrativeStudentAudit';
// These IDs match the categories currently exposed by the administrative student form.
const CATEGORY_IDS = new Set([
  'cat2013',
  'cat2014',
  'cat2015',
  'cat2016',
  'cat2017',
]);
// Keep this allowlist aligned with the existing allPlayers roster.
const SPORTS_PLAYER_IDS = new Set([
  '2013-001',
  '2013-002',
  '2013-003',
  '2013-004',
  '2013-005',
  '2014-001',
  '2014-002',
  '2014-003',
  '2014-004',
  '2014-005',
  '2015-001',
  '2015-002',
  '2015-003',
  '2015-004',
  '2015-005',
  '2016-001',
  '2016-002',
  '2016-003',
  '2016-004',
  '2016-005',
  '2017-001',
  'player_2a734b10-881d-4f59-bb3c-e8a6c2157d42',
  'player_b84d0e63-1a97-4c52-9f38-6d2e75a910c4',
]);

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

function parseDateMillis(value: unknown, fieldName: string): number {
  if (
    typeof value !== 'number'
    || !Number.isSafeInteger(value)
    || Math.abs(value) > 8_640_000_000_000_000
  ) {
    throw new HttpsError('invalid-argument', `${fieldName} must be a valid timestamp.`);
  }
  return value;
}

function calendarDateInBuenosAires(valueMillis: number): string {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/Argentina/Buenos_Aires',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(new Date(valueMillis));
  const part = (type: 'year' | 'month' | 'day') => (
    parts.find((datePart) => datePart.type === type)?.value
  );
  const year = part('year');
  const month = part('month');
  const day = part('day');
  if (!year || !month || !day) {
    throw new HttpsError('invalid-argument', 'Administrative dates must be valid.');
  }
  return `${year}-${month}-${day}`;
}

function parseInput(value: unknown): CreateAdministrativeStudentInput {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new HttpsError('invalid-argument', 'Request data must be an object.');
  }
  const data = value as Record<string, unknown>;
  const allowedFields = [
    'familyId',
    'firstName',
    'lastName',
    'categoryId',
    'status',
    'enrollmentDateMillis',
    'withdrawalDateMillis',
    'sportsPlayerId',
    'idempotencyKey',
  ];
  if (Object.keys(data).some((key) => !allowedFields.includes(key))) {
    throw new HttpsError('invalid-argument', 'Request data contains unsupported fields.');
  }

  const familyId = requireId(data.familyId, 'familyId');
  const firstName = typeof data.firstName === 'string' ? data.firstName.trim() : '';
  const lastName = typeof data.lastName === 'string' ? data.lastName.trim() : '';
  if (!firstName || firstName.length > 100) {
    throw new HttpsError('invalid-argument', 'firstName must contain 1 to 100 characters.');
  }
  if (!lastName || lastName.length > 100) {
    throw new HttpsError('invalid-argument', 'lastName must contain 1 to 100 characters.');
  }

  const categoryId = requireId(data.categoryId, 'categoryId');
  if (!CATEGORY_IDS.has(categoryId)) {
    throw new HttpsError('invalid-argument', 'categoryId is not a supported category.');
  }
  if (data.status !== 'active' && data.status !== 'withdrawn' && data.status !== 'archived') {
    throw new HttpsError('invalid-argument', 'status is invalid.');
  }

  const enrollmentDateMillis = parseDateMillis(
    data.enrollmentDateMillis,
    'enrollmentDateMillis',
  );
  const withdrawalDateMillis = data.withdrawalDateMillis === undefined
    || data.withdrawalDateMillis === null
    ? undefined
    : parseDateMillis(data.withdrawalDateMillis, 'withdrawalDateMillis');
  if (data.status === 'withdrawn' && withdrawalDateMillis === undefined) {
    throw new HttpsError(
      'invalid-argument',
      'A withdrawn student must include a withdrawal date.',
    );
  }
  if (
    withdrawalDateMillis !== undefined
    && calendarDateInBuenosAires(withdrawalDateMillis)
      < calendarDateInBuenosAires(enrollmentDateMillis)
  ) {
    throw new HttpsError(
      'invalid-argument',
      'The withdrawal date cannot be earlier than the enrollment date.',
    );
  }

  let sportsPlayerId: string | undefined;
  if (data.sportsPlayerId !== undefined && data.sportsPlayerId !== null) {
    sportsPlayerId = requireId(data.sportsPlayerId, 'sportsPlayerId');
    if (!SPORTS_PLAYER_IDS.has(sportsPlayerId)) {
      throw new HttpsError('invalid-argument', 'sportsPlayerId is not an available player.');
    }
  }

  const idempotencyKey = data.idempotencyKey;
  if (
    typeof idempotencyKey !== 'string'
    || !/^[A-Za-z0-9_-]{20,128}$/.test(idempotencyKey)
  ) {
    throw new HttpsError(
      'invalid-argument',
      'idempotencyKey must contain 20 to 128 safe characters.',
    );
  }

  return {
    familyId,
    firstName,
    lastName,
    categoryId,
    status: data.status,
    enrollmentDateMillis,
    ...(withdrawalDateMillis !== undefined ? { withdrawalDateMillis } : {}),
    ...(sportsPlayerId !== undefined ? { sportsPlayerId } : {}),
    idempotencyKey,
  };
}

export async function createAdministrativeStudentHandler(
  request: CreateAdministrativeStudentRequest,
  db: Firestore = getFirestore(),
): Promise<{ studentId: string }> {
  const actorUid = await requireEFMGAdminPermission(request, 'families.manage', db);
  const input = parseInput(request.data);
  const operationId = createHash('sha256')
    .update(input.idempotencyKey, 'utf8')
    .digest('hex');
  const requestHash = createHash('sha256').update(JSON.stringify({
    actorUid,
    familyId: input.familyId,
    firstName: input.firstName,
    lastName: input.lastName,
    categoryId: input.categoryId,
    status: input.status,
    enrollmentDateMillis: input.enrollmentDateMillis,
    withdrawalDateMillis: input.withdrawalDateMillis ?? null,
    sportsPlayerId: input.sportsPlayerId ?? null,
  }), 'utf8').digest('hex');

  const operationRef = db.collection(OPERATIONS_COLLECTION).doc(operationId);
  const studentRef = db.collection(STUDENTS_COLLECTION).doc();
  const auditRef = db.collection(AUDIT_COLLECTION).doc(`studentCreated_${operationId}`);
  const enrollmentDate = Timestamp.fromMillis(input.enrollmentDateMillis);
  const withdrawalDate = input.withdrawalDateMillis === undefined
    ? undefined
    : Timestamp.fromMillis(input.withdrawalDateMillis);

  return db.runTransaction(async (transaction) => {
    const operationSnapshot = await transaction.get(operationRef);
    if (operationSnapshot.exists) {
      const previous = operationSnapshot.data() ?? {};
      if (
        previous.actorUid !== actorUid
        || previous.requestHash !== requestHash
        || typeof previous.studentId !== 'string'
      ) {
        throw new HttpsError(
          'already-exists',
          'Idempotency key was already used with different data.',
        );
      }
      return { studentId: previous.studentId };
    }

    const familyRef = db.collection('families').doc(input.familyId);
    const familySnapshot = await transaction.get(familyRef);
    if (!familySnapshot.exists || familySnapshot.get('id') !== input.familyId) {
      throw new HttpsError('not-found', 'The requested family does not exist.');
    }
    if (familySnapshot.get('status') !== 'active') {
      throw new HttpsError('failed-precondition', 'Cannot add students to an archived family.');
    }

    const now = FieldValue.serverTimestamp();
    transaction.create(studentRef, {
      id: studentRef.id,
      familyId: input.familyId,
      firstName: input.firstName,
      lastName: input.lastName,
      categoryId: input.categoryId,
      status: input.status,
      enrollmentDate,
      ...(withdrawalDate ? { withdrawalDate } : {}),
      ...(input.sportsPlayerId ? { sportsPlayerId: input.sportsPlayerId } : {}),
      createdAt: now,
      updatedAt: now,
      createdBy: actorUid,
    });
    transaction.create(operationRef, {
      actorUid,
      familyId: input.familyId,
      studentId: studentRef.id,
      requestHash,
      createdAt: now,
    });
    transaction.create(auditRef, {
      eventId: auditRef.id,
      action: 'administrativeStudent.created',
      familyId: input.familyId,
      studentId: studentRef.id,
      actorUid,
      createdAt: now,
    });
    return { studentId: studentRef.id };
  });
}

export const createAdministrativeStudent = onCall((request) => (
  createAdministrativeStudentHandler(request)
));
