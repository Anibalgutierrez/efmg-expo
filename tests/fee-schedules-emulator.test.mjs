import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import Module, { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { dirname, extname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';

const require = createRequire(new URL('../functions/package.json', import.meta.url));
const typescript = require('typescript');
const repositoryRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const projectId = 'demo-efmg-treasury';
const emulatorHost = process.env.FIRESTORE_EMULATOR_HOST;
const isIsolatedDemo = emulatorHost === '127.0.0.1:8080'
  && projectId.startsWith('demo-');

function loadTypeScriptModule(filename) {
  const module = new Module(filename);
  module.filename = filename;
  module.paths = Module._nodeModulePaths(dirname(filename));
  const nativeRequire = module.require.bind(module);
  module.require = (specifier) => {
    if (!specifier.startsWith('.')) return nativeRequire(specifier);
    const candidate = resolve(dirname(filename), specifier);
    return loadTypeScriptModule(extname(candidate) ? candidate : `${candidate}.ts`);
  };
  const source = readFileSync(filename, 'utf8');
  const output = typescript.transpileModule(source, {
    compilerOptions: {
      module: typescript.ModuleKind.CommonJS,
      target: typescript.ScriptTarget.ES2022,
      esModuleInterop: true,
    },
  }).outputText;
  module._compile(output, filename);
  return module.exports;
}

const sourceRoot = resolve(repositoryRoot, 'functions/src/treasury');
const {
  setFamilyDiscountHandler,
  setStudentMonthlyFeeHandler,
} = loadTypeScriptModule(resolve(sourceRoot, 'fee-schedules.ts'));
const {
  compareMonthPeriods,
  monthlyChargeId,
  nextMonthPeriod,
} = loadTypeScriptModule(resolve(sourceRoot, 'monthly-charges-domain.ts'));

function argentinaPeriod(date = new Date()) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/Argentina/Buenos_Aires',
    year: 'numeric',
    month: '2-digit',
  }).formatToParts(date);
  const values = new Map(parts.map((part) => [part.type, part.value]));
  return `${values.get('year')}-${values.get('month')}`;
}

function periodOffset(period, offset) {
  const [year, month] = period.split('-').map(Number);
  const date = new Date(Date.UTC(year, month - 1 + offset, 1));
  return `${date.getUTCFullYear()}-${String(date.getUTCMonth() + 1).padStart(2, '0')}`;
}

const adminRequest = (uid, data) => ({
  auth: { uid, token: { admin: true } },
  data,
});

function operationId(uid, key) {
  return createHash('sha256').update(`${uid}:${key}`).digest('hex');
}

test('period comparison orders December and January across years', () => {
  assert.equal(nextMonthPeriod('2026-12'), '2027-01');
  assert.equal(compareMonthPeriods('2026-12', '2027-01'), -1);
  assert.equal(compareMonthPeriods('2027-01', '2026-12'), 1);
  assert.equal(compareMonthPeriods('2027-01', '2027-01'), 0);
});

async function createFixture() {
  const { getApps, initializeApp } = require('firebase-admin/app');
  const { getFirestore } = require('firebase-admin/firestore');
  if (getApps().length === 0) initializeApp({ projectId });
  const db = getFirestore();
  const familyId = `fee-family-${randomUUID()}`;
  const studentId = `fee-student-${randomUUID()}`;
  const familyRef = db.collection('families').doc(familyId);
  const studentRef = db.collection('administrativeStudents').doc(studentId);
  await Promise.all([
    familyRef.set({ id: familyId, status: 'active' }),
    studentRef.set({ id: studentId, familyId, status: 'active' }),
  ]);
  return { db, familyId, studentId, familyRef, studentRef };
}

async function clearConfigRoot(db, collectionName, id) {
  const ref = db.collection(collectionName).doc(id);
  await db.recursiveDelete(ref);
}

