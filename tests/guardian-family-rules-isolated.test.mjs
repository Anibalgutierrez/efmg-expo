import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { after, before, test } from 'node:test';
import {
  assertFails,
  assertSucceeds,
  initializeTestEnvironment,
} from '@firebase/rules-unit-testing';
import {
  collection,
  doc,
  getDoc,
  getDocs,
  query,
  setDoc,
  updateDoc,
  where,
} from 'firebase/firestore';

const projectId = 'demo-efmg-guardian-rules-isolated';
const emulatorHost = process.env.FIRESTORE_EMULATOR_HOST;
if (emulatorHost && !['127.0.0.1:28080', 'localhost:28080', '[::1]:28080'].includes(emulatorHost)) {
  throw new Error('Guardian Rules tests may only connect to the dedicated local Firestore Emulator.');
}
if (process.env.GCLOUD_PROJECT && process.env.GCLOUD_PROJECT !== projectId) {
  throw new Error(`Guardian Rules tests require the isolated project ${projectId}.`);
}

const rules = readFileSync(
  fileURLToPath(new URL('../firestore.rules', import.meta.url)),
  'utf8',
);
let testEnv;

async function seedData() {
  await testEnv.withSecurityRulesDisabled(async (context) => {
    const db = context.firestore();
    const timestamp = new Date();
    const families = [
      ['family-a', 'active'],
      ['family-b', 'active'],
      ['family-archived', 'archived'],
    ];
    await Promise.all(families.map(([familyId, status]) => setDoc(
      doc(db, 'families', familyId),
      { id: familyId, status, createdAt: timestamp, updatedAt: timestamp, createdBy: 'test' },
    )));
    await Promise.all([
      setDoc(doc(db, 'guardians', 'guardian-a'), {
        id: 'guardian-a',
        status: 'active',
      }),
      setDoc(doc(db, 'guardians', 'guardian-b'), {
        id: 'guardian-b',
        status: 'active',
      }),
      setDoc(doc(db, 'guardianAccountLinks', 'google-guardian-a'), {
        uid: 'google-guardian-a',
        guardianId: 'guardian-a',
        status: 'active',
        verifiedEmailHash: 'a'.repeat(64),
        lastOperationId: 'operation-a',
      }),
      setDoc(doc(db, 'guardianActiveAccountByGuardian', 'guardian-a'), {
        guardianId: 'guardian-a',
        uid: 'google-guardian-a',
        status: 'active',
        lastOperationId: 'operation-a',
      }),
      setDoc(doc(db, 'families', 'family-a', 'familyGuardianLinks', 'guardian-a'), {
        id: 'guardian-a',
        familyId: 'family-a',
        guardianId: 'guardian-a',
        status: 'active',
      }),
      setDoc(doc(db, 'families', 'family-b', 'familyGuardianLinks', 'guardian-b'), {
        id: 'guardian-b',
        familyId: 'family-b',
        guardianId: 'guardian-b',
        status: 'active',
      }),
      setDoc(doc(db, 'families', 'family-archived', 'familyGuardianLinks', 'guardian-a'), {
        id: 'guardian-a',
        familyId: 'family-archived',
        guardianId: 'guardian-a',
        status: 'active',
      }),
      setDoc(doc(db, 'administrativeStudents', 'student-a'), {
        id: 'student-a',
        familyId: 'family-a',
        status: 'active',
      }),
      setDoc(doc(db, 'administrativeStudents', 'student-b'), {
        id: 'student-b',
        familyId: 'family-b',
        status: 'active',
      }),
      setDoc(doc(db, 'administrativeStudents', 'student-archived'), {
        id: 'student-archived',
        familyId: 'family-archived',
        status: 'active',
      }),
      setDoc(doc(db, 'efmg2AdminAccess', 'families-manager'), {
        uid: 'families-manager',
        status: 'active',
        permissions: ['families.manage'],
        schemaVersion: 1,
      }),
    ]);
  });
}

before(async () => {
  if (!emulatorHost) return;
  testEnv = await initializeTestEnvironment({
    projectId,
    firestore: {
      host: '127.0.0.1',
      port: 28080,
      rules,
    },
  });
});

after(async () => {
  await testEnv?.cleanup();
});

