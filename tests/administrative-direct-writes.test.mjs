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
  const calls = [];
  const firestore = new Proxy({}, {
    get(_target, name) {
      if (name === 'Timestamp') return class Timestamp {};
      if (name === 'collection') return () => ({});
      if (name === 'doc') return () => ({ id: '0123456789abcdefghij' });
      return () => { throw new Error(`Unexpected Firestore call: ${String(name)}`); };
    },
  });
  const mockedRequire = (name) => {
    if (name === 'firebase/firestore') return firestore;
    if (name === 'firebase/functions') return {
      getFunctions: () => ({}),
      httpsCallable: (_functions, callableName) => async (payload) => {
        calls.push({ callableName, payload });
        return {
          data: callableName === 'createAdministrativeStudent'
            ? { studentId: 'server-generated-student-id' }
            : { familyId: 'server-generated-family-id', status: payload.status },
        };
      },
    };
    if (name.includes('firebase/config')) return { auth: { currentUser: { uid: 'admin-user' }, app: {} }, db: {} };
    if (name.includes('resolved-access.service')) return {
      hasAdministrativeProfileRole: async () => true,
      resolveMyAccess: async () => ({ guardianId: null }),
    };
    if (name.includes('family-lifecycle') || name.includes('administrative-student-lifecycle')) return {};
    throw new Error(`Unexpected module: ${name}`);
  };
  new Function('require', 'module', 'exports', compile(source(path)))(
    mockedRequire, module, module.exports,
  );
  return { ...module.exports, calls };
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

test('family creation delegates to the server callable and returns its family ID', async () => {
  const familyId = await families.createFamily('Familia González', 'active', '0123456789abcdefghij');
  assert.equal(familyId, 'server-generated-family-id');
  assert.deepEqual(families.calls, [{
    callableName: 'createFamily',
    payload: { displayName: 'Familia González', status: 'active', idempotencyKey: '0123456789abcdefghij' },
  }]);
});

test('student creation delegates to the server callable and updates remain blocked', async () => {
  const studentId = await students.createAdministrativeStudent({
    familyId: 'family-a',
    firstName: 'Alba',
    lastName: 'Test',
    categoryId: 'cat2017',
    status: 'active',
    enrollmentDate: { toMillis: () => 1772380800000 },
  }, '0123456789abcdefghij');
  assert.equal(studentId, 'server-generated-student-id');
  assert.deepEqual(students.calls, [{
    callableName: 'createAdministrativeStudent',
    payload: {
      familyId: 'family-a',
      firstName: 'Alba',
      lastName: 'Test',
      categoryId: 'cat2017',
      status: 'active',
      enrollmentDateMillis: 1772380800000,
      idempotencyKey: '0123456789abcdefghij',
    },
  }]);

  for (const changes of [{ familyId: 'other' }, { status: 'withdrawn' }, { enrollmentDate: 1 }, { withdrawalDate: 1 }, {}]) {
    await assert.rejects(students.updateAdministrativeStudent('student-a', changes), {
      message: students.STUDENT_UPDATE_BLOCKED_MESSAGE,
    });
  }
});

test('family create handler navigates after callable success', async () => {
  let error;
  let navigated = false;
  const handler = screenHandler('app/admin/families/new.tsx', 'handleCreate', {
    saving: false, setSaving() {}, setError(value) { error = value; }, status: 'archived',
    displayName: ' Familia Test ',
    createFamily: async () => 'new-family-id', getFamilyErrorMessage: (value) => value.message,
    createFamilyIdempotencyKey: () => '0123456789abcdefghij',
    idempotencyKey: { current: null },
    router: { replace() { navigated = true; } },
  });
  await handler();
  assert.equal(error, null);
  assert.equal(navigated, true);
});

test('student creation returns to its family list and updates remain blocked', async () => {
  let destination = null;
  let createdValues = null;
  const create = screenHandler('app/admin/families/[familyId]/students/new.tsx', 'handleCreate', {
    setSaving() {},
    createAdministrativeStudent: async (values, idempotencyKey) => {
      createdValues = { values, idempotencyKey };
      return 'student-a';
    },
    createAdministrativeStudentIdempotencyKey: () => '0123456789abcdefghij',
    idempotencyKey: { current: null },
    router: { replace(value) { destination = value; } },
    familyId: 'family-a',
  });
  const values = { familyId: 'family-a', firstName: 'Alba' };
  await create(values);
  assert.deepEqual(createdValues, {
    values,
    idempotencyKey: '0123456789abcdefghij',
  });
  assert.equal(destination, '/admin/families/family-a/students');

  const savedStates = [];
  let reloaded = false;
  const update = screenHandler('app/admin/families/[familyId]/students/[studentId].tsx', 'handleUpdate', {
    student: { id: 'student-a' }, family: { id: 'family-a' }, setSaving() {},
    setSaved(value) { savedStates.push(value); },
    updateAdministrativeStudent: students.updateAdministrativeStudent,
    loadData() { reloaded = true; },
  });
  await assert.rejects(update({}), { message: students.STUDENT_UPDATE_BLOCKED_MESSAGE });
  assert.deepEqual(savedStates, [false]);
  assert.equal(reloaded, false);
});
