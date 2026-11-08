import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { test } from 'node:test';

import { calculateFamilyLedger } from '../features/treasury/utils/ledger-calculator.ts';

const projectId = 'demo-efmg-treasury';
const hasFirestoreEmulator = Boolean(process.env.FIRESTORE_EMULATOR_HOST);

const adminRequest = (data) => ({
  auth: { uid: 'emulator-admin', token: { admin: true } },
  data,
});

test('manual payments follow FIFO and a reversal of the first payment keeps the ledger coherent', {
  skip: !hasFirestoreEmulator,
}, async () => {
  assert.notEqual(projectId, 'futbolguemes');
  const require = createRequire(new URL('../functions/package.json', import.meta.url));
  const { getApps, initializeApp } = require('firebase-admin/app');
  const { Timestamp, getFirestore } = require('firebase-admin/firestore');
  const {
    recordManualPaymentHandler,
    reverseManualPaymentHandler,
  } = require('./lib/treasury/ledger.js');

  if (getApps().length === 0) initializeApp({ projectId });
  const db = getFirestore();
  const familyId = `emulator-family-${randomUUID()}`;
  // The older charge has the larger ID, so FIFO must follow dueAt before ID.
  const olderChargeId = `${familyId}-b-older`;
  const newerChargeId = `${familyId}-a-newer`;
  const at = (iso) => Timestamp.fromDate(new Date(iso));
  const feeSchedule = {
    id: 'emulator-schedule',
    effectiveFrom: at('2026-01-01T03:00:00.000Z'),
    currency: 'ARS',
    oneStudentAmountCents: 10_000,
    twoStudentsAmountCents: 18_000,
    threeStudentsAmountCents: 24_000,
    additionalStudentAmountCents: 6_000,
  };
  const chargeData = (id, period, dueAt) => ({
    id,
    familyId,
    period,
    status: 'open',
    amountCents: 10_000,
    currency: 'ARS',
    feeSchedule,
    activeStudentIds: ['emulator-student'],
    activeStudentCount: 1,
    dueAt,
    createdAt: at('2026-09-01T03:00:00.000Z'),
    createdBy: 'emulator-test',
  });
  const collectionsByFamily = [
    'charges',
    'payments',
    'paymentAllocations',
    'paymentReversals',
    'paymentAllocationReversals',
  ];
  const readFamilyDocs = async (collectionName) => (
    (await db.collection(collectionName).where('familyId', '==', familyId).get()).docs
  );

  try {
    await db.collection('families').doc(familyId).set({
      id: familyId,
      status: 'active',
      createdAt: at('2026-01-01T03:00:00.000Z'),
      createdBy: 'emulator-test',
    });
    await db.collection('charges').doc(olderChargeId)
      .set(chargeData(olderChargeId, '2026-10', at('2026-10-01T03:00:00.000Z')));
    await db.collection('charges').doc(newerChargeId)
      .set(chargeData(newerChargeId, '2026-11', at('2026-11-01T03:00:00.000Z')));

    // A. FIFO payments.
    const first = await recordManualPaymentHandler(adminRequest({
      familyId,
      idempotencyKey: 'emulator-payment-1',
      amountCents: 10_000,
    }), db);

    assert.equal(first.created, true);
    assert.deepEqual(first.allocations, [{ chargeId: olderChargeId, amountCents: 10_000 }]);
    assert.equal(first.unallocatedAmountCents, 0);
    const stateAfterFirstPayment = await db.collection('familyLedgerStates').doc(familyId).get();
    assert.equal(stateAfterFirstPayment.get('revision'), 1);
    assert.equal(stateAfterFirstPayment.get('updatedBy'), 'emulator-admin');

    const second = await recordManualPaymentHandler(adminRequest({
      familyId,
      idempotencyKey: 'emulator-payment-2',
      amountCents: 10_000,
    }), db);
    assert.equal(second.created, true);
    assert.deepEqual(second.allocations, [{ chargeId: newerChargeId, amountCents: 10_000 }]);
    assert.equal(second.unallocatedAmountCents, 0);
    const stateAfterPayments = await db.collection('familyLedgerStates').doc(familyId).get();
    assert.equal(stateAfterPayments.get('revision'), 2);

    const olderPaid = (await db.collection('charges').doc(olderChargeId).get()).data();
    const newerPaid = (await db.collection('charges').doc(newerChargeId).get()).data();
    assert.equal(olderPaid.status, 'paid');
    assert.equal(newerPaid.status, 'paid');

    const secondPaymentBefore = (await db.collection('payments').doc(second.paymentId).get()).data();
    const firstPaymentBefore = (await db.collection('payments').doc(first.paymentId).get()).data();

    // B. Reversal of the first payment.
    const reversal = await reverseManualPaymentHandler(adminRequest({
      paymentId: first.paymentId,
      idempotencyKey: 'emulator-reversal-1',
      amountCents: 10_000,
      reason: 'emulator regression',
    }), db);
    assert.equal(reversal.created, true);
    assert.equal(reversal.plan.unallocatedAmountCents, 0);
    assert.equal(reversal.plan.allocationReversals.length, 1);
    assert.equal(reversal.plan.allocationReversals[0].chargeId, olderChargeId);
    assert.equal(reversal.plan.allocationReversals[0].amountCents, 10_000);
    const stateAfterReversal = await db.collection('familyLedgerStates').doc(familyId).get();
    assert.equal(stateAfterReversal.get('revision'), 3);

    const olderAfter = (await db.collection('charges').doc(olderChargeId).get()).data();
    const newerAfter = (await db.collection('charges').doc(newerChargeId).get()).data();
    assert.equal(olderAfter.status, 'open');
    assert.equal(newerAfter.status, 'paid');

    assert.deepEqual(
      (await db.collection('payments').doc(second.paymentId).get()).data(),
      secondPaymentBefore,
    );
    assert.deepEqual(
      (await db.collection('payments').doc(first.paymentId).get()).data(),
      firstPaymentBefore,
    );

    const [charges, payments, allocations, reversals, allocationReversals] = (
      await Promise.all(collectionsByFamily.map(readFamilyDocs))
    ).map((docs) => docs.map((doc) => doc.data()));
    assert.equal(allocations.length, 2);
    assert.equal(reversals.length, 1);
    assert.equal(reversals[0].paymentId, first.paymentId);
    assert.equal(allocationReversals.length, 1);
    assert.equal(allocationReversals[0].paymentReversalId, reversals[0].id);
    assert.equal(allocationReversals[0].chargeId, olderChargeId);

    const summary = calculateFamilyLedger(
      charges,
      payments,
      allocations,
      reversals,
      allocationReversals,
    );
    const entry = (id) => summary.charges.find((item) => item.charge.id === id);
    assert.equal(entry(olderChargeId).pendingAmountCents, 10_000);
    assert.equal(entry(newerChargeId).pendingAmountCents, 0);
    assert.equal(summary.totalDebtCents, 10_000);
    assert.equal(summary.availableCreditCents, 0);
    assert.equal(summary.netBalanceCents, -10_000);
  } finally {
    const refs = [];
    for (const collectionName of collectionsByFamily) {
      refs.push(...(await readFamilyDocs(collectionName)).map((doc) => doc.ref));
    }
    const payments = await readFamilyDocs('payments');
    refs.push(...payments.map((doc) => db.collection('paymentReversalStates').doc(doc.id)));
    refs.push(db.collection('familyLedgerStates').doc(familyId));
    refs.push(db.collection('families').doc(familyId));
    await Promise.all(refs.map((ref) => ref.delete()));
  }
});

