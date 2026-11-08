import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { test } from 'node:test';

const projectId = 'demo-efmg-treasury';
const emulatorHost = process.env.FIRESTORE_EMULATOR_HOST;
const require = createRequire(new URL('../functions/package.json', import.meta.url));
const skip = emulatorHost ? false : 'FIRESTORE_EMULATOR_HOST is not set';

const CONFIRM = 'APPLY_FAMILY_SUMMARY_BACKFILL';
const adminRequest = (data) => ({ auth: { uid: 'emulator-admin', token: { admin: true } }, data });
const applyRequest = (extra = {}) => adminRequest({ mode: 'apply', confirm: CONFIRM, ...extra });
const MOVEMENTS = ['charges', 'payments', 'paymentAllocations', 'paymentReversals', 'paymentAllocationReversals', 'paymentReversalStates', 'families'];

async function snapshot(db, names) {
  const result = {};
  for (const name of names) {
    for (const doc of (await db.collection(name).get()).docs) {
      result[`${name}/${doc.id}`] = doc.updateTime.toMillis();
    }
  }
  return result;
}

async function setup() {
  assert.notEqual(projectId, 'futbolguemes');
  const response = await fetch(
    `http://${emulatorHost}/emulator/v1/projects/${projectId}/databases/(default)/documents`,
    { method: 'DELETE' },
  );
  assert.equal(response.status, 200);

  const { getApps, initializeApp } = require('firebase-admin/app');
  const { FieldValue, Timestamp, getFirestore } = require('firebase-admin/firestore');
  const { recordManualPaymentHandler } = require('./lib/treasury/ledger.js');
  const backfill = require('./lib/treasury/family-summary-backfill-dryrun.js');
  if (getApps().length === 0) initializeApp({ projectId });
  const db = getFirestore();
  const at = (iso) => Timestamp.fromDate(new Date(iso));
  const states = db.collection('familyLedgerStates');

  const family = (id) => db.collection('families').doc(id).set({
    id, status: 'active', createdAt: at('2026-01-01T03:00:00.000Z'), createdBy: 'emulator-test',
  });
  const charge = (id, familyId, amountCents) => db.collection('charges').doc(id).set({
    id, familyId, period: '2026-03', status: 'open', amountCents, currency: 'ARS',
    dueAt: at('2026-03-01T00:00:00-03:00'), createdAt: at('2026-01-01T03:00:00.000Z'), createdBy: 'emulator-test',
  });
  const pay = (familyId, key, amountCents) => recordManualPaymentHandler(
    adminRequest({ familyId, idempotencyKey: key, amountCents }), db,
  );
  // A family with real operations (so state and summary exist), optionally degraded afterwards.
  const operated = async (id, mutate) => {
    await family(id);
    await charge(`c-${id}`, id, 8_000);
    await pay(id, `k-${id}`, 3_000);
    if (mutate) await mutate(states.doc(id));
  };

  await operated('fam-a-match');
  await operated('fam-b-nosummary', (ref) => ref.update({ summary: FieldValue.delete() }));
  await operated('fam-c-mismatch', (ref) => ref.update({ 'summary.debtCents': 1 }));
  await operated('fam-d-invalid', (ref) => ref.update({ 'summary.revision': 99 }));
  await family('fam-e-nostate');
  await charge('c-fam-e-nostate', 'fam-e-nostate', 4_000);
  await family('fam-f-badledger');
  await charge('c-bad', 'fam-f-badledger', -5);
  await family('fam-g-empty');
  await charge('c-orphan', 'fam-orphan', 3_000);

  return { db, states, backfill, at, FieldValue, operated };
}

const byFamily = (report) => Object.fromEntries(report.results.map((r) => [r.familyId, r]));

