import type { Timestamp } from 'firebase/firestore';
import type {
  CurrencyCode,
  FeeScheduleSnapshot,
} from './fee-schedule.types';

export type ChargeStatus = 'open' | 'partially_paid' | 'paid' | 'void';

export interface FamilyCharge {
  readonly id: string;
  readonly familyId: string;
  readonly period: string;
  readonly status: ChargeStatus;
  readonly amountCents: number;
  readonly currency: CurrencyCode;
  readonly feeSchedule: FeeScheduleSnapshot;
  readonly activeStudentIds: readonly string[];
  readonly activeStudentCount: number;
  readonly dueAt: Timestamp;
  readonly createdAt: Timestamp;
  readonly createdBy: string;
  readonly updatedAt?: Timestamp;
  readonly updatedBy?: string;
}
