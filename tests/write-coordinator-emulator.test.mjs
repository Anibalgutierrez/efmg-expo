import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';

if (process.env.FIRESTORE_EMULATOR_HOST !== '127.0.0.1:8080'
  || process.env.GCLOUD_PROJECT !== 'demo-efmg-treasury') {
  throw new Error('Tests require the isolated demo Firestore emulator.');
}
const require = createRequire(new URL('../functions/package.json', import.meta.url));
const ts = require('typescript');
require.extensions['.ts'] = (module, filename) => {
  module.paths.push(...require('node:module')._nodeModulePaths(fileURLToPath(new URL('../functions/', import.meta.url))));
  module._compile(ts.transpileModule(readFileSync(filename, 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText, filename);
};
const { authenticatedTestSession, closeTestCoordinator, takeTransactionTraces } = await import('./support/write-coordinator-emulator.mjs');
const { bindCoordinator } = require('../functions/src/treasury/write-coordinator.ts');
const { initializeApp, deleteApp } = require('firebase-admin/app');
const { getFirestore } = require('firebase-admin/firestore');
const { Timestamp, GeoPoint } = require('firebase-admin/firestore');
const app = initializeApp({ projectId: 'demo-efmg-treasury' }, `coordination-${randomUUID()}`);
const db = getFirestore(app);
const session = authenticatedTestSession('test-admin');
const otherSession = authenticatedTestSession('other-admin');
const globalRef = db.doc('treasuryWriteCoordinator/global');
const settings = db.doc('coordinatorTestGlobalData/settings');
const authRef = db.doc('coordinatorTestAuthorizations/test-admin');
const opId = (scope, key) => createHash('sha256').update(JSON.stringify([scope, key])).digest('hex');
const opRef = (scope, key) => db.collection('treasuryWriteOperations').doc(opId(scope, key));
const receiptRef = (scope, key) => db.collection('treasuryWriteReceipts').doc(opId(scope, key));
const hasCode = (code) => (error) => error.code === code;

async function fixture() {
  const ids = Array.from({ length: 3 }, () => `family-${randomUUID()}`);
  const items = ids.map(() => `item-${randomUUID()}`);
  const familyRevision = (id) => db.collection('familyWriteRevisions').doc(id);
  const itemRef = (id) => db.collection('coordinatorTestItems').doc(id);
  await globalRef.set({ schemaVersion: 1, revision: 1, status: 'active' });
  await settings.set({ schemaVersion: 1, value: 0 });
  await authRef.set({ schemaVersion: 1, enabled: true });
  await db.doc('coordinatorTestAuthorizations/other-admin').set({ schemaVersion: 1, enabled: true });
  for (let i = 0; i < ids.length; i += 1) {
    await familyRevision(ids[i]).set({ schemaVersion: 1, familyId: ids[i], revision: 0 });
    await db.collection('coordinatorTestFamilies').doc(ids[i]).set({ schemaVersion: 1, familyId: ids[i] });
    await itemRef(items[i]).set({ schemaVersion: 1, itemId: items[i], familyId: ids[i], count: 0 });
  }
  const request = async (kind, command, families = ids) => ({
    kind, command, idempotencyKey: randomUUID(), expected: await session.revisions(families),
  });
  return { ids, items, familyRevision, itemRef, request };
}

async function budgetFixture(familyCount, extraAdapterRead = false) {
  const f = await fixture();
  const families = [f.ids[0], ...Array.from({ length: familyCount - 1 }, () => `family-${randomUUID()}`)];
  const batch = db.batch();
  for (const familyId of families.slice(1)) {
    batch.create(f.familyRevision(familyId), { schemaVersion: 1, familyId, revision: 0 });
  }
  await batch.commit();
  const fillerIds = Array.from({ length: 31 }, () => `missing-${randomUUID()}`);
  const traces = [];
  const instrumented = new Proxy(db, {
    get(target, property) {
      if (property === 'runTransaction') return (callback) => target.runTransaction((tx) => {
        const reads = [];
        traces.push(reads);
        const wrapped = new Proxy(tx, {
          get(transaction, name) {
            const value = Reflect.get(transaction, name, transaction);
            
if (name === 'get') return async (refOrQuery) => {
  const isQuery = typeof refOrQuery.path !== 'string';

  // Registrar las lecturas de documentos antes de ejecutarlas.
  // Así también contamos las que quedan pendientes cuando la
  // transacción aborta por superar el presupuesto.
  if (!isQuery) {
    reads.push(refOrQuery.path);
  }

  const result = await value.call(transaction, refOrQuery);

  // En las consultas, los documentos solo se conocen al recibir
  // el resultado.
  if (isQuery) {
    for (const doc of result.docs) {
      reads.push(doc.ref.path);
    }
  }

  return result;
};

            return typeof value === 'function' ? value.bind(transaction) : value;
          },
        });
        return callback(wrapped);
      });
      const value = Reflect.get(target, property, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
  const scope = `budget-${randomUUID()}`;
  const operation = Object.freeze({
    scope, allowNoFamilies: false,
    readResources: ['item'], writeResources: ['item'],
    parse: () => ({}),
    authorize: async (read) => {
      await Promise.all([
        read.get('item', f.items[0]), read.get('item', f.items[0]),
        ...fillerIds.map((id) => read.get('item', id)),
      ]);
      if (extraAdapterRead) {
        await assert.rejects(read.get('item', `extra-${randomUUID()}`), hasCode('resource-exhausted'));
      }
    },
    prepare: async (read) => {
      const old = await read.get('item', f.items[0]);
      const affectedFamilies = [...new Set(families)].sort();
      return {
        writes: [{ kind: 'update', resource: 'item', id: f.items[0], value: { count: old.count + 1 } }],
        businessOutcome: { itemId: f.items[0], updatedCount: 1 },
        replayKind: 'none',
        affectedFamilies,
      };
    },
    scopeOf: () => ({ global: false, families }),
  });
  const coordinator = bindCoordinator(instrumented, {
    resources: { item: 'coordinatorTestItems' }, globalResources: [], operations: { test: operation },
  });
  const request = {
    kind: 'test', command: {}, idempotencyKey: randomUUID(), expected: await coordinator.getRevisions(families),
  };
  traces.length = 0;
  return { ...f, families, scope, coordinator, request, traces };
}

async function assertBudgetUnchanged(f) {
  assert.equal((await f.itemRef(f.items[0]).get()).data().count, 0);
  assert.equal((await globalRef.get()).data().revision, 1);
  const revisions = await db.getAll(...f.families.map((id) => f.familyRevision(id)));
  assert.ok(revisions.every((snapshot) => snapshot.data().revision === 0));
  assert.equal((await opRef(f.scope, f.request.idempotencyKey).get()).exists, false);
  assert.equal((await receiptRef(f.scope, f.request.idempotencyKey).get()).exists, false);
}

test('read budgets allow exactly 32 adapter and 128 total unique documents with cached duplicates', async () => {
  const f = await budgetFixture(46);
  const result = await f.coordinator.run({ authenticatedUid: 'test-admin' }, f.request);
  assert.equal(result.created, true);
  assert.equal(f.traces.length, 1);
  assert.ok(f.traces[0].length <= 128, `Expected <=128 reads, got ${f.traces[0].length}`);
  assert.equal(new Set(f.traces[0]).size, f.traces[0].length);
  assert.equal((await f.itemRef(f.items[0]).get()).data().count, 1);
  assert.ok((await db.getAll(...f.families.map((id) => f.familyRevision(id))))
    .every((snapshot) => snapshot.data().revision === 1));
  assert.equal((await opRef(f.scope, f.request.idempotencyKey).get()).exists, true);
  assert.equal((await receiptRef(f.scope, f.request.idempotencyKey).get()).exists, true);
  f.traces.length = 0;
  const replayBudget = await f.coordinator.run({ authenticatedUid: 'test-admin' }, f.request);
  assert.equal(replayBudget.created, false);
  assert.equal(replayBudget.replayKind, 'receipt');
  assert.equal(replayBudget.operationId, result.operationId);
  assert.deepEqual(replayBudget.revisions, result.revisions);
  assert.ok(f.traces[0].length <= 128, `Expected <=128 reads on replay, got ${f.traces[0].length}`);
  assert.equal(new Set(f.traces[0]).size, f.traces[0].length);
  assert.equal((await f.itemRef(f.items[0]).get()).data().count, 1);
  assert.ok((await db.getAll(...f.families.map((id) => f.familyRevision(id))))
    .every((snapshot) => snapshot.data().revision === 1));
});

test('exceeding the adapter read budget aborts even if the adapter catches the error', async () => {
  const f = await budgetFixture(1, true);
  await assert.rejects(f.coordinator.run({ authenticatedUid: 'test-admin' }, f.request), hasCode('resource-exhausted'));
  await assertBudgetUnchanged(f);
});

test('exceeding the total read budget with family revisions aborts without writes', async () => {
  const f = await budgetFixture(94);
  await assert.rejects(f.coordinator.run({ authenticatedUid: 'test-admin' }, f.request), hasCode('resource-exhausted'));
  assert.equal(f.traces.length, 1);
  assert.equal(f.traces[0].length, 128);
  assert.equal(new Set(f.traces[0]).size, 128);
  await assertBudgetUnchanged(f);
});

test('one, two and three families are derived from affected documents', async () => {
  const f = await fixture();
  for (let n = 1; n <= 3; n += 1) {
    const request = await f.request('increment', { itemIds: f.items.slice(0, n) }, f.ids.slice(0, n));
    const result = await session.run(request);
    assert.equal(result.created, true);
    assert.equal(result.revisions.families.length, n);
  }
  assert.deepEqual(await Promise.all(f.ids.map(async (id) => (await f.familyRevision(id).get()).data().revision)), [3, 2, 1]);
});

test('all transaction reads precede every write', async () => {
  const f = await fixture();
  const request = await f.request('increment', { itemIds: f.items }, f.ids);
  takeTransactionTraces();
  await session.run(request);
  const traces = takeTransactionTraces();
  assert.ok(traces.length > 0);
    const isRead = (event) => event === 'get' || event === 'get-query';

  for (const events of traces) {
    const firstWrite = events.findIndex((event) => !isRead(event));
    assert.ok(firstWrite > 0);
    assert.ok(events.slice(firstWrite).every((event) => !isRead(event)));
  }
});

test('create and update commit atomically, preserving a native timestamp and idempotent replay', async () => {
  const f = await fixture();
  const eventId = `event-${randomUUID()}`;
  const at = new Timestamp(1700000000, 123456000);
  const request = await f.request('createEvent', { itemId: f.items[0], eventId, at, increment: true }, [f.ids[0]]);
  takeTransactionTraces();
  const first = await session.run(request);
  const traces = takeTransactionTraces();
  assert.ok(traces.length);
    const isRead = (event) => event === 'get' || event === 'get-query';

  for (const events of traces) {
    const firstWrite = events.findIndex((event) => !isRead(event));
    assert.ok(firstWrite > 0);
    assert.ok(events.slice(firstWrite).every((event) => !isRead(event)));
    assert.ok(events.includes('create'));
    assert.ok(events.includes('update'));
    assert.ok(!events.includes('set'));
  }
  const event = (await db.collection('coordinatorTestEvents').doc(eventId).get()).data();
  assert.ok(event.at instanceof Timestamp);
  assert.equal(event.at.seconds, 1700000000);
  assert.equal(event.at.nanoseconds, 123456000);
  assert.equal((await f.itemRef(f.items[0]).get()).data().count, 1);
  assert.equal((await f.familyRevision(f.ids[0]).get()).data().revision, 1);
  const replay = await session.run({ ...request, command: { ...request.command, at: new Timestamp(1700000000, 123456000) } });
  assert.equal(replay.created, false);
  assert.equal(replay.replayKind, 'receipt');
  assert.equal(replay.operationId, first.operationId);
  assert.deepEqual(replay.revisions, first.revisions);
  assert.equal((await f.itemRef(f.items[0]).get()).data().count, 1);
  assert.equal((await f.familyRevision(f.ids[0]).get()).data().revision, 1);
  await assert.rejects(session.run({ ...request, command: { ...request.command, at: new Timestamp(1700000000, 123457000) } }),
    hasCode('failed-precondition'));
});

test('create rejects an existing target without updating or overwriting anything', async () => {
  const f = await fixture();
  const eventId = `event-${randomUUID()}`;
  const eventRef = db.collection('coordinatorTestEvents').doc(eventId);
  await eventRef.create({ retained: true });
  const request = await f.request('createEvent', {
    itemId: f.items[0], eventId, at: new Timestamp(1700000000, 1_000), increment: true,
  }, [f.ids[0]]);
  await assert.rejects(session.run(request), hasCode('failed-precondition'));
  assert.deepEqual((await eventRef.get()).data(), { retained: true });
  assert.equal((await f.itemRef(f.items[0]).get()).data().count, 0);
  assert.equal((await f.familyRevision(f.ids[0]).get()).data().revision, 0);
  assert.equal((await opRef('test-create-event-v1', request.idempotencyKey).get()).exists, false);
  assert.equal((await receiptRef('test-create-event-v1', request.idempotencyKey).get()).exists, false);
});

test('update requires an existing target and preserves other fields', async () => {
  const f = await fixture();
  const operation = Object.freeze({
    scope: 'test-update-check', allowNoFamilies: false,
    readResources: ['item'], writeResources: ['item'],
    parse: (data) => data, authorize: async () => {},
    prepare: async (_read, command) => {
      const old = await _read.get('item', command.itemId);
      return {
        writes: [{ kind: 'update', resource: 'item', id: command.itemId, value: { count: 7, 'literal.dot': 42 } }],
        businessOutcome: { itemId: command.itemId, count: 7 },
        replayKind: 'none',
        affectedFamilies: [old.familyId],
      };
    },
    scopeOf: (_resource, before, after) => {
      assert.equal(after.familyId, before.familyId);
      assert.equal(after['literal.dot'], 42);
      return { global: false, families: [before.familyId] };
    },
  });
  const coordinator = bindCoordinator(db, {
    resources: { item: 'coordinatorTestItems' }, globalResources: [], operations: { test: operation },
  });
  const expected = await coordinator.getRevisions([f.ids[0]]);
  const context = { authenticatedUid: 'test-admin' };
  const request = { kind: 'test', command: { itemId: f.items[0] }, idempotencyKey: randomUUID(), expected };
  await coordinator.run(context, request);
  const data = (await f.itemRef(f.items[0]).get()).data();
  assert.equal(data.count, 7);
  assert.equal(data.itemId, f.items[0]);
  assert.equal(data['literal.dot'], 42);
  assert.equal(data.literal, undefined);
  const missing = { ...request, command: { itemId: `missing-${randomUUID()}` }, idempotencyKey: randomUUID() };
  missing.expected = await coordinator.getRevisions([f.ids[0]]);
  await assert.rejects(coordinator.run(context, missing), hasCode('failed-precondition'));
  assert.equal((await f.familyRevision(f.ids[0]).get()).data().revision, 1);
  assert.equal((await opRef('test-update-check', missing.idempotencyKey).get()).exists, false);
});

test('commit failure rolls back combined create and update and both idempotency records', async () => {
  const f = await fixture();
  const eventId = `event-${randomUUID()}`;
  const request = await f.request('createEvent', {
    itemId: f.items[0], eventId, at: new Timestamp(1700000000, 1_000), increment: true,
  }, [f.ids[0]]);
  await receiptRef('test-create-event-v1', request.idempotencyKey).create({ collision: true });
  await assert.rejects(session.run(request), (error) => error.code === 6 || error.code === 'already-exists');
  assert.equal((await db.collection('coordinatorTestEvents').doc(eventId).get()).exists, false);
  assert.equal((await f.itemRef(f.items[0]).get()).data().count, 0);
  assert.equal((await f.familyRevision(f.ids[0]).get()).data().revision, 0);
  assert.equal((await opRef('test-create-event-v1', request.idempotencyKey).get()).exists, false);
  assert.deepEqual((await receiptRef('test-create-event-v1', request.idempotencyKey).get()).data(), { collision: true });
});

test('rejects unsupported, manipulated and sub-microsecond timestamps without writes', async () => {
  const f = await fixture();
  const eventId = `event-${randomUUID()}`;
  const request = await f.request('createEvent', {
    itemId: f.items[0], eventId, at: new Timestamp(1700000000, 0), increment: false,
  }, [f.ids[0]]);
  const modified = new Timestamp(1700000000, 0);
  modified._nanoseconds = 1_000_000_000;
  const extra = new Timestamp(1700000000, 0);
  extra.extra = true;
  const accessor = new Timestamp(1700000000, 0);
  Object.defineProperty(accessor, '_nanoseconds', { enumerable: true, get() { throw new Error('must not execute'); } });
  for (const value of [
    new Timestamp(1700000000, 123456789), modified, extra, accessor,
    { _seconds: 1700000000, _nanoseconds: 0 }, new Date(), new GeoPoint(1, 2),
  ]) await assert.rejects(session.run({ ...request, command: { ...request.command, at: value } }), hasCode('invalid-argument'));
  assert.equal((await db.collection('coordinatorTestEvents').doc(eventId).get()).exists, false);
  assert.equal((await f.familyRevision(f.ids[0]).get()).data().revision, 0);
});

test('typed canonical fingerprint distinguishes a timestamp from a lookalike map', async () => {
  const f = await fixture();
  const eventId = `event-${randomUUID()}`;
  await db.collection('coordinatorTestEvents').doc(eventId).create({
    at: new Timestamp(1700000000, 123456000),
  });
  let prepares = 0;
  const operation = Object.freeze({
    scope: 'test-timestamp-fingerprint', allowNoFamilies: false,
    readResources: ['item', 'event'], writeResources: ['item'],
    parse: (value) => value, authorize: async () => {},
    prepare: async (read, command) => {
      prepares += 1;
      const event = await read.get('event', eventId);
      assert.ok(event.at instanceof Timestamp);
      assert.equal(event.at.seconds, 1700000000);
      assert.equal(event.at.nanoseconds, 123456000);
      const old = await read.get('item', command.itemId);
      return {
        writes: [{ kind: 'update', resource: 'item', id: command.itemId, value: { count: old.count + 1 } }],
        businessOutcome: { itemId: command.itemId, updatedCount: 1 },
        replayKind: 'none',
        affectedFamilies: [old.familyId],
      };
    },
    scopeOf: (_resource, before) => ({ global: false, families: [before.familyId] }),
  });
  const coordinator = bindCoordinator(db, {
    resources: { item: 'coordinatorTestItems', event: 'coordinatorTestEvents' },
    globalResources: [], operations: { test: operation },
  });
  const request = {
    kind: 'test', idempotencyKey: randomUUID(), expected: await coordinator.getRevisions([f.ids[0]]),
    command: { itemId: f.items[0], at: new Timestamp(1700000000, 123456000) },
  };
  const context = { authenticatedUid: 'test-admin' };
  const first = await coordinator.run(context, request);
  const same = { ...request, command: { at: new Timestamp(1700000000, 123456000), itemId: f.items[0] } };
  const replaySame = await coordinator.run(context, same);
  assert.equal(replaySame.created, false);
  assert.equal(replaySame.replayKind, 'receipt');
  assert.equal(replaySame.operationId, first.operationId);
  assert.deepEqual(replaySame.revisions, first.revisions);
  const imitation = { ...request, command: { itemId: f.items[0], at: { _seconds: 1700000000, _nanoseconds: 123456000 } } };
  await assert.rejects(coordinator.run(context, imitation), hasCode('failed-precondition'));
  for (const value of [1.5, Infinity, undefined, new Date(), new GeoPoint(1, 2)]) {
    await assert.rejects(coordinator.run(context, { ...request, command: { ...request.command, at: value } }),
      hasCode('invalid-argument'));
  }
  assert.equal(prepares, 1);
  assert.equal((await f.familyRevision(f.ids[0]).get()).data().revision, 1);
});

test('concurrent creates of the same target commit only one operation', async () => {
  const f = await fixture();
  const eventId = `event-${randomUUID()}`;
  const request = await f.request('createEvent', {
    itemId: f.items[0], eventId, at: new Timestamp(1700000000, 1000), increment: true,
  }, [f.ids[0]]);
  const results = await Promise.allSettled([
    session.run(request),
    session.run({ ...request, idempotencyKey: randomUUID() }),
  ]);
  assert.equal(results.filter((result) => result.status === 'fulfilled').length, 1);
  const rejected = results.find((result) => result.status === 'rejected');
  assert.ok(['failed-precondition', 6, 'already-exists', 'aborted'].includes(rejected.reason.code));
  assert.equal((await f.itemRef(f.items[0]).get()).data().count, 1);
  assert.equal((await f.familyRevision(f.ids[0]).get()).data().revision, 1);
  assert.equal((await db.collection('coordinatorTestEvents').doc(eventId).get()).exists, true);
});

test('transfer requires both real families, not a caller-substituted scope', async () => {
  const f = await fixture();
  const command = { itemId: f.items[0], destinationFamilyId: f.ids[1] };
  const wrong = await f.request('transfer', command, [f.ids[1], f.ids[2]]);
  await assert.rejects(session.run(wrong), hasCode('failed-precondition'));
  assert.equal((await f.itemRef(f.items[0]).get()).data().familyId, f.ids[0]);
  const request = await f.request('transfer', command, f.ids.slice(0, 2));
  await session.run(request);
  assert.equal((await f.itemRef(f.items[0]).get()).data().familyId, f.ids[1]);
  assert.equal((await f.familyRevision(f.ids[0]).get()).data().revision, 1);
  assert.equal((await f.familyRevision(f.ids[1]).get()).data().revision, 1);
  assert.equal((await f.familyRevision(f.ids[2]).get()).data().revision, 0);
});

test('global changes advance global revision and stale family writes fail', async () => {
  const f = await fixture();
  const family = await f.request('increment', { itemIds: [f.items[0]] }, [f.ids[0]]);
  const global = await f.request('globalChange', { value: 7 }, []);
  await session.run(global);
  assert.equal((await globalRef.get()).data().revision, 2);
  assert.equal((await settings.get()).data().value, 7);
  await assert.rejects(session.run(family), hasCode('aborted'));
  assert.equal((await f.itemRef(f.items[0]).get()).data().count, 0);
  family.expected = await session.revisions([f.ids[0]]);
  await session.run(family);
  assert.equal((await globalRef.get()).data().revision, 2);
});

test('concurrent family and global writes never commit using the wrong global revision', async () => {
  const f = await fixture();
  const family = await f.request('increment', { itemIds: [f.items[0]] }, [f.ids[0]]);
  const global = await f.request('globalChange', { value: 4 }, []);
  const results = await Promise.allSettled([session.run(family), session.run(global)]);
  assert.equal(results[1].status, 'fulfilled');
  if (results[0].status === 'rejected') {
    assert.equal(results[0].reason.code, 'aborted');
    assert.equal((await f.itemRef(f.items[0]).get()).data().count, 0);
  } else {
    assert.equal(results[0].value.revisions.globalRevision, 1);
    assert.equal((await f.itemRef(f.items[0]).get()).data().count, 1);
  }
  assert.equal((await globalRef.get()).data().revision, 2);
});

test('concurrent writers retry stale revisions without losing increments', async () => {
  const f = await fixture();
  const base = await f.request('increment', { itemIds: [f.items[0]] }, [f.ids[0]]);
  async function write() {
    const request = { ...base, idempotencyKey: randomUUID() };
    for (let i = 0; i < 10; i += 1) {
      try { return await session.run(request); } catch (error) {
        if (error.code !== 'aborted') throw error;
        request.expected = await session.revisions([f.ids[0]]);
      }
    }
    throw new Error('Retry limit exceeded.');
  }
  await Promise.all([write(), write()]);
  assert.equal((await f.itemRef(f.items[0]).get()).data().count, 2);
  assert.equal((await f.familyRevision(f.ids[0]).get()).data().revision, 2);
});

test('concurrent idempotent retries produce one commit', async () => {
  const f = await fixture();
  const request = await f.request('increment', { itemIds: [f.items[0]] }, [f.ids[0]]);
  const results = await Promise.all([session.run(request), session.run(request)]);
  assert.deepEqual(results.map((result) => result.created).sort(), [false, true]);
  assert.equal((await f.itemRef(f.items[0]).get()).data().count, 1);
  assert.equal((await f.familyRevision(f.ids[0]).get()).data().revision, 1);
});

test('replay checks current authorization even after revisions and resource change', async () => {
  const f = await fixture();
  const request = await f.request('increment', { itemIds: [f.items[0]] }, [f.ids[0]]);
  const first = await session.run(request);
  await session.run(await f.request('increment', { itemIds: [f.items[0]] }, [f.ids[0]]));
  await session.run(await f.request('globalChange', { value: 10 }, []));
  await authRef.update({ enabled: false });
  await assert.rejects(session.run(request), hasCode('permission-denied'));
  await authRef.update({ enabled: true });
  const replayAuth = await session.run(request);
  assert.equal(replayAuth.created, false);
  assert.equal(replayAuth.replayKind, 'receipt');
  assert.equal(replayAuth.operationId, first.operationId);
  assert.deepEqual(replayAuth.revisions, first.revisions);
  assert.equal((await f.itemRef(f.items[0]).get()).data().count, 2);
  assert.equal((await f.familyRevision(f.ids[0]).get()).data().revision, 2);
});

test('identity comes from simulated server context and incompatible reuses fail', async () => {
  const f = await fixture();
  const request = await f.request('increment', { itemIds: [f.items[0]] }, [f.ids[0]]);
  await assert.rejects(session.run({ ...request, actorId: 'other-admin' }), hasCode('invalid-argument'));
  await session.run(request);
  await assert.rejects(otherSession.run(request), hasCode('failed-precondition'));
  await assert.rejects(session.run({ ...request, command: { itemIds: [f.items[1]] } }), hasCode('failed-precondition'));
  await assert.rejects(session.run({ ...request, expected: await session.revisions([f.ids[1]]) }), hasCode('failed-precondition'));
});

test('new writes also require current authorization', async () => {
  const f = await fixture();
  const request = await f.request('increment', { itemIds: [f.items[0]] }, [f.ids[0]]);
  await authRef.update({ enabled: false });
  await assert.rejects(session.run(request), hasCode('permission-denied'));
  await authRef.delete();
  await assert.rejects(session.run(request), hasCode('permission-denied'));
  assert.equal((await f.itemRef(f.items[0]).get()).data().count, 0);
  assert.equal((await opRef('test-increment-v1', request.idempotencyKey).get()).exists, false);
});

test('invalid input and arbitrary write plans fail before a commit', async () => {
  const f = await fixture();
  const request = await f.request('increment', { itemIds: [f.items[0]] }, [f.ids[0]]);
  const values = [f.items[0]];
  Object.defineProperty(values, '0', { enumerable: true, get() { throw new Error('must not execute'); } });
  for (const invalid of [
    { ...request, kind: 'unknown' },
    { ...request, plan: { writes: [] } },
    { ...request, command: { itemIds: values } },
    { ...request, command: { itemIds: [f.items[0]], plan: [] } },
    { ...request, expected: { ...request.expected, globalRevision: -1 } },
    { ...request, expected: { ...request.expected, globalRevision: Number.MAX_SAFE_INTEGER + 1 } },
  ]) await assert.rejects(session.run(invalid), hasCode('invalid-argument'));
  assert.throws(() => session.run(request, () => {}), hasCode('invalid-argument'));
  assert.equal((await f.itemRef(f.items[0]).get()).data().count, 0);
});

test('adapter receives only a restricted read port and replay never prepares', async () => {
  const f = await fixture();
  let prepares = 0;
  const operation = Object.freeze({
    scope: 'test-port-and-replay', allowNoFamilies: false,
    readResources: Object.freeze(['item']), writeResources: Object.freeze(['item']),
    parse: (data) => data,
    authorize: async (read) => {
      assert.deepEqual(Object.keys(read).sort(), ['get', 'query']);
      assert.equal(read.set, undefined);
      assert.equal(read.update, undefined);
      assert.equal(read.create, undefined);
      assert.equal(read.delete, undefined);
      assert.equal(read.transaction, undefined);
      assert.equal(read.firestore, undefined);
    },
    prepare: async (read, command) => {
      prepares += 1;
      const old = await read.get('item', command.itemId);
      return {
        writes: [{ kind: 'update', resource: 'item', id: command.itemId, value: { ...old, count: old.count + 1 } }],
        businessOutcome: { itemId: command.itemId, updatedCount: 1 },
        replayKind: 'none',
        affectedFamilies: [old.familyId],
      };
    },
    scopeOf: (_resource, before) => ({ global: false, families: [before.familyId] }),
  });
  const coordinator = bindCoordinator(db, {
    resources: { item: 'coordinatorTestItems' }, globalResources: [], operations: { test: operation },
  });
  const request = {
    kind: 'test', command: { itemId: f.items[0] }, idempotencyKey: randomUUID(),
    expected: await coordinator.getRevisions([f.ids[0]]),
  };
  const context = { authenticatedUid: 'test-admin' };
  const first = await coordinator.run(context, request);
  const replay18 = await coordinator.run(context, request);
  assert.equal(replay18.created, false);
  assert.equal(replay18.replayKind, 'receipt');
  assert.equal(replay18.operationId, first.operationId);
  assert.deepEqual(replay18.revisions, first.revisions);
  assert.equal(prepares, 1);
});

test('binding snapshots the operation registry and its resource policies', async () => {
  const f = await fixture();
  const resources = { item: 'coordinatorTestItems' };
  const writable = ['item'];
  const operation = {
    scope: 'test-fixed-registry', allowNoFamilies: false,
    readResources: ['item'], writeResources: writable,
    parse: (data) => data, authorize: async () => {},
    prepare: async (read, command) => {
      const old = await read.get('item', command.itemId);
      return {
        writes: [{ kind: 'update', resource: 'item', id: command.itemId, value: { ...old, count: old.count + 1 } }],
        businessOutcome: { itemId: command.itemId, updatedCount: 1 },
        replayKind: 'none',
        affectedFamilies: [old.familyId],
      };
    },
    scopeOf: (_resource, before) => ({ global: false, families: [before.familyId] }),
  };
  const operations = { test: operation };
  const coordinator = bindCoordinator(db, { resources, globalResources: [], operations });
  resources.item = 'coordinatorTestAuthorizations';
  writable.length = 0;
  operations.test = { ...operation, prepare: async () => { throw new Error('registry changed'); } };
  const request = {
    kind: 'test', command: { itemId: f.items[0] }, idempotencyKey: randomUUID(),
    expected: await coordinator.getRevisions([f.ids[0]]),
  };
  await coordinator.run({ authenticatedUid: 'test-admin' }, request);
  assert.equal((await f.itemRef(f.items[0]).get()).data().count, 1);
});

test('empty family scope is rejected unless contract explicitly permits global operation', async () => {
  const f = await fixture();
  const operation = Object.freeze({
    scope: 'test-no-empty', allowNoFamilies: false,
    readResources: ['globalData'], writeResources: ['globalData'],
    parse: (data) => data, authorize: async () => {},
    prepare: async () => ({
      writes: [{ kind: 'update', resource: 'globalData', id: 'settings', value: { schemaVersion: 1, value: 3 } }],
      businessOutcome: { value: 3 },
      replayKind: 'none',
      affectedFamilies: [],
    }),
    scopeOf: () => ({ global: true, families: [] }),
  });
  const coordinator = bindCoordinator(db, {
    resources: { globalData: 'coordinatorTestGlobalData' }, globalResources: ['globalData'],
    operations: { denied: operation },
  });
  const request = { kind: 'denied', command: {}, idempotencyKey: randomUUID(), expected: await coordinator.getRevisions([]) };
  await assert.rejects(coordinator.run({ authenticatedUid: 'test-admin' }, request), hasCode('failed-precondition'));
  assert.equal((await settings.get()).data().value, 0);
  assert.equal((await globalRef.get()).data().revision, 1);
  const allowed = await f.request('globalChange', { value: 9 }, []);
  await session.run(allowed);
  assert.equal((await settings.get()).data().value, 9);
});

test('core rejects an adapter plan outside its registered write resources', async () => {
  const f = await fixture();
  const operation = Object.freeze({
    scope: 'test-invalid-plan',
    allowNoFamilies: false,
    readResources: Object.freeze(['item']),
    writeResources: Object.freeze(['item']),
    parse: () => ({}),
    authorize: async () => {},
    prepare: async () => ({ writes: [{ kind: 'update', resource: 'authorization', id: 'test-admin', value: { enabled: true } }] }),
    scopeOf: () => ({ global: false, families: [] }),
  });
  const coordinator = bindCoordinator(db, Object.freeze({
    resources: Object.freeze({ item: 'coordinatorTestItems', authorization: 'coordinatorTestAuthorizations' }),
    globalResources: Object.freeze([]),
    operations: Object.freeze({ invalid: operation }),
  }));
  const key = randomUUID();
  await assert.rejects(coordinator.run({ authenticatedUid: 'test-admin' }, {
    kind: 'invalid', command: {}, idempotencyKey: key, expected: await coordinator.getRevisions([]),
  }), hasCode('failed-precondition'));
  assert.deepEqual((await authRef.get()).data(), { schemaVersion: 1, enabled: true });
  assert.equal((await opRef('test-invalid-plan', key).get()).exists, false);
  assert.equal((await f.familyRevision(f.ids[0]).get()).data().revision, 0);
});

test('core denies an adapter read outside its registered read resources', async () => {
  const f = await fixture();
  const operation = Object.freeze({
    scope: 'test-invalid-read',
    allowNoFamilies: false,
    readResources: Object.freeze(['item']),
    writeResources: Object.freeze(['item']),
    parse: () => ({}),
    authorize: async () => {},
    prepare: async (read) => {
      await read.get('authorization', 'test-admin');
      throw new Error('unreachable');
    },
    scopeOf: () => ({ global: false, families: [] }),
  });
  const coordinator = bindCoordinator(db, Object.freeze({
    resources: Object.freeze({ item: 'coordinatorTestItems', authorization: 'coordinatorTestAuthorizations' }),
    globalResources: Object.freeze([]),
    operations: Object.freeze({ invalid: operation }),
  }));
  const request = { kind: 'invalid', command: {}, idempotencyKey: randomUUID(), expected: await coordinator.getRevisions([]) };
  await assert.rejects(coordinator.run({ authenticatedUid: 'test-admin' }, request), hasCode('failed-precondition'));
  assert.equal((await f.itemRef(f.items[0]).get()).data().count, 0);
});

test('missing or inconsistent coordination and relationships fail closed', async () => {
  const f = await fixture();
  const request = await f.request('increment', { itemIds: [f.items[0]] }, [f.ids[0]]);
  await globalRef.delete();
  await assert.rejects(session.run(request), hasCode('failed-precondition'));
  await globalRef.set({ schemaVersion: 1, revision: 1, status: 'unknown' });
  await assert.rejects(session.run(request), hasCode('failed-precondition'));
  await globalRef.set({ schemaVersion: 1, revision: 1, status: 'active' });
  await f.familyRevision(f.ids[0]).delete();
  await assert.rejects(session.run(request), hasCode('failed-precondition'));
  assert.equal((await f.familyRevision(f.ids[0]).get()).exists, false);
  await f.familyRevision(f.ids[0]).set({ schemaVersion: 1, familyId: f.ids[0], revision: 0 });
  await db.collection('coordinatorTestFamilies').doc(f.ids[0]).delete();
  await assert.rejects(session.run(request), hasCode('failed-precondition'));
  assert.equal((await f.itemRef(f.items[0]).get()).data().count, 0);
});

test('replay rejects corruption of operation, receipt and coordinator revisions', async () => {
  const f = await fixture();
  const request = await f.request('increment', { itemIds: [f.items[0]] }, [f.ids[0]]);
  await session.run(request);
  const ref = opRef('test-increment-v1', request.idempotencyKey);
  const original = (await ref.get()).data();
  for (const change of [{ hashVersion: 3 }, { scope: 'bad' }, { fingerprint: 'bad' }, { unexpected: true }]) {
    await ref.set({ ...original, ...change });
    await assert.rejects(session.run(request), hasCode('failed-precondition'));
  }
  await ref.set(original);
  const receipt = receiptRef('test-increment-v1', request.idempotencyKey);
  const proof = (await receipt.get()).data();
  await receipt.delete();
  await assert.rejects(session.run(request), hasCode('failed-precondition'));
  await receipt.set({ ...proof, fingerprint: 'bad' });
  await assert.rejects(session.run(request), hasCode('failed-precondition'));
  await receipt.set(proof);
  await f.familyRevision(f.ids[0]).update({ revision: 0 });
  await assert.rejects(session.run(request), hasCode('failed-precondition'));
});

test('failed commit leaves all documents and revisions unchanged', async () => {
  const f = await fixture();
  const request = await f.request('increment', { itemIds: f.items.slice(0, 2) }, f.ids.slice(0, 2));
  await receiptRef('test-increment-v1', request.idempotencyKey).set({ collision: true });
  await assert.rejects(session.run(request), (error) => error.code === 6 || error.code === 'already-exists');
  for (let i = 0; i < 2; i += 1) {
    assert.equal((await f.itemRef(f.items[i]).get()).data().count, 0);
    assert.equal((await f.familyRevision(f.ids[i]).get()).data().revision, 0);
  }
  assert.equal((await opRef('test-increment-v1', request.idempotencyKey).get()).exists, false);
});

test('global commit failure does not increment the global revision', async () => {
  const f = await fixture();
  const request = await f.request('globalChange', { value: 3 }, []);
  await receiptRef('test-global-v1', request.idempotencyKey).set({ collision: true });
  await assert.rejects(session.run(request), (error) => error.code === 6 || error.code === 'already-exists');
  assert.equal((await globalRef.get()).data().revision, 1);
  assert.equal((await settings.get()).data().value, 0);
  assert.equal((await opRef('test-global-v1', request.idempotencyKey).get()).exists, false);
});

test('revision exhaustion fails without partial changes', async () => {
  const f = await fixture();
  await f.familyRevision(f.ids[0]).update({ revision: Number.MAX_SAFE_INTEGER });
  const request = await f.request('increment', { itemIds: [f.items[0]] }, [f.ids[0]]);
  await assert.rejects(session.run(request), hasCode('resource-exhausted'));
  assert.equal((await f.itemRef(f.items[0]).get()).data().count, 0);
  assert.equal((await opRef('test-increment-v1', request.idempotencyKey).get()).exists, false);
});

test('test composition refuses other environments', async () => {
  const previous = process.env.FIRESTORE_EMULATOR_HOST;
  try {
    process.env.FIRESTORE_EMULATOR_HOST = 'elsewhere:8080';
    assert.throws(() => session.revisions([]), hasCode('failed-precondition'));
  } finally { process.env.FIRESTORE_EMULATOR_HOST = previous; }
});

test('queryAndUpdate reads items by family within the transaction', async () => {
  const f = await fixture();
  const familyId = f.ids[0];
  const request = await f.request('queryAndUpdate', { familyId }, [familyId]);

  takeTransactionTraces();

  const result = await session.run(request);
  const traces = takeTransactionTraces();

  assert.equal(result.created, true);
  assert.equal(result.replayKind, 'none');

  // Verificar que al menos una transacción ejecutó una lectura de consulta.
  assert.ok(
    traces.some((events) => events.includes('get-query')),
    'Expected Transaction.get(query) to be used.'
  );

  const itemDoc = await f.itemRef(f.items[0]).get();
  assert.equal(itemDoc.data().count, 1);

  const stateDoc = await db.collection('familyLedgerStates').doc(familyId).get();
  assert.equal(stateDoc.exists, true);
  assert.equal(stateDoc.data().revision, 1);

  const revDoc = await f.familyRevision(familyId).get();
  assert.equal(revDoc.data().revision, 1);
});

test('queryAndUpdate creates a new item when none exist for the family', async () => {
  const f = await fixture();
  const newFamilyId = `family-${randomUUID()}`;
  await db.collection('coordinatorTestFamilies').doc(newFamilyId).set({ schemaVersion: 1, familyId: newFamilyId });
  await f.familyRevision(newFamilyId).set({ schemaVersion: 1, familyId: newFamilyId, revision: 0 });
  const request = await f.request('queryAndUpdate', { familyId: newFamilyId }, [newFamilyId]);
  const result = await session.run(request);
  assert.equal(result.created, true);
  assert.equal(result.businessOutcome.itemsFound, 0);
  const newItem = await db.collection('coordinatorTestItems').doc(`new-${newFamilyId}`).get();
  assert.equal(newItem.exists, true);
  assert.equal(newItem.data().count, 1);
  const stateDoc = await db.collection('familyLedgerStates').doc(newFamilyId).get();
  assert.equal(stateDoc.data().revision, 1);
});

test('familyLedgerStates and familyWriteRevisions increment exactly once per operation', async () => {
  const f = await fixture();
  const familyId = f.ids[0];
  const request1 = await f.request('queryAndUpdate', { familyId }, [familyId]);
  await session.run(request1);
  const request2 = await f.request('queryAndUpdate', { familyId }, [familyId]);
  const result2 = await session.run(request2);
  assert.equal(result2.created, true);
  const stateDoc = await db.collection('familyLedgerStates').doc(familyId).get();
  assert.equal(stateDoc.data().revision, 2);
  const revDoc = await f.familyRevision(familyId).get();
  assert.equal(revDoc.data().revision, 2);
});

test('replay by receipt does not increment revisions', async () => {
  const f = await fixture();
  const familyId = f.ids[0];
  const idempotencyKey = 'replay-test-key-1';
  const request1 = { kind: 'queryAndUpdate', command: { familyId }, idempotencyKey, expected: await session.revisions([familyId]) };
  const result1 = await session.run(request1);
  assert.equal(result1.created, true);
  const request2 = { kind: 'queryAndUpdate', command: { familyId }, idempotencyKey, expected: await session.revisions([familyId]) };
  const result2 = await session.run(request2);
  assert.equal(result2.created, false);
  assert.equal(result2.replayKind, 'receipt');
  const stateDoc = await db.collection('familyLedgerStates').doc(familyId).get();
  assert.equal(stateDoc.data().revision, 1);
  const revDoc = await f.familyRevision(familyId).get();
  assert.equal(revDoc.data().revision, 1);
});

test('truncated query rejects without any writes', async () => {
  const f = await fixture();
  const familyId = f.ids[0];
  // Crear 6 items para la familia (el límite de la consulta es 5)
  const batch = db.batch();
  for (let i = 0; i < 6; i += 1) {
    batch.create(db.collection('coordinatorTestItems').doc(), {
      schemaVersion: 1, itemId: `trunc-${i}`, familyId, count: i,
    });
  }
  await batch.commit();
  const request = await f.request('queryAndUpdate', { familyId }, [familyId]);
  await assert.rejects(session.run(request), hasCode('failed-precondition'));
  // No se debió escribir nada
  const stateDoc = await db.collection('familyLedgerStates').doc(familyId).get();
  assert.equal(stateDoc.exists, false);
  const revDoc = await f.familyRevision(familyId).get();
  assert.equal(revDoc.data().revision, 0);
});

test('two concurrent operations on different families both succeed', async () => {
  const f = await fixture();
  const request1 = await f.request('queryAndUpdate', { familyId: f.ids[0] }, [f.ids[0]]);
  const request2 = await f.request('queryAndUpdate', { familyId: f.ids[1] }, [f.ids[1]]);
  const [result1, result2] = await Promise.all([
    session.run(request1),
    session.run(request2),
  ]);
  assert.equal(result1.created, true);
  assert.equal(result2.created, true);
  assert.equal((await f.familyRevision(f.ids[0]).get()).data().revision, 1);
  assert.equal((await f.familyRevision(f.ids[1]).get()).data().revision, 1);
});

test.after(async () => {
  await closeTestCoordinator();
  await deleteApp(app);
});
