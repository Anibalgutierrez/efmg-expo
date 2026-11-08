import type {
  FeeScheduleDefinition,
  FeeScheduleSnapshot,
} from '../types/fee-schedule.types';
import type { Timestamp } from 'firebase/firestore';

export interface FamilyFeeCalculation {
  amountCents: number;
  schedule: FeeScheduleSnapshot;
}

function assertValidSchedule(schedule: FeeScheduleDefinition): void {
  if (!schedule.id.trim()) {
    throw new Error('Fee schedule id must not be empty.');
  }
  if (schedule.currency !== 'ARS') {
    throw new Error('Only ARS fee schedules are supported.');
  }

  const amounts = [
    schedule.oneStudentAmountCents,
    schedule.twoStudentsAmountCents,
    schedule.threeStudentsAmountCents,
    schedule.additionalStudentAmountCents,
  ];
  if (amounts.some((amount) => !Number.isSafeInteger(amount) || amount < 0)) {
    throw new Error('Fee schedule amounts must be non-negative safe integers in cents.');
  }
}

export function calculateFamilyFee(
  activeStudentCount: number,
  schedules: readonly FeeScheduleDefinition[],
  effectiveAt: Timestamp,
): FamilyFeeCalculation {
  if (!Number.isSafeInteger(activeStudentCount) || activeStudentCount < 0) {
    throw new Error('Active student count must be a non-negative integer.');
  }

  const effectiveAtMillis = effectiveAt.toMillis();
  const applicableSchedules = schedules.filter((schedule) => {
    assertValidSchedule(schedule);
    return schedule.effectiveFrom.toMillis() <= effectiveAtMillis;
  });

  const schedule = applicableSchedules.reduce<FeeScheduleDefinition | null>(
    (latest, candidate) => (
      latest === null
        || candidate.effectiveFrom.toMillis() > latest.effectiveFrom.toMillis()
        ? candidate
        : latest
    ),
    null,
  );

  if (!schedule) {
    throw new Error('No fee schedule is effective for the requested date.');
  }

  let amountCents = 0;
  if (activeStudentCount === 1) {
    amountCents = schedule.oneStudentAmountCents;
  } else if (activeStudentCount === 2) {
    amountCents = schedule.twoStudentsAmountCents;
  } else if (activeStudentCount === 3) {
    amountCents = schedule.threeStudentsAmountCents;
  } else if (activeStudentCount > 3) {
    amountCents = schedule.threeStudentsAmountCents
      + ((activeStudentCount - 3) * schedule.additionalStudentAmountCents);
  }

  return {
    amountCents,
    schedule: {
      id: schedule.id,
      effectiveFrom: schedule.effectiveFrom,
      currency: schedule.currency,
      oneStudentAmountCents: schedule.oneStudentAmountCents,
      twoStudentsAmountCents: schedule.twoStudentsAmountCents,
      threeStudentsAmountCents: schedule.threeStudentsAmountCents,
      additionalStudentAmountCents: schedule.additionalStudentAmountCents,
    },
  };
}
