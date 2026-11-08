import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { before, test } from 'node:test';

const projectId = 'demo-efmg-treasury';
const emulatorHost = process.env.FIRESTORE_EMULATOR_HOST;
const require = createRequire(new URL('../functions/package.json', import.meta.url));
const skip = emulatorHost ? false : 'FIRESTORE_EMULATOR_HOST is not set';

const adminRequest = (data) => ({ auth: { uid: 'emulator-admin', token: { admin: true } }, data });
const COLLECTIONS = [
  'families',
  'familyLedgerStates',
  'charges',
  'payments',
  'paymentAllocations',
  'paymentReversals',
  'paymentAllocationReversals',
  'paymentReversalStates',
];

let ctx;

async function snapshotAll(db) {
  const result = {};
  for (const name of COLLECTIONS) {
    const snap = await db.collection(name).get();
    for (const doc of snap.docs) result[`${name}/${doc.id}`] = doc.updateTime.toMillis();
  }
  return result;
}

before(async () => {
  if (skip) return;
  assert.notEqual(projectId, 'futbolguemes');
  // Emulator-only endpoint: guarantees exact counts on an otherwise empty database.
  const response = await fetch(
    `http://${emulatorHost}/emulator/v1/projects/${projectId}/databases/(default)/documents`,
    { method: 'DELETE' },
  );
  assert.equal(response.status, 200);

  const { getApps, initializeApp } = require('firebase-admin/app');
  const { FieldValue, Timestamp, getFirestore } = require('firebase-admin/firestore');
  const { recordManualPaymentHandler } = require('./lib/treasury/ledger.js');
  const { runFamilySummaryBackfillDryRun } = require('./lib/treasury/family-summary-backfill-dryrun.js');
  if (getApps().length === 0) initializeApp({ projectId });
  const db = getFirestore();
  const at = (iso) => Timestamp.fromDate(new Date(iso));

  const family = (id, extra = {}) => db.collection('families').doc(id).set({
    id,
    status: 'active',
    createdAt: at('2026-01-01T03:00:00.000Z'),
    createdBy: 'emulator-test',
    ...extra,
  });
  const charge = (id, familyId, amountCents, dueIso = '2026-03-01T00:00:00-03:00') => db.collection('charges').doc(id).set({
    id,
    familyId,
    period: dueIso.slice(0, 7),
    status: 'open',
    amountCents,
    currency: 'ARS',
    dueAt: at(dueIso),
    createdAt: at('2026-01-01T03:00:00.000Z'),
    createdBy: 'emulator-test',
  });
  const pay = (familyId, key, amountCents) => recordManualPaymentHandler(
    adminRequest({ familyId, idempotencyKey: key, amountCents }),
    db,
  );

  // match: charge 8000 with partial payment 5000 (debt 3000)
  await family('fam-match');
  await charge('c-match', 'fam-match', 8_000);
  await pay('fam-match', 'k-match', 5_000);

  // missing_state: ledger charge written without any state document
  await family('fam-nostate');
  await charge('c-nostate', 'fam-nostate', 4_000, '2026-02-01T00:00:00-03:00');

  // missing_summary
  await family('fam-nosummary');
  await charge('c-nosummary', 'fam-nosummary', 8_000);
  await pay('fam-nosummary', 'k-nosummary', 1_000);
  await db.collection('familyLedgerStates').doc('fam-nosummary').update({ summary: FieldValue.delete() });

  // mismatch
  await family('fam-mismatch');
  await charge('c-mismatch', 'fam-mismatch', 8_000);
  await pay('fam-mismatch', 'k-mismatch', 2_000);
  await db.collection('familyLedgerStates').doc('fam-mismatch').update({ 'summary.debtCents': 1 });

  // invalid_summary: revision inconsistent with the state
  await family('fam-invalid');
  await charge('c-invalid', 'fam-invalid', 8_000);
  await pay('fam-invalid', 'k-invalid', 2_000);
  await db.collection('familyLedgerStates').doc('fam-invalid').update({ 'summary.revision': 99 });

  // ledger_invalid: negative amount
  await family('fam-badledger');
  await charge('c-bad', 'fam-badledger', -5);

  // archived without movements, and active without movements
  await family('fam-archived', { status: 'archived', archivedAt: at('2026-02-01T03:00:00.000Z') });
  await family('fam-empty');

  // orphan ledger document (no family doc) and an unattributable one
  await charge('c-orphan', 'fam-orphan', 3_000);
  await db.collection('charges').doc('c-nofamily').set({ amountCents: 1 });

  ctx = { db, runFamilySummaryBackfillDryRun };
});

