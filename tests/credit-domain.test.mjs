import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { test } from 'node:test';

const require = createRequire(new URL('../functions/package.json', import.meta.url));
const {
  calculateFirestoreWriteCount,
  compareReversibleCreditAllocationsLifo,
  creditAllocationId,
  decideChargeGenerationPeriod,
  FirestoreWriteLimitError,
  MAX_FIRESTORE_TRANSACTION_WRITES,
  planCreditApplication,
  validateAllocationTraceability,
} = require('./lib/treasury/credit-domain.js');

test('allocation traceability accepts historical records and valid credit applications', () => {
  assert.doesNotThrow(() => validateAllocationTraceability(
    { paymentId: 'p', chargeId: 'c' },
    'allocation_legacy',
  ));
  assert.doesNotThrow(() => validateAllocationTraceability(
    { source: 'payment_time', triggerId: 'p', ledgerRevision: 1, paymentId: 'p', chargeId: 'c' },
    'allocation_x',
  ));
  const id = creditAllocationId('reversal_1', 'p', 'c');
  assert.doesNotThrow(() => validateAllocationTraceability(
    { source: 'credit_application', triggerId: 'reversal_1', ledgerRevision: 3, paymentId: 'p', chargeId: 'c' },
    id,
  ));
});

test('allocation traceability rejects inconsistent source, trigger, revision or id', () => {
  const id = creditAllocationId('reversal_1', 'p', 'c');
  const base = { source: 'credit_application', triggerId: 'reversal_1', ledgerRevision: 3, paymentId: 'p', chargeId: 'c' };
  assert.throws(() => validateAllocationTraceability({ ...base, source: 'other' }, id));
  assert.throws(() => validateAllocationTraceability({ ...base, triggerId: undefined }, id));
  assert.throws(() => validateAllocationTraceability({ ...base, ledgerRevision: 0 }, id));
  assert.throws(() => validateAllocationTraceability({ ...base, ledgerRevision: 1.5 }, id));
  assert.throws(() => validateAllocationTraceability(base, 'credit_allocation_wrong'));
  assert.throws(() => validateAllocationTraceability({ triggerId: 'x', paymentId: 'p', chargeId: 'c' }, 'a'));
});

const charge = ({
  id,
  dueAtMillis = 1_000,
  amountCents = 1_000,
  paidAmountCents = 0,
  status = 'open',
} = {}) => ({ id, dueAtMillis, amountCents, paidAmountCents, status });

const payment = ({
  id,
  confirmedAtMillis = 1_000,
  availableCreditCents = 1_000,
} = {}) => ({ id, confirmedAtMillis, availableCreditCents });

test('applies enough credit to fully pay an open charge', () => {
  assert.deepEqual(
    planCreditApplication([charge({ id: 'charge-1' })], [payment({ id: 'payment-1' })]),
    {
      allocations: [{
        paymentId: 'payment-1',
        chargeId: 'charge-1',
        amountCents: 1_000,
      }],
      remainingCreditByPayment: [{ paymentId: 'payment-1', availableCreditCents: 0 }],
    },
  );
});

test('partially pays a charge when available credit is insufficient', () => {
  const partial = planCreditApplication(
    [charge({ id: 'charge-1', amountCents: 1_000, paidAmountCents: 250, status: 'partially_paid' })],
    [payment({ id: 'payment-1', availableCreditCents: 300 })],
  );
  assert.deepEqual(partial.allocations, [{
    paymentId: 'payment-1',
    chargeId: 'charge-1',
    amountCents: 300,
  }]);

  const insufficient = planCreditApplication(
    [charge({ id: 'charge-1', amountCents: 1_000 })],
    [payment({ id: 'payment-1', availableCreditCents: 300 })],
  );
  assert.deepEqual(insufficient, {
    allocations: [{
      paymentId: 'payment-1',
      chargeId: 'charge-1',
      amountCents: 300,
    }],
    remainingCreditByPayment: [{ paymentId: 'payment-1', availableCreditCents: 0 }],
  });
});

test('leaves charges and payment credit untouched when one side has no available balance', () => {
  const noCredit = planCreditApplication(
    [charge({ id: 'charge-1' })],
    [],
  );
  assert.deepEqual(noCredit, { allocations: [], remainingCreditByPayment: [] });

  const noOpenBalance = planCreditApplication(
    [
      charge({ id: 'paid', status: 'paid', paidAmountCents: 1_000 }),
      charge({ id: 'void', status: 'void' }),
    ],
    [payment({ id: 'payment-1', availableCreditCents: 300 })],
  );
  assert.deepEqual(noOpenBalance.allocations, []);
  assert.deepEqual(noOpenBalance.remainingCreditByPayment, [{
    paymentId: 'payment-1',
    availableCreditCents: 300,
  }]);
});