test('fee callables require the admin claim before accessing Firestore', async () => {
  const db = {
    runTransaction() {
      throw new Error('Firestore must not be accessed for unauthorized requests.');
    },
  };
  await assert.rejects(
    setStudentMonthlyFeeHandler({
      data: {
        studentId: 'student-a',
        effectivePeriod: '2027-03',
        amountCents: 10_000,
        idempotencyKey: 'unauthorized',
      },
    }, db),
    (error) => error.code === 'permission-denied',
  );
  await assert.rejects(
    setFamilyDiscountHandler({
      auth: { uid: 'user', token: { admin: false } },
      data: {
        familyId: 'family-a',
        effectivePeriod: '2027-03',
        discount: { type: 'none' },
        idempotencyKey: 'unauthorized',
      },
    }, db),
    (error) => error.code === 'permission-denied',
  );
});

test('fee callables reject invalid values before opening a transaction', async () => {
  let transactionCount = 0;
  const db = {
    runTransaction() {
      transactionCount += 1;
      throw new Error('Unexpected transaction.');
    },
  };
  for (const data of [
    { studentId: 'student-a', effectivePeriod: '2027-13', amountCents: 100, idempotencyKey: 'a' },
    { studentId: 'student-a', effectivePeriod: '2027-03', amountCents: 0, idempotencyKey: 'b' },
    {
      studentId: 'student-a',
      effectivePeriod: '2027-03',
      amountCents: 100,
      idempotencyKey: 'c',
      changedBy: 'spoofed',
    },
  ]) {
    await assert.rejects(
      setStudentMonthlyFeeHandler(adminRequest('admin-a', data), db),
      (error) => error.code === 'invalid-argument',
    );
  }
  for (const discount of [
    { type: 'percentage', percentBasisPoints: 10_000 },
    { type: 'percentage', percentBasisPoints: 1.5 },
    { type: 'fixed', amountCents: Number.MAX_SAFE_INTEGER + 1 },
    { type: 'full_waiver', reason: ' ' },
  ]) {
    await assert.rejects(
      setFamilyDiscountHandler(adminRequest('admin-a', {
        familyId: 'family-a',
        effectivePeriod: '2027-03',
        discount,
        idempotencyKey: randomUUID(),
      }), db),
      (error) => error.code === 'invalid-argument',
    );
  }
  assert.equal(transactionCount, 0);
});

test('both callables reject past periods and allow the current period without a charge', {
  skip: !isIsolatedDemo,
}, async () => {
  const { db, familyId, studentId, familyRef, studentRef } = await createFixture();
  const actorId = `fee-admin-${randomUUID()}`;
  const currentPeriod = argentinaPeriod();
  const pastPeriod = periodOffset(currentPeriod, -1);
  const feeKey = `fee-current-${randomUUID()}`;
  const discountKey = `discount-current-${randomUUID()}`;
  const operationRefs = [
    db.collection('feeConfigurationOperations').doc(operationId(actorId, feeKey)),
    db.collection('feeConfigurationOperations').doc(operationId(actorId, discountKey)),
  ];

  try {
    await assert.rejects(
      setStudentMonthlyFeeHandler(adminRequest(actorId, {
        studentId,
        effectivePeriod: pastPeriod,
        amountCents: 80_000,
        idempotencyKey: `fee-past-${randomUUID()}`,
      }), db),
      (error) => error.code === 'failed-precondition',
    );
    await assert.rejects(
      setFamilyDiscountHandler(adminRequest(actorId, {
        familyId,
        effectivePeriod: pastPeriod,
        discount: { type: 'fixed', amountCents: 1_000 },
        idempotencyKey: `discount-past-${randomUUID()}`,
      }), db),
      (error) => error.code === 'failed-precondition',
    );

    const fee = await setStudentMonthlyFeeHandler(adminRequest(actorId, {
      studentId,
      effectivePeriod: currentPeriod,
      amountCents: 80_000,
      idempotencyKey: feeKey,
    }), db);
    const discount = await setFamilyDiscountHandler(adminRequest(actorId, {
      familyId,
      effectivePeriod: currentPeriod,
      discount: { type: 'percentage', percentBasisPoints: 1_000 },
      idempotencyKey: discountKey,
    }), db);
    assert.equal(fee.created, true);
    assert.equal(discount.created, true);
    assert.equal(
      (await db.collection('studentFeeConfigurations').doc(studentId)
        .collection('versions').doc(fee.versionId).get()).get('effectivePeriod'),
      currentPeriod,
    );
    assert.equal(
      (await db.collection('familyDiscountConfigurations').doc(familyId)
        .collection('versions').doc(discount.versionId).get()).get('effectivePeriod'),
      currentPeriod,
    );
  } finally {
    await Promise.all([
      ...operationRefs.map((ref) => ref.delete().catch(() => undefined)),
      db.recursiveDelete(db.collection('studentFeeConfigurations').doc(studentId)),
      db.recursiveDelete(db.collection('familyDiscountConfigurations').doc(familyId)),
      familyRef.delete(),
      studentRef.delete(),
    ]);
  }
});