test('monthly charge generation increments its family revision once and stays idempotent', {
  skip: !hasFirestoreEmulator,
}, async () => {
  assert.notEqual(projectId, 'futbolguemes');
  const require = createRequire(new URL('../functions/package.json', import.meta.url));
  const { getApps, initializeApp } = require('firebase-admin/app');
  const { Timestamp, getFirestore } = require('firebase-admin/firestore');
  const { createFamilyChargeForPeriod } = require('./lib/treasury/ledger.js');
  const { monthlyChargeId } = require('./lib/treasury/monthly-charges-domain.js');

  if (getApps().length === 0) initializeApp({ projectId });
  const db = getFirestore();
  const familyId = `emulator-charge-${randomUUID()}`;
  const studentId = `${familyId}-student`;
  const scheduleId = `${familyId}-schedule`;
  const chargeId = monthlyChargeId(familyId, '2027-10');
  const at = (iso) => Timestamp.fromDate(new Date(iso));
  const familyRef = db.collection('families').doc(familyId);
  const studentRef = db.collection('administrativeStudents').doc(studentId);
  const scheduleRef = db.collection('feeSchedules').doc(scheduleId);
  const chargeRef = db.collection('charges').doc(chargeId);
  const ledgerStateRef = db.collection('familyLedgerStates').doc(familyId);

  try {
    await Promise.all([
      familyRef.set({
        id: familyId,
        status: 'active',
        createdAt: at('2026-01-01T03:00:00.000Z'),
        createdBy: 'emulator-test',
      }),
      studentRef.set({
        id: studentId,
        familyId,
        status: 'active',
        enrollmentDate: at('2026-01-01T03:00:00.000Z'),
      }),
      scheduleRef.set({
        id: scheduleId,
        effectiveFrom: at('2026-01-01T03:00:00.000Z'),
        currency: 'ARS',
        oneStudentAmountCents: 8_000,
        twoStudentsAmountCents: 16_000,
        threeStudentsAmountCents: 20_000,
        additionalStudentAmountCents: 4_000,
      }),
    ]);

    const first = await createFamilyChargeForPeriod(
      db,
      familyId,
      '2027-10',
      'emulator-admin',
      '2027-10',
      scheduleId,
    );
    assert.equal(first.created, true);
    assert.equal((await chargeRef.get()).get('amountCents'), 8_000);
    assert.equal((await ledgerStateRef.get()).get('revision'), 1);

    const repeated = await createFamilyChargeForPeriod(
      db,
      familyId,
      '2027-10',
      'emulator-admin',
      '2027-10',
      scheduleId,
    );
    assert.equal(repeated.created, false);
    assert.equal((await ledgerStateRef.get()).get('revision'), 1);
  } finally {
    await Promise.all([
      chargeRef.delete(),
      ledgerStateRef.delete(),
      familyRef.delete(),
      studentRef.delete(),
      scheduleRef.delete(),
    ]);
  }
});

