import assert from 'node:assert/strict';
import { test } from 'node:test';

import { calculateFamilyFee } from '../features/treasury/utils/calculate-family-fee.ts';

const asTimestamp = (millis) => ({
  toMillis: () => millis,
});

const initialSchedule = {
  id: 'standard-2026',
  effectiveFrom: asTimestamp(Date.UTC(2026, 0, 1)),
  currency: 'ARS',
  oneStudentAmountCents: 800_000,
  twoStudentsAmountCents: 1_600_000,
  threeStudentsAmountCents: 2_000_000,
  additionalStudentAmountCents: 400_000,
};

const calculationDate = asTimestamp(Date.UTC(2026, 5, 1));

test('calculates the family fee for zero through six active students in ARS cents', () => {
  const expectedAmounts = [
    0,
    800_000,
    1_600_000,
    2_000_000,
    2_400_000,
    2_800_000,
    3_200_000,
  ];

  expectedAmounts.forEach((amountCents, activeStudentCount) => {
    assert.equal(
      calculateFamilyFee(activeStudentCount, [initialSchedule], calculationDate).amountCents,
      amountCents,
      `unexpected fee for ${activeStudentCount} active students`,
    );
  });
});

test('selects the fee schedule effective on the calculation date', () => {
  const futureSchedule = {
    ...initialSchedule,
    id: 'standard-2026-07',
    effectiveFrom: asTimestamp(Date.UTC(2026, 6, 1)),
    oneStudentAmountCents: 900_000,
    twoStudentsAmountCents: 1_800_000,
    threeStudentsAmountCents: 2_200_000,
    additionalStudentAmountCents: 500_000,
  };
  const schedules = [initialSchedule, futureSchedule];

  const beforeIncrease = calculateFamilyFee(
    4,
    schedules,
    asTimestamp(Date.UTC(2026, 6, 1) - 1),
  );
  const onIncreaseDate = calculateFamilyFee(
    4,
    schedules,
    asTimestamp(Date.UTC(2026, 6, 1)),
  );

  assert.equal(beforeIncrease.amountCents, 2_400_000);
  assert.equal(beforeIncrease.schedule.id, initialSchedule.id);
  assert.equal(onIncreaseDate.amountCents, 2_700_000);
  assert.equal(onIncreaseDate.schedule.id, futureSchedule.id);
});

test('rejects a calculation date before the first configured fee schedule', () => {
  assert.throws(
    () => calculateFamilyFee(
      1,
      [initialSchedule],
      asTimestamp(initialSchedule.effectiveFrom.toMillis() - 1),
    ),
    /No fee schedule is effective/,
  );
});

test('returns the selected tariff snapshot so later schedule changes do not alter a charge', () => {
  const originalCalculation = calculateFamilyFee(
    3,
    [initialSchedule],
    calculationDate,
  );
  const futureSchedule = {
    ...initialSchedule,
    id: 'standard-2027',
    effectiveFrom: asTimestamp(Date.UTC(2027, 0, 1)),
    threeStudentsAmountCents: 2_500_000,
  };

  calculateFamilyFee(
    3,
    [initialSchedule, futureSchedule],
    asTimestamp(Date.UTC(2027, 0, 1)),
  );

  assert.equal(originalCalculation.amountCents, 2_000_000);
  assert.equal(originalCalculation.schedule.id, initialSchedule.id);
  assert.equal(originalCalculation.schedule.threeStudentsAmountCents, 2_000_000);
});

test('rejects invalid student counts and missing effective schedules', () => {
  assert.throws(
    () => calculateFamilyFee(-1, [initialSchedule], calculationDate),
    /non-negative integer/,
  );
  assert.throws(
    () => calculateFamilyFee(1.5, [initialSchedule], calculationDate),
    /non-negative integer/,
  );
  assert.throws(
    () => calculateFamilyFee(1, [], calculationDate),
    /No fee schedule is effective/,
  );
});
