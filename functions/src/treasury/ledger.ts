import { createHash } from 'node:crypto';
import {
  FieldValue,
  Timestamp,
  getFirestore,
  type DocumentData,
  type Firestore,
  type QueryDocumentSnapshot,
  type Transaction,
} from 'firebase-admin/firestore';
import { HttpsError, onCall } from 'firebase-functions/v2/https';
import {
  ORDINARY_DEBT_START_PERIOD,
  isFamilyEligibleForPeriod,
  isStudentEligibleForPeriod,
  monthlyChargeId,
} from './monthly-charges-domain';
import { treasuryStartPeriod } from './config';
import {
  calculateNextReversedAmountCents,
  ensureSinglePrimaryPayer,
  isSamePaymentReversalRequest,
  planPaymentReversal,
} from './ledger-domain';
import { chargeStatusForBalance } from './charge-status';
import { summarizeFamilyLedgerAfter } from './family-summary';
import {
  calculateFirestoreWriteCount,
  creditAllocationId,
  FirestoreWriteLimitError,
  planCreditApplication,
  validateAllocationTraceability,
  type CreditApplicationCharge,
  type PaymentWithCredit,
  type PlannedCreditAllocation,
} from './credit-domain';
import {
  calculateFamilyCreditFromLedger,
  incrementFamilyLedgerRevision,
  loadAndValidateFamilyLedger,
  type FamilyLedgerState,
  type PendingCreditMovements,
} from './ledger-state';

const SUPPORTED_CURRENCY = 'ARS';
const MAX_TRANSACTION_WRITES = 450;

type CallableData = Record<string, unknown>;

function requireAdmin(request: { auth?: { uid: string; token: Record<string, unknown> } }): string {
  if (!request.auth || request.auth.token.admin !== true) {
    throw new HttpsError('permission-denied', 'An administrator claim is required.');
  }
  return request.auth.uid;
}

function requireData(data: unknown): CallableData {
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    throw new HttpsError('invalid-argument', 'Request data must be an object.');
  }
  return data as CallableData;
}

