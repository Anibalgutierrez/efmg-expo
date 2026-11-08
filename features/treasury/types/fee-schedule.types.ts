import type { Timestamp } from 'firebase/firestore';

export type CurrencyCode = 'ARS';

export interface FamilyFeeRates {
  oneStudentAmountCents: number;
  twoStudentsAmountCents: number;
  threeStudentsAmountCents: number;
  additionalStudentAmountCents: number;
}

export interface FeeScheduleDefinition extends FamilyFeeRates {
  id: string;
  effectiveFrom: Timestamp;
  currency: CurrencyCode;
}

export interface FeeSchedule extends FeeScheduleDefinition {
  createdAt: Timestamp;
  createdBy: string;
}

export type FeeScheduleSnapshot = FeeScheduleDefinition;
