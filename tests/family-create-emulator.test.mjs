import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { test } from 'node:test';

const require = createRequire(new URL('../functions/package.json', import.meta.url));
const projectId = 'demo-efmg-treasury';
const allowedHosts = new Set(['127.0.0.1:8080', 'localhost:8080', '[::1]:8080']);
const configuredHost = process.env.FIRESTORE_EMULATOR_HOST;
if (configuredHost && !allowedHosts.has(configuredHost)) {
  throw new Error('Tests must only connect to the local Firestore Emulator.');
}
if (process.env.GCLOUD_PROJECT && process.env.GCLOUD_PROJECT !== projectId) {
  throw new Error(`Tests require the isolated project ${projectId}.`);
}

test('family creation is authorized, validated, atomic, auditable and idempotent', {
  skip: !configuredHost,
}, async () => {
  const { initializeApp, getApps } = require('firebase-admin/app');
  const { getFirestore } = require('firebase-admin/firestore');
  const { createFamilyHandler } = require('../functions/lib/families/create-family.js');
  if (getApps().length === 0) initializeApp({ projectId });
  const db = getFirestore();
  const suffix = randomUUID();
  const adminUid = `family-admin-${suffix}`;
  const deniedUid = `family-user-${suffix}`;
  const key = randomUUID().replaceAll('-', '');
  await db.collection('efmg2AdminAccess').doc(adminUid).set({
    uid: adminUid,
    status: 'active',
    permissions: ['families.manage'],
    schemaVersion: 1,
  });
  await db.collection('efmg2AdminAccess').doc(deniedUid).set({
    uid: deniedUid,
    status: 'active',
    permissions: [],
    schemaVersion: 1,
  });

  const request = (uid, data) => ({ auth: { uid }, data });
  await assert.rejects(
    createFamilyHandler(request(deniedUid, { displayName: 'Familia Test', status: 'active', idempotencyKey: key }), db),
    { code: 'permission-denied' },
  );
  await assert.rejects(
    createFamilyHandler(request(adminUid, { displayName: 'Familia Test', status: 'pending', idempotencyKey: key }), db),
    { code: 'invalid-argument' },
  );
  await assert.rejects(
    createFamilyHandler(request(adminUid, { displayName: 'Familia Test', status: 'active', idempotencyKey: 'short' }), db),
    { code: 'invalid-argument' },
  );
  for (const displayName of ['', '   ', 'x'.repeat(101)]) {
    await assert.rejects(
      createFamilyHandler(request(adminUid, { displayName, status: 'active', idempotencyKey: randomUUID().replaceAll('-', '') }), db),
      { code: 'invalid-argument' },
    );
  }

  const input = { displayName: '  Familia González  ', status: 'active', idempotencyKey: key };
  const created = await createFamilyHandler(request(adminUid, input), db);
  const replay = await createFamilyHandler(request(adminUid, input), db);
  assert.deepEqual(replay, created);
  assert.match(created.familyId, /^[A-Za-z0-9_-]{20,}$/);

  const family = await db.collection('families').doc(created.familyId).get();
  assert.equal(family.get('id'), created.familyId);
  assert.equal(family.get('status'), 'active');
  assert.equal(family.get('displayName'), 'Familia González');
  assert.equal(family.get('createdBy'), adminUid);
  assert.ok(family.get('createdAt'));
  assert.ok(family.get('updatedAt'));

  const operationId = (await import('node:crypto')).createHash('sha256').update(key).digest('hex');
  const operation = await db.collection('familyCreationOperations').doc(operationId).get();
  assert.equal(operation.get('familyId'), created.familyId);
  const audit = await db.collection('familyAudit').doc(`familyCreated_${operationId}`).get();
  assert.equal(audit.get('action'), 'family.created');
  assert.equal(audit.get('familyId'), created.familyId);
  assert.equal(audit.get('actorUid'), adminUid);
  assert.ok(audit.get('createdAt'));

  const archivedKey = randomUUID().replaceAll('-', '');
  const archived = await createFamilyHandler(request(adminUid, {
    displayName: 'Familia archivada',
    status: 'archived',
    idempotencyKey: archivedKey,
  }), db);
  const archivedFamily = await db.collection('families').doc(archived.familyId).get();
  assert.equal(archivedFamily.get('status'), 'archived');
  assert.ok(archivedFamily.get('archivedAt'));
  assert.ok(archivedFamily.get('createdAt'));

  await assert.rejects(
    createFamilyHandler(request(adminUid, { displayName: 'Familia distinta', status: 'active', idempotencyKey: key }), db),
    { code: 'already-exists' },
  );
});
