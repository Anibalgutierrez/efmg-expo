import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { test } from 'node:test';

const require = createRequire(new URL('../functions/package.json', import.meta.url));
const { Timestamp } = require('firebase-admin/firestore');
const { summarizeFamilyLedger, summarizeFamilyLedgerAfter } = require('./lib/treasury/family-summary.js');

const FAMILY = 'family-1';
const ts = (iso) => Timestamp.fromDate(new Date(iso));
const snap = (id, data) => ({ id, data: () => data });

const charge = (id, dueIso, amountCents, status = 'open') => snap(id, {
  id, familyId: FAMILY, amountCents, status, currency: 'ARS', dueAt: ts(dueIso),
});
const payment = (id, amountCents, status = 'confirmed') => snap(id, {
  id, familyId: FAMILY, amountCents, status, currency: 'ARS', origin: 'manual',
});
const allocation = (id, paymentId, chargeId, amountCents) => snap(id, {
  id, familyId: FAMILY, paymentId, chargeId, amountCents,
});
const paymentReversal = (id, paymentId, amountCents, unallocatedAmountCents) => snap(id, {
  id, familyId: FAMILY, paymentId, amountCents, unallocatedAmountCents,
});
const allocationReversal = (id, paymentId, paymentAllocationId, paymentReversalId, chargeId, amountCents) => snap(id, {
  id, familyId: FAMILY, paymentId, paymentAllocationId, paymentReversalId, chargeId, amountCents,
});

// Mirrors the shape produced by loadAndValidateFamilyLedger: net paid amounts per charge.
function ledgerOf({
  charges = [], payments = [], allocations = [], paymentReversals = [], allocationReversals = [],
  paidOverride,
} = {}) {
  const paidAmounts = new Map(charges.map((item) => [item.id, 0]));
  for (const item of allocations) {
    const data = item.data();
    paidAmounts.set(data.chargeId, (paidAmounts.get(data.chargeId) ?? 0) + data.amountCents);
  }
  for (const item of allocationReversals) {
    const data = item.data();
    paidAmounts.set(data.chargeId, (paidAmounts.get(data.chargeId) ?? 0) - data.amountCents);
  }
  for (const [id, value] of Object.entries(paidOverride ?? {})) paidAmounts.set(id, value);
  return {
    charges,
    payments,
    confirmedAllocations: allocations,
    paymentReversals,
    paymentReversalsByPayment: [],
    confirmedAllocationReversals: allocationReversals,
    paidAmounts,
  };
}

const summary = (options) => summarizeFamilyLedger(ledgerOf(options), FAMILY);
const plain = (value) => ({ ...value, nextDueAt: value.nextDueAt?.toMillis() ?? null });
const millis = (iso) => new Date(iso).getTime();

test('family without movements has an empty summary', () => {
  assert.deepEqual(plain(summary()), {
    debtCents: 0, creditCents: 0, openChargeCount: 0, nextDueAt: null,
  });
});

test('a single pending charge is all debt', () => {
  assert.deepEqual(plain(summary({ charges: [charge('c1', '2026-03-01T03:00:00Z', 8_000)] })), {
    debtCents: 8_000, creditCents: 0, openChargeCount: 1, nextDueAt: millis('2026-03-01T03:00:00Z'),
  });
});

test('several pending charges add up and nextDueAt is the oldest due date', () => {
  const result = summary({
    charges: [
      charge('c2', '2026-02-01T03:00:00Z', 5_000),
      charge('c3', '2026-03-01T03:00:00Z', 7_000),
      charge('c1', '2026-01-01T03:00:00Z', 3_000),
    ],
  });
  assert.equal(result.debtCents, 15_000);
  assert.equal(result.openChargeCount, 3);
  assert.equal(result.nextDueAt.toMillis(), millis('2026-01-01T03:00:00Z'));
});

test('a partial payment leaves the remaining balance as debt', () => {
  const result = summary({
    charges: [charge('c1', '2026-01-01T03:00:00Z', 8_000, 'partially_paid')],
    payments: [payment('p1', 3_000)],
    allocations: [allocation('a1', 'p1', 'c1', 3_000)],
  });
  assert.deepEqual(plain(result), {
    debtCents: 5_000, creditCents: 0, openChargeCount: 1, nextDueAt: millis('2026-01-01T03:00:00Z'),
  });
});

