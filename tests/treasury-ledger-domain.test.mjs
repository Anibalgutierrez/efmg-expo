import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { test } from 'node:test';

const require = createRequire(import.meta.url);
const {
  calculateNextReversedAmountCents,
  isSamePaymentReversalRequest,
  planPaymentReversal,
} = require('../functions/lib/treasury/ledger-domain.js');

test('reverses payment allocations in reverse allocation order before unallocated funds', () => {
  const plan = planPaymentReversal(
    650,
    1_000,
    0,
    200,
    [
      {
        id: 'oldest-allocation',
        chargeId: 'charge-2026-01',
        dueAtMillis: 1,
        amountCents: 500,
        remainingAmountCents: 500,
      },
      {
        id: 'newest-allocation',
        chargeId: 'charge-2026-02',
        dueAtMillis: 2,
        amountCents: 300,
        remainingAmountCents: 300,
      },
    ],
  );

  assert.deepEqual(plan, {
    allocationReversals: [
      {
        paymentAllocationId: 'newest-allocation',
        chargeId: 'charge-2026-02',
        amountCents: 300,
      },
      {
        paymentAllocationId: 'oldest-allocation',
        chargeId: 'charge-2026-01',
        amountCents: 350,
      },
    ],
    unallocatedAmountCents: 0,
  });
});

test('reverses same-charge allocations by descending ledgerRevision and tolerates historical ones', () => {
  const plan = planPaymentReversal(
    250,
    1_000,
    0,
    700,
    [
      { id: 'a-hist', chargeId: 'c1', dueAtMillis: 1, amountCents: 100, remainingAmountCents: 100 },
      { id: 'b-rev2', chargeId: 'c1', dueAtMillis: 1, amountCents: 100, remainingAmountCents: 100, ledgerRevision: 2 },
      { id: 'z-rev5', chargeId: 'c1', dueAtMillis: 1, amountCents: 100, remainingAmountCents: 100, ledgerRevision: 5 },
    ],
  );

  assert.deepEqual(
    plan.allocationReversals.map((item) => [item.paymentAllocationId, item.amountCents]),
    [['z-rev5', 100], ['b-rev2', 100], ['a-hist', 50]],
  );
});

test('rejects invalid ledgerRevision on reversible allocations', () => {
  assert.throws(() => planPaymentReversal(1, 100, 0, 0, [{
    id: 'a', chargeId: 'c', dueAtMillis: 1, amountCents: 100, remainingAmountCents: 100, ledgerRevision: -1,
  }]));
});

test('uses the unallocated remainder only after reversing all eligible allocations', () => {
  const plan = planPaymentReversal(
    1_000,
    1_000,
    0,
    300,
    [{
      id: 'allocation',
      chargeId: 'charge',
      dueAtMillis: 1,
      amountCents: 700,
      remainingAmountCents: 700,
    }],
  );

  assert.deepEqual(plan, {
    allocationReversals: [{ paymentAllocationId: 'allocation', chargeId: 'charge', amountCents: 700 }],
    unallocatedAmountCents: 300,
  });
});

test('accounts for earlier partial reversals before planning the next reversal', () => {
  const plan = planPaymentReversal(
    500,
    1_000,
    300,
    300,
    [{
      id: 'allocation',
      chargeId: 'charge',
      dueAtMillis: 1,
      amountCents: 700,
      remainingAmountCents: 400,
    }],
  );

  assert.deepEqual(plan, {
    allocationReversals: [{ paymentAllocationId: 'allocation', chargeId: 'charge', amountCents: 400 }],
    unallocatedAmountCents: 100,
  });
});

test('rejects reversals exceeding the confirmed payment or inconsistent allocations', () => {
  assert.throws(
    () => planPaymentReversal(101, 100, 0, 0, []),
    /cannot exceed the confirmed payment/,
  );
  assert.throws(
    () => planPaymentReversal(1, 100, 0, 0, [{
      id: 'allocation',
      chargeId: 'charge',
      dueAtMillis: 1,
      amountCents: 50,
      remainingAmountCents: 51,
    }]),
    /allocation data is invalid/,
  );
});

test('enforces the cumulative reversal limit after previous reversals', () => {
  assert.equal(calculateNextReversedAmountCents(1_000, 600, 400), 1_000);
  assert.throws(
    () => calculateNextReversedAmountCents(1_000, 600, 401),
    /Cumulative reversals cannot exceed the confirmed payment/,
  );
});

test('recognizes an idempotent reversal retry and rejects changed request data', () => {
  const originalRequest = {
    paymentId: 'payment-1',
    amountCents: 250,
    idempotencyKey: 'refund-1',
    reason: 'Duplicate payment',
  };

  assert.equal(
    isSamePaymentReversalRequest(originalRequest, { ...originalRequest }),
    true,
  );
  assert.equal(
    isSamePaymentReversalRequest(originalRequest, {
      ...originalRequest,
      amountCents: 300,
    }),
    false,
  );
  assert.equal(
    isSamePaymentReversalRequest(originalRequest, {
      ...originalRequest,
      idempotencyKey: 'refund-2',
    }),
    false,
  );
});
