import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import ts from 'typescript';

function source(path) {
  return readFileSync(new URL(`../${path}`, import.meta.url), 'utf8');
}

function compile(code) {
  return ts.transpileModule(code, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;
}

function loadService(path) {
  const module = { exports: {} };
  const firestore = new Proxy({}, {
    get(_target, name) {
      if (name === 'Timestamp') return class Timestamp {};
      return () => { throw new Error(`Unexpected Firestore call: ${String(name)}`); };
    },
  });
  const mockedRequire = (name) => {
    if (name === 'firebase/firestore') return firestore;
    if (name === 'firebase/functions') return {};
    if (name.includes('firebase/config')) return { auth: {}, db: {} };
    if (name.includes('family-lifecycle') || name.includes('administrative-student-lifecycle')) return {};
    throw new Error(`Unexpected module: ${name}`);
  };
  new Function('require', 'module', 'exports', compile(source(path)))(
    mockedRequire, module, module.exports,
  );
  return module.exports;
}

function screenHandler(path, name, dependencies) {
  const text = source(path);
  const file = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  let handler;
  function visit(node) {
    if (ts.isFunctionDeclaration(node) && node.name?.text === name) handler = node.getText(file);
    ts.forEachChild(node, visit);
  }
  visit(file);
  assert.ok(handler, `Missing screen handler ${name}`);
  const names = Object.keys(dependencies);
  return new Function(...names, `${compile(handler)}; return ${name};`)(...Object.values(dependencies));
}

const families = loadService('features/families/services/families.service.ts');
const students = loadService('features/students/services/administrative-students.service.ts');

test('direct family and student services reject before any Firestore call', async () => {
  for (const status of ['active', 'archived']) {
    await assert.rejects(families.createFamily(status), { message: families.FAMILY_CREATION_BLOCKED_MESSAGE });
  }
  await assert.rejects(students.createAdministrativeStudent({}), { message: students.STUDENT_WRITE_BLOCKED_MESSAGE });
  for (const changes of [{ familyId: 'other' }, { status: 'withdrawn' }, { enrollmentDate: 1 }, { withdrawalDate: 1 }, {}]) {
    await assert.rejects(students.updateAdministrativeStudent('student-a', changes), {
      message: students.STUDENT_WRITE_BLOCKED_MESSAGE,
    });
  }
});

test('family create handler displays rejection instead of navigating', async () => {
  let error;
  let navigated = false;
  const handler = screenHandler('app/admin/families/new.tsx', 'handleCreate', {
    saving: false, setSaving() {}, setError(value) { error = value; }, status: 'archived',
    createFamily: families.createFamily, getFamilyErrorMessage: (value) => value.message,
    router: { replace() { navigated = true; } },
  });
  await handler();
  assert.equal(error, families.FAMILY_CREATION_BLOCKED_MESSAGE);
  assert.equal(navigated, false);
});

test('student handlers propagate rejection without navigation or saved state', async () => {
  let navigated = false;
  const create = screenHandler('app/admin/families/[familyId]/students/new.tsx', 'handleCreate', {
    setSaving() {}, createAdministrativeStudent: students.createAdministrativeStudent,
    router: { replace() { navigated = true; } }, familyId: 'family-a',
  });
  await assert.rejects(create({}), { message: students.STUDENT_WRITE_BLOCKED_MESSAGE });
  assert.equal(navigated, false);

  const savedStates = [];
  let reloaded = false;
  const update = screenHandler('app/admin/families/[familyId]/students/[studentId].tsx', 'handleUpdate', {
    student: { id: 'student-a' }, family: { id: 'family-a' }, setSaving() {},
    setSaved(value) { savedStates.push(value); },
    updateAdministrativeStudent: students.updateAdministrativeStudent,
    loadData() { reloaded = true; },
  });
  await assert.rejects(update({}), { message: students.STUDENT_WRITE_BLOCKED_MESSAGE });
  assert.deepEqual(savedStates, [false]);
  assert.equal(reloaded, false);
});
