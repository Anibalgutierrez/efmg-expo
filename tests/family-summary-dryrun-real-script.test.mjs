import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { test } from 'node:test';

const projectId = 'demo-efmg-treasury';
const emulatorHost = process.env.FIRESTORE_EMULATOR_HOST;
const skip = emulatorHost ? false : 'FIRESTORE_EMULATOR_HOST is not set';
const require = createRequire(new URL('../functions/package.json', import.meta.url));
const script = await import('../scripts/family-summary-dryrun-real.mjs');

const GOOD = ['--project', 'futbolguemes', '--i-understand-read-only'];

test('rejects missing flags, wrong project, APPLY and unknown arguments', () => {
  const bad = [
    [],
    ['--project', 'futbolguemes'],
    ['--i-understand-read-only'],
    ['--project', 'demo-efmg-treasury', '--i-understand-read-only'],
    ['--project', 'other', '--i-understand-read-only'],
    [...GOOD, '--mode', 'apply'],
    [...GOOD, '--mode=apply'],
    [...GOOD, '--apply'],
    [...GOOD, '--mode', 'APPLY'],
    [...GOOD, '--confirm', 'APPLY_FAMILY_SUMMARY_BACKFILL'],
    [...GOOD, '--mode', 'something-else'],
    [...GOOD, '--unknown'],
    [...GOOD, '--out'],
  ];
  for (const argv of bad) {
    assert.throws(() => script.parseArgs(argv), script.UsageError, JSON.stringify(argv));
  }
  assert.deepEqual(script.parseArgs([...GOOD, '--mode', 'dry-run', '--max-families', '5']).maxFamilies, 5);
});

test('refuses to save the report inside the repository', () => {
  const repoRoot = path.resolve(import.meta.dirname, '..');
  assert.throws(() => script.resolveOutputDir(repoRoot), script.UsageError);
  assert.throws(() => script.resolveOutputDir(path.join(repoRoot, 'reports')), script.UsageError);
  assert.ok(!script.resolveOutputDir(undefined).startsWith(repoRoot + path.sep));
});

test('real mode refuses to run when an emulator host is configured, before touching Firestore', async () => {
  await assert.rejects(
    script.run(GOOD, { env: { FIRESTORE_EMULATOR_HOST: '127.0.0.1:8080' } }),
    script.UsageError,
  );
  await assert.rejects(script.run(['--project', 'futbolguemes'], { env: {} }), script.UsageError);
});

async function emulatorDb() {
  assert.notEqual(projectId, 'futbolguemes');
  const response = await fetch(
    `http://${emulatorHost}/emulator/v1/projects/${projectId}/databases/(default)/documents`,
    { method: 'DELETE' },
  );
  assert.equal(response.status, 200);
  const { getApps, initializeApp } = require('firebase-admin/app');
  const { Timestamp, getFirestore } = require('firebase-admin/firestore');
  if (getApps().length === 0) initializeApp({ projectId });
  const db = getFirestore();
  const at = Timestamp.fromDate(new Date('2026-03-01T03:00:00.000Z'));
  await db.collection('families').doc('fam-1').set({ id: 'fam-1', status: 'active', createdAt: at, createdBy: 't' });
  await db.collection('families').doc('fam-2').set({ id: 'fam-2', status: 'active', createdAt: at, createdBy: 't' });
  await db.collection('charges').doc('c-1').set({
    id: 'c-1', familyId: 'fam-1', period: '2026-03', status: 'open', amountCents: 8_000,
    currency: 'ARS', dueAt: at, createdAt: at, createdBy: 't',
  });
  return db;
}

async function snapshotAll(db) {
  const result = {};
  for (const name of ['families', 'charges', 'familyLedgerStates', 'payments', 'paymentAllocations']) {
    for (const doc of (await db.collection(name).get()).docs) result[`${name}/${doc.id}`] = doc.updateTime.toMillis();
  }
  return result;
}

