import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { test } from 'node:test';

const require = createRequire(new URL('../functions/package.json', import.meta.url));
const {
  createFamilyGuardianLinkHandler,
  createGuardianProfileHandler,
  listMyFamilyIdsHandler,
} = require('../functions/lib/families/guardian-admin.js');
const {
  startGuardianAccountLinkHandler,
} = require('../functions/lib/families/guardian-account-links.js');

class MockSnapshot {
  constructor(id, value, path = id) {
    this.id = id;
    this.value = value;
    this.exists = value !== undefined;
    this.ref = { path };
  }

  data() {
    return this.value;
  }

  get(field) {
    return this.value?.[field];
  }
}

class MockQuery {
  constructor(db, collectionGroupName, filters = []) {
    this.db = db;
    this.collectionGroupName = collectionGroupName;
    this.filters = filters;
  }

  where(field, operator, value) {
    assert.equal(operator, '==');
    return new MockQuery(this.db, this.collectionGroupName, [...this.filters, [field, value]]);
  }

  snapshots() {
    return [...this.db.records.entries()]
      .filter(([path, data]) => {
        const segments = path.split('/');
        return segments.length % 2 === 0
          && segments.some((segment, index) => index % 2 === 0 && segment === this.collectionGroupName)
          && this.filters.every(([field, value]) => data?.[field] === value);
      })
      .map(([path, value]) => new MockSnapshot(path.split('/').at(-1), value, path));
  }
}

class MockReference {
  constructor(db, path) {
    this.db = db;
    this.path = path;
    this.id = path.split('/').at(-1);
  }

  collection(name) {
    return new MockCollection(this.db, `${this.path}/${name}`);
  }

  doc(id) {
    const nextId = id ?? `generated-${++this.db.nextId}`;
    return new MockReference(this.db, `${this.path}/${nextId}`);
  }

  async get() {
    return new MockSnapshot(this.id, this.db.records.get(this.path));
  }
}

class MockCollection extends MockReference {
  constructor(db, path) {
    super(db, path);
    this.path = path;
  }

  doc(id) {
    const nextId = id ?? `generated-${++this.db.nextId}`;
    return new MockReference(this.db, `${this.path}/${nextId}`);
  }
}

class MockFirestore {
  constructor() {
    this.records = new Map();
    this.nextId = 0;
  }

  collection(name) {
    return new MockCollection(this, name);
  }

  collectionGroup(name) {
    return new MockQuery(this, name);
  }

  seed(path, data) {
    this.records.set(path, data);
  }

  async runTransaction(callback) {
    const writes = [];
    const transaction = {
      get: async (target) => {
        if (target instanceof MockQuery) {
          const docs = target.snapshots();
          return { docs, empty: docs.length === 0, size: docs.length };
        }
        if (target instanceof MockCollection) {
          const prefix = `${target.path}/`;
          const docs = [...this.records.entries()]
            .filter(([path]) => path.startsWith(prefix) && !path.slice(prefix.length).includes('/'))
            .map(([path, value]) => new MockSnapshot(path.slice(prefix.length), value, path));
          return { docs, empty: docs.length === 0, size: docs.length };
        }
        return new MockSnapshot(target.id, this.records.get(target.path), target.path);
      },
      create: (ref, data) => writes.push({ kind: 'create', path: ref.path, data }),
      update: (ref, data) => writes.push({ kind: 'update', path: ref.path, data }),
      set: (ref, data) => writes.push({ kind: 'set', path: ref.path, data }),
    };
    const result = await callback(transaction);
    for (const write of writes) {
      if (write.kind === 'create' && this.records.has(write.path)) {
        throw new Error(`Document already exists: ${write.path}`);
      }
      if (write.kind === 'update' && !this.records.has(write.path)) {
        throw new Error(`Document does not exist: ${write.path}`);
      }
    }
    for (const write of writes) {
      if (write.kind === 'update') {
        this.records.set(write.path, { ...this.records.get(write.path), ...write.data });
      } else {
        this.records.set(write.path, write.data);
      }
    }
    return result;
  }

  byCollection(name) {
    const prefix = `${name}/`;
    return [...this.records.entries()]
      .filter(([path]) => path.startsWith(prefix) && !path.slice(prefix.length).includes('/'));
  }
}

function seedManager(db, uid, permissions = ['families.manage']) {
  db.seed(`efmg2AdminAccess/${uid}`, {
    uid,
    status: 'active',
    permissions,
    schemaVersion: 1,
  });
}

function seedFamily(db, familyId, status = 'active') {
  db.seed(`families/${familyId}`, { id: familyId, status });
}

function seedGuardian(db, guardianId, status = 'active', extra = {}) {
  db.seed(`guardians/${guardianId}`, { id: guardianId, status, ...extra });
}

