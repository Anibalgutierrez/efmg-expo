import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { test } from 'node:test';

const require = createRequire(new URL('../functions/package.json', import.meta.url));
const {
  Timestamp,
} = require('firebase-admin/firestore');
const {
  updateFamilyGuardianLinkHandler,
} = require('../functions/lib/families/guardian-links.js');
const {
  setFamilyPrimaryPayerHandler,
  updateFamilyStatusHandler,
} = require('../functions/lib/treasury/ledger.js');

const adminRequest = (data) => ({
  auth: { uid: 'admin-user' },
  data,
});

function createMockFirestore({ family, guardian, links = [] }) {
  const updates = [];
  let transactionCount = 0;
  const reference = (path) => ({
    path,
    collection(name) {
      return collection(`${path}/${name}`);
    },
    doc(id) {
      return reference(`${path}/${id}`);
    },
    async get() {
      const value = snapshots.get(path);
      return {
        exists: value !== undefined,
        data: () => value,
      };
    },
  });
  const collection = (path) => ({
    path,
    doc(id) {
      return reference(`${path}/${id}`);
    },
  });
  const snapshots = new Map([
    ['families/family-a', family],
    ['guardians/guardian-a', guardian],
    ['efmg2AdminAccess/admin-user', {
      uid: 'admin-user',
      status: 'active',
      permissions: ['families.manage'],
      schemaVersion: 1,
    }],
  ]);
  const linksPath = 'families/family-a/familyGuardianLinks';
  return {
    updates,
    get transactionCount() {
      return transactionCount;
    },
    collection: (name) => collection(name),
    async runTransaction(callback) {
      transactionCount += 1;
      return callback({
        async get(ref) {
          if (ref.path === linksPath) {
            return {
              docs: links.map(({ id, data }) => ({ id, data: () => data })),
            };
          }
          if (ref.path.startsWith(`${linksPath}/`)) {
            const linkId = ref.path.slice(linksPath.length + 1);
            const link = links.find(({ id }) => id === linkId);
            return link
              ? { exists: true, data: () => link.data }
              : { exists: false, data: () => undefined };
          }
          const value = snapshots.get(ref.path);
          if (value === undefined) {
            return { exists: false, data: () => undefined };
          }
          return {
            exists: true,
            data: () => value,
          };
        },
        update(ref, data) {
          updates.push({ path: ref.path, data });
        },
      });
    },
  };
}

function validLink(guardianId, extra = {}) {
  return {
    id: guardianId,
    familyId: 'family-a',
    guardianId,
    relationship: 'tutor',
    status: 'active',
    createdAt: Timestamp.fromDate(new Date('2026-01-01T00:00:00Z')),
    createdBy: 'admin-user',
    ...extra,
  };
}

test('family link callable requires authenticated admin authorization', async () => {
  const db = createMockFirestore({});
  await assert.rejects(
    updateFamilyGuardianLinkHandler({ data: {
      familyId: 'family-a',
      guardianId: 'guardian-a',
      relationship: 'tutor',
    } }, db),
    (error) => error.code === 'unauthenticated',
  );
  await assert.rejects(
    updateFamilyGuardianLinkHandler({
      auth: { uid: 'user', token: { admin: false } },
      data: { familyId: 'family-a', guardianId: 'guardian-a', status: 'revoked' },
    }, db),
    (error) => error.code === 'permission-denied',
  );
  assert.equal(db.transactionCount, 0);
});

test('family link callable rejects cross-family link shapes before writing', async () => {
  const db = createMockFirestore({
    family: { status: 'active' },
    guardian: { status: 'active' },
    links: [{
      id: 'guardian-a',
      data: validLink('guardian-a', { familyId: 'family-b' }),
    }],
  });

  await assert.rejects(
    updateFamilyGuardianLinkHandler(adminRequest({
      familyId: 'family-a',
      guardianId: 'guardian-a',
      relationship: 'guardian',
    }), db),
    (error) => error.code === 'failed-precondition',
  );
  assert.deepEqual(db.updates, []);
});

