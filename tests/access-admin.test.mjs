import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const {
  validateAccessInput,
  normalizeEmail,
  getEmailHash,
} = require('../functions/lib/access/access-admin.js');

const validFamily = {
  email: 'Familia@Example.com',
  accessType: 'family',
  status: 'active',
  permissions: ['family.read', 'treasury.read'],
  reason: 'Alta presencial verificada',
};

test('normalizes email before authorization', () => {
  assert.equal(normalizeEmail('  Familia@Example.COM '), 'familia@example.com');
});

test('generates a deterministic hash from normalized email', () => {
  assert.equal(
    getEmailHash(' Familia@Example.COM '),
    getEmailHash('familia@example.com'),
  );
  assert.match(getEmailHash('familia@example.com'), /^[a-f0-9]{64}$/);
});

test('accepts authorization without an existing Firebase UID', () => {
  const result = validateAccessInput(validFamily);
  assert.equal(result.email, 'familia@example.com');
  assert.equal(result.status, 'active');
  assert.deepEqual(result.categoryIds, []);
  assert.equal('uid' in result, false);
});

test('accepts a coach only with assigned categories', () => {
  const result = validateAccessInput({
    email: 'entrenador@example.com',
    accessType: 'coach',
    status: 'active',
    permissions: ['attendance.manage'],
    categoryIds: ['cat2015'],
    reason: 'Asignación de entrenador',
  });

  assert.deepEqual(result.categoryIds, ['cat2015']);
});

test('rejects administrator access type', () => {
  assert.throws(
    () => validateAccessInput({ ...validFamily, accessType: 'admin' }),
    { code: 'invalid-argument' },
  );
});

test('rejects permissions outside the access type allowlist', () => {
  assert.throws(
    () => validateAccessInput({
      ...validFamily,
      permissions: ['treasury.manage'],
    }),
    { code: 'permission-denied' },
  );
});

test('rejects category assignments for non-coaches', () => {
  assert.throws(
    () => validateAccessInput({
      ...validFamily,
      categoryIds: ['cat2015'],
    }),
    { code: 'invalid-argument' },
  );
});

test('rejects coaches without categories', () => {
  assert.throws(
    () => validateAccessInput({
      email: 'entrenador@example.com',
      accessType: 'coach',
      status: 'active',
      permissions: ['attendance.manage'],
      reason: 'Alta de entrenador',
    }),
    { code: 'invalid-argument' },
  );
});

test('requires a meaningful audit reason', () => {
  assert.throws(
    () => validateAccessInput({ ...validFamily, reason: 'abc' }),
    { code: 'invalid-argument' },
  );
});

test('rejects duplicate permissions and unsupported fields', () => {
  assert.throws(
    () => validateAccessInput({
      ...validFamily,
      permissions: ['family.read', 'family.read'],
    }),
    { code: 'invalid-argument' },
  );

  assert.throws(
    () => validateAccessInput({ ...validFamily, uid: 'unexpected-uid' }),
    { code: 'invalid-argument' },
  );
});

test('rejects invalid email addresses', () => {
  for (const email of ['', 'sin-arroba', 'a @example.com', 'a@b']) {
    assert.throws(
      () => validateAccessInput({ ...validFamily, email }),
      { code: 'invalid-argument' },
    );
  }
});

test('accepts revocation without category assignments', () => {
  const result = validateAccessInput({
    email: 'entrenador@example.com',
    accessType: 'coach',
    status: 'revoked',
    permissions: [],
    categoryIds: [],
    reason: 'Finalizó su colaboración',
  });

  assert.equal(result.status, 'revoked');
});

test('allows independent family and coach assignments for the same email', () => {
  const family = validateAccessInput(validFamily);
  const coach = validateAccessInput({
    email: validFamily.email,
    accessType: 'coach',
    status: 'active',
    permissions: ['attendance.manage'],
    categoryIds: ['cat2015'],
    reason: 'Asignación deportiva autorizada',
  });

  assert.equal(family.email, coach.email);
  assert.notEqual(family.accessType, coach.accessType);
});
