import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';

const projectId = 'demo-efmg-families-isolated';
const authEmulatorHost = '127.0.0.1:19099';
const firestoreEmulatorHost = '127.0.0.1:18080';
const functionsEmulatorHost = '127.0.0.1:5001';
const adminEmail = 'families.manager@efmg.test';
const familyEmail = 'families.user@efmg.test';
const familyId = 'fixture-family-families-user-v1';
const guardianId = 'fixture-guardian-families-user-v1';
const studentIds = [
  'fixture-student-families-user-1',
  'fixture-student-families-user-2',
];

if (process.env.GCLOUD_PROJECT !== projectId) {
  throw new Error(`GCLOUD_PROJECT must be exactly ${projectId}.`);
}
if (process.env.FIREBASE_AUTH_EMULATOR_HOST !== authEmulatorHost) {
  throw new Error(`FIREBASE_AUTH_EMULATOR_HOST must be exactly ${authEmulatorHost}.`);
}
if (process.env.FIRESTORE_EMULATOR_HOST !== firestoreEmulatorHost) {
  throw new Error(`FIRESTORE_EMULATOR_HOST must be exactly ${firestoreEmulatorHost}.`);
}
if (process.env.FUNCTIONS_EMULATOR_HOST !== functionsEmulatorHost) {
  throw new Error(`FUNCTIONS_EMULATOR_HOST must be exactly ${functionsEmulatorHost}.`);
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
for (const credentialVariable of [
  'GOOGLE_APPLICATION_CREDENTIALS',
  'GOOGLE_APPLICATION_CREDENTIALS_JSON',
]) {
  if (process.env[credentialVariable]) {
    throw new Error('Tests must not use Google application credentials.');
  }
}
for (const otherEmulatorVariable of [
  'FIREBASE_DATABASE_EMULATOR_HOST',
  'FIREBASE_STORAGE_EMULATOR_HOST',
  'FIREBASE_FUNCTIONS_EMULATOR_HOST',
]) {
  if (process.env[otherEmulatorVariable]) {
    throw new Error(`${otherEmulatorVariable} is not permitted for this test.`);
  }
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
const {
  assertFails,
  assertSucceeds,
  initializeTestEnvironment,
} = require('@firebase/rules-unit-testing');
const {
  collection,
  collectionGroup,
  doc,
  getDoc,
  getDocs,
  query,
  where,
} = require('firebase/firestore');

async function signInWithMockGoogleCredential(email) {
  const claims = {
    iss: 'https://accounts.google.com',
    aud: projectId,
    sub: `efmg-isolated-${email.replace(/[^a-zA-Z0-9_-]/g, '-')}`,
    email,
    email_verified: true,
    name: email,
  };
  const postBody = new URLSearchParams({
    id_token: JSON.stringify(claims),
    providerId: 'google.com',
  });
  const response = await fetch(
    `http://${authEmulatorHost}/identitytoolkit.googleapis.com/v1/accounts:signInWithIdp?key=fake-api-key`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        requestUri: 'http://localhost',
        postBody: postBody.toString(),
        returnIdpCredential: true,
        returnSecureToken: true,
      }),
    },
  );
  const result = await response.json();
  if (!response.ok) {
    throw new Error(`Auth Emulator mock Google sign-in failed (${response.status}).`);
  }
  assert.equal(typeof result.localId, 'string');
  assert.equal(typeof result.idToken, 'string');
  return { uid: result.localId, idToken: result.idToken };
}

async function resolveAccess(idToken) {
  const response = await fetch(
    `http://${functionsEmulatorHost}/${projectId}/us-central1/resolveMyAccess`,
    {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${idToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ data: {} }),
    },
  );
  const body = await response.json();
  if (!response.ok) {
    throw new Error(`resolveMyAccess failed (${response.status}).`);
  }
  return body.result;
}

test('persisted identities resolve with mock Google credentials to isolated family access', async () => {
  const adminAuth = await signInWithMockGoogleCredential(adminEmail);
  const familyAuth = await signInWithMockGoogleCredential(familyEmail);
  const [adminAccess, familyAccess] = await Promise.all([
    resolveAccess(adminAuth.idToken),
    resolveAccess(familyAuth.idToken),
  ]);

  assert.equal(adminAccess.uid, adminAuth.uid);
  assert.equal(adminAccess.canManageFamilies, true);
  assert.equal(adminAccess.guardianId, null);
  assert.equal(familyAccess.uid, familyAuth.uid);
  assert.equal(familyAccess.canManageFamilies, false);
  assert.equal(familyAccess.guardianId, guardianId);
  assert.equal('permissions' in adminAccess, false);
  assert.equal('permissions' in familyAccess, false);

  const testEnv = await initializeTestEnvironment({
    projectId,
    firestore: {
      rules: readFileSync(
        fileURLToPath(new URL('../firestore.rules', import.meta.url)),
        'utf8',
      ),
    },
  });
  try {
    const adminDb = testEnv.authenticatedContext(adminAuth.uid).firestore();
    const familyDb = testEnv.authenticatedContext(familyAuth.uid).firestore();
    const [adminProfile, familyProfile] = await Promise.all([
      assertSucceeds(getDoc(doc(adminDb, 'users', adminAuth.uid))),
      assertSucceeds(getDoc(doc(familyDb, 'users', familyAuth.uid))),
    ]);
    assert.equal(adminProfile.data().role, 'user');
    assert.equal(familyProfile.data().role, 'user');

    await testEnv.withSecurityRulesDisabled(async (context) => {
      const db = context.firestore();
      const [managerAccess, familyAccessRecord] = await Promise.all([
        getDoc(doc(db, 'efmg2AdminAccess', adminAuth.uid)),
        getDoc(doc(db, 'efmg2AdminAccess', familyAuth.uid)),
      ]);
      assert.deepEqual(managerAccess.data().permissions, ['families.manage']);
      assert.equal(familyAccessRecord.exists(), false);
    });

    const allFamilies = await assertSucceeds(
      getDocs(query(collection(adminDb, 'families'))),
    );
    assert.ok(allFamilies.docs.some((family) => family.id === familyId));
    await assertFails(getDocs(query(collection(familyDb, 'families'))));

    const linkedFamilies = await assertSucceeds(
      getDocs(query(
        collectionGroup(familyDb, 'familyGuardianLinks'),
        where('guardianId', '==', guardianId),
        where('status', '==', 'active'),
      )),
    );
    assert.deepEqual(
      linkedFamilies.docs.map((link) => link.ref.parent.parent.id),
      [familyId],
    );
    assert.ok(await assertSucceeds(getDoc(doc(familyDb, 'families', familyId))));

    const familyStudents = await assertSucceeds(
      getDocs(query(
        collection(familyDb, 'administrativeStudents'),
        where('familyId', '==', familyId),
      )),
    );
    assert.deepEqual(
      familyStudents.docs.map((student) => student.id).sort(),
      [...studentIds].sort(),
    );
    await assertFails(
      getDocs(query(
        collection(familyDb, 'administrativeStudents'),
        where('familyId', '==', 'not-linked-family'),
      )),
    );
  } finally {
    await testEnv.cleanup();
  }
});