test('classifies every family and reports aggregates without writing', { skip }, async () => {
  const { db, runFamilySummaryBackfillDryRun } = ctx;
  const before = await snapshotAll(db);

  // pageSize 2 forces several pages per collection
  const report = await runFamilySummaryBackfillDryRun(adminRequest({ pageSize: 2 }), db);

  assert.equal(report.dryRun, true);
  assert.equal(report.truncated, false);
  assert.equal(report.totalFamilies, 9);
  assert.deepEqual(report.counts, {
    match: 1,
    missing_state: 4, // fam-nostate, fam-archived, fam-empty, fam-orphan
    missing_summary: 1,
    mismatch: 1,
    invalid_summary: 1,
    ledger_invalid: 1,
  });
  assert.deepEqual(report.archivedFamilies, ['fam-archived']);
  assert.deepEqual([...report.familiesWithoutMovements].sort(), ['fam-archived', 'fam-empty']);
  assert.deepEqual(report.orphanFamilies, ['fam-orphan']);
  assert.deepEqual(report.unattributableDocuments, { charges: 1 });
  assert.deepEqual(report.familiesWithErrors.map((e) => e.familyId).sort(), ['fam-badledger', 'fam-invalid']);
  assert.deepEqual(report.differences.map((e) => e.familyId), ['fam-mismatch']);
  assert.deepEqual(report.differences[0].differences, [{ field: 'debtCents', expected: 6_000, stored: 1 }]);
  assert.deepEqual(report.readErrors, []);
  assert.ok(report.warnings.length >= 2);

  // match 3000 + nostate 4000 + nosummary 7000 + mismatch 6000 + invalid 6000 + orphan 3000
  assert.deepEqual(report.aggregateExpected, { debtCents: 29_000, creditCents: 0, familiesIncluded: 8 });
  assert.ok(report.durationMs >= 0);
  assert.ok(Date.parse(report.finishedAt) >= Date.parse(report.startedAt));

  const serialized = JSON.stringify(report);
  assert.ok(!/phone|telefono|email/i.test(serialized));

  assert.deepEqual(await snapshotAll(db), before, 'dry run must not write, create or touch any document');
});

test('a missing state is not reported as zero', { skip }, async () => {
  const { db, runFamilySummaryBackfillDryRun } = ctx;
  const report = await runFamilySummaryBackfillDryRun(adminRequest({}), db);
  assert.equal(report.counts.missing_state, 4);
  assert.equal((await db.collection('familyLedgerStates').doc('fam-nostate').get()).exists, false);
});

test('reports unreadable families without aborting the run', { skip }, async () => {
  const { db, runFamilySummaryBackfillDryRun } = ctx;
  const failing = new Proxy(db, {
    get(target, prop) {
      if (prop === 'runTransaction') {
        return (fn, options) => target.runTransaction(async (tx) => {
          const originalGet = tx.get.bind(tx);
          return fn({
            get: (ref) => {
              if (ref.path === 'families/fam-empty') return Promise.reject(new Error('simulated read failure'));
              return originalGet(ref);
            },
          });
        }, options);
      }
      const value = target[prop];
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
  const report = await runFamilySummaryBackfillDryRun(adminRequest({ pageSize: 3 }), failing);
  assert.deepEqual(report.readErrors, [{ familyId: 'fam-empty', message: 'simulated read failure' }]);
  assert.equal(report.totalFamilies, 8);
  assert.ok(report.warnings.some((w) => w.includes('could not be read')));
});

test('truncates explicitly when maxFamilies is exceeded', { skip }, async () => {
  const { db, runFamilySummaryBackfillDryRun } = ctx;
  const report = await runFamilySummaryBackfillDryRun(adminRequest({ maxFamilies: 3 }), db);
  assert.equal(report.truncated, true);
  assert.equal(report.totalFamilies, 3);
  assert.ok(report.warnings.some((w) => w.includes('incomplete')));
});

test('requires admin before reading and validates options', { skip }, async () => {
  const { runFamilySummaryBackfillDryRun } = ctx;
  let reads = 0;
  const spyDb = new Proxy({}, { get() { reads += 1; throw new Error('db touched'); } });
  for (const request of [
    { data: {} },
    { auth: { uid: 'u', token: {} }, data: {} },
    { auth: { uid: 'u', token: { admin: false } }, data: {} },
  ]) {
    await assert.rejects(runFamilySummaryBackfillDryRun(request, spyDb), { code: 'permission-denied' });
  }
  assert.equal(reads, 0);
  for (const data of [{ pageSize: 0 }, { pageSize: 'x' }, { maxFamilies: 1.5 }, { pageSize: 10_000 }]) {
    await assert.rejects(runFamilySummaryBackfillDryRun(adminRequest(data), ctx.db), { code: 'invalid-argument' });
  }
});
