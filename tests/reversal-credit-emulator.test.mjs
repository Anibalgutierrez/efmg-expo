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
  const {
    recordManualPaymentHandler,
    reverseManualPaymentHandler,
    createFamilyChargeForPeriod,
  } = require('./lib/treasury/ledger.js');
  const { calculateFamilyCredit } = require('./lib/treasury/family-credit-domain.js');
  const { creditAllocationId } = require('./lib/treasury/credit-domain.js');
  const { monthlyChargeId } = require('./lib/treasury/monthly-charges-domain.js');

  if (getApps().length === 0) initializeApp({ projectId });
  const db = getFirestore();
  const familyId = `emulator-reversal-${randomUUID()}`;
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
  const seedPayment = (id, amountCents) => db.collection('payments').doc(id).set({
    id,
    familyId,
    amountCents,
    currency: 'ARS',
    origin: 'manual',
    status: 'confirmed',
    operationId: id,
    idempotencyKey: id,
    createdAt: at('2026-01-01T03:00:00.000Z'),
    createdBy: 'emulator-test',
    confirmedAt: at('2026-01-01T03:00:00.000Z'),
    confirmedBy: 'emulator-test',
  });
  // Historical allocations have no source, triggerId or ledgerRevision.
  const seedHistoricalAllocation = (id, paymentId, chargeId, amountCents) => (
    db.collection('paymentAllocations').doc(id).set({
      id,
      familyId,
      paymentId,
      chargeId,
      amountCents,
      createdAt: at('2026-01-01T03:00:00.000Z'),
      createdBy: 'emulator-test',
    })
  );

  const pay = (idempotencyKey, amountCents) => recordManualPaymentHandler(
    adminRequest({ familyId, idempotencyKey, amountCents }),
    db,
  );
  const reverse = (paymentId, idempotencyKey, amountCents) => reverseManualPaymentHandler(
    adminRequest({ paymentId, idempotencyKey, amountCents, reason: 'emulator test' }),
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

  // Rebuilds credit and charge balances from raw documents and checks money conservation.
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
    for (const item of allocationReversals) {
      paidByCharge.set(item.chargeId, (paidByCharge.get(item.chargeId) ?? 0) - item.amountCents);
    }
    for (const charge of charges) {
      const paid = paidByCharge.get(charge.id) ?? 0;
      assert.ok(paid >= 0 && paid <= charge.amountCents, `charge ${charge.id} has an invalid paid amount`);
      if (charge.status === 'void') continue;
      assert.equal(
        charge.status,
        paid === 0 ? 'open' : paid === charge.amountCents ? 'paid' : 'partially_paid',
        `charge ${charge.id} status does not match its allocations`,
      );
    }
    const confirmed = payments.reduce((sum, payment) => sum + payment.amountCents, 0);
    const reversed = paymentReversals.reduce((sum, item) => sum + item.amountCents, 0);
    const paid = [...paidByCharge.values()].reduce((sum, value) => sum + value, 0);
    assert.equal(
      credit.totalAvailableCreditCents + paid + reversed,
      confirmed,
      'money was lost, duplicated or turned into fictitious credit',
    );
    return { credit, charges, allocations, allocationReversals, paidByCharge };
  }

  async function cleanup() {
    const collections = [
      'charges',
      'payments',
      'paymentAllocations',
      'paymentReversals',
      'paymentAllocationReversals',
    ];
    const payments = await db.collection('payments').where('familyId', '==', familyId).get();
    await Promise.all(payments.docs.map((doc) => db.collection('paymentReversalStates').doc(doc.id).delete()));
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
    seedPayment,
    seedHistoricalAllocation,
    pay,
    reverse,
    generate,
    readDocs,
    revision,
    reconcile,
    cleanup,
    creditAllocationId,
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

const retryOnConflict = async (settled, retry) => {
  if (settled.status === 'rejected') {
    assert.ok(isTransactionConflict(settled.reason), String(settled.reason?.message));
    return retry();
  }
  return settled.value;
};

withFixture('partial reversal reapplies the payment own credit to the reopened charge', async (f) => {
  await f.seedCharge('c1', '2026-01-01T03:00:00.000Z', 3_000);
  const payment = await f.pay('key-1', 8_000);
  assert.equal((await f.reconcile()).credit.totalAvailableCreditCents, 5_000);

  const result = await f.reverse(payment.paymentId, 'rev-1', 2_000);
  assert.equal(result.created, true);
  assert.deepEqual(result.creditApplications, [
    { chargeId: 'c1', paymentId: payment.paymentId, amountCents: 2_000 },
  ]);
  assert.equal(await f.chargeStatus('c1'), 'paid');
  assert.equal(await f.revision(), 2);

  const { credit, allocations } = await f.reconcile();
  assert.equal(credit.totalAvailableCreditCents, 3_000);
  const reapplied = allocations.filter((item) => item.source === 'credit_application');
  assert.equal(reapplied.length, 1);
  assert.equal(reapplied[0].triggerId, result.reversalId);
  assert.equal(reapplied[0].ledgerRevision, 2);
  assert.equal(reapplied[0].id, f.creditAllocationId(result.reversalId, payment.paymentId, 'c1'));
});

withFixture('total reversal leaves no credit and reopens the charge', async (f) => {
  await f.seedCharge('c1', '2026-01-01T03:00:00.000Z', 3_000);
  const payment = await f.pay('key-1', 8_000);

  const result = await f.reverse(payment.paymentId, 'rev-1', 8_000);
  assert.deepEqual(result.creditApplications, []);
  assert.equal(await f.chargeStatus('c1'), 'open');
  const { credit } = await f.reconcile();
  assert.equal(credit.totalAvailableCreditCents, 0);
});

withFixture('reversing a payment that has earlier credit_application allocations reverses them LIFO', async (f) => {
  const payment = await f.pay('key-1', 4_000);
  await f.seedCharge('c1', '2026-01-01T03:00:00.000Z', 3_000);
  await f.generate();
  const generatedId = f.chargeIdFor('2027-10');
  assert.equal(await f.chargeStatus('c1'), 'paid');
  assert.equal(await f.chargeStatus(generatedId), 'partially_paid');

  const result = await f.reverse(payment.paymentId, 'rev-1', 4_000);
  assert.deepEqual(result.plan.allocationReversals.map((item) => item.chargeId), [generatedId, 'c1']);
  assert.deepEqual(result.creditApplications, []);
  assert.equal(await f.chargeStatus('c1'), 'open');
  assert.equal(await f.chargeStatus(generatedId), 'open');
  assert.equal((await f.reconcile()).credit.totalAvailableCreditCents, 0);
});

withFixture('credit of other payments is applied to reopened charges', async (f) => {
  const second = await f.pay('key-credit', 5_000);
  await f.seedCharge('c1', '2026-01-01T03:00:00.000Z', 3_000);
  const first = await f.pay('key-1', 3_000);
  assert.equal(await f.chargeStatus('c1'), 'paid');
  assert.equal((await f.reconcile()).credit.totalAvailableCreditCents, 5_000);

  const result = await f.reverse(first.paymentId, 'rev-1', 3_000);
  assert.deepEqual(result.creditApplications, [
    { chargeId: 'c1', paymentId: second.paymentId, amountCents: 3_000 },
  ]);
  assert.equal(await f.chargeStatus('c1'), 'paid');
  const { credit } = await f.reconcile();
  assert.equal(credit.totalAvailableCreditCents, 2_000);
});

withFixture('insufficient credit leaves the reopened charge partially paid', async (f) => {
  const second = await f.pay('key-credit', 1_000);
  await f.seedCharge('c1', '2026-01-01T03:00:00.000Z', 3_000);
  const first = await f.pay('key-1', 3_000);

  const result = await f.reverse(first.paymentId, 'rev-1', 3_000);
  assert.deepEqual(result.creditApplications, [
    { chargeId: 'c1', paymentId: second.paymentId, amountCents: 1_000 },
  ]);
  assert.equal(await f.chargeStatus('c1'), 'partially_paid');
  const { credit, paidByCharge } = await f.reconcile();
  assert.equal(paidByCharge.get('c1'), 1_000);
  assert.equal(credit.totalAvailableCreditCents, 0);
});

withFixture('same payment and charge allocations with different revisions are reversed newest first', async (f) => {
  await f.seedCharge('c1', '2026-01-01T03:00:00.000Z', 3_000);
  const payment = await f.pay('key-1', 5_000);
  const first = await f.reverse(payment.paymentId, 'rev-1', 1_000);
  const laterAllocationId = f.creditAllocationId(first.reversalId, payment.paymentId, 'c1');

  const second = await f.reverse(payment.paymentId, 'rev-2', 1_500);
  assert.equal(second.plan.allocationReversals[0].paymentAllocationId, laterAllocationId);
  assert.equal(second.plan.allocationReversals[0].amountCents, 1_000);
  assert.equal(second.plan.allocationReversals[1].amountCents, 500);
  assert.equal(second.plan.allocationReversals.length, 2);

  const { credit, paidByCharge } = await f.reconcile();
  assert.equal(paidByCharge.get('c1'), 2_500);
  assert.equal(credit.totalAvailableCreditCents, 0);
  assert.equal(await f.revision(), 3);
});

withFixture('idempotent retry recovers creditApplications without new writes or revision', async (f) => {
  const second = await f.pay('key-credit', 5_000);
  await f.seedCharge('c1', '2026-01-01T03:00:00.000Z', 3_000);
  const first = await f.pay('key-1', 3_000);
  const created = await f.reverse(first.paymentId, 'rev-1', 3_000);
  const revisionAfter = await f.revision();
  const allocationIds = (await f.readDocs('paymentAllocations')).map((item) => item.id).sort();
  const reversalIds = (await f.readDocs('paymentAllocationReversals')).map((item) => item.id).sort();

  const retried = await f.reverse(first.paymentId, 'rev-1', 3_000);
  assert.equal(retried.created, false);
  assert.equal(retried.reversalId, created.reversalId);
  assert.deepEqual(retried.creditApplications, created.creditApplications);
  assert.deepEqual(retried.creditApplications, [
    { chargeId: 'c1', paymentId: second.paymentId, amountCents: 3_000 },
  ]);
  assert.equal(await f.revision(), revisionAfter);
  assert.deepEqual((await f.readDocs('paymentAllocations')).map((item) => item.id).sort(), allocationIds);
  assert.deepEqual(
    (await f.readDocs('paymentAllocationReversals')).map((item) => item.id).sort(),
    reversalIds,
  );
  await f.reconcile();
});

withFixture('concurrent reversals of the same payment never exceed the original amount', async (f) => {
  await f.seedCharge('c1', '2026-01-01T03:00:00.000Z', 6_000);
  const payment = await f.pay('key-1', 6_000);

  const results = await Promise.allSettled([
    f.reverse(payment.paymentId, 'rev-1', 4_000),
    f.reverse(payment.paymentId, 'rev-2', 4_000),
  ]);
  const outcomes = [];
  for (const [index, settled] of results.entries()) {
    if (settled.status === 'rejected') {
      if (isTransactionConflict(settled.reason)) {
        outcomes.push(await f.reverse(payment.paymentId, `rev-${index + 1}`, 4_000).catch((error) => error));
      } else {
        outcomes.push(settled.reason);
      }
    } else {
      outcomes.push(settled.value);
    }
  }
  assert.equal(outcomes.filter((item) => item.created === true).length, 1);
  assert.equal(outcomes.filter((item) => item instanceof Error).length, 1);
  const { credit } = await f.reconcile();
  assert.equal(credit.totalAvailableCreditCents, 0);
  assert.equal((await f.readDocs('paymentReversals')).length, 1);
  assert.equal(await f.revision(), 2);
});

withFixture('reversal concurrent with a payment keeps every cent accounted for', async (f) => {
  await f.seedCharge('c1', '2026-01-01T03:00:00.000Z', 3_000);
  const first = await f.pay('key-1', 3_000);

  const [reversal, payment] = await Promise.allSettled([
    f.reverse(first.paymentId, 'rev-1', 3_000),
    f.pay('key-2', 2_000),
  ]);
  await retryOnConflict(reversal, () => f.reverse(first.paymentId, 'rev-1', 3_000));
  await retryOnConflict(payment, () => f.pay('key-2', 2_000));

  const { credit, paidByCharge } = await f.reconcile();
  assert.equal(paidByCharge.get('c1'), 2_000);
  assert.equal(credit.totalAvailableCreditCents, 0);
  assert.equal(await f.revision(), 3);
});

withFixture('reversal concurrent with charge generation keeps every cent accounted for', async (f) => {
  await f.seedCharge('c1', '2026-01-01T03:00:00.000Z', 3_000);
  const first = await f.pay('key-1', 13_000);

  const [reversal, generation] = await Promise.allSettled([
    f.reverse(first.paymentId, 'rev-1', 2_000),
    f.generate(),
  ]);
  await retryOnConflict(reversal, () => f.reverse(first.paymentId, 'rev-1', 2_000));
  await retryOnConflict(generation, () => f.generate());

  const { credit } = await f.reconcile();
  assert.equal(credit.totalAvailableCreditCents, 0);
  assert.equal(await f.chargeStatus(f.chargeIdFor('2027-10')), 'paid');
  assert.equal(await f.revision(), 3);
});

withFixture('a reversal exceeding the write limit aborts without partial changes', async (f) => {
  await f.seedPayment('seed-payment', 30_000);
  for (let start = 0; start < 300; start += 100) {
    await Promise.all(Array.from({ length: 100 }, async (_, offset) => {
      const index = start + offset;
      const chargeId = `c-${String(index).padStart(4, '0')}`;
      const day = String((index % 28) + 1).padStart(2, '0');
      const month = String((Math.floor(index / 28) % 12) + 1).padStart(2, '0');
      await f.seedCharge(chargeId, `2020-${month}-${day}T03:00:00.000Z`, 100, 'paid');
      await f.seedHistoricalAllocation(`allocation_seed_${chargeId}`, 'seed-payment', chargeId, 100);
    }));
  }

  await assert.rejects(
    () => f.reverse('seed-payment', 'rev-1', 30_000),
    (error) => error.code === 'resource-exhausted',
  );
  assert.equal(await f.revision(), 0);
  assert.equal((await f.readDocs('paymentReversals')).length, 0);
  assert.equal((await f.readDocs('paymentAllocationReversals')).length, 0);
  assert.equal((await f.readDocs('paymentAllocations')).length, 300);
  assert.ok((await f.readDocs('charges')).every((charge) => charge.status === 'paid'));
});

withFixture('historical allocations without source remain reversible and reconcile', async (f) => {
  await f.seedPayment('seed-payment', 5_000);
  await f.seedCharge('c1', '2026-01-01T03:00:00.000Z', 3_000, 'paid');
  await f.seedHistoricalAllocation('allocation_seed_c1', 'seed-payment', 'c1', 3_000);

  const result = await f.reverse('seed-payment', 'rev-1', 1_000);
  assert.equal(result.created, true);
  assert.deepEqual(result.creditApplications, [
    { chargeId: 'c1', paymentId: 'seed-payment', amountCents: 1_000 },
  ]);
  assert.equal(await f.chargeStatus('c1'), 'paid');
  const { credit, allocations } = await f.reconcile();
  assert.equal(credit.totalAvailableCreditCents, 1_000);
  assert.equal(allocations.filter((item) => item.source === undefined).length, 1);
});
