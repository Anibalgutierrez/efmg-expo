import { compareReversibleCreditAllocationsLifo } from './credit-domain';

export interface ReversibleAllocation {
  id: string;
  chargeId: string;
  dueAtMillis: number;
  amountCents: number;
  remainingAmountCents: number;
  ledgerRevision?: number;
}

export interface PlannedAllocationReversal {
  paymentAllocationId: string;
  chargeId: string;
  amountCents: number;
}

export interface PaymentReversalPlan {
  allocationReversals: PlannedAllocationReversal[];
  unallocatedAmountCents: number;
}

export interface PaymentReversalRequestIdentity {
  paymentId: string;
  amountCents: number;
  idempotencyKey: string;
  reason: string;
}

function isPositiveSafeInteger(value: number): boolean {
  return Number.isSafeInteger(value) && value > 0;
}

function isNonNegativeSafeInteger(value: number): boolean {
  return Number.isSafeInteger(value) && value >= 0;
}

export function isSamePaymentReversalRequest(
  existing: unknown,
  requested: PaymentReversalRequestIdentity,
): boolean {
  if (!existing || typeof existing !== 'object') {
    return false;
  }
  const record = existing as Record<string, unknown>;
  return record.paymentId === requested.paymentId
    && record.amountCents === requested.amountCents
    && record.idempotencyKey === requested.idempotencyKey
    && record.reason === requested.reason;
}

export function ensureSinglePrimaryPayer<T extends { guardianId: string; isPrimaryPayer?: boolean }>(
  links: readonly T[],
  selectedGuardianId: string | null,
): Array<T & { isPrimaryPayer: boolean }> {
  if (selectedGuardianId !== null && !links.some((link) => link.guardianId === selectedGuardianId)) {
    throw new Error('Selected primary payer must belong to the family.');
  }

  return links.map((link) => ({
    ...link,
    isPrimaryPayer: selectedGuardianId === null ? false : link.guardianId === selectedGuardianId,
  }));
}

export function calculateNextReversedAmountCents(
  paymentAmountCents: number,
  previouslyReversedAmountCents: number,
  requestedAmountCents: number,
): number {
  if (!isPositiveSafeInteger(paymentAmountCents)) {
    throw new Error('Payment amount must be a positive safe integer in cents.');
  }
  if (!isNonNegativeSafeInteger(previouslyReversedAmountCents)) {
    throw new Error('Previously reversed amount must be a non-negative safe integer.');
  }
  if (!isPositiveSafeInteger(requestedAmountCents)) {
    throw new Error('Reversal amount must be a positive safe integer in cents.');
  }
  if (
    previouslyReversedAmountCents > paymentAmountCents
    || requestedAmountCents > paymentAmountCents - previouslyReversedAmountCents
  ) {
    throw new Error('Cumulative reversals cannot exceed the confirmed payment.');
  }
  return previouslyReversedAmountCents + requestedAmountCents;
}

export function planPaymentReversal(
  requestedAmountCents: number,
  paymentAmountCents: number,
  previouslyReversedAmountCents: number,
  remainingUnallocatedAmountCents: number,
  allocations: readonly ReversibleAllocation[],
): PaymentReversalPlan {
  if (!isPositiveSafeInteger(requestedAmountCents)) {
    throw new Error('Reversal amount must be a positive safe integer in cents.');
  }
  if (!isPositiveSafeInteger(paymentAmountCents)) {
    throw new Error('Payment amount must be a positive safe integer in cents.');
  }
  if (
    !isNonNegativeSafeInteger(previouslyReversedAmountCents)
    || previouslyReversedAmountCents > paymentAmountCents
  ) {
    throw new Error('Previously reversed amount exceeds the confirmed payment.');
  }
  if (
    !isNonNegativeSafeInteger(remainingUnallocatedAmountCents)
    || remainingUnallocatedAmountCents > paymentAmountCents - previouslyReversedAmountCents
  ) {
    throw new Error('Remaining unallocated amount is inconsistent with the payment.');
  }
  calculateNextReversedAmountCents(
    paymentAmountCents,
    previouslyReversedAmountCents,
    requestedAmountCents,
  );

  const allocationIds = new Set<string>();
  let remainingAllocatedAmountCents = 0;
  for (const allocation of allocations) {
    if (
      !allocation.id.trim()
      || !allocation.chargeId.trim()
      || allocationIds.has(allocation.id)
      || !Number.isFinite(allocation.dueAtMillis)
      || !isPositiveSafeInteger(allocation.amountCents)
      || !isNonNegativeSafeInteger(allocation.remainingAmountCents)
      || allocation.remainingAmountCents > allocation.amountCents
      || (
        allocation.ledgerRevision !== undefined
        && !isNonNegativeSafeInteger(allocation.ledgerRevision)
      )
    ) {
      throw new Error('Payment allocation data is invalid.');
    }
    allocationIds.add(allocation.id);
    remainingAllocatedAmountCents += allocation.remainingAmountCents;
  }
  if (
    !Number.isSafeInteger(remainingAllocatedAmountCents)
    || remainingAllocatedAmountCents + remainingUnallocatedAmountCents
      !== paymentAmountCents - previouslyReversedAmountCents
  ) {
    throw new Error('Remaining payment balance does not match its allocation records.');
  }

  const orderedAllocations = [...allocations].sort(compareReversibleCreditAllocationsLifo);

  let remainingToReverse = requestedAmountCents;
  const allocationReversals: PlannedAllocationReversal[] = [];
  for (const allocation of orderedAllocations) {
    if (remainingToReverse === 0) {
      break;
    }

    const amountCents = Math.min(
      allocation.remainingAmountCents,
      remainingToReverse,
    );
    if (amountCents > 0) {
      allocationReversals.push({
        paymentAllocationId: allocation.id,
        chargeId: allocation.chargeId,
        amountCents,
      });
      remainingToReverse -= amountCents;
    }
  }

  if (remainingToReverse > remainingUnallocatedAmountCents) {
    throw new Error('Reversal exceeds the remaining allocated and unallocated payment balance.');
  }

  return {
    allocationReversals,
    unallocatedAmountCents: remainingToReverse,
  };
}
