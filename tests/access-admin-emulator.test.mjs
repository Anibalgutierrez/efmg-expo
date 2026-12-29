import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { test } from 'node:test';

const require = createRequire(new URL('../functions/package.json', import.meta.url));
const accessAdminModule = process.env.EFMG_FUNCTIONS_OUTPUT_DIR
  ? `${process.env.EFMG_FUNCTIONS_OUTPUT_DIR}/access/access-admin.js`
  : './lib/access/access-admin.js';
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
const hasFirestoreEmulator = process.env.FIRESTORE_EMULATOR_HOST === firestoreEmulatorHost;

function googleAuth(uid, email) {
  return {
    uid,
    token: {
      email,
      email_verified: true,
      firebase: { sign_in_provider: 'google.com' },
    },
  };
}

test('authenticated account without invitation or family link resolves to empty access', {
  skip: !hasFirestoreEmulator,
}, async () => {
  const { getApps, initializeApp } = require('firebase-admin/app');
  const { getFirestore, Timestamp } = require('firebase-admin/firestore');
  const { resolveMyAccessHandler, getEmailHash } = require(accessAdminModule);

  const appName = `access-no-admin-regression-${randomUUID()}`;
  const app = initializeApp({ projectId }, appName);
  const db = getFirestore(app);
  const uid = `family-without-link-${randomUUID()}`;
  const email = `family-without-link-${randomUUID()}@example.com`;
  const emailHash = getEmailHash(email);

  try {
    assert.equal(getApps().includes(app), true);
    assert.equal((await db.collection('accessInvitations').doc(emailHash).get()).exists, false);
    assert.equal((await db.collection('guardianAccountLinks').doc(uid).get()).exists, false);

    const response = await resolveMyAccessHandler(
      { auth: googleAuth(uid, email), data: {} },
      db,
      async (requestedUid) => ({
        uid: requestedUid,
        email,
        emailVerified: true,
        disabled: false,
        providerData: [{ providerId: 'google.com' }],
      }),
    );

    assert.deepEqual(response, {
      uid,
      assignments: [],
      guardianId: null,
      canManageFamilies: false,
      canManageFamilyGuardians: false,
    });
    assert.equal((await db.collection('accessInvitations').doc(emailHash).get()).exists, false);
    assert.equal((await db.collection('guardianAccountLinks').doc(uid).get()).exists, false);
    assert.equal(
      (await db.collection('accessAudit').where('targetEmailHash', '==', emailHash).get()).empty,
      true,
    );
  } finally {
    await app.delete();
  }
});