const ledgerCollections = [
  'charges',
  'payments',
  'paymentAllocations',
  'paymentReversals',
  'paymentAllocationReversals',
];

async function createIdempotencyFixture({ chargeCount = 2 } = {}) {
  assert.notEqual(projectId, 'futbolguemes');
  const require = createRequire(new URL('../functions/package.json', import.meta.url));
  const { getApps, initializeApp } = require('firebase-admin/app');
  const { Timestamp, getFirestore } = require('firebase-admin/firestore');
  const handlers = require('./lib/treasury/ledger.js');

  if (getApps().length === 0) initializeApp({ projectId });
  const db = getFirestore();
  const familyId = `emulator-idem-${randomUUID()}`;
  const olderChargeId = `${familyId}-older`;
  const newerChargeId = `${familyId}-newer`;
  const at = (iso) => Timestamp.fromDate(new Date(iso));
  const feeSchedule = {
    id: 'emulator-schedule',
    effectiveFrom: at('2026-01-01T03:00:00.000Z'),
    currency: 'ARS',
    oneStudentAmountCents: 10_000,
    twoStudentsAmountCents: 18_000,
    threeStudentsAmountCents: 24_000,
    additionalStudentAmountCents: 6_000,
  };
  const chargeData = (id, period, dueAt) => ({
    id,
    familyId,
    period,
    status: 'open',
    amountCents: 10_000,
    currency: 'ARS',
    feeSchedule,
    activeStudentIds: ['emulator-student'],
    activeStudentCount: 1,
    dueAt,
    createdAt: at('2026-09-01T03:00:00.000Z'),
    createdBy: 'emulator-test',
  });
  const readFamilyDocs = async (collectionName) => (
    (await db.collection(collectionName).where('familyId', '==', familyId).get()).docs
  );

  await db.collection('families').doc(familyId).set({
    id: familyId,
    status: 'active',
    createdAt: at('2026-01-01T03:00:00.000Z'),
    createdBy: 'emulator-test',
  });
  await db.collection('charges').doc(olderChargeId)
    .set(chargeData(olderChargeId, '2026-10', at('2026-10-01T03:00:00.000Z')));
  if (chargeCount > 1) {
    await db.collection('charges').doc(newerChargeId)
      .set(chargeData(newerChargeId, '2026-11', at('2026-11-01T03:00:00.000Z')));
  }

  // Full persisted state of the family's ledger, including reversal states.
  async function snapshot() {
    const docs = {};
    const counts = {};
    for (const collectionName of ledgerCollections) {
      const entries = (await readFamilyDocs(collectionName))
        .map((doc) => ({ id: doc.id, data: doc.data() }))
        .sort((left, right) => (left.id < right.id ? -1 : 1));
      docs[collectionName] = entries;
      counts[collectionName] = entries.length;
    }
    const states = [];
    for (const payment of docs.payments) {
      const state = await db.collection('paymentReversalStates').doc(payment.id).get();
      if (state.exists) states.push({ id: state.id, data: state.data() });
    }
    docs.paymentReversalStates = states;
    counts.paymentReversalStates = states.length;
    const ledgerState = await db.collection('familyLedgerStates').doc(familyId).get();
    docs.familyLedgerStates = ledgerState.exists
      ? [{ id: ledgerState.id, data: ledgerState.data() }]
      : [];
    counts.familyLedgerStates = docs.familyLedgerStates.length;
    return { docs, counts };
  }

  function ledger(state) {
    const plain = (collectionName) => state.docs[collectionName].map((entry) => entry.data);
    return calculateFamilyLedger(
      plain('charges'),
      plain('payments'),
      plain('paymentAllocations'),
      plain('paymentReversals'),
      plain('paymentAllocationReversals'),
    );
  }

  async function cleanup() {
    const refs = [];
    for (const collectionName of ledgerCollections) {
      refs.push(...(await readFamilyDocs(collectionName)).map((doc) => doc.ref));
    }
    const payments = await readFamilyDocs('payments');
    refs.push(...payments.map((doc) => db.collection('paymentReversalStates').doc(doc.id)));
    refs.push(db.collection('familyLedgerStates').doc(familyId));
    refs.push(db.collection('families').doc(familyId));
    await Promise.all(refs.map((ref) => ref.delete()));
  }

  return {
    db,
    familyId,
    olderChargeId,
    newerChargeId,
    snapshot,
    ledger,
    cleanup,
    recordPayment: (data) => handlers.recordManualPaymentHandler(
      adminRequest({ familyId, ...data }),
      db,
    ),
    reversePayment: (data) => handlers.reverseManualPaymentHandler(adminRequest(data), db),
  };
}

