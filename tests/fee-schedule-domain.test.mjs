import assert from 'node:assert/strict';
import Module from 'node:module';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';

const require = createRequire(new URL('../functions/package.json', import.meta.url));
const typescript = require('typescript');
const repositoryRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const domainPath = resolve(repositoryRoot, 'functions/src/treasury/fee-schedule-domain.ts');
const domainModule = new Module(domainPath);
domainModule.filename = domainPath;
domainModule.paths = Module._nodeModulePaths(dirname(domainPath));
const monthlyPath = resolve(repositoryRoot, 'functions/src/treasury/monthly-charges-domain.ts');
const monthlyModule = new Module(monthlyPath);
monthlyModule.filename = monthlyPath;
monthlyModule.paths = Module._nodeModulePaths(dirname(monthlyPath));
monthlyModule._compile(typescript.transpileModule(readFileSync(monthlyPath, 'utf8'), {
  compilerOptions: { module: typescript.ModuleKind.CommonJS, target: typescript.ScriptTarget.ES2022 },
}).outputText, monthlyPath);
const originalRequire = domainModule.require.bind(domainModule);
domainModule.require = (request) => request === './monthly-charges-domain'
  ? monthlyModule.exports : originalRequire(request);
domainModule._compile(
  typescript.transpileModule(readFileSync(domainPath, 'utf8'), {
    compilerOptions: {
      module: typescript.ModuleKind.CommonJS,
      target: typescript.ScriptTarget.ES2022,
    },
  }).outputText,
  domainPath,
);
const { calculateFamilyChargeAmount: calculateForPeriod, isValidFeePeriod } = domainModule.exports;
const calculateFamilyChargeAmount = (subtotal, discount) => calculateForPeriod(subtotal, discount, '2027-03');

test('legacy calculation requires an allowed period for charges but not waivers', () => {
  assert.throws(() => calculateForPeriod(100, { type: 'none' }, '2027-02'), /before 2027-03/);
  assert.throws(() => calculateForPeriod(100, { type: 'none' }), /valid charge period/);
  assert.equal(calculateForPeriod(100, { type: 'none' }, '2027-03').kind, 'charge');
  assert.equal(calculateForPeriod(100, { type: 'full_waiver', reason: 'approved' }, '2027-02').kind, 'full_waiver');
});

test('validates fee periods using YYYY-MM', () => {
  assert.equal(isValidFeePeriod('2027-03'), true);
  for (const period of ['2027-00', '2027-13', '27-03', '2027-3', '2027-03-01']) {
    assert.equal(isValidFeePeriod(period), false);
  }
});

test('calculates fixed discounts in integer cents and rejects an empty charge', () => {
  assert.deepEqual(
    calculateFamilyChargeAmount(100_000, { type: 'fixed', amountCents: 25_000 }),
    {
      kind: 'charge',
      subtotalCents: 100_000,
      discountCents: 25_000,
      amountCents: 75_000,
    },
  );
  for (const amountCents of [100_000, 100_001]) {
    assert.throws(
      () => calculateFamilyChargeAmount(100_000, { type: 'fixed', amountCents }),
      /must be less than the family subtotal/,
    );
  }
});

test('calculates percentage discounts in basis points with half-up cent rounding', () => {
  assert.equal(
    calculateFamilyChargeAmount(100_000, {
      type: 'percentage',
      percentBasisPoints: 9_999,
    }).discountCents,
    99_990,
  );
  assert.deepEqual(
    calculateFamilyChargeAmount(10_005, {
      type: 'percentage',
      percentBasisPoints: 1_000,
    }),
    {
      kind: 'charge',
      subtotalCents: 10_005,
      discountCents: 1_001,
      amountCents: 9_004,
    },
  );
  assert.equal(
    calculateFamilyChargeAmount(1, {
      type: 'percentage',
      percentBasisPoints: 4_999,
    }).discountCents,
    0,
  );
});

test('requires a separate full waiver instead of a zero-value charge', () => {
  assert.deepEqual(
    calculateFamilyChargeAmount(50_000, {
      type: 'full_waiver',
      reason: 'Colaboración en obras',
    }),
    {
      kind: 'full_waiver',
      subtotalCents: 50_000,
      discountCents: 50_000,
    },
  );
  assert.throws(
    () => calculateFamilyChargeAmount(1, {
      type: 'percentage',
      percentBasisPoints: 9_999,
    }),
    /must be less than the family subtotal/,
  );
  assert.throws(
    () => calculateFamilyChargeAmount(10_000, {
      type: 'percentage',
      percentBasisPoints: 10_000,
    }),
    /between 1 and 9999 basis points/,
  );
  assert.throws(
    () => calculateFamilyChargeAmount(50_000, {
      type: 'full_waiver',
      reason: '  ',
    }),
    /requires a reason/,
  );
});

test('rejects unsafe, zero, negative and invalid discount amounts', () => {
  for (const subtotalCents of [0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
    assert.throws(
      () => calculateFamilyChargeAmount(subtotalCents, { type: 'none' }),
      /positive safe integer/,
    );
  }
  for (const amountCents of [0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
    assert.throws(
      () => calculateFamilyChargeAmount(100, { type: 'fixed', amountCents }),
      /positive safe integers/,
    );
  }
  for (const percentBasisPoints of [0, -1, 10_000, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
    assert.throws(
      () => calculateFamilyChargeAmount(100_000, {
        type: 'percentage',
        percentBasisPoints,
      }),
      /between 1 and 9999 basis points/,
    );
  }
});