test('revoking a primary payer clears the flag in the same transaction', async () => {
  const db = createMockFirestore({
    family: { status: 'active' },
    guardian: { status: 'active' },
    links: [{
      id: 'guardian-a',
      data: validLink('guardian-a', { isPrimaryPayer: true }),
    }],
  });

  await updateFamilyGuardianLinkHandler(adminRequest({
    familyId: 'family-a',
    guardianId: 'guardian-a',
    status: 'revoked',
  }), db);

  assert.equal(db.transactionCount, 1);
  assert.deepEqual(db.updates, [{
    path: 'families/family-a/familyGuardianLinks/guardian-a',
    data: { status: 'revoked', isPrimaryPayer: false },
  }]);
});

test('family link callable rejects invalid status and relationship values', async () => {
  const db = createMockFirestore({});
  for (const data of [
    { familyId: 'family-a', guardianId: 'guardian-a', status: 'disabled' },
    { familyId: 'family-a', guardianId: 'guardian-a', relationship: '   ' },
    { familyId: 'family-a', guardianId: 'guardian-a', relationship: 'x'.repeat(81) },
  ]) {
    await assert.rejects(
      updateFamilyGuardianLinkHandler(adminRequest(data), db),
      (error) => error.code === 'invalid-argument',
    );
  }
  assert.equal(db.transactionCount, 0);
});

test('primary payer assignment writes a single selected payer atomically', async () => {
  const db = createMockFirestore({
    family: { status: 'active' },
    links: [
      { id: 'guardian-a', data: validLink('guardian-a', { isPrimaryPayer: true }) },
      { id: 'guardian-b', data: validLink('guardian-b', { isPrimaryPayer: true }) },
    ],
  });

  await setFamilyPrimaryPayerHandler(adminRequest({
    familyId: 'family-a',
    guardianId: 'guardian-b',
  }), db);

  assert.equal(db.transactionCount, 1);
  assert.deepEqual(db.updates, [
    {
      path: 'families/family-a/familyGuardianLinks/guardian-a',
      data: { isPrimaryPayer: false },
    },
    {
      path: 'families/family-a/familyGuardianLinks/guardian-b',
      data: { isPrimaryPayer: true },
    },
  ]);
});

test('primary payer assignment requires admin and rejects inconsistent family link data', async () => {
  const db = createMockFirestore({
    family: { status: 'active' },
    links: [{
      id: 'guardian-a',
      data: validLink('guardian-a', { guardianId: 'guardian-from-other-family' }),
    }],
  });
  await assert.rejects(
    setFamilyPrimaryPayerHandler({ data: {
      familyId: 'family-a',
      guardianId: 'guardian-a',
    } }, db),
    (error) => error.code === 'permission-denied',
  );
  await assert.rejects(
    setFamilyPrimaryPayerHandler(adminRequest({
      familyId: 'family-a',
      guardianId: 'guardian-a',
    }), db),
    (error) => error.code === 'failed-precondition',
  );
  assert.deepEqual(db.updates, []);
});

test('primary payer callable rejects unauthenticated callers and unsupported states', async () => {
  const db = createMockFirestore({ family: { status: 'active' }, links: [] });
  await assert.rejects(
    setFamilyPrimaryPayerHandler({ data: {
      familyId: 'family-a',
      guardianId: null,
    } }, db),
    (error) => error.code === 'permission-denied',
  );
  await assert.rejects(
    setFamilyPrimaryPayerHandler(adminRequest({
      familyId: 'family-a',
      guardianId: null,
      isPrimaryPayer: true,
    }), db),
    (error) => error.code === 'invalid-argument',
  );
  assert.equal(db.transactionCount, 0);
});

