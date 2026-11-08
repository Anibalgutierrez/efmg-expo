import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { test } from 'node:test';

const projectId = 'demo-efmg-treasury';
const hasFirestoreEmulator = Boolean(process.env.FIRESTORE_EMULATOR_HOST);
const require = createRequire(new URL('../functions/package.json', import.meta.url));

const adminRequest = (data) => ({
  auth: { uid: 'emulator-admin', token: { admin: true } },
  data,
});

async function createFixture() {
  assert.notEqual(projectId, 'futbolguemes');
  const { getApps, initializeApp } = require('firebase-admin/app');
  const { Timestamp, getFirestore } = require('firebase-admin/firestore');
  const {
    recordManualPaymentHandler,
    reverseManualPaymentHandler,
    createFamilyChargeForPeriod,
  } = require('./lib/treasury/ledger.js');
  const { diagnoseFamilySummaryHandler } = require('./lib/treasury/family-summary-diagnostic.js');

  if (getApps().length === 0) initializeApp({ projectId });
  const db = getFirestore();
  const familyId = `emulator-summary-${randomUUID()}`;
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

  const seedCharge = (id, dueIso, amountCents, status = 'open') => db.collection('charges').doc(id).set({
    id,
    familyId,
    period: dueIso.slice(0, 7),
    status,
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

  // The stored summary must agree with the revision and with a fresh recomputation from the ledger.
  async function expectSummary(expected, revision) {
    const state = (await stateRef.get()).data();
    assert.equal(state.revision, revision);
    assert.equal(state.summary.revision, revision);
    assert.equal(state.summary.debtCents, expected.debtCents);
    assert.equal(state.summary.creditCents, expected.creditCents);
    assert.equal(state.summary.openChargeCount, expected.openChargeCount);
    const diagnostic = await diagnoseFamilySummaryHandler(
      adminRequest({ familyId }),
      db,
    );
    assert.equal(diagnostic.status, 'match', JSON.stringify(diagnostic));
    return state;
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

  return { db, familyId, at, stateRef, seedCharge, pay, reverse, generate, expectSummary, cleanup };
}

const withFixture = (name, body) => test(name, { skip: !hasFirestoreEmulator }, async () => {
  const fixture = await createFixture();
  try {
    await body(fixture);
  } finally {
    await fixture.cleanup();
  }
});

withFixture('charge generation without credit writes the summary in the same revision', async (f) => {
  await f.generate('2027-10');
  const state = await f.expectSummary({ debtCents: 8_000, creditCents: 0, openChargeCount: 1 }, 1);
  assert.equal(state.summary.nextDueAt.toMillis(), f.at('2027-10-01T03:00:00.000Z').toMillis());
  assert.equal(state.summary.updatedAt.toMillis(), state.updatedAt.toMillis());
});

withFixture('partial and total payments, with surplus credit applied to the next generated charge', async (f) => {
  await f.generate('2027-10');
  await f.pay('partial', 3_000);
  await f.expectSummary({ debtCents: 5_000, creditCents: 0, openChargeCount: 1 }, 2);

  await f.pay('total', 10_000);
  await f.expectSummary({ debtCents: 0, creditCents: 5_000, openChargeCount: 0 }, 3);
  assert.equal((await f.stateRef.get()).data().summary.nextDueAt, null);

  await f.generate('2027-11');
  await f.expectSummary({ debtCents: 3_000, creditCents: 0, openChargeCount: 1 }, 4);
});

withFixture('reversals keep the summary exact and reapply released credit', async (f) => {
  await f.seedCharge('c1', '2026-01-01T03:00:00.000Z', 3_000);
  const first = await f.pay('p1', 3_000);
  await f.expectSummary({ debtCents: 0, creditCents: 0, openChargeCount: 0 }, 1);
  await f.pay('p2', 5_000);
  await f.expectSummary({ debtCents: 0, creditCents: 5_000, openChargeCount: 0 }, 2);

  // Reversing the first payment reopens c1; p2 credit is reapplied; reversed money is not credit.
  const reversal = await f.reverse(first.paymentId, 'r-1', 3_000);
  assert.equal(reversal.creditApplications.reduce((sum, item) => sum + item.amountCents, 0), 3_000);
  await f.expectSummary({ debtCents: 0, creditCents: 2_000, openChargeCount: 0 }, 3);
});

withFixture('partial and total reversals without available credit reopen debt', async (f) => {
  await f.seedCharge('c1', '2026-01-01T03:00:00.000Z', 3_000);
  const payment = await f.pay('p1', 8_000);
  await f.expectSummary({ debtCents: 0, creditCents: 5_000, openChargeCount: 0 }, 1);

  await f.reverse(payment.paymentId, 'r-1', 2_000);
  await f.expectSummary({ debtCents: 0, creditCents: 3_000, openChargeCount: 0 }, 2);

  await f.reverse(payment.paymentId, 'r-2', 6_000);
  const state = await f.expectSummary({ debtCents: 3_000, creditCents: 0, openChargeCount: 1 }, 3);
  assert.equal(state.summary.nextDueAt.toMillis(), f.at('2026-01-01T03:00:00.000Z').toMillis());
});

withFixture('idempotent retries leave summary, revision and timestamps untouched', async (f) => {
  await f.seedCharge('c1', '2026-01-01T03:00:00.000Z', 3_000);
  const payment = await f.pay('p1', 8_000);
  await f.reverse(payment.paymentId, 'r-1', 2_000);
  await f.generate('2027-10');
  const before = await f.stateRef.get();

  await f.pay('p1', 8_000);
  await f.reverse(payment.paymentId, 'r-1', 2_000);
  await f.generate('2027-10');

  const after = await f.stateRef.get();
  assert.equal(after.updateTime.isEqual(before.updateTime), true);
  assert.deepEqual(after.data().summary, before.data().summary);
  assert.equal(after.data().revision, 3);
  await f.expectSummary(
    { debtCents: 5_000, creditCents: 0, openChargeCount: 1 },
    3,
  );
});

withFixture('a ledger that cannot be summarized aborts the whole operation', async (f) => {
  // Status "paid" without allocations is inconsistent, so nothing can be computed or written.
  await f.seedCharge('bad', '2026-01-01T03:00:00.000Z', 3_000, 'paid');
  await assert.rejects(() => f.pay('p1', 1_000), (error) => error.code === 'failed-precondition');
  assert.equal((await f.stateRef.get()).exists, false);
  const payments = await f.db.collection('payments').where('familyId', '==', f.familyId).get();
  assert.equal(payments.size, 0);
  await assert.rejects(() => f.generate('2027-10'), (error) => error.code === 'failed-precondition');
  assert.equal((await f.stateRef.get()).exists, false);
});
