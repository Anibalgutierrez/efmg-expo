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
const domainPath = resolve(repositoryRoot, 'functions/src/treasury/family-charge-problem.ts');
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
  familyChargeProblemId,
  assertFamilyChargeProblem,
  buildFamilyChargeProblem,
  resolveFamilyChargeProblem,
  addStudentToProblem,
  isProblemOpen,
  isProblemResolved,
  problemStudentIds,
} = domainModule.exports;

test('familyChargeProblemId creates deterministic id', () => {
  const id = familyChargeProblemId('family-a', '2027-03');
  assert.equal(id, 'family-a_2027-03');
});

test('familyChargeProblemId rejects invalid family id', () => {
  assert.throws(() => familyChargeProblemId('', '2027-03'), /valid family id/);
});

test('buildFamilyChargeProblem creates open problem', () => {
  const problem = buildFamilyChargeProblem(
    'family-a',
    '2027-03',
    [
      { studentId: 'student-1', reason: 'No fee configuration', detectedAt: '2027-03-01T00:00:00Z' },
    ],
    'admin-1',
    '2027-03-01T00:00:00Z',
  );

  assert.equal(problem.id, 'family-a_2027-03');
  assert.equal(problem.familyId, 'family-a');
  assert.equal(problem.period, '2027-03');
  assert.equal(problem.status, 'open');
  assert.equal(problem.students.length, 1);
  assert.equal(problem.students[0].studentId, 'student-1');
});

test('assertFamilyChargeProblem accepts valid problem', () => {
  const problem = buildFamilyChargeProblem(
    'family-a',
    '2027-03',
    [
      { studentId: 'student-1', reason: 'No fee configuration', detectedAt: '2027-03-01T00:00:00Z' },
    ],
    'admin-1',
    '2027-03-01T00:00:00Z',
  );
  assert.doesNotThrow(() => assertFamilyChargeProblem(problem));
});

test('resolveFamilyChargeProblem resolves problem', () => {
  const problem = buildFamilyChargeProblem(
    'family-a',
    '2027-03',
    [
      { studentId: 'student-1', reason: 'No fee configuration', detectedAt: '2027-03-01T00:00:00Z' },
    ],
    'admin-1',
    '2027-03-01T00:00:00Z',
  );

  const resolved = resolveFamilyChargeProblem(problem, 'admin-2', '2027-03-15T00:00:00Z');

  assert.equal(resolved.status, 'resolved');
  assert.equal(resolved.resolvedBy, 'admin-2');
  assert.equal(resolved.resolvedAt, '2027-03-15T00:00:00Z');
});

test('resolveFamilyChargeProblem preserves history', () => {
  const problem = buildFamilyChargeProblem(
    'family-a',
    '2027-03',
    [
      { studentId: 'student-1', reason: 'No fee configuration', detectedAt: '2027-03-01T00:00:00Z' },
    ],
    'admin-1',
    '2027-03-01T00:00:00Z',
  );

  const resolved = resolveFamilyChargeProblem(problem, 'admin-2', '2027-03-15T00:00:00Z');

  assert.equal(resolved.createdAt, '2027-03-01T00:00:00Z');
  assert.equal(resolved.createdBy, 'admin-1');
  assert.equal(resolved.students.length, 1);
  assert.equal(resolved.students[0].reason, 'No fee configuration');
});

test('addStudentToProblem adds new student', () => {
  const problem = buildFamilyChargeProblem(
    'family-a',
    '2027-03',
    [
      { studentId: 'student-1', reason: 'No fee configuration', detectedAt: '2027-03-01T00:00:00Z' },
    ],
    'admin-1',
    '2027-03-01T00:00:00Z',
  );

  const updated = addStudentToProblem(
    problem,
    'student-2',
    'No fee configuration',
    '2027-03-02T00:00:00Z',
  );

  assert.equal(updated.students.length, 2);
  assert.equal(updated.students[1].studentId, 'student-2');
  assert.equal(updated.students[1].reason, 'No fee configuration');
});

test('addStudentToProblem does not duplicate student', () => {
  const problem = buildFamilyChargeProblem(
    'family-a',
    '2027-03',
    [
      { studentId: 'student-1', reason: 'No fee configuration', detectedAt: '2027-03-01T00:00:00Z' },
    ],
    'admin-1',
    '2027-03-01T00:00:00Z',
  );

  const updated = addStudentToProblem(
    problem,
    'student-1',
    'No fee configuration',
    '2027-03-02T00:00:00Z',
  );

  assert.equal(updated.students.length, 1);
});

