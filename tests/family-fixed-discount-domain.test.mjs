import assert from 'node:assert/strict';
import test from 'node:test';
import ts from 'typescript';

const source = ts.transpileModule(
  await import('node:fs/promises').then((fs) => fs.readFile(
    new URL('../functions/src/treasury/family-fixed-discount-domain.ts', import.meta.url),
    'utf8',
  )),
  { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } },
).outputText;
const domainModule = { exports: {} };
new Function('exports', 'require', 'module', source)(
  domainModule.exports,
  (id) => {
    if (id === './fee-schedule-domain') {
      return { isValidFeePeriod: (period) => /^\d{4}-(0[1-9]|1[0-2])$/.test(period) };
    }
    throw new Error(`Unexpected dependency: ${id}`);
  },
  domainModule,
);
const { resolveFamilyFixedDiscountForPeriod, applyFamilyFixedDiscount } = domainModule.exports;

const version = (overrides = {}) => ({
  id: 'discount-1',
  familyId: 'family-a',
  effectivePeriod: '2027-03',
  revision: 1,
  amountCents: 2500,
  currency: 'ARS',
  changedBy: 'admin-a',
  changedAt: '2026-12-01T12:00:00.000Z',
  ...overrides,
});

test('selects the latest applicable effective period and excludes future versions', () => {
  const resolved = resolveFamilyFixedDiscountForPeriod('family-a', '2027-05', [
    version({ id: 'future', effectivePeriod: '2027-06', revision: 3, amountCents: 9000 }),
    version({ id: 'current', effectivePeriod: '2027-04', revision: 2, amountCents: 3000 }),
    version({ id: 'old', effectivePeriod: '2027-02', revision: 1, amountCents: 1000 }),
  ]);
  assert.equal(resolved.versionId, 'current');
  assert.equal(resolved.amountCents, 3000);
});

test('selects the greater revision among versions effective in the same period', () => {
  const resolved = resolveFamilyFixedDiscountForPeriod('family-a', '2027-03', [
    version({ id: 'revision-1', revision: 1, amountCents: 1000 }),
    version({ id: 'revision-2', revision: 2, amountCents: 2000 }),
  ]);
  assert.equal(resolved.versionId, 'revision-2');
  assert.equal(resolved.amountCents, 2000);
});

test('rejects duplicate IDs and duplicate revisions across the supplied version set', () => {
  assert.throws(() => resolveFamilyFixedDiscountForPeriod('family-a', '2027-03', [
    version(), version({ revision: 2 }),
  ]), /duplicated/);
  assert.throws(() => resolveFamilyFixedDiscountForPeriod('family-a', '2027-03', [
    version(), version({ id: 'discount-2' }),
  ]), /duplicated/);
});

test('rejects invalid audit metadata, identifiers, periods, and revisions', () => {
  for (const overrides of [
    { changedBy: ' ' },
    { changedAt: 'not-a-date' },
    { currency: 'USD' },
    { id: 'bad/id' },
    { familyId: 'family-b' },
    { effectivePeriod: '2027-13' },
    { revision: 0 },
  ]) {
    assert.throws(() => resolveFamilyFixedDiscountForPeriod(
      'family-a', '2027-03', [version(overrides)],
    ));
  }
});

