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
  resolveStudentTariffForPeriod,
  resolveFamilyTariffSubtotal,
  calculateDiscountCents,
  validateDiscountAgainstSubtotal,
} = domainModule.exports;

const generalTariff = (overrides = {}) => ({
  id: 'general-v1',
  effectivePeriod: '2027-03',
  revision: 1,
  amountCents: 10000,
  currency: 'ARS',
  reason: 'unit test',
  changedBy: 'admin-test',
  changedAt: '2027-02-01T00:00:00Z',
  ...overrides,
});

const categoryTariff = (overrides = {}) => ({
  id: 'category-a-v1',
  categoryId: 'category-a',
  effectivePeriod: '2027-03',
  revision: 1,
  amountCents: 20000,
  currency: 'ARS',
  reason: 'unit test',
  changedBy: 'admin-test',
  changedAt: '2027-02-01T00:00:00Z',
  ...overrides,
});

const individualTariff = (studentId, overrides = {}) => ({
  id: `${studentId}-individual-v1`,
  studentId,
  effectivePeriod: '2027-03',
  revision: 1,
  amountCents: 30000,
  currency: 'ARS',
  reason: 'unit test',
  changedBy: 'admin-test',
  changedAt: '2027-02-01T00:00:00Z',
  ...overrides,
});

const billableStudent = (studentId, categoryId = 'category-a') => ({ studentId, categoryId });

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

test('student tariff resolution gives individual rate precedence over category and general', () => {
  const resolved = resolveStudentTariffForPeriod(
    billableStudent('student-1'),
    '2027-03',
    [individualTariff('student-1')],
    [categoryTariff()],
    [generalTariff()],
  );

  assert.deepEqual(resolved, {
    studentId: 'student-1',
    categoryId: 'category-a',
    amountCents: 30000,
    currency: 'ARS',
    source: 'individual',
    versionId: 'student-1-individual-v1',
    effectivePeriod: '2027-03',
    revision: 1,
  });
});

test('student tariff resolution gives category rate precedence over general rate', () => {
  const resolved = resolveStudentTariffForPeriod(
    billableStudent('student-1'),
    '2027-03',
    [],
    [categoryTariff()],
    [generalTariff()],
  );

  assert.equal(resolved.source, 'category');
  assert.equal(resolved.versionId, 'category-a-v1');
  assert.equal(resolved.amountCents, 20000);
});

test('student tariff resolution falls back to the general rate', () => {
  const resolved = resolveStudentTariffForPeriod(
    billableStudent('student-1'),
    '2027-03',
    [],
    [],
    [generalTariff()],
  );

  assert.equal(resolved.source, 'general');
  assert.equal(resolved.versionId, 'general-v1');
  assert.equal(resolved.amountCents, 10000);
});

test('family tariff subtotal blocks when any supplied billable student has no applicable rate', () => {
  const resolved = resolveFamilyTariffSubtotal(
    'family-a',
    '2027-03',
    [billableStudent('student-1'), billableStudent('student-2', 'category-missing')],
    [],
    [categoryTariff()],
    [generalTariff({ effectivePeriod: '2027-04' })],
  );

  assert.equal(resolved.kind, 'blocked');
  assert.equal(Object.hasOwn(resolved, 'subtotalCents'), false);
  assert.equal(Object.hasOwn(resolved, 'studentTariffs'), false);
  assert.equal(resolved.problems.length, 1);
  assert.equal(resolved.problems[0].studentId, 'student-2');
  assert.equal(resolved.problems[0].categoryId, 'category-missing');
});

test('future individual and category versions are not applied before their effective period', () => {
  const resolved = resolveStudentTariffForPeriod(
    billableStudent('student-1'),
    '2027-03',
    [individualTariff('student-1', { effectivePeriod: '2027-04', revision: 2 })],
    [categoryTariff({ effectivePeriod: '2027-05', revision: 2 })],
    [generalTariff({ effectivePeriod: '2027-02' })],
  );

  assert.equal(resolved.source, 'general');
  assert.equal(resolved.effectivePeriod, '2027-02');
  assert.equal(resolved.versionId, 'general-v1');
});

