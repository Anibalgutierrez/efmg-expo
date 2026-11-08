import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { test } from 'node:test';

const require = createRequire(new URL('../functions/package.json', import.meta.url));
const {
  checkpointAfterFamily,
  checkpointAfterPeriod,
  isFamilyEligibleForPeriod,
  isStudentEligibleForPeriod,
  monthlyChargeId,
  nextMonthPeriod,
  periodStartMillis,
  selectFeeScheduleForPeriod,
} = require('./lib/treasury/monthly-charges-domain.js');
const {
  ensureSinglePrimaryPayer,
} = require('./lib/treasury/ledger-domain.js');

const at = (date) => Date.parse(`${date}T00:00:00-03:00`);

test('starts at the configured period and never creates an earlier period', () => {
  assert.equal(
    isFamilyEligibleForPeriod({
      status: 'active',
      createdAtMillis: at('2027-02-10'),
    }, '2027-02', '2027-03'),
    false,
  );
  assert.equal(
    isFamilyEligibleForPeriod({
      status: 'active',
      createdAtMillis: at('2027-02-10'),
    }, '2027-03', '2027-03'),
    true,
  );
});

test('families created during a month start in the following month', () => {
  const family = { status: 'active', createdAtMillis: at('2027-04-15') };
  assert.equal(isFamilyEligibleForPeriod(family, '2027-04', '2027-03'), false);
  assert.equal(isFamilyEligibleForPeriod(family, '2027-05', '2027-03'), true);
});

test('students enrolled during a month are not included until the next month', () => {
  const student = {
    familyId: 'family-a',
    status: 'active',
    enrollmentDateMillis: at('2027-04-01'),
  };
  assert.equal(isStudentEligibleForPeriod(student, 'family-a', '2027-04'), false);
  assert.equal(isStudentEligibleForPeriod(student, 'family-a', '2027-05'), true);
});

test('first-day withdrawal and archive boundaries do not generate a charge for the current month', () => {
  const withdrawnOnFirstDay = {
    familyId: 'family-a',
    status: 'withdrawn',
    enrollmentDateMillis: at('2027-03-01'),
    withdrawalDateMillis: at('2027-04-01'),
  };
  assert.equal(isStudentEligibleForPeriod(withdrawnOnFirstDay, 'family-a', '2027-04'), false);
  assert.equal(isFamilyEligibleForPeriod({
    status: 'archived',
    createdAtMillis: at('2027-01-01'),
    archivedAtMillis: at('2027-04-01'),
  }, '2027-04', '2027-03'), false);
  assert.equal(isStudentEligibleForPeriod({
    familyId: 'family-a',
    status: 'withdrawn',
    enrollmentDateMillis: at('2027-03-01'),
    withdrawalDateMillis: at('2027-04-02'),
  }, 'family-a', '2027-04'), true);
});

test('withdrawal uses the Argentina calendar day at timezone boundaries', () => {
  const student = {
    familyId: 'family-a', status: 'withdrawn', enrollmentDateMillis: at('2027-02-01'),
  };
  for (const date of [
    '2027-03-01T00:00:00-03:00',
    '2027-03-01T14:00:00-03:00',
    '2027-03-01T23:59:59-03:00',
    '2027-03-02T02:59:59Z',
  ]) {
    assert.equal(isStudentEligibleForPeriod({
      ...student, withdrawalDateMillis: Date.parse(date),
    }, 'family-a', '2027-03'), false, date);
  }
  for (const date of ['2027-03-02T00:00:00-03:00', '2027-03-02T03:00:00Z']) {
    assert.equal(isStudentEligibleForPeriod({
      ...student, withdrawalDateMillis: Date.parse(date),
    }, 'family-a', '2027-03'), true, date);
  }
});

test('archive date ends charges starting with its effective month; missing date skips archived families', () => {
  const archived = {
    status: 'archived',
    createdAtMillis: at('2027-01-01'),
    archivedAtMillis: at('2027-04-15'),
  };
  assert.equal(isFamilyEligibleForPeriod(archived, '2027-04', '2027-03'), true);
  assert.equal(isFamilyEligibleForPeriod(archived, '2027-05', '2027-03'), false);
  assert.equal(isFamilyEligibleForPeriod({
    status: 'archived',
    createdAtMillis: at('2027-01-01'),
  }, '2027-04', '2027-03'), false);
});

test('eligibility respects family membership and student withdrawal dates', () => {
  const student = {
    familyId: 'family-a',
    status: 'withdrawn',
    enrollmentDateMillis: at('2027-01-01'),
    withdrawalDateMillis: at('2027-04-15'),
  };
  assert.equal(isStudentEligibleForPeriod(student, 'family-b', '2027-04'), false);
  assert.equal(isStudentEligibleForPeriod(student, 'family-a', '2027-04'), true);
  assert.equal(isStudentEligibleForPeriod(student, 'family-a', '2027-05'), false);
});

test('selects the most recently effective schedule for the charge period', () => {
  const schedules = [
    { id: 'march', effectiveFromMillis: periodStartMillis('2027-03') },
    { id: 'june', effectiveFromMillis: periodStartMillis('2027-06') },
    { id: 'april', effectiveFromMillis: periodStartMillis('2027-04') },
  ];
  assert.equal(selectFeeScheduleForPeriod(schedules, '2027-05')?.id, 'april');
  assert.equal(selectFeeScheduleForPeriod(schedules, '2027-03')?.id, 'march');
});

test('primary payer selection keeps a single active payer for the family', () => {
  const primaryPayers = ensureSinglePrimaryPayer([
    { guardianId: 'guardian-a', isPrimaryPayer: true },
    { guardianId: 'guardian-b', isPrimaryPayer: false },
    { guardianId: 'guardian-c', isPrimaryPayer: true },
  ], 'guardian-b');

  assert.deepEqual(primaryPayers, [
    { guardianId: 'guardian-a', isPrimaryPayer: false },
    { guardianId: 'guardian-b', isPrimaryPayer: true },
    { guardianId: 'guardian-c', isPrimaryPayer: false },
  ]);

  assert.deepEqual(ensureSinglePrimaryPayer([
    { guardianId: 'guardian-a', isPrimaryPayer: true },
    { guardianId: 'guardian-b', isPrimaryPayer: true },
  ], null), [
    { guardianId: 'guardian-a', isPrimaryPayer: false },
    { guardianId: 'guardian-b', isPrimaryPayer: false },
  ]);
});

test('deterministic charge IDs make period retries idempotent', () => {
  assert.equal(monthlyChargeId('family-a', '2027-03'), monthlyChargeId('family-a', '2027-03'));
  assert.notEqual(monthlyChargeId('family-a', '2027-03'), monthlyChargeId('family-a', '2027-04'));
});

test('checkpoint advances by family and resumes at the next unprocessed period', () => {
  const afterFamily = checkpointAfterFamily(
    { period: '2027-03', lastFamilyId: 'family-a' },
    'family-b',
  );
  assert.deepEqual(afterFamily, { period: '2027-03', lastFamilyId: 'family-b' });
  assert.deepEqual(checkpointAfterPeriod(afterFamily), {
    period: '2027-04',
    lastFamilyId: null,
  });
  assert.equal(nextMonthPeriod('2027-12'), '2028-01');
});