const guardianAuth = (uid) => ({
  uid,
  token: {
    email: 'guardian@example.test',
    email_verified: true,
    firebase: { sign_in_provider: 'google.com' },
  },
});

const guardianAuthUser = (uid) => ({
  uid,
  email: 'guardian@example.test',
  emailVerified: true,
  disabled: false,
  providerData: [{ providerId: 'google.com' }],
});

function seedGuardianAccount(db, uid = 'guardian-uid', guardianId = 'guardian-a', status = 'active') {
  db.seed(`guardianAccountLinks/${uid}`, {
    uid,
    guardianId,
    status: 'active',
    verifiedEmailHash: 'a'.repeat(64),
    lastOperationId: 'link-operation',
  });
  db.seed(`guardianActiveAccountByGuardian/${guardianId}`, {
    guardianId,
    uid,
    status: 'active',
    lastOperationId: 'link-operation',
  });
  seedGuardian(db, guardianId, status);
}

function seedFamilyGuardianLink(db, familyId, guardianId, overrides = {}, pathGuardianId = guardianId) {
  seedFamily(db, familyId);
  db.seed(`families/${familyId}/familyGuardianLinks/${pathGuardianId}`, {
    id: guardianId,
    familyId,
    guardianId,
    status: 'active',
    ...overrides,
  });
}

async function listFamiliesFor(db, uid = 'guardian-uid') {
  return listMyFamilyIdsHandler(
    { auth: guardianAuth(uid), data: undefined },
    db,
    async (requestedUid) => guardianAuthUser(requestedUid),
  );
}

test('listMyFamilyIds returns only a canonical active association and needs no admin grant', async () => {
  const db = new MockFirestore();
  seedGuardianAccount(db);
  seedFamilyGuardianLink(db, 'family-owned', 'guardian-a');
  seedGuardianAccount(db, 'other-uid', 'other-guardian');
  seedFamilyGuardianLink(db, 'family-unrelated', 'other-guardian');

  assert.deepEqual(await listFamiliesFor(db), { familyIds: ['family-owned'] });
  assert.equal(db.records.has('efmg2AdminAccess/guardian-uid'), false);
});

test('listMyFamilyIds excludes inactive association, guardian profile, or family', async () => {
  const inactiveLinkDb = new MockFirestore();
  seedGuardianAccount(inactiveLinkDb);
  seedFamilyGuardianLink(inactiveLinkDb, 'family-inactive-link', 'guardian-a', { status: 'inactive' });
  assert.deepEqual(await listFamiliesFor(inactiveLinkDb), { familyIds: [] });

  const inactiveGuardianDb = new MockFirestore();
  seedGuardianAccount(inactiveGuardianDb, 'guardian-uid', 'guardian-a', 'inactive');
  seedFamilyGuardianLink(inactiveGuardianDb, 'family-inactive-guardian', 'guardian-a');
  assert.deepEqual(await listFamiliesFor(inactiveGuardianDb), { familyIds: [] });

  const inactiveFamilyDb = new MockFirestore();
  seedGuardianAccount(inactiveFamilyDb);
  seedFamilyGuardianLink(inactiveFamilyDb, 'family-inactive', 'guardian-a');
  inactiveFamilyDb.seed('families/family-inactive', { id: 'family-inactive', status: 'archived' });
  assert.deepEqual(await listFamiliesFor(inactiveFamilyDb), { familyIds: [] });
});

test('listMyFamilyIds excludes mismatched familyId and guardianId fields', async () => {
  const familyMismatchDb = new MockFirestore();
  seedGuardianAccount(familyMismatchDb);
  seedFamilyGuardianLink(familyMismatchDb, 'family-mismatch', 'guardian-a', { familyId: 'another-family' });
  assert.deepEqual(await listFamiliesFor(familyMismatchDb), { familyIds: [] });

  const guardianMismatchDb = new MockFirestore();
  seedGuardianAccount(guardianMismatchDb);
  seedFamilyGuardianLink(guardianMismatchDb, 'family-mismatch', 'guardian-a', { guardianId: 'another-guardian' });
  assert.deepEqual(await listFamiliesFor(guardianMismatchDb), { familyIds: [] });
});

test('listMyFamilyIds excludes duplicated or misplaced matching link documents', async () => {
  const db = new MockFirestore();
  seedGuardianAccount(db);
  seedFamily(db, 'family-misplaced');
  db.seed('notFamilies/family-misplaced/familyGuardianLinks/guardian-a', {
    id: 'guardian-a',
    familyId: 'family-misplaced',
    guardianId: 'guardian-a',
    status: 'active',
  });
  seedFamily(db, 'family-wrong-link-id');
  db.seed('families/family-wrong-link-id/familyGuardianLinks/other-id', {
    id: 'guardian-a',
    familyId: 'family-wrong-link-id',
    guardianId: 'guardian-a',
    status: 'active',
  });

  assert.deepEqual(await listFamiliesFor(db), { familyIds: [] });
});

