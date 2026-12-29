import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import Module from 'node:module';
import test from 'node:test';

const projectId = 'demo-efmg-families-isolated';
const firestoreEmulatorHost = '127.0.0.1:18080';
const authEmulatorHost = '127.0.0.1:19099';
if (process.env.GCLOUD_PROJECT !== projectId) {
  throw new Error(`GCLOUD_PROJECT must be exactly ${projectId}.`);
}
for (const projectVariable of [
  'GOOGLE_CLOUD_PROJECT',
  'CLOUDSDK_CORE_PROJECT',
  'FIREBASE_PROJECT_ID',
]) {
  if (process.env[projectVariable] && process.env[projectVariable] !== projectId) {
    throw new Error(`${projectVariable} must be exactly ${projectId}.`);
  }
}
if (process.env.FIRESTORE_EMULATOR_HOST !== firestoreEmulatorHost) {
  throw new Error(`FIRESTORE_EMULATOR_HOST must be exactly ${firestoreEmulatorHost}.`);
}
if (process.env.FIREBASE_AUTH_EMULATOR_HOST !== authEmulatorHost) {
  throw new Error(`FIREBASE_AUTH_EMULATOR_HOST must be exactly ${authEmulatorHost}.`);
}
for (const unusedEmulatorVariable of [
  'FIREBASE_DATABASE_EMULATOR_HOST',
  'FIREBASE_STORAGE_EMULATOR_HOST',
  'FIREBASE_FUNCTIONS_EMULATOR_HOST',
  'FUNCTIONS_EMULATOR',
]) {
  if (process.env[unusedEmulatorVariable]) {
    throw new Error(`${unusedEmulatorVariable} is not permitted for these tests.`);
  }
}
if (process.env.GOOGLE_APPLICATION_CREDENTIALS) {
  throw new Error('Tests must not use Google application credentials.');
}
if (process.env.FIREBASE_CONFIG) {
  let firebaseConfig;
  try {
    firebaseConfig = JSON.parse(process.env.FIREBASE_CONFIG);
  } catch {
    throw new Error('FIREBASE_CONFIG must be unset or isolated JSON with only projectId.');
  }
  if (
    !firebaseConfig
    || typeof firebaseConfig !== 'object'
    || Array.isArray(firebaseConfig)
    || firebaseConfig.projectId !== projectId
    || Object.keys(firebaseConfig).some((key) => key !== 'projectId')
  ) {
    throw new Error('FIREBASE_CONFIG must target only the isolated project.');
  }
}

const require = createRequire(import.meta.url);
const ts = require('typescript');
const { resolve } = path;
const sourceModule = (...parts) => resolve(
  fileURLToPath(new URL('..', import.meta.url)),
  ...parts,
);
const {
  assertFails,
  assertSucceeds,
  initializeTestEnvironment,
} = require('@firebase/rules-unit-testing');
const {
  collection,
  deleteDoc,
  doc,
  getDoc,
  getDocs,
  query,
  Timestamp,
} = require('firebase/firestore');

