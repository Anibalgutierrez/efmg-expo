import {
  FieldValue,
  Timestamp,
  type DocumentData,
  type DocumentSnapshot,
  type Firestore,
  type QueryDocumentSnapshot,
  type Transaction,
} from 'firebase-admin/firestore';
import { HttpsError } from 'firebase-functions/v2/https';
import { assertChargeStatusMatchesBalance } from './charge-status';
import type { FamilyLedgerSummary } from './family-summary';
import { validateAllocationTraceability } from './credit-domain';
import {
  calculateFamilyCredit,
  type CreditPaymentStatus,
  type FamilyCredit,
} from './family-credit-domain';

const SUPPORTED_CURRENCY = 'ARS';

export interface FamilyLedgerState {
  charges: QueryDocumentSnapshot[];
  payments: QueryDocumentSnapshot[];
  allocations: QueryDocumentSnapshot[];
  allocationsByPayment: QueryDocumentSnapshot[];
  paymentReversals: QueryDocumentSnapshot[];
  paymentReversalsByPayment: QueryDocumentSnapshot[];
  allocationReversals: QueryDocumentSnapshot[];
  allocationReversalsByPayment: QueryDocumentSnapshot[];
  paymentReversalStates: ReadonlyMap<string, DocumentSnapshot>;
  familyLedgerStateSnapshot: DocumentSnapshot;
  confirmedAllocations: QueryDocumentSnapshot[];
  confirmedAllocationReversals: QueryDocumentSnapshot[];
  paidByCharge: ReadonlyMap<string, number>;
  paidAmounts: ReadonlyMap<string, number>;
  chargesById: ReadonlyMap<string, QueryDocumentSnapshot>;
  paymentsById: ReadonlyMap<string, QueryDocumentSnapshot>;
}

export interface FamilyLedgerLoadOptions {
  paymentId?: string;
}

function validateFamilyLedgerState(
  snapshot: DocumentSnapshot,
  familyId: string,
): number {
  if (!snapshot.exists) return 0;
  const state = snapshot.data() ?? {};
  const revision = state.revision;
  if (
    state.familyId !== familyId
    || !Number.isSafeInteger(revision)
    || (revision as number) < 0
    || !(state.updatedAt instanceof Timestamp)
    || (
      state.updatedBy !== undefined
      && (typeof state.updatedBy !== 'string' || state.updatedBy.trim().length === 0)
    )
  ) {
    throw new HttpsError(
      'failed-precondition',
      `Family ledger state for ${familyId} is invalid.`,
    );
  }
  return revision as number;
}

export async function readFamilyLedgerState(
  transaction: Transaction,
  db: Firestore,
  familyId: string,
): Promise<DocumentSnapshot> {
  return transaction.get(db.collection('familyLedgerStates').doc(familyId));
}

export function incrementFamilyLedgerRevision(
  transaction: Transaction,
  db: Firestore,
  familyId: string,
  stateSnapshot: DocumentSnapshot,
  updatedBy: string,
  summary: FamilyLedgerSummary,
): number {
  if (typeof updatedBy !== 'string' || updatedBy.trim().length === 0) {
    throw new HttpsError('failed-precondition', 'Family ledger state updater is invalid.');
  }
  const currentRevision = validateFamilyLedgerState(stateSnapshot, familyId);
  const revision = currentRevision + 1;
  if (!Number.isSafeInteger(revision)) {
    throw new HttpsError('resource-exhausted', `Family ledger revision for ${familyId} is exhausted.`);
  }
  const stateRef = db.collection('familyLedgerStates').doc(familyId);
  const state = {
    familyId,
    revision,
    updatedAt: FieldValue.serverTimestamp(),
    updatedBy: updatedBy.trim(),
    // Written in the same document and revision as the ledger mutation, so it can never lag behind.
    summary: {
      debtCents: summary.debtCents,
      creditCents: summary.creditCents,
      openChargeCount: summary.openChargeCount,
      nextDueAt: summary.nextDueAt,
      revision,
      updatedAt: FieldValue.serverTimestamp(),
    },
  };
  if (stateSnapshot.exists) {
    transaction.update(stateRef, state);
  } else {
    transaction.create(stateRef, state);
  }
  return revision;
}

function requireNonEmptyString(value: unknown, fieldName: string): string {
  if (typeof value !== 'string' || value.trim().length === 0 || value.includes('/')) {
    throw new HttpsError('invalid-argument', `${fieldName} is invalid.`);
  }
  return value.trim();
}

