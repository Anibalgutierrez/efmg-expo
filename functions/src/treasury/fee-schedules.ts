import { createHash } from 'node:crypto';
import {
  FieldValue,
  getFirestore,
  type DocumentData,
  type Firestore,
  type Transaction,
} from 'firebase-admin/firestore';
import { HttpsError, onCall } from 'firebase-functions/v2/https';
import { monthlyChargeId } from './monthly-charges-domain';
import { isValidFeePeriod, type FamilyDiscount } from './fee-schedule-domain';

type CallableRequest = {
  auth?: { uid: string; token: Record<string, unknown> };
  data: unknown;
};

type CallableData = Record<string, unknown>;

type FeeVersionResult = {
  versionId: string;
  effectivePeriod: string;
  revision: number;
  created: boolean;
};

function requireAdmin(request: CallableRequest): string {
  if (!request.auth || request.auth.token.admin !== true) {
    throw new HttpsError('permission-denied', 'An administrator claim is required.');
  }
  return request.auth.uid;
}

function requireData(data: unknown, allowedKeys: readonly string[]): CallableData {
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    throw new HttpsError('invalid-argument', 'Request data must be an object.');
  }
  const record = data as CallableData;
  if (Object.keys(record).some((key) => !allowedKeys.includes(key))) {
    throw new HttpsError('invalid-argument', 'Request data contains unsupported fields.');
  }
  return record;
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

function requirePeriod(value: unknown): string {
  if (typeof value !== 'string' || !isValidFeePeriod(value)) {
    throw new HttpsError('invalid-argument', 'effectivePeriod must use YYYY-MM format.');
  }
  return value;
}

function currentArgentinaPeriod(date = new Date()): string {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/Argentina/Buenos_Aires',
    year: 'numeric',
    month: '2-digit',
  }).formatToParts(date);
  const values = new Map(parts.map((part) => [part.type, part.value]));
  return `${values.get('year')}-${values.get('month')}`;
}

function assertPeriodIsNotPast(effectivePeriod: string): void {
  if (effectivePeriod < currentArgentinaPeriod()) {
    throw new HttpsError(
      'failed-precondition',
      'Fee changes cannot take effect before the current Argentina calendar period.',
    );
  }
}

function requireIdempotencyKey(value: unknown): string {
  if (
    typeof value !== 'string'
    || value.trim().length === 0
    || value.length > 128
    || value.includes('/')
  ) {
    throw new HttpsError('invalid-argument', 'idempotencyKey is invalid.');
  }
  return value.trim();
}

function requirePositiveCents(value: unknown, fieldName: string): number {
  if (!Number.isSafeInteger(value) || (value as number) <= 0) {
    throw new HttpsError(
      'invalid-argument',
      `${fieldName} must be a positive safe integer in ARS cents.`,
    );
  }
  return value as number;
}

function requireDiscount(value: unknown): FamilyDiscount {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new HttpsError('invalid-argument', 'discount must be an object.');
  }
  const discount = value as Record<string, unknown>;
  if (discount.type === 'none') {
    if (Object.keys(discount).some((key) => key !== 'type')) {
      throw new HttpsError('invalid-argument', 'A no-discount value only accepts type.');
    }
    return { type: 'none' };
  }
  if (discount.type === 'fixed') {
    if (Object.keys(discount).some((key) => !['type', 'amountCents'].includes(key))) {
      throw new HttpsError('invalid-argument', 'Fixed discount contains unsupported fields.');
    }
    return {
      type: 'fixed',
      amountCents: requirePositiveCents(discount.amountCents, 'discount.amountCents'),
    };
  }
  if (discount.type === 'percentage') {
    if (Object.keys(discount).some((key) => !['type', 'percentBasisPoints'].includes(key))) {
      throw new HttpsError('invalid-argument', 'Percentage discount contains unsupported fields.');
    }
    if (
      !Number.isSafeInteger(discount.percentBasisPoints)
      || (discount.percentBasisPoints as number) < 1
      || (discount.percentBasisPoints as number) > 9_999
    ) {
      throw new HttpsError(
        'invalid-argument',
        'percentBasisPoints must be an integer from 1 to 9999; use full_waiver for 100%.',
      );
    }
    return {
      type: 'percentage',
      percentBasisPoints: discount.percentBasisPoints as number,
    };
  }
  if (discount.type === 'full_waiver') {
    if (Object.keys(discount).some((key) => !['type', 'reason'].includes(key))) {
      throw new HttpsError('invalid-argument', 'Full waiver contains unsupported fields.');
    }
    if (
      typeof discount.reason !== 'string'
      || discount.reason.trim().length === 0
      || discount.reason.length > 500
    ) {
      throw new HttpsError('invalid-argument', 'A full waiver reason is required.');
    }
    return { type: 'full_waiver', reason: discount.reason.trim() };
  }
  throw new HttpsError('invalid-argument', 'discount.type is unsupported.');
}

