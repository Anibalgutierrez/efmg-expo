import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { after, test } from 'node:test';
import {
  initializeApp as initializeClientApp,
  deleteApp,
} from 'firebase/app';
import {
  connectAuthEmulator,
  createUserWithEmailAndPassword,
  GoogleAuthProvider,
  signInWithCredential,
  getAuth,
} from 'firebase/auth';
import {
  collection,
  connectFirestoreEmulator,
  doc,
  getDocFromServer,
  getDocsFromServer,
  getFirestore as getClientFirestore,
  query,
  where,
} from 'firebase/firestore';
import {
  connectFunctionsEmulator,
  getFunctions,
  httpsCallable,
} from 'firebase/functions';

const projectId = 'demo-efmg-guardian-flow-isolated';
const expectedFirestoreHost = '127.0.0.1:28080';
const expectedAuthHost = '127.0.0.1:29099';
const expectedFunctionsPort = 25001;
const require = createRequire(new URL('../functions/package.json', import.meta.url));
const {
  deleteApp: deleteAdminApp,
  getApps: getAdminApps,
  initializeApp: initializeAdminApp,
} = require('firebase-admin/app');
const { getAuth: getAdminAuth } = require('firebase-admin/auth');
const {
  getFirestore: getAdminFirestore,
  Timestamp,
} = require('firebase-admin/firestore');
const clientApps = [];
let adminApp;

const configuredFirestoreHost = process.env.FIRESTORE_EMULATOR_HOST;
const configuredAuthHost = process.env.FIREBASE_AUTH_EMULATOR_HOST;
const emulatorConfigured = configuredFirestoreHost === expectedFirestoreHost
  && configuredAuthHost === expectedAuthHost
  && process.env.GCLOUD_PROJECT === projectId;

if (configuredFirestoreHost && configuredFirestoreHost !== expectedFirestoreHost) {
  throw new Error('Integration tests may only connect to their dedicated Firestore Emulator.');
}
if (configuredAuthHost && configuredAuthHost !== expectedAuthHost) {
  throw new Error('Integration tests may only connect to their dedicated Auth Emulator.');
}
if (process.env.GCLOUD_PROJECT && process.env.GCLOUD_PROJECT !== projectId) {
  throw new Error(`Integration tests require the isolated project ${projectId}.`);
}

after(async () => {
  await Promise.all(clientApps.map((app) => deleteApp(app)));
  if (adminApp) await deleteAdminApp(adminApp);
});