test('reads work end to end and nothing is written', { skip }, async () => {
  const db = await emulatorDb();
  const before = await snapshotAll(db);
  const out = fs.mkdtempSync(path.join(os.tmpdir(), 'efmg-dryrun-'));
  try {
    const { file, report } = await script.run([...GOOD, '--out', out, '--page-size', '1'], {
      createDb: () => db,
    });
    assert.equal(path.dirname(file), out);
    const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert.equal(saved.mode, 'dry-run');
    assert.equal(saved.project, 'futbolguemes');
    assert.equal(report.dryRun, true);
    assert.equal(report.totalFamilies, 2);
    assert.equal(report.counts.missing_state, 2);
    assert.equal(report.aggregateExpected.debtCents, 8_000);
    assert.deepEqual(report.familiesWithoutMovements, ['fam-2']);
    assert.deepEqual(await snapshotAll(db), before);
    assert.equal((await db.collection('familyLedgerStates').doc('fam-1').get()).exists, false);
  } finally {
    fs.rmSync(out, { recursive: true, force: true });
  }
});

test('every write path of the wrapper is rejected and the data stays intact', { skip }, async () => {
  const db = await emulatorDb();
  const before = await snapshotAll(db);
  const ro = script.createReadOnlyDb(db);
  const blocked = /Blocked by read-only wrapper/;

  const doc = ro.collection('charges').doc('c-1');
  assert.equal((await doc.get()).data().amountCents, 8_000); // reads work
  for (const write of [
    () => doc.set({ amountCents: 1 }),
    () => doc.update({ amountCents: 1 }),
    () => doc.create({ amountCents: 1 }),
    () => doc.delete(),
    () => ro.collection('charges').add({ amountCents: 1 }),
    () => doc.parent,
    () => doc.firestore,
    () => ro.collection('charges').where('familyId', '==', 'fam-1').firestore,
    () => ro.batch(),
    () => ro.bulkWriter(),
    () => ro.recursiveDelete(doc),
    () => ro.doc('charges/c-1'),
    () => ro.collectionGroup('charges'),
    () => { doc.amountCents = 1; },
  ]) {
    assert.throws(write, blocked);
  }

  // Snapshots expose data only: their writable ref/query are blocked.
  const single = await doc.get();
  assert.throws(() => single.ref, blocked);
  const page = await ro.collection('charges').where('familyId', '==', 'fam-1').get();
  assert.equal(page.size, 1);
  assert.throws(() => page.docs[0].ref, blocked);
  assert.throws(() => page.query, blocked);
  assert.equal(page.docs[0].id, 'c-1');

  // Transactions are forced read-only and expose get() only.
  await ro.runTransaction(async (tx) => {
    assert.equal((await tx.get(doc)).exists, true);
    assert.equal((await tx.get(ro.collection('charges').where('familyId', '==', 'fam-1'))).size, 1);
    for (const write of [
      () => tx.set(doc, { a: 1 }),
      () => tx.create(doc, { a: 1 }),
      () => tx.update(doc, { a: 1 }),
      () => tx.delete(doc),
    ]) {
      assert.throws(write, blocked);
    }
    assert.equal(tx.getAll, undefined);
  });

  // Even a read-only request that passes writeable options cannot start a read/write transaction.
  let seenOptions;
  const spy = {
    collection: (name) => db.collection(name),
    runTransaction: (fn, options) => { seenOptions = options; return db.runTransaction(fn, options); },
  };
  await script.createReadOnlyDb(spy).runTransaction(async () => {}, { readOnly: false, maxAttempts: 9 });
  assert.deepEqual(seenOptions, { readOnly: true });

  assert.deepEqual(await snapshotAll(db), before);
});

test('the real Firestore also rejects writes inside the forced readOnly transaction', { skip }, async () => {
  const db = await emulatorDb();
  const before = await snapshotAll(db);
  await assert.rejects(
    db.runTransaction(async (tx) => { tx.update(db.collection('charges').doc('c-1'), { amountCents: 1 }); }, { readOnly: true }),
  );
  assert.deepEqual(await snapshotAll(db), before);
});