test('family status callable blocks reactivation without archivedAt and allows valid dates', async () => {
  const unauthorizedDb = createMockFirestore({ family: { status: 'archived' } });
  await assert.rejects(
    updateFamilyStatusHandler({ data: {
      familyId: 'family-a',
      status: 'active',
    } }, unauthorizedDb),
    (error) => error.code === 'permission-denied',
  );
  assert.equal(unauthorizedDb.transactionCount, 0);

  const missingArchiveDate = createMockFirestore({
    family: { status: 'archived' },
  });
  await assert.rejects(
    updateFamilyStatusHandler(adminRequest({
      familyId: 'family-a',
      status: 'active',
    }), missingArchiveDate),
    (error) => error.code === 'failed-precondition',
  );
  assert.deepEqual(missingArchiveDate.updates, []);

  const validArchiveDate = createMockFirestore({
    family: {
      status: 'archived',
      archivedAt: Timestamp.fromDate(new Date('2026-02-15T00:00:00Z')),
    },
  });
  await updateFamilyStatusHandler(adminRequest({
    familyId: 'family-a',
    status: 'active',
  }), validArchiveDate);
  assert.equal(validArchiveDate.transactionCount, 1);
  assert.equal(validArchiveDate.updates[0].path, 'families/family-a');
  assert.equal(validArchiveDate.updates[0].data.status, 'active');
});

test('family link callable rejects modifications, revocations, and reactivations when family is archived', async () => {
  const db = createMockFirestore({
    family: { status: 'archived' },
    guardian: { status: 'active' },
    links: [{
      id: 'guardian-a',
      data: validLink('guardian-a', { status: 'active', isPrimaryPayer: false }),
    }],
  });

  await assert.rejects(
    updateFamilyGuardianLinkHandler(adminRequest({
      familyId: 'family-a',
      guardianId: 'guardian-a',
      relationship: 'padre',
    }), db),
    (error) => error.code === 'failed-precondition',
  );

  await assert.rejects(
    updateFamilyGuardianLinkHandler(adminRequest({
      familyId: 'family-a',
      guardianId: 'guardian-a',
      status: 'revoked',
    }), db),
    (error) => error.code === 'failed-precondition',
  );

  const dbRevoked = createMockFirestore({
    family: { status: 'archived' },
    guardian: { status: 'active' },
    links: [{
      id: 'guardian-a',
      data: validLink('guardian-a', { status: 'revoked' }),
    }],
  });
  await assert.rejects(
    updateFamilyGuardianLinkHandler(adminRequest({
      familyId: 'family-a',
      guardianId: 'guardian-a',
      status: 'active',
    }), dbRevoked),
    (error) => error.code === 'failed-precondition',
  );

  assert.deepEqual(db.updates, []);
  assert.deepEqual(dbRevoked.updates, []);
});

test('primary payer assignment rejects changes when family is archived', async () => {
  const db = createMockFirestore({
    family: { status: 'archived' },
    links: [
      { id: 'guardian-a', data: validLink('guardian-a', { isPrimaryPayer: true }) },
      { id: 'guardian-b', data: validLink('guardian-b', { isPrimaryPayer: false }) },
    ],
  });

  await assert.rejects(
    setFamilyPrimaryPayerHandler(adminRequest({
      familyId: 'family-a',
      guardianId: 'guardian-b',
    }), db),
    (error) => error.code === 'failed-precondition',
  );

  await assert.rejects(
    setFamilyPrimaryPayerHandler(adminRequest({
      familyId: 'family-a',
      guardianId: null,
    }), db),
    (error) => error.code === 'failed-precondition',
  );

  assert.deepEqual(db.updates, []);
});

test('family link callable permits relationship update when family and guardian are active', async () => {
  const db = createMockFirestore({
    family: { status: 'active' },
    guardian: { status: 'active' },
    links: [{
      id: 'guardian-a',
      data: validLink('guardian-a', { relationship: 'madre' }),
    }],
  });

  await updateFamilyGuardianLinkHandler(adminRequest({
    familyId: 'family-a',
    guardianId: 'guardian-a',
    relationship: 'tutora legal',
  }), db);

  assert.equal(db.transactionCount, 1);
  assert.deepEqual(db.updates, [{
    path: 'families/family-a/familyGuardianLinks/guardian-a',
    data: { relationship: 'tutora legal' },
  }]);
});
