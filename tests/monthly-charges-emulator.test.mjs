import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { test } from 'node:test';

const projectId = 'demo-efmg-treasury';
const hasFirestoreEmulator = Boolean(process.env.FIRESTORE_EMULATOR_HOST);

test('monthly charges resume after interruption and repeated periods stay idempotent', {
  skip: !hasFirestoreEmulator,
}, async () => {
  const require = createRequire(new URL('../functions/package.json', import.meta.url));
  const { getApps, initializeApp } = require('firebase-admin/app');
  const { FieldValue, Timestamp, getFirestore } = require('firebase-admin/firestore');
  const { monthlyChargeId } = require('./lib/treasury/monthly-charges-domain.js');
  const { runMonthlyChargeScheduler } = require('./lib/treasury/monthly-charges.js');

  if (getApps().length === 0) initializeApp({ projectId });
  const db = getFirestore();
  const families = ['monthly-test-a', 'monthly-test-b'];
  const chargeIds = families.flatMap((familyId) => [
    monthlyChargeId(familyId, '2027-03'),
    monthlyChargeId(familyId, '2027-04'),
  ]);
  const marchScheduleRef = db.collection('feeSchedules').doc('monthly-test-march');
  const aprilScheduleRef = db.collection('feeSchedules').doc('monthly-test-april');

  try {
    await db.collection('treasuryMonthlyChargeScheduler').doc('state').delete();
    await marchScheduleRef.set({
      id: marchScheduleRef.id,
      effectiveFrom: Timestamp.fromDate(new Date('2027-03-01T03:00:00.000Z')),
      currency: 'ARS',
      oneStudentAmountCents: 800_000,
      twoStudentsAmountCents: 1_600_000,
      threeStudentsAmountCents: 2_000_000,
      additionalStudentAmountCents: 400_000,
    });
    await aprilScheduleRef.set({
      id: aprilScheduleRef.id,
      effectiveFrom: Timestamp.fromDate(new Date('2027-04-01T03:00:00.000Z')),
      currency: 'ARS',
      oneStudentAmountCents: 900_000,
      twoStudentsAmountCents: 1_800_000,
      threeStudentsAmountCents: 2_200_000,
      additionalStudentAmountCents: 500_000,
    });
    await Promise.all(families.map((familyId) => db.collection('families').doc(familyId).set({
      id: familyId,
      status: 'active',
      createdAt: Timestamp.fromDate(new Date('2027-02-01T03:00:00.000Z')),
      updatedAt: FieldValue.serverTimestamp(),
      createdBy: 'emulator-test',
    })));
    await db.collection('administrativeStudents').doc('monthly-student-a').set({
      id: 'monthly-student-a',
      familyId: families[0],
      status: 'active',
      enrollmentDate: Timestamp.fromDate(new Date('2027-02-10T03:00:00.000Z')),
    });
    await db.collection('administrativeStudents').doc('monthly-student-b').set({
      id: 'monthly-student-b',
      familyId: families[1],
      status: 'active',
    });

    await assert.rejects(
      runMonthlyChargeScheduler(db, '2027-03', new Date('2027-03-05T12:00:00.000Z')),
      /Stored student .*enrollmentDate is invalid/,
    );
    const checkpoint = await db.collection('treasuryMonthlyChargeScheduler')
      .doc('state')
      .get();
    assert.equal(checkpoint.data().period, '2027-03');
    assert.equal(checkpoint.data().lastFamilyId, families[0]);

    await db.collection('administrativeStudents').doc('monthly-student-b').update({
      enrollmentDate: Timestamp.fromDate(new Date('2027-02-10T03:00:00.000Z')),
    });
    await runMonthlyChargeScheduler(db, '2027-03', new Date('2027-04-05T12:00:00.000Z'));
    await runMonthlyChargeScheduler(db, '2027-03', new Date('2027-04-05T12:00:00.000Z'));

    const chargeSnapshots = await Promise.all(chargeIds.map((chargeId) => (
      db.collection('charges').doc(chargeId).get()
    )));
    assert.deepEqual(chargeSnapshots.map((snapshot) => snapshot.exists), [true, true, true, true]);
    assert.deepEqual(chargeSnapshots.map((snapshot) => snapshot.data().amountCents), [
      800_000,
      900_000,
      800_000,
      900_000,
    ]);
    assert.deepEqual(chargeSnapshots.map((snapshot) => snapshot.data().feeSchedule.id), [
      marchScheduleRef.id,
      aprilScheduleRef.id,
      marchScheduleRef.id,
      aprilScheduleRef.id,
    ]);

    const charges = await db.collection('charges')
      .where('familyId', 'in', families)
      .get();
    assert.equal(charges.size, 4);
  } finally {
    await Promise.all([
      ...chargeIds.map((chargeId) => db.collection('charges').doc(chargeId).delete()),
      ...families.map((familyId) => db.collection('familyLedgerStates').doc(familyId).delete()),
      ...families.map((familyId) => db.collection('families').doc(familyId).delete()),
      db.collection('administrativeStudents').doc('monthly-student-a').delete(),
      db.collection('administrativeStudents').doc('monthly-student-b').delete(),
      marchScheduleRef.delete(),
      aprilScheduleRef.delete(),
      db.collection('treasuryMonthlyChargeScheduler').doc('state').delete(),
    ]);
  }
});