test('future-only versions leave the student without an applicable rate', () => {
  const resolved = resolveStudentTariffForPeriod(
    billableStudent('student-1'),
    '2027-03',
    [individualTariff('student-1', { effectivePeriod: '2027-04' })],
    [categoryTariff({ effectivePeriod: '2027-05' })],
    [generalTariff({ effectivePeriod: '2027-06' })],
  );

  assert.equal('reason' in resolved, true);
});

test('family subtotal includes only the billable students supplied to the domain', () => {
  const resolved = resolveFamilyTariffSubtotal(
    'family-a',
    '2027-03',
    [billableStudent('student-1')],
    [individualTariff('student-1'), individualTariff('student-not-billable')],
    [],
    [generalTariff()],
  );

  assert.equal(resolved.kind, 'resolved');
  assert.equal(resolved.subtotalCents, 30000);
  assert.deepEqual(resolved.studentTariffs.map((fee) => fee.studentId), ['student-1']);
  assert.equal(resolved.currency, 'ARS');
});

test('family tariff subtotal accepts an empty billable-student list as zero subtotal', () => {
  const resolved = resolveFamilyTariffSubtotal(
    'family-a', '2027-03', [], [], [], [],
  );

  assert.deepEqual(resolved, {
    kind: 'resolved',
    familyId: 'family-a',
    period: '2027-03',
    currency: 'ARS',
    studentTariffs: [],
    subtotalCents: 0,
  });
});

test('student tariff resolution rejects unsupported currency and invalid amounts', () => {
  assert.throws(
    () => resolveStudentTariffForPeriod(
      billableStudent('student-1'), '2027-03', [], [], [generalTariff({ currency: 'USD' })],
    ),
    /Student tariff version is invalid/,
  );
  assert.throws(
    () => resolveStudentTariffForPeriod(
      billableStudent('student-1'), '2027-03', [], [], [generalTariff({ amountCents: 0 })],
    ),
    /Student tariff version is invalid/,
  );
});

test('student tariff resolution rejects invalid periods and duplicate billable students', () => {
  assert.throws(
    () => resolveStudentTariffForPeriod(billableStudent('student-1'), '2027-13', [], [], []),
    /valid student, category, and fee period/,
  );
  assert.throws(
    () => resolveFamilyTariffSubtotal(
      'family-a', '2027-03',
      [billableStudent('student-1'), billableStudent('student-1')],
      [], [], [generalTariff()],
    ),
    /Duplicate billable student ids/,
  );
});

test('student tariff resolution selects the latest applicable effective period', () => {
  const resolved = resolveStudentTariffForPeriod(
    billableStudent('student-1'),
    '2027-04',
    [],
    [],
    [
      generalTariff({ id: 'general-jan', effectivePeriod: '2027-01', revision: 1 }),
      generalTariff({ id: 'general-mar', effectivePeriod: '2027-03', revision: 2, amountCents: 30000 }),
      generalTariff({ id: 'general-may', effectivePeriod: '2027-05', revision: 3, amountCents: 50000 }),
    ],
  );

  assert.equal(resolved.source, 'general');
  assert.equal(resolved.versionId, 'general-mar');
  assert.equal(resolved.effectivePeriod, '2027-03');
  assert.equal(resolved.revision, 2);
  assert.equal(resolved.amountCents, 30000);
});

test('student tariff resolution selects the highest revision within the selected period', () => {
  const resolved = resolveStudentTariffForPeriod(
    billableStudent('student-1'),
    '2027-03',
    [],
    [],
    [
      generalTariff({ id: 'general-r1', revision: 1, amountCents: 10000 }),
      generalTariff({ id: 'general-r3', revision: 3, amountCents: 30000 }),
      generalTariff({ id: 'general-r2', revision: 2, amountCents: 20000 }),
    ],
  );

  assert.equal(resolved.versionId, 'general-r3');
  assert.equal(resolved.revision, 3);
  assert.equal(resolved.amountCents, 30000);
});