function readSafeCents(data: DocumentData, fieldName: string): number {
  const value = data[fieldName];
  if (!Number.isSafeInteger(value) || (value as number) < 0) {
    throw new HttpsError('failed-precondition', `Stored ${fieldName} is invalid.`);
  }
  return value as number;
}

function addSafeAmount(current: number, increment: number, errorMessage: string): number {
  const next = current + increment;
  if (!Number.isSafeInteger(next) || next < 0) {
    throw new HttpsError('failed-precondition', errorMessage);
  }
  return next;
}

function mergeSnapshots(
  ...collections: readonly (readonly QueryDocumentSnapshot[])[]
): QueryDocumentSnapshot[] {
  const snapshotsById = new Map<string, QueryDocumentSnapshot>();
  for (const snapshots of collections) {
    for (const snapshot of snapshots) {
      snapshotsById.set(snapshot.id, snapshot);
    }
  }
  return [...snapshotsById.values()];
}

function getConfirmedFamilyAllocations(
  allocations: readonly QueryDocumentSnapshot[],
  payments: readonly QueryDocumentSnapshot[],
  charges: readonly QueryDocumentSnapshot[],
  familyId: string,
): QueryDocumentSnapshot[] {
  const paymentById = new Map(payments.map((payment) => [payment.id, payment]));
  const chargeById = new Map(charges.map((charge) => [charge.id, charge]));
  const totalByPayment = new Map<string, number>();
  const confirmedAllocations: QueryDocumentSnapshot[] = [];

  for (const allocation of allocations) {
    const data = allocation.data();
    const paymentId = requireNonEmptyString(data.paymentId, 'allocation.paymentId');
    const paymentSnapshot = paymentById.get(paymentId);
    if (!paymentSnapshot || paymentSnapshot.data().status !== 'confirmed') continue;

    const payment = paymentSnapshot.data();
    const paymentFamilyId = requireNonEmptyString(payment.familyId, 'payment.familyId');
    const paymentAmountCents = readSafeCents(payment, 'amountCents');
    if (
      paymentFamilyId !== familyId
      || paymentAmountCents === 0
      || payment.currency !== SUPPORTED_CURRENCY
    ) {
      throw new HttpsError(
        'failed-precondition',
        `Confirmed payment ${paymentId} has inconsistent family or amount data.`,
      );
    }

    const allocationFamilyId = requireNonEmptyString(data.familyId, 'allocation.familyId');
    const chargeId = requireNonEmptyString(data.chargeId, 'allocation.chargeId');
    const chargeSnapshot = chargeById.get(chargeId);
    if (
      allocationFamilyId !== familyId
      || !chargeSnapshot
      || chargeSnapshot.data().familyId !== familyId
    ) {
      throw new HttpsError(
        'failed-precondition',
        `Allocation ${allocation.id} has inconsistent family, payment, or charge references.`,
      );
    }

    const amountCents = readSafeCents(data, 'amountCents');
    if (amountCents === 0) {
      throw new HttpsError('failed-precondition', 'Allocation amounts must be positive.');
    }
    try {
      validateAllocationTraceability(data, allocation.id);
    } catch (error) {
      throw new HttpsError(
        'failed-precondition',
        error instanceof Error ? error.message : 'Allocation traceability is invalid.',
      );
    }
    const nextTotal = (totalByPayment.get(paymentId) ?? 0) + amountCents;
    if (!Number.isSafeInteger(nextTotal) || nextTotal > paymentAmountCents) {
      throw new HttpsError(
        'failed-precondition',
        `Confirmed payment ${paymentId} allocations exceed its original amount.`,
      );
    }
    totalByPayment.set(paymentId, nextTotal);
    confirmedAllocations.push(allocation);
  }

  return confirmedAllocations;
}