test('family services scope reads by resolved guardian identity and preserve admin listing', async () => {
  const fixtureId = randomUUID();
  const familyUid = `family-auth-${fixtureId}`;
  const unlinkedUid = `unlinked-auth-${fixtureId}`;
  const adminUid = `admin-${fixtureId}`;
  const managerUid = `family-manager-${fixtureId}`;
  const ownFamilyId = `family-own-${fixtureId}`;
  const otherFamilyId = `family-other-${fixtureId}`;
  const ownGuardianId = `guardian-own-${fixtureId}`;
  const otherGuardianId = `guardian-other-${fixtureId}`;
  const ownStudentId = `student-own-${fixtureId}`;
  const otherStudentId = `student-other-${fixtureId}`;
  let currentUid = '';
  let currentDb;
  let resolvedGuardianId = null;
  const familyManagementUids = new Set([adminUid, managerUid]);
  const fakeAuth = {};
  Object.defineProperty(fakeAuth, 'currentUser', {
    get: () => (currentUid ? { uid: currentUid } : null),
  });
  const fakeConfig = {
    auth: fakeAuth,
    get db() { return currentDb; },
  };

  const originalLoad = Module._load;
  const originalTypeScriptLoader = Module._extensions['.ts'];
  const callableArguments = [];
  const fakeFunctions = {
    getFunctions: () => ({}),
    httpsCallable: (_functions, functionName) => {
      assert.equal(functionName, 'resolveMyAccess');
      return async (...args) => {
        callableArguments.push(args);
        return {
          data: {
            uid: currentUid,
            assignments: [],
            guardianId: resolvedGuardianId,
            canManageFamilies: familyManagementUids.has(currentUid),
            canManageFamilyGuardians: familyManagementUids.has(currentUid),
          },
        };
      };
    },
  };
  Module._extensions['.ts'] = (module, filename) => {
    const source = readFileSync(filename, 'utf8');
    const output = ts.transpileModule(source, {
      compilerOptions: {
        module: ts.ModuleKind.CommonJS,
        target: ts.ScriptTarget.ES2022,
        esModuleInterop: true,
      },
      fileName: filename,
    }).outputText;
    module._compile(output, filename);
  };
  Module._load = function (request, parent, isMain) {
    const resolvedRequest = Module._resolveFilename(request, parent, isMain);
    if (resolvedRequest === sourceModule('firebase', 'config.ts')) return fakeConfig;
    if (request === 'firebase/functions') return fakeFunctions;
    return originalLoad.call(this, request, parent, isMain);
  };

  let familyService;
  let guardianService;
  let studentService;
  let familyStudentService;
  try {
    require(sourceModule('features', 'access', 'services', 'resolved-access.service.ts'));
    familyService = require(sourceModule(
      'features', 'families', 'services', 'families.service.ts',
    ));
    guardianService = require(sourceModule(
      'features', 'families', 'services', 'guardians.service.ts',
    ));
    studentService = require(sourceModule(
      'features', 'students', 'services', 'administrative-students.service.ts',
    ));
    familyStudentService = require(sourceModule(
      'features', 'students', 'services', 'family-students.service.ts',
    ));
  } finally {
    Module._load = originalLoad;
    if (originalTypeScriptLoader) {
      Module._extensions['.ts'] = originalTypeScriptLoader;
    } else {
      delete Module._extensions['.ts'];
    }
  }

  const testEnv = await initializeTestEnvironment({
    projectId,
    firestore: {
      rules: readFileSync(fileURLToPath(new URL('../firestore.rules', import.meta.url)), 'utf8'),
    },
  });

  try {
    const now = Timestamp.now();
    await testEnv.withSecurityRulesDisabled(async (context) => {
      const seedDb = context.firestore();
      for (const uid of [familyUid, unlinkedUid, adminUid, managerUid]) {
        await seedDb.doc(`users/${uid}`).set({
          id: uid,
          role: uid === adminUid ? 'admin' : 'user',
        });
      }
      await seedDb.doc(`efmg2AdminAccess/${adminUid}`).set({
        uid: adminUid,
        status: 'active',
        permissions: ['system.admin', 'families.manage'],
        schemaVersion: 1,
      });
      await seedDb.doc(`efmg2AdminAccess/${managerUid}`).set({
        uid: managerUid,
        status: 'active',
        permissions: ['families.manage'],
        schemaVersion: 1,
      });
      for (const familyId of [ownFamilyId, otherFamilyId]) {
        await seedDb.doc(`families/${familyId}`).set({
          id: familyId,
          status: 'active',
          createdAt: now,
          updatedAt: now,
          createdBy: adminUid,
        });
      }
      for (const [familyId, guardianId] of [
        [ownFamilyId, ownGuardianId],
        [otherFamilyId, otherGuardianId],
      ]) {
        await seedDb.doc(`families/${familyId}/familyGuardianLinks/${guardianId}`).set({
          id: guardianId,
          familyId,
          guardianId,
          relationship: 'parent',
          status: 'active',
          createdAt: now,
          createdBy: adminUid,
        });
      }
      for (const [guardianId, firstName] of [
        [ownGuardianId, 'Own'],
        [otherGuardianId, 'Other'],
      ]) {
        await seedDb.doc(`guardians/${guardianId}`).set({
          id: guardianId,
          firstName,
          lastName: 'Guardian',
          phone: '+5491100000000',
          status: 'active',
          createdAt: now,
          updatedAt: now,
          createdBy: adminUid,
        });
      }
      for (const [studentId, familyId] of [
        [ownStudentId, ownFamilyId],
        [otherStudentId, otherFamilyId],
      ]) {
        await seedDb.doc(`administrativeStudents/${studentId}`).set({
          id: studentId,
          familyId,
          firstName: studentId,
          lastName: 'Test',
          categoryId: 'cat2017',
          status: 'active',
          enrollmentDate: now,
          createdAt: now,
          updatedAt: now,
          createdBy: adminUid,
        });
      }
      await seedDb.doc(`guardianAccountLinks/${familyUid}`).set({
        uid: familyUid,
        guardianId: ownGuardianId,
        status: 'active',
        lastOperationId: `guardian-link-${fixtureId}`,
      });
      await seedDb.doc(`guardianActiveAccountByGuardian/${ownGuardianId}`).set({
        guardianId: ownGuardianId,
        uid: familyUid,
        status: 'active',
        lastOperationId: `guardian-link-${fixtureId}`,
      });
    });

    currentUid = familyUid;
    currentDb = testEnv.authenticatedContext(currentUid).firestore();
    resolvedGuardianId = ownGuardianId;
    assert.notEqual(familyUid, ownGuardianId);

    const accessModule = require(sourceModule(
      'features', 'access', 'services', 'resolved-access.service.ts',
    ));
    const resolvedAccess = await accessModule.resolveMyAccess('client-forged-guardian');
    assert.equal(resolvedAccess.uid, familyUid);
    assert.equal(resolvedAccess.guardianId, ownGuardianId);
    assert.equal(resolvedAccess.canManageFamilies, false);
    assert.deepEqual(callableArguments.at(-1), []);

    assert.deepEqual((await familyService.listFamilies()).map((family) => family.id), [ownFamilyId]);
    assert.equal((await familyService.getFamily(ownFamilyId)).id, ownFamilyId);
    assert.deepEqual(
      (await studentService.listAdministrativeStudentsByFamily(ownFamilyId))
        .map((student) => student.id),
      [ownStudentId],
    );
    assert.deepEqual(
      (await familyStudentService.listFamilyStudents(ownFamilyId))
        .map((student) => student.id),
      [ownStudentId],
    );
    assert.equal((await guardianService.getGuardianProfile()).id, ownGuardianId);
    await assert.rejects(
      () => guardianService.getGuardianProfile(otherGuardianId),
      /only read its resolved guardian profile/,
    );
    await assertFails(getDocs(query(collection(currentDb, 'families'))));
    await assert.rejects(() => familyService.getFamily(otherFamilyId));
    await assert.rejects(() => familyStudentService.listFamilyStudents(otherFamilyId));
    await assertFails(getDoc(doc(currentDb, 'families', otherFamilyId)));
    await assertFails(getDoc(doc(currentDb, 'administrativeStudents', otherStudentId)));

    currentUid = unlinkedUid;
    currentDb = testEnv.authenticatedContext(currentUid).firestore();
    resolvedGuardianId = null;
    assert.equal((await accessModule.resolveMyAccess()).canManageFamilies, false);
    assert.deepEqual(await familyService.listFamilies(), []);
    await assertFails(getDocs(query(collection(currentDb, 'families'))));
    await assert.rejects(() => familyStudentService.listFamilyStudents(ownFamilyId));
    assert.equal(await guardianService.getGuardianProfile(ownGuardianId), null);

    currentUid = adminUid;
    currentDb = testEnv.authenticatedContext(currentUid).firestore();
    const adminFamilyIds = new Set(
      (await familyService.listFamilies()).map((family) => family.id),
    );
    assert.equal(adminFamilyIds.has(ownFamilyId), true);
    assert.equal(adminFamilyIds.has(otherFamilyId), true);
    await assertSucceeds(getDocs(query(collection(currentDb, 'families'))));
    assert.equal(
      (await guardianService.getGuardianProfile(otherGuardianId)).id,
      otherGuardianId,
    );
    assert.deepEqual(
      (await studentService.listAdministrativeStudentsByFamily(otherFamilyId))
        .map((student) => student.id),
      [otherStudentId],
    );

    currentUid = managerUid;
    currentDb = testEnv.authenticatedContext(currentUid).firestore();
    assert.equal((await accessModule.resolveMyAccess()).canManageFamilies, true);
    const managerFamilyIds = new Set(
      (await familyService.listFamilies()).map((family) => family.id),
    );
    assert.equal(managerFamilyIds.has(ownFamilyId), true);
    assert.equal(managerFamilyIds.has(otherFamilyId), true);
    await assertSucceeds(getDocs(query(collection(currentDb, 'families'))));
  } finally {
    await testEnv.withSecurityRulesDisabled(async (context) => {
      const cleanupDb = context.firestore();
      await Promise.all([
        deleteDoc(doc(cleanupDb, 'users', familyUid)),
        deleteDoc(doc(cleanupDb, 'users', unlinkedUid)),
        deleteDoc(doc(cleanupDb, 'users', adminUid)),
        deleteDoc(doc(cleanupDb, 'users', managerUid)),
        deleteDoc(doc(cleanupDb, 'efmg2AdminAccess', adminUid)),
        deleteDoc(doc(cleanupDb, 'efmg2AdminAccess', managerUid)),
        deleteDoc(doc(cleanupDb, 'families', ownFamilyId)),
        deleteDoc(doc(cleanupDb, 'families', otherFamilyId)),
        deleteDoc(doc(cleanupDb, 'families', ownFamilyId, 'familyGuardianLinks', ownGuardianId)),
        deleteDoc(doc(cleanupDb, 'families', otherFamilyId, 'familyGuardianLinks', otherGuardianId)),
        deleteDoc(doc(cleanupDb, 'guardians', ownGuardianId)),
        deleteDoc(doc(cleanupDb, 'guardians', otherGuardianId)),
        deleteDoc(doc(cleanupDb, 'administrativeStudents', ownStudentId)),
        deleteDoc(doc(cleanupDb, 'administrativeStudents', otherStudentId)),
        deleteDoc(doc(cleanupDb, 'guardianAccountLinks', familyUid)),
        deleteDoc(doc(cleanupDb, 'guardianActiveAccountByGuardian', ownGuardianId)),
      ]);
    });
    await testEnv.cleanup();
  }
});
