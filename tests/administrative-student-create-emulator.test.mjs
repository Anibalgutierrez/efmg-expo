import assert from 'node:assert/strict';
import { randomUUID, createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';

const projectId = 'demo-efmg-treasury';
const emulatorHost = '127.0.0.1:8080';
const configuredHost = process.env.FIRESTORE_EMULATOR_HOST;
if (configuredHost && configuredHost !== emulatorHost) {
  throw new Error('Tests must only connect to the local Firestore Emulator.');
}
if (process.env.GCLOUD_PROJECT && process.env.GCLOUD_PROJECT !== projectId) {
  throw new Error(`Tests require the isolated project ${projectId}.`);
}
if (process.env.GOOGLE_APPLICATION_CREDENTIALS) {
  throw new Error('Tests must not use Google application credentials.');
}

const require = createRequire(new URL('../functions/package.json', import.meta.url));

test('administrative student creation is authorized, validated, associated, auditable and idempotent', {
  skip: !configuredHost,
}, async () => {
  const { initializeApp, deleteApp } = require('firebase-admin/app');
  const { getFirestore, Timestamp } = require('firebase-admin/firestore');
  const { createAdministrativeStudentHandler } = require(
    '../functions/lib/families/create-administrative-student.js',
  );
  const {
    assertFails,
    initializeTestEnvironment,
  } = require('@firebase/rules-unit-testing');
  const { doc, setDoc, updateDoc } = require('firebase/firestore');

  const app = initializeApp({ projectId }, `administrative-student-${randomUUID()}`);
  const db = getFirestore(app);
  const testEnv = await initializeTestEnvironment({
    projectId,
    firestore: {
      rules: readFileSync(
        fileURLToPath(new URL('../firestore.rules', import.meta.url)),
        'utf8',
      ),
    },
  });

  const suffix = randomUUID();
  const adminUid = `student-admin-${suffix}`;
  const deniedUid = `student-denied-${suffix}`;
  const familyId = `student-family-${suffix}`;
  const archivedFamilyId = `student-family-archived-${suffix}`;
  const operationIds = new Set();
  const studentIds = new Set();
  const auditIds = new Set();
  const adminAccessRef = db.collection('efmg2AdminAccess').doc(adminUid);
  const deniedAccessRef = db.collection('efmg2AdminAccess').doc(deniedUid);
  const familyRef = db.collection('families').doc(familyId);
  const archivedFamilyRef = db.collection('families').doc(archivedFamilyId);
  const handler = (uid, data) => createAdministrativeStudentHandler({
    auth: { uid },
    data,
  }, db);
  const validInput = (overrides = {}) => ({
    familyId,
    firstName: '  Alba  ',
    lastName: '  González  ',
    categoryId: 'cat2017',
    status: 'active',
    enrollmentDateMillis: Date.parse('2026-03-01T12:00:00-03:00'),
    idempotencyKey: randomUUID(),
    ...overrides,
  });
  const operationIdFor = (key) => createHash('sha256').update(key, 'utf8').digest('hex');

  try {
    await Promise.all([
      adminAccessRef.set({
        uid: adminUid,
        status: 'active',
        permissions: ['families.manage'],
        schemaVersion: 1,
      }),
      deniedAccessRef.set({
        uid: deniedUid,
        status: 'active',
        permissions: [],
        schemaVersion: 1,
      }),
      familyRef.set({
        id: familyId,
        status: 'active',
      }),
      archivedFamilyRef.set({
        id: archivedFamilyId,
        status: 'archived',
      }),
    ]);

    const deniedInput = validInput();
    const deniedOperationId = operationIdFor(deniedInput.idempotencyKey);
    operationIds.add(deniedOperationId);
    await assert.rejects(
      handler(deniedUid, deniedInput),
      { code: 'permission-denied' },
    );
    assert.equal(
      (await db.collection('administrativeStudentCreationOperations').doc(deniedOperationId).get()).exists,
      false,
    );

    const invalidInputs = [
      { ...validInput(), extraField: true },
      validInput({ familyId: 'bad/family' }),
      validInput({ firstName: ' '.repeat(2) }),
      validInput({ firstName: 'x'.repeat(101) }),
      validInput({ lastName: '' }),
      validInput({ categoryId: 'unknown-category' }),
      validInput({ status: 'pending' }),
      validInput({ enrollmentDateMillis: '2026-03-01' }),
      validInput({ status: 'withdrawn' }),
      validInput({
        withdrawalDateMillis: Date.parse('2026-02-28T12:00:00-03:00'),
      }),
      validInput({ sportsPlayerId: 'invalid/player/id' }),
      validInput({ sportsPlayerId: 'unknown-player' }),
      validInput({ idempotencyKey: 'short' }),
    ];
    for (const invalidInput of invalidInputs) {
      operationIds.add(operationIdFor(invalidInput.idempotencyKey));
      await assert.rejects(
        handler(adminUid, invalidInput),
        { code: 'invalid-argument' },
      );
    }

    const missingFamilyInput = validInput({ familyId: `missing-${suffix}` });
    operationIds.add(operationIdFor(missingFamilyInput.idempotencyKey));
    await assert.rejects(
      handler(adminUid, missingFamilyInput),
      { code: 'not-found' },
    );
    const archivedFamilyInput = validInput({ familyId: archivedFamilyId });
    operationIds.add(operationIdFor(archivedFamilyInput.idempotencyKey));
    await assert.rejects(
      handler(adminUid, archivedFamilyInput),
      { code: 'failed-precondition' },
    );

    const firstInput = validInput();
    const firstOperationId = operationIdFor(firstInput.idempotencyKey);
    operationIds.add(firstOperationId);
    const firstResult = await handler(adminUid, firstInput);
    studentIds.add(firstResult.studentId);
    auditIds.add(`studentCreated_${firstOperationId}`);
    assert.deepEqual(await handler(adminUid, firstInput), firstResult);

    const firstStudentRef = db.collection('administrativeStudents').doc(firstResult.studentId);
    const firstStudent = await firstStudentRef.get();
    assert.deepEqual(Object.keys(firstStudent.data()).sort(), [
      'categoryId',
      'createdAt',
      'createdBy',
      'familyId',
      'firstName',
      'id',
      'lastName',
      'status',
      'updatedAt',
      'enrollmentDate',
    ].sort());
    assert.equal(firstStudent.get('id'), firstResult.studentId);
    assert.equal(firstStudent.get('familyId'), familyId);
    assert.equal(firstStudent.get('firstName'), 'Alba');
    assert.equal(firstStudent.get('lastName'), 'González');
    assert.equal(firstStudent.get('categoryId'), 'cat2017');
    assert.equal(firstStudent.get('status'), 'active');
    assert.ok(firstStudent.get('enrollmentDate') instanceof Timestamp);
    assert.equal(firstStudent.get('createdBy'), adminUid);

    const operation = await db
      .collection('administrativeStudentCreationOperations')
      .doc(firstOperationId)
      .get();
    assert.equal(operation.get('studentId'), firstResult.studentId);
    assert.equal(operation.get('familyId'), familyId);
    const audit = await db
      .collection('administrativeStudentAudit')
      .doc(`studentCreated_${firstOperationId}`)
      .get();
    assert.equal(audit.get('action'), 'administrativeStudent.created');
    assert.equal(audit.get('studentId'), firstResult.studentId);
    assert.equal(audit.get('familyId'), familyId);
    assert.equal(audit.get('actorUid'), adminUid);
    assert.ok(audit.get('createdAt'));

    await assert.rejects(
      handler(adminUid, { ...firstInput, firstName: 'Another name' }),
      { code: 'already-exists' },
    );

    const secondInput = validInput({
      firstName: 'Bruno',
      status: 'withdrawn',
      withdrawalDateMillis: Date.parse('2026-03-01T08:00:00-03:00'),
      sportsPlayerId: '2017-001',
    });
    const secondOperationId = operationIdFor(secondInput.idempotencyKey);
    operationIds.add(secondOperationId);
    const secondResult = await handler(adminUid, secondInput);
    studentIds.add(secondResult.studentId);
    auditIds.add(`studentCreated_${secondOperationId}`);
    const secondStudent = await db
      .collection('administrativeStudents')
      .doc(secondResult.studentId)
      .get();
    assert.equal(secondStudent.get('familyId'), familyId);
    assert.equal(secondStudent.get('status'), 'withdrawn');
    assert.equal(secondStudent.get('sportsPlayerId'), '2017-001');
    assert.ok(secondStudent.get('withdrawalDate') instanceof Timestamp);
    assert.equal(
      (await db.collection('administrativeStudents').where('familyId', '==', familyId).get()).size,
      2,
    );

    const clientDb = testEnv.authenticatedContext(adminUid).firestore();
    const directStudentRef = doc(clientDb, 'administrativeStudents', `direct-${suffix}`);
    await assertFails(setDoc(directStudentRef, {
      id: `direct-${suffix}`,
      familyId,
      firstName: 'No',
      lastName: 'Directo',
      categoryId: 'cat2017',
      status: 'active',
      enrollmentDate: new Date(),
      createdAt: new Date(),
      updatedAt: new Date(),
      createdBy: adminUid,
    }));
    await assertFails(updateDoc(
      doc(clientDb, 'administrativeStudents', firstResult.studentId),
      { firstName: 'No directo' },
    ));
  } finally {
    await Promise.all([
      ...[...operationIds].map((id) => (
        db.collection('administrativeStudentCreationOperations').doc(id).delete().catch(() => undefined)
      )),
      ...[...auditIds].map((id) => (
        db.collection('administrativeStudentAudit').doc(id).delete().catch(() => undefined)
      )),
      ...[...studentIds].map((id) => (
        db.collection('administrativeStudents').doc(id).delete().catch(() => undefined)
      )),
      familyRef.delete().catch(() => undefined),
      archivedFamilyRef.delete().catch(() => undefined),
      adminAccessRef.delete().catch(() => undefined),
      deniedAccessRef.delete().catch(() => undefined),
    ]);
    await testEnv.cleanup();
    await deleteApp(app);
  }
});