function requireNonEmptyString(
  value: unknown,
  fieldName: string,
  maxLength = 200,
): string {
  if (
    typeof value !== 'string'
    || value.trim().length === 0
    || value.length > maxLength
    || value.includes('/')
  ) {
    throw new HttpsError('invalid-argument', `${fieldName} is invalid.`);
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

function hashId(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

function readSafeCents(data: DocumentData, fieldName: string): number {
  const value = data[fieldName];
  if (!Number.isSafeInteger(value) || (value as number) < 0) {
    throw new HttpsError('failed-precondition', `Stored ${fieldName} is invalid.`);
  }
  return value as number;
}

function requireTimestamp(value: unknown, fieldName: string): Timestamp {
  if (!(value instanceof Timestamp)) {
    throw new HttpsError('failed-precondition', `Stored ${fieldName} is invalid.`);
  }
  return value;
}

function sumCentsByCharge(
  allocations: readonly { chargeId: string; amountCents: number }[],
): Map<string, number> {
  const totals = new Map<string, number>();
  for (const allocation of allocations) {
    const total = (totals.get(allocation.chargeId) ?? 0) + allocation.amountCents;
    if (!Number.isSafeInteger(total)) {
      throw new HttpsError('failed-precondition', 'Charge allocation total is invalid.');
    }
    totals.set(allocation.chargeId, total);
  }
  return totals;
}

// Single response order for first and idempotent results: FIFO by charge due date, then charge and payment id.
function sortAllocationsFifo<T extends { chargeId: string; paymentId?: string }>(
  items: readonly T[],
  dueAtMillisByCharge: ReadonlyMap<string, number>,
): T[] {
  const compare = (left: string, right: string) => (left < right ? -1 : left > right ? 1 : 0);
  return [...items].sort((left, right) => (
    (dueAtMillisByCharge.get(left.chargeId) ?? 0) - (dueAtMillisByCharge.get(right.chargeId) ?? 0)
    || compare(left.chargeId, right.chargeId)
    || compare(left.paymentId ?? '', right.paymentId ?? '')
  ));
}

function dueAtMillisByChargeId(
  charges: readonly QueryDocumentSnapshot[],
): Map<string, number> {
  return new Map(charges.map((charge) => [
    charge.id,
    requireTimestamp(charge.data().dueAt, `charge ${charge.id}.dueAt`).toMillis(),
  ]));
}

function assertWithinWriteLimit(
  request: Parameters<typeof calculateFirestoreWriteCount>[0],
): void {
  try {
    calculateFirestoreWriteCount(request);
  } catch (error) {
    if (error instanceof FirestoreWriteLimitError) {
      throw new HttpsError('resource-exhausted', error.message);
    }
    throw error;
  }
}

// Plans FIFO application of real (confirmed, unreversed, unallocated) credit
// to open charges. `paidAdjustments` holds amounts planned earlier in the same
// transaction and `newCharge` is a charge that is not yet stored.
function planAutomaticCreditApplication(
  familyLedger: FamilyLedgerState,
  familyId: string,
  paidAdjustments: ReadonlyMap<string, number>,
  newCharge?: CreditApplicationCharge,
  pending?: PendingCreditMovements,
): PlannedCreditAllocation[] {
  const credit = calculateFamilyCreditFromLedger(familyLedger, familyId, pending);
  const payments: PaymentWithCredit[] = [];
  for (const entry of credit.payments) {
    if (entry.availableCreditCents === 0) continue;
    const snapshot = familyLedger.paymentsById.get(entry.paymentId);
    payments.push({
      id: entry.paymentId,
      confirmedAtMillis: requireTimestamp(
        snapshot?.data().confirmedAt,
        `payment ${entry.paymentId}.confirmedAt`,
      ).toMillis(),
      availableCreditCents: entry.availableCreditCents,
    });
  }

  const charges: CreditApplicationCharge[] = familyLedger.charges.map((snapshot) => {
    const charge = snapshot.data();
    const amountCents = readSafeCents(charge, 'amountCents');
    const dueAtMillis = requireTimestamp(charge.dueAt, `charge ${snapshot.id}.dueAt`).toMillis();
    if (charge.status === 'void') {
      return { id: snapshot.id, dueAtMillis, amountCents, paidAmountCents: 0, status: 'void' };
    }
    if (charge.currency !== SUPPORTED_CURRENCY) {
      throw new HttpsError('failed-precondition', `Charge ${snapshot.id} must use ARS.`);
    }
    const paidAmountCents = (familyLedger.paidAmounts.get(snapshot.id) ?? 0)
      + (paidAdjustments.get(snapshot.id) ?? 0);
    return {
      id: snapshot.id,
      dueAtMillis,
      amountCents,
      paidAmountCents,
      status: paidAmountCents === 0
        ? 'open'
        : paidAmountCents === amountCents ? 'paid' : 'partially_paid',
    };
  });
  if (newCharge) charges.push(newCharge);

  try {
    return planCreditApplication(charges, payments).allocations;
  } catch (error) {
    throw new HttpsError(
      'failed-precondition',
      error instanceof Error ? error.message : 'Credit application is invalid.',
    );
  }
}

function writeCreditAllocations(
  transaction: Transaction,
  db: Firestore,
  familyId: string,
  allocations: readonly PlannedCreditAllocation[],
  triggerId: string,
  ledgerRevision: number,
  createdBy: string,
): void {
  for (const allocation of allocations) {
    const id = creditAllocationId(triggerId, allocation.paymentId, allocation.chargeId);
    transaction.create(db.collection('paymentAllocations').doc(id), {
      id,
      familyId,
      paymentId: allocation.paymentId,
      chargeId: allocation.chargeId,
      amountCents: allocation.amountCents,
      source: 'credit_application',
      triggerId,
      ledgerRevision,
      createdAt: FieldValue.serverTimestamp(),
      createdBy,
    });
  }
}

function argentinaDateParts(date: Date): { period: string; day: string } {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/Argentina/Buenos_Aires',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(date);
  const values = new Map(parts.map((part) => [part.type, part.value]));
  return {
    period: `${values.get('year')}-${values.get('month')}`,
    day: values.get('day') ?? '',
  };
}

function requireStoredString(data: DocumentData, fieldName: string): string {
  const value = data[fieldName];
  if (
    typeof value !== 'string'
    || value.trim().length === 0
  ) {
    throw new HttpsError('failed-precondition', `Stored ${fieldName} is invalid.`);
  }
  return value.trim();
}

function requireStoredPositiveCents(data: DocumentData, fieldName: string): number {
  const value = data[fieldName];
  if (!Number.isSafeInteger(value) || (value as number) <= 0) {
    throw new HttpsError('failed-precondition', `Stored ${fieldName} is invalid.`);
  }
  return value as number;
}

function addSafeAmount(
  current: number,
  increment: number,
  errorMessage: string,
): number {
  const next = current + increment;
  if (!Number.isSafeInteger(next) || next < 0) {
    throw new HttpsError('failed-precondition', errorMessage);
  }
  return next;
}

function validateConfirmedManualPayment(
  data: DocumentData,
  documentId: string,
): { familyId: string; amountCents: number } {
  const familyId = requireStoredString(data, 'familyId');
  const amountCents = requireStoredPositiveCents(data, 'amountCents');
  if (
    data.id !== documentId
    || data.origin !== 'manual'
    || data.status !== 'confirmed'
    || data.currency !== SUPPORTED_CURRENCY
    || !(data.createdAt instanceof Timestamp)
    || !(data.confirmedAt instanceof Timestamp)
  ) {
    throw new HttpsError(
      'failed-precondition',
      `Payment ${documentId} has invalid confirmed manual payment data.`,
    );
  }
  requireStoredString(data, 'operationId');
  requireStoredString(data, 'idempotencyKey');
  requireStoredString(data, 'createdBy');
  requireStoredString(data, 'confirmedBy');
  return { familyId, amountCents };
}

function validateStoredPaymentReversal(
  data: DocumentData,
  documentId: string,
  paymentId: string,
  familyId: string,
): { amountCents: number; unallocatedAmountCents: number } {
  const storedPaymentId = requireStoredString(data, 'paymentId');
  const storedFamilyId = requireStoredString(data, 'familyId');
  const amountCents = requireStoredPositiveCents(data, 'amountCents');
  const unallocatedAmountCents = readSafeCents(data, 'unallocatedAmountCents');
  if (
    data.id !== documentId
    || storedPaymentId !== paymentId
    || storedFamilyId !== familyId
    || data.currency !== SUPPORTED_CURRENCY
    || data.origin !== 'manual'
    || data.operationId !== data.idempotencyKey
    || documentId !== `reversal_${hashId(`${paymentId}:${String(data.idempotencyKey)}`)}`
    || unallocatedAmountCents > amountCents
    || !(data.createdAt instanceof Timestamp)
  ) {
    throw new HttpsError(
      'failed-precondition',
      `Payment reversal ${documentId} has inconsistent payment, family, or amount data.`,
    );
  }
  requireStoredString(data, 'operationId');
  requireStoredString(data, 'idempotencyKey');
  requireStoredString(data, 'reason');
  requireStoredString(data, 'createdBy');
  return { amountCents, unallocatedAmountCents };
}

function validateStoredPaymentAllocation(
  data: DocumentData,
  documentId: string,
  familyId: string,
  paymentId: string,
  chargesById: ReadonlyMap<string, QueryDocumentSnapshot>,
): { chargeId: string; amountCents: number } {
  const storedFamilyId = requireStoredString(data, 'familyId');
  const storedPaymentId = requireStoredString(data, 'paymentId');
  const chargeId = requireStoredString(data, 'chargeId');
  const amountCents = requireStoredPositiveCents(data, 'amountCents');
  const charge = chargesById.get(chargeId);
  if (
    data.id !== documentId
    || storedFamilyId !== familyId
    || storedPaymentId !== paymentId
    || !charge
    || charge.data().familyId !== familyId
    || !(data.createdAt instanceof Timestamp)
  ) {
    throw new HttpsError(
      'failed-precondition',
      `Payment allocation ${documentId} has inconsistent family, payment, or charge data.`,
    );
  }
  requireStoredString(data, 'createdBy');
  try {
    validateAllocationTraceability(data, documentId);
  } catch (error) {
    throw new HttpsError(
      'failed-precondition',
      error instanceof Error ? error.message : 'Payment allocation traceability is invalid.',
    );
  }
  return { chargeId, amountCents };
}

function validateStoredAllocationReversal(
  data: DocumentData,
  documentId: string,
  familyId: string,
  allocationsById: ReadonlyMap<string, QueryDocumentSnapshot>,
  reversalsById: ReadonlyMap<string, QueryDocumentSnapshot>,
): { paymentId: string; paymentAllocationId: string; paymentReversalId: string; chargeId: string; amountCents: number } {
  const storedFamilyId = requireStoredString(data, 'familyId');
  const paymentId = requireStoredString(data, 'paymentId');
  const paymentAllocationId = requireStoredString(data, 'paymentAllocationId');
  const paymentReversalId = requireStoredString(data, 'paymentReversalId');
  const chargeId = requireStoredString(data, 'chargeId');
  const amountCents = requireStoredPositiveCents(data, 'amountCents');
  const allocation = allocationsById.get(paymentAllocationId);
  const reversal = reversalsById.get(paymentReversalId);
  if (
    data.id !== documentId
    || documentId !== `allocation_reversal_${hashId(`${paymentReversalId}:${paymentAllocationId}`)}`
    || storedFamilyId !== familyId
    || !(data.createdAt instanceof Timestamp)
    || !allocation
    || !reversal
  ) {
    throw new HttpsError(
      'failed-precondition',
      `Payment allocation reversal ${documentId} has invalid or missing references.`,
    );
  }
  const originalAllocation = allocation.data();
  const originalReversal = reversal.data();
  if (
    originalAllocation.familyId !== familyId
    || originalAllocation.paymentId !== paymentId
    || originalAllocation.chargeId !== chargeId
    || originalReversal.familyId !== familyId
    || originalReversal.paymentId !== paymentId
  ) {
    throw new HttpsError(
      'failed-precondition',
      `Payment allocation reversal ${documentId} does not match its source records.`,
    );
  }
  requireStoredString(data, 'createdBy');
  return { paymentId, paymentAllocationId, paymentReversalId, chargeId, amountCents };
}

// No trusted historical accreditation source is integrated yet.
export function assertChargeCoverageAvailable(): void {
  throw new HttpsError(
    'failed-precondition',
    'Ordinary charge generation is blocked until historical coverage can be verified.',
  );
}

export async function createFamilyChargeForPeriod(
  db: Firestore,
  familyId: string,
  period: string,
  createdBy: string,
  minimumPeriod: string,
  feeScheduleId?: string,
  skipIneligible = false,
): Promise<{ chargeId: string; created: boolean; skipped?: boolean }> {
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(period)) {
    throw new HttpsError('invalid-argument', 'period must use YYYY-MM format.');
  }
  if (period < ORDINARY_DEBT_START_PERIOD) {
    throw new HttpsError('failed-precondition', 'Ordinary charges cannot be generated before 2027-03.');
  }
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(minimumPeriod) || period < minimumPeriod) {
    throw new HttpsError('failed-precondition', 'Charges cannot be generated before the configured start period.');
  }
  assertChargeCoverageAvailable();

  const chargeId = monthlyChargeId(familyId, period);
  const chargeRef = db.collection('charges').doc(chargeId);
  const dueAt = Timestamp.fromDate(new Date(`${period}-01T00:00:00-03:00`));
  const familyRef = db.collection('families').doc(familyId);
  const studentsQuery = db.collection('administrativeStudents')
    .where('familyId', '==', familyId);

  return db.runTransaction(async (transaction) => {
    const existingCharge = await transaction.get(chargeRef);
    if (existingCharge.exists) {
      const existing = existingCharge.data();
      if (existing?.familyId !== familyId || existing.period !== period) {
        throw new HttpsError('already-exists', 'Charge idempotency collision.');
      }
      return { chargeId, created: false };
    }
    const familyLedger = await loadAndValidateFamilyLedger(transaction, db, familyId);

    const scheduleRead = feeScheduleId
      ? transaction.get(db.collection('feeSchedules').doc(feeScheduleId))
      : transaction.get(
        db.collection('feeSchedules')
          .where('effectiveFrom', '<=', dueAt)
          .orderBy('effectiveFrom', 'desc')
          .limit(1),
      );
    const [familySnapshot, scheduleSnapshot, studentsSnapshot] = await Promise.all([
      transaction.get(familyRef),
      scheduleRead,
      transaction.get(studentsQuery),
    ]);
    if (!familySnapshot.exists) {
      if (skipIneligible) return { chargeId, created: false, skipped: true };
      throw new HttpsError('failed-precondition', 'Charges require an existing active family.');
    }
    const family = familySnapshot.data() ?? {};
    const familyCreatedAt = requireTimestamp(family.createdAt, 'family.createdAt');
    const archivedAt = family.archivedAt === undefined || family.archivedAt === null
      ? undefined
      : requireTimestamp(family.archivedAt, 'family.archivedAt');
    if (
      !['active', 'archived'].includes(String(family.status))
      || !isFamilyEligibleForPeriod({
        status: family.status as 'active' | 'archived',
        createdAtMillis: familyCreatedAt.toMillis(),
        ...(archivedAt ? { archivedAtMillis: archivedAt.toMillis() } : {}),
      }, period, minimumPeriod)
    ) {
      if (skipIneligible) return { chargeId, created: false, skipped: true };
      throw new HttpsError('failed-precondition', 'Charges require an active family.');
    }
    const selectedSchedule = 'docs' in scheduleSnapshot
      ? scheduleSnapshot.docs[0]
      : scheduleSnapshot;
    if (!selectedSchedule?.exists) {
      throw new HttpsError('failed-precondition', 'Fee schedule does not exist.');
    }

    const schedule = selectedSchedule.data() ?? {};
    const effectiveFrom = requireTimestamp(schedule.effectiveFrom, 'feeSchedule.effectiveFrom');
    if (schedule.currency !== SUPPORTED_CURRENCY || effectiveFrom.toMillis() > dueAt.toMillis()) {
      throw new HttpsError('failed-precondition', 'Fee schedule is not valid for this charge period.');
    }
    const one = readSafeCents(schedule, 'oneStudentAmountCents');
    const two = readSafeCents(schedule, 'twoStudentsAmountCents');
    const three = readSafeCents(schedule, 'threeStudentsAmountCents');
    const additional = readSafeCents(schedule, 'additionalStudentAmountCents');
    const activeStudentIds = studentsSnapshot.docs
      .filter((student) => {
        const studentData = student.data();
        const enrollmentDate = requireTimestamp(
          studentData.enrollmentDate,
          `student ${student.id}.enrollmentDate`,
        );
        const withdrawalDate = studentData.withdrawalDate === undefined
          ? undefined
          : requireTimestamp(
            studentData.withdrawalDate,
            `student ${student.id}.withdrawalDate`,
          );
        return isStudentEligibleForPeriod({
          familyId: String(studentData.familyId ?? ''),
          status: studentData.status as 'active' | 'withdrawn' | 'archived',
          enrollmentDateMillis: enrollmentDate.toMillis(),
          ...(withdrawalDate ? { withdrawalDateMillis: withdrawalDate.toMillis() } : {}),
        }, familyId, period);
      })
      .map((student) => student.id)
      .sort();
    if (activeStudentIds.length === 0) {
      if (skipIneligible) return { chargeId, created: false, skipped: true };
      throw new HttpsError('failed-precondition', 'A charge requires at least one active student.');
    }

    const count = activeStudentIds.length;
    const amountCents = count === 1
      ? one
      : count === 2
        ? two
        : count === 3
          ? three
          : three + ((count - 3) * additional);
    if (!Number.isSafeInteger(amountCents) || amountCents <= 0) {
      throw new HttpsError('failed-precondition', 'Calculated charge amount is invalid.');
    }

    const creditAllocations = planAutomaticCreditApplication(
      familyLedger,
      familyId,
      new Map(),
      {
        id: chargeId,
        dueAtMillis: dueAt.toMillis(),
        amountCents,
        paidAmountCents: 0,
        status: 'open',
      },
    );
    const creditPaidByCharge = sumCentsByCharge(creditAllocations);
    const newChargePaidCents = creditPaidByCharge.get(chargeId) ?? 0;
    const updatedChargeIds = [...creditPaidByCharge.keys()].filter((id) => id !== chargeId);
    assertWithinWriteLimit({
      operation: 'charge_generation',
      allocationCount: creditAllocations.length,
      updatedChargeIds,
    });

    const summary = summarizeFamilyLedgerAfter(familyLedger, familyId, {
      charges: [{
        id: chargeId,
        data: {
          familyId,
          amountCents,
          currency: SUPPORTED_CURRENCY,
          status: chargeStatusForBalance(amountCents, newChargePaidCents),
          dueAt,
        },
      }],
      allocations: creditAllocations.map((allocation) => ({
        id: creditAllocationId(chargeId, allocation.paymentId, allocation.chargeId),
        paymentId: allocation.paymentId,
        chargeId: allocation.chargeId,
        amountCents: allocation.amountCents,
      })),
    });

    const ledgerRevision = incrementFamilyLedgerRevision(
      transaction,
      db,
      familyId,
      familyLedger.familyLedgerStateSnapshot,
      createdBy,
      summary,
    );
    writeCreditAllocations(
      transaction,
      db,
      familyId,
      creditAllocations,
      chargeId,
      ledgerRevision,
      createdBy,
    );
    for (const updatedChargeId of updatedChargeIds) {
      const snapshot = familyLedger.chargesById.get(updatedChargeId);
      if (!snapshot) {
        throw new HttpsError('internal', 'Credit-applied charge disappeared during the transaction.');
      }
      transaction.update(snapshot.ref, {
        status: chargeStatusForBalance(
          readSafeCents(snapshot.data(), 'amountCents'),
          (familyLedger.paidAmounts.get(updatedChargeId) ?? 0)
            + (creditPaidByCharge.get(updatedChargeId) ?? 0),
        ),
        updatedAt: FieldValue.serverTimestamp(),
        updatedBy: createdBy,
      });
    }
    transaction.create(chargeRef, {
      id: chargeId,
      familyId,
      period,
      status: chargeStatusForBalance(amountCents, newChargePaidCents),
      amountCents,
      currency: SUPPORTED_CURRENCY,
      feeSchedule: {
        id: selectedSchedule.id,
        effectiveFrom,
        currency: SUPPORTED_CURRENCY,
        oneStudentAmountCents: one,
        twoStudentsAmountCents: two,
        threeStudentsAmountCents: three,
        additionalStudentAmountCents: additional,
      },
      activeStudentIds,
      activeStudentCount: count,
      dueAt,
      createdAt: FieldValue.serverTimestamp(),
      updatedAt: FieldValue.serverTimestamp(),
      createdBy,
    });
    return { chargeId, created: true };
  });
}

export async function updateFamilyStatusHandler(
  request: { auth?: { uid: string; token: Record<string, unknown> }; data: unknown },
  db: Firestore = getFirestore(),
) {
  requireAdmin(request);
  const data = requireData(request.data);
  const familyId = requireNonEmptyString(data.familyId, 'familyId');
  if (data.status !== 'active' && data.status !== 'archived') {
    throw new HttpsError('invalid-argument', 'status must be active or archived.');
  }

  const familyRef = db.collection('families').doc(familyId);
  return db.runTransaction(async (transaction) => {
    const familySnapshot = await transaction.get(familyRef);
    if (!familySnapshot.exists) {
      throw new HttpsError('not-found', 'Family does not exist.');
    }
    const currentStatus = familySnapshot.data()?.status;
    if (currentStatus !== 'active' && currentStatus !== 'archived') {
      throw new HttpsError('failed-precondition', 'Family status is invalid.');
    }
    if (currentStatus === data.status) {
      return { familyId, status: data.status };
    }
    if (
      currentStatus === 'archived'
      && data.status === 'active'
      && !(familySnapshot.data()?.archivedAt instanceof Timestamp)
    ) {
      throw new HttpsError(
        'failed-precondition',
        'Archived families without a valid archivedAt date cannot be reactivated automatically.',
      );
    }

    const updates: Record<string, unknown> = {
      status: data.status,
      updatedAt: FieldValue.serverTimestamp(),
    };
    if (data.status === 'archived') {
      updates.archivedAt = FieldValue.serverTimestamp();
    } else {
      updates.archivedAt = FieldValue.delete();
    }
    transaction.update(familyRef, updates);
    return { familyId, status: data.status };
  });
}

export const updateFamilyStatus = onCall(
  (request) => updateFamilyStatusHandler(request),
);

export async function setFamilyPrimaryPayerHandler(
  request: { auth?: { uid: string; token: Record<string, unknown> }; data: unknown },
  db: Firestore = getFirestore(),
) {
  requireAdmin(request);
  const data = requireData(request.data);
  const familyId = requireNonEmptyString(data.familyId, 'familyId');
  if (Object.keys(data).some((key) => !['familyId', 'guardianId'].includes(key))) {
    throw new HttpsError('invalid-argument', 'Request data contains unsupported fields.');
  }
  const rawGuardianId = data.guardianId;
  const guardianId = rawGuardianId === undefined || rawGuardianId === null
    ? null
    : requireNonEmptyString(rawGuardianId, 'guardianId');

  const familyRef = db.collection('families').doc(familyId);
  const linksRef = familyRef.collection('familyGuardianLinks');

  return db.runTransaction(async (transaction) => {
    const familySnapshot = await transaction.get(familyRef);
    if (!familySnapshot.exists) {
      throw new HttpsError('not-found', 'Family does not exist.');
    }

    const family = familySnapshot.data() ?? {};
    if (family.status !== 'active') {
      throw new HttpsError(
        'failed-precondition',
        'Cannot set primary payer for an archived family.',
      );
    }

    const linksSnapshot = await transaction.get(linksRef);
    const linkRecords = linksSnapshot.docs.map((doc) => {
      const link = doc.data();
      if (
        link.id !== doc.id
        || link.familyId !== familyId
        || link.guardianId !== doc.id
        || typeof link.relationship !== 'string'
        || link.relationship.trim().length === 0
        || link.relationship.length > 80
        || (link.status !== 'active' && link.status !== 'revoked')
        || (link.isPrimaryPayer !== undefined && typeof link.isPrimaryPayer !== 'boolean')
        || !(link.createdAt instanceof Timestamp)
        || typeof link.createdBy !== 'string'
        || link.createdBy.trim().length === 0
      ) {
        throw new HttpsError(
          'failed-precondition',
          `Family guardian link ${doc.id} has an invalid shape.`,
        );
      }
      return {
        guardianId: doc.id,
        isPrimaryPayer: link.isPrimaryPayer as boolean | undefined,
      };
    });

    if (guardianId !== null) {
      const selectedLink = linksSnapshot.docs.find((doc) => doc.id === guardianId);
      if (!selectedLink) {
        throw new HttpsError('not-found', 'Family guardian link does not exist.');
      }
      if (selectedLink.data().status !== 'active') {
        throw new HttpsError('failed-precondition', 'Only active guardian links can be primary payers.');
      }
    }

    const nextLinks = ensureSinglePrimaryPayer(linkRecords, guardianId);
    for (const link of nextLinks) {
      transaction.update(linksRef.doc(link.guardianId), {
        isPrimaryPayer: link.isPrimaryPayer,
      });
    }

    return {
      familyId,
      guardianId,
    };
  });
}

export const setFamilyPrimaryPayer = onCall(
  (request) => setFamilyPrimaryPayerHandler(request),
);

export const createFamilyCharge = onCall(async (request) => {
  const createdBy = requireAdmin(request);
  const data = requireData(request.data);
  const familyId = requireNonEmptyString(data.familyId, 'familyId');
  const period = requireNonEmptyString(data.period, 'period', 7);
  const feeScheduleId = requireNonEmptyString(data.feeScheduleId, 'feeScheduleId');
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(period)) {
    throw new HttpsError('invalid-argument', 'period must use YYYY-MM format.');
  }
  const today = argentinaDateParts(new Date());
  if (today.day !== '01' || today.period !== period) {
    throw new HttpsError(
      'failed-precondition',
      'Charge creation is limited to the first day of the current month in Argentina.',
    );
  }
  return createFamilyChargeForPeriod(
    getFirestore(),
    familyId,
    period,
    createdBy,
    treasuryStartPeriod.value(),
    feeScheduleId,
  );
});

