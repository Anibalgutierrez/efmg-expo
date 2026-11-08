import { createHash } from 'node:crypto';
import {
  compareMonthPeriods,
  isMonthPeriod,
  nextMonthPeriod,
  periodStartMillis,
} from './monthly-charges-domain';

export type CreditChargeStatus = 'open' | 'partially_paid' | 'paid' | 'void';

export interface CreditApplicationCharge {
  id: string;
  dueAtMillis: number;
  amountCents: number;
  paidAmountCents: number;
  status: CreditChargeStatus;
}

export interface PaymentWithCredit {
  id: string;
  confirmedAtMillis: number;
  availableCreditCents: number;
}

export interface PlannedCreditAllocation {
  paymentId: string;
  chargeId: string;
  amountCents: number;
}

export interface RemainingPaymentCredit {
  paymentId: string;
  availableCreditCents: number;
}

export interface CreditApplicationPlan {
  allocations: PlannedCreditAllocation[];
  remainingCreditByPayment: RemainingPaymentCredit[];
}

export interface ReversibleCreditAllocation {
  id: string;
  chargeId: string;
  dueAtMillis: number;
  ledgerRevision?: number;
}

export type ChargeGenerationDecision =
  | { status: 'already_resolved'; period: string }
  | { status: 'allowed'; period: string }
  | { status: 'blocked'; period: string; nextExpectedPeriod: string };

export interface ChargeGenerationCursorRequest {
  period: string;
  cursorPeriod: string | null;
  familyCreatedAtMillis: number;
  treasuryStartPeriod: string;
}

export const MAX_FIRESTORE_TRANSACTION_WRITES = 450;

export class FirestoreWriteLimitError extends Error {
  readonly code = 'resource-exhausted';

  constructor(
    readonly writeCount: number,
    readonly maximumWrites: number = MAX_FIRESTORE_TRANSACTION_WRITES,
  ) {
    super(
      `Firestore transaction requires ${writeCount} writes; `
      + `the safe limit is ${maximumWrites}.`,
    );
    this.name = 'FirestoreWriteLimitError';
  }
}

type FirestoreWriteCountRequest =
  | {
    operation: 'charge_generation' | 'payment';
    allocationCount: number;
    updatedChargeIds: readonly string[];
  }
  | {
    operation: 'reversal';
    allocationReversalCount: number;
    reapplicationCount: number;
    updatedChargeIds: readonly string[];
  };

function isPositiveSafeInteger(value: number): boolean {
  return Number.isSafeInteger(value) && value > 0;
}

function isNonNegativeSafeInteger(value: number): boolean {
  return Number.isSafeInteger(value) && value >= 0;
}

function requireIdentifier(value: string, label: string): void {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new Error(`${label} must be a non-empty string.`);
  }
}

function addSafeAmount(current: number, increment: number, label: string): number {
  const total = current + increment;
  if (!Number.isSafeInteger(total)) {
    throw new Error(`${label} exceeds the safe integer range.`);
  }
  return total;
}

function compareAscending(left: number, right: number): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function compareDescending(left: number, right: number): number {
  return left > right ? -1 : left < right ? 1 : 0;
}