test('listMyFamilyIds returns an empty list for a guardian without associations', async () => {
  const db = new MockFirestore();
  seedGuardianAccount(db);
  assert.deepEqual(await listFamiliesFor(db), { familyIds: [] });
});

test('listMyFamilyIds rejects identities that are not verified Google accounts', async () => {
  const db = new MockFirestore();
  seedGuardianAccount(db);
  await assert.rejects(
    () => listMyFamilyIdsHandler({
      auth: { ...guardianAuth('guardian-uid'), token: { email_verified: false } },
      data: undefined,
    }, db, async (uid) => guardianAuthUser(uid)),
    { code: 'permission-denied' },
  );
});

const profileInput = (overrides = {}) => ({
  firstName: 'Ada',
  lastName: 'Lovelace',
  phone: '+54 9 11 1234-5678',
  email: 'ada@example.com',
  idempotencyKey: 'profile-operation-key-0001',
  ...overrides,
});

test('families.manage can create guardian profiles idempotently and audit creation', async () => {
  const db = new MockFirestore();
  seedManager(db, 'family-admin');
  const request = {
    auth: { uid: 'family-admin' },
    data: profileInput(),
  };

  const created = await createGuardianProfileHandler(request, db);
  const replay = await createGuardianProfileHandler(request, db);

  assert.equal(created.guardianId, replay.guardianId);
  await assert.rejects(
    () => createGuardianProfileHandler({
      auth: { uid: 'family-admin' },
      data: profileInput({
        firstName: 'Different',
        idempotencyKey: request.data.idempotencyKey,
      }),
    }, db),
    { code: 'already-exists' },
  );
  assert.equal(db.byCollection('guardians').length, 1);
  assert.equal(db.byCollection('guardianProfileCreationOperations').length, 1);
  assert.equal(db.byCollection('guardianProfileAudit').length, 1);
  assert.equal(
    db.records.get(`guardians/${created.guardianId}`).createdBy,
    'family-admin',
  );
});

test('guardian profile callable validates fields and rejects unsupported payloads', async () => {
  const db = new MockFirestore();
  seedManager(db, 'family-admin');
  for (const overrides of [
    { firstName: ' ' },
    { lastName: 'L'.repeat(101) },
    { phone: 'call-me' },
    { email: 'not-an-email' },
    { allowPotentialDuplicates: 'yes' },
    { email: undefined, confirmEmail: true },
    { guardianId: 'client-selected-id' },
    { unexpected: true },
    { idempotencyKey: 'short' },
  ]) {
    await assert.rejects(
      () => createGuardianProfileHandler({
        auth: { uid: 'family-admin' },
        data: profileInput(overrides),
      }, db),
      { code: 'invalid-argument' },
    );
  }
  assert.equal(db.byCollection('guardians').length, 0);
});

test('confirmed guardian email is recorded as an administrative attestation', async () => {
  const db = new MockFirestore();
  seedManager(db, 'family-admin');

  const result = await createGuardianProfileHandler({
    auth: { uid: 'family-admin' },
    data: profileInput({
      confirmEmail: true,
      idempotencyKey: 'profile-email-confirmation-0001',
    }),
  }, db);
  const guardian = db.records.get(`guardians/${result.guardianId}`);
  const audit = db.byCollection('guardianProfileAudit')[0][1];

  assert.equal(guardian.emailConfirmedByAdminUid, 'family-admin');
  assert.ok(guardian.emailConfirmedByAdminAt);
  assert.equal(audit.emailConfirmedByAdmin, true);
});

test('family users and unapproved profile identifiers cannot create guardians', async () => {
  const db = new MockFirestore();
  const request = { auth: { uid: 'family-user' }, data: profileInput() };

  await assert.rejects(
    () => createGuardianProfileHandler(request, db),
    { code: 'permission-denied' },
  );
  seedManager(db, 'family-admin');
  await assert.rejects(
    () => createGuardianProfileHandler({
      auth: { uid: 'family-admin' },
      data: profileInput({ guardianId: 'client-selected-id' }),
    }, db),
    { code: 'invalid-argument' },
  );
  assert.equal(db.byCollection('guardians').length, 0);
});

