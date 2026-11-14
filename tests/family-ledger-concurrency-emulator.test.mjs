import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { test } from 'node:test';

const projectId = 'demo-efmg-treasury';
const hasFirestoreEmulator = Boolean(process.env.FIRESTORE_EMULATOR_HOST);
const require = createRequire(new URL('../functions/package.json', import.meta.url));
const ROUNDS = Number(process.env.CONCURRENCY_ROUNDS ?? 3);

const adminRequest = (data) => ({
  auth: { uid: 'emulator-admin', token: { admin: true } },
  data,
});

const isTransactionConflict = (error) => (
  error?.code === 10 || error?.code === 'aborted' || /ABORTED|contention/i.test(String(error?.message))
);

async function createFixture() {
  assert.notEqual(projectId, 'futbolguemes');
  const { getApps, initializeApp } = require('firebase-admin/app');
  const { Timestamp, getFirestore } = require('firebase-admin/firestore');
  const {
    recordManualPaymentHandler,
    reverseManualPaymentHandler,
    createFamilyChargeForPeriod,
  } = require('./lib/treasury/ledger.js');
  const { summarizeFamilyLedger } = require('./lib/treasury/family-summary.js');
  const { loadAndValidateFamilyLedger } = require('./lib/treasury/ledger-state.js');

  if (getApps().length === 0) initializeApp({ projectId });
  const db = getFirestore();
  const familyId = `emulator-concurrency-${randomUUID()}`;
  const scheduleId = `${familyId}-schedule`;
  const studentId = `${familyId}-student`;
  const at = (iso) => Timestamp.fromDate(new Date(iso));
  const stateRef = db.collection('familyLedgerStates').doc(familyId);

  await Promise.all([
    db.collection('families').doc(familyId).set({
      id: familyId,
      status: 'active',
      createdAt: at('2026-01-01T03:00:00.000Z'),
      createdBy: 'emulator-test',
    }),
    db.collection('administrativeStudents').doc(studentId).set({
      id: studentId,
      familyId,
      status: 'active',
      enrollmentDate: at('2026-01-01T03:00:00.000Z'),
    }),
    db.collection('feeSchedules').doc(scheduleId).set({
      id: scheduleId,
      effectiveFrom: at('2026-01-01T03:00:00.000Z'),
      currency: 'ARS',
      oneStudentAmountCents: 8_000,
      twoStudentsAmountCents: 16_000,
      threeStudentsAmountCents: 20_000,
      additionalStudentAmountCents: 4_000,
    }),
  ]);

  const seedCharge = (id, dueIso, amountCents) => db.collection('charges').doc(id).set({
    id,
    familyId,
    period: dueIso.slice(0, 7),
    status: 'open',
    amountCents,
    currency: 'ARS',
    dueAt: at(dueIso),
    createdAt: at('2026-01-01T03:00:00.000Z'),
    createdBy: 'emulator-test',
  });
  const pay = (idempotencyKey, amountCents) => recordManualPaymentHandler(
    adminRequest({ familyId, idempotencyKey, amountCents }),
    db,
  );
  const reverse = (paymentId, idempotencyKey, amountCents) => reverseManualPaymentHandler(
    adminRequest({ paymentId, idempotencyKey, amountCents, reason: 'emulator test' }),
    db,
  );
  const generate = (period) => createFamilyChargeForPeriod(
    db,
    familyId,
    period,
    'emulator-admin',
    period,
    scheduleId,
  );

  const count = async (name) => (await db.collection(name).where('familyId', '==', familyId).get()).size;

  // Operations are started together; each outcome is recorded, and only Firestore
  // contention is retried (as a client would). Any other rejection is a real result.
  async function race(operations) {
    const log = [];
    const results = await Promise.allSettled(operations.map(async ({ label, run }) => {
      let attempts = 1;
      for (;;) {
        try {
          const value = await run();
          log.push({ label, outcome: 'fulfilled', attempts });
          return value;
        } catch (error) {
          if (isTransactionConflict(error) && attempts < 5) {
            attempts += 1;
            continue;
          }
          log.push({
            label,
            outcome: 'rejected',
            attempts,
            code: error?.code,
            conflict: isTransactionConflict(error),
            message: String(error?.message),
          });
          throw error;
        }
      }
    }));
    return { results, log };
  }

  // Loads the persisted ledger and recomputes the summary independently of the stored one.
  async function verify({ expected, revision, label }) {
    const state = (await stateRef.get()).data();
    assert.equal(state.revision, revision, `${label}: ledger revision`);
    assert.equal(state.summary.revision, state.revision, `${label}: summary.revision`);
    const persisted = await db.runTransaction(async (transaction) => {
      const ledger = await loadAndValidateFamilyLedger(transaction, db, familyId);
      return summarizeFamilyLedger(ledger, familyId);
    }, { readOnly: true });
    assert.equal(state.summary.debtCents, persisted.debtCents, `${label}: debt`);
    assert.equal(state.summary.creditCents, persisted.creditCents, `${label}: credit`);
    assert.equal(state.summary.openChargeCount, persisted.openChargeCount, `${label}: open charges`);
    assert.equal(
      state.summary.nextDueAt?.toMillis() ?? null,
      persisted.nextDueAt?.toMillis() ?? null,
      `${label}: nextDueAt`,
    );
    if (expected) {
      assert.equal(persisted.debtCents, expected.debtCents, `${label}: expected debt`);
      assert.equal(persisted.creditCents, expected.creditCents, `${label}: expected credit`);
      assert.equal(persisted.openChargeCount, expected.openChargeCount, `${label}: expected open count`);
    }

    // Money conservation from raw documents, using net amounts.
    const read = async (name) => (await db.collection(name).where('familyId', '==', familyId).get())
      .docs.map((doc) => doc.data());
    const [payments, allocations, reversals, allocationReversals] = await Promise.all([
      read('payments'), read('paymentAllocations'), read('paymentReversals'), read('paymentAllocationReversals'),
    ]);
    const sum = (items) => items.reduce((total, item) => total + item.amountCents, 0);
    const netAllocated = sum(allocations) - sum(allocationReversals);
    assert.equal(
      sum(payments) - sum(reversals),
      netAllocated + persisted.creditCents,
      `${label}: confirmed - reversed must equal net allocated + credit`,
    );
    return { state, persisted };
  }

  async function cleanup() {
    const payments = await db.collection('payments').where('familyId', '==', familyId).get();
    await Promise.all(payments.docs.map((doc) => db.collection('paymentReversalStates').doc(doc.id).delete()));
    for (const name of [
      'charges', 'payments', 'paymentAllocations', 'paymentReversals', 'paymentAllocationReversals',
    ]) {
      const snapshot = await db.collection(name).where('familyId', '==', familyId).get();
      await Promise.all(snapshot.docs.map((doc) => doc.ref.delete()));
    }
    await Promise.all([
      stateRef.delete(),
      db.collection('families').doc(familyId).delete(),
      db.collection('administrativeStudents').doc(studentId).delete(),
      db.collection('feeSchedules').doc(scheduleId).delete(),
    ]);
  }

  return {
    db, familyId, at, stateRef, seedCharge, pay, reverse, generate, count, race, verify, cleanup,
  };
}