export async function recordManualPaymentHandler(
  request: {
    auth?: { uid: string; token: Record<string, unknown> };
    data: unknown;
  },
  db: Firestore = getFirestore(),
) {
  const createdBy = requireAdmin(request);
  const data = requireData(request.data);
  const familyId = requireNonEmptyString(data.familyId, 'familyId');
  const idempotencyKey = requireNonEmptyString(data.idempotencyKey, 'idempotencyKey', 128);
  const amountCents = requirePositiveCents(data.amountCents, 'amountCents');
  const paymentId = `manual_${hashId(`${familyId}:${idempotencyKey}`)}`;
  const paymentRef = db.collection('payments').doc(paymentId);
  const familyRef = db.collection('families').doc(familyId);
  const chargesQuery = db.collection('charges').where('familyId', '==', familyId);

  return db.runTransaction(async (transaction) => {
    const existingPayment = await transaction.get(paymentRef);
    if (existingPayment.exists) {
      const existing = existingPayment.data();
      if (
        !existing
        || existing.id !== paymentId
        || existing.familyId !== familyId
        || existing.amountCents !== amountCents
        || existing.currency !== SUPPORTED_CURRENCY
        || existing.idempotencyKey !== idempotencyKey
        || existing.operationId !== idempotencyKey
        || existing.origin !== 'manual'
        || existing.status !== 'confirmed'
        || !(existing.createdAt instanceof Timestamp)
        || typeof existing.createdBy !== 'string'
        || existing.createdBy.trim().length === 0
        || !(existing.confirmedAt instanceof Timestamp)
        || typeof existing.confirmedBy !== 'string'
        || existing.confirmedBy.trim().length === 0
        || !Number.isSafeInteger(existing.amountCents)
        || existing.amountCents <= 0
      ) {
        throw new HttpsError(
          'already-exists',
          'Payment idempotency key was reused with different or inconsistent data.',
        );
      }

      const [existingAllocations, familyLedger, triggeredAllocations] = await Promise.all([
        transaction.get(db.collection('paymentAllocations').where('paymentId', '==', paymentId)),
        loadAndValidateFamilyLedger(transaction, db, familyId),
        transaction.get(db.collection('paymentAllocations').where('triggerId', '==', paymentId)),
      ]);

      const chargeIds = new Set(familyLedger.charges.map((charge) => charge.id));
      const allocationAmounts: Array<{ chargeId: string; amountCents: number }> = [];
      let allocatedAmountCents = 0;

      for (const allocation of existingAllocations.docs) {
        const allocationData = allocation.data();
        const allocationFamilyId = requireNonEmptyString(
          allocationData.familyId,
          'allocation.familyId',
        );
        const allocationPaymentId = requireNonEmptyString(
          allocationData.paymentId,
          'allocation.paymentId',
        );
        const chargeId = requireNonEmptyString(allocationData.chargeId, 'allocation.chargeId');
        const allocationAmountCents = readSafeCents(allocationData, 'amountCents');

        if (
          allocationData.id !== allocation.id
          || allocationFamilyId !== familyId
          || allocationPaymentId !== paymentId
          || !chargeIds.has(chargeId)
          || allocationAmountCents === 0
        ) {
          throw new HttpsError(
            'failed-precondition',
            `Existing payment allocation ${allocation.id} has inconsistent references or amount.`,
          );
        }

        // Later credit applications consume this payment's credit but are not part of its original result.
        if (allocationData.source === 'credit_application') continue;

        if (
          allocationData.source !== 'payment_time'
          || allocationData.triggerId !== paymentId
        ) {
          throw new HttpsError(
            'failed-precondition',
            `Existing payment allocation ${allocation.id} has inconsistent origin data.`,
          );
        }

        allocatedAmountCents += allocationAmountCents;
        if (!Number.isSafeInteger(allocatedAmountCents)) {
          throw new HttpsError('failed-precondition', 'Existing payment allocations overflow.');
        }
        allocationAmounts.push({ chargeId, amountCents: allocationAmountCents });
      }

      if (allocatedAmountCents > amountCents) {
        throw new HttpsError(
          'failed-precondition',
          'Existing payment allocations exceed the original payment amount.',
        );
      }

      const creditApplications = triggeredAllocations.docs.flatMap((allocation) => {
        const allocationData = allocation.data();

        // Original allocations are already validated and returned above.
        if (allocationData.source === 'payment_time') {
          if (
            allocationData.triggerId !== paymentId
            || allocationData.paymentId !== paymentId
            || allocationData.familyId !== familyId
          ) {
            throw new HttpsError(
              'failed-precondition',
              `Triggered allocation ${allocation.id} has inconsistent origin data.`,
            );
          }
          return [];
        }

        if (
          allocationData.source !== 'credit_application'
          || allocationData.triggerId !== paymentId
        ) {
          throw new HttpsError(
            'failed-precondition',
            `Triggered allocation ${allocation.id} has inconsistent origin data.`,
          );
        }

        const sourcePaymentId = requireNonEmptyString(
          allocationData.paymentId,
          'creditApplication.paymentId',
        );

        const validatedAllocation = validateStoredPaymentAllocation(
          allocationData,
          allocation.id,
          familyId,
          sourcePaymentId,
          familyLedger.chargesById,
        );

        const sourcePaymentSnapshot = familyLedger.paymentsById.get(sourcePaymentId);
        const sourcePayment = sourcePaymentSnapshot?.data();

        if (
          !sourcePaymentSnapshot
          || !sourcePayment
          || sourcePayment.id !== sourcePaymentId
          || sourcePayment.familyId !== familyId
          || sourcePayment.status !== 'confirmed'
          || sourcePayment.currency !== SUPPORTED_CURRENCY
        ) {
          throw new HttpsError(
            'failed-precondition',
            `Credit application ${allocation.id} references an invalid source payment.`,
          );
        }

        requireStoredPositiveCents(sourcePayment, 'amountCents');

        return [{
          paymentId: sourcePaymentId,
          chargeId: validatedAllocation.chargeId,
          amountCents: validatedAllocation.amountCents,
        }];
      });

      const retryDueAtByCharge = dueAtMillisByChargeId(familyLedger.charges);
      return {
        paymentId,
        created: false,
        allocations: sortAllocationsFifo(allocationAmounts, retryDueAtByCharge),
        creditApplications: sortAllocationsFifo(creditApplications, retryDueAtByCharge),
        unallocatedAmountCents: amountCents - allocatedAmountCents,
      };
    }

    const [familySnapshot, familyLedger] = await Promise.all([
      transaction.get(familyRef),
      loadAndValidateFamilyLedger(transaction, db, familyId),
    ]);
    if (!familySnapshot.exists) {
      throw new HttpsError('not-found', 'Family does not exist.');
    }
    if (familySnapshot.data()?.status !== 'active') {
      throw new HttpsError('failed-precondition', 'Payments can only be recorded for active families.');
    }

    const paidAmounts = familyLedger.paidAmounts;
    const eligibleCharges = familyLedger.charges
      .filter((snapshot) => (
        snapshot.data().status === 'open'
        || snapshot.data().status === 'partially_paid'
      ))
      .map((snapshot) => {
        const charge = snapshot.data();
        const dueAt = requireTimestamp(charge.dueAt, `charge ${snapshot.id}.dueAt`);
        if (charge.currency !== SUPPORTED_CURRENCY) {
          throw new HttpsError('failed-precondition', `Charge ${snapshot.id} must use ARS.`);
        }
        return {
          id: snapshot.id,
          dueAtMillis: dueAt.toMillis(),
          amountCents: readSafeCents(charge, 'amountCents'),
          paidAmountCents: paidAmounts.get(snapshot.id) ?? 0,
        };
      })
      .sort((left, right) => (
        left.dueAtMillis - right.dueAtMillis
        || (left.id < right.id ? -1 : left.id > right.id ? 1 : 0)
      ));

    let remainingAmountCents = amountCents;
    const plannedAllocations: Array<{ chargeId: string; amountCents: number }> = [];
    for (const charge of eligibleCharges) {
      if (remainingAmountCents === 0) break;
      const allocationAmountCents = Math.min(
        charge.amountCents - charge.paidAmountCents,
        remainingAmountCents,
      );
      if (allocationAmountCents > 0) {
        plannedAllocations.push({
          chargeId: charge.id,
          amountCents: allocationAmountCents,
        });
        remainingAmountCents -= allocationAmountCents;
        if (!Number.isSafeInteger(remainingAmountCents)) {
          throw new HttpsError('failed-precondition', 'Payment remainder is invalid.');
        }
      }
    }
    const creditApplications = planAutomaticCreditApplication(
      familyLedger,
      familyId,
      sumCentsByCharge(plannedAllocations),
    );
    const paymentPaidByCharge = sumCentsByCharge(plannedAllocations);
    const creditPaidByCharge = sumCentsByCharge(creditApplications);
    const updatedChargeIds = [...new Set([
      ...paymentPaidByCharge.keys(),
      ...creditPaidByCharge.keys(),
    ])];
    assertWithinWriteLimit({
      operation: 'payment',
      allocationCount: plannedAllocations.length + creditApplications.length,
      updatedChargeIds,
    });

    const paymentAllocationId = (chargeId: string) => `allocation_${hashId(`${paymentId}:${chargeId}`)}`;
    const summary = summarizeFamilyLedgerAfter(familyLedger, familyId, {
      payments: [{
        id: paymentId,
        data: {
          familyId,
          amountCents,
          currency: SUPPORTED_CURRENCY,
          status: 'confirmed',
        },
      }],
      allocations: [
        ...plannedAllocations.map((allocation) => ({
          id: paymentAllocationId(allocation.chargeId),
          paymentId,
          chargeId: allocation.chargeId,
          amountCents: allocation.amountCents,
        })),
        ...creditApplications.map((allocation) => ({
          id: creditAllocationId(paymentId, allocation.paymentId, allocation.chargeId),
          paymentId: allocation.paymentId,
          chargeId: allocation.chargeId,
          amountCents: allocation.amountCents,
        })),
      ],
    });

    const ledgerRevision = incrementFamilyLedgerRevision(
      transaction,
      db,
      familyId,
      familyLedger.familyLedgerStateSnapshot,
      createdBy,
      summary,
    );
    transaction.create(paymentRef, {
      id: paymentId,
      familyId,
      amountCents,
      currency: SUPPORTED_CURRENCY,
      origin: 'manual',
      status: 'confirmed',
      operationId: idempotencyKey,
      idempotencyKey,
      createdAt: FieldValue.serverTimestamp(),
      createdBy,
      confirmedAt: FieldValue.serverTimestamp(),
      confirmedBy: createdBy,
    });

    for (const allocation of plannedAllocations) {
      const allocationId = paymentAllocationId(allocation.chargeId);
      transaction.create(db.collection('paymentAllocations').doc(allocationId), {
        id: allocationId,
        familyId,
        paymentId,
        chargeId: allocation.chargeId,
        amountCents: allocation.amountCents,
        source: 'payment_time',
        triggerId: paymentId,
        ledgerRevision,
        createdAt: FieldValue.serverTimestamp(),
        createdBy,
      });
    }
    writeCreditAllocations(
      transaction,
      db,
      familyId,
      creditApplications,
      paymentId,
      ledgerRevision,
      createdBy,
    );
    for (const chargeId of updatedChargeIds) {
      const charge = familyLedger.chargesById.get(chargeId);
      if (!charge) {
        throw new HttpsError('internal', 'Allocated charge disappeared during the transaction.');
      }
      const newPaidAmount = (paidAmounts.get(chargeId) ?? 0)
        + (paymentPaidByCharge.get(chargeId) ?? 0)
        + (creditPaidByCharge.get(chargeId) ?? 0);
      if (!Number.isSafeInteger(newPaidAmount)) {
        throw new HttpsError('failed-precondition', 'Updated charge allocation total is invalid.');
      }
      transaction.update(charge.ref, {
        status: chargeStatusForBalance(
          readSafeCents(charge.data(), 'amountCents'),
          newPaidAmount,
        ),
        updatedAt: FieldValue.serverTimestamp(),
        updatedBy: createdBy,
      });
    }

    const responseDueAtByCharge = dueAtMillisByChargeId(familyLedger.charges);
    return {
      paymentId,
      created: true,
      allocations: sortAllocationsFifo(plannedAllocations, responseDueAtByCharge),
      creditApplications: sortAllocationsFifo(creditApplications, responseDueAtByCharge),
      unallocatedAmountCents: remainingAmountCents,
    };
  });
}

