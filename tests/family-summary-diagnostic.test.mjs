import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { test } from 'node:test';

const require = createRequire(new URL('../functions/package.json', import.meta.url));
const { Timestamp } = require('firebase-admin/firestore');
const { diagnoseFamilySummaryHandler } = require('./lib/treasury/family-summary-diagnostic.js');

const FAMILY = 'family-1';
const ADMIN = { auth: { uid: 'admin-1', token: { admin: true } } };
const ts = (iso) => Timestamp.fromDate(new Date(iso));
const DUE = '2026-03-01T03:00:00.000Z';

function fakeDb(collections) {
  const writes = [];
  const options = [];
  const makeSnapshot = (name, id) => {
    const data = collections[name]?.[id];
    return { id, exists: data !== undefined, data: () => data, ref: { id } };
  };
  const forbidden = (name) => () => { writes.push(name); throw new Error(`write attempted: ${name}`); };
  const transaction = {
    async get(ref) {
      if (ref.kind === 'doc') return makeSnapshot(ref.collection, ref.id);
      const docs = Object.entries(collections[ref.collection] ?? {})
        .filter(([, data]) => data[ref.field] === ref.value)
        .map(([id]) => makeSnapshot(ref.collection, id));
      return { docs };
    },
    set: forbidden('set'),
    create: forbidden('create'),
    update: forbidden('update'),
    delete: forbidden('delete'),
  };
  return {
    writes,
    options,
    collection: (collection) => ({
      doc: (id) => ({ kind: 'doc', collection, id }),
      where: (field, op, value) => ({ kind: 'query', collection, field, value }),
    }),
    runTransaction: async (fn, opts) => {
      options.push(opts);
      return fn(transaction);
    },
  };
}

function ledgerCollections(extra = {}) {
  return {
    families: { [FAMILY]: { name: 'Family' } },
    charges: {
      c1: { familyId: FAMILY, amountCents: 8_000, status: 'partially_paid', dueAt: ts(DUE) },
      c2: { familyId: FAMILY, amountCents: 5_000, status: 'open', dueAt: ts('2026-04-01T03:00:00.000Z') },
    },
    payments: { p1: { familyId: FAMILY, amountCents: 10_000, status: 'confirmed', currency: 'ARS' } },
    paymentAllocations: {
      a1: { familyId: FAMILY, paymentId: 'p1', chargeId: 'c1', amountCents: 3_000 },
    },
    ...extra,
  };
}

// Expected from the ledger above: debt 5000 + 5000, credit 10000 - 3000.
const EXPECTED = {
  debtCents: 10_000,
  creditCents: 7_000,
  openChargeCount: 2,
  nextDueAt: DUE,
};

const validState = (summaryOverrides = {}, stateOverrides = {}) => ({
  familyId: FAMILY,
  revision: 4,
  updatedAt: ts('2026-03-02T00:00:00.000Z'),
  updatedBy: 'admin-1',
  summary: {
    debtCents: 10_000,
    creditCents: 7_000,
    openChargeCount: 2,
    nextDueAt: ts(DUE),
    revision: 4,
    updatedAt: ts('2026-03-02T00:00:00.000Z'),
    ...summaryOverrides,
  },
  ...stateOverrides,
});

async function diagnose(collections, request = { ...ADMIN, data: { familyId: FAMILY } }) {
  const db = fakeDb(collections);
  const result = await diagnoseFamilySummaryHandler(request, db);
  return { result, db };
}

function snapshotOf(collections) {
  return JSON.stringify(collections, (key, value) => (value instanceof Timestamp ? value.toMillis() : value));
}

test('matching summary reports match with no differences', async () => {
  const collections = ledgerCollections({ familyLedgerStates: { [FAMILY]: validState() } });
  const { result } = await diagnose(collections);
  assert.equal(result.status, 'match');
  assert.equal(result.familyExists, true);
  assert.equal(result.stateExists, true);
  assert.equal(result.stateRevision, 4);
  assert.deepEqual(result.expected, EXPECTED);
  assert.deepEqual(result.differences, []);
  assert.equal(result.stored.revision, 4);
});

test('missing state reports missing_state with the ledger-derived expectation, not zero', async () => {
  const { result } = await diagnose(ledgerCollections());
  assert.equal(result.status, 'missing_state');
  assert.equal(result.stateExists, false);
  assert.equal(result.stateRevision, null);
  assert.deepEqual(result.expected, EXPECTED);
  assert.equal(result.stored, null);
  assert.ok(result.notes.length > 0);
});

test('missing summary reports missing_summary', async () => {
  const state = validState();
  delete state.summary;
  const { result } = await diagnose(ledgerCollections({ familyLedgerStates: { [FAMILY]: state } }));
  assert.equal(result.status, 'missing_summary');
  assert.equal(result.stateExists, true);
  assert.equal(result.stateRevision, 4);
  assert.deepEqual(result.expected, EXPECTED);
  assert.equal(result.stored, null);
});

test('different values report mismatch with every difference', async () => {
  const state = validState({ debtCents: 9_000, creditCents: 0, openChargeCount: 1, nextDueAt: ts('2026-04-01T03:00:00.000Z') });
  const { result } = await diagnose(ledgerCollections({ familyLedgerStates: { [FAMILY]: state } }));
  assert.equal(result.status, 'mismatch');
  assert.deepEqual(result.differences.map((item) => item.field).sort(), [
    'creditCents', 'debtCents', 'nextDueAt', 'openChargeCount',
  ]);
  const debt = result.differences.find((item) => item.field === 'debtCents');
  assert.deepEqual(debt, { field: 'debtCents', expected: 10_000, stored: 9_000 });
});