test('a full payment closes the charge and clears nextDueAt', () => {
  const result = summary({
    charges: [charge('c1', '2026-01-01T03:00:00Z', 8_000, 'paid')],
    payments: [payment('p1', 8_000)],
    allocations: [allocation('a1', 'p1', 'c1', 8_000)],
  });
  assert.deepEqual(plain(result), {
    debtCents: 0, creditCents: 0, openChargeCount: 0, nextDueAt: null,
  });
});

test('paid charges are skipped when looking for the next due date', () => {
  const result = summary({
    charges: [
      charge('c1', '2026-01-01T03:00:00Z', 4_000, 'paid'),
      charge('c2', '2026-02-01T03:00:00Z', 4_000),
    ],
    payments: [payment('p1', 4_000)],
    allocations: [allocation('a1', 'p1', 'c1', 4_000)],
  });
  assert.equal(result.nextDueAt.toMillis(), millis('2026-02-01T03:00:00Z'));
  assert.equal(result.openChargeCount, 1);
});

test('void charges are neither debt nor open', () => {
  const result = summary({
    charges: [
      charge('c1', '2026-01-01T03:00:00Z', 9_000, 'void'),
      charge('c2', '2026-02-01T03:00:00Z', 2_000),
    ],
  });
  assert.deepEqual(plain(result), {
    debtCents: 2_000, creditCents: 0, openChargeCount: 1, nextDueAt: millis('2026-02-01T03:00:00Z'),
  });
});

test('reversed allocations are not counted as payments and reversed money is not credit', () => {
  const result = summary({
    charges: [charge('c1', '2026-01-01T03:00:00Z', 8_000, 'partially_paid')],
    payments: [payment('p1', 8_000)],
    allocations: [allocation('a1', 'p1', 'c1', 8_000)],
    paymentReversals: [paymentReversal('r1', 'p1', 3_000, 0)],
    allocationReversals: [allocationReversal('ar1', 'p1', 'a1', 'r1', 'c1', 3_000)],
  });
  assert.deepEqual(plain(result), {
    debtCents: 3_000, creditCents: 0, openChargeCount: 1, nextDueAt: millis('2026-01-01T03:00:00Z'),
  });
});

test('a partial reversal of unallocated money lowers credit without touching debt', () => {
  const result = summary({
    payments: [payment('p1', 10_000)],
    paymentReversals: [paymentReversal('r1', 'p1', 4_000, 4_000)],
  });
  assert.equal(result.creditCents, 6_000);
  assert.equal(result.debtCents, 0);
});

test('automatic credit applications count as allocations', () => {
  const result = summary({
    charges: [
      charge('c1', '2026-01-01T03:00:00Z', 6_000, 'paid'),
      charge('c2', '2026-02-01T03:00:00Z', 6_000, 'partially_paid'),
    ],
    payments: [payment('p1', 10_000)],
    allocations: [
      snap('a1', { ...allocation('a1', 'p1', 'c1', 6_000).data(), source: 'payment_time' }),
      snap('a2', { ...allocation('a2', 'p1', 'c2', 4_000).data(), source: 'credit_application' }),
    ],
  });
  assert.deepEqual(plain(result), {
    debtCents: 2_000, creditCents: 0, openChargeCount: 1, nextDueAt: millis('2026-02-01T03:00:00Z'),
  });
});

test('credit without debt is reported as credit only', () => {
  const result = summary({ payments: [payment('p1', 12_000)] });
  assert.deepEqual(plain(result), {
    debtCents: 0, creditCents: 12_000, openChargeCount: 0, nextDueAt: null,
  });
});

test('pending, rejected and cancelled payments generate no credit', () => {
  const result = summary({
    payments: [payment('p1', 1_000, 'pending'), payment('p2', 2_000, 'rejected'), payment('p3', 3_000, 'cancelled')],
  });
  assert.equal(result.creditCents, 0);
});

test('past due dates are reported as they are', () => {
  const result = summary({ charges: [charge('c1', '2000-01-01T03:00:00Z', 1_000)] });
  assert.equal(result.nextDueAt.toMillis(), millis('2000-01-01T03:00:00Z'));
});