function validateFamilyAllocationReversals(
  confirmedAllocations: readonly QueryDocumentSnapshot[],
  allocationReversals: readonly QueryDocumentSnapshot[],
  paymentReversals: readonly QueryDocumentSnapshot[],
  payments: readonly QueryDocumentSnapshot[],
  familyId: string,
): { allocationReversals: QueryDocumentSnapshot[]; totalsByPaymentId: ReadonlyMap<string, number> } {
  const allocationsById = new Map(confirmedAllocations.map((allocation) => [
    allocation.id,
    allocation.data(),
  ]));
  const paymentsById = new Map(payments.map((payment) => [payment.id, payment.data()]));
  const reversalsById = new Map(paymentReversals.map((reversal) => [
    reversal.id,
    reversal.data(),
  ]));
  const reversalAmountsById = new Map<string, number>();
  const unallocatedAmountsByReversalId = new Map<string, number>();
  const allocatedAmountsByReversalId = new Map<string, number>();
  const reversalTotalsByPaymentId = new Map<string, number>();
  const allocationTotalsById = new Map<string, number>();

  for (const reversal of paymentReversals) {
    const data = reversal.data();
    const paymentId = requireNonEmptyString(data.paymentId, 'paymentReversal.paymentId');
    const reversalFamilyId = requireNonEmptyString(data.familyId, 'paymentReversal.familyId');
    const amountCents = readSafeCents(data, 'amountCents');
    if (amountCents === 0) {
      throw new HttpsError(
        'failed-precondition',
        `Payment reversal ${reversal.id} amount must be positive.`,
      );
    }
    const unallocatedAmountCents = readSafeCents(data, 'unallocatedAmountCents');
    const payment = paymentsById.get(paymentId);
    if (
      data.id !== reversal.id
      || reversalFamilyId !== familyId
      || unallocatedAmountCents > amountCents
      || !payment
      || payment.id !== paymentId
      || payment.familyId !== familyId
      || payment.status !== 'confirmed'
    ) {
      throw new HttpsError(
        'failed-precondition',
        `Payment reversal ${reversal.id} has invalid payment, family, or amount data.`,
      );
    }

    const paymentAmountCents = readSafeCents(payment, 'amountCents');
    if (paymentAmountCents === 0) {
      throw new HttpsError(
        'failed-precondition',
        `Payment reversal ${reversal.id} references a payment with an invalid amount.`,
      );
    }
    reversalAmountsById.set(reversal.id, amountCents);
    unallocatedAmountsByReversalId.set(reversal.id, unallocatedAmountCents);
    const nextPaymentReversalTotal = addSafeAmount(
      reversalTotalsByPaymentId.get(paymentId) ?? 0,
      amountCents,
      `Payment ${paymentId} reversal total is invalid.`,
    );
    if (nextPaymentReversalTotal > paymentAmountCents) {
      throw new HttpsError(
        'failed-precondition',
        `Payment ${paymentId} reversals exceed its confirmed amount.`,
      );
    }
    reversalTotalsByPaymentId.set(paymentId, nextPaymentReversalTotal);
  }

  for (const allocationReversal of allocationReversals) {
    const data = allocationReversal.data();
    const allocationId = requireNonEmptyString(
      data.paymentAllocationId,
      'allocationReversal.paymentAllocationId',
    );
    const paymentReversalId = requireNonEmptyString(
      data.paymentReversalId,
      'allocationReversal.paymentReversalId',
    );
    const paymentId = requireNonEmptyString(data.paymentId, 'allocationReversal.paymentId');
    const reversalFamilyId = requireNonEmptyString(
      data.familyId,
      'allocationReversal.familyId',
    );
    const chargeId = requireNonEmptyString(data.chargeId, 'allocationReversal.chargeId');
    const amountCents = readSafeCents(data, 'amountCents');
    if (amountCents === 0) {
      throw new HttpsError(
        'failed-precondition',
        `Payment allocation reversal ${allocationReversal.id} amount must be positive.`,
      );
    }
    const originalAllocation = allocationsById.get(allocationId);
    const paymentReversal = reversalsById.get(paymentReversalId);
    if (
      data.id !== allocationReversal.id
      || reversalFamilyId !== familyId
      || !originalAllocation
      || originalAllocation.familyId !== familyId
      || originalAllocation.paymentId !== paymentId
      || originalAllocation.chargeId !== chargeId
      || !paymentReversal
      || paymentReversal.familyId !== familyId
      || paymentReversal.paymentId !== paymentId
    ) {
      throw new HttpsError(
        'failed-precondition',
        `Payment allocation reversal ${allocationReversal.id} has invalid or cross-family references.`,
      );
    }

    const nextAllocationTotal = addSafeAmount(
      allocationTotalsById.get(allocationId) ?? 0,
      amountCents,
      `Allocation ${allocationId} reversal total is invalid.`,
    );
    if (nextAllocationTotal > readSafeCents(originalAllocation, 'amountCents')) {
      throw new HttpsError(
        'failed-precondition',
        `Allocation ${allocationId} reversals exceed its original amount.`,
      );
    }
    allocationTotalsById.set(allocationId, nextAllocationTotal);
    allocatedAmountsByReversalId.set(
      paymentReversalId,
      addSafeAmount(
        allocatedAmountsByReversalId.get(paymentReversalId) ?? 0,
        amountCents,
        `Payment reversal ${paymentReversalId} allocation total is invalid.`,
      ),
    );
  }

  for (const [reversalId, amountCents] of reversalAmountsById) {
    const breakdownAmountCents = addSafeAmount(
      allocatedAmountsByReversalId.get(reversalId) ?? 0,
      unallocatedAmountsByReversalId.get(reversalId) ?? 0,
      `Payment reversal ${reversalId} breakdown total is invalid.`,
    );
    if (breakdownAmountCents !== amountCents) {
      throw new HttpsError(
        'failed-precondition',
        `Payment reversal ${reversalId} amount does not match its allocation breakdown.`,
      );
    }
  }

  return {
    allocationReversals: [...allocationReversals],
    totalsByPaymentId: reversalTotalsByPaymentId,
  };
}

