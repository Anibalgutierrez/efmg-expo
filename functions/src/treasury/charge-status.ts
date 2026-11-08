import { HttpsError } from 'firebase-functions/v2/https';

export type ChargeStatus = 'open' | 'partially_paid' | 'paid' | 'void';
export type PayableChargeStatus = Exclude<ChargeStatus, 'void'>;

const CHARGE_STATUSES: readonly string[] = ['open', 'partially_paid', 'paid', 'void'];

export function chargeStatusForBalance(
  amountCents: number,
  paidAmountCents: number,
): PayableChargeStatus {
  if (paidAmountCents === 0) return 'open';
  if (paidAmountCents === amountCents) return 'paid';
  return 'partially_paid';
}

// Single source of truth for the charge amount / net allocations / status consistency rules.
export function assertChargeStatusMatchesBalance(
  chargeId: string,
  amountCents: unknown,
  paidAmountCents: unknown,
  status: unknown,
): void {
  if (
    typeof amountCents !== 'number'
    || typeof paidAmountCents !== 'number'
    || !Number.isSafeInteger(amountCents)
    || !Number.isSafeInteger(paidAmountCents)
    || amountCents <= 0
    || paidAmountCents < 0
    || paidAmountCents > amountCents
    || typeof status !== 'string'
    || !CHARGE_STATUSES.includes(status)
  ) {
    throw new HttpsError('failed-precondition', `Charge ${chargeId} has inconsistent ledger data.`);
  }

  if (status === 'void') {
    if (paidAmountCents !== 0) {
      throw new HttpsError('failed-precondition', `Voided charge ${chargeId} has allocations.`);
    }
  } else if (status !== chargeStatusForBalance(amountCents, paidAmountCents)) {
    throw new HttpsError('failed-precondition', `Charge ${chargeId} status does not match its ledger.`);
  }
}