test('concurrent scheduler invocations share one transactional lease', {
  skip: !hasFirestoreEmulator,
}, async () => {
  const require = createRequire(new URL('../functions/package.json', import.meta.url));
  const { getApps, initializeApp } = require('firebase-admin/app');
  const { FieldValue, Timestamp, getFirestore } = require('firebase-admin/firestore');
  const { monthlyChargeId } = require('./lib/treasury/monthly-charges-domain.js');
  const { runMonthlyChargeScheduler } = require('./lib/treasury/monthly-charges.js');

  if (getApps().length === 0) initializeApp({ projectId });
  const db = getFirestore();
  const familyId = 'monthly-concurrent-family';
  const chargeId = monthlyChargeId(familyId, '2027-03');
  const familyRef = db.collection('families').doc(familyId);
  const studentRef = db.collection('administrativeStudents').doc('monthly-concurrent-student');
  const feeScheduleRef = db.collection('feeSchedules').doc('monthly-concurrent-march');
  const checkpointRef = db.collection('treasuryMonthlyChargeScheduler').doc('state');

  try {
    await Promise.all([
      familyRef.set({
        id: familyId,
        status: 'active',
        createdAt: Timestamp.fromDate(new Date('2027-02-01T03:00:00.000Z')),
        updatedAt: FieldValue.serverTimestamp(),
        createdBy: 'emulator-test',
      }),
      studentRef.set({
        id: studentRef.id,
        familyId,
        status: 'active',
        enrollmentDate: Timestamp.fromDate(new Date('2027-02-10T03:00:00.000Z')),
      }),
      feeScheduleRef.set({
        id: feeScheduleRef.id,
        effectiveFrom: Timestamp.fromDate(new Date('2027-03-01T03:00:00.000Z')),
        currency: 'ARS',
        oneStudentAmountCents: 800_000,
        twoStudentsAmountCents: 1_600_000,
        threeStudentsAmountCents: 2_000_000,
        additionalStudentAmountCents: 400_000,
      }),
      checkpointRef.set({ period: '2027-03', lastFamilyId: null }),
    ]);

    await Promise.all([
      runMonthlyChargeScheduler(db, '2027-03', new Date('2027-03-05T12:00:00.000Z')),
      runMonthlyChargeScheduler(db, '2027-03', new Date('2027-03-05T12:00:00.000Z')),
    ]);

    const [charge, familyCharges] = await Promise.all([
      db.collection('charges').doc(chargeId).get(),
      db.collection('charges').where('familyId', '==', familyId).get(),
    ]);
    assert.equal(charge.exists, true);
    assert.equal(familyCharges.size, 1);
    assert.equal(charge.data().amountCents, 800_000);
  } finally {
    await Promise.all([
      db.collection('charges').doc(chargeId).delete(),
      db.collection('familyLedgerStates').doc(familyId).delete(),
      familyRef.delete(),
      studentRef.delete(),
      feeScheduleRef.delete(),
      checkpointRef.delete(),
    ]);
  }
});