function getCentsByCharge(
  allocations: readonly QueryDocumentSnapshot[],
  allocationReversals: readonly QueryDocumentSnapshot[],
): Map<string, number> {
  const amounts = new Map<string, number>();
  const allocationsById = new Map<string, {
    familyId: string;
    paymentId: string;
    chargeId: string;
    amountCents: number;
  }>();
  for (const allocation of allocations) {
    const data = allocation.data();
    const familyId = requireNonEmptyString(data.familyId, 'allocation.familyId');
    const paymentId = requireNonEmptyString(data.paymentId, 'allocation.paymentId');
    const chargeId = requireNonEmptyString(data.chargeId, 'allocation.chargeId');
    const amountCents = readSafeCents(data, 'amountCents');
    if (amountCents === 0) {
      throw new HttpsError('failed-precondition', 'Allocation amounts must be positive.');
    }
    allocationsById.set(allocation.id, { familyId, paymentId, chargeId, amountCents });
    const total = (amounts.get(chargeId) ?? 0) + amountCents;
    if (!Number.isSafeInteger(total)) {
      throw new HttpsError('failed-precondition', `Charge ${chargeId} allocations overflow.`);
    }
    amounts.set(chargeId, total);
  }
  const reversedByAllocation = new Map<string, number>();
  for (const reversal of allocationReversals) {
    const data = reversal.data();
    const originalAllocationId = requireNonEmptyString(
      data.paymentAllocationId,
      'allocation reversal.paymentAllocationId',
    );
    const chargeId = requireNonEmptyString(data.chargeId, 'allocation reversal.chargeId');
    const amountCents = readSafeCents(data, 'amountCents');
    const originalAllocation = allocationsById.get(originalAllocationId);
    if (
      amountCents === 0
      || !originalAllocation
      || originalAllocation.familyId !== data.familyId
      || originalAllocation.paymentId !== data.paymentId
      || originalAllocation.chargeId !== chargeId
    ) {
      throw new HttpsError('failed-precondition', 'Allocation reversal does not match its source allocation.');
    }
    const totalForAllocation = (reversedByAllocation.get(originalAllocationId) ?? 0) + amountCents;
    if (!Number.isSafeInteger(totalForAllocation)) {
      throw new HttpsError('failed-precondition', 'Allocation reversals exceed the source allocation.');
    }
    reversedByAllocation.set(originalAllocationId, totalForAllocation);
    const totalForCharge = (amounts.get(chargeId) ?? 0) - amountCents;
    if (!Number.isSafeInteger(totalForCharge)) {
      throw new HttpsError('failed-precondition', `Charge ${chargeId} allocation total is invalid.`);
    }
    amounts.set(chargeId, totalForCharge);
  }
  for (const [allocationId, reversedAmountCents] of reversedByAllocation) {
    const allocation = allocationsById.get(allocationId);
    if (!allocation || reversedAmountCents > allocation.amountCents) {
      throw new HttpsError('failed-precondition', 'Allocation reversals exceed the source allocation.');
    }
  }
  return amounts;
}

