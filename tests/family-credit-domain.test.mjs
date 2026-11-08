import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { test } from 'node:test';

const require = createRequire(new URL('../functions/package.json', import.meta.url));
const { calculateFamilyCredit } = require('./lib/treasury/family-credit-domain.js');

const FAMILY = 'family-1';

const payment = (id, amountCents, status = 'confirmed') => ({
  id,
  familyId: FAMILY,
  amountCents,
  status,
});
const allocation = (id, paymentId, amountCents) => ({
  id,
  familyId: FAMILY,
  paymentId,
  amountCents,
});
const paymentReversal = (id, paymentId, amountCents, unallocatedAmountCents) => ({
  id,
  familyId: FAMILY,
  paymentId,
  amountCents,
  unallocatedAmountCents,
});
const allocationReversal = (id, paymentId, paymentAllocationId, paymentReversalId, amountCents) => ({
  id,
  familyId: FAMILY,
  paymentId,
  paymentAllocationId,
  paymentReversalId,
  amountCents,
});

const credit = (overrides = {}) => calculateFamilyCredit({
  familyId: FAMILY,
  payments: [],
  allocations: [],
  paymentReversals: [],
  allocationReversals: [],
  ...overrides,
});

test('confirmed payment without allocations is fully available as credit', () => {
  const result = credit({ payments: [payment('p1', 10_000)] });
  assert.equal(result.totalAvailableCreditCents, 10_000);
  assert.equal(result.currency, 'ARS');
  assert.equal(result.payments[0].availableCreditCents, 10_000);
});

test('fully allocated payment has zero credit', () => {
  const result = credit({
    payments: [payment('p1', 10_000)],
    allocations: [allocation('a1', 'p1', 6_000), allocation('a2', 'p1', 4_000)],
  });
  assert.equal(result.totalAvailableCreditCents, 0);
});

test('partially allocated payment leaves the difference as credit', () => {
  const result = credit({
    payments: [payment('p1', 10_000)],
    allocations: [allocation('a1', 'p1', 7_500)],
  });
  assert.equal(result.totalAvailableCreditCents, 2_500);
  assert.equal(result.payments[0].netAllocatedAmountCents, 7_500);
});

test('partially reversed payment without allocations keeps the remaining confirmed amount', () => {
  const result = credit({
    payments: [payment('p1', 10_000)],
    paymentReversals: [paymentReversal('r1', 'p1', 3_000, 3_000)],
  });
  assert.equal(result.totalAvailableCreditCents, 7_000);
});

test('allocations and partial reversals compute credit without double counting', () => {
  // 10_000 paid, 6_000 allocated; reversal of 5_000 = 2_000 allocated + 3_000 unallocated.
  const result = credit({
    payments: [payment('p1', 10_000)],
    allocations: [allocation('a1', 'p1', 6_000)],
    paymentReversals: [paymentReversal('r1', 'p1', 5_000, 3_000)],
    allocationReversals: [allocationReversal('ar1', 'p1', 'a1', 'r1', 2_000)],
  });
  const [entry] = result.payments;
  assert.equal(entry.netAllocatedAmountCents, 4_000);
  assert.equal(entry.reversedAmountCents, 5_000);
  assert.equal(entry.availableCreditCents, 1_000);
  assert.equal(result.totalAvailableCreditCents, 1_000);
});

test('reversing allocated funds does not return them to credit', () => {
  const result = credit({
    payments: [payment('p1', 10_000)],
    allocations: [allocation('a1', 'p1', 10_000)],
    paymentReversals: [paymentReversal('r1', 'p1', 4_000, 0)],
    allocationReversals: [allocationReversal('ar1', 'p1', 'a1', 'r1', 4_000)],
  });
  assert.equal(result.totalAvailableCreditCents, 0);
});

test('pending and rejected payments never generate credit', () => {
  const result = credit({
    payments: [payment('p1', 10_000, 'pending'), payment('p2', 5_000, 'rejected')],
  });
  assert.equal(result.totalAvailableCreditCents, 0);
  assert.deepEqual(result.payments.map((entry) => entry.availableCreditCents), [0, 0]);
});

test('fully reversed payment has zero credit', () => {
  const result = credit({
    payments: [payment('p1', 10_000)],
    paymentReversals: [paymentReversal('r1', 'p1', 10_000, 10_000)],
  });
  assert.equal(result.totalAvailableCreditCents, 0);
});

test('credit from several payments is summed', () => {
  const result = credit({
    payments: [
      payment('p1', 10_000),
      payment('p2', 4_000),
      payment('p3', 9_000, 'pending'),
    ],
    allocations: [allocation('a1', 'p1', 2_500)],
    paymentReversals: [paymentReversal('r1', 'p2', 1_000, 1_000)],
  });
  assert.equal(result.totalAvailableCreditCents, 7_500 + 3_000);
});

test('credit is independent of the order in which movements are supplied', () => {
  const ledger = {
    payments: [payment('p1', 10_000)],
    allocations: [allocation('a1', 'p1', 6_000), allocation('a2', 'p1', 1_000)],
    paymentReversals: [paymentReversal('r1', 'p1', 2_000, 1_000)],
    allocationReversals: [allocationReversal('ar1', 'p1', 'a1', 'r1', 1_000)],
  };
  const reversed = {
    payments: [...ledger.payments].reverse(),
    allocations: [...ledger.allocations].reverse(),
    paymentReversals: [...ledger.paymentReversals].reverse(),
    allocationReversals: [...ledger.allocationReversals].reverse(),
  };
  assert.deepEqual(credit(ledger), credit(reversed));
  assert.equal(credit(ledger).totalAvailableCreditCents, 10_000 - 2_000 - 6_000);
});