export const recordManualPayment = onCall(
  (request) => recordManualPaymentHandler(request),
);

export async function reverseManualPaymentHandler(
  request: { auth?: { uid: string; token: Record<string, unknown> }; data: unknown },
  db: Firestore = getFirestore(),
) {
  const createdBy = requireAdmin(request);
  const data = requireData(request.data);
  const paymentId = requireNonEmptyString(data.paymentId, 'paymentId');
  const idempotencyKey = requireNonEmptyString(data.idempotencyKey, 'idempotencyKey', 128);
  const amountCents = requirePositiveCents(data.amountCents, 'amountCents');
  const reason = requireNonEmptyString(data.reason, 'reason', 500);
  const reversalId = `reversal_${hashId(`${paymentId}:${idempotencyKey}`)}`;
  const reversalRef = db.collection('paymentReversals').doc(reversalId);
  const reversalStateRef = db.collection('paymentReversalStates').doc(paymentId);
  const paymentRef = db.collection('payments').doc(paymentId);

  return db.runTransaction(async (transaction) => {
    const existingReversal = await transaction.get(reversalRef);
    if (existingReversal.exists) {
      const existing = existingReversal.data();
      if (!existing || !isSamePaymentReversalRequest(existing, {
        paymentId,
        amountCents,
        idempotencyKey,
        reason,
      })) {
        throw new HttpsError('already-exists', 'Reversal idempotency key was reused with different data.');
      }
    }

    const paymentSnapshot = await transaction.get(paymentRef);
    if (!paymentSnapshot.exists) {
      throw new HttpsError('not-found', 'Payment does not exist.');
    }
    const payment = paymentSnapshot.data() ?? {};
    if (payment.status !== 'confirmed' || payment.origin !== 'manual') {
      throw new HttpsError('failed-precondition', 'Only confirmed manual payments can be reversed here.');
    }
    const { familyId, amountCents: paymentAmountCents } =
      validateConfirmedManualPayment(payment, paymentId);

    const familyLedger = await loadAndValidateFamilyLedger(
      transaction,
      db,
      familyId,
      { paymentId },
    );
    const priorReversalSnapshots = { docs: familyLedger.paymentReversalsByPayment };
    const familyReversalSnapshots = { docs: familyLedger.paymentReversals };
    const reversalStateSnapshot = familyLedger.paymentReversalStates.get(paymentId);
    if (!reversalStateSnapshot) {
      throw new HttpsError('internal', 'Payment reversal state was not loaded.');
    }
    const allocationsByFamily = { docs: familyLedger.allocations };
    const allocationsByPayment = { docs: familyLedger.allocationsByPayment };
    const allocationReversalsByFamily = { docs: familyLedger.allocationReversals };
    const allocationReversalsByPayment = { docs: familyLedger.allocationReversalsByPayment };
    const chargesByFamily = { docs: familyLedger.charges };
    const paymentsByFamily = { docs: familyLedger.payments };
    const chargesById = familyLedger.chargesById;
    const paymentSnapshotsById = new Map<
      string,
      { id: string; data: () => DocumentData | undefined }
    >(paymentsByFamily.docs.map((snapshot) => [snapshot.id, snapshot]));
    paymentSnapshotsById.set(paymentId, paymentSnapshot);
    const allocationsById = new Map(allocationsByFamily.docs.map((allocation) => [allocation.id, allocation]));
    for (const allocation of allocationsByPayment.docs) allocationsById.set(allocation.id, allocation);
    const reversalSnapshotsById = new Map(
      familyReversalSnapshots.docs.map((snapshot) => [snapshot.id, snapshot]),
    );
    for (const reversal of priorReversalSnapshots.docs) reversalSnapshotsById.set(reversal.id, reversal);
    const allocationReversalSnapshotsById = new Map(
      allocationReversalsByFamily.docs.map((snapshot) => [snapshot.id, snapshot]),
    );
    for (const reversal of allocationReversalsByPayment.docs) {
      allocationReversalSnapshotsById.set(reversal.id, reversal);
    }

    const confirmedPaymentAmounts = new Map<string, number>();
    const confirmedManualPaymentIds = new Set<string>();
    for (const [id, snapshot] of paymentSnapshotsById) {
      const record = snapshot.data() ?? {};
      if (record.status === 'confirmed') {
        const recordFamilyId = requireStoredString(record, 'familyId');
        if (recordFamilyId === familyId) {
          if (record.origin === 'manual') {
            const validated = validateConfirmedManualPayment(record, id);
            confirmedPaymentAmounts.set(id, validated.amountCents);
            confirmedManualPaymentIds.add(id);
          } else {
            if (
              record.id !== id
              || record.currency !== SUPPORTED_CURRENCY
            ) {
              throw new HttpsError(
                'failed-precondition',
                `Confirmed payment ${id} has inconsistent family or currency data.`,
              );
            }
            confirmedPaymentAmounts.set(
              id,
              requireStoredPositiveCents(record, 'amountCents'),
            );
          }
        }
      }
    }
    const allocationTotalsByPayment = new Map<string, number>();
    for (const allocation of allocationsById.values()) {
      const record = allocation.data();
      const allocationPaymentId = requireStoredString(record, 'paymentId');
      if (!confirmedPaymentAmounts.has(allocationPaymentId)) {
        if (allocationPaymentId === paymentId) {
          throw new HttpsError('failed-precondition', 'Payment allocations reference an invalid confirmed payment.');
        }
        continue;
      }
      const validated = validateStoredPaymentAllocation(
        record,
        allocation.id,
        familyId,
        allocationPaymentId,
        chargesById,
      );
      const nextTotal = addSafeAmount(
        allocationTotalsByPayment.get(allocationPaymentId) ?? 0,
        validated.amountCents,
        `Payment ${allocationPaymentId} allocation total is invalid.`,
      );
      if (nextTotal > (confirmedPaymentAmounts.get(allocationPaymentId) ?? 0)) {
        throw new HttpsError(
          'failed-precondition',
          `Confirmed payment ${allocationPaymentId} allocations exceed its original amount.`,
        );
      }
      allocationTotalsByPayment.set(allocationPaymentId, nextTotal);
    }

    const reversalAmountsById = new Map<string, number>();
    const reversalUnallocatedById = new Map<string, number>();
    const reversedTotalByPayment = new Map<string, number>();
    const unallocatedTotalByPayment = new Map<string, number>();
    for (const [id, snapshot] of reversalSnapshotsById) {
      const record = snapshot.data() ?? {};
      const recordPaymentId = requireStoredString(record, 'paymentId');
      const recordFamilyId = requireStoredString(record, 'familyId');
      const validatedPaymentAmount = confirmedPaymentAmounts.get(recordPaymentId);
      if (
        recordFamilyId !== familyId
        || validatedPaymentAmount === undefined
        || !confirmedManualPaymentIds.has(recordPaymentId)
      ) {
        throw new HttpsError(
          'failed-precondition',
          `Payment reversal ${id} belongs to an invalid payment or family.`,
        );
      }
      const validated = validateStoredPaymentReversal(record, id, recordPaymentId, familyId);
      reversalAmountsById.set(id, validated.amountCents);
      reversalUnallocatedById.set(id, validated.unallocatedAmountCents);
      const nextReversed = addSafeAmount(
        reversedTotalByPayment.get(recordPaymentId) ?? 0,
        validated.amountCents,
        `Payment ${recordPaymentId} reversal total is invalid.`,
      );
      const nextUnallocated = addSafeAmount(
        unallocatedTotalByPayment.get(recordPaymentId) ?? 0,
        validated.unallocatedAmountCents,
        `Payment ${recordPaymentId} unallocated reversal total is invalid.`,
      );
      if (
        nextReversed > validatedPaymentAmount
        || nextUnallocated > nextReversed
      ) {
        throw new HttpsError(
          'failed-precondition',
          `Payment ${recordPaymentId} reversal history exceeds its valid amount.`,
        );
      }
      reversedTotalByPayment.set(recordPaymentId, nextReversed);
      unallocatedTotalByPayment.set(recordPaymentId, nextUnallocated);
    }

    const allocationReversalSums = new Map<string, number>();
    const allocationReversalTotalsByPaymentReversal = new Map<string, number>();
    const validatedAllocationReversalDocs: QueryDocumentSnapshot[] = [];
    for (const [id, snapshot] of allocationReversalSnapshotsById) {
      const validated = validateStoredAllocationReversal(
        snapshot.data() ?? {},
        id,
        familyId,
        allocationsById,
        reversalSnapshotsById,
      );
      if (!confirmedManualPaymentIds.has(validated.paymentId)) {
        throw new HttpsError(
          'failed-precondition',
          `Payment allocation reversal ${id} references a non-confirmed payment.`,
        );
      }
      const allocationTotal = addSafeAmount(
        allocationReversalSums.get(validated.paymentAllocationId) ?? 0,
        validated.amountCents,
        'Allocation reversal total is invalid.',
      );
      allocationReversalSums.set(validated.paymentAllocationId, allocationTotal);
      const reversalTotal = addSafeAmount(
        allocationReversalTotalsByPaymentReversal.get(validated.paymentReversalId) ?? 0,
        validated.amountCents,
        'Payment reversal allocation total is invalid.',
      );
      allocationReversalTotalsByPaymentReversal.set(validated.paymentReversalId, reversalTotal);
      validatedAllocationReversalDocs.push(snapshot);
    }
    for (const [allocationId, reversedAmountCents] of allocationReversalSums) {
      const allocation = allocationsById.get(allocationId);
      if (!allocation || reversedAmountCents > readSafeCents(allocation.data(), 'amountCents')) {
        throw new HttpsError('failed-precondition', 'Allocation reversals exceed the source allocation.');
      }
    }
    for (const [id, amountCents] of reversalAmountsById) {
      const allocatedAndUnallocated = addSafeAmount(
        allocationReversalTotalsByPaymentReversal.get(id) ?? 0,
        reversalUnallocatedById.get(id) ?? 0,
        `Payment reversal ${id} allocation total is invalid.`,
      );
      if (allocatedAndUnallocated !== amountCents) {
        throw new HttpsError(
          'failed-precondition',
          `Payment reversal ${id} amount does not match its allocation history.`,
        );
      }
    }

    let previouslyReversedAmountCents = 0;
    let previouslyReversedUnallocatedAmountCents = 0;
    for (const reversalSnapshot of priorReversalSnapshots.docs) {
      const validated = validateStoredPaymentReversal(
        reversalSnapshot.data() ?? {},
        reversalSnapshot.id,
        paymentId,
        familyId,
      );
      previouslyReversedAmountCents = addSafeAmount(
        previouslyReversedAmountCents,
        validated.amountCents,
        'Existing reversal total is invalid.',
      );
      previouslyReversedUnallocatedAmountCents = addSafeAmount(
        previouslyReversedUnallocatedAmountCents,
        validated.unallocatedAmountCents,
        'Existing unallocated reversal total is invalid.',
      );
    }
    const reversalState = reversalStateSnapshot.data();
    const stateReversedAmountCents = reversalStateSnapshot.exists
      ? readSafeCents(reversalState ?? {}, 'totalReversedAmountCents')
      : previouslyReversedAmountCents;
    if (
      reversalStateSnapshot.exists
      && (
        reversalState?.id !== paymentId
        || reversalState?.paymentId !== paymentId
        || !(reversalState?.updatedAt instanceof Timestamp)
        || typeof reversalState?.updatedBy !== 'string'
        || reversalState.updatedBy.trim().length === 0
        || stateReversedAmountCents !== previouslyReversedAmountCents
      )
    ) {
      throw new HttpsError(
        'failed-precondition',
        'Payment reversal state does not match its reversal records.',
      );
    }

    if (existingReversal.exists) {
      const existing = existingReversal.data() ?? {};
      const existingRecord = validateStoredPaymentReversal(
        existing,
        reversalId,
        paymentId,
        familyId,
      );
      if (existingRecord.amountCents !== amountCents) {
        throw new HttpsError('failed-precondition', 'Stored reversal amount does not match the request.');
      }
      const linkedAllocationReversals = validatedAllocationReversalDocs
        .filter((snapshot) => snapshot.data().paymentReversalId === reversalId)
        .map((snapshot) => ({
          chargeId: requireStoredString(snapshot.data(), 'chargeId'),
          amountCents: readSafeCents(snapshot.data(), 'amountCents'),
        }));
      const reapplicationDueAt = dueAtMillisByChargeId(familyLedger.charges);
      const creditApplications = sortAllocationsFifo(
        familyLedger.allocations
          .filter((snapshot) => {
            const record = snapshot.data();
            return record.source === 'credit_application' && record.triggerId === reversalId;
          })
          .map((snapshot) => ({
            chargeId: requireStoredString(snapshot.data(), 'chargeId'),
            paymentId: requireStoredString(snapshot.data(), 'paymentId'),
            amountCents: readSafeCents(snapshot.data(), 'amountCents'),
          })),
        reapplicationDueAt,
      );
      return {
        reversalId,
        created: false,
        allocationReversals: linkedAllocationReversals,
        unallocatedAmountCents: existingRecord.unallocatedAmountCents,
        creditApplications,
      };
    }

    let nextReversedAmountCents: number;
    try {
      nextReversedAmountCents = calculateNextReversedAmountCents(
        paymentAmountCents,
        stateReversedAmountCents,
        amountCents,
      );
    } catch (error) {
      if (error instanceof Error) {
        throw new HttpsError('failed-precondition', error.message);
      }
      throw error;
    }

    const originalPaymentAllocations = [...allocationsById.values()].filter(
      (allocation) => allocation.data().paymentId === paymentId,
    );
    const originalAllocatedAmountCents = allocationTotalsByPayment.get(paymentId) ?? 0;
    const remainingUnallocatedAmountCents = (
      paymentAmountCents
      - originalAllocatedAmountCents
      - previouslyReversedUnallocatedAmountCents
    );
    if (!Number.isSafeInteger(remainingUnallocatedAmountCents) || remainingUnallocatedAmountCents < 0) {
      throw new HttpsError('failed-precondition', 'Payment allocation records exceed its amount.');
    }

    const reversibleAllocations = originalPaymentAllocations.map((allocation) => {
      const record = allocation.data();
      const chargeId = requireStoredString(record, 'chargeId');
      const charge = chargesById.get(chargeId);
      if (!charge) {
        throw new HttpsError('failed-precondition', `Allocated charge ${chargeId} does not exist.`);
      }
      const dueAt = requireTimestamp(charge.data().dueAt, `charge ${chargeId}.dueAt`);
      const allocationAmountCents = readSafeCents(record, 'amountCents');
      const reversedAmountCents = allocationReversalSums.get(allocation.id) ?? 0;
      return {
        id: allocation.id,
        chargeId,
        dueAtMillis: dueAt.toMillis(),
        amountCents: allocationAmountCents,
        remainingAmountCents: allocationAmountCents - reversedAmountCents,
        ledgerRevision: typeof record.ledgerRevision === 'number' ? record.ledgerRevision : undefined,
      };
    });
    const plan = planPaymentReversal(
      amountCents,
      paymentAmountCents,
      previouslyReversedAmountCents,
      remainingUnallocatedAmountCents,
      reversibleAllocations,
    );

    const paidAmounts = familyLedger.paidAmounts;
    const plannedAllocationReversals = plan.allocationReversals.map((allocationReversal) => ({
      ...allocationReversal,
      id: `allocation_reversal_${hashId(
        `${reversalId}:${allocationReversal.paymentAllocationId}`,
      )}`,
    }));
    const reversedByCharge = sumCentsByCharge(plan.allocationReversals);
    const paidAdjustments = new Map<string, number>();
    for (const [chargeId, reversedAmountCents] of reversedByCharge) {
      if ((paidAmounts.get(chargeId) ?? 0) - reversedAmountCents < 0) {
        throw new HttpsError('failed-precondition', `Reversal over-allocates charge ${chargeId}.`);
      }
      paidAdjustments.set(chargeId, -reversedAmountCents);
    }

    // Credit is derived from the ledger as it will be after this reversal; reversed money never returns to credit.
    const creditApplications = planAutomaticCreditApplication(
      familyLedger,
      familyId,
      paidAdjustments,
      undefined,
      {
        paymentReversal: {
          id: reversalId,
          paymentId,
          amountCents,
          unallocatedAmountCents: plan.unallocatedAmountCents,
        },
        allocationReversals: plannedAllocationReversals.map((allocationReversal) => ({
          id: allocationReversal.id,
          paymentId,
          paymentAllocationId: allocationReversal.paymentAllocationId,
          amountCents: allocationReversal.amountCents,
        })),
      },
    );
    const creditPaidByCharge = sumCentsByCharge(creditApplications);
    const updatedChargeIds = [...new Set([
      ...reversedByCharge.keys(),
      ...creditPaidByCharge.keys(),
    ])];
    assertWithinWriteLimit({
      operation: 'reversal',
      allocationReversalCount: plannedAllocationReversals.length,
      reapplicationCount: creditApplications.length,
      updatedChargeIds,
    });

    const summary = summarizeFamilyLedgerAfter(familyLedger, familyId, {
      paymentReversals: [{
        id: reversalId,
        paymentId,
        amountCents,
        unallocatedAmountCents: plan.unallocatedAmountCents,
      }],
      allocationReversals: plannedAllocationReversals.map((allocationReversal) => ({
        id: allocationReversal.id,
        paymentId,
        paymentAllocationId: allocationReversal.paymentAllocationId,
        paymentReversalId: reversalId,
        chargeId: allocationReversal.chargeId,
        amountCents: allocationReversal.amountCents,
      })),
      allocations: creditApplications.map((allocation) => ({
        id: creditAllocationId(reversalId, allocation.paymentId, allocation.chargeId),
        paymentId: allocation.paymentId,
        chargeId: allocation.chargeId,
        amountCents: allocation.amountCents,
      })),
    });

    const ledgerRevision = incrementFamilyLedgerRevision(
      transaction,
      db,
      familyId,
      familyLedger.familyLedgerStateSnapshot,
      createdBy,
      summary,
    );
    transaction.create(reversalRef, {
      id: reversalId,
      familyId,
      paymentId,
      amountCents,
      currency: SUPPORTED_CURRENCY,
      origin: 'manual',
      operationId: idempotencyKey,
      idempotencyKey,
      unallocatedAmountCents: plan.unallocatedAmountCents,
      reason,
      createdAt: FieldValue.serverTimestamp(),
      createdBy,
    });
    const reversalStateData = {
      id: paymentId,
      paymentId,
      totalReversedAmountCents: nextReversedAmountCents,
      updatedAt: FieldValue.serverTimestamp(),
      updatedBy: createdBy,
    };
    if (reversalStateSnapshot.exists) {
      transaction.update(reversalStateRef, reversalStateData);
    } else {
      transaction.create(reversalStateRef, reversalStateData);
    }

    for (const allocationReversal of plannedAllocationReversals) {
      transaction.create(
        db.collection('paymentAllocationReversals').doc(allocationReversal.id),
        {
          id: allocationReversal.id,
          familyId,
          paymentId,
          paymentAllocationId: allocationReversal.paymentAllocationId,
          paymentReversalId: reversalId,
          chargeId: allocationReversal.chargeId,
          amountCents: allocationReversal.amountCents,
          createdAt: FieldValue.serverTimestamp(),
          createdBy,
        },
      );
    }
    writeCreditAllocations(
      transaction,
      db,
      familyId,
      creditApplications,
      reversalId,
      ledgerRevision,
      createdBy,
    );

    for (const chargeId of updatedChargeIds) {
      const charge = chargesById.get(chargeId);
      if (!charge) {
        throw new HttpsError('internal', `Charge ${chargeId} disappeared during reversal.`);
      }
      const amountCents = readSafeCents(charge.data(), 'amountCents');
      const newPaidAmount = (paidAmounts.get(chargeId) ?? 0)
        - (reversedByCharge.get(chargeId) ?? 0)
        + (creditPaidByCharge.get(chargeId) ?? 0);
      if (!Number.isSafeInteger(newPaidAmount) || newPaidAmount < 0 || newPaidAmount > amountCents) {
        throw new HttpsError('failed-precondition', `Reversal over-allocates charge ${chargeId}.`);
      }
      transaction.update(charge.ref, {
        status: chargeStatusForBalance(amountCents, newPaidAmount),
        updatedAt: FieldValue.serverTimestamp(),
        updatedBy: createdBy,
      });
    }

    const responseDueAtByCharge = dueAtMillisByChargeId(familyLedger.charges);
    return {
      reversalId,
      created: true,
      plan,
      creditApplications: sortAllocationsFifo(creditApplications, responseDueAtByCharge),
    };
  });
}

export const reverseManualPayment = onCall(
  (request) => reverseManualPaymentHandler(request),
);