const byChargeId = (allocations) => [...allocations].sort((left, right) => (
  left.chargeId < right.chargeId ? -1 : 1
));

test('repeating recordManualPayment with the same key returns the stored result without writes', {
  skip: !hasFirestoreEmulator,
}, async (t) => {
  const fixture = await createIdempotencyFixture();
  try {
    const request = { idempotencyKey: 'emulator-idem-payment', amountCents: 15_000 };
    const first = await fixture.recordPayment(request);
    assert.equal(first.created, true);
    assert.deepEqual(byChargeId(first.allocations), byChargeId([
      { chargeId: fixture.olderChargeId, amountCents: 10_000 },
      { chargeId: fixture.newerChargeId, amountCents: 5_000 },
    ]));
    assert.equal(first.unallocatedAmountCents, 0);

    const before = await fixture.snapshot();
    t.diagnostic(`payment before repeat: ${JSON.stringify(before.counts)}`);
    assert.equal(before.counts.payments, 1);
    assert.equal(before.counts.paymentAllocations, 2);
    assert.equal(before.docs.familyLedgerStates[0].data.revision, 1);

    const repeated = await fixture.recordPayment(request);
    const after = await fixture.snapshot();
    t.diagnostic(`payment after repeat: ${JSON.stringify(after.counts)}`);

    assert.equal(repeated.created, false);
    assert.equal(repeated.paymentId, first.paymentId);
    assert.deepEqual(byChargeId(repeated.allocations), byChargeId(first.allocations));
    assert.equal(repeated.unallocatedAmountCents, first.unallocatedAmountCents);
    assert.deepEqual(after, before);
    const statuses = Object.fromEntries(
      after.docs.charges.map((entry) => [entry.id, entry.data.status]),
    );
    assert.equal(statuses[fixture.olderChargeId], 'paid');
    assert.equal(statuses[fixture.newerChargeId], 'partially_paid');
    assert.equal(fixture.ledger(after).totalDebtCents, 5_000);
  } finally {
    await fixture.cleanup();
  }
});

