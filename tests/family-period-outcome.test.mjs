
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
const domainPath = resolve(repositoryRoot, 'functions/src/treasury/family-period-outcome.ts');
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
  familyPeriodOutcomeId,
  assertFamilyPeriodOutcome,
  isChargeOutcome,
  isFullWaiverOutcome,
  hasChargeAndWaiverConflict,
  buildHistoricalChargeOutcome,
} = domainModule.exports;

const createdAt = '2027-03-01T00:00:00Z';

function makeHistoricalCharge(overrides = {}) {
  return {
    ...buildHistoricalChargeOutcome(
      'family-a',
      '2027-03',
      'charge_abc',
      100000,
      'admin-1',
      createdAt,
    ),
    ...overrides,
  };
}

function makeWaiver(overrides = {}) {
  return {
    kind: 'full_waiver',
    familyId: 'family-a',
    period: '2027-03',
    subtotalCents: 100000,
    waiverVersionId: 'waiver_1',
    waiverReason: 'approved',
    waiverResponsibleId: 'admin-1',
    effectivePeriod: '2027-03',
    historical: false,
    createdAt,
    createdBy: 'admin-1',
    ...overrides,
  };
}

test('familyPeriodOutcomeId creates deterministic id', () => {
  assert.equal(familyPeriodOutcomeId('family-a', '2027-03'), 'family-a_2027-03');
});

test('familyPeriodOutcomeId rejects invalid family id', () => {
  assert.throws(() => familyPeriodOutcomeId('', '2027-03'), /valid family id/);
});

test('familyPeriodOutcomeId rejects invalid period', () => {
  assert.throws(() => familyPeriodOutcomeId('family-a', '2027-3'), /valid family id/);
});

test('buildHistoricalChargeOutcome preserves unknown historical breakdown', () => {
  const outcome = makeHistoricalCharge();

  assert.equal(outcome.kind, 'charge');
  assert.equal(outcome.familyId, 'family-a');
  assert.equal(outcome.period, '2027-03');
  assert.equal(outcome.chargeId, 'charge_abc');
  assert.equal(outcome.amountCents, 100000);
  assert.equal(outcome.subtotalCents, null);
  assert.equal(outcome.discountCents, null);
  assert.equal(outcome.discountType, 'unknown');
  assert.equal(outcome.discountVersionId, null);
  assert.equal(outcome.generalFeeVersionId, null);
  assert.equal(outcome.individualFees, null);
  assert.equal(outcome.historical, true);
  assert.equal(outcome.createdAt, createdAt);
  assert.equal(outcome.createdBy, 'admin-1');
  assert.doesNotThrow(() => assertFamilyPeriodOutcome(outcome));
});

test('buildHistoricalChargeOutcome rejects invalid audit metadata', () => {
  assert.throws(
    () => buildHistoricalChargeOutcome(
      'family-a', '2027-03', 'charge_abc', 100000, 'admin-1', 'invalid-date',
    ),
    /ISO timestamp/,
  );

  assert.throws(
    () => buildHistoricalChargeOutcome(
      'family-a', '2027-03', 'charge_abc', 100000, '  ', createdAt,
    ),
    /creator id/,
  );
});

test('buildHistoricalChargeOutcome rejects invalid charge data', () => {
  assert.throws(
    () => buildHistoricalChargeOutcome(
      'family-a', '2027-03', '', 100000, 'admin-1', createdAt,
    ),
    /charge id/i,
  );

  assert.throws(
    () => buildHistoricalChargeOutcome(
      'family-a', '2027-03', 'charge_abc', 0, 'admin-1', createdAt,
    ),
    /positive amount/,
  );
});

test('assertFamilyPeriodOutcome rejects invalid audit metadata', () => {
  assert.throws(
    () => assertFamilyPeriodOutcome(makeHistoricalCharge({ createdAt: 'invalid' })),
    /ISO timestamp/,
  );

  assert.throws(
    () => assertFamilyPeriodOutcome(makeHistoricalCharge({ createdBy: '  ' })),
    /creator id/,
  );

  assert.throws(
    () => assertFamilyPeriodOutcome(makeHistoricalCharge({ historical: 'yes' })),
    /historical status/,
  );
});

test('assertFamilyPeriodOutcome rejects invalid charge discount type', () => {
  assert.throws(
    () => assertFamilyPeriodOutcome(makeHistoricalCharge({ discountType: 'full_waiver' })),
    /discount type/,
  );
});

