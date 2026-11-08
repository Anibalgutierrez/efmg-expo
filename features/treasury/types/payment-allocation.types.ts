import type { Timestamp } from 'firebase/firestore';

export interface PaymentAllocation {
  readonly id: string;
  readonly familyId: string;
  readonly paymentId: string;
  readonly chargeId: string;
  readonly amountCents: number;
  readonly createdAt: Timestamp;
  readonly createdBy: string;
}

export interface PaymentAllocationReversal {
  readonly id: string;
  readonly familyId: string;
  readonly paymentId: string;
  readonly paymentAllocationId: string;
  readonly paymentReversalId: string;
  readonly chargeId: string;
  readonly amountCents: number;
  readonly createdAt: Timestamp;
  readonly createdBy: string;
}