test('rejects zero, negative, fractional, and unsafe discount amounts', () => {
  for (const amountCents of [0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
    assert.throws(() => resolveFamilyFixedDiscountForPeriod(
      'family-a', '2027-03', [version({ amountCents })],
    ));
  }
});

test('absence of configuration leaves the subtotal intact and is not a waiver', () => {
  const resolved = resolveFamilyFixedDiscountForPeriod('family-a', '2027-03', []);
  assert.deepEqual(applyFamilyFixedDiscount({ familyId: 'family-a', period: '2027-03', subtotalCents: 12_000 }, resolved), {
    kind: 'applied',
    familyId: 'family-a',
    period: '2027-03',
    currency: 'ARS',
    subtotalCents: 12_000,
    discountCents: 0,
    netCents: 12_000,
    discountVersionId: null,
    discountEffectivePeriod: null,
    discountRevision: null,
    changedBy: null,
    discountSource: 'no_family_discount_configuration',
  });
  assert.equal(resolved.kind, 'none');
});

test('applies a fixed discount below the subtotal and preserves version traceability', () => {
  const resolved = resolveFamilyFixedDiscountForPeriod('family-a', '2027-03', [version()]);
  assert.deepEqual(applyFamilyFixedDiscount({ familyId: 'family-a', period: '2027-03', subtotalCents: 10_000 }, resolved), {
    kind: 'applied',
    familyId: 'family-a',
    period: '2027-03',
    currency: 'ARS',
    subtotalCents: 10_000,
    discountCents: 2500,
    netCents: 7500,
    discountVersionId: 'discount-1',
    discountEffectivePeriod: '2027-03',
    discountRevision: 1,
    changedBy: 'admin-a',
    discountSource: 'family_fixed_discount_configuration',
  });
});

test('blocks equal or greater discounts without returning a net amount', () => {
  const resolved = resolveFamilyFixedDiscountForPeriod('family-a', '2027-03', [version()]);
  for (const subtotalCents of [2500, 2000]) {
    const result = applyFamilyFixedDiscount({ familyId: 'family-a', period: '2027-03', subtotalCents }, resolved);
    assert.equal(result.kind, 'blocked');
    assert.equal(result.reason, 'discount_must_be_less_than_subtotal');
    assert.equal('netCents' in result, false);
    assert.equal('amountCents' in result, false);
    assert.equal(result.discountVersionId, 'discount-1');
    assert.equal(result.changedBy, 'admin-a');
  }
});

test('rejects invalid subtotals and unsafe integer overflow', () => {
  const resolved = resolveFamilyFixedDiscountForPeriod('family-a', '2027-03', []);
  for (const subtotalCents of [-1, 1.5, Number.MAX_SAFE_INTEGER + 1, Number.NaN, Number.POSITIVE_INFINITY]) {
    assert.throws(() => applyFamilyFixedDiscount({
      familyId: 'family-a', period: '2027-03', subtotalCents,
    }, resolved));
  }
});

test('rejects family and period mismatches for a configured discount', () => {
  const resolved = resolveFamilyFixedDiscountForPeriod('family-a', '2027-03', [version()]);
  assert.throws(() => applyFamilyFixedDiscount({
    familyId: 'family-b', period: '2027-03', subtotalCents: 10_000,
  }, resolved), /match|invalid/);
  assert.throws(() => applyFamilyFixedDiscount({
    familyId: 'family-a', period: '2027-04', subtotalCents: 10_000,
  }, resolved), /match|invalid/);
});

test('rejects family and period mismatches when no discount is configured', () => {
  const resolved = resolveFamilyFixedDiscountForPeriod('family-a', '2027-03', []);
  assert.throws(() => applyFamilyFixedDiscount({
    familyId: 'family-b', period: '2027-03', subtotalCents: 10_000,
  }, resolved), /match/);
  assert.throws(() => applyFamilyFixedDiscount({
    familyId: 'family-a', period: '2027-04', subtotalCents: 10_000,
  }, resolved), /match/);
});

test('uses the same changedAt validation during resolution and application', () => {
  assert.throws(() => resolveFamilyFixedDiscountForPeriod('family-a', '2027-03', [
    version({ changedAt: ' 2026-12-01T12:00:00.000Z ' }),
  ]));
  const resolved = resolveFamilyFixedDiscountForPeriod('family-a', '2027-03', [version()]);
  assert.throws(() => applyFamilyFixedDiscount(
    { familyId: 'family-a', period: '2027-03', subtotalCents: 10_000 },
    { ...resolved, changedAt: ' 2026-12-01T12:00:00.000Z ' },
  ));
});