test('assertFamilyPeriodOutcome validates charge amounts and discount arithmetic', () => {
  const validDiscountedCharge = makeHistoricalCharge({
    amountCents: 90000,
    subtotalCents: 100000,
    discountCents: 10000,
    discountType: 'fixed',
    discountVersionId: 'discount_1',
  });

  assert.doesNotThrow(() => assertFamilyPeriodOutcome(validDiscountedCharge));

  assert.throws(
    () => assertFamilyPeriodOutcome(makeHistoricalCharge({ amountCents: 0 })),
    /positive amount/,
  );

  assert.throws(
    () => assertFamilyPeriodOutcome(makeHistoricalCharge({
      subtotalCents: 100000,
      discountCents: 100001,
    })),
    /cannot exceed its subtotal/,
  );

  assert.throws(
    () => assertFamilyPeriodOutcome(makeHistoricalCharge({
      amountCents: 80000,
      subtotalCents: 100000,
      discountCents: 10000,
    })),
    /must equal subtotal minus discount/,
  );

  assert.throws(
    () => assertFamilyPeriodOutcome(makeHistoricalCharge({
      discountType: 'none',
      discountCents: 1000,
    })),
    /zero discount cents/,
  );

  assert.throws(
    () => assertFamilyPeriodOutcome(makeHistoricalCharge({
      discountCents: -1,
    })),
    /non-negative safe integer/,
  );
});

test('assertFamilyPeriodOutcome requires complete breakdown for new charges', () => {
  const newCharge = {
    ...makeHistoricalCharge(),
    historical: false,
    subtotalCents: 100000,
    discountCents: 0,
    discountType: 'none',
  };

  assert.doesNotThrow(() => assertFamilyPeriodOutcome(newCharge));

  assert.throws(
    () => assertFamilyPeriodOutcome({
      ...newCharge,
      subtotalCents: null,
    }),
    /complete discount breakdown/,
  );

  assert.throws(
    () => assertFamilyPeriodOutcome({
      ...newCharge,
      discountCents: null,
    }),
    /complete discount breakdown/,
  );

  assert.throws(
    () => assertFamilyPeriodOutcome({
      ...newCharge,
      discountType: 'unknown',
    }),
    /complete discount breakdown/,
  );
});

test('assertFamilyPeriodOutcome allows unknown breakdown for historical charges', () => {
  const historicalCharge = makeHistoricalCharge();

  assert.equal(historicalCharge.historical, true);
  assert.equal(historicalCharge.subtotalCents, null);
  assert.equal(historicalCharge.discountCents, null);
  assert.equal(historicalCharge.discountType, 'unknown');

  assert.doesNotThrow(() => assertFamilyPeriodOutcome(historicalCharge));
});

test('assertFamilyPeriodOutcome validates full waiver metadata', () => {
  assert.doesNotThrow(() => assertFamilyPeriodOutcome(makeWaiver()));

  assert.throws(
    () => assertFamilyPeriodOutcome(makeWaiver({ waiverVersionId: ' ' })),
    /waiver version id/,
  );

  assert.throws(
    () => assertFamilyPeriodOutcome(makeWaiver({ waiverReason: ' ' })),
    /reason/,
  );

  assert.throws(
    () => assertFamilyPeriodOutcome(makeWaiver({ waiverResponsibleId: ' ' })),
    /responsible id/,
  );

  assert.throws(
    () => assertFamilyPeriodOutcome(makeWaiver({ subtotalCents: 0 })),
    /positive subtotal/,
  );
});

test('assertFamilyPeriodOutcome validates full waiver effective period', () => {
  assert.throws(
    () => assertFamilyPeriodOutcome(makeWaiver({ effectivePeriod: '2027-04' })),
    /before its effective period/,
  );

  assert.throws(
    () => assertFamilyPeriodOutcome(makeWaiver({ effectivePeriod: '2027-3' })),
    /valid effective period/,
  );

  assert.throws(
    () => assertFamilyPeriodOutcome(makeWaiver({ endExclusivePeriod: '2027-03' })),
    /later than its effective period/,
  );

  assert.throws(
    () => assertFamilyPeriodOutcome(makeWaiver({ endExclusivePeriod: '2027-02' })),
    /later than its effective period/,
  );

  assert.throws(
    () => assertFamilyPeriodOutcome(makeWaiver({ endExclusivePeriod: '2027-03' })),
    /later than its effective period/,
  );

  assert.throws(
    () => assertFamilyPeriodOutcome(makeWaiver({
      period: '2027-04',
      endExclusivePeriod: '2027-04',
    })),
    /at or after its end-exclusive period/,
  );
});

test('hasChargeAndWaiverConflict detects only same-family same-period conflicts', () => {
  const charge = makeHistoricalCharge();
  const waiver = makeWaiver();

  assert.equal(hasChargeAndWaiverConflict([charge, waiver]), true);
  assert.equal(hasChargeAndWaiverConflict([charge]), false);
  assert.equal(hasChargeAndWaiverConflict([waiver]), false);

  assert.equal(
    hasChargeAndWaiverConflict([
      charge,
      makeWaiver({ familyId: 'family-b' }),
    ]),
    false,
  );

  assert.equal(
    hasChargeAndWaiverConflict([
      charge,
      makeWaiver({ period: '2027-04', effectivePeriod: '2027-04' }),
    ]),
    false,
  );
});

test('isChargeOutcome and isFullWaiverOutcome identify their respective outcomes', () => {
  const charge = makeHistoricalCharge();
  const waiver = makeWaiver();

  assert.equal(isChargeOutcome(charge), true);
  assert.equal(isFullWaiverOutcome(charge), false);
  assert.equal(isChargeOutcome(waiver), false);
  assert.equal(isFullWaiverOutcome(waiver), true);
});
