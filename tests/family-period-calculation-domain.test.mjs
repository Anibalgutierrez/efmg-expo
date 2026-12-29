import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import ts from 'typescript';

const nodeRequire = createRequire(import.meta.url);
const moduleCache = new Map();
const repositoryRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');

function loadTypeScriptModule(relativePath) {
  const filePath = resolve(repositoryRoot, relativePath);
  if (moduleCache.has(filePath)) return moduleCache.get(filePath).exports;

  const module = { exports: {} };
  moduleCache.set(filePath, module);
  const javascript = ts.transpileModule(readFileSync(filePath, 'utf8'), {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
      esModuleInterop: true,
    },
  }).outputText;
  const localRequire = (specifier) => {
    if (specifier.startsWith('.')) {
      return loadTypeScriptModule(resolve(dirname(filePath), `${specifier}.ts`));
    }
    return nodeRequire(specifier);
  };

  new Function('exports', 'require', 'module', javascript)(
    module.exports,
    localRequire,
    module,
  );
  return module.exports;
}

const { calculateFamilyPeriod } = loadTypeScriptModule(
  'functions/src/treasury/family-period-calculation-domain.ts',
);

const student = (studentId, categoryId, familyId = 'family-a') => ({
  familyId,
  studentId,
  categoryId,
});
const tariffVersion = (overrides = {}) => ({
  id: 'tariff-1',
  effectivePeriod: '2027-03',
  revision: 1,
  amountCents: 10_000,
  currency: 'ARS',
  reason: 'Test fixture',
  changedBy: 'admin-test',
  changedAt: '2026-12-01T12:00:00.000Z',
  ...overrides,
});
const discountVersion = (overrides = {}) => ({
  id: 'discount-1',
  familyId: 'family-a',
  effectivePeriod: '2027-03',
  revision: 1,
  amountCents: 2_000,
  currency: 'ARS',
  changedBy: 'admin-test',
  changedAt: '2026-12-02T12:00:00.000Z',
  ...overrides,
});
const input = (overrides = {}) => ({
  familyId: 'family-a',
  period: '2027-03',
  billableStudents: [student('student-a', 'category-a')],
  individualTariffVersions: [],
  categoryTariffVersions: [],
  generalTariffVersions: [tariffVersion()],
  familyDiscountVersions: [],
  ...overrides,
});

test('calculates one student with a general tariff and no configured discount', () => {
  const result = calculateFamilyPeriod(input());
  assert.equal(result.kind, 'calculated');
  assert.equal(result.subtotalCents, 10_000);
  assert.equal(result.discountCents, 0);
  assert.equal(result.totalCents, 10_000);
  assert.equal(result.students[0].source, 'general');
  assert.equal(result.discount.source, 'no_family_discount_configuration');
});

test('sums all billable students and applies individual, category, then general resolution', () => {
  const result = calculateFamilyPeriod(input({
    billableStudents: [
      student('student-individual', 'category-a'),
      student('student-category', 'category-a'),
      student('student-general', 'category-b'),
    ],
    individualTariffVersions: [tariffVersion({
      id: 'individual-1', studentId: 'student-individual', amountCents: 15_000,
    })],
    categoryTariffVersions: [tariffVersion({
      id: 'category-1', categoryId: 'category-a', amountCents: 12_000,
    })],
    generalTariffVersions: [tariffVersion({ id: 'general-1', amountCents: 8_000 })],
  }));
  assert.equal(result.kind, 'calculated');
  assert.deepEqual(result.students.map(({ source, amountCents }) => ({ source, amountCents })), [
    { source: 'individual', amountCents: 15_000 },
    { source: 'category', amountCents: 12_000 },
    { source: 'general', amountCents: 8_000 },
  ]);
  assert.equal(result.subtotalCents, 35_000);
  assert.equal(result.totalCents, 35_000);
});