function hash(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

function requireVersionResult(value: unknown): FeeVersionResult {
  if (!value || typeof value !== 'object') {
    throw new HttpsError('failed-precondition', 'Stored fee operation result is invalid.');
  }
  const result = value as Record<string, unknown>;
  if (
    typeof result.versionId !== 'string'
    || typeof result.effectivePeriod !== 'string'
    || !isValidFeePeriod(result.effectivePeriod)
    || !Number.isSafeInteger(result.revision)
    || (result.revision as number) <= 0
  ) {
    throw new HttpsError('failed-precondition', 'Stored fee operation result is invalid.');
  }
  return {
    versionId: result.versionId,
    effectivePeriod: result.effectivePeriod,
    revision: result.revision as number,
    created: false,
  };
}

function readRevision(data: DocumentData | undefined): number {
  if (data === undefined) return 0;
  if (!Number.isSafeInteger(data.revision) || data.revision < 0) {
    throw new HttpsError('failed-precondition', 'Fee configuration revision is invalid.');
  }
  return data.revision as number;
}

function requirePeriodPointer(data: DocumentData): { versionId: string; revision: number } {
  if (
    typeof data.versionId !== 'string'
    || data.versionId.length === 0
    || data.versionId.includes('/')
    || !Number.isSafeInteger(data.revision)
    || data.revision <= 0
  ) {
    throw new HttpsError('failed-precondition', 'Fee period pointer is invalid.');
  }
  return { versionId: data.versionId, revision: data.revision as number };
}

function readPreviousFeeValue(value: unknown): { amountCents: number } | null {
  if (value === null) return null;
  if (
    !value
    || typeof value !== 'object'
    || !Number.isSafeInteger((value as Record<string, unknown>).amountCents)
    || ((value as Record<string, unknown>).amountCents as number) <= 0
  ) {
    throw new HttpsError('failed-precondition', 'Stored student fee version is invalid.');
  }
  return { amountCents: (value as { amountCents: number }).amountCents };
}

function readPreviousDiscount(value: unknown): FamilyDiscount | null {
  if (value === null) return null;
  if (!value || typeof value !== 'object') {
    throw new HttpsError('failed-precondition', 'Stored family discount version is invalid.');
  }
  const discount = value as Record<string, unknown>;
  if (discount.type === 'none' && Object.keys(discount).length === 1) {
    return { type: 'none' };
  }
  if (
    discount.type === 'fixed'
    && Number.isSafeInteger(discount.amountCents)
    && (discount.amountCents as number) > 0
    && Object.keys(discount).length === 2
  ) {
    return { type: 'fixed', amountCents: discount.amountCents as number };
  }
  if (
    discount.type === 'percentage'
    && Number.isSafeInteger(discount.percentBasisPoints)
    && (discount.percentBasisPoints as number) >= 1
    && (discount.percentBasisPoints as number) <= 9_999
    && Object.keys(discount).length === 2
  ) {
    return {
      type: 'percentage',
      percentBasisPoints: discount.percentBasisPoints as number,
    };
  }
  if (
    discount.type === 'full_waiver'
    && typeof discount.reason === 'string'
    && discount.reason.trim().length > 0
    && discount.reason.length <= 500
    && Object.keys(discount).length === 2
  ) {
    return { type: 'full_waiver', reason: discount.reason };
  }
  throw new HttpsError('failed-precondition', 'Stored family discount version is invalid.');
}

async function findPreviousVersion(
  transaction: Transaction,
  versions: FirebaseFirestore.CollectionReference,
  periods: FirebaseFirestore.CollectionReference,
  effectivePeriod: string,
): Promise<{ versionId: string | null; value: unknown | null }> {
  const previousPointerQuery = periods
    .where('effectivePeriod', '<=', effectivePeriod)
    .orderBy('effectivePeriod', 'desc')
    .limit(1);
  const pointerSnapshot = await transaction.get(previousPointerQuery);
  if (pointerSnapshot.empty) return { versionId: null, value: null };

  const pointer = requirePeriodPointer(pointerSnapshot.docs[0].data());
  const versionSnapshot = await transaction.get(versions.doc(pointer.versionId));
  if (!versionSnapshot.exists) {
    throw new HttpsError(
      'failed-precondition',
      'Fee version referenced by period pointer is missing.',
    );
  }
  const value = versionSnapshot.get('newValue');
  if (value === undefined || value === null) {
    throw new HttpsError('failed-precondition', 'Fee version value is missing.');
  }
  return { versionId: pointer.versionId, value };
}

async function replayOrReject(
  transaction: Transaction,
  operationRef: FirebaseFirestore.DocumentReference,
  requestHash: string,
): Promise<FeeVersionResult | null> {
  const operationSnapshot = await transaction.get(operationRef);
  if (!operationSnapshot.exists) return null;
  const operation = operationSnapshot.data() ?? {};
  if (operation.requestHash !== requestHash) {
    throw new HttpsError('already-exists', 'Idempotency key was reused with different data.');
  }
  return requireVersionResult(operation.result);
}

async function rejectIfChargeExists(
  transaction: Transaction,
  db: Firestore,
  familyId: string,
  effectivePeriod: string,
): Promise<void> {
  const charge = await transaction.get(
    db.collection('charges').doc(monthlyChargeId(familyId, effectivePeriod)),
  );
  if (charge.exists) {
    throw new HttpsError(
      'failed-precondition',
      'Fee changes cannot take effect in a period that already has a generated charge.',
    );
  }
}

export async function setStudentMonthlyFeeHandler(
  request: CallableRequest,
  db: Firestore = getFirestore(),
): Promise<FeeVersionResult> {
  const changedBy = requireAdmin(request);
  const data = requireData(request.data, [
    'studentId',
    'effectivePeriod',
    'amountCents',
    'idempotencyKey',
  ]);
  const studentId = requireId(data.studentId, 'studentId');
  const effectivePeriod = requirePeriod(data.effectivePeriod);
  const amountCents = requirePositiveCents(data.amountCents, 'amountCents');
  const idempotencyKey = requireIdempotencyKey(data.idempotencyKey);
  const normalizedRequest = {
    operation: 'set_student_monthly_fee',
    studentId,
    effectivePeriod,
    amountCents,
  };
  const requestHash = hash(JSON.stringify(normalizedRequest));
  const operationRef = db.collection('feeConfigurationOperations')
    .doc(hash(`${changedBy}:${idempotencyKey}`));
  const studentRef = db.collection('administrativeStudents').doc(studentId);
  const studentFeeRef = db.collection('studentFeeConfigurations').doc(studentId);
  const periods = studentFeeRef.collection('periods');
  const versions = studentFeeRef.collection('versions');
  const periodRef = periods.doc(effectivePeriod);

  return db.runTransaction(async (transaction) => {
    const replay = await replayOrReject(transaction, operationRef, requestHash);
    if (replay) return replay;
    assertPeriodIsNotPast(effectivePeriod);

    const [studentSnapshot, ownerSnapshot, periodSnapshot] = await Promise.all([
      transaction.get(studentRef),
      transaction.get(studentFeeRef),
      transaction.get(periodRef),
    ]);
    if (!studentSnapshot.exists) {
      throw new HttpsError('not-found', 'Administrative student does not exist.');
    }
    const student = studentSnapshot.data() ?? {};
    const familyId = requireId(student.familyId, 'student.familyId');
    const familySnapshot = await transaction.get(db.collection('families').doc(familyId));
    if (!familySnapshot.exists) {
      throw new HttpsError('failed-precondition', 'The student family does not exist.');
    }
    await rejectIfChargeExists(transaction, db, familyId, effectivePeriod);

    const previous = await findPreviousVersion(
      transaction,
      versions,
      periods,
      effectivePeriod,
    );
    const previousValue = readPreviousFeeValue(previous.value);
    const currentRevision = readRevision(ownerSnapshot.data());
    if (currentRevision >= Number.MAX_SAFE_INTEGER) {
      throw new HttpsError('resource-exhausted', 'Fee configuration revision limit reached.');
    }
    const revision = currentRevision + 1;
    const versionId = `fee_${hash(studentId).slice(0, 20)}_${String(revision).padStart(10, '0')}`;
    const result = { versionId, effectivePeriod, revision, created: true };

    transaction.create(versions.doc(versionId), {
      id: versionId,
      studentId,
      familyId,
      effectivePeriod,
      previousVersionId: previous.versionId,
      previousValue,
      newValue: { amountCents },
      changedAt: FieldValue.serverTimestamp(),
      changedBy,
      revision,
      idempotencyKey,
      requestHash,
    });
    transaction.set(studentFeeRef, {
      studentId,
      revision,
      updatedAt: FieldValue.serverTimestamp(),
      updatedBy: changedBy,
    });
    transaction.set(periodRef, {
      effectivePeriod,
      versionId,
      revision,
      updatedAt: FieldValue.serverTimestamp(),
    });
    transaction.create(operationRef, {
      actorId: changedBy,
      requestHash,
      result,
      createdAt: FieldValue.serverTimestamp(),
    });
    return result;
  });
}

export async function setFamilyDiscountHandler(
  request: CallableRequest,
  db: Firestore = getFirestore(),
): Promise<FeeVersionResult> {
  const changedBy = requireAdmin(request);
  const data = requireData(request.data, [
    'familyId',
    'effectivePeriod',
    'discount',
    'idempotencyKey',
  ]);
  const familyId = requireId(data.familyId, 'familyId');
  const effectivePeriod = requirePeriod(data.effectivePeriod);
  const discount = requireDiscount(data.discount);
  const idempotencyKey = requireIdempotencyKey(data.idempotencyKey);
  const normalizedRequest = {
    operation: 'set_family_discount',
    familyId,
    effectivePeriod,
    discount,
  };
  const requestHash = hash(JSON.stringify(normalizedRequest));
  const operationRef = db.collection('feeConfigurationOperations')
    .doc(hash(`${changedBy}:${idempotencyKey}`));
  const familyRef = db.collection('families').doc(familyId);
  const discountConfigRef = db.collection('familyDiscountConfigurations').doc(familyId);
  const periods = discountConfigRef.collection('periods');
  const versions = discountConfigRef.collection('versions');
  const periodRef = periods.doc(effectivePeriod);

  return db.runTransaction(async (transaction) => {
    const replay = await replayOrReject(transaction, operationRef, requestHash);
    if (replay) return replay;
    assertPeriodIsNotPast(effectivePeriod);

    const [familySnapshot, ownerSnapshot, periodSnapshot] = await Promise.all([
      transaction.get(familyRef),
      transaction.get(discountConfigRef),
      transaction.get(periodRef),
    ]);
    if (!familySnapshot.exists) {
      throw new HttpsError('not-found', 'Family does not exist.');
    }
    await rejectIfChargeExists(transaction, db, familyId, effectivePeriod);

    const previous = await findPreviousVersion(
      transaction,
      versions,
      periods,
      effectivePeriod,
    );
    const previousValue = readPreviousDiscount(previous.value);
    const currentRevision = readRevision(ownerSnapshot.data());
    if (currentRevision >= Number.MAX_SAFE_INTEGER) {
      throw new HttpsError('resource-exhausted', 'Discount configuration revision limit reached.');
    }
    const revision = currentRevision + 1;
    const versionId = `discount_${hash(familyId).slice(0, 20)}_${String(revision).padStart(10, '0')}`;
    const result = { versionId, effectivePeriod, revision, created: true };

    transaction.create(versions.doc(versionId), {
      id: versionId,
      familyId,
      effectivePeriod,
      previousVersionId: previous.versionId,
      previousValue,
      newValue: discount,
      changedAt: FieldValue.serverTimestamp(),
      changedBy,
      revision,
      idempotencyKey,
      requestHash,
    });
    transaction.set(discountConfigRef, {
      familyId,
      revision,
      updatedAt: FieldValue.serverTimestamp(),
      updatedBy: changedBy,
    });
    transaction.set(periodRef, {
      effectivePeriod,
      versionId,
      revision,
      updatedAt: FieldValue.serverTimestamp(),
    });
    transaction.create(operationRef, {
      actorId: changedBy,
      requestHash,
      result,
      createdAt: FieldValue.serverTimestamp(),
    });
    return result;
  });
}

export const setStudentMonthlyFee = onCall((request) => setStudentMonthlyFeeHandler(request));
export const setFamilyDiscount = onCall((request) => setFamilyDiscountHandler(request));