test('reversal followed by reapplication from another payment keeps debt and credit consistent', () => {
  const result = summary({
    charges: [charge('c1', '2026-01-01T03:00:00Z', 3_000, 'paid')],
    payments: [payment('p1', 3_000), payment('p2', 5_000)],
    allocations: [
      allocation('a1', 'p1', 'c1', 3_000),
      snap('a2', { ...allocation('a2', 'p2', 'c1', 3_000).data(), source: 'credit_application' }),
    ],
    paymentReversals: [paymentReversal('r1', 'p1', 3_000, 0)],
    allocationReversals: [allocationReversal('ar1', 'p1', 'a1', 'r1', 'c1', 3_000)],
  });
  assert.deepEqual(plain(result), {
    debtCents: 0, creditCents: 2_000, openChargeCount: 0, nextDueAt: null,
  });
});

test('invalid amounts and inconsistent states fail explicitly', () => {
  const due = '2026-01-01T03:00:00Z';
  for (const bad of [0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1, '100', undefined]) {
    assert.throws(() => summary({ charges: [charge('c1', due, bad)] }), /inconsistent ledger data/);
  }
  assert.throws(() => summary({ charges: [charge('c1', due, 100, 'bogus')] }), /inconsistent ledger data/);
  assert.throws(() => summary({ charges: [charge('c1', due, 100, 'paid')] }), /status does not match/);
  assert.throws(
    () => summary({ charges: [charge('c1', due, 100, 'partially_paid')], paidOverride: { c1: 200 } }),
    /inconsistent ledger data/,
  );
  assert.throws(
    () => summary({ charges: [charge('c1', due, 100)], paidOverride: { c1: -5 } }),
    /inconsistent ledger data/,
  );
  assert.throws(
    () => summary({ charges: [charge('c1', due, 100, 'void')], paidOverride: { c1: 50 } }),
    /has allocations/,
  );
  assert.throws(() => summary({
    charges: [snap('c1', { ...charge('c1', due, 100).data(), dueAt: undefined })],
  }), /due date/);
  assert.throws(() => summary({
    charges: [snap('c1', { ...charge('c1', due, 100).data(), familyId: 'other' })],
  }), /another family/);
});

test('inconsistent credit data is not corrected silently', () => {
  assert.throws(() => summary({
    payments: [payment('p1', 1_000)],
    allocations: [allocation('a1', 'p1', 'c1', 2_000)],
  }));
});

test('debt accumulation beyond the safe integer range fails explicitly', () => {
  assert.throws(() => summary({
    charges: [
      charge('c1', '2026-01-01T03:00:00Z', Number.MAX_SAFE_INTEGER),
      charge('c2', '2026-02-01T03:00:00Z', 1),
    ],
  }), /safe integer/);
});

const after = (options, delta) => plain(summarizeFamilyLedgerAfter(ledgerOf(options), FAMILY, delta));
const newAlloc = (id, paymentId, chargeId, amountCents) => ({ id, paymentId, chargeId, amountCents });
const newCharge = (id, dueIso, amountCents) => ({
  id,
  data: { familyId: FAMILY, amountCents, currency: 'ARS', status: 'open', dueAt: ts(dueIso) },
});
const newPayment = (id, amountCents) => ({
  id,
  data: { familyId: FAMILY, amountCents, currency: 'ARS', status: 'confirmed' },
});

test('after a charge without credit the whole amount is debt', () => {
  assert.deepEqual(after({}, { charges: [newCharge('c1', '2026-03-01T03:00:00Z', 8_000)] }), {
    debtCents: 8_000, creditCents: 0, openChargeCount: 1, nextDueAt: millis('2026-03-01T03:00:00Z'),
  });
});

test('after a charge with automatic credit application the credit is consumed', () => {
  const result = after(
    { payments: [payment('p1', 5_000)] },
    {
      charges: [newCharge('c1', '2026-03-01T03:00:00Z', 8_000)],
      allocations: [newAlloc('a1', 'p1', 'c1', 5_000)],
    },
  );
  assert.deepEqual(result, {
    debtCents: 3_000, creditCents: 0, openChargeCount: 1, nextDueAt: millis('2026-03-01T03:00:00Z'),
  });
  const surplus = after(
    { payments: [payment('p1', 10_000)] },
    {
      charges: [newCharge('c1', '2026-03-01T03:00:00Z', 8_000)],
      allocations: [newAlloc('a1', 'p1', 'c1', 8_000)],
    },
  );
  assert.deepEqual(surplus, { debtCents: 0, creditCents: 2_000, openChargeCount: 0, nextDueAt: null });
});

test('after a partial payment the remaining balance is debt and there is no credit', () => {
  const result = after(
    { charges: [charge('c1', '2026-01-01T03:00:00Z', 8_000)] },
    { payments: [newPayment('p1', 3_000)], allocations: [newAlloc('a1', 'p1', 'c1', 3_000)] },
  );
  assert.deepEqual(result, {
    debtCents: 5_000, creditCents: 0, openChargeCount: 1, nextDueAt: millis('2026-01-01T03:00:00Z'),
  });
});