test('distributes several payments across several charges in FIFO order', () => {
  const plan = planCreditApplication(
    [
      charge({ id: 'newer', dueAtMillis: 2_000, amountCents: 800 }),
      charge({ id: 'older', dueAtMillis: 1_000, amountCents: 700 }),
    ],
    [
      payment({ id: 'later-payment', confirmedAtMillis: 2_000, availableCreditCents: 600 }),
      payment({ id: 'earlier-payment', confirmedAtMillis: 1_000, availableCreditCents: 700 }),
    ],
  );
  assert.deepEqual(plan.allocations, [
    { paymentId: 'earlier-payment', chargeId: 'older', amountCents: 700 },
    { paymentId: 'later-payment', chargeId: 'newer', amountCents: 600 },
  ]);
  assert.deepEqual(plan.remainingCreditByPayment, [
    { paymentId: 'earlier-payment', availableCreditCents: 0 },
    { paymentId: 'later-payment', availableCreditCents: 0 },
  ]);
});

test('uses charge ID and payment ID as deterministic FIFO tie-breakers', () => {
  const plan = planCreditApplication(
    [
      charge({ id: 'charge-b', dueAtMillis: 1 }),
      charge({ id: 'charge-a', dueAtMillis: 1 }),
    ],
    [
      payment({ id: 'payment-b', confirmedAtMillis: 1, availableCreditCents: 500 }),
      payment({ id: 'payment-a', confirmedAtMillis: 1, availableCreditCents: 500 }),
    ],
  );
  assert.deepEqual(plan.allocations, [
    { paymentId: 'payment-a', chargeId: 'charge-a', amountCents: 500 },
    { paymentId: 'payment-b', chargeId: 'charge-a', amountCents: 500 },
  ]);
});

test('rejects invalid amounts, inconsistent charge states, duplicate IDs, and unsafe totals', () => {
  assert.throws(
    () => planCreditApplication([charge({ id: 'charge', amountCents: 0 })], []),
    /invalid credit application data/,
  );
  assert.throws(
    () => planCreditApplication([], [payment({ id: 'payment', availableCreditCents: 0 })]),
    /invalid available credit data/,
  );
  assert.throws(
    () => planCreditApplication([
      charge({ id: 'charge', paidAmountCents: 1, status: 'open' }),
    ], []),
    /status does not match/,
  );
  assert.throws(
    () => planCreditApplication([
      charge({ id: 'duplicate' }),
      charge({ id: 'duplicate' }),
    ], []),
    /Duplicate charge id/,
  );
  assert.throws(
    () => planCreditApplication([], [
      payment({ id: 'first', availableCreditCents: Number.MAX_SAFE_INTEGER }),
      payment({ id: 'second', availableCreditCents: 1 }),
    ]),
    /Total available payment credit exceeds the safe integer range/,
  );
});

test('generates stable credit allocation IDs that differ by trigger', () => {
  const first = creditAllocationId('trigger-1', 'payment-1', 'charge-1');
  assert.equal(first, creditAllocationId('trigger-1', 'payment-1', 'charge-1'));
  assert.notEqual(first, creditAllocationId('trigger-2', 'payment-1', 'charge-1'));
  assert.match(first, /^credit_allocation_[a-f0-9]{64}$/);
});

test('orders reversible allocations LIFO by due date, charge ID, revision, then ID', () => {
  const allocations = [
    { id: 'old-reapplication', chargeId: 'same-charge', dueAtMillis: 1, ledgerRevision: 2 },
    { id: 'new-reapplication', chargeId: 'same-charge', dueAtMillis: 1, ledgerRevision: 3 },
    { id: 'charge-b', chargeId: 'charge-b', dueAtMillis: 1, ledgerRevision: 1 },
    { id: 'newer-date', chargeId: 'charge-a', dueAtMillis: 2, ledgerRevision: 0 },
  ];
  assert.deepEqual(
    allocations.sort(compareReversibleCreditAllocationsLifo).map(({ id }) => id),
    ['newer-date', 'new-reapplication', 'old-reapplication', 'charge-b'],
  );
  assert.ok(compareReversibleCreditAllocationsLifo(
    { id: 'z', chargeId: 'same', dueAtMillis: 1, ledgerRevision: 4 },
    { id: 'a', chargeId: 'same', dueAtMillis: 1, ledgerRevision: 4 },
  ) < 0);
});

test('treats historical allocation revisions without a revision as zero', () => {
  assert.ok(compareReversibleCreditAllocationsLifo(
    { id: 'new', chargeId: 'same', dueAtMillis: 1, ledgerRevision: 1 },
    { id: 'legacy', chargeId: 'same', dueAtMillis: 1 },
  ) < 0);
  assert.equal(compareReversibleCreditAllocationsLifo(
    { id: 'b', chargeId: 'same', dueAtMillis: 1 },
    { id: 'a', chargeId: 'same', dueAtMillis: 1, ledgerRevision: 0 },
  ), -1);
});

