import type { ChargeStatus } from '../types/charge.types';
import type { PaymentStatus } from '../types/payment.types';

const CHARGE_STATUSES: readonly ChargeStatus[] = [
  'open',
  'partially_paid',
  'paid',
  'void',
];
const PAYMENT_STATUSES: readonly PaymentStatus[] = [
  'pending',
  'confirmed',
  'rejected',
  'cancelled',
];

const PAYMENT_TRANSITIONS: Readonly<Record<PaymentStatus, readonly PaymentStatus[]>> = {
  pending: ['confirmed', 'rejected', 'cancelled'],
  confirmed: [],
  rejected: [],
  cancelled: [],
};

export function isChargeStatus(value: string): value is ChargeStatus {
  return CHARGE_STATUSES.some((status) => status === value);
}

export function isPaymentStatus(value: string): value is PaymentStatus {
  return PAYMENT_STATUSES.some((status) => status === value);
}

export function isPaymentOrigin(value: string): value is 'mercado_pago' | 'manual' {
  return value === 'mercado_pago' || value === 'manual';
}

export function canTransitionPaymentStatus(
  currentStatus: string,
  nextStatus: string,
): boolean {
  if (!isPaymentStatus(currentStatus) || !isPaymentStatus(nextStatus)) {
    return false;
  }
  return PAYMENT_TRANSITIONS[currentStatus].includes(nextStatus);
}