test('Google guardian reads only active linked families and their students', {
  skip: !emulatorHost,
}, async () => {
  await seedData();
  const guardianDb = testEnv.authenticatedContext('google-guardian-a', {
    email: 'guardian@example.test',
    email_verified: true,
    firebase: {
      sign_in_provider: 'google.com',
      identities: { 'google.com': ['guardian@example.test'] },
    },
  }).firestore();

  await assertSucceeds(getDoc(doc(guardianDb, 'families', 'family-a')));
  await assertSucceeds(getDoc(doc(guardianDb, 'administrativeStudents', 'student-a')));
  await assertSucceeds(getDocs(query(
    collection(guardianDb, 'administrativeStudents'),
    where('familyId', '==', 'family-a'),
  )));
  await assertFails(getDoc(doc(guardianDb, 'families', 'family-b')));
  await assertFails(getDoc(doc(guardianDb, 'administrativeStudents', 'student-b')));
  await assertFails(getDoc(doc(guardianDb, 'families', 'family-archived')));
  await assertFails(getDoc(doc(guardianDb, 'administrativeStudents', 'student-archived')));

  await testEnv.withSecurityRulesDisabled(async (context) => {
    await updateDoc(doc(
      context.firestore(),
      'guardianAccountLinks',
      'google-guardian-a',
    ), { status: 'revoked' });
  });
  await assertFails(getDoc(doc(guardianDb, 'families', 'family-a')));
  await assertFails(getDoc(doc(guardianDb, 'administrativeStudents', 'student-a')));
});

test('guardian reads require a matching active reverse account index', {
  skip: !emulatorHost,
}, async () => {
  await seedData();
  const guardianDb = testEnv.authenticatedContext('google-guardian-a', {
    email: 'guardian@example.test',
    email_verified: true,
    firebase: {
      sign_in_provider: 'google.com',
      identities: { 'google.com': ['guardian@example.test'] },
    },
  }).firestore();

  await testEnv.withSecurityRulesDisabled(async (context) => {
    await context.firestore()
      .doc('guardianActiveAccountByGuardian/guardian-a')
      .delete();
  });
  await assertFails(getDoc(doc(guardianDb, 'families', 'family-a')));

  await testEnv.withSecurityRulesDisabled(async (context) => {
    await setDoc(doc(
      context.firestore(),
      'guardianActiveAccountByGuardian',
      'guardian-a',
    ), {
      guardianId: 'guardian-a',
      uid: 'different-uid',
      status: 'active',
      lastOperationId: 'operation-a',
    });
  });
  await assertFails(getDoc(doc(guardianDb, 'administrativeStudents', 'student-a')));
});

test('unverified, non-Google, and unlinked accounts cannot read family data', {
  skip: !emulatorHost,
}, async () => {
  await seedData();
  const passwordDb = testEnv.authenticatedContext('google-guardian-a', {
    email: 'guardian@example.test',
    email_verified: true,
    firebase: { sign_in_provider: 'password' },
  }).firestore();
  const unverifiedDb = testEnv.authenticatedContext('google-guardian-a', {
    email: 'guardian@example.test',
    email_verified: false,
    firebase: { sign_in_provider: 'google.com' },
  }).firestore();
  const unlinkedDb = testEnv.authenticatedContext('no-active-link', {
    email: 'other@example.test',
    email_verified: true,
    firebase: { sign_in_provider: 'google.com' },
  }).firestore();

  await assertFails(getDoc(doc(passwordDb, 'families', 'family-a')));
  await assertFails(getDoc(doc(unverifiedDb, 'administrativeStudents', 'student-a')));
  await assertFails(getDoc(doc(unlinkedDb, 'families', 'family-a')));
});

test('families.manage reads administration data but cannot write directly', {
  skip: !emulatorHost,
}, async () => {
  await seedData();
  const adminDb = testEnv.authenticatedContext('families-manager').firestore();
  await assertSucceeds(getDoc(doc(adminDb, 'families', 'family-a')));
  await assertSucceeds(getDoc(doc(adminDb, 'administrativeStudents', 'student-a')));
  await assertFails(setDoc(doc(adminDb, 'families', 'direct-family'), {
    id: 'direct-family',
    status: 'active',
  }));
  await assertFails(setDoc(doc(adminDb, 'administrativeStudents', 'direct-student'), {
    id: 'direct-student',
    familyId: 'family-a',
  }));
  await assertFails(updateDoc(doc(adminDb, 'guardians', 'guardian-a'), {
    status: 'inactive',
  }));
  await assertFails(updateDoc(doc(adminDb, 'guardianAccountLinks', 'google-guardian-a'), {
    status: 'revoked',
  }));
});
