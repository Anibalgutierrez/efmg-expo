import assert from 'node:assert/strict';
import Module, { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';

const require = createRequire(new URL('../functions/package.json', import.meta.url));
const ts = require('typescript');
const firestore = require('firebase-admin/firestore');
const { HttpsError } = require('firebase-functions/v2/https');
const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
let currentDb;
let configuredStart = '2026-01';
const ledgerState = {
  loadAndValidateFamilyLedger: async () => ({
    charges: [], paidAmounts: new Map(), paymentsById: new Map(),
    chargesById: new Map(), familyLedgerStateSnapshot: { exists: false },
  }),
  calculateFamilyCreditFromLedger: () => ({ payments: [] }),
  incrementFamilyLedgerRevision: () => 1,
};
const cache = new Map();
function load(name) {
  if (cache.has(name)) return cache.get(name);
  const filename = resolve(root, 'functions/src/treasury', `${name}.ts`);
  const module = new Module(filename);
  module.filename = filename;
  module.paths = Module._nodeModulePaths(dirname(filename));
  const originalRequire = module.require.bind(module);
  module.require = (request) => {
    if (request === 'firebase-admin/firestore') return { ...firestore, getFirestore: () => currentDb };
    if (request === 'firebase-functions/v2/https') return { HttpsError, onCall: (handler) => ({ run: handler }) };
    if (request === 'firebase-functions/v2/scheduler') return { onSchedule: (_options, handler) => handler };
    if (request === './config') return { treasuryStartPeriod: { value: () => configuredStart } };
    if (request === './ledger-state') return ledgerState;
    if (request === './family-summary') return { summarizeFamilyLedgerAfter: () => ({}) };
    if (request.startsWith('./')) return load(request.slice(2));
    return originalRequire(request);
  };
  module._compile(ts.transpileModule(readFileSync(filename, 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText, filename);
  cache.set(name, module.exports);
  return module.exports;
}

const { createFamilyChargeForPeriod, createFamilyCharge } = load('ledger');
const { runMonthlyChargeScheduler, generateMonthlyFamilyCharges } = load('monthly-charges');
const at = (date) => firestore.Timestamp.fromDate(new Date(`${date}T03:00:00Z`));

function fakeFirestore() {
  const writes = [];
  const collection = (name) => ({
    doc: (id) => ({ name, id }),
    where: () => ({ name, query: true }),
  });
  const transaction = {
    async get(ref) {
      if (ref.name === 'charges') return { exists: false };
      if (ref.name === 'families') return { exists: true, data: () => ({
        status: 'active', createdAt: at('2027-01-01'),
      }) };
      if (ref.name === 'feeSchedules') return { exists: true, id: ref.id, data: () => ({
        currency: 'ARS', effectiveFrom: at('2027-01-01'),
        oneStudentAmountCents: 100, twoStudentsAmountCents: 200,
        threeStudentsAmountCents: 300, additionalStudentAmountCents: 100,
      }) };
      if (ref.name === 'administrativeStudents') return { docs: [{
        id: 'student', data: () => ({
          familyId: 'family', status: 'active', enrollmentDate: at('2027-02-01'),
        }),
      }] };
      throw new Error(`Unexpected read: ${ref.name}`);
    },
    create(ref, data) { writes.push({ ref, data }); },
    update() { throw new Error('Unexpected update'); },
  };
  return {
    writes,
    collection,
    async runTransaction(fn) { return fn(transaction); },
  };
}

test('real writer refuses historical periods before accessing Firestore even with an early configuration', async () => {
  const db = { collection() { throw new Error('Firestore must not be accessed'); } };
  for (const period of ['2026-01', '2027-02']) {
    await assert.rejects(createFamilyChargeForPeriod(db, 'family', period, 'admin', '2026-01', 'schedule'),
      (error) => error.code === 'failed-precondition' && /before 2027-03/.test(error.message));
  }
});

test('real writer blocks eligible periods without coverage before Firestore access', async () => {
  const db = fakeFirestore();
  db.collection = () => { throw new Error('Firestore must not be accessed'); };
  for (const [period, skipIneligible] of [['2027-03', false], ['2027-04', true]]) {
    await assert.rejects(createFamilyChargeForPeriod(db, 'family', period, 'admin', '2026-01', 'schedule', skipIneligible),
      (error) => error.code === 'failed-precondition' && /historical coverage can be verified/.test(error.message));
  }
  assert.equal(db.writes.length, 0);
  await assert.rejects(createFamilyChargeForPeriod(db, 'family', '2027-03', 'admin', '2027-04', 'schedule'),
    /configured start period/);
});

test('manual callable blocks March without verified coverage before Firestore access', async () => {
  const RealDate = globalThis.Date;
  class MarchDate extends RealDate {
    constructor(...args) { super(...(args.length ? args : ['2027-03-01T12:00:00Z'])); }
  }
  currentDb = { collection() { throw new Error('Firestore must not be accessed'); } };
  configuredStart = '2027-03';
  globalThis.Date = MarchDate;
  try {
    await assert.rejects(createFamilyCharge.run({
      auth: { uid: 'admin', token: { admin: true } },
      data: { familyId: 'family', period: '2027-03', feeScheduleId: 'schedule' },
    }), (error) => error.code === 'failed-precondition' && /historical coverage can be verified/.test(error.message));
  } finally {
    globalThis.Date = RealDate;
  }
});

test('manual callable cannot bypass writer barrier with an earlier configured start', async () => {
  const RealDate = globalThis.Date;
  class MarchDate extends RealDate {
    constructor(...args) { super(...(args.length ? args : ['2027-02-01T12:00:00Z'])); }
  }
  currentDb = { collection() { throw new Error('Firestore must not be accessed'); } };
  configuredStart = '2026-01';
  globalThis.Date = MarchDate;
  try {
    await assert.rejects(createFamilyCharge.run({
      auth: { uid: 'admin', token: { admin: true } },
      data: { familyId: 'family', period: '2027-02', feeScheduleId: 'schedule' },
    }), (error) => error.code === 'failed-precondition' && /before 2027-03/.test(error.message));
  } finally {
    globalThis.Date = RealDate;
  }
});

test('scheduler rejects an earlier configured start before acquiring a lease', async () => {
  const db = { collection() { throw new Error('Firestore must not be accessed'); } };
  await assert.rejects(runMonthlyChargeScheduler(db, '2026-01', new Date('2027-03-05T12:00:00Z')),
    /before 2027-03/);
});

test('scheduler entry points block without verified coverage before acquiring a lease', async () => {
  const db = { collection() { throw new Error('Firestore must not be accessed'); } };
  currentDb = db;
  configuredStart = '2027-03';
  for (const run of [
    () => runMonthlyChargeScheduler(db, '2027-03', new Date('2027-03-05T12:00:00Z')),
    () => generateMonthlyFamilyCharges(),
  ]) {
    await assert.rejects(run(), (error) => error.code === 'failed-precondition'
      && /historical coverage can be verified/.test(error.message));
  }
});
