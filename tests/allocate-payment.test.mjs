import assert from 'node:assert/strict';
import { test } from 'node:test';

import { allocatePaymentToCharges } from '../features/treasury/utils/allocate-payment.ts';

const asTimestamp = (millis) => ({
  toMillis: () => millis,
});

const charge = ({
  id,
  dueAt = 1_000,
  amountCents = 1_000,
  paidAmountCents = 0,
  status = paidAmountCents === 0 ? 'open' : 'partially_paid',
  currency = 'ARS',
} = {}) => ({
  id,
  dueAt: asTimestamp(dueAt),
  amountCents,
  paidAmountCents,
  status,
  currency,
});

test('allocates an exact payment to the oldest debt', () => {
  const result = allocatePaymentToCharges(1_000, [
    charge({ id: 'older', dueAt: 1_000 }),
    charge({ id: 'newer', dueAt: 2_000 }),
  ]);

  assert.deepEqual(result, {
    allocations: [{ chargeId: 'older', amountCents: 1_000 }],
    unallocatedAmountCents: 0,
  });
});

test('partially allocates a payment without exceeding the charge balance', () => {
  const result = allocatePaymentToCharges(400, [
    charge({ id: 'partially-paid', amountCents: 1_000, paidAmountCents: 300 }),
  ]);

  assert.deepEqual(result, {
    allocations: [{ chargeId: 'partially-paid', amountCents: 400 }],
    unallocatedAmountCents: 0,
  });
});

test('continues to the next oldest debt after paying the first debt', () => {
  const result = allocatePaymentToCharges(1_500, [
    charge({ id: 'oldest', amountCents: 500, dueAt: 1_000 }),
    charge({ id: 'next', amountCents: 600, dueAt: 2_000 }),
    charge({ id: 'later', amountCents: 700, dueAt: 3_000 }),
  ]);

  assert.deepEqual(result, {
    allocations: [
      { chargeId: 'oldest', amountCents: 500 },
      { chargeId: 'next', amountCents: 600 },
      { chargeId: 'later', amountCents: 400 },
    ],
    unallocatedAmountCents: 0,
  });
});

test('returns any excess after all eligible debts are paid', () => {
  const result = allocatePaymentToCharges(1_500, [
    charge({ id: 'oldest', amountCents: 600 }),
  ]);

  assert.deepEqual(result, {
    allocations: [{ chargeId: 'oldest', amountCents: 600 }],
    unallocatedAmountCents: 900,
  });
});

test('returns the full payment when there are no eligible debts', () => {
  const result = allocatePaymentToCharges(750, [
    charge({ id: 'paid', status: 'paid', amountCents: 1_000, paidAmountCents: 1_000 }),
    charge({ id: 'void', status: 'void' }),
  ]);

  assert.deepEqual(result, {
    allocations: [],
    unallocatedAmountCents: 750,
  });
});

test('orders same-date debts by charge id deterministically', () => {
  const result = allocatePaymentToCharges(1_500, [
    charge({ id: 'z-charge', dueAt: 1_000 }),
    charge({ id: 'a-charge', dueAt: 1_000 }),
  ]);

  assert.deepEqual(result, {
    allocations: [
      { chargeId: 'a-charge', amountCents: 1_000 },
      { chargeId: 'z-charge', amountCents: 500 },
    ],
    unallocatedAmountCents: 0,
  });
});

test('rejects invalid amounts, inconsistent charge data, and duplicate ids', () => {
  assert.throws(
    () => allocatePaymentToCharges(-1, []),
    /Payment amount must be a non-negative safe integer/,
  );
  assert.throws(
    () => allocatePaymentToCharges(Number.MAX_SAFE_INTEGER + 1, []),
    /Payment amount must be a non-negative safe integer/,
  );
  assert.throws(
    () => allocatePaymentToCharges(1, [
      charge({ id: 'overpaid', amountCents: 1_000, paidAmountCents: 1_001 }),
    ]),
    /invalid paid amount/,
  );
  assert.throws(
    () => allocatePaymentToCharges(1, [
      charge({ id: 'inconsistent', amountCents: 1_000, status: 'open', paidAmountCents: 1 }),
    ]),
    /status inconsistent/,
  );
  assert.throws(
    () => allocatePaymentToCharges(1, [charge({ id: 'foreign', currency: 'USD' })]),
    /must use ARS/,
  );
  assert.throws(
    () => allocatePaymentToCharges(1, [
      charge({ id: 'duplicate' }),
      charge({ id: 'duplicate', dueAt: 2_000 }),
    ]),
    /Duplicate charge id/,
  );
});

test('does not modify input charges', () => {
  const charges = [
    charge({ id: 'newer', dueAt: 2_000 }),
    charge({ id: 'older', dueAt: 1_000 }),
  ];
  const originalOrder = [...charges];

  allocatePaymentToCharges(1_000, charges);

  assert.deepEqual(charges, originalOrder);
});