function validateChargeBalances(
  charges: readonly QueryDocumentSnapshot[],
  paidByCharge: ReadonlyMap<string, number>,
): Map<string, number> {
  const paidAmounts = new Map<string, number>();
  const knownChargeIds = new Set(charges.map((charge) => charge.id));
  for (const chargeId of paidByCharge.keys()) {
    if (!knownChargeIds.has(chargeId)) {
      throw new HttpsError('failed-precondition', `Allocation references missing charge ${chargeId}.`);
    }
  }
  for (const chargeSnapshot of charges) {
    const charge = chargeSnapshot.data();
    const chargeId = chargeSnapshot.id;
    const amountCents = readSafeCents(charge, 'amountCents');
    const paidAmountCents = paidByCharge.get(chargeId) ?? 0;
    assertChargeStatusMatchesBalance(chargeId, amountCents, paidAmountCents, charge.status);
    paidAmounts.set(chargeId, paidAmountCents);
  }
  return paidAmounts;
}

function validatePaymentReversalStates(
  states: ReadonlyMap<string, DocumentSnapshot>,
  totalsByPaymentId: ReadonlyMap<string, number>,
): void {
  for (const [paymentId, stateSnapshot] of states) {
    if (!stateSnapshot.exists) continue;
    const state = stateSnapshot.data() ?? {};
    const totalReversedAmountCents = readSafeCents(state, 'totalReversedAmountCents');
    if (
      state.id !== paymentId
      || state.paymentId !== paymentId
      || !(state.updatedAt instanceof Timestamp)
      || typeof state.updatedBy !== 'string'
      || state.updatedBy.trim().length === 0
      || totalReversedAmountCents !== (totalsByPaymentId.get(paymentId) ?? 0)
    ) {
      throw new HttpsError(
        'failed-precondition',
        'Payment reversal state does not match its reversal records.',
      );
    }
  }
}

export async function loadAndValidateFamilyLedger(
  transaction: Transaction,
  db: Firestore,
  familyId: string,
  options: FamilyLedgerLoadOptions = {},
): Promise<FamilyLedgerState> {
  const chargesQuery = db.collection('charges').where('familyId', '==', familyId);
  const paymentsQuery = db.collection('payments').where('familyId', '==', familyId);
  const allocationsQuery = db.collection('paymentAllocations').where('familyId', '==', familyId);
  const paymentReversalsQuery = db.collection('paymentReversals').where('familyId', '==', familyId);
  const allocationReversalsQuery = db.collection('paymentAllocationReversals')
    .where('familyId', '==', familyId);
  const paymentId = options.paymentId;

  const [
    chargeSnapshot,
    paymentSnapshot,
    allocationSnapshot,
    paymentReversalSnapshot,
    allocationReversalSnapshot,
    allocationsByPaymentSnapshot,
    paymentReversalsByPaymentSnapshot,
    allocationReversalsByPaymentSnapshot,
    familyLedgerStateSnapshot,
  ] = await Promise.all([
    transaction.get(chargesQuery),
    transaction.get(paymentsQuery),
    transaction.get(allocationsQuery),
    transaction.get(paymentReversalsQuery),
    transaction.get(allocationReversalsQuery),
    paymentId
      ? transaction.get(db.collection('paymentAllocations').where('paymentId', '==', paymentId))
      : Promise.resolve({ docs: [] }),
    paymentId
      ? transaction.get(db.collection('paymentReversals').where('paymentId', '==', paymentId))
      : Promise.resolve({ docs: [] }),
    paymentId
      ? transaction.get(db.collection('paymentAllocationReversals').where('paymentId', '==', paymentId))
      : Promise.resolve({ docs: [] }),
    readFamilyLedgerState(transaction, db, familyId),
  ]);
  validateFamilyLedgerState(familyLedgerStateSnapshot, familyId);

  const charges = chargeSnapshot.docs;
  const payments = paymentSnapshot.docs;
  const allocations = mergeSnapshots(allocationSnapshot.docs, allocationsByPaymentSnapshot.docs);
  const paymentReversals = mergeSnapshots(
    paymentReversalSnapshot.docs,
    paymentReversalsByPaymentSnapshot.docs,
  );
  const allocationReversals = mergeSnapshots(
    allocationReversalSnapshot.docs,
    allocationReversalsByPaymentSnapshot.docs,
  );
  const chargesById = new Map(charges.map((charge) => [charge.id, charge]));
  const paymentsById = new Map(payments.map((payment) => [payment.id, payment]));

  const paymentIds = new Set(payments.map((payment) => payment.id));
  for (const reversal of paymentReversals) {
    paymentIds.add(requireNonEmptyString(reversal.data().paymentId, 'paymentReversal.paymentId'));
  }
  if (paymentId) paymentIds.add(paymentId);
  const paymentReversalStates = new Map<string, DocumentSnapshot>(
    await Promise.all([...paymentIds].map(async (id) => {
      const stateSnapshot = await transaction.get(
        db.collection('paymentReversalStates').doc(id),
      );
      return [id, stateSnapshot] as const;
    })),
  );

  const confirmedAllocations = getConfirmedFamilyAllocations(
    allocations,
    payments,
    charges,
    familyId,
  );
  const validatedReversals = validateFamilyAllocationReversals(
    confirmedAllocations,
    allocationReversals,
    paymentReversals,
    payments,
    familyId,
  );
  validatePaymentReversalStates(
    paymentReversalStates,
    validatedReversals.totalsByPaymentId,
  );

  const paidByCharge = getCentsByCharge(
    confirmedAllocations,
    validatedReversals.allocationReversals,
  );
  const paidAmounts = validateChargeBalances(charges, paidByCharge);

  return {
    charges,
    payments,
    allocations,
    allocationsByPayment: allocationsByPaymentSnapshot.docs,
    paymentReversals: paymentReversalSnapshot.docs,
    paymentReversalsByPayment: paymentReversalsByPaymentSnapshot.docs,
    allocationReversals: allocationReversalSnapshot.docs,
    allocationReversalsByPayment: allocationReversalsByPaymentSnapshot.docs,
    paymentReversalStates,
    familyLedgerStateSnapshot,
    confirmedAllocations,
    confirmedAllocationReversals: validatedReversals.allocationReversals,
    paidByCharge,
    paidAmounts,
    chargesById,
    paymentsById,
  };
}

