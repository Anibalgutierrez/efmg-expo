import type { Timestamp } from 'firebase/firestore';
import type { CurrencyCode } from './fee-schedule.types';

export type PaymentOrigin = 'mercado_pago' | 'manual';

export type PaymentStatus = 'pending' | 'confirmed' | 'rejected' | 'cancelled';

interface FamilyPaymentBase {
  readonly id: string;
  readonly familyId: string;
  readonly amountCents: number;
  readonly currency: CurrencyCode;
  readonly origin: PaymentOrigin;
  readonly idempotencyKey: string;
  readonly createdAt: Timestamp;
  readonly createdBy: string;
}

export interface PendingFamilyPayment extends FamilyPaymentBase {
  readonly status: 'pending';
  readonly operationId?: string;
}

export interface ConfirmedFamilyPayment extends FamilyPaymentBase {
  readonly status: 'confirmed';
  readonly operationId: string;
  readonly confirmedAt: Timestamp;
  readonly confirmedBy: string;
}

export interface RejectedFamilyPayment extends FamilyPaymentBase {
  readonly status: 'rejected';
}

export interface CancelledFamilyPayment extends FamilyPaymentBase {
  readonly status: 'cancelled';
}

export type FamilyPayment =
  | PendingFamilyPayment
  | ConfirmedFamilyPayment
  | RejectedFamilyPayment
  | CancelledFamilyPayment;

export interface PaymentReversal {
  readonly id: string;
  readonly familyId: string;
  readonly paymentId: string;
  readonly amountCents: number;
  readonly currency: CurrencyCode;
  readonly origin: PaymentOrigin;
  readonly operationId: string;
  readonly idempotencyKey: string;
  readonly unallocatedAmountCents: number;
  readonly reason: string;
  readonly createdAt: Timestamp;
  readonly createdBy: string;
}

export interface PaymentReversalState {
  readonly id: string;
  readonly paymentId: string;
  readonly totalReversedAmountCents: number;
  readonly updatedAt: Timestamp;
  readonly updatedBy: string;
}
