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

const isTransactionConflict = (error) => (
  error?.code === 10 || error?.code === 'aborted' || /ABORTED|contention/i.test(String(error?.message))
);

async function createFixture() {
  assert.notEqual(projectId, 'futbolguemes');
  const { getApps, initializeApp } = require('firebase-admin/app');
  const { Timestamp, getFirestore } = require('firebase-admin/firestore');
  const { recordManualPaymentHandler, createFamilyChargeForPeriod } = require('./lib/treasury/ledger.js');
  const { calculateFamilyCredit } = require('./lib/treasury/family-credit-domain.js');
  const { monthlyChargeId } = require('./lib/treasury/monthly-charges-domain.js');

  if (getApps().length === 0) initializeApp({ projectId });
  const db = getFirestore();
  const familyId = `emulator-credit-${randomUUID()}`;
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
  const generate = (period = '2027-10') => createFamilyChargeForPeriod(
    db,
    familyId,
    period,
    'emulator-admin',
    period,
    scheduleId,
  );

  const readDocs = async (collectionName) => (
    (await db.collection(collectionName).where('familyId', '==', familyId).get()).docs
      .map((doc) => doc.data())
  );
  const revision = async () => (await stateRef.get()).get('revision') ?? 0;

  // Rebuilds credit from raw ledger documents, independently of the handlers.
  async function reconcile() {
    const [charges, payments, allocations, paymentReversals, allocationReversals] = await Promise.all([
      readDocs('charges'),
      readDocs('payments'),
      readDocs('paymentAllocations'),
      readDocs('paymentReversals'),
      readDocs('paymentAllocationReversals'),
    ]);
    const credit = calculateFamilyCredit({
      familyId,
      payments,
      allocations,
      paymentReversals,
      allocationReversals,
    });
    const paidByCharge = new Map();
    for (const item of allocations) {
      paidByCharge.set(item.chargeId, (paidByCharge.get(item.chargeId) ?? 0) + item.amountCents);
    }
    for (const charge of charges) {
      const paid = paidByCharge.get(charge.id) ?? 0;
      assert.ok(paid <= charge.amountCents, `charge ${charge.id} is over-allocated`);
      if (charge.status === 'void') {
        assert.equal(paid, 0);
        continue;
      }
      assert.equal(
        charge.status,
        paid === 0 ? 'open' : paid === charge.amountCents ? 'paid' : 'partially_paid',
        `charge ${charge.id} status does not match its allocations`,
      );
    }
    const paymentsTotal = payments.reduce((sum, payment) => sum + payment.amountCents, 0);
    const allocationsTotal = allocations.reduce((sum, item) => sum + item.amountCents, 0);
    assert.equal(credit.totalAvailableCreditCents, paymentsTotal - allocationsTotal);
    return { credit, charges, allocations, paidByCharge };
  }

  async function cleanup() {
    const collections = [
      'charges',
      'payments',
      'paymentAllocations',
      'paymentReversals',
      'paymentAllocationReversals',
    ];
    for (const name of collections) {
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
    db,
    familyId,
    at,
    seedCharge,
    pay,
    generate,
    readDocs,
    revision,
    reconcile,
    cleanup,
    chargeIdFor: (period) => monthlyChargeId(familyId, period),
    chargeStatus: async (id) => (await db.collection('charges').doc(id).get()).get('status'),
  };
}

const withFixture = (name, body) => test(name, { skip: !hasFirestoreEmulator }, async () => {
  const fixture = await createFixture();
  try {
    await body(fixture);
  } finally {
    await fixture.cleanup();
  }
});

withFixture('payment surplus is applied across later charges and leaves the remainder as credit', async (f) => {
  await f.seedCharge('c1', '2026-01-01T03:00:00.000Z', 3_000);
  await f.seedCharge('c2', '2026-02-01T03:00:00.000Z', 3_000);
  await f.seedCharge('c3', '2026-03-01T03:00:00.000Z', 3_000);

  const result = await f.pay('key-1', 7_000);
  assert.deepEqual(result.allocations, [
    { chargeId: 'c1', amountCents: 3_000 },
    { chargeId: 'c2', amountCents: 3_000 },
    { chargeId: 'c3', amountCents: 1_000 },
  ]);
  assert.deepEqual(result.creditApplications, []);
  assert.equal(result.unallocatedAmountCents, 0);
  assert.equal(await f.chargeStatus('c3'), 'partially_paid');
  const { credit } = await f.reconcile();
  assert.equal(credit.totalAvailableCreditCents, 0);
});

withFixture('previous credit is applied to the new charge with full traceability', async (f) => {
  const payment = await f.pay('key-1', 20_000);
  assert.equal(payment.unallocatedAmountCents, 20_000);
  assert.equal((await f.reconcile()).credit.totalAvailableCreditCents, 20_000);

  const generated = await f.generate();
  assert.equal(generated.created, true);
  assert.equal(await f.chargeStatus(f.chargeIdFor('2027-10')), 'paid');

  const allocations = await f.readDocs('paymentAllocations');
  assert.equal(allocations.length, 1);
  const [allocation] = allocations;
  assert.equal(allocation.paymentId, payment.paymentId);
  assert.equal(allocation.chargeId, f.chargeIdFor('2027-10'));
  assert.equal(allocation.amountCents, 8_000);
  assert.equal(allocation.source, 'credit_application');
  assert.equal(allocation.triggerId, f.chargeIdFor('2027-10'));
  assert.equal(allocation.ledgerRevision, await f.revision());
  assert.equal(await f.revision(), 2);
  assert.equal((await f.reconcile()).credit.totalAvailableCreditCents, 12_000);
});

withFixture('credit follows FIFO by due date with ties broken by charge id and may fall short', async (f) => {
  await f.pay('key-1', 25_000);
  await f.seedCharge('z-jan', '2026-01-01T03:00:00.000Z', 10_000);
  await f.seedCharge('b-feb', '2026-02-01T03:00:00.000Z', 10_000);
  await f.seedCharge('a-feb', '2026-02-01T03:00:00.000Z', 10_000);

  await f.generate();
  assert.equal(await f.chargeStatus('z-jan'), 'paid');
  assert.equal(await f.chargeStatus('a-feb'), 'paid');
  assert.equal(await f.chargeStatus('b-feb'), 'partially_paid');
  assert.equal(await f.chargeStatus(f.chargeIdFor('2027-10')), 'open');
  const { paidByCharge, credit } = await f.reconcile();
  assert.equal(paidByCharge.get('b-feb'), 5_000);
  assert.equal(paidByCharge.get(f.chargeIdFor('2027-10')), undefined);
  assert.equal(credit.totalAvailableCreditCents, 0);
});

withFixture('sufficient credit settles several charges and keeps the exact remainder', async (f) => {
  await f.pay('key-1', 50_000);
  await f.seedCharge('c1', '2026-01-01T03:00:00.000Z', 10_000);
  await f.seedCharge('c2', '2026-02-01T03:00:00.000Z', 10_000);

  await f.generate();
  for (const id of ['c1', 'c2', f.chargeIdFor('2027-10')]) {
    assert.equal(await f.chargeStatus(id), 'paid');
  }
  assert.equal((await f.reconcile()).credit.totalAvailableCreditCents, 22_000);
});

withFixture('several payments with credit are consumed oldest first', async (f) => {
  const first = await f.pay('key-1', 5_000);
  const second = await f.pay('key-2', 7_000);
  await f.seedCharge('c1', '2026-01-01T03:00:00.000Z', 10_000);

  await f.generate();
  const allocations = (await f.readDocs('paymentAllocations'))
    .map(({ paymentId, chargeId, amountCents }) => ({ paymentId, chargeId, amountCents }))
    .sort((left, right) => (
      left.chargeId < right.chargeId ? -1 : left.chargeId > right.chargeId ? 1
        : left.paymentId < right.paymentId ? -1 : 1
    ));
  const octoberId = f.chargeIdFor('2027-10');
  const expected = [
    { paymentId: first.paymentId, chargeId: 'c1', amountCents: 5_000 },
    { paymentId: second.paymentId, chargeId: 'c1', amountCents: 5_000 },
    { paymentId: second.paymentId, chargeId: octoberId, amountCents: 2_000 },
  ].sort((left, right) => (
    left.chargeId < right.chargeId ? -1 : left.chargeId > right.chargeId ? 1
      : left.paymentId < right.paymentId ? -1 : 1
  ));
  assert.deepEqual(allocations, expected);
  assert.equal(await f.chargeStatus('c1'), 'paid');
  assert.equal(await f.chargeStatus(octoberId), 'partially_paid');
  assert.equal((await f.reconcile()).credit.totalAvailableCreditCents, 0);
});

withFixture('a new payment is applied first and older credit covers what is left', async (f) => {
  const older = await f.pay('key-1', 5_000);
  await f.seedCharge('c1', '2026-01-01T03:00:00.000Z', 3_000);
  const revisionBefore = await f.revision();

  const result = await f.pay('key-2', 1_000);
  assert.deepEqual(result.allocations, [{ chargeId: 'c1', amountCents: 1_000 }]);
  assert.deepEqual(result.creditApplications, [
    { paymentId: older.paymentId, chargeId: 'c1', amountCents: 2_000 },
  ]);
  assert.equal(await f.revision(), revisionBefore + 1);
  assert.equal(await f.chargeStatus('c1'), 'paid');

  const automatic = (await f.readDocs('paymentAllocations'))
    .find((item) => item.source === 'credit_application');
  assert.equal(automatic.triggerId, result.paymentId);
  assert.equal(automatic.ledgerRevision, revisionBefore + 1);
  assert.equal((await f.reconcile()).credit.totalAvailableCreditCents, 3_000);

  const retried = await f.pay('key-2', 1_000);
  assert.equal(retried.created, false);
  assert.deepEqual(retried.allocations, result.allocations);
  assert.deepEqual(retried.creditApplications, result.creditApplications);
  assert.equal(retried.unallocatedAmountCents, result.unallocatedAmountCents);
});

withFixture('retries never duplicate allocations or bump the revision', async (f) => {
  await f.pay('key-1', 20_000);
  const generated = await f.generate();
  const revisionAfter = await f.revision();
  const allocationsAfter = (await f.readDocs('paymentAllocations')).map((item) => item.id).sort();

  const repeatedCharge = await f.generate();
  const repeatedPayment = await f.pay('key-1', 20_000);
  assert.equal(repeatedCharge.created, false);
  assert.equal(repeatedCharge.chargeId, generated.chargeId);
  assert.equal(repeatedPayment.created, false);
  assert.equal(await f.revision(), revisionAfter);
  assert.deepEqual(
    (await f.readDocs('paymentAllocations')).map((item) => item.id).sort(),
    allocationsAfter,
  );
  await f.reconcile();
});

withFixture('concurrent payments never over-allocate a charge or lose credit', async (f) => {
  await f.seedCharge('c1', '2026-01-01T03:00:00.000Z', 10_000);

  const results = await Promise.allSettled([f.pay('key-1', 7_000), f.pay('key-2', 7_000)]);
  for (const [index, result] of results.entries()) {
    if (result.status === 'rejected') {
      assert.ok(isTransactionConflict(result.reason), String(result.reason?.message));
      await f.pay(`key-${index + 1}`, 7_000);
    }
  }

  assert.equal(await f.chargeStatus('c1'), 'paid');
  const { credit, paidByCharge } = await f.reconcile();
  assert.equal(paidByCharge.get('c1'), 10_000);
  assert.equal(credit.totalAvailableCreditCents, 4_000);
  assert.equal(await f.revision(), 2);
  assert.equal((await f.readDocs('payments')).length, 2);
});

withFixture('charge generation concurrent with a payment applies the money exactly once', async (f) => {
  const [chargeResult, paymentResult] = await Promise.allSettled([f.generate(), f.pay('key-1', 10_000)]);
  if (chargeResult.status === 'rejected') {
    assert.ok(isTransactionConflict(chargeResult.reason), String(chargeResult.reason?.message));
    await f.generate();
  }
  if (paymentResult.status === 'rejected') {
    assert.ok(isTransactionConflict(paymentResult.reason), String(paymentResult.reason?.message));
    await f.pay('key-1', 10_000);
  }

  assert.equal(await f.chargeStatus(f.chargeIdFor('2027-10')), 'paid');
  const { credit, allocations } = await f.reconcile();
  assert.equal(allocations.length, 1);
  assert.equal(allocations[0].amountCents, 8_000);
  assert.equal(credit.totalAvailableCreditCents, 2_000);
  assert.equal(await f.revision(), 2);
});

withFixture('a payment exceeding the write limit aborts without partial changes', async (f) => {
  for (let start = 0; start < 300; start += 100) {
    await Promise.all(Array.from({ length: 100 }, (_, offset) => {
      const index = start + offset;
      const day = String((index % 28) + 1).padStart(2, '0');
      const month = String((Math.floor(index / 28) % 12) + 1).padStart(2, '0');
      return f.seedCharge(`c-${String(index).padStart(4, '0')}`, `2020-${month}-${day}T03:00:00.000Z`, 100);
    }));
  }

  await assert.rejects(
    () => f.pay('key-1', 30_000),
    (error) => error.code === 'resource-exhausted',
  );
  assert.equal(await f.revision(), 0);
  assert.equal((await f.readDocs('payments')).length, 0);
  assert.equal((await f.readDocs('paymentAllocations')).length, 0);
  assert.ok((await f.readDocs('charges')).every((charge) => charge.status === 'open'));
});

withFixture('a charge generation exceeding the write limit aborts without partial changes', async (f) => {
  await f.db.collection('payments').doc('seed-payment').set({
    id: 'seed-payment',
    familyId: f.familyId,
    amountCents: 1_000_000,
    currency: 'ARS',
    origin: 'manual',
    status: 'confirmed',
    operationId: 'seed',
    idempotencyKey: 'seed',
    createdAt: f.at('2026-01-01T03:00:00.000Z'),
    createdBy: 'emulator-test',
    confirmedAt: f.at('2026-01-01T03:00:00.000Z'),
    confirmedBy: 'emulator-test',
  });
  for (let start = 0; start < 300; start += 100) {
    await Promise.all(Array.from({ length: 100 }, (_, offset) => {
      const index = start + offset;
      const day = String((index % 28) + 1).padStart(2, '0');
      const month = String((Math.floor(index / 28) % 12) + 1).padStart(2, '0');
      return f.seedCharge(`c-${String(index).padStart(4, '0')}`, `2020-${month}-${day}T03:00:00.000Z`, 100);
    }));
  }

  await assert.rejects(() => f.generate(), (error) => error.code === 'resource-exhausted');
  assert.equal(await f.revision(), 0);
  assert.equal((await f.readDocs('paymentAllocations')).length, 0);
  assert.equal(
    (await f.db.collection('charges').doc(f.chargeIdFor('2027-10')).get()).exists,
    false,
  );
  assert.ok((await f.readDocs('charges')).every((charge) => charge.status === 'open'));
});

withFixture('voided and already paid charges never receive credit', async (f) => {
  await f.pay('key-1', 30_000);
  await f.seedCharge('void-1', '2026-01-01T03:00:00.000Z', 10_000, 'void');
  await f.generate();

  assert.equal(await f.chargeStatus('void-1'), 'void');
  const allocations = await f.readDocs('paymentAllocations');
  assert.ok(allocations.every((item) => item.chargeId !== 'void-1'));
  assert.equal((await f.reconcile()).credit.totalAvailableCreditCents, 22_000);
});