test('student tariff resolution rejects duplicate version ids and revisions in an applicable scope', () => {
  assert.throws(
    () => resolveStudentTariffForPeriod(
      billableStudent('student-1'),
      '2027-03',
      [],
      [],
      [
        generalTariff({ id: 'duplicate-id', revision: 1 }),
        generalTariff({ id: 'duplicate-id', revision: 2, effectivePeriod: '2027-04' }),
      ],
    ),
    /invalid or duplicated/,
  );

  assert.throws(
    () => resolveStudentTariffForPeriod(
      billableStudent('student-1'),
      '2027-03',
      [],
      [],
      [
        generalTariff({ id: 'revision-one-a', revision: 1, effectivePeriod: '2027-01' }),
        generalTariff({ id: 'revision-one-b', revision: 1, effectivePeriod: '2027-02' }),
      ],
    ),
    /invalid or duplicated/,
  );
});

test('student tariff resolution rejects ambiguous lower-precedence versions too', () => {
  assert.throws(
    () => resolveStudentTariffForPeriod(
      billableStudent('student-1'),
      '2027-03',
      [individualTariff('student-1')],
      [
        categoryTariff({ id: 'category-duplicate', revision: 1 }),
        categoryTariff({ id: 'category-duplicate', revision: 2, effectivePeriod: '2027-04' }),
      ],
      [generalTariff()],
    ),
    /invalid or duplicated/,
  );
});

test('student tariff resolution rejects malformed individual and category scope identifiers before fallback', () => {
  assert.throws(
    () => resolveStudentTariffForPeriod(
      billableStudent('student-1'),
      '2027-03',
      [individualTariff('student-other', { studentId: '' })],
      [],
      [generalTariff()],
    ),
    /Tariff student id is invalid/,
  );

  assert.throws(
    () => resolveStudentTariffForPeriod(
      billableStudent('student-1'),
      '2027-03',
      [],
      [categoryTariff({ categoryId: 'invalid/category' })],
      [generalTariff()],
    ),
    /Tariff category id is invalid/,
  );
});

test('student tariff resolution rejects invalid identifiers and audit metadata', () => {
  for (const invalidId of ['', '   ', 'student/child', `${'x'.repeat(141)}`]) {
    assert.throws(
      () => resolveStudentTariffForPeriod(
        billableStudent('student-1'), '2027-03', [], [], [generalTariff({ id: invalidId })],
      ),
      /Student tariff version is invalid/,
    );
  }

  assert.throws(
    () => resolveFamilyTariffSubtotal('family/invalid', '2027-03', [], [], [], []),
    /valid family id/,
  );
  assert.throws(
    () => resolveStudentTariffForPeriod(
      billableStudent('student-1'), '2027-03', [], [],
      [generalTariff({ effectivePeriod: '2027-13' })],
    ),
    /Student tariff version is invalid/,
  );
  assert.throws(
    () => resolveFamilyTariffSubtotal(
      'family-a', '2027-03', [billableStudent('student-1', 'category/invalid')], [], [], [],
    ),
    /valid id and category/,
  );

  for (const auditOverrides of [
    { reason: '' },
    { changedBy: '  ' },
    { changedAt: 'not-a-date' },
  ]) {
    assert.throws(
      () => resolveStudentTariffForPeriod(
        billableStudent('student-1'),
        '2027-03',
        [],
        [],
        [generalTariff(auditOverrides)],
      ),
      /Fee version audit metadata is invalid/,
    );
  }
});

test('student tariff resolution rejects fractional, negative, and unsafe amounts', () => {
  for (const amountCents of [-1, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
    assert.throws(
      () => resolveStudentTariffForPeriod(
        billableStudent('student-1'),
        '2027-03',
        [],
        [],
        [generalTariff({ amountCents })],
      ),
      /Student tariff version is invalid/,
    );
  }
});

test('family tariff subtotal rejects an unsafe sum of individually valid rates', () => {
  assert.throws(
    () => resolveFamilyTariffSubtotal(
      'family-a',
      '2027-03',
      [billableStudent('student-1'), billableStudent('student-2')],
      [],
      [],
      [generalTariff({ amountCents: Number.MAX_SAFE_INTEGER })],
    ),
    /subtotal exceeds the safe integer range/,
  );
});