test('decides generation from the cursor and distinguishes resolved periods from missing charges', () => {
  const base = {
    period: '2027-04',
    familyCreatedAtMillis: Date.parse('2027-01-15T00:00:00-03:00'),
    treasuryStartPeriod: '2027-03',
  };
  assert.deepEqual(decideChargeGenerationPeriod({
    ...base,
    cursorPeriod: '2027-04',
  }), { status: 'already_resolved', period: '2027-04' });
  assert.deepEqual(decideChargeGenerationPeriod({
    ...base,
    cursorPeriod: '2027-03',
  }), { status: 'allowed', period: '2027-04' });
  assert.deepEqual(decideChargeGenerationPeriod({
    ...base,
    period: '2027-05',
    cursorPeriod: '2027-03',
  }), {
    status: 'blocked',
    period: '2027-05',
    nextExpectedPeriod: '2027-04',
  });
  assert.deepEqual(decideChargeGenerationPeriod({
    ...base,
    period: '2027-02',
    cursorPeriod: null,
  }), {
    status: 'blocked',
    period: '2027-02',
    nextExpectedPeriod: '2027-03',
  });
});

test('permits start-period generation and newly created families without a cursor', () => {
  const familyCreatedBeforeStart = Date.parse('2027-01-01T00:00:00-03:00');
  assert.deepEqual(decideChargeGenerationPeriod({
    period: '2027-03',
    cursorPeriod: null,
    familyCreatedAtMillis: familyCreatedBeforeStart,
    treasuryStartPeriod: '2027-03',
  }), { status: 'allowed', period: '2027-03' });

  assert.deepEqual(decideChargeGenerationPeriod({
    period: '2027-05',
    cursorPeriod: null,
    familyCreatedAtMillis: Date.parse('2027-04-30T23:59:59-03:00'),
    treasuryStartPeriod: '2027-03',
  }), { status: 'allowed', period: '2027-05' });
  assert.deepEqual(decideChargeGenerationPeriod({
    period: '2027-05',
    cursorPeriod: null,
    familyCreatedAtMillis: Date.parse('2027-03-31T23:00:00-03:00'),
    treasuryStartPeriod: '2027-03',
  }), {
    status: 'blocked',
    period: '2027-05',
    nextExpectedPeriod: '2027-03',
  });
});

test('a legitimately skipped period can advance the cursor without implying a charge exists', () => {
  const skippedPeriodCursor = '2027-04';
  assert.deepEqual(decideChargeGenerationPeriod({
    period: '2027-04',
    cursorPeriod: skippedPeriodCursor,
    familyCreatedAtMillis: Date.parse('2027-01-01T00:00:00-03:00'),
    treasuryStartPeriod: '2027-03',
  }), { status: 'already_resolved', period: '2027-04' });
  assert.deepEqual(decideChargeGenerationPeriod({
    period: '2027-05',
    cursorPeriod: skippedPeriodCursor,
    familyCreatedAtMillis: Date.parse('2027-01-01T00:00:00-03:00'),
    treasuryStartPeriod: '2027-03',
  }), { status: 'allowed', period: '2027-05' });
});

test('counts operation writes and merges repeated updates to the same charge', () => {
  // Charge generation: new charge + familyLedgerStates revision (2) + 2 allocations + 1 distinct updated charge.
  assert.equal(calculateFirestoreWriteCount({
    operation: 'charge_generation',
    allocationCount: 2,
    updatedChargeIds: ['older-1', 'older-1'],
  }), 5);
  assert.equal(calculateFirestoreWriteCount({
    operation: 'payment',
    allocationCount: 3,
    updatedChargeIds: ['charge-1', 'charge-1', 'charge-2'],
  }), 7);
  assert.equal(calculateFirestoreWriteCount({
    operation: 'reversal',
    allocationReversalCount: 2,
    reapplicationCount: 3,
    updatedChargeIds: ['charge-1', 'charge-1', 'charge-2'],
  }), 10);
});

test('accepts exactly 450 writes and identifies an operation exceeding the limit', () => {
  const exactLimit = calculateFirestoreWriteCount({
    operation: 'payment',
    allocationCount: MAX_FIRESTORE_TRANSACTION_WRITES - 2,
    updatedChargeIds: [],
  });
  assert.equal(exactLimit, 450);

  assert.throws(
    () => calculateFirestoreWriteCount({
      operation: 'payment',
      allocationCount: MAX_FIRESTORE_TRANSACTION_WRITES - 1,
      updatedChargeIds: [],
    }),
    (error) => (
      error instanceof FirestoreWriteLimitError
      && error.code === 'resource-exhausted'
      && error.writeCount === 451
      && error.maximumWrites === 450
    ),
  );
});
