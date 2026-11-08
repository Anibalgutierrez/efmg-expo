import assert from 'node:assert/strict';
import Module, { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';

const require = createRequire(new URL('../functions/package.json', import.meta.url));
const typescript = require('typescript');
const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');

function loadDomain(name, trustFixture = false) {
  const filename = resolve(root, 'functions/src/treasury', `${name}.ts`);
  const module = new Module(filename);
  module.filename = filename;
  module.paths = Module._nodeModulePaths(dirname(filename));
  if (name === 'fee-schedule-domain') {
    const originalRequire = module.require.bind(module);
    module.require = (request) => request === './monthly-charges-domain'
      ? loadDomain('monthly-charges-domain') : originalRequire(request);
  }
  let source = readFileSync(filename, 'utf8');
  if (trustFixture && name === 'monthly-charges-domain') {
    // Test only: exercise consistency logic with a hypothetical trusted source.
    const closedVerifier = /(function hasTrustedHistoricalEvidence\([\s\S]*?\): boolean \{\r?\n  )return false;/;
    assert.match(source, closedVerifier, 'Fixture must replace the closed verifier only');
    source = source.replace(closedVerifier, '$1return true;');
  }
  module._compile(typescript.transpileModule(source, {
    compilerOptions: { module: typescript.ModuleKind.CommonJS, target: typescript.ScriptTarget.ES2022 },
  }).outputText, filename);
  return module.exports;
}

const {
  assertFutureFeeConfigurationPeriod,
  calculateVersionedFamilyCharge,
  resolveFamilyDiscountForPeriod,
  resolveStudentFeeForPeriod,
} = loadDomain('fee-schedule-domain');
const {
  assertFamilyPeriodResult,
  assertOrdinaryDebtPeriod,
  assertStudentPeriodAssignments,
  findPendingFamilyPeriods,
  monthlyChargeId,
  resolveHistoricalFamilyEligibility,
  resolveHistoricalStudentEligibility,
  resolveReviewCoverage,
  resolveExpectedStudentPeriodAssignments,
  validateTrialAttendance,
} = loadDomain('monthly-charges-domain', true);
const productionDomain = loadDomain('monthly-charges-domain');

const at = (date) => Date.parse(`${date}T00:00:00-03:00`);
const fee = (id, studentId, effectivePeriod, revision, amountCents) => ({
  id, studentId, effectivePeriod, revision, amountCents,
});
const student = (period, memberships, withdrawal) => resolveHistoricalStudentEligibility(
  period, 'a', at('2027-03-15'), withdrawal, at('2027-03-01'), at('2029-01-01'), memberships,
);
const member = (date, familyId) => ({ effectiveAtMillis: at(date), familyId });

test('resolves individual fee by period and latest revision, rejecting invalid references', () => {
  const versions = [
    fee('later', 's', '2027-06', 1, 1500),
    fee('first', 's', '2027-03', 2, 1000),
    fee('replacement', 's', '2027-03', 3, 1200),
  ];
  assert.equal(resolveStudentFeeForPeriod('s', '2027-02', versions), undefined);
  assert.equal(resolveStudentFeeForPeriod('s', '2027-05', versions).id, 'replacement');
  assert.equal(resolveStudentFeeForPeriod('s', '2027-06', versions).id, 'later');
  assert.throws(() => resolveStudentFeeForPeriod('s', '2027-06', [...versions, versions[0]]), /duplicated/);
  assert.throws(() => resolveStudentFeeForPeriod('s', '2027-06', [fee('x', 'other', '2027-03', 1, 10)]), /invalid/);
  assert.throws(() => resolveStudentFeeForPeriod('s', '2027-06', [fee('x', 's', '2027-03', 1, 1.5)]), /invalid/);
});

test('resolves ordinary discount versions without interpreting absence as a waiver', () => {
  const versions = [
    { id: 'later', familyId: 'a', effectivePeriod: '2027-06', revision: 1, discount: { type: 'fixed', amountCents: 500 } },
    { id: 'current', familyId: 'a', effectivePeriod: '2027-03', revision: 2, discount: { type: 'percentage', percentBasisPoints: 250 } },
  ];
  assert.equal(resolveFamilyDiscountForPeriod('a', '2027-02', versions), undefined);
  assert.equal(resolveFamilyDiscountForPeriod('a', '2027-05', versions).id, 'current');
  assert.equal(resolveFamilyDiscountForPeriod('a', '2027-06', versions).id, 'later');
  assert.equal(resolveFamilyDiscountForPeriod('a', '2027-06', versions).discountStatus, 'valid');
  assert.throws(() => resolveFamilyDiscountForPeriod('b', '2027-06', versions), /invalid/);
  assert.throws(() => resolveFamilyDiscountForPeriod('a', '2027-06', [versions[0], versions[0]]), /duplicated/);
  assert.throws(() => resolveFamilyDiscountForPeriod('a', '2027-06', [{
    ...versions[0], discount: undefined,
  }]), /missing/);
});

test('ordinary fee configuration changes cannot alter resolved periods', () => {
  assert.doesNotThrow(() => assertFutureFeeConfigurationPeriod('2028-01', '2027-12', ['2027-12']));
  assert.throws(() => assertFutureFeeConfigurationPeriod('2027-12', '2027-12', []), /future/);
  assert.throws(() => assertFutureFeeConfigurationPeriod('2028-01', '2027-12', ['2028-02']), /resolved/);
  assert.throws(() => assertFutureFeeConfigurationPeriod('bad', '2027-12', []), /YYYY-MM/);
});

test('resolves invalid discount versions without blocking an active full waiver', () => {
  const waiver = {
    versionId: 'w1', reason: 'Colabora', responsibleId: 'admin',
    effectivePeriod: '2027-04', endExclusivePeriod: '2027-06',
  };
  const fees = [fee('f1', 's1', '2027-03', 1, 2000)];
  for (const discount of [
    null,
    { type: 'fixed', amountCents: 0 },
    { type: 'fixed', amountCents: 2500 },
    { type: 'percentage', percentBasisPoints: 10000 },
    { type: 'percentage', percentBasisPoints: 10001 },
  ]) {
    const versions = [
      { id: 'old', familyId: 'a', effectivePeriod: '2027-03', revision: 1, discount: { type: 'none' } },
      { id: 'invalid', familyId: 'a', effectivePeriod: '2027-04', revision: 2, discount },
      { id: 'future', familyId: 'a', effectivePeriod: '2027-06', revision: 3, discount: { type: 'none' } },
    ];
    const resolved = resolveFamilyDiscountForPeriod('a', '2027-04', versions);
    assert.equal(resolved.id, 'invalid');
    assert.deepEqual(resolved.discount, discount);
    const validConfiguration = discount?.amountCents === 2500 || discount?.percentBasisPoints === 10000;
    assert.equal(resolved.discountStatus, validConfiguration ? 'valid' : 'invalid_configuration');
    const result = calculateVersionedFamilyCharge('2027-04', fees, resolved.discount, waiver);
    assert.equal(result.kind, 'full_waiver');
    assert.equal(result.coveredCents, 2000);
    assert.deepEqual(result.ordinaryDiscount, discount);
    assert.equal(result.ordinaryDiscountStatus,
      validConfiguration ? 'invalid_for_subtotal' : 'invalid_configuration');
    assert.equal('ordinaryDiscountCents' in result, false);
    assert.equal('netWaivedCents' in result, false);
    assert.throws(() => calculateVersionedFamilyCharge('2027-04', fees, resolved.discount));
    assert.equal(resolveFamilyDiscountForPeriod('a', '2027-06', versions).id, 'future');
  }
});

test('calculates independent waiver and ordinary discounts with safe integer rounding', () => {
  const fees = [fee('f1', 's1', '2027-03', 1, 10_005), fee('f2', 's2', '2027-03', 1, 10_000)];
  assert.equal(calculateVersionedFamilyCharge('2027-04', fees).amountCents, 20_005);
  assert.equal(calculateVersionedFamilyCharge('2027-04', fees,
    { type: 'percentage', percentBasisPoints: 0 }).amountCents, 20_005);
  assert.deepEqual(calculateVersionedFamilyCharge('2027-04', fees, { type: 'percentage', percentBasisPoints: 1000 }), {
    kind: 'charge', subtotalCents: 20_005, discountCents: 2001, amountCents: 18_004,
  });
  assert.equal(calculateVersionedFamilyCharge('2027-04', fees, { type: 'fixed', amountCents: 500 }).amountCents, 19_505);
  const waiver = { versionId: 'w1', reason: 'Colabora', responsibleId: 'admin', effectivePeriod: '2027-04', endExclusivePeriod: '2027-06' };
  assert.deepEqual(calculateVersionedFamilyCharge('2027-04', fees, { type: 'fixed', amountCents: 500 }, waiver), {
    kind: 'full_waiver', subtotalCents: 20_005, coveredCents: 20_005,
    waiverVersionId: 'w1', waiverReason: 'Colabora', waiverResponsibleId: 'admin',
    ordinaryDiscount: { type: 'fixed', amountCents: 500 }, ordinaryDiscountStatus: 'valid',
    ordinaryDiscountCents: 500, netWaivedCents: 19_505,
  });
  assert.deepEqual(calculateVersionedFamilyCharge('2027-05', fees, { type: 'fixed', amountCents: 25_000 }, waiver), {
    kind: 'full_waiver', subtotalCents: 20_005, coveredCents: 20_005,
    waiverVersionId: 'w1', waiverReason: 'Colabora', waiverResponsibleId: 'admin',
    ordinaryDiscount: { type: 'fixed', amountCents: 25_000 }, ordinaryDiscountStatus: 'invalid_for_subtotal',
  });
  assert.equal(calculateVersionedFamilyCharge('2027-06', fees, { type: 'none' }, waiver).kind, 'charge');
  assert.throws(() => calculateVersionedFamilyCharge('2027-06', fees, { type: 'fixed', amountCents: 20_005 }, waiver), /less than/);
  assert.throws(() => calculateVersionedFamilyCharge('2027-04', fees, { type: 'none' }, { ...waiver, reason: ' ' }), /invalid/);
  assert.throws(() => calculateVersionedFamilyCharge('2027-04', [fees[0], fees[0]], { type: 'none' }), /one applicable/);
  assert.throws(() => calculateVersionedFamilyCharge('2027-04', [
    fee('a', 's1', '2027-03', 1, Number.MAX_SAFE_INTEGER),
    fee('b', 's2', '2027-03', 1, 1),
  ], { type: 'none' }), /safe integer/);
  assert.throws(() => calculateVersionedFamilyCharge('2027-04', [fee('x', 's', '2027-03', 1, 1)],
    { type: 'percentage', percentBasisPoints: 9999 }), /less than/);
  assert.throws(() => calculateVersionedFamilyCharge('2027-04', fees,
    { type: 'percentage', percentBasisPoints: 10000 }), /less than/);
  assert.deepEqual(calculateVersionedFamilyCharge('2027-04', [fee('x', 's', '2027-03', 1, 1)],
    { type: 'percentage', percentBasisPoints: 9999 }, waiver), {
    kind: 'full_waiver', subtotalCents: 1, coveredCents: 1,
    waiverVersionId: 'w1', waiverReason: 'Colabora', waiverResponsibleId: 'admin',
    ordinaryDiscount: { type: 'percentage', percentBasisPoints: 9999 },
    ordinaryDiscountStatus: 'invalid_for_subtotal',
  });
});

test('ordinary calculations reject periods before March 2027 without blocking waivers', () => {
  const fees = [fee('f', 's', '2027-02', 1, 100)];
  assert.throws(() => calculateVersionedFamilyCharge('2027-02', fees), /before 2027-03/);
  assert.equal(calculateVersionedFamilyCharge('2027-03', fees).kind, 'charge');
  const waiver = { versionId: 'w', reason: 'approved', responsibleId: 'admin', effectivePeriod: '2027-02' };
  assert.equal(calculateVersionedFamilyCharge('2027-02', fees, { type: 'none' }, waiver).kind, 'full_waiver');
  assert.throws(() => calculateVersionedFamilyCharge('2027-02', fees, { type: 'none' }, {
    ...waiver, effectivePeriod: '2027-03',
  }), /before 2027-03/);
});

test('active waiver covers the subtotal despite an invalid ordinary discount', () => {
  const fees = [fee('f1', 's1', '2027-03', 1, 2_000_000)];
  const waiver = {
    versionId: 'w1', reason: 'Colabora', responsibleId: 'admin',
    effectivePeriod: '2027-04', endExclusivePeriod: '2027-06',
  };
  const cases = [
    { discount: { type: 'fixed', amountCents: 2_500_000 }, status: 'invalid_for_subtotal' },
    { discount: { type: 'percentage', percentBasisPoints: 10_000 }, status: 'invalid_for_subtotal' },
    { discount: { type: 'percentage', percentBasisPoints: 10_001 }, status: 'invalid_configuration' },
    { discount: { type: 'percentage', percentBasisPoints: -1 }, status: 'invalid_configuration' },
    { discount: { type: 'fixed', amountCents: 0 }, status: 'invalid_configuration' },
    { discount: { type: 'fixed', amountCents: -1 }, status: 'invalid_configuration' },
    { discount: { type: 'fixed', amountCents: 1.5 }, status: 'invalid_configuration' },
  ];
  for (const { discount, status } of cases) {
    assert.deepEqual(calculateVersionedFamilyCharge('2027-04', fees, discount, waiver), {
      kind: 'full_waiver',
      subtotalCents: 2_000_000,
      coveredCents: 2_000_000,
      waiverVersionId: 'w1',
      waiverReason: 'Colabora',
      waiverResponsibleId: 'admin',
      ordinaryDiscount: discount,
      ordinaryDiscountStatus: status,
    });
    assert.throws(() => calculateVersionedFamilyCharge('2027-06', fees, discount, waiver));
  }
  assert.throws(() => calculateVersionedFamilyCharge(
    '2027-04', fees, cases[1].discount, { ...waiver, reason: ' ' },
  ), /invalid/);
});

test('trial classes are operational, limited to two, and do not change next-month eligibility', () => {
  const classes = [{ studentId: 's1', classId: 'c1', attendedAtMillis: at('2027-03-17') },
    { studentId: 's1', classId: 'c2', attendedAtMillis: at('2027-03-24') }];
  assert.equal(validateTrialAttendance(classes), undefined);
  assert.doesNotThrow(() => validateTrialAttendance([...classes,
    { studentId: 's2', classId: 'c1', attendedAtMillis: at('2027-03-17') },
    { studentId: 's2', classId: 'c2', attendedAtMillis: at('2027-03-24') }]));
  assert.throws(() => validateTrialAttendance([...classes, {
    studentId: 's1', classId: 'c3', attendedAtMillis: at('2027-03-25'),
  }]), /two/);
  assert.throws(() => validateTrialAttendance([classes[0], classes[0]]), /duplicated/);
  assert.throws(() => validateTrialAttendance([{ ...classes[0], studentId: '' }]), /invalid/);
  const history = [member('2027-03-15', 'a')];
  assert.equal(student('2027-03', history).reason, 'not_yet_enrolled');
  assert.equal(student('2027-04', history).kind, 'eligible');
});

test('enrollment and withdrawal use period boundaries across months and years', () => {
  for (const enrolled of ['2027-03-01', '2027-03-15', '2027-03-31']) {
    const history = [member(enrolled, 'a')];
    assert.equal(resolveHistoricalStudentEligibility('2027-03', 'a', at(enrolled), undefined, at(enrolled), at('2029-01-01'), history).kind, 'skip');
    assert.equal(resolveHistoricalStudentEligibility('2027-04', 'a', at(enrolled), undefined, at(enrolled), at('2029-01-01'), history).kind, 'eligible');
  }
  const history = [member('2027-03-15', 'a')];
  assert.equal(student('2027-04', history, at('2027-04-01')).reason, 'withdrawn');
  assert.equal(student('2027-04', history, Date.parse('2027-04-01T14:00:00-03:00')).reason, 'withdrawn');
  assert.equal(student('2027-04', history, at('2027-04-02')).kind, 'eligible');
  assert.equal(resolveHistoricalStudentEligibility('2028-01', 'a', at('2027-12-31'), undefined,
    at('2027-12-31'), at('2029-01-01'), [member('2027-12-31', 'a')]).kind, 'eligible');
});

test('transfers assign the whole month to the family at its start', () => {
  const first = [member('2027-03-15', 'a'), member('2027-04-01', 'b')];
  assert.equal(student('2027-04', first).reason, 'other_family');
  assert.equal(resolveHistoricalStudentEligibility('2027-04', 'b', at('2027-03-15'), undefined,
    at('2027-03-01'), at('2029-01-01'), first).kind, 'eligible');
  for (const time of ['00:00:01', '14:00:00']) {
    const history = [first[0], {
      effectiveAtMillis: Date.parse(`2027-04-01T${time}-03:00`), familyId: 'b',
    }];
    assert.equal(student('2027-04', history).kind, 'eligible');
    assert.equal(resolveHistoricalStudentEligibility('2027-04', 'b', at('2027-03-15'), undefined,
      at('2027-03-01'), at('2029-01-01'), history).reason, 'other_family');
    assert.equal(student('2027-05', history).reason, 'other_family');
    assert.equal(resolveHistoricalStudentEligibility('2027-05', 'b', at('2027-03-15'), undefined,
      at('2027-03-01'), at('2029-01-01'), history).kind, 'eligible');
  }
  const later = [member('2027-03-15', 'a'), member('2027-04-02', 'b')];
  assert.equal(student('2027-04', later).kind, 'eligible');
  assert.equal(student('2027-05', later).reason, 'other_family');
  assert.equal(student('2027-04', [member('2027-05-01', 'a')]).kind, 'issue');
  assert.equal(resolveHistoricalStudentEligibility('2027-05', 'a', at('2027-03-15'), undefined,
    at('2027-03-01'), at('2027-04-01'), [member('2027-03-15', 'a')]).kind, 'issue');
  assert.throws(() => student('2027-04', [member('2027-03-15', 'a'), member('2027-03-15', 'b')]), /strictly increasing/);
});

test('transfer boundaries preserve the exact instant across the year change', () => {
  for (const [time, januaryFamily] of [
    ['00:00:00', 'b'],
    ['00:00:01', 'a'],
    ['14:00:00', 'a'],
  ]) {
    const history = [
      member('2027-12-01', 'a'),
      { familyId: 'b', effectiveAtMillis: Date.parse(`2028-01-01T${time}-03:00`) },
    ];
    for (const familyId of ['a', 'b']) {
      const eligibility = (period) => resolveHistoricalStudentEligibility(
        period, familyId, at('2027-12-01'), undefined, at('2027-12-01'), at('2029-01-01'), history,
      );
      assert.equal(eligibility('2028-01').kind, familyId === januaryFamily ? 'eligible' : 'skip');
      assert.equal(eligibility('2028-02').kind, familyId === 'b' ? 'eligible' : 'skip');
    }
  }
  const sameDay = [
    member('2027-03-15', 'a'),
    { familyId: 'b', effectiveAtMillis: Date.parse('2027-04-01T00:00:01-03:00') },
    { familyId: 'a', effectiveAtMillis: Date.parse('2027-04-01T14:00:00-03:00') },
  ];
  assert.equal(student('2027-04', sameDay).kind, 'eligible');
});

test('rejects membership events out of chronological order', () => {
  const history = [
    member('2027-03-15', 'a'),
    { familyId: 'b', effectiveAtMillis: Date.parse('2027-04-01T14:00:00-03:00') },
    { familyId: 'a', effectiveAtMillis: Date.parse('2027-04-01T00:00:01-03:00') },
  ];
  assert.throws(() => student('2027-04', history), /strictly increasing/);
});

test('archive and reactivation require known historical evidence', () => {
  const events = [
    { effectiveAtMillis: at('2027-01-01'), status: 'active' },
    { effectiveAtMillis: at('2027-04-15'), status: 'archived' },
    { effectiveAtMillis: at('2027-06-15'), status: 'active' },
  ];
  const resolve = (period, historyFrom = at('2027-01-01'), history = events) =>
    resolveHistoricalFamilyEligibility(period, at('2027-01-01'), historyFrom, at('2029-01-01'), history);
  assert.equal(resolve('2027-04').kind, 'eligible');
  assert.equal(resolve('2027-05').reason, 'family_not_active');
  assert.equal(resolve('2027-06').reason, 'family_not_active');
  assert.equal(resolve('2027-07').kind, 'eligible');
  assert.equal(resolve('2027-05', at('2027-06-15'), [events[2]]).kind, 'issue');
  assert.equal(resolve('2027-05', at('2027-01-01'), []).kind, 'issue');
  assert.equal(resolveHistoricalFamilyEligibility('2027-07', at('2027-01-01'),
    at('2027-01-01'), at('2027-06-01'), events).kind, 'issue');
});

test('family history rejects impossible events and requires a coherent creation interval', () => {
  const start = at('2027-03-01');
  const before = at('2027-02-01');
  const after = at('2027-03-02');
  const through = at('2027-04-01');
  const active = (effectiveAtMillis) => ({ effectiveAtMillis, status: 'active' });
  const archived = (effectiveAtMillis) => ({ effectiveAtMillis, status: 'archived' });
  const resolve = (created, from, until, events) =>
    resolveHistoricalFamilyEligibility('2027-03', created, from, until, events);

  assert.throws(() => resolve(after, before, through, [active(before)]), /invalid/);
  assert.throws(() => resolve(before, before, through, [archived(before - 1)]), /invalid/);
  assert.equal(resolve(after, after, through, [active(after)]).kind, 'issue');
  assert.equal(resolve(after, before, start, [active(after)]).kind, 'issue');
  assert.deepEqual(resolve(after, before, through, [active(after)]),
    { kind: 'skip', reason: 'not_yet_enrolled' });
  assert.throws(() => resolve(before, before, through, [active(before), archived(before)]), /strictly increasing/);
  assert.throws(() => resolve(before, before, through, [active(before), active(before)]), /strictly increasing/);
  assert.throws(() => resolve(before, before, through, [active(before), archived(NaN)]), /valid/);
  assert.throws(() => resolve(NaN, before, through, []), /valid/);
  assert.throws(() => resolve(before, before, 1e16, []), /valid/);
});

const marchStart = at('2027-03-01');
const aprilStart = at('2027-04-01');
const rosterClaim = (studentIds, fromMillis = marchStart, untilMillis = aprilStart, overrides = {}) => ({
  kind: 'roster', universe: 'family-a', studentIds, complete: true,
  fromMillis, untilMillis, evidenceRefs: ['roster-source'], exclusions: [], ...overrides,
});
const membershipClaim = (subjectId, value = 'a', fromMillis = marchStart, untilMillis = aprilStart, overrides = {}) => ({
  kind: 'fact', subjectId, fact: 'membership', value,
  fromMillis, untilMillis, evidenceRefs: ['membership-source'], exclusions: [], ...overrides,
});
const review = (id, claims) => ({
  id, familyId: 'a', approvedBy: 'admin', approvedAtMillis: aprilStart, claims,
});
const universe = (studentIds, fromMillis = marchStart, untilMillis = aprilStart, overrides = {}) => ({
  id: 'universe', familyId: 'a', universe: 'family-a', period: '2027-03',
  fromMillis, untilMillis, studentIds, verifiedBy: 'reviewer', verifiedAtMillis: aprilStart,
  scopeDescription: 'family-a economic roster for March', verificationMethod: 'independent register audit',
  evidenceRefs: ['independent-register'], exclusions: [], ...overrides,
});
const coverageRequirements = [{ kind: 'roster', universe: 'family-a', fromMillis: marchStart, untilMillis: aprilStart }];
const coverage = (reviews, universes, requirements = coverageRequirements) =>
  resolveReviewCoverage('a', reviews, requirements, '2027-03', universes);
const studentHistory = (overrides = {}) => ({
  studentId: 's1', enrollmentDateMillis: at('2027-02-01'),
  historyFromMillis: at('2027-02-01'), historyThroughMillis: aprilStart,
  memberships: [member('2027-02-01', 'a')], evidenceRefs: ['history-source'], ...overrides,
});
const assignmentEvidence = (overrides = {}) => ({
  reviews: [review('r', [rosterClaim(['s1']), membershipClaim('s1')])],
  requirements: coverageRequirements, universes: [universe(['s1'])],
  students: [studentHistory()],
  familyHistory: {
    familyId: 'a', createdAtMillis: at('2027-01-01'), historyFromMillis: at('2027-01-01'),
    historyThroughMillis: aprilStart, events: [{ effectiveAtMillis: at('2027-01-01'), status: 'active' }],
    evidenceRefs: ['family-history'],
  },
  ...overrides,
});

test('coverage requires independently accredited universe and detects omitted known members', () => {
  const valid = review('r', [rosterClaim(['s1']), membershipClaim('s1')]);
  assert.deepEqual(coverage([valid], [universe(['s1'])]), {
    kind: 'covered', reviewIds: ['r'], universeIds: ['universe'], studentIds: ['s1'],
  });
  assert.equal(coverage([valid], []).reason, 'incomplete_history');
  assert.equal(productionDomain.resolveReviewCoverage('a', [valid], coverageRequirements, '2027-03', [universe(['s1'])]).reason, 'incomplete_history');
  assert.equal(productionDomain.resolveReviewCoverage('a', [valid], coverageRequirements, '2027-03', [universe(['s1'])], () => true).reason, 'incomplete_history');
  assert.equal(coverage([review('r', [rosterClaim([])])], []).reason, 'incomplete_history');
  assert.equal(coverage([review('r', [rosterClaim([])])], [universe([])]).kind, 'covered');
  assert.equal(coverage([review('r', [
    rosterClaim(['s1']), membershipClaim('s1'), membershipClaim('s2'),
  ])], [universe(['s1'])]).reason, 'contradictory_history');
  assert.equal(coverage([review('r', [
    rosterClaim([]), membershipClaim('s2'),
  ])], [universe([])]).reason, 'contradictory_history');
  assert.equal(coverage([valid], [universe(['s1', 's2'])]).reason, 'contradictory_history');
  assert.equal(coverage([valid], [universe(['s1'], marchStart, aprilStart, {
    evidenceRefs: ['roster-source'],
  })]).reason, 'incomplete_history');
  assert.equal(coverage([valid], [universe(['s1'], marchStart, aprilStart, {
    verificationMethod: '',
  })]).reason, 'incomplete_history');
  assert.equal(coverage([review('r', [rosterClaim(['s1'])])], [universe(['s1'])]).reason, 'incomplete_history');
  assert.equal(coverage([review('r', [
    rosterClaim(['s1']), membershipClaim('s1', 'b'),
  ])], [universe(['s1'])]).reason, 'contradictory_history');
  assert.equal(coverage([review('r', [
    rosterClaim([]), membershipClaim('s2', 'a', marchStart, aprilStart, { exclusions: ['s2'] }),
  ])], [universe([])]).reason, 'incomplete_history');
  assert.equal(coverage([review('r', [
    rosterClaim(['s1'], marchStart, aprilStart, { complete: false }), membershipClaim('s1'),
  ])], [universe(['s1'])]).reason, 'incomplete_history');
  assert.equal(coverage([review('r', [
    rosterClaim(['s1'], marchStart, aprilStart, { exclusions: ['unknown'] }), membershipClaim('s1'),
  ])], [universe(['s1'])]).reason, 'incomplete_history');
  assert.throws(() => coverage([review('r', [
    rosterClaim(['s1'], marchStart, aprilStart, { evidenceRefs: [] }),
  ])], [universe(['s1'])]), /evidence/);
  assert.throws(() => coverage([valid, valid], [universe(['s1'])]), /duplicated/);
});

test('production coverage fails closed for fabricated empty and nonempty attestations', () => {
  for (const students of [[], ['s1']]) {
    const reviews = [review('r', [rosterClaim(students), ...students.map((id) => membershipClaim(id))])];
    assert.equal(productionDomain.resolveReviewCoverage('a', reviews, coverageRequirements, '2027-03',
      [universe(students)], () => true).reason, 'incomplete_history');
  }
  assert.equal(productionDomain.resolveExpectedStudentPeriodAssignments({
    kind: 'charge', familyId: 'a', period: '2027-03', chargeId: monthlyChargeId('a', '2027-03'), amountCents: 100,
  }, { ...assignmentEvidence(), verifyUniverse: () => true }).reason, 'incomplete_history');
  const valid = review('r', [rosterClaim(['s1']), membershipClaim('s1')]);
  for (const modifications of [
    { familyId: 'b' }, { period: '2027-04' }, { universe: 'wrong' },
    { fromMillis: marchStart + 1 }, { untilMillis: aprilStart - 1 },
    { evidenceRefs: [] }, { verifiedBy: '' },
  ]) {
    assert.equal(productionDomain.resolveReviewCoverage('a', [valid], coverageRequirements, '2027-03',
      [universe(['s1'], marchStart, aprilStart, modifications)]).kind, 'issue');
  }
});

test('coverage handles contiguous evidence, gaps, contradictions and exclusions', () => {
  const mid = at('2027-03-15');
  const first = review('r1', [rosterClaim(['s1'], marchStart, mid), membershipClaim('s1')]);
  const second = review('r2', [rosterClaim(['s1'], mid, aprilStart)]);
  const universes = [universe(['s1'], marchStart, mid, { id: 'u1' }),
    universe(['s1'], mid, aprilStart, { id: 'u2' })];
  assert.equal(coverage([first, second], universes).kind, 'covered');
  assert.equal(coverage([first, second], [universes[0], { ...universes[1], fromMillis: mid + 1 }]).reason, 'incomplete_history');
  assert.equal(coverage([first, review('r2', [rosterClaim(['s1'], mid + 1, aprilStart)])], universes).reason, 'incomplete_history');
  assert.equal(coverage([first, second, review('r3', [membershipClaim('s1', 'b')])], universes).reason, 'contradictory_history');
  assert.equal(coverage([first, second, review('r3', [
    membershipClaim('s1', 'b', mid, aprilStart),
  ])], universes).reason, 'contradictory_history');
  assert.equal(coverage([first, second], [{ ...universes[0], exclusions: ['unknown'] }, universes[1]]).reason, 'incomplete_history');
  assert.equal(coverage([first, second], universes, [{
    ...coverageRequirements[0], untilMillis: aprilStart + 1,
  }]).reason, 'incomplete_history');
  assert.equal(coverage([first, review('r2', [
    rosterClaim(['s2'], mid, aprilStart),
  ])], universes).reason, 'contradictory_history');
});

test('coverage resolves transfer at exact monthly cutoff, not later membership', () => {
  for (const [seconds, owner] of [[0, 'b'], [1, 'a'], [14 * 3600, 'a']]) {
    const transfer = marchStart + seconds * 1000;
    const claims = [
      rosterClaim(owner === 'a' ? ['s1'] : []),
      membershipClaim('s1', 'a', at('2027-02-01'), transfer),
      membershipClaim('s1', 'b', transfer, aprilStart),
    ];
    assert.equal(coverage([review('r', claims)], [universe(owner === 'a' ? ['s1'] : [])]).kind, 'covered');
  }
  assert.equal(coverage([review('r', [
    rosterClaim(['s1']), membershipClaim('s1', 'a', marchStart + 1, aprilStart),
  ])], [universe(['s1'])]).reason, 'incomplete_history');
});

test('assignments are derived from independently reviewed history for all outcomes', () => {
  const outcomes = [
    { kind: 'charge', familyId: 'a', period: '2027-03', chargeId: monthlyChargeId('a', '2027-03'), amountCents: 100 },
    { kind: 'full_waiver', familyId: 'a', period: '2027-03', subtotalCents: 100,
      waiverVersionId: 'w', responsibleId: 'admin', reason: 'approved' },
    { kind: 'skip', familyId: 'a', period: '2027-03', reason: 'withdrawn' },
  ];
  for (const outcome of outcomes) {
    const evidence = assignmentEvidence(outcome.kind === 'skip' ? {
      students: [studentHistory({ withdrawalDateMillis: marchStart })],
    } : {});
    const expected = resolveExpectedStudentPeriodAssignments(outcome, evidence);
    assert.equal(expected.kind, 'resolved');
    const assignment = {
      studentId: 's1', familyId: 'a', period: '2027-03',
      outcomeId: monthlyChargeId('a', '2027-03'), kind: outcome.kind,
      studentDecision: outcome.kind === 'skip' ? 'not_billable' : 'included',
      ...(outcome.kind === 'skip' ? { reasonCode: 'withdrawn' } : {}), evidenceRefs: ['saved'],
    };
    const { evidenceRefs, ...expectedAssignment } = assignment;
    assert.deepEqual(expected.assignments, [expectedAssignment]);
    assert.deepEqual(assertStudentPeriodAssignments([assignment], [outcome], [evidence]), { kind: 'valid' });
    assert.throws(() => assertStudentPeriodAssignments([], [outcome], [evidence]), /missing/);
    assert.throws(() => assertStudentPeriodAssignments([assignment, assignment], [outcome], [evidence]), /duplicated/);
    assert.throws(() => assertStudentPeriodAssignments([assignment, { ...assignment, studentId: 'extra' }], [outcome], [evidence]), /Unexpected/);
    assert.throws(() => assertStudentPeriodAssignments([{ ...assignment, familyId: 'b' }], [outcome], [evidence]), /incompatible/);
    assert.throws(() => assertStudentPeriodAssignments([{ ...assignment, outcomeId: 'other' }], [outcome], [evidence]), /incompatible/);
    assert.throws(() => assertStudentPeriodAssignments([{ ...assignment, evidenceRefs: [] }], [outcome], [evidence]), /invalid/);
    assert.equal(assertStudentPeriodAssignments([], [outcome], [{
      ...evidence, students: [],
    }]).reason, 'incomplete_history');
  }
});

test('skip cannot reserve a student economically responsible to another family', () => {
  const outcome = { kind: 'skip', familyId: 'a', period: '2027-03', reason: 'no students' };
  const evidence = assignmentEvidence({
    reviews: [review('r', [rosterClaim([]), membershipClaim('s1', 'b')])],
    universes: [universe([])], students: [],
  });
  assert.deepEqual(assertStudentPeriodAssignments([], [outcome], [evidence]), { kind: 'valid' });
  const incorrect = {
    studentId: 's1', familyId: 'a', period: '2027-03', outcomeId: monthlyChargeId('a', '2027-03'),
    kind: 'skip', studentDecision: 'not_billable', reasonCode: 'other_family', evidenceRefs: ['saved'],
  };
  assert.throws(() => assertStudentPeriodAssignments([incorrect], [outcome], [evidence]), /Unexpected/);
  assert.equal(assertStudentPeriodAssignments([], [outcome], []).reason, 'incomplete_history');
  assert.equal(assertStudentPeriodAssignments([], [], []).reason, 'incomplete_history');
  assert.equal(resolveExpectedStudentPeriodAssignments(outcome, {
    ...evidence, students: [studentHistory()],
  }).reason, 'contradictory_history');
  const bOutcome = { kind: 'charge', familyId: 'b', period: '2027-03', chargeId: monthlyChargeId('b', '2027-03'), amountCents: 100 };
  const bEvidence = {
    reviews: [{ ...review('rb', [
      rosterClaim(['s1'], marchStart, aprilStart, { universe: 'family-b' }), membershipClaim('s1', 'b'),
    ]), familyId: 'b' }],
    requirements: [{ ...coverageRequirements[0], universe: 'family-b' }],
    universes: [universe(['s1'], marchStart, aprilStart, {
      familyId: 'b', universe: 'family-b', scopeDescription: 'family-b economic roster for March',
    })],
    familyHistory: {
      familyId: 'b', createdAtMillis: at('2027-01-01'), historyFromMillis: at('2027-01-01'),
      historyThroughMillis: aprilStart, events: [{ effectiveAtMillis: at('2027-01-01'), status: 'active' }],
      evidenceRefs: ['family-history'],
    },
    students: [studentHistory({ memberships: [member('2027-02-01', 'b')] })],
  };
  const bAssignment = {
    ...incorrect, familyId: 'b', outcomeId: monthlyChargeId('b', '2027-03'),
    kind: 'charge', studentDecision: 'included', reasonCode: undefined,
  };
  assert.deepEqual(assertStudentPeriodAssignments([bAssignment], [outcome, bOutcome], [evidence, bEvidence]), { kind: 'valid' });
});

test('skip for an inactive family requires independent family status history', () => {
  const outcome = { kind: 'skip', familyId: 'a', period: '2027-03', reason: 'inactive' };
  const evidence = assignmentEvidence({ familyHistory: undefined });
  assert.equal(resolveExpectedStudentPeriodAssignments(outcome, evidence).reason, 'incomplete_history');
  const resolved = resolveExpectedStudentPeriodAssignments(outcome, {
    ...evidence, familyHistory: {
      familyId: 'a', evidenceRefs: ['family-history'],
      createdAtMillis: at('2027-01-01'), historyFromMillis: at('2027-01-01'),
      historyThroughMillis: aprilStart,
      events: [{ effectiveAtMillis: at('2027-01-01'), status: 'archived' }],
    },
  });
  assert.equal(resolved.kind, 'resolved');
  assert.equal(resolved.assignments[0].reasonCode, 'family_not_active');
});

test('all outcomes require family history and respect archive boundaries', () => {
  const outcomes = [
    { kind: 'charge', familyId: 'a', period: '2027-03', chargeId: monthlyChargeId('a', '2027-03'), amountCents: 100 },
    { kind: 'full_waiver', familyId: 'a', period: '2027-03', subtotalCents: 100,
      waiverVersionId: 'w', responsibleId: 'admin', reason: 'approved' },
    { kind: 'skip', familyId: 'a', period: '2027-03', reason: 'family archived' },
  ];
  const active = assignmentEvidence().familyHistory;
  const history = (events, overrides = {}) => ({ ...active, events, ...overrides });
  const activeEvent = { effectiveAtMillis: at('2027-01-01'), status: 'active' };
  for (const outcome of outcomes) {
    assert.equal(resolveExpectedStudentPeriodAssignments(outcome,
      assignmentEvidence({ familyHistory: undefined })).reason, 'incomplete_history');
    assert.equal(resolveExpectedStudentPeriodAssignments(outcome,
      assignmentEvidence({ familyHistory: history([activeEvent], { historyFromMillis: marchStart + 1 }) })).reason,
    'incomplete_history');
    assert.equal(resolveExpectedStudentPeriodAssignments(outcome,
      assignmentEvidence({ familyHistory: history([]) })).reason, 'incomplete_history');
    assert.equal(resolveExpectedStudentPeriodAssignments(outcome,
      assignmentEvidence({ familyHistory: history([activeEvent], { evidenceRefs: [] }) })).reason,
    'incomplete_history');
    assert.equal(resolveExpectedStudentPeriodAssignments(outcome,
      assignmentEvidence({ familyHistory: history([activeEvent], { familyId: 'other' }) })).reason,
    'incomplete_history');
    for (const effectiveAtMillis of [marchStart - 1, marchStart]) {
      const familyHistory = history([activeEvent, { effectiveAtMillis, status: 'archived' }]);
      const result = resolveExpectedStudentPeriodAssignments(outcome, assignmentEvidence({ familyHistory }));
      if (outcome.kind === 'skip') {
        assert.equal(result.kind, 'resolved');
        assert.equal(result.assignments[0].reasonCode, 'family_not_active');
      } else {
        assert.equal(result.reason, 'incompatible_decision');
      }
    }
    const activeResult = resolveExpectedStudentPeriodAssignments(outcome, assignmentEvidence());
    assert.equal(activeResult.kind === 'resolved', outcome.kind !== 'skip');
    const laterArchive = history([activeEvent, { effectiveAtMillis: marchStart + 1, status: 'archived' }]);
    const laterResult = resolveExpectedStudentPeriodAssignments(outcome, assignmentEvidence({ familyHistory: laterArchive }));
    assert.equal(laterResult.kind === 'resolved', outcome.kind !== 'skip');
  }
});

test('charge outcome references the deterministic family-period charge', () => {
  const outcome = { kind: 'charge', familyId: 'a', period: '2027-03',
    chargeId: monthlyChargeId('a', '2027-03'), amountCents: 100 };
  assert.doesNotThrow(() => assertFamilyPeriodResult(outcome));
  assert.throws(() => assertFamilyPeriodResult({ ...outcome, chargeId: 'another-charge' }), /deterministic/);
  assert.throws(() => resolveExpectedStudentPeriodAssignments(
    { ...outcome, chargeId: monthlyChargeId('b', '2027-03') }, assignmentEvidence(),
  ), /deterministic/);
});

test('a charge distinguishes included and independently evidenced non-billable students', () => {
  const outcome = { kind: 'charge', familyId: 'a', period: '2027-03', chargeId: monthlyChargeId('a', '2027-03'), amountCents: 100 };
  const evidence = assignmentEvidence({
    reviews: [review('r', [
      rosterClaim(['s1', 's2']), membershipClaim('s1'), membershipClaim('s2'),
    ])],
    universes: [universe(['s1', 's2'])],
    students: [studentHistory(), studentHistory({ studentId: 's2', withdrawalDateMillis: marchStart })],
  });
  const resolved = resolveExpectedStudentPeriodAssignments(outcome, evidence);
  assert.equal(resolved.kind, 'resolved');
  assert.deepEqual(resolved.assignments.map(({ studentId, studentDecision, reasonCode }) =>
    ({ studentId, studentDecision, reasonCode })), [
    { studentId: 's1', studentDecision: 'included', reasonCode: undefined },
    { studentId: 's2', studentDecision: 'not_billable', reasonCode: 'withdrawn' },
  ]);
});

test('continuity requires each earlier period resolved; issues remain pending', () => {
  const results = [
    { kind: 'charge', familyId: 'a', period: '2027-03', chargeId: monthlyChargeId('a', '2027-03'), amountCents: 100 },
    { kind: 'issue', familyId: 'a', period: '2027-04', reason: 'missing history' },
    { kind: 'full_waiver', familyId: 'a', period: '2027-05', subtotalCents: 100,
      waiverVersionId: 'w1', responsibleId: 'admin', reason: 'commission' },
  ];
  assert.deepEqual(findPendingFamilyPeriods('2027-03', '2027-06', results), ['2027-04']);
  results[1] = { kind: 'skip', familyId: 'a', period: '2027-04', reason: 'not eligible' };
  assert.deepEqual(findPendingFamilyPeriods('2027-03', '2027-06', results), []);
  assert.throws(() => findPendingFamilyPeriods('2027-03', '2027-06', [...results, results[0]]), /Duplicate/);
  assert.throws(() => findPendingFamilyPeriods('2027-03', '2027-06', [...results,
    { kind: 'skip', familyId: 'b', period: '2027-06', reason: 'other' }]), /one family/);
});

test('ordinary charges and rectifications cannot create debt before March 2027', () => {
  for (const period of ['2026-12', '2027-01', '2027-02', 'bad']) {
    assert.throws(() => assertOrdinaryDebtPeriod(period), /before 2027-03/);
    assert.throws(() => assertFamilyPeriodResult({
      kind: 'charge', familyId: 'a', period, chargeId: 'c', amountCents: 100,
    }));
    assert.throws(() => assertFamilyPeriodResult({
      kind: 'skip', familyId: 'a', period, reason: 'not eligible',
    }));
  }
  assert.doesNotThrow(() => assertOrdinaryDebtPeriod('2027-03'));
  assert.throws(() => assertFamilyPeriodResult({
    kind: 'charge', familyId: 'a', period: '2027-03', chargeId: 'c', amountCents: 0,
  }), /positive safe/);
  assert.throws(() => assertFamilyPeriodResult({
    kind: 'full_waiver', familyId: 'a', period: '2027-03', subtotalCents: 100,
    waiverVersionId: 'w1', responsibleId: 'admin', reason: '',
  }), /invalid/);
});