const scenario = (name, body) => {
  for (let round = 1; round <= ROUNDS; round += 1) {
    test(`${name} [round ${round}/${ROUNDS}]`, { skip: !hasFirestoreEmulator }, async () => {
      const fixture = await createFixture();
      try {
        await body(fixture);
      } finally {
        await fixture.cleanup();
      }
    });
  }
};

const allFulfilled = (results, log) => assert.deepEqual(
  results.map((item) => item.status),
  results.map(() => 'fulfilled'),
  JSON.stringify(log),
);

scenario('two simultaneous payments for the same family', async (f) => {
  await f.seedCharge('c1', '2026-01-01T03:00:00.000Z', 8_000);
  const { results, log } = await f.race([
    { label: 'pay-a', run: () => f.pay('a', 5_000) },
    { label: 'pay-b', run: () => f.pay('b', 5_000) },
  ]);
  allFulfilled(results, log);
  assert.equal(await f.count('payments'), 2);
  assert.equal(await f.count('paymentAllocations'), 2);
  assert.notEqual(results[0].value.paymentId, results[1].value.paymentId);
  const { state } = await f.verify({
    expected: { debtCents: 0, creditCents: 2_000, openChargeCount: 0 },
    revision: 2,
    label: 'two payments',
  });
  assert.equal(state.summary.nextDueAt, null);
  assert.equal((await f.db.collection('charges').doc('c1').get()).get('status'), 'paid');
});