test('multiple assignments, first claim, independent revocation and duplicate protection', {
  skip: !hasFirestoreEmulator,
}, async () => {
  const { getApps, initializeApp } = require('firebase-admin/app');
  const { getFirestore, Timestamp } = require('firebase-admin/firestore');
  const {
    setUserAccessHandler,
    resolveMyAccessHandler,
    getEmailHash,
  } = require(accessAdminModule);
  const {
    hasPermission,
    canAccessAssignedCategory,
  } = require('./lib/access/access-policy.js');

  assert.notEqual(projectId, 'futbolguemes');

  const existingApps = getApps();
  if (existingApps.some((app) => app.options.projectId !== projectId)) {
    throw new Error(`All Firebase Admin apps must use ${projectId}.`);
  }
  const defaultApp = existingApps.find((app) => app.name === '[DEFAULT]')
    ?? initializeApp({ projectId });
  if (defaultApp.options.projectId !== projectId) {
    throw new Error(`Firebase Admin must use ${projectId}.`);
  }

  const db = getFirestore(defaultApp);
  const email = `multi-${randomUUID()}@example.com`;
  const emailHash = getEmailHash(email);
  const uid = `access-test-${randomUUID()}`;
  const otherUid = `access-test-${randomUUID()}`;
  const fixtureUids = [];
  const fixtureEmailHashes = [];
  const fixtureGuardianIds = [];
  const fixtureAdminAccessUids = [];
  const emulatorAdminUid = `emulator-admin-${randomUUID()}`;

  const adminRequest = (data) => ({
    // Retain an old claim in the request to prove it is ignored.
    auth: { uid: emulatorAdminUid, token: { admin: true } },
    data: { email, ...data },
  });

  const setAccess = (data) => setUserAccessHandler(adminRequest(data), db);

  const authUser = async (requestedUid) => ({
    uid: requestedUid,
    email,
    emailVerified: true,
    disabled: false,
    providerData: [{ providerId: 'google.com' }],
  });

  const resolve = (targetUid, data = {}) => resolveMyAccessHandler(
    { auth: googleAuth(targetUid, email), data },
    db,
    authUser,
  );

  const familyInput = {
    accessType: 'family',
    status: 'active',
    permissions: ['family.read', 'treasury.read'],
    reason: 'Alta familiar verificada',
  };

  const coachInput = {
    accessType: 'coach',
    status: 'active',
    permissions: ['attendance.manage'],
    categoryIds: ['cat2015'],
    reason: 'Asignación deportiva autorizada',
  };

  try {
    await db.collection('efmg2AdminAccess').doc(emulatorAdminUid).set({
      uid: emulatorAdminUid,
      status: 'active',
      permissions: ['access.manage'],
      schemaVersion: 1,
    });

    await assert.rejects(
      () => setUserAccessHandler({
        auth: { uid: 'legacy-admin', token: { admin: true } },
        data: { email, ...familyInput },
      }, db),
      { code: 'permission-denied' },
    );
    await assert.rejects(
      () => setUserAccessHandler({
        auth: { uid: 'ordinary-user', token: {} },
        data: { email, ...familyInput },
      }, db),
      { code: 'permission-denied' },
    );

    // Crear la primera función.
    await setAccess(familyInput);

    // Crear otra función sin reemplazar la primera.
    await setAccess(coachInput);

    const invitationRef = db.collection('accessInvitations').doc(emailHash);
    const invitationBeforeClaim = (await invitationRef.get()).data();

    assert.equal(invitationBeforeClaim.assignments.length, 2);
    assert.deepEqual(
      invitationBeforeClaim.assignments.map((item) => item.accessType).sort(),
      ['coach', 'family'],
    );

    // Un correo no verificado no puede reclamar el acceso.
    await assert.rejects(
      () => resolveMyAccessHandler(
        { auth: googleAuth(uid, email) },
        db,
        async (requestedUid) => ({
          uid: requestedUid,
          email,
          emailVerified: false,
          disabled: false,
          providerData: [{ providerId: 'google.com' }],
        }),
      ),
      { code: 'permission-denied' },
    );

    // Primera vinculación.
    const claimed = await resolve(uid);

    assert.equal(claimed.uid, uid);
    assert.equal(claimed.assignments.length, 2);
    assert.equal(claimed.guardianId, null);

    const linkedGuardianId = `guardian-profile-${randomUUID()}`;
    fixtureGuardianIds.push(linkedGuardianId);
    await db.collection('guardians').doc(linkedGuardianId).set({
      id: linkedGuardianId,
      status: 'active',
      email,
      emailConfirmedByAdminAt: Timestamp.now(),
      emailConfirmedByAdminUid: emulatorAdminUid,
    });
    await db.collection('guardianAccountLinks').doc(uid).set({
      uid,
      guardianId: linkedGuardianId,
      status: 'active',
      verifiedEmailHash: emailHash,
      lastOperationId: 'primary-link-operation',
    });
    await db.collection('guardianActiveAccountByGuardian').doc(linkedGuardianId).set({
      guardianId: linkedGuardianId,
      uid,
      status: 'active',
      lastOperationId: 'primary-link-operation',
    });
    const resolvedWithUntrustedInput = await resolve(uid, {
      guardianId: 'client-selected-other-guardian',
    });
    assert.equal(resolvedWithUntrustedInput.guardianId, linkedGuardianId);
    assert.equal(resolvedWithUntrustedInput.assignments.length, 2);
    assert.notEqual(resolvedWithUntrustedInput.guardianId, uid);
    const passwordResolved = await resolveMyAccessHandler(
      {
        auth: {
          uid,
          token: {
            email,
            email_verified: true,
            firebase: { sign_in_provider: 'password' },
          },
        },
        data: {},
      },
      db,
      authUser,
    );
    assert.equal(passwordResolved.guardianId, null);
    assert.deepEqual(passwordResolved.assignments.map((item) => item.accessType), ['coach']);

    const noGoogleProviderResolved = await resolveMyAccessHandler(
      { auth: googleAuth(uid, email), data: {} },
      db,
      async (requestedUid) => ({
        uid: requestedUid,
        email,
        emailVerified: true,
        disabled: false,
        providerData: [{ providerId: 'password' }],
      }),
    );
    assert.equal(noGoogleProviderResolved.guardianId, null);
    assert.deepEqual(
      noGoogleProviderResolved.assignments.map((item) => item.accessType),
      ['coach'],
    );

    const familyAssignment = {
      accessType: 'family',
      status: 'active',
      permissions: ['family.read'],
      categoryIds: [],
    };
    const resolveFixture = async ({
      linkStatus,
      guardianStatus,
      storedUid,
      reverseIndex = true,
      reverseIndexUid,
      reverseIndexStatus,
      reverseIndexOperationId,
    } = {}) => {
      const fixtureUid = `access-fixture-${randomUUID()}`;
      const fixtureEmail = `resolve-${randomUUID()}@example.com`;
      const fixtureEmailHash = getEmailHash(fixtureEmail);
      const fixtureGuardianId = `guardian-profile-${randomUUID()}`;
      const fixtureOperationId = `operation-${randomUUID()}`;
      fixtureUids.push(fixtureUid);
      fixtureEmailHashes.push(fixtureEmailHash);
      fixtureGuardianIds.push(fixtureGuardianId);
      await db.collection('accessInvitations').doc(fixtureEmailHash).set({
        emailNormalized: fixtureEmail,
        emailHash: fixtureEmailHash,
        assignments: [familyAssignment],
        schemaVersion: 2,
      });
      if (linkStatus !== undefined) {
        await db.collection('guardianAccountLinks').doc(fixtureUid).set({
          uid: storedUid ?? fixtureUid,
          guardianId: fixtureGuardianId,
          status: linkStatus,
          verifiedEmailHash: fixtureEmailHash,
          lastOperationId: fixtureOperationId,
        });
        if (reverseIndex) {
          await db.collection('guardianActiveAccountByGuardian').doc(fixtureGuardianId).set({
            guardianId: fixtureGuardianId,
            uid: reverseIndexUid ?? fixtureUid,
            status: reverseIndexStatus ?? linkStatus,
            lastOperationId: reverseIndexOperationId ?? fixtureOperationId,
          });
        }
        await db.collection('guardians').doc(fixtureGuardianId).set({
          id: fixtureGuardianId,
          status: guardianStatus ?? 'active',
          email: fixtureEmail,
          emailConfirmedByAdminAt: Timestamp.now(),
          emailConfirmedByAdminUid: 'test-admin',
        });
      }
      return resolveMyAccessHandler(
        { auth: googleAuth(fixtureUid, fixtureEmail), data: { guardianId: 'forged-guardian-id' } },
        db,
        async (requestedUid) => ({
          uid: requestedUid,
          email: fixtureEmail,
          emailVerified: true,
          disabled: false,
          providerData: [{ providerId: 'google.com' }],
        }),
      );
    };

    const resolveWithoutInvitation = async ({
      linkStatus,
      guardianStatus,
      storedUid,
      reverseIndex = true,
      reverseIndexUid,
      reverseIndexStatus,
      reverseIndexOperationId,
      adminPermissions,
      guardianContactEmail,
      guardianEmailConfirmed = true,
    } = {}) => {
      const fixtureUid = `family-only-${randomUUID()}`;
      const fixtureEmail = `family-only-${randomUUID()}@example.com`;
      const fixtureEmailHash = getEmailHash(fixtureEmail);
      const fixtureGuardianId = `guardian-profile-${randomUUID()}`;
      const fixtureOperationId = `operation-${randomUUID()}`;
      fixtureUids.push(fixtureUid);
      fixtureEmailHashes.push(fixtureEmailHash);
      fixtureGuardianIds.push(fixtureGuardianId);
      if (adminPermissions) {
        fixtureAdminAccessUids.push(fixtureUid);
        await db.collection('efmg2AdminAccess').doc(fixtureUid).set({
          uid: fixtureUid,
          status: 'active',
          permissions: adminPermissions,
          schemaVersion: 1,
        });
      }
      if (linkStatus !== undefined) {
        await db.collection('guardianAccountLinks').doc(fixtureUid).set({
          uid: storedUid ?? fixtureUid,
          guardianId: fixtureGuardianId,
          status: linkStatus,
          verifiedEmailHash: fixtureEmailHash,
          lastOperationId: fixtureOperationId,
        });
        if (reverseIndex) {
          await db.collection('guardianActiveAccountByGuardian').doc(fixtureGuardianId).set({
            guardianId: fixtureGuardianId,
            uid: reverseIndexUid ?? fixtureUid,
            status: reverseIndexStatus ?? linkStatus,
            lastOperationId: reverseIndexOperationId ?? fixtureOperationId,
          });
        }
        await db.collection('guardians').doc(fixtureGuardianId).set({
          id: fixtureGuardianId,
          status: guardianStatus ?? 'active',
          email: guardianContactEmail ?? fixtureEmail,
          ...(guardianEmailConfirmed
            ? {
              emailConfirmedByAdminAt: Timestamp.now(),
              emailConfirmedByAdminUid: 'test-admin',
            }
            : {}),
        });
      }
      const response = await resolveMyAccessHandler(
        {
          auth: googleAuth(fixtureUid, fixtureEmail),
          data: { guardianId: 'client-forged-guardian' },
        },
        db,
        async (requestedUid) => ({
          uid: requestedUid,
          email: fixtureEmail,
          emailVerified: true,
          disabled: false,
          providerData: [{ providerId: 'google.com' }],
        }),
      );
      return {
        response,
        fixtureUid,
        fixtureEmailHash,
        fixtureGuardianId,
        fixtureOperationId,
      };
    };

    const familyOnly = await resolveWithoutInvitation({ linkStatus: 'active' });
    assert.deepEqual(familyOnly.response, {
      uid: familyOnly.fixtureUid,
      assignments: [],
      guardianId: familyOnly.fixtureGuardianId,
      canManageFamilies: false,
      canManageFamilyGuardians: false,
    });
    assert.equal(
      (await db.collection('accessInvitations').doc(familyOnly.fixtureEmailHash).get()).exists,
      false,
    );
    assert.equal((await db.collection('userAccess').doc(familyOnly.fixtureUid).get()).exists, false);
    assert.equal(
      (await db.collection('accessAudit')
        .where('targetEmailHash', '==', familyOnly.fixtureEmailHash)
        .get()).empty,
      true,
    );
    assert.deepEqual(
      (await db.collection('guardianAccountLinks').doc(familyOnly.fixtureUid).get()).data(),
      {
        uid: familyOnly.fixtureUid,
        guardianId: familyOnly.fixtureGuardianId,
        status: 'active',
        verifiedEmailHash: familyOnly.fixtureEmailHash,
        lastOperationId: familyOnly.fixtureOperationId,
      },
    );
    const familyOnlyIndex = await db.collection('guardianActiveAccountByGuardian')
      .doc(familyOnly.fixtureGuardianId)
      .get();
    assert.deepEqual(familyOnlyIndex.data(), {
      guardianId: familyOnly.fixtureGuardianId,
      uid: familyOnly.fixtureUid,
      status: 'active',
      lastOperationId: familyOnly.fixtureOperationId,
    });

    const noFamilyOrAdminAccess = await resolveWithoutInvitation();
    assert.deepEqual(noFamilyOrAdminAccess.response, {
      uid: noFamilyOrAdminAccess.fixtureUid,
      assignments: [],
      guardianId: null,
      canManageFamilies: false,
      canManageFamilyGuardians: false,
    });
    const familyManager = await resolveWithoutInvitation({
      adminPermissions: ['families.manage'],
    });
    assert.equal(familyManager.response.canManageFamilies, true);
    assert.equal(familyManager.response.canManageFamilyGuardians, true);
    assert.equal('permissions' in familyManager.response, false);
    assert.equal(familyManager.response.guardianId, null);
    const guardianManager = await resolveWithoutInvitation({
      adminPermissions: ['families.guardians.manage'],
    });
    assert.equal(guardianManager.response.canManageFamilies, false);
    assert.equal(guardianManager.response.canManageFamilyGuardians, true);
    const systemAdminOnly = await resolveWithoutInvitation({
      adminPermissions: ['system.admin'],
    });
    assert.equal(systemAdminOnly.response.canManageFamilies, false);
    assert.equal(systemAdminOnly.response.canManageFamilyGuardians, false);
    const linkedAfterContactEmailChange = await resolveWithoutInvitation({
      linkStatus: 'active',
      guardianContactEmail: `contact-${randomUUID()}@example.com`,
      guardianEmailConfirmed: false,
    });
    assert.equal(
      linkedAfterContactEmailChange.response.guardianId,
      linkedAfterContactEmailChange.fixtureGuardianId,
    );
    const revokedFamilyOnly = await resolveWithoutInvitation({ linkStatus: 'revoked' });
    assert.equal(revokedFamilyOnly.response.guardianId, null);
    assert.deepEqual(revokedFamilyOnly.response.assignments, []);
    const familyOnlyMissingIndex = await resolveWithoutInvitation({
      linkStatus: 'active',
      reverseIndex: false,
    });
    assert.equal(familyOnlyMissingIndex.response.guardianId, null);
    const familyOnlyMismatchedIndex = await resolveWithoutInvitation({
      linkStatus: 'active',
      reverseIndexUid: 'different-auth-uid',
    });
    assert.equal(familyOnlyMismatchedIndex.response.guardianId, null);
    const familyOnlyRevokedIndex = await resolveWithoutInvitation({
      linkStatus: 'active',
      reverseIndexStatus: 'revoked',
    });
    assert.equal(familyOnlyRevokedIndex.response.guardianId, null);
    const familyOnlyMismatchedOperation = await resolveWithoutInvitation({
      linkStatus: 'active',
      reverseIndexOperationId: 'different-operation',
    });
    assert.equal(familyOnlyMismatchedOperation.response.guardianId, null);
    const inactiveProfileFamilyOnly = await resolveWithoutInvitation({
      linkStatus: 'active',
      guardianStatus: 'inactive',
    });
    assert.equal(inactiveProfileFamilyOnly.response.guardianId, null);
    assert.deepEqual(inactiveProfileFamilyOnly.response.assignments, []);

    const noLink = await resolveFixture();
    assert.equal(noLink.guardianId, null);
    assert.deepEqual(noLink.assignments, [familyAssignment]);
    const revokedLink = await resolveFixture({ linkStatus: 'revoked' });
    assert.equal(revokedLink.guardianId, null);
    const missingReverseIndex = await resolveFixture({
      linkStatus: 'active',
      reverseIndex: false,
    });
    assert.equal(missingReverseIndex.guardianId, null);
    const mismatchedReverseIndex = await resolveFixture({
      linkStatus: 'active',
      reverseIndexUid: 'different-auth-uid',
    });
    assert.equal(mismatchedReverseIndex.guardianId, null);
    const revokedReverseIndex = await resolveFixture({
      linkStatus: 'active',
      reverseIndexStatus: 'revoked',
    });
    assert.equal(revokedReverseIndex.guardianId, null);
    const mismatchedReverseOperation = await resolveFixture({
      linkStatus: 'active',
      reverseIndexOperationId: 'different-operation',
    });
    assert.equal(mismatchedReverseOperation.guardianId, null);
    const mismatchedUidLink = await resolveFixture({
      linkStatus: 'active',
      storedUid: 'different-auth-uid',
    });
    assert.equal(mismatchedUidLink.guardianId, null);
    const inactiveGuardian = await resolveFixture({
      linkStatus: 'active',
      guardianStatus: 'inactive',
    });
    assert.equal(inactiveGuardian.guardianId, null);

    const accessRef = db.collection('userAccess').doc(uid);
    const accessRecord = (await accessRef.get()).data();

    assert.equal(accessRecord.schemaVersion, 2);
    assert.equal(accessRecord.assignments.length, 2);

    // La política reconoce ambos conjuntos de permisos.
    assert.equal(hasPermission(accessRecord, 'family.read'), true);
    assert.equal(hasPermission(accessRecord, 'attendance.manage'), true);
    assert.equal(
      canAccessAssignedCategory(
        accessRecord,
        'cat2015',
        'attendance.manage',
      ),
      true,
    );

    // La misma cuenta puede resolver el acceso repetidamente.
    const repeatedClaim = await resolve(uid);
    assert.equal(repeatedClaim.assignments.length, 2);

    // Otra cuenta no puede apropiarse del correo autorizado.
    await assert.rejects(
      () => resolve(otherUid),
      { code: 'permission-denied' },
    );

    // Actualizar la función familiar no altera la función de entrenador.
    await setAccess({
      ...familyInput,
      permissions: ['family.read', 'feed.read'],
      reason: 'Actualización familiar autorizada',
    });

    let updated = (await accessRef.get()).data();

    assert.deepEqual(
      updated.assignments.find((item) => item.accessType === 'family').permissions,
      ['family.read', 'feed.read'],
    );
    assert.equal(
      updated.assignments.find((item) => item.accessType === 'coach').status,
      'active',
    );

    // Revocar solamente la función familiar.
    await setAccess({
      accessType: 'family',
      status: 'revoked',
      permissions: [],
      categoryIds: [],
      reason: 'Finalizó el vínculo familiar',
    });

    updated = (await accessRef.get()).data();

    const family = updated.assignments.find(
      (item) => item.accessType === 'family',
    );
    const coach = updated.assignments.find(
      (item) => item.accessType === 'coach',
    );

    assert.equal(family.status, 'revoked');
    assert.equal(coach.status, 'active');

    assert.equal(hasPermission(updated, 'family.read'), false);
    assert.equal(hasPermission(updated, 'attendance.manage'), true);

    assert.equal(
      canAccessAssignedCategory(updated, 'cat2015', 'attendance.manage'),
      true,
    );

    // La resolución devuelve la función activa restante.
    const afterRevocation = await resolve(uid);
    assert.equal(
      afterRevocation.assignments.find(
        (item) => item.accessType === 'coach',
      ).status,
      'active',
    );

    // Revocar también entrenador deja la cuenta sin acceso.
    await setAccess({
      accessType: 'coach',
      status: 'revoked',
      permissions: [],
      categoryIds: [],
      reason: 'Finalizó la tarea deportiva',
    });

    await assert.rejects(
      () => resolve(uid),
      { code: 'permission-denied' },
    );

    const auditSnapshot = await db.collection('accessAudit')
      .where('targetEmailHash', '==', emailHash)
      .get();

    const audit = auditSnapshot.docs.map((doc) => doc.data());

    assert.ok(audit.some((entry) => entry.action === 'access.claimed'));
    assert.ok(audit.some((entry) => entry.action === 'access.assignment.created'));
    assert.ok(audit.some((entry) => entry.action === 'access.assignment.updated'));
    assert.ok(audit.some((entry) => entry.action === 'access.assignment.revoked'));

    const familyRevocation = audit.find(
      (entry) => (
        entry.action === 'access.assignment.revoked'
        && entry.accessType === 'family'
      ),
    );

    assert.equal(familyRevocation.targetUid, uid);
    assert.equal(familyRevocation.reason, 'Finalizó el vínculo familiar');
  } finally {
    const auditSnapshot = await db.collection('accessAudit')
      .where('targetEmailHash', '==', emailHash)
      .get();

    await Promise.all([
      ...auditSnapshot.docs.map((doc) => doc.ref.delete()),
      db.collection('accessInvitations').doc(emailHash).delete(),
      db.collection('efmg2AdminAccess').doc(emulatorAdminUid).delete(),
      db.collection('userAccess').doc(uid).delete(),
      db.collection('userAccess').doc(otherUid).delete(),
      db.collection('guardianAccountLinks').doc(uid).delete(),
      db.collection('guardianActiveAccountByGuardian').doc(linkedGuardianId).delete(),
      ...fixtureUids.map((fixtureUid) => db.collection('userAccess').doc(fixtureUid).delete()),
      ...fixtureUids.map((fixtureUid) => db.collection('guardianAccountLinks').doc(fixtureUid).delete()),
      ...fixtureGuardianIds.map((guardianId) => db.collection('guardianActiveAccountByGuardian').doc(guardianId).delete()),
      ...fixtureAdminAccessUids.map((fixtureUid) => db.collection('efmg2AdminAccess').doc(fixtureUid).delete()),
      ...fixtureEmailHashes.map((hash) => db.collection('accessInvitations').doc(hash).delete()),
      ...fixtureGuardianIds.map((guardianId) => db.collection('guardians').doc(guardianId).delete()),
      ...fixtureEmailHashes.map(async (hash) => {
        const fixtureAudit = await db.collection('accessAudit')
          .where('targetEmailHash', '==', hash)
          .get();
        await Promise.all(fixtureAudit.docs.map((doc) => doc.ref.delete()));
      }),
    ]);
  }
});
