export type CreditPaymentStatus = 'pending' | 'confirmed' | 'rejected' | 'cancelled';

export interface CreditLedgerPayment {
  id: string;
  familyId: string;
  amountCents: number;
  status: CreditPaymentStatus;
}

export interface CreditLedgerAllocation {
  id: string;
  familyId: string;
  paymentId: string;
  amountCents: number;
}

export interface CreditLedgerPaymentReversal {
  id: string;
  familyId: string;
  paymentId: string;
  amountCents: number;
  unallocatedAmountCents: number;
}

export interface CreditLedgerAllocationReversal {
  id: string;
  familyId: string;
  paymentId: string;
  paymentAllocationId: string;
  paymentReversalId: string;
  amountCents: number;
}

export interface FamilyCreditLedger {
  familyId: string;
  payments: readonly CreditLedgerPayment[];
  allocations: readonly CreditLedgerAllocation[];
  paymentReversals: readonly CreditLedgerPaymentReversal[];
  allocationReversals: readonly CreditLedgerAllocationReversal[];
}

export interface PaymentCredit {
  paymentId: string;
  status: CreditPaymentStatus;
  confirmedAmountCents: number;
  allocatedAmountCents: number;
  allocationReversedAmountCents: number;
  netAllocatedAmountCents: number;
  reversedAmountCents: number;
  availableCreditCents: number;
}

/**
 * Credit is money received and confirmed that is neither reversed nor applied
 * to charges. It is always derived from ledger movements, never stored.
 */
export interface FamilyCredit {
  familyId: string;
  currency: 'ARS';
  totalAvailableCreditCents: number;
  payments: PaymentCredit[];
}

const PAYMENT_STATUSES: readonly string[] = ['pending', 'confirmed', 'rejected', 'cancelled'];

function requireIdentifier(value: unknown, label: string): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new Error(`${label} must be a non-empty string.`);
  }
  return value;
}

function requireCents(value: unknown, label: string, allowZero: boolean): number {
  if (
    typeof value !== 'number'
    || !Number.isSafeInteger(value)
    || value < 0
    || (!allowZero && value === 0)
  ) {
    throw new Error(
      `${label} must be a ${allowZero ? 'non-negative' : 'positive'} safe integer in cents.`,
    );
  }
  return value;
}

function addSafe(current: number, increment: number, label: string): number {
  const total = current + increment;
  if (!Number.isSafeInteger(total)) {
    throw new Error(`${label} exceeds the safe integer range.`);
  }
  return total;
}

function addToTotal(totals: Map<string, number>, key: string, amount: number, label: string): number {
  const total = addSafe(totals.get(key) ?? 0, amount, label);
  totals.set(key, total);
  return total;
}

function indexUnique<T extends { id: string; familyId: string }>(
  records: readonly T[],
  familyId: string,
  label: string,
): Map<string, T> {
  const index = new Map<string, T>();
  for (const record of records) {
    requireIdentifier(record.id, `${label} id`);
    if (index.has(record.id)) {
      throw new Error(`${label} ${record.id} is duplicated.`);
    }
    if (record.familyId !== familyId) {
      throw new Error(`${label} ${record.id} does not belong to family ${familyId}.`);
    }
    index.set(record.id, record);
  }
  return index;
}

/**
 * Available credit per payment = confirmed amount
 *   - net allocated (allocations - allocation reversals)
 *   - total reversed (allocated portions plus unallocated portions).
 * Reversed allocations are counted once, as part of the payment reversal, so
 * reversed money is never returned to credit.
 */