test('cancelled payments never generate credit and do not need confirmed-only data', () => {
  const result = credit({
    payments: [
      payment('p1', 10_000, 'cancelled'),
      payment('p2', 4_000),
      { id: 'p3', familyId: FAMILY, status: 'cancelled' },
    ],
  });
  assert.equal(result.totalAvailableCreditCents, 4_000);
  const cancelled = result.payments.filter((entry) => entry.status === 'cancelled');
  assert.equal(cancelled.length, 2);
  assert.ok(cancelled.every((entry) => entry.confirmedAmountCents === 0 && entry.availableCreditCents === 0));
  assert.throws(
    () => credit({
      payments: [payment('p1', 10_000, 'cancelled')],
      allocations: [allocation('a1', 'p1', 100)],
    }),
    /missing or unconfirmed payment/,
  );
  assert.throws(
    () => credit({
      payments: [payment('p1', 10_000, 'cancelled')],
      paymentReversals: [paymentReversal('r1', 'p1', 100, 100)],
    }),
    /missing or unconfirmed payment/,
  );
});

test('unknown statuses and malformed confirmed payments are still rejected', () => {
  assert.throws(
    () => credit({ payments: [{ id: 'p1', familyId: FAMILY, status: 'archived' }] }),
    /unsupported status/,
  );
  assert.throws(
    () => credit({ payments: [{ id: 'p1', familyId: FAMILY, status: 'confirmed' }] }),
    /safe integer in cents/,
  );
  assert.throws(
    () => credit({ payments: [{ ...payment('p1', 100, 'cancelled'), familyId: 'other' }] }),
    /does not belong to family/,
  );
});

test('invalid amounts are rejected explicitly', () => {
  for (const amountCents of [0, -1, 10.5, Number.NaN, Number.MAX_SAFE_INTEGER + 1, '100']) {
    assert.throws(
      () => credit({ payments: [payment('p1', amountCents)] }),
      /safe integer in cents/,
    );
    assert.throws(
      () => credit({
        payments: [payment('p1', 10_000)],
        allocations: [allocation('a1', 'p1', amountCents)],
      }),
      /safe integer in cents/,
    );
  }
  assert.throws(
    () => credit({
      payments: [payment('p1', 10_000)],
      paymentReversals: [paymentReversal('r1', 'p1', 1_000, -1)],
    }),
    /unallocated amount/,
  );
});

test('unsafe accumulations are rejected', () => {
  assert.throws(
    () => credit({
      payments: [payment('p1', Number.MAX_SAFE_INTEGER), payment('p2', 1)],
    }),
    /Family credit exceeds the safe integer range/,
  );
  assert.throws(
    () => credit({
      payments: [payment('p1', Number.MAX_SAFE_INTEGER)],
      allocations: [allocation('a1', 'p1', Number.MAX_SAFE_INTEGER), allocation('a2', 'p1', 1)],
    }),
    /allocations exceeds the safe integer range/,
  );
});

test('allocations exceeding the confirmed amount are rejected', () => {
  assert.throws(
    () => credit({
      payments: [payment('p1', 1_000)],
      allocations: [allocation('a1', 'p1', 1_001)],
    }),
    /exceed its confirmed amount/,
  );
});

test('reversals exceeding the confirmed amount or allocation are rejected', () => {
  assert.throws(
    () => credit({
      payments: [payment('p1', 1_000)],
      paymentReversals: [paymentReversal('r1', 'p1', 600, 600), paymentReversal('r2', 'p1', 600, 600)],
    }),
    /exceed its confirmed amount/,
  );
  assert.throws(
    () => credit({
      payments: [payment('p1', 10_000)],
      allocations: [allocation('a1', 'p1', 1_000)],
      paymentReversals: [paymentReversal('r1', 'p1', 1_500, 0)],
      allocationReversals: [allocationReversal('ar1', 'p1', 'a1', 'r1', 1_500)],
    }),
    /exceed its original amount/,
  );
});

test('invalid references, families, duplicates and breakdowns are rejected', () => {
  assert.throws(
    () => credit({ payments: [payment('p1', 1_000)], allocations: [allocation('a1', 'missing', 100)] }),
    /missing or unconfirmed payment/,
  );
  assert.throws(
    () => credit({ payments: [payment('p1', 1_000, 'pending')], allocations: [allocation('a1', 'p1', 100)] }),
    /missing or unconfirmed payment/,
  );
  assert.throws(
    () => credit({ payments: [{ ...payment('p1', 1_000), familyId: 'other' }] }),
    /does not belong to family/,
  );
  assert.throws(
    () => credit({ payments: [payment('p1', 1_000), payment('p1', 2_000)] }),
    /duplicated/,
  );
  assert.throws(
    () => credit({ payments: [payment('p1', 1_000, 'unknown')] }),
    /unsupported status/,
  );
  assert.throws(
    () => credit({
      payments: [payment('p1', 1_000)],
      allocations: [allocation('a1', 'p1', 500)],
      paymentReversals: [paymentReversal('r1', 'p1', 500, 0)],
    }),
    /allocation breakdown/,
  );
  assert.throws(
    () => credit({
      payments: [payment('p1', 1_000), payment('p2', 1_000)],
      allocations: [allocation('a1', 'p1', 500)],
      paymentReversals: [paymentReversal('r1', 'p2', 500, 0)],
      allocationReversals: [allocationReversal('ar1', 'p2', 'a1', 'r1', 500)],
    }),
    /invalid references/,
  );
});