test('isProblemOpen and isProblemResolved', () => {
  const open = buildFamilyChargeProblem(
    'family-a',
    '2027-03',
    [
      { studentId: 'student-1', reason: 'No fee configuration', detectedAt: '2027-03-01T00:00:00Z' },
    ],
    'admin-1',
    '2027-03-01T00:00:00Z',
  );

  assert.equal(isProblemOpen(open), true);
  assert.equal(isProblemResolved(open), false);

  const resolved = resolveFamilyChargeProblem(open, 'admin-2', '2027-03-15T00:00:00Z');
  assert.equal(isProblemOpen(resolved), false);
  assert.equal(isProblemResolved(resolved), true);
});

test('problemStudentIds returns all student ids', () => {
  const problem = buildFamilyChargeProblem(
    'family-a',
    '2027-03',
    [
      { studentId: 'student-1', reason: 'No fee configuration', detectedAt: '2027-03-01T00:00:00Z' },
      { studentId: 'student-2', reason: 'No fee configuration', detectedAt: '2027-03-01T00:00:00Z' },
    ],
    'admin-1',
    '2027-03-01T00:00:00Z',
  );

  assert.deepEqual(problemStudentIds(problem), ['student-1', 'student-2']);
});


test('new reason for an existing student is preserved', () => {
  const problem = buildFamilyChargeProblem(
    'family-a',
    '2027-03',
    [{ studentId: 'student-1', reason: 'Missing general fee', detectedAt: '2027-03-01T00:00:00Z' }],
    'admin-1',
    '2027-03-01T00:00:00Z',
  );

  const updated = addStudentToProblem(
    problem,
    'student-1',
    'Missing individual fee',
    '2027-03-02T00:00:00Z',
  );

  assert.equal(updated.students.length, 2);
  assert.equal(updated.students[1].reason, 'Missing individual fee');
});

test('same open issue is idempotent', () => {
  const problem = buildFamilyChargeProblem(
    'family-a',
    '2027-03',
    [{ studentId: 'student-1', reason: 'Missing fee', detectedAt: '2027-03-01T00:00:00Z' }],
    'admin-1',
    '2027-03-01T00:00:00Z',
  );

  const updated = addStudentToProblem(
    problem,
    'student-1',
    'Missing fee',
    '2027-03-02T00:00:00Z',
  );

  assert.equal(updated, problem);
});

test('new issue after resolution reopens problem and preserves resolution history', () => {
  const problem = buildFamilyChargeProblem(
    'family-a',
    '2027-03',
    [{ studentId: 'student-1', reason: 'Missing fee', detectedAt: '2027-03-01T00:00:00Z' }],
    'admin-1',
    '2027-03-01T00:00:00Z',
  );

  const resolved = resolveFamilyChargeProblem(problem, 'admin-2', '2027-03-15T00:00:00Z');
  const reopened = addStudentToProblem(
    resolved,
    'student-1',
    'Invalid fee configuration',
    '2027-03-20T00:00:00Z',
  );

  assert.equal(reopened.status, 'open');
  assert.equal(reopened.resolvedBy, undefined);
  assert.equal(reopened.resolvedAt, undefined);
  assert.equal(reopened.students.length, 2);
  assert.deepEqual(reopened.resolutionHistory, [
    { resolvedBy: 'admin-2', resolvedAt: '2027-03-15T00:00:00Z' },
  ]);
});

test('a resolved problem cannot be resolved a second time', () => {
  const problem = buildFamilyChargeProblem(
    'family-a',
    '2027-03',
    [{ studentId: 'student-1', reason: 'Missing fee', detectedAt: '2027-03-01T00:00:00Z' }],
    'admin-1',
    '2027-03-01T00:00:00Z',
  );

  const resolved = resolveFamilyChargeProblem(problem, 'admin-2', '2027-03-15T00:00:00Z');

  assert.throws(
    () => resolveFamilyChargeProblem(resolved, 'admin-3', '2027-03-16T00:00:00Z'),
    /cannot be resolved again/,
  );
});

test('assertFamilyChargeProblem rejects resolved problem without resolver metadata', () => {
  const problem = buildFamilyChargeProblem(
    'family-a',
    '2027-03',
    [{ studentId: 'student-1', reason: 'Missing fee', detectedAt: '2027-03-01T00:00:00Z' }],
    'admin-1',
    '2027-03-01T00:00:00Z',
  );

  assert.throws(
    () => assertFamilyChargeProblem({ ...problem, status: 'resolved' }),
    /resolver id/,
  );
});