test('a confirmed past-period fee operation replays without creating another version', {
  skip: !isIsolatedDemo,
}, async () => {
  const { db, familyId, studentId, familyRef, studentRef } = await createFixture();
  const actorId = `fee-admin-${randomUUID()}`;
  const effectivePeriod = periodOffset(argentinaPeriod(), -1);
  const idempotencyKey = `past-fee-replay-${randomUUID()}`;
  const operationRef = db.collection('feeConfigurationOperations')
    .doc(operationId(actorId, idempotencyKey));
  const studentFeeRef = db.collection('studentFeeConfigurations').doc(studentId);
  const versionId = `fee_${createHash('sha256').update(studentId).digest('hex').slice(0, 20)}_0000000001`;
  const versionRef = studentFeeRef.collection('versions').doc(versionId);
  const periodRef = studentFeeRef.collection('periods').doc(effectivePeriod);
  const request = {
    studentId,
    effectivePeriod,
    amountCents: 80_000,
    idempotencyKey,
  };
  const requestHash = createHash('sha256').update(JSON.stringify({
    operation: 'set_student_monthly_fee',
    studentId,
    effectivePeriod,
    amountCents: 80_000,
  })).digest('hex');
  const originalResult = { versionId, effectivePeriod, revision: 1, created: true };

  try {
    await Promise.all([
      studentFeeRef.set({ studentId, revision: 1 }),
      periodRef.set({ effectivePeriod, versionId, revision: 1 }),
      versionRef.set({
        id: versionId,
        studentId,
        familyId,
        effectivePeriod,
        previousVersionId: null,
        previousValue: null,
        newValue: { amountCents: 80_000 },
        changedAt: new Date(),
        changedBy: actorId,
        revision: 1,
        idempotencyKey,
        requestHash,
      }),
      operationRef.set({
        actorId,
        requestHash,
        result: originalResult,
        createdAt: new Date(),
      }),
    ]);

    const before = await studentFeeRef.collection('versions').get();
    assert.equal(before.size, 1);
    const replay = await setStudentMonthlyFeeHandler(adminRequest(actorId, request), db);
    const after = await studentFeeRef.collection('versions').get();

    assert.deepEqual(replay, {
      versionId,
      effectivePeriod,
      revision: 1,
      created: false,
    });
    assert.equal(after.size, 1);
    assert.equal(after.docs[0].id, versionId);
  } finally {
    await Promise.all([
      operationRef.delete().catch(() => undefined),
      db.recursiveDelete(studentFeeRef),
      db.recursiveDelete(db.collection('familyDiscountConfigurations').doc(familyId)),
      familyRef.delete(),
      studentRef.delete(),
    ]);
  }
});