test('guardian duplicates require explicit override and are recorded in the audit', async () => {
  const db = new MockFirestore();
  seedManager(db, 'family-admin');
  seedGuardian(db, 'existing-guardian', 'active', {
    phone: '5491112345678',
    email: 'ADA@EXAMPLE.COM',
  });

  await assert.rejects(
    () => createGuardianProfileHandler({
      auth: { uid: 'family-admin' },
      data: profileInput(),
    }, db),
    (error) => {
      assert.equal(error.code, 'already-exists');
      assert.deepEqual(error.details, { duplicateGuardianIds: ['existing-guardian'] });
      return true;
    },
  );
  assert.equal(db.byCollection('guardians').length, 1);

  const created = await createGuardianProfileHandler({
    auth: { uid: 'family-admin' },
    data: profileInput({
      allowPotentialDuplicates: true,
      idempotencyKey: 'profile-duplicate-override-001',
    }),
  }, db);
  const audit = db.byCollection('guardianProfileAudit')[0][1];
  assert.notEqual(created.guardianId, 'existing-guardian');
  assert.equal(audit.duplicateOverride, true);
  assert.deepEqual(audit.duplicateGuardianIds, ['existing-guardian']);
});

test('families.manage can associate an existing guardian transactionally and replay safely', async () => {
  const db = new MockFirestore();
  seedManager(db, 'family-admin');
  seedFamily(db, 'family-a');
  seedGuardian(db, 'guardian-a');
  const request = {
    auth: { uid: 'family-admin' },
    data: {
      familyId: 'family-a',
      guardianId: 'guardian-a',
      relationship: 'madre',
      idempotencyKey: 'family-link-operation-key-01',
    },
  };

  const created = await createFamilyGuardianLinkHandler(request, db);
  const replay = await createFamilyGuardianLinkHandler(request, db);

  assert.deepEqual(created, { familyId: 'family-a', guardianId: 'guardian-a' });
  assert.deepEqual(replay, created);
  await assert.rejects(
    () => createFamilyGuardianLinkHandler({
      ...request,
      data: { ...request.data, relationship: 'padre' },
    }, db),
    { code: 'already-exists' },
  );
  assert.equal(
    db.byCollection('families/family-a/familyGuardianLinks').length,
    1,
  );
  assert.equal(db.byCollection('familyGuardianLinkCreationOperations').length, 1);
  assert.equal(db.byCollection('familyGuardianLinkAudit').length, 1);
});

test('guardian-link callable rejects users, invalid references, inactive records, and repeats', async () => {
  const db = new MockFirestore();
  seedFamily(db, 'family-a');
  seedGuardian(db, 'guardian-a');
  const makeRequest = (uid, overrides = {}) => ({
    auth: { uid },
    data: {
      familyId: 'family-a',
      guardianId: 'guardian-a',
      relationship: 'tutor',
      idempotencyKey: 'family-link-operation-key-02',
      ...overrides,
    },
  });

  await assert.rejects(
    () => createFamilyGuardianLinkHandler(makeRequest('family-user'), db),
    { code: 'permission-denied' },
  );
  seedManager(db, 'family-admin');
  await assert.rejects(
    () => createFamilyGuardianLinkHandler(
      makeRequest('family-admin', { relationship: '  ' }),
      db,
    ),
    { code: 'invalid-argument' },
  );
  await assert.rejects(
    () => createFamilyGuardianLinkHandler(
      makeRequest('family-admin', { familyId: 'missing-family' }),
      db,
    ),
    { code: 'not-found' },
  );
  seedFamily(db, 'family-archived', 'archived');
  await assert.rejects(
    () => createFamilyGuardianLinkHandler(
      makeRequest('family-admin', { familyId: 'family-archived' }),
      db,
    ),
    { code: 'failed-precondition' },
  );
  seedGuardian(db, 'guardian-inactive', 'inactive');
  await assert.rejects(
    () => createFamilyGuardianLinkHandler(
      makeRequest('family-admin', { guardianId: 'guardian-inactive' }),
      db,
    ),
    { code: 'failed-precondition' },
  );

  await createFamilyGuardianLinkHandler(makeRequest('family-admin'), db);
  await assert.rejects(
    () => createFamilyGuardianLinkHandler(
      makeRequest('family-admin', { idempotencyKey: 'family-link-operation-key-03' }),
      db,
    ),
    { code: 'already-exists' },
  );
});

test('the legacy family-guardian permission remains accepted', async () => {
  const db = new MockFirestore();
  seedManager(db, 'guardian-admin', ['families.guardians.manage']);

  const result = await createGuardianProfileHandler({
    auth: { uid: 'guardian-admin' },
    data: profileInput(),
  }, db);

  assert.equal(typeof result.guardianId, 'string');
});

test('invitation initiation fails closed when no delivery provider is configured', async () => {
  await assert.rejects(
    () => startGuardianAccountLinkHandler({
      auth: { uid: 'family-admin' },
      data: {
        guardianId: 'guardian-a',
        idempotencyKey: 'invitation-operation-key-0001',
      },
    }),
    { code: 'failed-precondition' },
  );
});