test('applies the latest fixed discount version effective in the requested period', () => {
  const result = calculateFamilyPeriod(input({
    familyDiscountVersions: [
      discountVersion({ id: 'future', effectivePeriod: '2027-04', revision: 2, amountCents: 9_000 }),
      discountVersion({ id: 'current', effectivePeriod: '2027-03', amountCents: 2_000 }),
    ],
  }));
  assert.equal(result.kind, 'calculated');
  assert.equal(result.subtotalCents, 10_000);
  assert.equal(result.discountCents, 2_000);
  assert.equal(result.totalCents, 8_000);
  assert.deepEqual(result.discount, {
    amountCents: 2_000,
    source: 'family_fixed_discount_configuration',
    versionId: 'current',
    effectivePeriod: '2027-03',
    revision: 1,
    changedBy: 'admin-test',
    changedAt: '2026-12-02T12:00:00.000Z',
  });
});

test('returns no discount for an absent or future-only configuration', () => {
  const absent = calculateFamilyPeriod(input());
  const futureOnly = calculateFamilyPeriod(input({
    familyDiscountVersions: [discountVersion({ effectivePeriod: '2027-04' })],
  }));
  for (const result of [absent, futureOnly]) {
    assert.equal(result.kind, 'calculated');
    assert.equal(result.discountCents, 0);
    assert.equal(result.totalCents, result.subtotalCents);
    assert.equal(result.discount.versionId, null);
    assert.equal(result.discount.source, 'no_family_discount_configuration');
  }
});

test('blocks a fixed discount equal to or greater than subtotal without a total', () => {
  for (const amountCents of [10_000, 11_000]) {
    const result = calculateFamilyPeriod(input({
      familyDiscountVersions: [discountVersion({ amountCents })],
    }));
    assert.equal(result.kind, 'blocked');
    assert.equal(result.stage, 'discount');
    assert.equal(result.discountCents, amountCents);
    assert.equal('totalCents' in result, false);
    assert.equal(result.discount.versionId, 'discount-1');
  }
});

test('returns no_billable_students before resolving absent, active, or future discounts', () => {
  const results = [
    calculateFamilyPeriod(input({ billableStudents: [], familyDiscountVersions: [] })),
    calculateFamilyPeriod(input({
      billableStudents: [], familyDiscountVersions: [discountVersion()],
    })),
    calculateFamilyPeriod(input({
      billableStudents: [],
      familyDiscountVersions: [discountVersion({ effectivePeriod: '2027-04' })],
    })),
  ];
  for (const result of results) {
    assert.deepEqual(result, {
      kind: 'no_billable_students',
      familyId: 'family-a',
      period: '2027-03',
      currency: 'ARS',
    });
    assert.equal('subtotalCents' in result, false);
    assert.equal('totalCents' in result, false);
  }
});

test('blocks missing tariffs without exposing a partial subtotal', () => {
  const result = calculateFamilyPeriod(input({
    billableStudents: [student('student-a', 'category-a'), student('student-b', 'category-b')],
    generalTariffVersions: [],
  }));
  assert.equal(result.kind, 'blocked');
  assert.equal(result.stage, 'tariffs');
  assert.equal(result.consideredStudents.length, 2);
  assert.equal(result.problems.length, 2);
  assert.equal('subtotalCents' in result, false);
});

test('rejects family, period, and version-context inconsistencies', () => {
  assert.throws(() => calculateFamilyPeriod(input({ period: '2027-13' })));
  assert.throws(() => calculateFamilyPeriod(input({
    familyDiscountVersions: [discountVersion({ familyId: 'family-b' })],
  })), /invalid/);
  assert.throws(() => calculateFamilyPeriod(input({
    billableStudents: [student('student-a', 'category-a', 'family-b')],
    generalTariffVersions: [tariffVersion({ amountCents: 0 })],
    familyDiscountVersions: [discountVersion({ amountCents: 0 })],
  })), /belong to the calculated family/);
});

test('validates family and period context even when there are no billable students', () => {
  assert.throws(() => calculateFamilyPeriod(input({
    familyId: 'invalid/family',
    billableStudents: [],
  })));
  assert.throws(() => calculateFamilyPeriod(input({
    period: '2027-13',
    billableStudents: [],
  })));
});

test('propagates invalid domain inputs and produces deterministic results', () => {
  assert.throws(() => calculateFamilyPeriod(input({
    familyDiscountVersions: [discountVersion({ amountCents: 1.5 })],
  })));
  const calculationInput = input({ familyDiscountVersions: [discountVersion()] });
  assert.deepEqual(
    calculateFamilyPeriod(calculationInput),
    calculateFamilyPeriod(calculationInput),
  );
});
