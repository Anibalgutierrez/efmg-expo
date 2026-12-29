import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';

const require = createRequire(new URL('../functions/package.json', import.meta.url));
const outputDirectory = process.env.EFMG_FUNCTIONS_OUTPUT_DIR
  ?? fileURLToPath(new URL('../functions/lib/', import.meta.url));
const { resolveMyAccessHandler } = require(
  `${outputDirectory.replace(/[\\/]+$/, '')}/access/access-admin.js`,
);

function createDb(documents) {
  const ref = (collection, id) => ({ path: `${collection}/${id}` });
  return {
    collection(name) {
      return {
        doc(id = 'generated') {
          return ref(name, id);
        },
      };
    },
    async runTransaction(callback) {
      return callback({
        async get(documentRef) {
          const value = documents.get(documentRef.path);
          return {
            exists: value !== undefined,
            data: () => value,
          };
        },
      });
    },
  };
}

async function resolveWithDocuments(documents) {
  const uid = 'guardian-uid';
  return resolveMyAccessHandler(
    {
      auth: {
        uid,
        token: {
          email: 'guardian@example.test',
          email_verified: true,
          firebase: { sign_in_provider: 'google.com' },
        },
      },
    },
    createDb(documents),
    async (requestedUid) => ({
      uid: requestedUid,
      email: 'guardian@example.test',
      emailVerified: true,
      disabled: false,
      providerData: [{ providerId: 'google.com' }],
    }),
  );
}

function linkedDocuments({
  linkStatus = 'active',
  reverseUid = 'guardian-uid',
  reverseStatus = 'active',
  reverseOperationId = 'operation-1',
} = {}) {
  return new Map([
    ['guardianAccountLinks/guardian-uid', {
      uid: 'guardian-uid',
      guardianId: 'guardian-profile',
      status: linkStatus,
      verifiedEmailHash: 'a'.repeat(64),
      lastOperationId: 'operation-1',
    }],
    ['guardianActiveAccountByGuardian/guardian-profile', {
      guardianId: 'guardian-profile',
      uid: reverseUid,
      status: reverseStatus,
      lastOperationId: reverseOperationId,
    }],
    ['guardians/guardian-profile', {
      id: 'guardian-profile',
      status: 'active',
    }],
  ]);
}

test('family access requires both active UID and reverse guardian indexes to agree', async (t) => {
  await t.test('returns the guardian only for a matching pair of active indexes', async () => {
    const result = await resolveWithDocuments(linkedDocuments());
    assert.equal(result.guardianId, 'guardian-profile');
  });

  await t.test('rejects a missing reverse index', async () => {
    const documents = linkedDocuments();
    documents.delete('guardianActiveAccountByGuardian/guardian-profile');
    const result = await resolveWithDocuments(documents);
    assert.equal(result.guardianId, null);
  });

  await t.test('rejects a reverse index pointing to a different UID', async () => {
    const result = await resolveWithDocuments(linkedDocuments({
      reverseUid: 'different-uid',
    }));
    assert.equal(result.guardianId, null);
  });

  await t.test('rejects a revoked UID link or reverse index', async () => {
    const revokedUidLink = await resolveWithDocuments(linkedDocuments({
      linkStatus: 'revoked',
    }));
    const revokedReverseIndex = await resolveWithDocuments(linkedDocuments({
      reverseStatus: 'revoked',
    }));
    assert.equal(revokedUidLink.guardianId, null);
    assert.equal(revokedReverseIndex.guardianId, null);
  });

  await t.test('rejects mismatched operation identifiers', async () => {
    const result = await resolveWithDocuments(linkedDocuments({
      reverseOperationId: 'different-operation',
    }));
    assert.equal(result.guardianId, null);
  });
});