test('repeating reverseManualPayment with the same key does not duplicate reversals', {
  skip: !hasFirestoreEmulator,
}, async (t) => {
  const fixture = await createIdempotencyFixture();
  try {
    const payment = await fixture.recordPayment({
      idempotencyKey: 'emulator-idem-payment',
      amountCents: 15_000,
    });
    const request = {
      paymentId: payment.paymentId,
      idempotencyKey: 'emulator-idem-reversal',
      amountCents: 12_000,
      reason: 'emulator idempotency',
    };
    const first = await fixture.reversePayment(request);
    assert.equal(first.created, true);
    // LIFO: the newer charge is reversed first (5,000), then 7,000 of the older one.
    assert.deepEqual(first.plan.allocationReversals.map((item) => [item.chargeId, item.amountCents]), [
      [fixture.newerChargeId, 5_000],
      [fixture.olderChargeId, 7_000],
    ]);

    const before = await fixture.snapshot();
    t.diagnostic(`reversal before repeat: ${JSON.stringify(before.counts)}`);
    assert.equal(before.counts.paymentReversals, 1);
    assert.equal(before.counts.paymentAllocationReversals, 2);
    assert.equal(before.docs.paymentReversalStates[0].data.totalReversedAmountCents, 12_000);
    assert.equal(before.docs.familyLedgerStates[0].data.revision, 2);
    const summaryBefore = fixture.ledger(before);

    const repeated = await fixture.reversePayment(request);
    const after = await fixture.snapshot();
    t.diagnostic(`reversal after repeat: ${JSON.stringify(after.counts)}`);

    assert.equal(repeated.created, false);
    assert.equal(repeated.reversalId, first.reversalId);
    assert.equal(repeated.unallocatedAmountCents, 0);
    assert.deepEqual(
      repeated.allocationReversals.map((item) => [item.chargeId, item.amountCents]).sort(),
      first.plan.allocationReversals.map((item) => [item.chargeId, item.amountCents]).sort(),
    );
    assert.deepEqual(after, before);
    assert.equal(after.docs.paymentReversalStates[0].data.totalReversedAmountCents, 12_000);

    const summaryAfter = fixture.ledger(after);
    assert.equal(summaryAfter.totalDebtCents, summaryBefore.totalDebtCents);
    assert.equal(summaryAfter.availableCreditCents, summaryBefore.availableCreditCents);
    assert.equal(summaryAfter.netBalanceCents, summaryBefore.netBalanceCents);
    assert.equal(summaryAfter.totalDebtCents, 17_000);
    assert.equal(summaryAfter.availableCreditCents, 0);
    assert.equal(summaryAfter.netBalanceCents, -17_000);
  } finally {
    await fixture.cleanup();
  }
});

