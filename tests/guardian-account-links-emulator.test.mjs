import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { test } from 'node:test';

const require = createRequire(new URL('../functions/package.json', import.meta.url));
const projectId = 'demo-efmg-guardian-links-isolated';
const allowedHosts = new Set([
  '127.0.0.1:18080',
  'localhost:18080',
  '[::1]:18080',
  '127.0.0.1:28080',
  'localhost:28080',
  '[::1]:28080',
]);
const configuredHost = process.env.FIRESTORE_EMULATOR_HOST;
if (configuredHost && !allowedHosts.has(configuredHost)) {
  throw new Error('Tests must only connect to the local Firestore Emulator.');
}
if (process.env.GCLOUD_PROJECT && process.env.GCLOUD_PROJECT !== projectId) {
  throw new Error(`Tests require the isolated project ${projectId}.`);
}

test('guardian account linking operations are atomic, authorized, auditable and idempotent', {
  skip: !configuredHost,
}, async () => {
  assert.notEqual(projectId, 'futbolguemes');
  const { initializeApp, getApps } = require('firebase-admin/app');
  const { getFirestore, Timestamp } = require('firebase-admin/firestore');
  const {
    startGuardianAccountLinkHandler,
    startManualGuardianAccountLinkHandler,
    startGuardianAccountChangeHandler,
    acceptGuardianAccountLinkOperationHandler,
    cancelGuardianAccountLinkOperationHandler,
    revokeGuardianAccountHandler,
    getGuardianAccountLinkOperationHandler,
    getGuardianAccountLinkStateHandler,
  } = require('../functions/lib/families/guardian-account-links.js');
  const { updateGuardianProfileHandler } = require('../functions/lib/families/guardian-admin.js');

  if (getApps().length === 0) initializeApp({ projectId });
  const db = getFirestore();
  const suffix = randomUUID();
  const adminUid = `admin-${suffix}`;
  const unauthorizedUid = `user-${suffix}`;
  const secondAdminUid = `admin-second-${suffix}`;
  const systemAdminUid = `system-admin-${suffix}`;
  const guardianIds = Array.from({ length: 6 }, () => randomUUID());
  const accountUids = Array.from({ length: 9 }, () => randomUUID());
  const operationIds = [];
  const auditIds = [];
  const guardianEmails = new Map(guardianIds.map((id) => [id, `${id}@example.test`]));
  const accountEmails = new Map();
  const invitationTokens = new Map();
  let now = Date.now();
  const dependencies = {
    db,
    now: () => now,
    getAuthUser: async (uid) => ({
      uid,
      email: accountEmails.get(uid) ?? `unassigned-${uid}@example.test`,
      emailVerified: true,
      disabled: false,
      providerData: [{ providerId: 'google.com' }],
    }),
    deliverInvitation: async ({ operationId, token }) => {
      invitationTokens.set(operationId, token);
    },
  };
  const adminRequest = (data) => ({ auth: { uid: adminUid }, data });
  const secondAdminRequest = (data) => ({ auth: { uid: secondAdminUid }, data });
  const userRequest = (uid, data) => ({
    auth: {
      uid,
      token: {
        email: accountEmails.get(uid) ?? `unassigned-${uid}@example.test`,
        email_verified: true,
        firebase: { sign_in_provider: 'google.com' },
      },
    },
    data,
  });
  const familyIdFor = (guardianId) => `family-${guardianId}`;
  const seedGuardian = async (guardianId) => {
    const nowTimestamp = Timestamp.fromMillis(now);
    await Promise.all([
      db.collection('guardians').doc(guardianId).set({
        id: guardianId,
        firstName: 'Test',
        lastName: 'Guardian',
        phone: '+541112345678',
        email: guardianEmails.get(guardianId),
        emailConfirmedByAdminAt: nowTimestamp,
        emailConfirmedByAdminUid: adminUid,
        status: 'active',
      }),
      db.collection('families').doc(familyIdFor(guardianId)).set({
        id: familyIdFor(guardianId),
        status: 'active',
      }),
      db.collection('families').doc(familyIdFor(guardianId))
        .collection('familyGuardianLinks').doc(guardianId).set({
          id: guardianId,
          familyId: familyIdFor(guardianId),
          guardianId,
          status: 'active',
        }),
    ]);
  };
  const setAccountEmail = (uid, guardianId) => {
    accountEmails.set(uid, guardianEmails.get(guardianId));
  };
  const seedAdmin = async (permissions = ['families.manage']) => (
    db.collection('efmg2AdminAccess').doc(adminUid).set({
      uid: adminUid,
      status: 'active',
      permissions,
      schemaVersion: 1,
    })
  );
  const seedAccess = async (uid, permissions) => db.collection('efmg2AdminAccess').doc(uid).set({
    uid,
    status: 'active',
    permissions,
    schemaVersion: 1,
  });
  const accountRef = (uid) => db.collection('guardianAccountLinks').doc(uid);
  const inverseRef = (guardianId) => db.collection('guardianActiveAccountByGuardian').doc(guardianId);
  const operationRef = (operationId) => db.collection('guardianAccountLinkOperations').doc(operationId);
  const auditRef = (operationId) => db.collection('guardianAccountLinkAudit').doc(`guardianAccountLink_${operationId}`);
  const uuid = () => randomUUID();

  const startLink = async (guardianId, _targetUid, idempotencyKey = uuid()) => {
    const operation = await startGuardianAccountLinkHandler(adminRequest({
      guardianId,
      idempotencyKey,
    }), dependencies);
    auditIds.push(`guardianAccountLinkStarted_${operation.operationId}`);
    return operation;
  };
  const accept = (uid, operationId) => acceptGuardianAccountLinkOperationHandler(
    userRequest(uid, { operationId, invitationToken: invitationTokens.get(operationId) }),
    dependencies,
  );
  const acceptWithAuth = (uid, operationId, authTokenOverrides) => {
    const request = userRequest(uid, {
      operationId,
      invitationToken: invitationTokens.get(operationId),
    });
    return acceptGuardianAccountLinkOperationHandler({
      ...request,
      auth: {
        ...request.auth,
        token: { ...request.auth.token, ...authTokenOverrides },
      },
    }, dependencies);
  };
  const acceptWithToken = (uid, operationId, invitationToken) => (
    acceptGuardianAccountLinkOperationHandler(
      userRequest(uid, { operationId, invitationToken }),
      dependencies,
    )
  );
  const startChange = async (guardianId, _targetUid, expectedOldUid, expectedOldLastOperationId, idempotencyKey = uuid()) => {
    const operation = await startGuardianAccountChangeHandler(adminRequest({
      guardianId,
      expectedOldUid,
      expectedOldLastOperationId,
      idempotencyKey,
    }), dependencies);
    auditIds.push(`guardianAccountLinkStarted_${operation.operationId}`);
    return operation;
  };
  const assertIndexPair = async (guardianId, uid, operationId) => {
    const [linkSnap, indexSnap] = await Promise.all([
      accountRef(uid).get(),
      inverseRef(guardianId).get(),
    ]);
    assert.equal(linkSnap.get('uid'), uid);
    assert.equal(linkSnap.get('guardianId'), guardianId);
    assert.equal(linkSnap.get('status'), 'active');
    assert.equal(linkSnap.get('lastOperationId'), operationId);
    assert.equal(indexSnap.get('uid'), uid);
    assert.equal(indexSnap.get('guardianId'), guardianId);
    assert.equal(indexSnap.get('lastOperationId'), operationId);
  };

  try {
    await seedAdmin();
    await seedAccess(unauthorizedUid, []);
    await seedAccess(secondAdminUid, ['families.guardians.manage']);
    await seedAccess(systemAdminUid, ['system.admin']);
    for (const guardianId of guardianIds) await seedGuardian(guardianId);
    const manualGuardianId = `manual-${suffix}`;
    guardianEmails.set(manualGuardianId, `manual-${suffix}@example.test`);
    await seedGuardian(manualGuardianId);
    await db.collection('guardians').doc(guardianIds[5]).set({
      id: guardianIds[5],
      firstName: 'Unconfirmed',
      lastName: 'Guardian',
      phone: '+541112345678',
      email: `unconfirmed-${guardianIds[5]}@example.test`,
      status: 'active',
    });
    setAccountEmail(accountUids[0], guardianIds[0]);
    setAccountEmail(accountUids[1], guardianIds[1]);
    setAccountEmail(accountUids[2], guardianIds[0]);
    setAccountEmail(accountUids[3], guardianIds[0]);
    setAccountEmail(accountUids[4], guardianIds[1]);
    setAccountEmail(accountUids[5], guardianIds[1]);
    setAccountEmail(accountUids[6], guardianIds[2]);
    setAccountEmail(accountUids[7], guardianIds[2]);
    setAccountEmail(accountUids[8], guardianIds[2]);
    await assert.rejects(
      () => startLink(guardianIds[5], accountUids[7]),
      { code: 'failed-precondition' },
    );

    const manualKey = uuid();
    const manualStart = () => startManualGuardianAccountLinkHandler(
      adminRequest({ guardianId: manualGuardianId, idempotencyKey: manualKey }),
      { ...dependencies, invitationBaseUrl: 'https://efmartinguemes.web.app' },
    );
    const generatedManual = await manualStart();
    assert.equal(generatedManual.operation.status, 'pending');
    assert.ok(generatedManual.invitationUrl);
    const generatedUrl = new URL(generatedManual.invitationUrl);
    assert.equal(generatedUrl.origin, 'https://efmartinguemes.web.app');
    assert.equal(generatedUrl.pathname, '/guardian-invitation');
    assert.equal(generatedUrl.searchParams.get('operationId'), generatedManual.operation.operationId);
    const manualToken = generatedUrl.hash.slice('#token='.length);
    assert.match(manualToken, /^[A-Za-z0-9_-]{43}$/);
    const persistedManualOperation = (await operationRef(generatedManual.operation.operationId).get()).data();
    const persistedManualIndex = (await db.collection('guardianPendingAccountLinkByGuardian')
      .doc(manualGuardianId).get()).data();
    const persistedManualAudit = (await db.collection('guardianAccountLinkAudit')
      .doc(`guardianAccountLinkStarted_${generatedManual.operation.operationId}`).get()).data();
    assert.equal(persistedManualOperation.tokenHash, createHash('sha256').update(manualToken).digest('hex'));
    assert.equal(persistedManualOperation.invitationToken, undefined);
    assert.equal(JSON.stringify([persistedManualOperation, persistedManualIndex, persistedManualAudit])
      .includes(manualToken), false);
    assert.equal(persistedManualAudit.deliveryMethod, 'manual');
    const manualReplay = await manualStart();
    assert.equal(manualReplay.operation.operationId, generatedManual.operation.operationId);
    assert.equal(manualReplay.invitationUrl, null);
    await assert.rejects(
      () => startManualGuardianAccountLinkHandler(
        adminRequest({ guardianId: manualGuardianId, idempotencyKey: uuid() }),
        { ...dependencies, invitationBaseUrl: 'https://efmartinguemes.web.app' },
      ),
      { code: 'already-exists' },
    );
    await assert.rejects(
      () => startManualGuardianAccountLinkHandler(
        { auth: { uid: unauthorizedUid }, data: { guardianId: manualGuardianId, idempotencyKey: uuid() } },
        { ...dependencies, invitationBaseUrl: 'https://efmartinguemes.web.app' },
      ),
      { code: 'permission-denied' },
    );
    await cancelGuardianAccountLinkOperationHandler(
      adminRequest({ operationId: generatedManual.operation.operationId }),
      dependencies,
    );
    const regeneratedManual = await startManualGuardianAccountLinkHandler(
      adminRequest({ guardianId: manualGuardianId, idempotencyKey: uuid() }),
      { ...dependencies, invitationBaseUrl: 'https://efmartinguemes.web.app' },
    );
    const regeneratedToken = new URL(regeneratedManual.invitationUrl).hash.slice('#token='.length);
    assert.notEqual(regeneratedToken, manualToken);
    await cancelGuardianAccountLinkOperationHandler(
      adminRequest({ operationId: regeneratedManual.operation.operationId }),
      dependencies,
    );
    const concurrentManualStarts = await Promise.allSettled([
      startManualGuardianAccountLinkHandler(
        adminRequest({ guardianId: manualGuardianId, idempotencyKey: uuid() }),
        { ...dependencies, invitationBaseUrl: 'https://efmartinguemes.web.app' },
      ),
      startManualGuardianAccountLinkHandler(
        adminRequest({ guardianId: manualGuardianId, idempotencyKey: uuid() }),
        { ...dependencies, invitationBaseUrl: 'https://efmartinguemes.web.app' },
      ),
    ]);
    const concurrentManualSuccesses = concurrentManualStarts.filter(
      (result) => result.status === 'fulfilled',
    );
    const concurrentManualFailures = concurrentManualStarts.filter(
      (result) => result.status === 'rejected',
    );
    assert.equal(concurrentManualSuccesses.length, 1);
    assert.equal(concurrentManualFailures.length, 1);
    assert.equal(concurrentManualFailures[0].reason.code, 'already-exists');
    await cancelGuardianAccountLinkOperationHandler(
      adminRequest({
        operationId: concurrentManualSuccesses[0].value.operation.operationId,
      }),
      dependencies,
    );
    await assert.rejects(
      () => startGuardianAccountLinkHandler(adminRequest({
        guardianId: guardianIds[0],
        targetUid: accountUids[0],
        idempotencyKey: uuid(),
      }), dependencies),
      { code: 'invalid-argument' },
    );

    // Initial linking, opaque operation ID, distinct guardian ID, audit, and same-user replay.
    const initial = await startLink(guardianIds[0], accountUids[0]);
    operationIds.push(initial.operationId);
    assert.match(initial.operationId, /^[0-9a-f-]{36}$/i);
    assert.notEqual(initial.operationId, guardianIds[0]);
    assert.equal(initial.status, 'pending');
    assert.equal(initial.expiresAt.toMillis() - now, 24 * 60 * 60 * 1000);
    const pendingState = await getGuardianAccountLinkStateHandler(
      adminRequest({ guardianId: guardianIds[0] }),
      dependencies,
    );
    assert.equal(pendingState.guardianId, guardianIds[0]);
    assert.equal(pendingState.account, null);
    assert.deepEqual(pendingState.invitation, {
      operationId: initial.operationId,
      status: 'pending',
      expiresAtMillis: initial.expiresAt.toMillis(),
    });
    const rawInitialToken = invitationTokens.get(initial.operationId);
    const storedInitialOperation = (await operationRef(initial.operationId).get()).data();
    assert.match(rawInitialToken, /^[A-Za-z0-9_-]{43}$/);
    assert.equal(
      storedInitialOperation.tokenHash,
      createHash('sha256').update(rawInitialToken, 'utf8').digest('hex'),
    );
    assert.equal(storedInitialOperation.invitationToken, undefined);
    assert.equal(storedInitialOperation.targetUid, undefined);
    assert.equal(initial.invitationToken, undefined);
    assert.equal(initial.tokenHash, undefined);
    await assert.rejects(
      () => acceptGuardianAccountLinkOperationHandler(
        userRequest(accountUids[0], { operationId: initial.operationId }),
        dependencies,
      ),
      { code: 'invalid-argument' },
    );
    await assert.rejects(
      () => acceptWithToken(
        accountUids[0],
        initial.operationId,
        `${rawInitialToken[0] === 'A' ? 'B' : 'A'}${rawInitialToken.slice(1)}`,
      ),
      { code: 'permission-denied' },
    );
    assert.equal((await operationRef(initial.operationId).get()).get('status'), 'pending');
    const linked = await accept(accountUids[0], initial.operationId);
    assert.deepEqual(linked, {
      guardianId: guardianIds[0],
      status: 'active',
      previousUid: null,
      uid: accountUids[0],
    });
    await assertIndexPair(guardianIds[0], accountUids[0], initial.operationId);
    const linkedState = await getGuardianAccountLinkStateHandler(
      adminRequest({ guardianId: guardianIds[0] }),
      dependencies,
    );
    assert.deepEqual(linkedState, {
      guardianId: guardianIds[0],
      account: { uid: accountUids[0], lastOperationId: initial.operationId },
      invitation: null,
    });
    assert.equal(
      (await accountRef(accountUids[0]).get()).get('verifiedEmailHash'),
      createHash('sha256')
        .update(guardianEmails.get(guardianIds[0]), 'utf8')
        .digest('hex'),
    );
    assert.equal((await auditRef(initial.operationId).get()).exists, true);
    auditIds.push(`guardianAccountLink_${initial.operationId}`);
    assert.deepEqual(await accept(accountUids[0], initial.operationId), linked);
    const differentInitialToken = `${rawInitialToken[0] === 'A' ? 'B' : 'A'}${rawInitialToken.slice(1)}`;
    await assert.rejects(
      () => acceptWithToken(accountUids[0], initial.operationId, differentInitialToken),
      { code: 'permission-denied' },
    );
    assert.deepEqual(
      await getGuardianAccountLinkOperationHandler(
        adminRequest({ operationId: initial.operationId }),
        dependencies,
      ).then((operation) => operation.result),
      linked,
    );
    await assert.rejects(
      () => accept(accountUids[1], initial.operationId),
      { code: 'permission-denied' },
    );
    assert.equal((await accountRef(accountUids[0]).get()).get('status'), 'active');
    assert.equal(
      (await db.collection('guardianAccountLinkAudit')
        .where('operationId', '==', initial.operationId)
        .where('action', '==', 'guardian.account.invitation.acceptance_rejected')
      .get()).size,
      3,
    );
    const initialAuditSnapshot = await auditRef(initial.operationId).get();
    const initialAuditData = initialAuditSnapshot.data();
    await initialAuditSnapshot.ref.delete();
    await assert.rejects(
      () => accept(accountUids[0], initial.operationId),
      { code: 'failed-precondition' },
    );
    await initialAuditSnapshot.ref.set(initialAuditData);

    // A UID cannot be accepted for another guardian, nor can its active account be reassigned.
    setAccountEmail(accountUids[1], guardianIds[1]);
    const wrongTarget = await startLink(guardianIds[1], accountUids[1]);
    operationIds.push(wrongTarget.operationId);
    await assert.rejects(
      () => acceptWithToken(
        accountUids[1],
        wrongTarget.operationId,
        invitationTokens.get(initial.operationId),
      ),
      { code: 'permission-denied' },
    );
    assert.equal((await operationRef(wrongTarget.operationId).get()).get('status'), 'pending');
    await assert.rejects(
      () => accept(accountUids[2], wrongTarget.operationId),
      { code: 'permission-denied' },
    );
    assert.equal((await operationRef(wrongTarget.operationId).get()).get('status'), 'pending');
    await assert.rejects(
      () => acceptWithAuth(accountUids[4], wrongTarget.operationId, {
        firebase: { sign_in_provider: 'password' },
      }),
      { code: 'permission-denied' },
    );
    await assert.rejects(
      () => acceptWithAuth(accountUids[4], wrongTarget.operationId, {
        email_verified: false,
      }),
      { code: 'permission-denied' },
    );
    const linkedSecondGuardian = await accept(accountUids[4], wrongTarget.operationId);
    assert.equal(linkedSecondGuardian.status, 'active');
    await assertIndexPair(guardianIds[1], accountUids[4], wrongTarget.operationId);
    auditIds.push(`guardianAccountLink_${wrongTarget.operationId}`);
    await assert.rejects(
      () => startLink(guardianIds[1], accountUids[0]),
      { code: 'already-exists' },
    );
    assert.equal((await inverseRef(guardianIds[1]).get()).get('uid'), accountUids[4]);

    // Idempotency key reuse with different request data is rejected.
    const reusedKey = 'AbCdEf1234567890Wxyz';
    const keyedUid = randomUUID();
    setAccountEmail(keyedUid, guardianIds[3]);
    const keyed = await startLink(guardianIds[3], keyedUid, reusedKey);
    operationIds.push(keyed.operationId);
    assert.equal(keyed.operationId, reusedKey);
    await assert.rejects(
      () => startLink(guardianIds[2], accountUids[3], reusedKey),
      { code: 'already-exists' },
    );
    assert.equal((await operationRef(keyed.operationId).get()).get('guardianId'), guardianIds[3]);
    await assert.rejects(
      () => startLink(guardianIds[3], accountUids[3]),
      { code: 'already-exists' },
    );
    await db.collection('families').doc(familyIdFor(guardianIds[3])).update({
      status: 'archived',
    });
    await assert.rejects(
      () => accept(keyedUid, keyed.operationId),
      { code: 'failed-precondition' },
    );
    assert.equal((await operationRef(keyed.operationId).get()).get('status'), 'rejected');
    assert.equal((await accountRef(keyedUid).get()).exists, false);

    // Admin with no EFMG 2.0 permission cannot mutate associations.
    await assert.rejects(
      () => startGuardianAccountLinkHandler({
        auth: { uid: unauthorizedUid, token: { admin: true } },
        data: { guardianId: guardianIds[1], idempotencyKey: uuid() },
      }, dependencies),
      { code: 'permission-denied' },
    );
    await assert.rejects(
      () => getGuardianAccountLinkOperationHandler(
        userRequest(unauthorizedUid, { operationId: initial.operationId }),
        dependencies,
      ),
      { code: 'permission-denied' },
    );
    await assert.rejects(
      () => getGuardianAccountLinkStateHandler(
        userRequest(unauthorizedUid, { guardianId: guardianIds[0] }),
        dependencies,
      ),
      { code: 'permission-denied' },
    );
    await assert.rejects(
      () => startGuardianAccountLinkHandler({
        auth: { uid: systemAdminUid },
        data: { guardianId: guardianIds[1], idempotencyKey: uuid() },
      }, dependencies),
      { code: 'permission-denied' },
    );

    // Change request rejects stale expected values without changing either index.
    const badUidOp = await startChange(
      guardianIds[0], accountUids[2], accountUids[4], initial.operationId,
    ).catch((error) => error);
    assert.equal(badUidOp.code, 'failed-precondition');
    await assertIndexPair(guardianIds[0], accountUids[0], initial.operationId);

    const badLastOperationIdOp = await startChange(
      guardianIds[0], accountUids[2], accountUids[0], uuid(),
    ).catch((error) => error);
    assert.equal(badLastOperationIdOp.code, 'failed-precondition');
    await assertIndexPair(guardianIds[0], accountUids[0], initial.operationId);

    // Successful atomic account change; replay uses original result after expiry.
    const change = await startChange(
      guardianIds[0], accountUids[2], accountUids[0], initial.operationId,
    );
    operationIds.push(change.operationId);
    const changed = await accept(accountUids[2], change.operationId);
    assert.deepEqual(changed, {
      guardianId: guardianIds[0],
      status: 'active',
      previousUid: accountUids[0],
      uid: accountUids[2],
    });
    assert.equal((await accountRef(accountUids[0]).get()).get('status'), 'revoked');
    await assertIndexPair(guardianIds[0], accountUids[2], change.operationId);
    assert.equal((await auditRef(change.operationId).get()).exists, true);
    auditIds.push(`guardianAccountLink_${change.operationId}`);
    now += 25 * 60 * 60 * 1000;
    assert.deepEqual(await accept(accountUids[2], change.operationId), changed);
    await assert.rejects(
      () => accept(accountUids[3], change.operationId),
      { code: 'permission-denied' },
    );
    assert.equal(
      (await db.collection('guardianAccountLinkAudit').where('operationId', '==', change.operationId).get()).size,
      3,
    );

    // A target ownership conflict introduced after change creation rejects the operation atomically.
    const failedChange = await startChange(
      guardianIds[0], accountUids[3], accountUids[2], change.operationId,
    );
    operationIds.push(failedChange.operationId);
    const conflictingTarget = {
      uid: accountUids[3],
      guardianId: `other-guardian-${suffix}`,
      status: 'revoked',
      createdAt: Timestamp.fromMillis(now),
      updatedAt: Timestamp.fromMillis(now),
      lastOperationId: uuid(),
    };
    await accountRef(accountUids[3]).set(conflictingTarget);
    await assert.rejects(
      () => accept(accountUids[3], failedChange.operationId),
      { code: 'permission-denied' },
    );
    assert.equal((await accountRef(accountUids[2]).get()).get('status'), 'active');
    await assertIndexPair(guardianIds[0], accountUids[2], change.operationId);
    assert.deepEqual((await accountRef(accountUids[3]).get()).data(), conflictingTarget);
    assert.equal((await auditRef(failedChange.operationId).get()).exists, true);
    assert.equal((await operationRef(failedChange.operationId).get()).get('status'), 'rejected');

    // Direct admin revocation is immediate, idempotent, and leaves the guardian profile intact.
    const revokeKey = uuid();
    const pendingRevoke = await startChange(
      guardianIds[0], accountUids[3], accountUids[2], change.operationId,
    );
    operationIds.push(pendingRevoke.operationId);
    const beforeDeniedRevokeLink = (await accountRef(accountUids[2]).get()).data();
    const beforeDeniedRevokeIndex = (await inverseRef(guardianIds[0]).get()).data();
    await assert.rejects(
      () => revokeGuardianAccountHandler(userRequest(unauthorizedUid, {
        guardianId: guardianIds[0],
        uid: accountUids[2],
        expectedLastOperationId: change.operationId,
        idempotencyKey: uuid(),
      }), dependencies),
      { code: 'permission-denied' },
    );
    assert.deepEqual((await accountRef(accountUids[2]).get()).data(), beforeDeniedRevokeLink);
    assert.deepEqual((await inverseRef(guardianIds[0]).get()).data(), beforeDeniedRevokeIndex);
    const revoke = await revokeGuardianAccountHandler(adminRequest({
      guardianId: guardianIds[0],
      uid: accountUids[2],
      expectedLastOperationId: change.operationId,
      idempotencyKey: revokeKey,
    }), dependencies);
    const revokeOperationId = revokeKey;
    operationIds.push(revokeOperationId);
    assert.equal(revoke.status, 'revoked');
    assert.equal((await accountRef(accountUids[2]).get()).get('status'), 'revoked');
    assert.equal((await inverseRef(guardianIds[0]).get()).exists, false);
    assert.deepEqual(
      await getGuardianAccountLinkStateHandler(
        adminRequest({ guardianId: guardianIds[0] }),
        dependencies,
      ),
      { guardianId: guardianIds[0], account: null, invitation: null },
    );
    assert.equal((await operationRef(pendingRevoke.operationId).get()).get('status'), 'cancelled');
    assert.equal(
      (await operationRef(pendingRevoke.operationId).get()).get('rejectionCode'),
      'guardian_account_revoked',
    );
    assert.equal(
      (await db.collection('guardianPendingAccountLinkByGuardian').doc(guardianIds[0]).get()).exists,
      false,
    );
    assert.equal(
      (await db.collection('guardianAccountLinkAudit')
        .doc(`guardianAccountLinkCancelled_${pendingRevoke.operationId}`).get()).exists,
      true,
    );
    await assert.rejects(
      () => accept(accountUids[3], pendingRevoke.operationId),
      { code: 'failed-precondition' },
    );
    assert.equal((await db.collection('guardians').doc(guardianIds[0]).get()).exists, true);
    assert.deepEqual(
      await revokeGuardianAccountHandler(adminRequest({
        guardianId: guardianIds[0],
        uid: accountUids[2],
        expectedLastOperationId: change.operationId,
        idempotencyKey: revokeKey,
      }), dependencies),
      revoke,
    );
    assert.equal(
      (await db.collection('guardianAccountLinkAudit').where('operationId', '==', revokeOperationId).get()).size,
      1,
    );
    await assert.rejects(
      () => revokeGuardianAccountHandler(secondAdminRequest({
        guardianId: guardianIds[0],
        uid: accountUids[2],
        expectedLastOperationId: change.operationId,
        idempotencyKey: revokeKey,
      }), dependencies),
      { code: 'already-exists' },
    );
    assert.equal((await auditRef(revokeOperationId).get()).exists, true);
    auditIds.push(`guardianAccountLink_${revokeOperationId}`);

    // Expiration is decided with server time and persisted without audit or link writes.
    setAccountEmail(accountUids[5], guardianIds[4]);
    const expiring = await startLink(guardianIds[4], accountUids[5]);
    operationIds.push(expiring.operationId);
    now += 25 * 60 * 60 * 1000;
    await assert.rejects(
      () => accept(accountUids[5], expiring.operationId),
      { code: 'deadline-exceeded' },
    );
    assert.equal((await operationRef(expiring.operationId).get()).get('status'), 'expired');
    assert.equal((await accountRef(accountUids[5]).get()).exists, false);
    assert.equal((await auditRef(expiring.operationId).get()).exists, true);
    const expiredCancellation = await cancelGuardianAccountLinkOperationHandler(
      adminRequest({ operationId: expiring.operationId }),
      dependencies,
    );
    assert.equal(expiredCancellation.status, 'expired');
    assert.deepEqual(
      await cancelGuardianAccountLinkOperationHandler(
        adminRequest({ operationId: expiring.operationId }),
        dependencies,
      ),
      expiredCancellation,
    );

    // A mismatched inverse index rejects acceptance and leaves all association data unchanged.
    const inconsistent = await startLink(guardianIds[2], accountUids[6]);
    operationIds.push(inconsistent.operationId);
    await inverseRef(guardianIds[2]).set({
      guardianId: guardianIds[2],
      uid: accountUids[7],
      status: 'active',
      updatedAt: Timestamp.fromMillis(now),
      lastOperationId: uuid(),
    });
    await assert.rejects(
      () => accept(accountUids[6], inconsistent.operationId),
      { code: 'failed-precondition' },
    );
    assert.equal((await operationRef(inconsistent.operationId).get()).get('status'), 'rejected');
    assert.equal((await accountRef(accountUids[6]).get()).exists, false);
    assert.equal((await auditRef(inconsistent.operationId).get()).exists, true);
    await inverseRef(guardianIds[2]).delete();

    // Change validates the inverse lastOperationId independently of the account-link index.
    const current = await startLink(guardianIds[2], accountUids[8]);
    operationIds.push(current.operationId);
    await accept(accountUids[8], current.operationId);
    auditIds.push(`guardianAccountLink_${current.operationId}`);
    const changeWithBadInverse = await startChange(
      guardianIds[2], accountUids[6], accountUids[8], current.operationId,
    );
    operationIds.push(changeWithBadInverse.operationId);
    await inverseRef(guardianIds[2]).update({ lastOperationId: uuid() });
    const beforeOldLink = (await accountRef(accountUids[8]).get()).data();
    await assert.rejects(
      () => accept(accountUids[6], changeWithBadInverse.operationId),
      { code: 'failed-precondition' },
    );
    assert.deepEqual((await accountRef(accountUids[8]).get()).data(), beforeOldLink);
    assert.equal((await accountRef(accountUids[6]).get()).exists, false);
    assert.equal((await auditRef(changeWithBadInverse.operationId).get()).exists, true);
    await inverseRef(guardianIds[2]).update({ lastOperationId: current.operationId });

    // A bad lastOperationId in the UID-index document also rejects atomically.
    const changeWithBadUidIndex = await startChange(
      guardianIds[1], accountUids[1], accountUids[4], wrongTarget.operationId,
    );
    operationIds.push(changeWithBadUidIndex.operationId);
    await accountRef(accountUids[4]).update({ lastOperationId: uuid() });
    const beforeBadUidIndex = (await accountRef(accountUids[4]).get()).data();
    const beforeGoodInverse = (await inverseRef(guardianIds[1]).get()).data();
    await assert.rejects(
      () => accept(accountUids[1], changeWithBadUidIndex.operationId),
      { code: 'failed-precondition' },
    );
    assert.deepEqual((await accountRef(accountUids[4]).get()).data(), beforeBadUidIndex);
    assert.deepEqual((await inverseRef(guardianIds[1]).get()).data(), beforeGoodInverse);
    assert.equal((await accountRef(accountUids[1]).get()).exists, false);
    assert.equal((await auditRef(changeWithBadUidIndex.operationId).get()).exists, true);

    const pendingDeactivationUid = randomUUID();
    const changedGuardianEmail = `changed-${guardianIds[4]}@example.test`;
    accountEmails.set(pendingDeactivationUid, guardianEmails.get(guardianIds[4]));
    const pendingBeforeEmailChange = await startLink(guardianIds[4], pendingDeactivationUid);
    operationIds.push(pendingBeforeEmailChange.operationId);
    await updateGuardianProfileHandler(adminRequest({
      guardianId: guardianIds[4],
      email: changedGuardianEmail,
      confirmEmail: true,
    }), db);
    assert.equal(
      (await operationRef(pendingBeforeEmailChange.operationId).get()).get('status'),
      'cancelled',
    );
    assert.equal(
      (await operationRef(pendingBeforeEmailChange.operationId).get()).get('rejectionCode'),
      'guardian_email_changed',
    );
    assert.equal(
      (await db.collection('guardianPendingAccountLinkByGuardian').doc(guardianIds[4]).get()).exists,
      false,
    );
    assert.equal(
      (await db.collection('guardianAccountLinkAudit')
        .doc(`guardianAccountLinkCancelled_${pendingBeforeEmailChange.operationId}`).get()).exists,
      true,
    );
    await assert.rejects(
      () => accept(pendingDeactivationUid, pendingBeforeEmailChange.operationId),
      { code: 'failed-precondition' },
    );

    const pendingDeactivation = await startLink(guardianIds[4], pendingDeactivationUid);
    operationIds.push(pendingDeactivation.operationId);
    await updateGuardianProfileHandler(adminRequest({
      guardianId: guardianIds[4],
      status: 'inactive',
    }), db);
    assert.equal(
      (await operationRef(pendingDeactivation.operationId).get()).get('status'),
      'cancelled',
    );
    assert.equal(
      (await operationRef(pendingDeactivation.operationId).get()).get('rejectionCode'),
      'guardian_deactivated',
    );
    assert.equal((await inverseRef(guardianIds[4]).get()).exists, false);
    await assert.rejects(
      () => accept(pendingDeactivationUid, pendingDeactivation.operationId),
      { code: 'failed-precondition' },
    );
    await updateGuardianProfileHandler(adminRequest({
      guardianId: guardianIds[4],
      status: 'active',
    }), db);
    assert.equal((await inverseRef(guardianIds[4]).get()).exists, false);
    const manuallyCancelled = await startLink(guardianIds[4], pendingDeactivationUid);
    operationIds.push(manuallyCancelled.operationId);
    const cancelledResult = await cancelGuardianAccountLinkOperationHandler(
      adminRequest({ operationId: manuallyCancelled.operationId }),
      dependencies,
    );
    assert.equal(cancelledResult.status, 'cancelled');
    assert.equal((await operationRef(manuallyCancelled.operationId).get()).get('status'), 'cancelled');
    assert.equal((await inverseRef(guardianIds[4]).get()).exists, false);
    assert.deepEqual(
      await cancelGuardianAccountLinkOperationHandler(
        adminRequest({ operationId: manuallyCancelled.operationId }),
        dependencies,
      ),
      cancelledResult,
    );
    auditIds.push(`guardianAccountLink_${manuallyCancelled.operationId}`);

    const changedActiveEmail = `changed-${guardianIds[2]}@example.test`;
    const pendingActiveEmailChange = await startChange(
      guardianIds[2], accountUids[6], accountUids[8], current.operationId,
    );
    operationIds.push(pendingActiveEmailChange.operationId);
    await updateGuardianProfileHandler(adminRequest({
      guardianId: guardianIds[2],
      email: changedActiveEmail,
      confirmEmail: true,
    }), db);
    assert.equal((await operationRef(pendingActiveEmailChange.operationId).get()).get('status'), 'cancelled');
    assert.equal(
      (await db.collection('guardianAccountLinkAudit')
        .doc(`guardianAccountLinkCancelled_${pendingActiveEmailChange.operationId}`).get()).exists,
      true,
    );
    assert.equal((await accountRef(accountUids[8]).get()).get('status'), 'active');
    await assertIndexPair(guardianIds[2], accountUids[8], current.operationId);
    await assert.rejects(
      () => accept(accountUids[6], pendingActiveEmailChange.operationId),
      { code: 'failed-precondition' },
    );
    const changedProfile = (await db.collection('guardians').doc(guardianIds[2]).get()).data();
    assert.equal(changedProfile.email, changedActiveEmail);
    assert.equal(changedProfile.emailConfirmedByAdminUid, adminUid);
    await updateGuardianProfileHandler(adminRequest({
      guardianId: guardianIds[2],
      status: 'inactive',
    }), db);
    await updateGuardianProfileHandler(adminRequest({
      guardianId: guardianIds[2],
      status: 'active',
    }), db);
    assert.equal((await accountRef(accountUids[8]).get()).get('status'), 'revoked');
    assert.equal((await inverseRef(guardianIds[2]).get()).exists, false);

    const concurrentUids = [randomUUID(), randomUUID()];
    concurrentUids.forEach((uid) => accountEmails.set(uid, changedGuardianEmail));
    const concurrentInvitation = await startLink(guardianIds[4], concurrentUids[0]);
    operationIds.push(concurrentInvitation.operationId);
    const concurrentResults = await Promise.allSettled(concurrentUids.map((uid) => (
      accept(uid, concurrentInvitation.operationId)
    )));
    assert.equal(concurrentResults.filter((result) => result.status === 'fulfilled').length, 1);
    assert.equal(concurrentResults.filter((result) => result.status === 'rejected').length, 1);
    const concurrentWinner = concurrentResults.find((result) => result.status === 'fulfilled').value.uid;
    const concurrentActiveLinks = await db.collection('guardianAccountLinks')
      .where('guardianId', '==', guardianIds[4])
      .where('status', '==', 'active')
      .get();
    assert.equal(concurrentActiveLinks.size, 1);
    assert.equal(concurrentActiveLinks.docs[0].id, concurrentWinner);
    assert.equal((await inverseRef(guardianIds[4]).get()).get('uid'), concurrentWinner);

    // Starts and terminal transitions are audited independently and retries add no duplicate.
    for (const auditId of auditIds) {
      assert.equal((await db.collection('guardianAccountLinkAudit').doc(auditId).get()).exists, true);
    }
    assert.equal(
      (await db.collection('guardianAccountLinkAudit').where('operationId', '==', initial.operationId).get()).size,
      5,
    );
  } finally {
    const [operationSnapshots, auditSnapshots, profileAuditSnapshots] = await Promise.all([
      db.collection('guardianAccountLinkOperations')
        .where('guardianId', 'in', guardianIds).get(),
      db.collection('guardianAccountLinkAudit')
        .where('guardianId', 'in', guardianIds).get(),
      db.collection('guardianProfileAudit')
        .where('guardianId', 'in', guardianIds).get(),
    ]);
    await Promise.all([
      ...operationSnapshots.docs.map((snapshot) => snapshot.ref.delete().catch(() => undefined)),
      ...auditSnapshots.docs.map((snapshot) => snapshot.ref.delete().catch(() => undefined)),
      ...profileAuditSnapshots.docs.map((snapshot) => snapshot.ref.delete().catch(() => undefined)),
      ...operationIds.map((id) => operationRef(id).delete().catch(() => undefined)),
      ...auditIds.map((id) => db.collection('guardianAccountLinkAudit').doc(id).delete().catch(() => undefined)),
      ...[...accountUids, ...accountEmails.keys()].map((uid) => accountRef(uid).delete().catch(() => undefined)),
      ...guardianIds.map((id) => inverseRef(id).delete().catch(() => undefined)),
      ...guardianIds.map((id) => db.collection('guardianPendingAccountLinkByGuardian').doc(id).delete().catch(() => undefined)),
      ...guardianIds.map((id) => db.collection('families').doc(familyIdFor(id))
        .collection('familyGuardianLinks').doc(id).delete().catch(() => undefined)),
      ...guardianIds.map((id) => db.collection('families').doc(familyIdFor(id)).delete().catch(() => undefined)),
      db.collection('efmg2AdminAccess').doc(adminUid).delete().catch(() => undefined),
      db.collection('efmg2AdminAccess').doc(unauthorizedUid).delete().catch(() => undefined),
      db.collection('efmg2AdminAccess').doc(secondAdminUid).delete().catch(() => undefined),
      db.collection('efmg2AdminAccess').doc(systemAdminUid).delete().catch(() => undefined),
      ...guardianIds.map((id) => db.collection('guardians').doc(id).delete().catch(() => undefined)),
    ]);
  }
});