test('invalid stored summaries report invalid_summary', async () => {
  const cases = {
    'missing field': (state) => { delete state.summary.creditCents; },
    'wrong type': (state) => { state.summary.debtCents = '10000'; },
    'negative value': (state) => { state.summary.creditCents = -1; },
    'non integer': (state) => { state.summary.debtCents = 1.5; },
    'bad nextDueAt': (state) => { state.summary.nextDueAt = '2026-03-01'; },
    'missing updatedAt': (state) => { delete state.summary.updatedAt; },
    'stale revision': (state) => { state.summary.revision = 3; },
    'future revision': (state) => { state.summary.revision = 5; },
    'not a map': (state) => { state.summary = 'oops'; },
    'count without debt': (state) => { state.summary.debtCents = 0; },
    'count without due date': (state) => { state.summary.nextDueAt = null; },
  };
  for (const [label, mutate] of Object.entries(cases)) {
    const state = validState();
    mutate(state);
    const { result } = await diagnose(ledgerCollections({ familyLedgerStates: { [FAMILY]: state } }));
    assert.equal(result.status, 'invalid_summary', label);
    assert.equal(result.stored, null, label);
    assert.ok(result.notes.length > 0, label);
    assert.deepEqual(result.expected, EXPECTED, label);
  }
});

test('inconsistent ledger reports ledger_invalid', async () => {
  const collections = ledgerCollections({ familyLedgerStates: { [FAMILY]: validState() } });
  collections.charges.c1.status = 'paid';
  const { result } = await diagnose(collections);
  assert.equal(result.status, 'ledger_invalid');
  assert.equal(result.expected, null);
  assert.match(result.notes.join(' '), /status does not match/);

  const overAllocated = ledgerCollections();
  overAllocated.paymentAllocations.a1.amountCents = 20_000;
  assert.equal((await diagnose(overAllocated)).result.status, 'ledger_invalid');
});

test('an invalid familyLedgerStates document is reported as ledger_invalid', async () => {
  const state = validState({}, { familyId: 'other-family' });
  const { result } = await diagnose(ledgerCollections({ familyLedgerStates: { [FAMILY]: state } }));
  assert.equal(result.status, 'ledger_invalid');
});

test('family without movements and without state is not assumed to be zero by omission', async () => {
  const { result } = await diagnose({ families: { [FAMILY]: {} } });
  assert.equal(result.status, 'missing_state');
  assert.deepEqual(result.expected, { debtCents: 0, creditCents: 0, openChargeCount: 0, nextDueAt: null });
  assert.equal(result.stateExists, false);
});

test('a missing family document is reported without failing', async () => {
  const { result } = await diagnose({});
  assert.equal(result.familyExists, false);
  assert.equal(result.status, 'missing_state');
});

test('non-admin callers are rejected before any read', async () => {
  for (const request of [
    { data: { familyId: FAMILY } },
    { auth: { uid: 'u', token: {} }, data: { familyId: FAMILY } },
    { auth: { uid: 'u', token: { admin: false } }, data: { familyId: FAMILY } },
  ]) {
    const db = fakeDb(ledgerCollections());
    await assert.rejects(
      () => diagnoseFamilySummaryHandler(request, db),
      (error) => error.code === 'permission-denied',
    );
    assert.equal(db.options.length, 0);
  }
});

test('familyId is validated', async () => {
  for (const familyId of [undefined, '', '  ', 5, 'a/b', 'x'.repeat(201)]) {
    const db = fakeDb({});
    await assert.rejects(
      () => diagnoseFamilySummaryHandler({ ...ADMIN, data: { familyId } }, db),
      (error) => error.code === 'invalid-argument',
    );
    assert.equal(db.options.length, 0);
  }
  await assert.rejects(
    () => diagnoseFamilySummaryHandler({ ...ADMIN, data: null }, fakeDb({})),
    (error) => error.code === 'invalid-argument',
  );
});

test('diagnosis runs in a readOnly transaction and never writes', async () => {
  const scenarios = [
    ledgerCollections({ familyLedgerStates: { [FAMILY]: validState() } }),
    ledgerCollections(),
    ledgerCollections({ familyLedgerStates: { [FAMILY]: validState({ debtCents: 1 }) } }),
    ledgerCollections({ familyLedgerStates: { [FAMILY]: validState({ revision: 1 }) } }),
  ];
  for (const collections of scenarios) {
    const before = snapshotOf(collections);
    const { db } = await diagnose(collections);
    assert.deepEqual(db.options, [{ readOnly: true }]);
    assert.deepEqual(db.writes, []);
    assert.equal(snapshotOf(collections), before);
  }
});

test('unexpected infrastructure errors are not disguised as ledger_invalid', async () => {
  const db = fakeDb(ledgerCollections());
  db.runTransaction = async () => { throw Object.assign(new Error('unavailable'), { code: 14 }); };
  await assert.rejects(() => diagnoseFamilySummaryHandler({ ...ADMIN, data: { familyId: FAMILY } }, db), /unavailable/);
});