test('scheduler recovers an expired lease and processes the pending period', {
  skip: !hasFirestoreEmulator,
}, async () => {
  const require = createRequire(new URL('../functions/package.json', import.meta.url));
  const { getApps, initializeApp } = require('firebase-admin/app');
  const { FieldValue, Timestamp, getFirestore } = require('firebase-admin/firestore');
  const { monthlyChargeId } = require('./lib/treasury/monthly-charges-domain.js');
  const { runMonthlyChargeScheduler } = require('./lib/treasury/monthly-charges.js');

  if (getApps().length === 0) initializeApp({ projectId });
  const db = getFirestore();
  const familyId = 'monthly-expired-lease-family';
  const chargeId = monthlyChargeId(familyId, '2027-03');
  const familyRef = db.collection('families').doc(familyId);
  const studentRef = db.collection('administrativeStudents').doc('monthly-expired-lease-student');
  const feeScheduleRef = db.collection('feeSchedules').doc('monthly-expired-lease-march');
  const checkpointRef = db.collection('treasuryMonthlyChargeScheduler').doc('state');

  try {
    await Promise.all([
      familyRef.set({
        id: familyId,
        status: 'active',
        createdAt: Timestamp.fromDate(new Date('2027-02-01T03:00:00.000Z')),
        updatedAt: FieldValue.serverTimestamp(),
        createdBy: 'emulator-test',
      }),
      studentRef.set({
        id: studentRef.id,
        familyId,
        status: 'active',
        enrollmentDate: Timestamp.fromDate(new Date('2027-02-10T03:00:00.000Z')),
      }),
      feeScheduleRef.set({
        id: feeScheduleRef.id,
        effectiveFrom: Timestamp.fromDate(new Date('2027-03-01T03:00:00.000Z')),
        currency: 'ARS',
        oneStudentAmountCents: 800_000,
        twoStudentsAmountCents: 1_600_000,
        threeStudentsAmountCents: 2_000_000,
        additionalStudentAmountCents: 400_000,
      }),
      checkpointRef.set({
        period: '2027-03',
        lastFamilyId: null,
        leaseToken: 'expired-owner',
        leaseUntil: Timestamp.fromMillis(Date.now() - 60_000),
      }),
    ]);

    await runMonthlyChargeScheduler(db, '2027-03', new Date('2027-03-05T12:00:00.000Z'));

    const [charge, checkpoint] = await Promise.all([
      db.collection('charges').doc(chargeId).get(),
      checkpointRef.get(),
    ]);
    assert.equal(charge.exists, true);
    assert.equal(charge.data().amountCents, 800_000);
    assert.equal(checkpoint.get('period'), '2027-04');
    assert.equal(checkpoint.get('leaseToken'), undefined);
  } finally {
    await Promise.all([
      db.collection('charges').doc(chargeId).delete(),
      db.collection('familyLedgerStates').doc(familyId).delete(),
      familyRef.delete(),
      studentRef.delete(),
      feeScheduleRef.delete(),
      checkpointRef.delete(),
    ]);
  }
});

test('family archive timestamp is admin-written and legacy dates are never fabricated', {
  skip: !hasFirestoreEmulator,
}, async () => {
  const require = createRequire(new URL('../functions/package.json', import.meta.url));
  const { getApps, initializeApp } = require('firebase-admin/app');
  const { Timestamp, getFirestore } = require('firebase-admin/firestore');
  const { updateFamilyStatus } = require('./lib/treasury/ledger.js');

  if (getApps().length === 0) initializeApp({ projectId });
  const db = getFirestore();
  const familyId = 'monthly-archive-family';
  const familyRef = db.collection('families').doc(familyId);

  try {
    await familyRef.set({
      id: familyId,
      status: 'active',
      createdAt: Timestamp.fromDate(new Date('2027-02-01T03:00:00.000Z')),
      updatedAt: Timestamp.fromDate(new Date('2027-02-01T03:00:00.000Z')),
      createdBy: 'emulator-test',
    });
    await assert.rejects(
      updateFamilyStatus.run({
        data: { familyId, status: 'archived' },
        auth: { uid: 'not-admin', token: { admin: false } },
      }),
      /administrator claim is required/,
    );

    await updateFamilyStatus.run({
      data: { familyId, status: 'archived' },
      auth: { uid: 'admin', token: { admin: true } },
    });
    const archivedFamily = await familyRef.get();
    const archivedAt = archivedFamily.get('archivedAt');
    assert.equal(archivedFamily.get('status'), 'archived');
    assert.equal(archivedAt instanceof Timestamp, true);

    await updateFamilyStatus.run({
      data: { familyId, status: 'archived' },
      auth: { uid: 'admin', token: { admin: true } },
    });
    assert.equal((await familyRef.get()).get('archivedAt').toMillis(), archivedAt.toMillis());

    await updateFamilyStatus.run({
      data: { familyId, status: 'active' },
      auth: { uid: 'admin', token: { admin: true } },
    });
    const activeFamily = await familyRef.get();
    assert.equal(activeFamily.get('status'), 'active');
    assert.equal(activeFamily.get('archivedAt'), undefined);
  } finally {
    await familyRef.delete();
  }
});