test('fee and discount versions are append-only, idempotent and serialized', {
  skip: !isIsolatedDemo,
}, async () => {
  assert.equal(projectId.startsWith('demo-'), true);
  const { db, familyId, studentId, familyRef, studentRef } = await createFixture();
  const actorId = `fee-admin-${randomUUID()}`;
  const feeRoot = db.collection('studentFeeConfigurations').doc(studentId);
  const discountRoot = db.collection('familyDiscountConfigurations').doc(familyId);
  const currentPeriod = argentinaPeriod();
  const feeAprilPeriod = periodOffset(currentPeriod, 1);
  const feeJunePeriod = periodOffset(currentPeriod, 3);
  const feeSeptemberPeriod = periodOffset(currentPeriod, 6);
  const feeOctoberPeriod = periodOffset(currentPeriod, 7);
  const feeNovemberPeriod = periodOffset(currentPeriod, 8);
  const chargePeriod = periodOffset(currentPeriod, 2);
  const chargeId = monthlyChargeId(familyId, chargePeriod);
  const chargeRef = db.collection('charges').doc(chargeId);
  const feeKeys = [
    'fee-march',
    'fee-june',
    'fee-april',
    'fee-concurrent-a',
    'fee-concurrent-b',
    'fee-concurrent-replay',
  ];
  const discountKeys = ['discount-fixed', 'discount-percent', 'discount-waiver', 'discount-none'];

  try {
    const marchRequest = {
      studentId,
      effectivePeriod: currentPeriod,
      amountCents: 80_000,
      idempotencyKey: feeKeys[0],
    };
    const march = await setStudentMonthlyFeeHandler(adminRequest(actorId, marchRequest), db);
    const replay = await setStudentMonthlyFeeHandler(adminRequest(actorId, marchRequest), db);
    assert.equal(march.created, true);
    assert.equal(replay.created, false);
    assert.equal(replay.versionId, march.versionId);

    const june = await setStudentMonthlyFeeHandler(adminRequest(actorId, {
      studentId,
      effectivePeriod: feeJunePeriod,
      amountCents: 90_000,
      idempotencyKey: feeKeys[1],
    }), db);
    const april = await setStudentMonthlyFeeHandler(adminRequest(actorId, {
      studentId,
      effectivePeriod: feeAprilPeriod,
      amountCents: 85_000,
      idempotencyKey: feeKeys[2],
    }), db);
    const versions = feeRoot.collection('versions');
    const juneVersion = await versions.doc(june.versionId).get();
    const aprilVersion = await versions.doc(april.versionId).get();
    assert.deepEqual(juneVersion.get('previousValue'), { amountCents: 80_000 });
    assert.deepEqual(aprilVersion.get('previousValue'), { amountCents: 80_000 });
    assert.equal(juneVersion.get('changedBy'), actorId);
    assert.equal(juneVersion.get('effectivePeriod'), feeJunePeriod);
    assert.ok(juneVersion.get('changedAt'));

    const concurrentSameRequest = {
      studentId,
      effectivePeriod: feeNovemberPeriod,
      amountCents: 105_000,
      idempotencyKey: feeKeys[5],
    };
    const [sameKeyFirst, sameKeyReplay] = await Promise.all([
      setStudentMonthlyFeeHandler(adminRequest(actorId, concurrentSameRequest), db),
      setStudentMonthlyFeeHandler(adminRequest(actorId, concurrentSameRequest), db),
    ]);
    assert.equal(sameKeyFirst.versionId, sameKeyReplay.versionId);
    assert.equal(Number(sameKeyFirst.created) + Number(sameKeyReplay.created), 1);

    const concurrentResults = await Promise.all([
      setStudentMonthlyFeeHandler(adminRequest(actorId, {
        studentId,
        effectivePeriod: feeSeptemberPeriod,
        amountCents: 95_000,
        idempotencyKey: feeKeys[3],
      }), db),
      setStudentMonthlyFeeHandler(adminRequest(actorId, {
        studentId,
        effectivePeriod: feeOctoberPeriod,
        amountCents: 100_000,
        idempotencyKey: feeKeys[4],
      }), db),
    ]);
    assert.equal(new Set(concurrentResults.map((item) => item.revision)).size, 2);

    const fixed = await setFamilyDiscountHandler(adminRequest(actorId, {
      familyId,
      effectivePeriod: currentPeriod,
      discount: { type: 'fixed', amountCents: 10_000 },
      idempotencyKey: discountKeys[0],
    }), db);
    const percentage = await setFamilyDiscountHandler(adminRequest(actorId, {
      familyId,
      effectivePeriod: feeAprilPeriod,
      discount: { type: 'percentage', percentBasisPoints: 1_000 },
      idempotencyKey: discountKeys[1],
    }), db);
    const waiver = await setFamilyDiscountHandler(adminRequest(actorId, {
      familyId,
      effectivePeriod: periodOffset(currentPeriod, 2),
      discount: { type: 'full_waiver', reason: 'Integra la comisión y colabora en obras.' },
      idempotencyKey: discountKeys[2],
    }), db);
    const none = await setFamilyDiscountHandler(adminRequest(actorId, {
      familyId,
      effectivePeriod: feeJunePeriod,
      discount: { type: 'none' },
      idempotencyKey: discountKeys[3],
    }), db);

    const discountVersions = discountRoot.collection('versions');
    assert.deepEqual(
      (await discountVersions.doc(fixed.versionId).get()).get('previousValue'),
      null,
    );
    assert.deepEqual(
      (await discountVersions.doc(percentage.versionId).get()).get('previousValue'),
      { type: 'fixed', amountCents: 10_000 },
    );
    assert.deepEqual(
      (await discountVersions.doc(waiver.versionId).get()).get('newValue'),
      { type: 'full_waiver', reason: 'Integra la comisión y colabora en obras.' },
    );
    assert.deepEqual(
      (await discountVersions.doc(none.versionId).get()).get('previousValue'),
      { type: 'full_waiver', reason: 'Integra la comisión y colabora en obras.' },
    );
    assert.equal(
      (await db.collection('familyLedgerStates').doc(familyId).get()).exists,
      false,
    );
    assert.deepEqual(
      await Promise.all(['charges', 'payments', 'paymentAllocations', 'paymentReversals']
        .map(async (collectionName) => {
          const snapshot = await db.collection(collectionName)
            .where('familyId', '==', familyId)
            .get();
          return snapshot.size;
        })),
      [0, 0, 0, 0],
    );

    await assert.rejects(
      setStudentMonthlyFeeHandler(adminRequest(actorId, {
        studentId,
        effectivePeriod: currentPeriod,
        amountCents: 70_000,
        idempotencyKey: feeKeys[0],
      }), db),
      (error) => error.code === 'already-exists',
    );
  } finally {
    await Promise.all([
      ...feeKeys.map((key) => db.collection('feeConfigurationOperations')
        .doc(operationId(actorId, key)).delete().catch(() => undefined)),
      ...discountKeys.map((key) => db.collection('feeConfigurationOperations')
        .doc(operationId(actorId, key)).delete().catch(() => undefined)),
      chargeRef.delete().catch(() => undefined),
      clearConfigRoot(db, 'studentFeeConfigurations', studentId),
      clearConfigRoot(db, 'familyDiscountConfigurations', familyId),
      familyRef.delete(),
      studentRef.delete(),
    ]);
  }
});