export function calculateFamilyCredit(ledger: FamilyCreditLedger): FamilyCredit {
  const familyId = requireIdentifier(ledger.familyId, 'Family id');
  const paymentsById = indexUnique(ledger.payments, familyId, 'Payment');
  const allocationsById = indexUnique(ledger.allocations, familyId, 'Allocation');
  const reversalsById = indexUnique(ledger.paymentReversals, familyId, 'Payment reversal');
  indexUnique(ledger.allocationReversals, familyId, 'Allocation reversal');

  for (const payment of paymentsById.values()) {
    if (!PAYMENT_STATUSES.includes(payment.status)) {
      throw new Error(`Payment ${payment.id} has an unsupported status.`);
    }
    if (payment.status === 'confirmed') {
      requireCents(payment.amountCents, `Payment ${payment.id} amount`, false);
    }
  }

  const allocatedByPayment = new Map<string, number>();
  for (const allocation of allocationsById.values()) {
    const payment = paymentsById.get(allocation.paymentId);
    if (!payment || payment.status !== 'confirmed') {
      throw new Error(`Allocation ${allocation.id} references a missing or unconfirmed payment.`);
    }
    const amountCents = requireCents(allocation.amountCents, `Allocation ${allocation.id} amount`, false);
    addToTotal(allocatedByPayment, payment.id, amountCents, `Payment ${payment.id} allocations`);
  }

  const reversedByPayment = new Map<string, number>();
  for (const reversal of reversalsById.values()) {
    const payment = paymentsById.get(reversal.paymentId);
    if (!payment || payment.status !== 'confirmed') {
      throw new Error(`Payment reversal ${reversal.id} references a missing or unconfirmed payment.`);
    }
    const amountCents = requireCents(reversal.amountCents, `Payment reversal ${reversal.id} amount`, false);
    const unallocatedCents = requireCents(
      reversal.unallocatedAmountCents,
      `Payment reversal ${reversal.id} unallocated amount`,
      true,
    );
    if (unallocatedCents > amountCents) {
      throw new Error(`Payment reversal ${reversal.id} unallocated amount exceeds its total.`);
    }
    addToTotal(reversedByPayment, payment.id, amountCents, `Payment ${payment.id} reversals`);
  }

  const allocationReversedByPayment = new Map<string, number>();
  const allocationReversedByAllocation = new Map<string, number>();
  const allocatedPartByReversal = new Map<string, number>();
  for (const reversal of ledger.allocationReversals) {
    const allocation = allocationsById.get(reversal.paymentAllocationId);
    const paymentReversal = reversalsById.get(reversal.paymentReversalId);
    if (
      !allocation
      || !paymentReversal
      || allocation.paymentId !== reversal.paymentId
      || paymentReversal.paymentId !== reversal.paymentId
    ) {
      throw new Error(`Allocation reversal ${reversal.id} has invalid references.`);
    }
    const amountCents = requireCents(reversal.amountCents, `Allocation reversal ${reversal.id} amount`, false);
    const allocationTotal = addToTotal(
      allocationReversedByAllocation,
      allocation.id,
      amountCents,
      `Allocation ${allocation.id} reversals`,
    );
    if (allocationTotal > allocation.amountCents) {
      throw new Error(`Allocation ${allocation.id} reversals exceed its original amount.`);
    }
    addToTotal(
      allocationReversedByPayment,
      reversal.paymentId,
      amountCents,
      `Payment ${reversal.paymentId} allocation reversals`,
    );
    addToTotal(
      allocatedPartByReversal,
      paymentReversal.id,
      amountCents,
      `Payment reversal ${paymentReversal.id} allocated amount`,
    );
  }

  for (const reversal of reversalsById.values()) {
    const breakdown = addSafe(
      allocatedPartByReversal.get(reversal.id) ?? 0,
      reversal.unallocatedAmountCents,
      `Payment reversal ${reversal.id} breakdown`,
    );
    if (breakdown !== reversal.amountCents) {
      throw new Error(`Payment reversal ${reversal.id} does not match its allocation breakdown.`);
    }
  }

  const payments: PaymentCredit[] = [];
  let totalAvailableCreditCents = 0;
  for (const payment of [...paymentsById.values()].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))) {
    const confirmed = payment.status === 'confirmed';
    const confirmedAmountCents = confirmed ? payment.amountCents : 0;
    const allocatedAmountCents = allocatedByPayment.get(payment.id) ?? 0;
    const allocationReversedAmountCents = allocationReversedByPayment.get(payment.id) ?? 0;
    const reversedAmountCents = reversedByPayment.get(payment.id) ?? 0;
    const netAllocatedAmountCents = allocatedAmountCents - allocationReversedAmountCents;
    const availableCreditCents = confirmedAmountCents - reversedAmountCents - netAllocatedAmountCents;
    if (
      allocationReversedAmountCents > allocatedAmountCents
      || reversedAmountCents > confirmedAmountCents
      || !Number.isSafeInteger(availableCreditCents)
      || availableCreditCents < 0
    ) {
      throw new Error(`Payment ${payment.id} allocations and reversals exceed its confirmed amount.`);
    }
    totalAvailableCreditCents = addSafe(totalAvailableCreditCents, availableCreditCents, 'Family credit');
    payments.push({
      paymentId: payment.id,
      status: payment.status,
      confirmedAmountCents,
      allocatedAmountCents,
      allocationReversedAmountCents,
      netAllocatedAmountCents,
      reversedAmountCents,
      availableCreditCents,
    });
  }

  return { familyId, currency: 'ARS', totalAvailableCreditCents, payments };
}