scenario('simultaneous payment and blocked charge generation', async (f) => {
  await f.seedCharge('c1', '2026-01-01T03:00:00.000Z', 8_000);

  const { results, log } = await f.race([
    { label: 'pay', run: () => f.pay('p', 10_000) },
    { label: 'generate', run: () => f.generate('2027-10') },
  ]);

  assert.equal(results[0].status, 'fulfilled', JSON.stringify(log));
  assert.equal(results[1].status, 'rejected', JSON.stringify(log));
  assert.equal(results[1].reason.code, 'failed-precondition', JSON.stringify(log));
  assert.match(
    results[1].reason.message,
    /Ordinary charge generation is blocked/,
  );

  assert.equal(await f.count('payments'), 1);
  assert.equal(await f.count('charges'), 1);
  assert.equal(await f.count('paymentAllocations'), 1);

  await f.verify({
    expected: { debtCents: 0, creditCents: 2_000, openChargeCount: 0 },
    revision: 1,
    label: 'payment with blocked generation',
  });

  assert.equal(
    (await f.db.collection('charges').doc('c1').get()).get('status'),
    'paid',
  );
});
scenario('simultaneous blocked charge generations preserve credit', async (f) => {
  await f.pay('seed-credit', 20_000);

  const { results, log } = await f.race([
    { label: 'charge-oct', run: () => f.generate('2027-10') },
    { label: 'charge-nov', run: () => f.generate('2027-11') },
  ]);

  for (const result of results) {
    assert.equal(result.status, 'rejected', JSON.stringify(log));
    assert.equal(result.reason.code, 'failed-precondition', JSON.stringify(log));
    assert.match(result.reason.message, /Ordinary charge generation is blocked/);
  }

  assert.equal(await f.count('payments'), 1);
  assert.equal(await f.count('charges'), 0);
  assert.equal(await f.count('paymentAllocations'), 0);

  await f.verify({
    expected: { debtCents: 0, creditCents: 20_000, openChargeCount: 0 },
    revision: 1,
    label: 'blocked generations preserve credit',
  });
});
scenario('simultaneous payment and reversal of another payment', async (f) => {
  await f.seedCharge('c1', '2026-01-01T03:00:00.000Z', 3_000);
  const first = await f.pay('first', 8_000);
  const { results, log } = await f.race([
    { label: 'pay', run: () => f.pay('second', 2_000) },
    { label: 'reverse', run: () => f.reverse(first.paymentId, 'rev-1', 5_000) },
  ]);
  allFulfilled(results, log);
  assert.equal(await f.count('payments'), 2);
  assert.equal(await f.count('paymentReversals'), 1);
  // 8000 - 3000 allocated - 5000 reversed leaves 0; the new 2000 is credit in either order.
  await f.verify({
    expected: { debtCents: 0, creditCents: 2_000, openChargeCount: 0 },
    revision: 3,
    label: 'payment and reversal',
  });
});

scenario('two concurrent reversals that together exceed the payment: exactly one wins, no partial writes', async (f) => {
  const payment = await f.pay('p', 8_000);
  const { results, log } = await f.race([
    { label: 'reverse-a', run: () => f.reverse(payment.paymentId, 'rev-a', 5_000) },
    { label: 'reverse-b', run: () => f.reverse(payment.paymentId, 'rev-b', 5_000) },
  ]);
  const fulfilled = results.filter((item) => item.status === 'fulfilled');
  const rejected = results.filter((item) => item.status === 'rejected');
  assert.equal(fulfilled.length, 1, JSON.stringify(log));
  assert.equal(rejected.length, 1, JSON.stringify(log));
  assert.equal(rejected[0].reason.code, 'failed-precondition', JSON.stringify(log));
  assert.equal(await f.count('paymentReversals'), 1);
  assert.equal(
    (await f.db.collection('paymentReversalStates').doc(payment.paymentId).get()).get('totalReversedAmountCents'),
    5_000,
  );
  await f.verify({
    expected: { debtCents: 0, creditCents: 3_000, openChargeCount: 0 },
    revision: 2,
    label: 'two reversals',
  });
});