test('reusing an idempotency key with different data is rejected without changing the ledger', {
  skip: !hasFirestoreEmulator,
}, async (t) => {
  const fixture = await createIdempotencyFixture();
  try {
    const payment = await fixture.recordPayment({
      idempotencyKey: 'emulator-idem-payment',
      amountCents: 15_000,
    });
    const reversalRequest = {
      paymentId: payment.paymentId,
      idempotencyKey: 'emulator-idem-reversal',
      amountCents: 4_000,
      reason: 'emulator idempotency',
    };
    await fixture.reversePayment(reversalRequest);

    const before = await fixture.snapshot();
    t.diagnostic(`key reuse before: ${JSON.stringify(before.counts)}`);

    await assert.rejects(
      fixture.recordPayment({ idempotencyKey: 'emulator-idem-payment', amountCents: 20_000 }),
      (error) => error.code === 'already-exists',
    );
    await assert.rejects(
      fixture.reversePayment({ ...reversalRequest, amountCents: 5_000 }),
      (error) => error.code === 'already-exists',
    );
    await assert.rejects(
      fixture.reversePayment({ ...reversalRequest, reason: 'different reason' }),
      (error) => error.code === 'already-exists',
    );

    const after = await fixture.snapshot();
    t.diagnostic(`key reuse after: ${JSON.stringify(after.counts)}`);
    assert.deepEqual(after, before);
  } finally {
    await fixture.cleanup();
  }
});

// Only an aborted transaction (retries exhausted) is a legitimate concurrency rejection.
const isTransactionConflict = (error) => (
  error?.code === 10 || error?.code === 'aborted' || /ABORTED|contention/i.test(String(error?.message))
);

function describeSettled(results) {
  return JSON.stringify(results.map((result) => (
    result.status === 'fulfilled'
      ? { status: 'fulfilled', value: result.value }
      : { status: 'rejected', code: result.reason?.code, message: String(result.reason?.message) }
  )));
}

function assertOnlyConflictRejections(results) {
  for (const result of results) {
    if (result.status === 'rejected') {
      assert.ok(
        isTransactionConflict(result.reason),
        `unexpected rejection: ${result.reason?.code} ${result.reason?.message}`,
      );
    }
  }
}

test('concurrent payments with different keys never allocate more than the charge amount', {
  skip: !hasFirestoreEmulator,
}, async (t) => {
  const fixture = await createIdempotencyFixture({ chargeCount: 1 });
  try {
    assert.equal((await fixture.snapshot()).docs.familyLedgerStates.length, 0);
    const results = await Promise.allSettled([
      fixture.recordPayment({ idempotencyKey: 'concurrent-payment-1', amountCents: 10_000 }),
      fixture.recordPayment({ idempotencyKey: 'concurrent-payment-2', amountCents: 10_000 }),
    ]);
    t.diagnostic(`results: ${describeSettled(results)}`);
    assertOnlyConflictRejections(results);
    const fulfilled = results.filter((result) => result.status === 'fulfilled');
    assert.ok(fulfilled.length >= 1, 'at least one payment must complete');

    const state = await fixture.snapshot();
    t.diagnostic(`persisted: ${JSON.stringify(state.counts)}`);
    assert.equal(state.counts.payments, fulfilled.length);
    assert.equal(state.docs.familyLedgerStates.length, 1);
    assert.equal(state.docs.familyLedgerStates[0].data.revision, fulfilled.length);
    assert.ok(state.docs.payments.every((entry) => entry.data.status === 'confirmed'));

    const paymentIds = new Set(state.docs.payments.map((entry) => entry.id));
    const allocatedCents = state.docs.paymentAllocations.reduce((sum, entry) => {
      assert.ok(paymentIds.has(entry.data.paymentId), 'allocation must reference a confirmed payment');
      assert.equal(entry.data.chargeId, fixture.olderChargeId);
      return sum + entry.data.amountCents;
    }, 0);
    assert.equal(allocatedCents, 10_000);
    assert.equal(state.docs.charges[0].data.status, 'paid');

    // Whichever payment ran second keeps its whole amount as unallocated credit.
    const unallocatedCents = fulfilled.reduce((sum, result) => sum + result.value.unallocatedAmountCents, 0);
    assert.equal(unallocatedCents, fulfilled.length * 10_000 - 10_000);

    const summary = fixture.ledger(state);
    t.diagnostic(`ledger: ${JSON.stringify({
      debt: summary.totalDebtCents,
      credit: summary.availableCreditCents,
      net: summary.netBalanceCents,
    })}`);
    assert.equal(summary.totalDebtCents, 0);
    assert.equal(summary.availableCreditCents, unallocatedCents);
    assert.equal(summary.netBalanceCents, unallocatedCents);
  } finally {
    await fixture.cleanup();
  }
});