test('a configuration change is rejected if its period already has a generated charge', {
  skip: !isIsolatedDemo,
}, async () => {
  const { db, familyId, studentId, familyRef, studentRef } = await createFixture();
  const actorId = `fee-admin-${randomUUID()}`;
  const period = argentinaPeriod();
  const chargeRef = db.collection('charges').doc(monthlyChargeId(familyId, period));
  const operationRefs = [
    db.collection('feeConfigurationOperations')
      .doc(operationId(actorId, 'current-charged-fee')),
    db.collection('feeConfigurationOperations')
      .doc(operationId(actorId, 'current-charged-discount')),
  ];

  try {
    await chargeRef.set({ id: chargeRef.id, familyId, period, amountCents: 80_000 });
    await assert.rejects(
      setStudentMonthlyFeeHandler(adminRequest(actorId, {
        studentId,
        effectivePeriod: period,
        amountCents: 90_000,
        idempotencyKey: 'current-charged-fee',
      }), db),
      (error) => error.code === 'failed-precondition',
    );
    await assert.rejects(
      setFamilyDiscountHandler(adminRequest(actorId, {
        familyId,
        effectivePeriod: period,
        discount: { type: 'fixed', amountCents: 1_000 },
        idempotencyKey: 'current-charged-discount',
      }), db),
      (error) => error.code === 'failed-precondition',
    );
    assert.deepEqual(await Promise.all(operationRefs.map(async (ref) => (await ref.get()).exists)), [
      false,
      false,
    ]);
    assert.equal((await chargeRef.get()).get('amountCents'), 80_000);
  } finally {
    await Promise.all([
      ...operationRefs.map((ref) => ref.delete().catch(() => undefined)),
      chargeRef.delete().catch(() => undefined),
      clearConfigRoot(db, 'studentFeeConfigurations', studentId),
      clearConfigRoot(db, 'familyDiscountConfigurations', familyId),
      familyRef.delete(),
      studentRef.delete(),
    ]);
  }
});