scenario('simultaneous identical requests preserve payment and reversal idempotency', async (f) => {
  await f.seedCharge('c1', '2026-01-01T03:00:00.000Z', 3_000);

  const payments = await f.race([
    { label: 'same-1', run: () => f.pay('same', 5_000) },
    { label: 'same-2', run: () => f.pay('same', 5_000) },
  ]);

  allFulfilled(payments.results, payments.log);
  assert.equal(payments.results.filter((item) => item.value.created).length, 1);
  assert.equal(await f.count('payments'), 1);

  const paymentId = payments.results[0].value.paymentId;

  await f.verify({
    expected: { debtCents: 0, creditCents: 2_000, openChargeCount: 0 },
    revision: 1,
    label: 'identical payments',
  });

  const charges = await f.race([
    { label: 'charge-1', run: () => f.generate('2027-10') },
    { label: 'charge-2', run: () => f.generate('2027-10') },
  ]);

  for (const result of charges.results) {
    assert.equal(result.status, 'rejected', JSON.stringify(charges.log));
    assert.equal(result.reason.code, 'failed-precondition', JSON.stringify(charges.log));
    assert.match(result.reason.message, /Ordinary charge generation is blocked/);
  }

  assert.equal(await f.count('charges'), 1);
  assert.equal(await f.count('paymentAllocations'), 1);

  await f.verify({
    expected: { debtCents: 0, creditCents: 2_000, openChargeCount: 0 },
    revision: 1,
    label: 'blocked identical charges',
  });

  const reversals = await f.race([
    { label: 'rev-1', run: () => f.reverse(paymentId, 'same-rev', 1_000) },
    { label: 'rev-2', run: () => f.reverse(paymentId, 'same-rev', 1_000) },
  ]);

  allFulfilled(reversals.results, reversals.log);
  assert.equal(reversals.results.filter((item) => item.value.created).length, 1);
  assert.equal(await f.count('paymentReversals'), 1);

  const { state } = await f.verify({ revision: 2, label: 'identical reversals' });

  // Sequential retries must not move the revision or alter the summary.
  const before = await f.stateRef.get();

  await f.pay('same', 5_000);

  await assert.rejects(
    () => f.generate('2027-10'),
    (error) => error?.code === 'failed-precondition'
      && /Ordinary charge generation is blocked/.test(error.message),
  );

  await f.reverse(paymentId, 'same-rev', 1_000);

  const after = await f.stateRef.get();

  assert.equal(after.updateTime.isEqual(before.updateTime), true);
  assert.equal(after.get('revision'), state.revision);
  assert.deepEqual(after.get('summary'), before.get('summary'));
});
// A persisted negative zero is not a valid ledger revision.
test('family ledger rejects a negative-zero revision', { skip: !hasFirestoreEmulator }, async () => {
  const f = await createFixture();
  const { loadAndValidateFamilyLedger } = require('./lib/treasury/ledger-state.js');
  try {
    await f.stateRef.set({
      familyId: f.familyId,
      revision: -0,
      updatedAt: f.at('2026-11-12T12:00:00.000Z'),
      updatedBy: 'emulator-test',
    });

    await assert.rejects(
      () => f.db.runTransaction(
        (transaction) => loadAndValidateFamilyLedger(transaction, f.db, f.familyId),
        { readOnly: true },
      ),
      (error) => error?.code === 'failed-precondition',
    );
  } finally {
    await f.cleanup();
  }
});
scenario('a failing operation racing a valid one leaves no partial writes', async (f) => {
  await f.seedCharge('c1', '2026-01-01T03:00:00.000Z', 3_000);
  const payment = await f.pay('p', 3_000);
  const { results, log } = await f.race([
    { label: 'invalid-reversal', run: () => f.reverse(payment.paymentId, 'too-much', 3_001) },
    { label: 'valid-payment', run: () => f.pay('q', 1_000) },
  ]);
  assert.equal(results[0].status, 'rejected', JSON.stringify(log));
  assert.equal(results[0].reason.code, 'failed-precondition', JSON.stringify(log));
  assert.equal(results[1].status, 'fulfilled', JSON.stringify(log));
  assert.equal(await f.count('paymentReversals'), 0);
  assert.equal(await f.count('paymentAllocationReversals'), 0);
  assert.equal(await f.count('payments'), 2);
  await f.verify({
    expected: { debtCents: 0, creditCents: 1_000, openChargeCount: 0 },
    revision: 2,
    label: 'failed racing operation',
  });
});
