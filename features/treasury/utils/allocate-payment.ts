import type { Timestamp } from 'firebase/firestore';
import type { FamilyCharge, ChargeStatus } from '../types/charge.types';
import type { PaymentAllocation } from '../types/payment-allocation.types';
import type { CurrencyCode } from '../types/fee-schedule.types';

type ChargeBalance = Pick<
  FamilyCharge,
  'id' | 'dueAt' | 'status' | 'amountCents' | 'currency'
> & {
  paidAmountCents: number;
};

type CalculatedAllocation = Pick<PaymentAllocation, 'chargeId' | 'amountCents'>;

const SUPPORTED_CURRENCIES: readonly CurrencyCode[] = ['ARS'];
const VALID_STATUSES: readonly ChargeStatus[] = ['open', 'partially_paid', 'paid', 'void'];

export interface PaymentAllocationResult {
  allocations: CalculatedAllocation[];
  unallocatedAmountCents: number;
}

const ALLOCATABLE_STATUSES: readonly ChargeStatus[] = ['open', 'partially_paid'];

function isValidAmount(amountCents: number): boolean {
  return Number.isSafeInteger(amountCents) && amountCents >= 0;
}

function getTimestampMillis(timestamp: Timestamp, chargeId: string): number {
  if (!timestamp || typeof timestamp.toMillis !== 'function') {
    throw new Error(`Charge ${chargeId} has an invalid due date.`);
  }
  const millis = timestamp.toMillis();
  if (!Number.isFinite(millis)) {
    throw new Error(`Charge ${chargeId} has an invalid due date.`);
  }
  return millis;
}

function validateCharge(charge: ChargeBalance): number {
  if (!charge.id.trim()) {
    throw new Error('Charge id must not be empty.');
  }
  if (!SUPPORTED_CURRENCIES.includes(charge.currency)) {
    throw new Error(`Charge ${charge.id} must use ARS.`);
  }
  if (!isValidAmount(charge.amountCents) || charge.amountCents === 0) {
    throw new Error(`Charge ${charge.id} must have a positive safe-integer amount in cents.`);
  }
  if (!isValidAmount(charge.paidAmountCents) || charge.paidAmountCents > charge.amountCents) {
    throw new Error(`Charge ${charge.id} has an invalid paid amount.`);
  }
  if (!VALID_STATUSES.includes(charge.status)) {
    throw new Error(`Charge ${charge.id} has an invalid status.`);
  }

  const statusIsConsistent = (
    (charge.status === 'open' && charge.paidAmountCents === 0)
    || (
      charge.status === 'partially_paid'
      && charge.paidAmountCents > 0
      && charge.paidAmountCents < charge.amountCents
    )
    || (charge.status === 'paid' && charge.paidAmountCents === charge.amountCents)
    || charge.status === 'void'
  );
  if (!statusIsConsistent) {
    throw new Error(`Charge ${charge.id} has a status inconsistent with its paid amount.`);
  }

  return getTimestampMillis(charge.dueAt, charge.id);
}

export function allocatePaymentToCharges(
  paymentAmountCents: number,
  charges: readonly ChargeBalance[],
): PaymentAllocationResult {
  if (!isValidAmount(paymentAmountCents)) {
    throw new Error('Payment amount must be a non-negative safe integer in cents.');
  }

  const datedCharges = charges.map((charge) => ({
    charge,
    dueAtMillis: validateCharge(charge),
  }));
  const chargeIds = new Set<string>();
  for (const { charge } of datedCharges) {
    if (chargeIds.has(charge.id)) {
      throw new Error(`Duplicate charge id: ${charge.id}.`);
    }
    chargeIds.add(charge.id);
  }

  const eligibleCharges = datedCharges
    .filter(({ charge }) => ALLOCATABLE_STATUSES.includes(charge.status))
    .sort((left, right) => (
      left.dueAtMillis - right.dueAtMillis
      || (left.charge.id < right.charge.id ? -1 : left.charge.id > right.charge.id ? 1 : 0)
    ));

  let remainingAmountCents = paymentAmountCents;
  const allocations: CalculatedAllocation[] = [];
  for (const { charge } of eligibleCharges) {
    if (remainingAmountCents === 0) {
      break;
    }

    const balanceCents = charge.amountCents - charge.paidAmountCents;
    const amountCents = Math.min(balanceCents, remainingAmountCents);
    if (amountCents > 0) {
      allocations.push({ chargeId: charge.id, amountCents });
      remainingAmountCents -= amountCents;
    }
  }

  return {
    allocations,
    unallocatedAmountCents: remainingAmountCents,
  };
}
