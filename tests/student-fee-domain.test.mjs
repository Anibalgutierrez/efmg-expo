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
const domainPath = resolve(repositoryRoot, 'functions/src/treasury/student-fee-domain.ts');
const domainModule = new Module(domainPath);
domainModule.filename = domainPath;
domainModule.paths = Module._nodeModulePaths(dirname(domainPath));
const feePath = resolve(repositoryRoot, 'functions/src/treasury/fee-schedule-domain.ts');
const feeModule = new Module(feePath);
feeModule.filename = feePath;
feeModule.paths = Module._nodeModulePaths(dirname(feePath));
const monthlyPath = resolve(repositoryRoot, 'functions/src/treasury/monthly-charges-domain.ts');
const monthlyModule = new Module(monthlyPath);
monthlyModule.filename = monthlyPath;
monthlyModule.paths = Module._nodeModulePaths(dirname(monthlyPath));
monthlyModule._compile(typescript.transpileModule(readFileSync(monthlyPath, 'utf8'), {
  compilerOptions: { module: typescript.ModuleKind.CommonJS, target: typescript.ScriptTarget.ES2022 },
}).outputText, monthlyPath);
const originalFeeRequire = feeModule.require.bind(feeModule);
feeModule.require = (request) => {
  if (request === './monthly-charges-domain') return monthlyModule.exports;
  return originalFeeRequire(request);
};
feeModule._compile(typescript.transpileModule(readFileSync(feePath, 'utf8'), {
  compilerOptions: { module: typescript.ModuleKind.CommonJS, target: typescript.ScriptTarget.ES2022 },
}).outputText, feePath);
const originalDomainRequire = domainModule.require.bind(domainModule);
domainModule.require = (request) => {
  if (request === './fee-schedule-domain') return feeModule.exports;
  if (request === './monthly-charges-domain') return monthlyModule.exports;
  return originalDomainRequire(request);
};
domainModule._compile(typescript.transpileModule(readFileSync(domainPath, 'utf8'), {
  compilerOptions: { module: typescript.ModuleKind.CommonJS, target: typescript.ScriptTarget.ES2022 },
}).outputText, domainPath);

const {
  studentGeneralFeeVersionId,
  studentIndividualFeeVersionId,
  resolveStudentFeeForPeriod,
  resolveFamilyFees,
  calculateDiscountCents,
  validateDiscountAgainstSubtotal,
} = domainModule.exports;

const individualVersions = [
  {
    id: studentIndividualFeeVersionId('student-1', 1),
    studentId: 'student-1',
    effectivePeriod: '2027-03',
    revision: 1,
    amountCents: 120000,
    reason: 'initial fee',
    changedBy: 'admin-1',
    changedAt: '2027-02-01T00:00:00Z',
  },
];

const generalVersions = [
  {
    id: studentGeneralFeeVersionId('config-1', 1),
    effectivePeriod: '2027-03',
    revision: 1,
    amountCents: 80000,
    reason: 'initial general fee',
    changedBy: 'admin-1',
    changedAt: '2027-02-01T00:00:00Z',
  },
];

const emptyGeneralVersions = [];

test('resolveStudentFeeForPeriod uses individual fee when available', () => {
  const result = resolveStudentFeeForPeriod(
    'student-1',
    '2027-03',
    individualVersions,
    generalVersions,
  );

  assert.equal(result.reason, undefined);
  assert.equal(result.amountCents, 120000);
  assert.equal(result.source, 'individual');
  assert.equal(result.versionId, individualVersions[0].id);
});

test('resolveStudentFeeForPeriod uses general fee when no individual', () => {
  const result = resolveStudentFeeForPeriod(
    'student-2',
    '2027-03',
    individualVersions,
    generalVersions,
  );

  assert.equal(result.reason, undefined);
  assert.equal(result.amountCents, 80000);
  assert.equal(result.source, 'general');
  assert.equal(result.versionId, generalVersions[0].id);
});

test('resolveStudentFeeForPeriod returns missing when no fee exists', () => {
  const result = resolveStudentFeeForPeriod(
    'student-3',
    '2027-03',
    individualVersions,
    emptyGeneralVersions,
  );

  assert.equal(result.reason, 'No fee configuration found for student student-3 in period 2027-03');
});

test('resolveFamilyFees computes subtotal with mixed sources', () => {
  const { resolution, problems } = resolveFamilyFees(
    'family-a',
    '2027-03',
    ['student-1', 'student-2'],
    individualVersions,
    generalVersions,
    { type: 'none' },
  );

  assert.equal(resolution.subtotalCents, 200000);
  assert.equal(resolution.amountCents, 200000);
  assert.equal(resolution.kind, 'charge');
  assert.deepEqual(problems, []);
});

test('resolveFamilyFees reports missing student as problem', () => {
  const { resolution, problems } = resolveFamilyFees(
    'family-a',
    '2027-03',
    ['student-1', 'student-3'],
    individualVersions,
    emptyGeneralVersions,
    { type: 'none' },
  );

  assert.equal(resolution.kind, 'blocked');
  assert.equal(resolution.familyId, 'family-a');
  assert.equal(resolution.period, '2027-03');
  assert.equal(resolution.problems.length, 1);
  assert.equal(resolution.problems[0].studentId, 'student-3');
  assert.equal(problems.length, 1);
  assert.equal(problems[0].studentId, 'student-3');
});

test('calculateDiscountCents computes fixed discount', () => {
  assert.equal(calculateDiscountCents(100000, { type: 'fixed', amountCents: 25000 }), 25000);
});

test('calculateDiscountCents computes percentage discount with rounding', () => {
  assert.equal(calculateDiscountCents(100000, { type: 'percentage', percentBasisPoints: 1000 }), 10000);
  assert.equal(calculateDiscountCents(100005, { type: 'percentage', percentBasisPoints: 1000 }), 10001);
});

test('validateDiscountAgainstSubtotal rejects fixed discount >= subtotal', () => {
  assert.throws(
    () => validateDiscountAgainstSubtotal(100000, { type: 'fixed', amountCents: 100000 }),
    /must be less than/,
  );
  assert.throws(
    () => validateDiscountAgainstSubtotal(100000, { type: 'fixed', amountCents: 150000 }),
    /must be less than/,
  );
});

test('validateDiscountAgainstSubtotal accepts valid fixed discount', () => {
  assert.doesNotThrow(() => validateDiscountAgainstSubtotal(100000, { type: 'fixed', amountCents: 25000 }));
});

test('resolveFamilyFees returns full waiver separately from ordinary discount', () => {
  const waiver = {
    versionId: 'waiver-v1',
    reason: 'approved',
    responsibleId: 'admin-1',
    effectivePeriod: '2027-03',
  };

  const { resolution, problems } = resolveFamilyFees(
    'family-a',
    '2027-03',
    ['student-1', 'student-2'],
    individualVersions,
    generalVersions,
    { type: 'none' },
    waiver,
  );

  assert.equal(resolution.kind, 'full_waiver');
  assert.equal(resolution.coveredCents, 200000);
  assert.equal(resolution.waiverVersionId, 'waiver-v1');
  assert.deepEqual(problems, []);
});