// Movements planned in the current transaction but not yet stored.
export interface PendingCreditMovements {
  paymentReversal: {
    id: string;
    paymentId: string;
    amountCents: number;
    unallocatedAmountCents: number;
  };
  allocationReversals: ReadonlyArray<{
    id: string;
    paymentId: string;
    paymentAllocationId: string;
    amountCents: number;
  }>;
}

export function calculateFamilyCreditFromLedger(
  ledger: FamilyLedgerState,
  familyId: string,
  pending?: PendingCreditMovements,
): FamilyCredit {
  return calculateFamilyCredit({
    familyId,
    payments: ledger.payments.map((snapshot) => {
      const data = snapshot.data();
      if (data.status === 'confirmed' && data.currency !== SUPPORTED_CURRENCY) {
        throw new HttpsError('failed-precondition', `Payment ${snapshot.id} has an unsupported currency.`);
      }
      return {
        id: snapshot.id,
        familyId: data.familyId as string,
        amountCents: data.amountCents as number,
        status: data.status as CreditPaymentStatus,
      };
    }),
    allocations: ledger.confirmedAllocations.map((snapshot) => {
      const data = snapshot.data();
      return {
        id: snapshot.id,
        familyId: data.familyId as string,
        paymentId: data.paymentId as string,
        amountCents: data.amountCents as number,
      };
    }),
    paymentReversals: mergeSnapshots(
      ledger.paymentReversals,
      ledger.paymentReversalsByPayment,
    ).map((snapshot) => {
      const data = snapshot.data();
      return {
        id: snapshot.id,
        familyId: data.familyId as string,
        paymentId: data.paymentId as string,
        amountCents: data.amountCents as number,
        unallocatedAmountCents: data.unallocatedAmountCents as number,
      };
    }).concat(pending ? [{ ...pending.paymentReversal, familyId }] : []),
    allocationReversals: ledger.confirmedAllocationReversals.map((snapshot) => {
      const data = snapshot.data();
      return {
        id: snapshot.id,
        familyId: data.familyId as string,
        paymentId: data.paymentId as string,
        paymentAllocationId: data.paymentAllocationId as string,
        paymentReversalId: data.paymentReversalId as string,
        amountCents: data.amountCents as number,
      };
    }).concat((pending?.allocationReversals ?? []).map((reversal) => ({
      ...reversal,
      familyId,
      paymentReversalId: pending!.paymentReversal.id,
    }))),
  });
}