test('after a total payment that exceeds the debt the surplus is credit', () => {
  const result = after(
    { charges: [charge('c1', '2026-01-01T03:00:00Z', 8_000)] },
    { payments: [newPayment('p1', 10_000)], allocations: [newAlloc('a1', 'p1', 'c1', 8_000)] },
  );
  assert.deepEqual(result, { debtCents: 0, creditCents: 2_000, openChargeCount: 0, nextDueAt: null });
});

test('after a payment on a family without debt the whole amount is credit', () => {
  assert.deepEqual(after({}, { payments: [newPayment('p1', 4_000)] }), {
    debtCents: 0, creditCents: 4_000, openChargeCount: 0, nextDueAt: null,
  });
});

const paidChargeLedger = () => ({
  charges: [charge('c1', '2026-01-01T03:00:00Z', 8_000, 'paid')],
  payments: [payment('p1', 8_000)],
  allocations: [allocation('a1', 'p1', 'c1', 8_000)],
});
const reversalDelta = (amountCents) => ({
  paymentReversals: [{ id: 'r1', paymentId: 'p1', amountCents, unallocatedAmountCents: 0 }],
  allocationReversals: [{
    id: 'ar1', paymentId: 'p1', paymentAllocationId: 'a1', paymentReversalId: 'r1', chargeId: 'c1', amountCents,
  }],
});

test('after a partial reversal the reversed money reopens debt and is not credit', () => {
  assert.deepEqual(after(paidChargeLedger(), reversalDelta(3_000)), {
    debtCents: 3_000, creditCents: 0, openChargeCount: 1, nextDueAt: millis('2026-01-01T03:00:00Z'),
  });
});

test('after a total reversal the full charge is debt again and credit is zero', () => {
  assert.deepEqual(after(paidChargeLedger(), reversalDelta(8_000)), {
    debtCents: 8_000, creditCents: 0, openChargeCount: 1, nextDueAt: millis('2026-01-01T03:00:00Z'),
  });
});

test('after a reversal that releases credit and reapplies it from another payment', () => {
  const result = after(
    {
      charges: [charge('c1', '2026-01-01T03:00:00Z', 3_000, 'paid')],
      payments: [payment('p1', 3_000), payment('p2', 5_000)],
      allocations: [allocation('a1', 'p1', 'c1', 3_000)],
    },
    {
      ...reversalDelta(3_000),
      allocations: [newAlloc('a2', 'p2', 'c1', 3_000)],
    },
  );
  assert.deepEqual(result, { debtCents: 0, creditCents: 2_000, openChargeCount: 0, nextDueAt: null });
});

test('the summary after an operation does not mutate the loaded ledger', () => {
  const ledger = ledgerOf(paidChargeLedger());
  const before = JSON.stringify([...ledger.paidAmounts]);
  summarizeFamilyLedgerAfter(ledger, FAMILY, reversalDelta(3_000));
  assert.equal(JSON.stringify([...ledger.paidAmounts]), before);
  assert.equal(ledger.charges[0].data().status, 'paid');
});

test('an impossible post-operation state fails instead of producing a summary', () => {
  assert.throws(() => after(
    { charges: [charge('c1', '2026-01-01T03:00:00Z', 1_000)], payments: [payment('p1', 5_000)] },
    { allocations: [newAlloc('a1', 'p1', 'c1', 2_000)] },
  ), /inconsistent ledger data/);
  assert.throws(() => after(
    { payments: [payment('p1', 5_000)] },
    { allocations: [newAlloc('a1', 'p1', 'missing', 100)] },
  ), /missing charge/);
  assert.throws(() => after(
    { charges: [charge('c1', '2026-01-01T03:00:00Z', 1_000)], payments: [payment('p1', 500)] },
    { allocations: [newAlloc('a1', 'p1', 'c1', 800)] },
  ));
  assert.throws(() => after({}, { allocations: [newAlloc('a1', 'p1', 'c1', 1.5)] }), /invalid amount/);
  assert.throws(() => after(
    { charges: [charge('c1', '2026-01-01T03:00:00Z', 1_000)] },
    { charges: [newCharge('c1', '2026-01-01T03:00:00Z', 1_000)] },
  ), /already exists/);
});