test('repairs only missing_summary and missing_state, leaving everything else untouched', { skip }, async () => {
  const { db, states, backfill } = await setup();
  const movementsBefore = await snapshot(db, MOVEMENTS);
  const statesBefore = await snapshot(db, ['familyLedgerStates']);
  const stateB = (await states.doc('fam-b-nosummary').get()).data();

  const report = await backfill.runFamilySummaryBackfillApply(applyRequest({ pageSize: 2 }), db);
  const results = byFamily(report);

  assert.equal(results['fam-b-nosummary'].outcome, 'repaired');
  assert.equal(results['fam-e-nostate'].outcome, 'repaired');
  assert.equal(results['fam-a-match'].reason, 'already_match');
  for (const id of ['fam-c-mismatch', 'fam-d-invalid', 'fam-f-badledger']) {
    assert.deepEqual([results[id].outcome, results[id].reason], ['skipped', 'manual_review'], id);
  }
  assert.equal(results['fam-g-empty'].reason, 'no_movements');
  assert.equal(results['fam-orphan'].reason, 'family_missing');
  assert.deepEqual(report.counts, { repaired: 2, skipped: 6, failed: 0 });

  // Existing state keeps its revision, updatedAt and updatedBy; only summary is added.
  const afterB = (await states.doc('fam-b-nosummary').get()).data();
  assert.equal(afterB.revision, stateB.revision);
  assert.deepEqual(afterB.updatedAt, stateB.updatedAt);
  assert.equal(afterB.updatedBy, stateB.updatedBy);
  assert.equal(afterB.summary.revision, stateB.revision);
  assert.equal(afterB.summary.debtCents, 5_000);

  // Missing state is initialized at revision 0 (the ledger's existing meaning of "no state").
  const afterE = (await states.doc('fam-e-nostate').get()).data();
  assert.equal(afterE.revision, 0);
  assert.equal(afterE.summary.revision, 0);
  assert.equal(afterE.summary.debtCents, 4_000);
  assert.equal(afterE.updatedBy, 'family-summary-backfill:emulator-admin');

  // Nothing else was written: no movement changed, no other state changed, no state created for the rest.
  assert.deepEqual(await snapshot(db, MOVEMENTS), movementsBefore);
  const statesAfter = await snapshot(db, ['familyLedgerStates']);
  const changed = Object.keys(statesAfter).filter((k) => statesAfter[k] !== statesBefore[k]).sort();
  assert.deepEqual(changed, ['familyLedgerStates/fam-b-nosummary', 'familyLedgerStates/fam-e-nostate']);
  assert.equal((await states.doc('fam-g-empty').get()).exists, false);
  assert.equal((await states.doc('fam-orphan').get()).exists, false);
  assert.equal((await states.doc('fam-f-badledger').get()).exists, false);
  assert.equal((await states.doc('fam-c-mismatch').get()).data().summary.debtCents, 1);
  assert.equal((await states.doc('fam-d-invalid').get()).data().summary.revision, 99);

  // Repaired families now diagnose as match.
  const dry = await backfill.runFamilySummaryBackfillDryRun(adminRequest({}), db);
  const status = Object.fromEntries([...dry.differences, ...dry.familiesWithErrors].map((e) => [e.familyId, e.status]));
  assert.equal(status['fam-b-nosummary'], undefined);
  assert.equal(status['fam-e-nostate'], undefined);
  assert.equal(dry.counts.match, 3);
  assert.equal(dry.counts.missing_summary, 0);
});

test('is idempotent: a second apply writes nothing', { skip }, async () => {
  const { db, backfill } = await setup();
  await backfill.runFamilySummaryBackfillApply(applyRequest(), db);
  const before = await snapshot(db, ['familyLedgerStates', ...MOVEMENTS]);
  const second = await backfill.runFamilySummaryBackfillApply(applyRequest(), db);
  assert.equal(second.counts.repaired, 0);
  assert.equal(second.counts.failed, 0);
  assert.deepEqual(await snapshot(db, ['familyLedgerStates', ...MOVEMENTS]), before);
});

test('a repaired state keeps working with normal ledger operations', { skip }, async () => {
  const { db, states, backfill } = await setup();
  await backfill.runFamilySummaryBackfillApply(applyRequest(), db);
  const { recordManualPaymentHandler } = require('./lib/treasury/ledger.js');
  await recordManualPaymentHandler(
    adminRequest({ familyId: 'fam-e-nostate', idempotencyKey: 'after-backfill', amountCents: 1_000 }), db,
  );
  const state = (await states.doc('fam-e-nostate').get()).data();
  assert.equal(state.revision, 1);
  assert.equal(state.summary.revision, 1);
  assert.equal(state.summary.debtCents, 3_000);
});

