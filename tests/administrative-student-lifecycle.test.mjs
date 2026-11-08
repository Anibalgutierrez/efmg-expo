import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { test } from 'node:test';
import ts from 'typescript';

const require = createRequire(new URL('../functions/package.json', import.meta.url));
const {
  isStudentEligibleForPeriod,
  periodStartMillis,
} = require('./../functions/lib/treasury/monthly-charges-domain.js');

const lifecycleSource = readFileSync(
  new URL('../features/students/utils/administrative-student-lifecycle.ts', import.meta.url),
  'utf8',
);
const lifecycleModule = { exports: {} };
const lifecycleOutput = ts.transpileModule(lifecycleSource, {
  compilerOptions: {
    module: ts.ModuleKind.CommonJS,
    target: ts.ScriptTarget.ES2022,
  },
});
new Function('exports', 'module', lifecycleOutput.outputText)(
  lifecycleModule.exports,
  lifecycleModule,
);
const {
  assertAdministrativeStudentLifecycle,
  normalizeArgentinaCalendarDateMillis,
} = lifecycleModule.exports;
const familyLifecycleSource = readFileSync(
  new URL('../features/families/utils/family-lifecycle.ts', import.meta.url),
  'utf8',
);
const familyLifecycleModule = { exports: {} };
const familyLifecycleOutput = ts.transpileModule(familyLifecycleSource, {
  compilerOptions: {
    module: ts.ModuleKind.CommonJS,
    target: ts.ScriptTarget.ES2022,
  },
});
new Function('exports', 'module', familyLifecycleOutput.outputText)(
  familyLifecycleModule.exports,
  familyLifecycleModule,
);
const { assertFamilyStatusTransition } = familyLifecycleModule.exports;

function formTimestamp(date) {
  return Date.parse(`${date}T12:00:00-03:00`);
}

test('normalizes form dates to Buenos Aires calendar-day boundaries for monthly eligibility', () => {
  const enrollmentDateMillis = normalizeArgentinaCalendarDateMillis(formTimestamp('2027-04-01'));
  const withdrawalFirstDayMillis = normalizeArgentinaCalendarDateMillis(formTimestamp('2027-05-01'));
  const withdrawalSecondDayMillis = normalizeArgentinaCalendarDateMillis(formTimestamp('2027-05-02'));

  assert.equal(enrollmentDateMillis, periodStartMillis('2027-04'));
  assert.equal(withdrawalFirstDayMillis, periodStartMillis('2027-05'));
  assert.equal(
    isStudentEligibleForPeriod({
      familyId: 'family-a',
      status: 'active',
      enrollmentDateMillis,
    }, 'family-a', '2027-04'),
    false,
  );
  assert.equal(
    isStudentEligibleForPeriod({
      familyId: 'family-a',
      status: 'withdrawn',
      enrollmentDateMillis: periodStartMillis('2027-03'),
      withdrawalDateMillis: withdrawalFirstDayMillis,
    }, 'family-a', '2027-05'),
    false,
  );
  assert.equal(
    isStudentEligibleForPeriod({
      familyId: 'family-a',
      status: 'withdrawn',
      enrollmentDateMillis: periodStartMillis('2027-03'),
      withdrawalDateMillis: withdrawalSecondDayMillis,
    }, 'family-a', '2027-05'),
    true,
  );
});

test('student lifecycle validation requires a withdrawal date and rejects dates before enrollment', () => {
  assert.throws(
    () => assertAdministrativeStudentLifecycle('withdrawn', formTimestamp('2027-04-01')),
    /must include a withdrawal date/,
  );
  assert.throws(
    () => assertAdministrativeStudentLifecycle(
      'active',
      formTimestamp('2027-04-02'),
      formTimestamp('2027-04-01'),
    ),
    /cannot be earlier/,
  );
  assert.doesNotThrow(() => assertAdministrativeStudentLifecycle(
    'withdrawn',
    formTimestamp('2027-04-01'),
    formTimestamp('2027-04-01'),
  ));
});

test('legacy archived families without archivedAt cannot be reactivated automatically', () => {
  assert.throws(
    () => assertFamilyStatusTransition('archived', undefined, 'active'),
    /cannot be reactivated automatically/,
  );
  assert.doesNotThrow(() => assertFamilyStatusTransition('archived', {}, 'active'));
});