function compareIdsAscending(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function validateCreditCharge(charge: CreditApplicationCharge): void {
  requireIdentifier(charge.id, 'Charge id');
  if (
    !Number.isFinite(charge.dueAtMillis)
    || !isPositiveSafeInteger(charge.amountCents)
    || !isNonNegativeSafeInteger(charge.paidAmountCents)
    || charge.paidAmountCents > charge.amountCents
    || !['open', 'partially_paid', 'paid', 'void'].includes(charge.status)
  ) {
    throw new Error(`Charge ${charge.id} has invalid credit application data.`);
  }

  const statusMatchesBalance = (
    (charge.status === 'open' && charge.paidAmountCents === 0)
    || (
      charge.status === 'partially_paid'
      && charge.paidAmountCents > 0
      && charge.paidAmountCents < charge.amountCents
    )
    || (charge.status === 'paid' && charge.paidAmountCents === charge.amountCents)
    || (charge.status === 'void' && charge.paidAmountCents === 0)
  );
  if (!statusMatchesBalance) {
    throw new Error(`Charge ${charge.id} status does not match its paid amount.`);
  }
}

function validatePaymentWithCredit(payment: PaymentWithCredit): void {
  requireIdentifier(payment.id, 'Payment id');
  if (
    !Number.isFinite(payment.confirmedAtMillis)
    || !isPositiveSafeInteger(payment.availableCreditCents)
  ) {
    throw new Error(`Payment ${payment.id} has invalid available credit data.`);
  }
}

export function planCreditApplication(
  openCharges: readonly CreditApplicationCharge[],
  paymentsWithCredit: readonly PaymentWithCredit[],
): CreditApplicationPlan {
  const chargeIds = new Set<string>();
  let totalPendingCents = 0;
  for (const charge of openCharges) {
    validateCreditCharge(charge);
    if (chargeIds.has(charge.id)) {
      throw new Error(`Duplicate charge id: ${charge.id}.`);
    }
    chargeIds.add(charge.id);
    if (charge.status === 'open' || charge.status === 'partially_paid') {
      totalPendingCents = addSafeAmount(
        totalPendingCents,
        charge.amountCents - charge.paidAmountCents,
        'Total pending charges',
      );
    }
  }

  const paymentIds = new Set<string>();
  let totalCreditCents = 0;
  for (const payment of paymentsWithCredit) {
    validatePaymentWithCredit(payment);
    if (paymentIds.has(payment.id)) {
      throw new Error(`Duplicate payment id: ${payment.id}.`);
    }
    paymentIds.add(payment.id);
    totalCreditCents = addSafeAmount(
      totalCreditCents,
      payment.availableCreditCents,
      'Total available payment credit',
    );
  }

  const orderedCharges = [...openCharges]
    .filter((charge) => charge.status === 'open' || charge.status === 'partially_paid')
    .sort((left, right) => (
      compareAscending(left.dueAtMillis, right.dueAtMillis)
      || compareIdsAscending(left.id, right.id)
    ));
  const orderedPayments = [...paymentsWithCredit].sort((left, right) => (
    compareAscending(left.confirmedAtMillis, right.confirmedAtMillis)
    || compareIdsAscending(left.id, right.id)
  ));
  const remainingByPayment = new Map(
    orderedPayments.map((payment) => [payment.id, payment.availableCreditCents]),
  );
  const allocations: PlannedCreditAllocation[] = [];

  for (const charge of orderedCharges) {
    let remainingChargeCents = charge.amountCents - charge.paidAmountCents;
    for (const payment of orderedPayments) {
      if (remainingChargeCents === 0) break;
      const availableCreditCents = remainingByPayment.get(payment.id) ?? 0;
      const amountCents = Math.min(remainingChargeCents, availableCreditCents);
      if (amountCents === 0) continue;

      allocations.push({
        paymentId: payment.id,
        chargeId: charge.id,
        amountCents,
      });
      remainingChargeCents -= amountCents;
      remainingByPayment.set(payment.id, availableCreditCents - amountCents);
    }
  }

  return {
    allocations,
    remainingCreditByPayment: orderedPayments.map((payment) => ({
      paymentId: payment.id,
      availableCreditCents: remainingByPayment.get(payment.id) ?? 0,
    })),
  };
}

export function creditAllocationId(
  triggerId: string,
  paymentId: string,
  chargeId: string,
): string {
  requireIdentifier(triggerId, 'Credit application trigger id');
  requireIdentifier(paymentId, 'Credit application payment id');
  requireIdentifier(chargeId, 'Credit application charge id');
  const tuple = JSON.stringify([triggerId, paymentId, chargeId]);
  const hash = createHash('sha256').update(tuple).digest('hex');
  return `credit_allocation_${hash}`;
}

// Historical allocations may lack source/triggerId/ledgerRevision; when present they must be coherent.
export function validateAllocationTraceability(
  data: { [key: string]: unknown },
  documentId: string,
): void {
  const { source, triggerId, ledgerRevision } = data;
  const fail = (message: string): never => {
    throw new Error(`Payment allocation ${documentId} ${message}`);
  };
  if (source === undefined) {
    if (triggerId !== undefined || ledgerRevision !== undefined) {
      fail('has traceability fields without a source.');
    }
    return;
  }
  if (source !== 'payment_time' && source !== 'credit_application') {
    fail('has an unknown source.');
  }
  if (triggerId !== undefined && (typeof triggerId !== 'string' || triggerId.trim() === '')) {
    fail('has an invalid triggerId.');
  }
  if (
    ledgerRevision !== undefined
    && (typeof ledgerRevision !== 'number' || !Number.isSafeInteger(ledgerRevision) || ledgerRevision < 1)
  ) {
    fail('has an invalid ledgerRevision.');
  }
  if (source === 'credit_application') {
    if (typeof triggerId !== 'string' || ledgerRevision === undefined) {
      fail('must include triggerId and ledgerRevision.');
    }
    if (documentId !== creditAllocationId(
      triggerId as string,
      data.paymentId as string,
      data.chargeId as string,
    )) {
      fail('does not match its deterministic credit allocation id.');
    }
  }
}

export function compareReversibleCreditAllocationsLifo(
  left: ReversibleCreditAllocation,
  right: ReversibleCreditAllocation,
): number {
  requireIdentifier(left.id, 'Payment allocation id');
  requireIdentifier(left.chargeId, 'Payment allocation charge id');
  requireIdentifier(right.id, 'Payment allocation id');
  requireIdentifier(right.chargeId, 'Payment allocation charge id');
  if (
    !Number.isFinite(left.dueAtMillis)
    || !Number.isFinite(right.dueAtMillis)
  ) {
    throw new Error('Payment allocation due dates must be finite.');
  }
  const leftRevision = left.ledgerRevision ?? 0;
  const rightRevision = right.ledgerRevision ?? 0;
  if (
    !isNonNegativeSafeInteger(leftRevision)
    || !isNonNegativeSafeInteger(rightRevision)
  ) {
    throw new Error('Payment allocation ledger revisions must be non-negative safe integers.');
  }

  return compareDescending(left.dueAtMillis, right.dueAtMillis)
    || compareIdsAscending(right.chargeId, left.chargeId)
    || compareDescending(leftRevision, rightRevision)
    || compareIdsAscending(right.id, left.id);
}

function previousMonthPeriod(period: string): string {
  const [year, month] = period.split('-').map(Number);
  const previousMonth = month === 1 ? 12 : month - 1;
  const previousYear = month === 1 ? year - 1 : year;
  return `${previousYear}-${String(previousMonth).padStart(2, '0')}`;
}

export function decideChargeGenerationPeriod(
  request: ChargeGenerationCursorRequest,
): ChargeGenerationDecision {
  const { period, cursorPeriod, familyCreatedAtMillis, treasuryStartPeriod } = request;
  if (!isMonthPeriod(period) || !isMonthPeriod(treasuryStartPeriod)) {
    throw new Error('Charge generation periods must use YYYY-MM format.');
  }
  if (cursorPeriod !== null && !isMonthPeriod(cursorPeriod)) {
    throw new Error('Charge generation cursor must use YYYY-MM format.');
  }
  if (!Number.isFinite(familyCreatedAtMillis)) {
    throw new Error('Family creation time must be finite.');
  }

  if (
    cursorPeriod !== null
    && compareMonthPeriods(cursorPeriod, period) >= 0
  ) {
    return { status: 'already_resolved', period };
  }
  if (compareMonthPeriods(period, treasuryStartPeriod) < 0) {
    return {
      status: 'blocked',
      period,
      nextExpectedPeriod: treasuryStartPeriod,
    };
  }
  if (cursorPeriod !== null) {
    const expectedPeriod = nextMonthPeriod(cursorPeriod);
    return period === expectedPeriod
      ? { status: 'allowed', period }
      : { status: 'blocked', period, nextExpectedPeriod: expectedPeriod };
  }
  if (period === treasuryStartPeriod) {
    return { status: 'allowed', period };
  }

  const firstPossiblePeriod = previousMonthPeriod(period);
  return familyCreatedAtMillis >= periodStartMillis(firstPossiblePeriod)
    ? { status: 'allowed', period }
    : {
      status: 'blocked',
      period,
      nextExpectedPeriod: treasuryStartPeriod,
    };
}

function validateWriteCount(value: number, label: string): number {
  if (!isNonNegativeSafeInteger(value)) {
    throw new Error(`${label} must be a non-negative safe integer.`);
  }
  return value;
}

function countDistinctChargeIds(chargeIds: readonly string[]): number {
  const distinct = new Set<string>();
  for (const chargeId of chargeIds) {
    requireIdentifier(chargeId, 'Updated charge id');
    distinct.add(chargeId);
  }
  return distinct.size;
}

export function calculateFirestoreWriteCount(
  request: FirestoreWriteCountRequest,
): number {
  const updatedChargeCount = countDistinctChargeIds(request.updatedChargeIds);
  let writeCount: number;

  if (request.operation === 'reversal') {
    const allocationReversalCount = validateWriteCount(
      request.allocationReversalCount,
      'Allocation reversal count',
    );
    const reapplicationCount = validateWriteCount(
      request.reapplicationCount,
      'Credit reapplication count',
    );
    writeCount = 3 + allocationReversalCount + reapplicationCount + updatedChargeCount;
  } else {
    const allocationCount = validateWriteCount(request.allocationCount, 'Allocation count');
    writeCount = 2 + allocationCount + updatedChargeCount;
  }

  if (!Number.isSafeInteger(writeCount)) {
    throw new Error('Firestore transaction write count exceeds the safe integer range.');
  }
  if (writeCount > MAX_FIRESTORE_TRANSACTION_WRITES) {
    throw new FirestoreWriteLimitError(writeCount);
  }
  return writeCount;
}
