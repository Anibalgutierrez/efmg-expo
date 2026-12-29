import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);

const {
  isAccessRecord,
  isActiveAccess,
  hasPermission,
  isEFMGAdminAuthorization,
  hasEFMGAdminPermission,
  canAccessFamily,
  canAccessAssignedCategory,
} = require(process.env.EFMG_FUNCTIONS_OUTPUT_DIR
  ? `${process.env.EFMG_FUNCTIONS_OUTPUT_DIR}/access/access-policy.js`
  : '../functions/lib/access/access-policy.js');

const familyAssignment = {
  accessType: 'family',
  status: 'active',
  permissions: ['family.read', 'family.contact.update'],
  categoryIds: [],
};

const coachAssignment = {
  accessType: 'coach',
  status: 'active',
  permissions: ['attendance.manage', 'students.read'],
  categoryIds: ['cat2015', 'cat2016'],
};

const multiAccess = {
  uid: 'person-1',
  assignments: [familyAssignment, coachAssignment],
  guardianId: 'guardian-profile-42',
};

test('validates multiple independent assignments', () => {
  assert.equal(isAccessRecord(multiAccess), true);
  assert.equal(isActiveAccess(multiAccess), true);
  assert.equal(isAccessRecord(null), false);
  assert.equal(
    isAccessRecord({ ...multiAccess, assignments: 'family' }),
    false,
  );
  assert.equal(
    isAccessRecord({
      uid: 'fake-admin',
      assignments: [{
        accessType: 'admin',
        status: 'active',
        permissions: [],
        categoryIds: [],
      }],
    }),
    false,
  );
});

test('rejects duplicate assignments of the same function', () => {
  assert.equal(
    isAccessRecord({
      uid: 'person-1',
      assignments: [familyAssignment, familyAssignment],
    }),
    false,
  );
});

test('revoking one assignment preserves the others', () => {
  const access = {
    uid: 'person-1',
    assignments: [
      { ...familyAssignment, status: 'revoked', permissions: [] },
      coachAssignment,
    ],
  };

  assert.equal(isActiveAccess(access), true);
  assert.equal(hasPermission(access, 'family.read'), false);
  assert.equal(hasPermission(access, 'attendance.manage'), true);
});

test('all revoked assignments mean no active access', () => {
  const access = {
    uid: 'person-1',
    assignments: [
      { ...familyAssignment, status: 'revoked' },
      { ...coachAssignment, status: 'revoked' },
    ],
  };

  assert.equal(isActiveAccess(access), false);
  assert.equal(hasPermission(access, 'family.read'), false);
});

test('permissions are resolved across active assignments only', () => {
  assert.equal(hasPermission(multiAccess, 'family.read'), true);
  assert.equal(hasPermission(multiAccess, 'attendance.manage'), true);
  assert.equal(hasPermission(multiAccess, 'treasury.manage'), false);

  const revokedFamily = {
    uid: 'person-1',
    assignments: [
      { ...familyAssignment, status: 'revoked' },
      coachAssignment,
    ],
  };

  assert.equal(hasPermission(revokedFamily, 'family.read'), false);
  assert.equal(hasPermission(revokedFamily, 'attendance.manage'), true);
});

test('administrative permissions require a valid EFMG 2.0 server record', () => {
  const authorization = {
    uid: 'admin-1',
    status: 'active',
    permissions: ['access.manage', 'treasury.rates.manage', 'treasury.ledger.read'],
    schemaVersion: 1,
  };

  assert.equal(isEFMGAdminAuthorization(authorization, 'admin-1'), true);
  assert.equal(hasEFMGAdminPermission(authorization, 'admin-1', 'access.manage'), true);
  assert.equal(hasEFMGAdminPermission(authorization, 'admin-1', 'treasury.ledger.read'), true);
  assert.equal(hasEFMGAdminPermission(authorization, 'admin-1', 'treasury.payments.record'), false);
  assert.equal(hasEFMGAdminPermission(authorization, 'other-user', 'access.manage'), false);
  assert.equal(hasEFMGAdminPermission({ ...authorization, status: 'revoked' }, 'admin-1', 'access.manage'), false);
  assert.equal(hasEFMGAdminPermission({ ...authorization, permissions: ['*'] }, 'admin-1', 'access.manage'), false);
  assert.equal(hasEFMGAdminPermission(null, 'admin-1', 'access.manage'), false);
  assert.equal(hasPermission(multiAccess, 'treasury.manage'), false);
});

test('family access uses the resolved guardianId independently of assignments and UID', () => {
  const link = {
    familyId: 'family-1',
    guardianId: 'guardian-profile-42',
    status: 'active',
  };

  assert.equal(canAccessFamily(multiAccess, 'family-1', link), true);
  assert.equal(canAccessFamily(multiAccess, 'family-2', link), false);
  assert.equal(canAccessFamily({
    uid: 'auth-uid-different',
    assignments: [],
    guardianId: 'guardian-profile-42',
  }, 'family-1', link), true);
  assert.equal(canAccessFamily({
    uid: 'person-1',
    assignments: [],
    guardianId: null,
  }, 'family-1', { ...link, guardianId: 'person-1' }), false);
  assert.equal(
    canAccessFamily(multiAccess, 'family-1', {
      ...link,
      guardianId: 'another-person',
    }),
    false,
  );

  const coachOnly = {
    uid: 'person-1',
    assignments: [coachAssignment],
    guardianId: null,
  };

  assert.equal(canAccessFamily(coachOnly, 'family-1', link), false);
});

test('coach access requires a coach assignment, category and permission', () => {
  assert.equal(
    canAccessAssignedCategory(multiAccess, 'cat2015', 'attendance.manage'),
    true,
  );
  assert.equal(
    canAccessAssignedCategory(multiAccess, 'cat2017', 'attendance.manage'),
    false,
  );
  assert.equal(
    canAccessAssignedCategory(multiAccess, 'cat2015', 'treasury.manage'),
    false,
  );

  const familyOnly = {
    uid: 'person-1',
    assignments: [familyAssignment],
  };

  assert.equal(
    canAccessAssignedCategory(familyOnly, 'cat2015', 'attendance.manage'),
    false,
  );
});

test('publisher and collaborator do not inherit other assignments', () => {
  const access = {
    uid: 'person-1',
    assignments: [
      {
        accessType: 'publisher',
        status: 'active',
        permissions: ['feed.publish'],
        categoryIds: [],
      },
      {
        accessType: 'collaborator',
        status: 'active',
        permissions: ['payments.verify'],
        categoryIds: [],
      },
    ],
  };

  assert.equal(hasPermission(access, 'feed.publish'), true);
  assert.equal(hasPermission(access, 'payments.verify'), true);
  assert.equal(hasPermission(access, 'users.manage'), false);
});