test('synthetic invite acceptance, access resolution, Rules reads, and revocation use local emulators', {
  skip: !emulatorConfigured,
}, async () => {
  const { startGuardianAccountLinkHandler } = require(
    '../functions/lib/families/guardian-account-links.js',
  );
  assert.equal(getAdminApps().length, 0);

  adminApp = initializeAdminApp({ projectId }, `guardian-flow-${randomUUID()}`);
  const adminSdkAuth = getAdminAuth(adminApp);
  const adminDb = getAdminFirestore(adminApp);

  const appOptions = {
    apiKey: 'emulator-only-api-key',
    authDomain: 'localhost',
    projectId,
    appId: 'emulator-only-app',
  };
  const adminClientApp = initializeClientApp(appOptions, `guardian-admin-${randomUUID()}`);
  const guardianClientApp = initializeClientApp(appOptions, `guardian-user-${randomUUID()}`);
  clientApps.push(adminClientApp, guardianClientApp);

  const adminAuth = getAuth(adminClientApp);
  const guardianAuth = getAuth(guardianClientApp);
  connectAuthEmulator(adminAuth, `http://${expectedAuthHost}`, { disableWarnings: true });
  connectAuthEmulator(guardianAuth, `http://${expectedAuthHost}`, { disableWarnings: true });
  const adminClientDb = getClientFirestore(adminClientApp);
  const guardianClientDb = getClientFirestore(guardianClientApp);
  connectFirestoreEmulator(adminClientDb, '127.0.0.1', 28080);
  connectFirestoreEmulator(guardianClientDb, '127.0.0.1', 28080);
  const adminFunctions = getFunctions(adminClientApp);
  const guardianFunctions = getFunctions(guardianClientApp);
  connectFunctionsEmulator(adminFunctions, '127.0.0.1', expectedFunctionsPort);
  connectFunctionsEmulator(guardianFunctions, '127.0.0.1', expectedFunctionsPort);

  const suffix = randomUUID();
  const guardianId = `guardian-${suffix}`;
  const familyId = `family-${suffix}`;
  const email = `guardian-${suffix}@example.test`;
  const adminCredential = await createUserWithEmailAndPassword(
    adminAuth,
    `admin-${suffix}@example.test`,
    'Synthetic-Only-Password-123!',
  );
  const adminUid = adminCredential.user.uid;
  const adminTimestamp = Timestamp.now();
  await adminDb.collection('efmg2AdminAccess').doc(adminUid).set({
    uid: adminUid,
    status: 'active',
    permissions: ['families.manage'],
    schemaVersion: 1,
  });
  await Promise.all([
    adminDb.collection('guardians').doc(guardianId).set({
      id: guardianId,
      firstName: 'Synthetic',
      lastName: 'Guardian',
      phone: '+541112345678',
      email,
      emailConfirmedByAdminAt: adminTimestamp,
      emailConfirmedByAdminUid: adminUid,
      status: 'active',
    }),
    adminDb.collection('families').doc(familyId).set({
      id: familyId,
      status: 'active',
      createdAt: adminTimestamp,
      updatedAt: adminTimestamp,
      createdBy: adminUid,
    }),
    adminDb.collection('families').doc(familyId)
      .collection('familyGuardianLinks').doc(guardianId).set({
        id: guardianId,
        familyId,
        guardianId,
        relationship: 'parent',
        status: 'active',
        createdAt: adminTimestamp,
        createdBy: adminUid,
      }),
    adminDb.collection('administrativeStudents').doc(`student-${suffix}`).set({
      id: `student-${suffix}`,
      familyId,
      status: 'active',
    }),
  ]);

  const start = httpsCallable(adminFunctions, 'startGuardianAccountLink');
  const unavailableDeliveryKey = randomUUID();
  await assert.rejects(
    () => start({ guardianId, idempotencyKey: unavailableDeliveryKey }),
    (error) => error?.code === 'functions/failed-precondition',
  );
  assert.equal(
    (await adminDb.collection('guardianAccountLinkOperations')
      .doc(unavailableDeliveryKey).get()).exists,
    false,
  );
  assert.equal(
    (await adminDb.collection('guardianPendingAccountLinkByGuardian')
      .doc(guardianId).get()).exists,
    false,
  );

  const googleCredential = GoogleAuthProvider.credential(JSON.stringify({
    sub: `synthetic-google-${suffix}`,
    email,
    email_verified: true,
    name: 'Synthetic Guardian',
  }));
  const guardianCredential = await signInWithCredential(guardianAuth, googleCredential);
  const guardianUid = guardianCredential.user.uid;
  let deliveredToken = '';
  const operationId = randomUUID();
  const started = await startGuardianAccountLinkHandler(
    {
      auth: { uid: adminUid },
      data: { guardianId, idempotencyKey: operationId },
    },
    {
      db: adminDb,
      getAuthUser: (uid) => adminSdkAuth.getUser(uid),
      deliverInvitation: async ({ token }) => {
        deliveredToken = token;
      },
    },
  );
  assert.equal(started.status, 'pending');
  assert.equal(started.operationId, operationId);

  const storedOperation = (await adminDb.collection('guardianAccountLinkOperations')
    .doc(operationId).get()).data();
  assert.equal(storedOperation.tokenHash, createHash('sha256').update(deliveredToken).digest('hex'));
  assert.equal(storedOperation.invitationToken, undefined);

  const accept = httpsCallable(guardianFunctions, 'acceptGuardianAccountLinkOperation');
  const accepted = await accept({ operationId, invitationToken: deliveredToken });
  assert.equal(accepted.data.guardianId, guardianId);
  assert.equal(accepted.data.uid, guardianUid);
  assert.equal(accepted.data.status, 'active');
  const replayed = await accept({ operationId, invitationToken: deliveredToken });
  assert.deepEqual(replayed.data, accepted.data);

  const resolveAccess = httpsCallable(guardianFunctions, 'resolveMyAccess');
  const resolved = await resolveAccess();
  assert.equal(resolved.data.guardianId, guardianId);

  const familySnapshot = await getDocFromServer(doc(guardianClientDb, 'families', familyId));
  assert.equal(familySnapshot.get('status'), 'active');
  const students = await getDocsFromServer(query(
    collection(guardianClientDb, 'administrativeStudents'),
    where('familyId', '==', familyId),
  ));
  assert.equal(students.size, 1);

  const getState = httpsCallable(adminFunctions, 'getGuardianAccountLinkState');
  const linkedState = await getState({ guardianId });
  assert.equal(linkedState.data.account.uid, guardianUid);
  assert.equal(linkedState.data.invitation, null);

  const revoke = httpsCallable(adminFunctions, 'revokeGuardianAccount');
  await revoke({
    guardianId,
    uid: guardianUid,
    expectedLastOperationId: operationId,
    idempotencyKey: randomUUID(),
  });
  const revokedAccess = await resolveAccess();
  assert.equal(revokedAccess.data.guardianId, null);
  await assert.rejects(
    () => getDocFromServer(doc(guardianClientDb, 'families', familyId)),
    (error) => error?.code === 'permission-denied',
  );
  const revokedState = await getState({ guardianId });
  assert.equal(revokedState.data.account, null);
  assert.equal(revokedState.data.invitation, null);
});