test('concurrent payments with the same key create a single payment', {
  skip: !hasFirestoreEmulator,
}, async (t) => {
  const fixture = await createIdempotencyFixture({ chargeCount: 1 });
  try {
    const request = { idempotencyKey: 'concurrent-same-key', amountCents: 10_000 };
    const results = await Promise.allSettled([
      fixture.recordPayment(request),
      fixture.recordPayment(request),
    ]);
    t.diagnostic(`results: ${describeSettled(results)}`);
    assertOnlyConflictRejections(results);
    const fulfilled = results.filter((result) => result.status === 'fulfilled');
    assert.ok(fulfilled.length >= 1);
    assert.equal(fulfilled.filter((result) => result.value.created).length, 1);
    for (const result of fulfilled) {
      assert.deepEqual(result.value.allocations, [
        { chargeId: fixture.olderChargeId, amountCents: 10_000 },
      ]);
      assert.equal(result.value.unallocatedAmountCents, 0);
      assert.equal(result.value.paymentId, fulfilled[0].value.paymentId);
    }

    const state = await fixture.snapshot();
    t.diagnostic(`persisted: ${JSON.stringify(state.counts)}`);
    assert.equal(state.counts.payments, 1);
    assert.equal(state.counts.paymentAllocations, 1);
    assert.equal(state.docs.familyLedgerStates[0].data.revision, 1);
    assert.equal(state.docs.paymentAllocations[0].data.amountCents, 10_000);
    assert.equal(state.docs.charges[0].data.status, 'paid');

    const summary = fixture.ledger(state);
    assert.equal(summary.totalDebtCents, 0);
    assert.equal(summary.availableCreditCents, 0);
    assert.equal(summary.netBalanceCents, 0);
  } finally {
    await fixture.cleanup();
  }
});

test('concurrent payment and reversal serialize through the same family revision', {
  skip: !hasFirestoreEmulator,
}, async (t) => {
  const fixture = await createIdempotencyFixture();
  try {
    const original = await fixture.recordPayment({
      idempotencyKey: 'payment-reversal-serialization-original',
      amountCents: 15_000,
    });
    const results = await Promise.allSettled([
      fixture.recordPayment({
        idempotencyKey: 'payment-reversal-serialization-new',
        amountCents: 5_000,
      }),
      fixture.reversePayment({
        paymentId: original.paymentId,
        idempotencyKey: 'payment-reversal-serialization-reversal',
        amountCents: 5_000,
        reason: 'emulator serialization',
      }),
    ]);
    t.diagnostic(`results: ${describeSettled(results)}`);
    assertOnlyConflictRejections(results);
    const fulfilled = results.filter((result) => result.status === 'fulfilled');
    assert.ok(fulfilled.length >= 1);

    const state = await fixture.snapshot();
    assert.equal(state.docs.familyLedgerStates[0].data.revision, 1 + fulfilled.length);
    assert.equal(state.counts.payments, 1 + Number(results[0].status === 'fulfilled'));
    assert.equal(state.counts.paymentReversals, Number(results[1].status === 'fulfilled'));
    assert.equal(state.docs.paymentReversalStates.length, Number(results[1].status === 'fulfilled'));

    const summary = fixture.ledger(state);
    assert.equal(summary.netBalanceCents, summary.availableCreditCents - summary.totalDebtCents);
  } finally {
    await fixture.cleanup();
  }
});

test('failed ledger operation leaves an existing family revision unchanged', {
  skip: !hasFirestoreEmulator,
}, async () => {
  const require = createRequire(new URL('../functions/package.json', import.meta.url));
  const { Timestamp } = require('firebase-admin/firestore');
  const fixture = await createIdempotencyFixture({ chargeCount: 1 });
  try {
    const ledgerStateRef = fixture.db.collection('familyLedgerStates').doc(fixture.familyId);
    await ledgerStateRef.set({
      familyId: fixture.familyId,
      revision: 4,
      updatedAt: Timestamp.now(),
    });
    await fixture.db.collection('families').doc(fixture.familyId).update({ status: 'archived' });

    await assert.rejects(
      fixture.recordPayment({ idempotencyKey: 'failed-ledger-operation', amountCents: 100 }),
      /Payments can only be recorded for active families/,
    );
    const state = await ledgerStateRef.get();
    assert.equal(state.get('revision'), 4);
    assert.equal((await fixture.snapshot()).counts.payments, 0);
  } finally {
    await fixture.cleanup();
  }
});