test('an error on one family aborts only that family and does not stop the others; rerun resumes', { skip }, async () => {
  const { db, states, backfill } = await setup();
  // Fails after the write was issued but before commit; nothing may persist for that family.
  const failing = new Proxy(db, {
    get(target, prop) {
      if (prop === 'runTransaction') {
        return (fn, options) => target.runTransaction(async (tx) => {
          const writes = [];
          const wrapped = {
            get: (...args) => tx.get(...args),
            create: (ref, data) => { writes.push(ref.path); return tx.create(ref, data); },
            update: (ref, ...rest) => { writes.push(ref.path); return tx.update(ref, ...rest); },
          };
          const result = await fn(wrapped);
          if (writes.includes('familyLedgerStates/fam-b-nosummary')) throw new Error('simulated failure before commit');
          return result;
        }, options);
      }
      const value = target[prop];
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });

  const first = await backfill.runFamilySummaryBackfillApply(applyRequest(), failing);
  const results = byFamily(first);
  assert.equal(results['fam-b-nosummary'].outcome, 'failed');
  assert.match(results['fam-b-nosummary'].detail, /simulated failure/);
  assert.equal(results['fam-e-nostate'].outcome, 'repaired');
  assert.equal((await states.doc('fam-b-nosummary').get()).data().summary, undefined);

  // Resume from the persisted per-family results: skip everything up to the last good id.
  const resumed = await backfill.runFamilySummaryBackfillApply(
    applyRequest({ resumeAfterFamilyId: 'fam-a-match' }), db,
  );
  assert.equal(resumed.resumedAfterFamilyId, 'fam-a-match');
  assert.ok(!resumed.results.some((r) => r.familyId === 'fam-a-match'));
  assert.equal(byFamily(resumed)['fam-b-nosummary'].outcome, 'repaired');
  assert.equal(byFamily(resumed)['fam-e-nostate'].reason, 'already_match');
  assert.equal((await states.doc('fam-b-nosummary').get()).data().summary.debtCents, 5_000);

  const beyond = await backfill.runFamilySummaryBackfillApply(applyRequest({ resumeAfterFamilyId: 'zzz' }), db);
  assert.deepEqual(beyond.results, []);
  assert.equal(beyond.lastProcessedFamilyId, null);
});

test('does not overwrite a state that changed between diagnosis and repair', { skip }, async () => {
  const { db, states, backfill, FieldValue } = await setup();
  let injected = false;
  const racing = new Proxy(db, {
    get(target, prop) {
      if (prop === 'runTransaction') {
        return (fn, options) => target.runTransaction(async (tx) => fn({
          get: async (ref, ...rest) => {
            if (!injected && ref.path === 'familyLedgerStates/fam-b-nosummary') {
              injected = true;
              await states.doc('fam-b-nosummary').update({
                summary: { debtCents: 5_000, creditCents: 0, openChargeCount: 1, nextDueAt: null, revision: 1, updatedAt: FieldValue.serverTimestamp() },
              });
            }
            return tx.get(ref, ...rest);
          },
          create: (...args) => tx.create(...args),
          update: (...args) => tx.update(...args),
        }), options);
      }
      const value = target[prop];
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
  const report = await backfill.runFamilySummaryBackfillApply(applyRequest(), racing);
  const result = byFamily(report)['fam-b-nosummary'];
  assert.deepEqual([result.outcome, result.reason], ['skipped', 'state_changed']);
  assert.equal((await states.doc('fam-b-nosummary').get()).data().summary.nextDueAt, null);
});

test('apply requires admin, explicit mode and confirmation; dry-run never applies', { skip }, async () => {
  const { db, backfill } = await setup();
  const before = await snapshot(db, ['familyLedgerStates', ...MOVEMENTS]);
  let touched = 0;
  const spyDb = new Proxy({}, { get() { touched += 1; throw new Error('db touched'); } });
  for (const request of [
    { data: { mode: 'apply', confirm: CONFIRM } },
    { auth: { uid: 'u', token: { admin: false } }, data: { mode: 'apply', confirm: CONFIRM } },
  ]) {
    await assert.rejects(backfill.runFamilySummaryBackfillApply(request, spyDb), { code: 'permission-denied' });
  }
  assert.equal(touched, 0);

  for (const data of [undefined, {}, { mode: 'dry-run' }, { mode: 'apply' }, { mode: 'apply', confirm: 'yes' }, { mode: 'APPLY', confirm: CONFIRM }, { confirm: CONFIRM }]) {
    await assert.rejects(
      backfill.runFamilySummaryBackfillApply(adminRequest(data), spyDb),
      { code: 'invalid-argument' },
      JSON.stringify(data),
    );
  }
  assert.equal(touched, 0);

  await assert.rejects(
    backfill.runFamilySummaryBackfillDryRun(applyRequest(), db),
    { code: 'invalid-argument' },
  );
  const dry = await backfill.runFamilySummaryBackfillDryRun(adminRequest({ mode: 'dry-run' }), db);
  assert.equal(dry.dryRun, true);
  assert.deepEqual(await snapshot(db, ['familyLedgerStates', ...MOVEMENTS]), before);
});