test('different families maintain independent ledger revisions', {
  skip: !hasFirestoreEmulator,
}, async () => {
  const [left, right] = await Promise.all([
    createIdempotencyFixture({ chargeCount: 1 }),
    createIdempotencyFixture({ chargeCount: 1 }),
  ]);
  try {
    await Promise.all([
      left.recordPayment({ idempotencyKey: 'independent-family-payment', amountCents: 2_000 }),
      right.recordPayment({ idempotencyKey: 'independent-family-payment', amountCents: 3_000 }),
    ]);
    const [leftState, rightState] = await Promise.all([
      left.snapshot(),
      right.snapshot(),
    ]);
    assert.equal(leftState.docs.familyLedgerStates[0].id, left.familyId);
    assert.equal(rightState.docs.familyLedgerStates[0].id, right.familyId);
    assert.equal(leftState.docs.familyLedgerStates[0].data.revision, 1);
    assert.equal(rightState.docs.familyLedgerStates[0].data.revision, 1);
    assert.notEqual(left.familyId, right.familyId);
  } finally {
    await Promise.all([left.cleanup(), right.cleanup()]);
  }
});

test('concurrent partial reversals never exceed the original payment', {
  skip: !hasFirestoreEmulator,
}, async (t) => {
  const fixture = await createIdempotencyFixture();
  try {
    const payment = await fixture.recordPayment({
      idempotencyKey: 'concurrent-reversal-payment',
      amountCents: 15_000,
    });
    const reverse = (key, amountCents) => fixture.reversePayment({
      paymentId: payment.paymentId,
      idempotencyKey: key,
      amountCents,
      reason: 'emulator concurrency',
    });
    const requested = [5_000, 6_000];
    const results = await Promise.allSettled([
      reverse('concurrent-reversal-1', requested[0]),
      reverse('concurrent-reversal-2', requested[1]),
    ]);
    t.diagnostic(`results: ${describeSettled(results)}`);
    assertOnlyConflictRejections(results);
    const fulfilledAmounts = results
      .map((result, index) => (result.status === 'fulfilled' ? requested[index] : 0));
    const reversedCents = fulfilledAmounts.reduce((sum, amount) => sum + amount, 0);
    assert.ok(reversedCents > 0, 'at least one reversal must complete');

    const state = await fixture.snapshot();
    t.diagnostic(`persisted: ${JSON.stringify(state.counts)}`);
    assert.equal(state.counts.payments, 1);
    assert.equal(state.counts.paymentReversals, fulfilledAmounts.filter(Boolean).length);
    assert.equal(
      state.docs.paymentReversals.reduce((sum, entry) => sum + entry.data.amountCents, 0),
      reversedCents,
    );
    assert.ok(reversedCents <= 15_000);
    assert.equal(state.docs.paymentReversalStates[0].data.totalReversedAmountCents, reversedCents);
    assert.equal(
      state.docs.paymentAllocationReversals.reduce((sum, entry) => sum + entry.data.amountCents, 0),
      reversedCents,
    );
    const originalPayment = state.docs.payments[0].data;
    assert.equal(originalPayment.amountCents, 15_000);
    assert.equal(originalPayment.status, 'confirmed');

    // The whole payment was allocated, so every reversed cent becomes debt again.
    const summary = fixture.ledger(state);
    t.diagnostic(`ledger: ${JSON.stringify({
      debt: summary.totalDebtCents,
      credit: summary.availableCreditCents,
      net: summary.netBalanceCents,
    })}`);
    assert.equal(summary.totalDebtCents, 20_000 - (15_000 - reversedCents));
    assert.equal(summary.availableCreditCents, 0);
    assert.equal(summary.netBalanceCents, -summary.totalDebtCents);
  } finally {
    await fixture.cleanup();
  }
});
