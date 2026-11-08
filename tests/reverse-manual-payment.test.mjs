import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { test } from 'node:test';

const require = createRequire(new URL('../functions/package.json', import.meta.url));
const { Timestamp } = require('firebase-admin/firestore');
const { reverseManualPaymentHandler } = require('../functions/lib/treasury/ledger.js');

const adminRequest = (data) => ({
  auth: { uid: 'admin-user', token: { admin: true } },
  data,
});
const timestamp = () => Timestamp.fromDate(new Date('2026-10-01T03:00:00.000Z'));
const sha256 = (value) => createHash('sha256').update(value).digest('hex');
const reversalId = (paymentId, key) => `reversal_${sha256(`${paymentId}:${key}`)}`;
const allocationReversalId = (reversal, allocation) =>
  `allocation_reversal_${sha256(`${reversal}:${allocation}`)}`;

function payment(id = 'payment-a', amountCents = 1_000, overrides = {}) {
  return {
    id,
    familyId: 'family-a',
    amountCents,
    currency: 'ARS',
    origin: 'manual',
    status: 'confirmed',
    operationId: 'payment-key',
    idempotencyKey: 'payment-key',
    createdAt: timestamp(),
    createdBy: 'admin-user',
    confirmedAt: timestamp(),
    confirmedBy: 'admin-user',
    ...overrides,
  };
}

function charge(id, amountCents, dueAt = timestamp(), overrides = {}) {
  return {
    id,
    familyId: 'family-a',
    currency: 'ARS',
    status: 'paid',
    amountCents,
    dueAt,
    createdAt: timestamp(),
    createdBy: 'admin-user',
    ...overrides,
  };
}

function allocation(id, paymentId, chargeId, amountCents, overrides = {}) {
  return {
    id,
    familyId: 'family-a',
    paymentId,
    chargeId,
    amountCents,
    createdAt: timestamp(),
    createdBy: 'admin-user',
    ...overrides,
  };
}

function reversal(paymentId, key, amountCents, unallocatedAmountCents, overrides = {}) {
  const id = reversalId(paymentId, key);
  return {
    id,
    familyId: 'family-a',
    paymentId,
    amountCents,
    currency: 'ARS',
    origin: 'manual',
    operationId: key,
    idempotencyKey: key,
    unallocatedAmountCents,
    reason: 'duplicate payment',
    createdAt: timestamp(),
    createdBy: 'admin-user',
    ...overrides,
  };
}

function allocationReversal(id, paymentId, paymentAllocationId, paymentReversalId, chargeId, amountCents, overrides = {}) {
  return {
    id,
    familyId: 'family-a',
    paymentId,
    paymentAllocationId,
    paymentReversalId,
    chargeId,
    amountCents,
    createdAt: timestamp(),
    createdBy: 'admin-user',
    ...overrides,
  };
}

function createMockFirestore(seed = {}) {
  const documents = new Map();
  const writes = [];
  let writeStarted = false;
  for (const [collectionName, entries] of Object.entries(seed)) {
    for (const [id, data] of Object.entries(entries)) {
      documents.set(`${collectionName}/${id}`, data);
    }
  }

  const reference = (collectionName, id) => ({
    collectionName,
    id,
    path: `${collectionName}/${id}`,
    __kind: 'document',
  });
  const collection = (collectionName) => ({
    collectionName,
    doc: (id) => reference(collectionName, id),
    where(field, operator, value) {
      assert.equal(operator, '==');
      return { collectionName, field, value, __kind: 'query' };
    },
  });
  const snapshot = (collectionName, id, data) => ({
    id,
    exists: data !== undefined,
    data: () => data,
    ref: reference(collectionName, id),
  });
  const db = {
    collection,
    async runTransaction(callback) {
      return callback({
        async get(ref) {
          assert.equal(writeStarted, false, 'all transaction reads must happen before writes');
          if (ref.__kind === 'query') {
            const docs = [];
            for (const [path, data] of documents) {
              const [collectionName, id] = path.split('/');
              if (collectionName === ref.collectionName && data[ref.field] === ref.value) {
                docs.push(snapshot(collectionName, id, data));
              }
            }
            return { docs };
          }
          const data = documents.get(ref.path);
          return snapshot(ref.collectionName, ref.id, data);
        },
        create(ref, data) {
          writeStarted = true;
          writes.push({ type: 'create', path: ref.path, data });
        },
        update(ref, data) {
          writeStarted = true;
          writes.push({ type: 'update', path: ref.path, data });
        },
      });
    },
  };
  return { db, writes };
}

function baseSeed({ paymentAmountCents = 1_000, charges = [], allocations = [] } = {}) {
  return {
    payments: { 'payment-a': payment('payment-a', paymentAmountCents) },
    charges: Object.fromEntries(charges.map((item) => [item.id, item])),
    paymentAllocations: Object.fromEntries(allocations.map((item) => [item.id, item])),
    paymentReversals: {},
    paymentReversalStates: {},
    paymentAllocationReversals: {},
  };
}

const request = (amountCents, key = 'reversal-key') => ({
  paymentId: 'payment-a',
  idempotencyKey: key,
  amountCents,
  reason: 'duplicate payment',
});

test('creates a partial reversal atomically and leaves the original payment unchanged', async () => {
  const seed = baseSeed({
    charges: [charge('charge-a', 1_000)],
    allocations: [allocation('allocation-a', 'payment-a', 'charge-a', 1_000)],
  });
  const mock = createMockFirestore(seed);
  const result = await reverseManualPaymentHandler(adminRequest(request(400)), mock.db);

  assert.equal(result.created, true);
  assert.deepEqual(result.plan, {
    allocationReversals: [{
      paymentAllocationId: 'allocation-a',
      chargeId: 'charge-a',
      amountCents: 400,
    }],
    unallocatedAmountCents: 0,
  });
  assert.equal(mock.writes.some((write) => write.path === 'payments/payment-a'), false);
  assert.equal(mock.writes.filter((write) => write.type === 'create').length, 4);
  assert.equal(mock.writes.filter((write) => write.type === 'update').length, 1);
  const ledgerStateWrite = mock.writes.find(
    (write) => write.path === 'familyLedgerStates/family-a',
  );
  assert.equal(ledgerStateWrite.data.revision, 1);
});

test('creates a total reversal with its unallocated remainder', async () => {
  const seed = baseSeed({
    charges: [charge('charge-a', 700)],
    allocations: [allocation('allocation-a', 'payment-a', 'charge-a', 700)],
  });
  const mock = createMockFirestore(seed);
  const result = await reverseManualPaymentHandler(adminRequest(request(1_000)), mock.db);

  assert.equal(result.created, true);
  assert.deepEqual(result.plan, {
    allocationReversals: [{
      paymentAllocationId: 'allocation-a',
      chargeId: 'charge-a',
      amountCents: 700,
    }],
    unallocatedAmountCents: 300,
  });
});

test('returns a coherent idempotent reversal result without writes', async () => {
  const id = reversalId('payment-a', 'reversal-key');
  const seed = baseSeed();
  seed.paymentReversals[id] = reversal('payment-a', 'reversal-key', 300, 300);
  seed.paymentReversalStates['payment-a'] = {
    id: 'payment-a',
    paymentId: 'payment-a',
    totalReversedAmountCents: 300,
    updatedAt: timestamp(),
    updatedBy: 'admin-user',
  };
  const mock = createMockFirestore(seed);
  const result = await reverseManualPaymentHandler(adminRequest(request(300)), mock.db);

  assert.equal(result.created, false);
  assert.equal(result.reversalId, id);
  assert.deepEqual(result.allocationReversals, []);
  assert.equal(result.unallocatedAmountCents, 300);
  assert.equal(mock.writes.length, 0);
});

test('rejects an idempotent retry when its recorded allocation breakdown is inconsistent', async () => {
  const seed = baseSeed();
  const existing = reversal('payment-a', 'reversal-key', 300, 0);
  seed.paymentReversals[existing.id] = existing;
  seed.paymentReversalStates['payment-a'] = {
    id: 'payment-a',
    paymentId: 'payment-a',
    totalReversedAmountCents: 300,
    updatedAt: timestamp(),
    updatedBy: 'admin-user',
  };
  const mock = createMockFirestore(seed);

  await assert.rejects(
    reverseManualPaymentHandler(adminRequest(request(300)), mock.db),
    (error) => error.code === 'failed-precondition',
  );
  assert.equal(mock.writes.length, 0);
});

test('rejects a payment that is not confirmed manual data', async (t) => {
  for (const [label, overrides] of [
    ['not confirmed', { status: 'pending' }],
    ['not manual', { origin: 'provider' }],
    ['missing confirmation metadata', { confirmedBy: undefined }],
  ]) {
    await t.test(label, async () => {
      const seed = baseSeed();
      seed.payments['payment-a'] = payment('payment-a', 1_000, overrides);
      const mock = createMockFirestore(seed);
      await assert.rejects(
        reverseManualPaymentHandler(adminRequest(request(100)), mock.db),
        (error) => error.code === 'failed-precondition',
      );
      assert.equal(mock.writes.length, 0);
    });
  }
});

test('rejects cumulative reversals above the original payment amount', async () => {
  const seed = baseSeed();
  const previous = reversal('payment-a', 'previous-key', 700, 700);
  seed.paymentReversals[previous.id] = previous;
  seed.paymentReversalStates['payment-a'] = {
    id: 'payment-a',
    paymentId: 'payment-a',
    totalReversedAmountCents: 700,
    updatedAt: timestamp(),
    updatedBy: 'admin-user',
  };
  const mock = createMockFirestore(seed);

  await assert.rejects(
    reverseManualPaymentHandler(adminRequest(request(400)), mock.db),
    (error) => error.code === 'failed-precondition',
  );
  assert.equal(mock.writes.length, 0);
});

test('rejects reversal history attached to another family or another payment', async (t) => {
  await t.test('another family on a target-payment reversal', async () => {
    const seed = baseSeed();
    const previous = reversal('payment-a', 'previous-key', 100, 100, { familyId: 'family-b' });
    seed.paymentReversals[previous.id] = previous;
    const mock = createMockFirestore(seed);
    await assert.rejects(
      reverseManualPaymentHandler(adminRequest(request(100)), mock.db),
      (error) => error.code === 'failed-precondition',
    );
    assert.equal(mock.writes.length, 0);
  });

  await t.test('another payment on an allocation reversal', async () => {
    const seed = baseSeed({
      charges: [charge('charge-a', 500, timestamp(), { status: 'partially_paid' })],
      allocations: [allocation('allocation-a', 'payment-a', 'charge-a', 500)],
    });
    const otherPayment = payment('payment-b', 500);
    otherPayment.idempotencyKey = 'payment-b-key';
    otherPayment.operationId = 'payment-b-key';
    seed.payments['payment-b'] = otherPayment;
    const otherReversal = reversal('payment-b', 'other-reversal', 100, 0);
    seed.paymentReversals[otherReversal.id] = otherReversal;
    const arId = allocationReversalId(otherReversal.id, 'allocation-a');
    seed.paymentAllocationReversals[arId] = allocationReversal(
      arId,
      'payment-b',
      'allocation-a',
      otherReversal.id,
      'charge-a',
      100,
    );
    const mock = createMockFirestore(seed);
    await assert.rejects(
      reverseManualPaymentHandler(adminRequest(request(100)), mock.db),
      (error) => error.code === 'failed-precondition',
    );
    assert.equal(mock.writes.length, 0);
  });
});

test('rejects missing paymentReversalId references', async () => {
  const seed = baseSeed({
    charges: [charge('charge-a', 500, timestamp(), { status: 'partially_paid' })],
    allocations: [allocation('allocation-a', 'payment-a', 'charge-a', 500)],
  });
  const arId = allocationReversalId('missing-reversal', 'allocation-a');
  seed.paymentAllocationReversals[arId] = allocationReversal(
    arId,
    'payment-a',
    'allocation-a',
    'missing-reversal',
    'charge-a',
    100,
  );
  const mock = createMockFirestore(seed);

  await assert.rejects(
    reverseManualPaymentHandler(adminRequest(request(100)), mock.db),
    (error) => error.code === 'failed-precondition',
  );
  assert.equal(mock.writes.length, 0);
});

test('rejects allocation reversals larger than their source allocation', async () => {
  const seed = baseSeed({
    charges: [charge('charge-a', 500, timestamp(), { status: 'open' })],
    allocations: [allocation('allocation-a', 'payment-a', 'charge-a', 500)],
  });
  const previous = reversal('payment-a', 'previous-key', 501, 0);
  seed.paymentReversals[previous.id] = previous;
  seed.paymentReversalStates['payment-a'] = {
    id: 'payment-a',
    paymentId: 'payment-a',
    totalReversedAmountCents: 501,
    updatedAt: timestamp(),
    updatedBy: 'admin-user',
  };
  const arId = allocationReversalId(previous.id, 'allocation-a');
  seed.paymentAllocationReversals[arId] = allocationReversal(
    arId,
    'payment-a',
    'allocation-a',
    previous.id,
    'charge-a',
    501,
  );
  const mock = createMockFirestore(seed);

  await assert.rejects(
    reverseManualPaymentHandler(adminRequest(request(100)), mock.db),
    (error) => error.code === 'failed-precondition',
  );
  assert.equal(mock.writes.length, 0);
});

test('rejects reversal accumulators beyond Number.MAX_SAFE_INTEGER', async () => {
  const seed = baseSeed({ paymentAmountCents: Number.MAX_SAFE_INTEGER });
  for (const [key, amountCents] of [['maximum', Number.MAX_SAFE_INTEGER], ['overflow', 1]]) {
    const previous = reversal('payment-a', key, amountCents, amountCents);
    seed.paymentReversals[previous.id] = previous;
  }
  const mock = createMockFirestore(seed);

  await assert.rejects(
    reverseManualPaymentHandler(adminRequest(request(1)), mock.db),
    (error) => error.code === 'failed-precondition',
  );
  assert.equal(mock.writes.length, 0);
});

test('rejects a reversal state inconsistent with its history', async () => {
  const seed = baseSeed();
  const previous = reversal('payment-a', 'previous-key', 100, 100);
  seed.paymentReversals[previous.id] = previous;
  seed.paymentReversalStates['payment-a'] = {
    id: 'payment-a',
    paymentId: 'payment-a',
    totalReversedAmountCents: 99,
    updatedAt: timestamp(),
    updatedBy: 'admin-user',
  };
  const mock = createMockFirestore(seed);

  await assert.rejects(
    reverseManualPaymentHandler(adminRequest(request(100)), mock.db),
    (error) => error.code === 'failed-precondition',
  );
  assert.equal(mock.writes.length, 0);
});

test('preserves LIFO order when reversing allocations', async () => {
  const seed = baseSeed({
    charges: [
      charge('charge-older', 500, Timestamp.fromDate(new Date('2026-09-01T03:00:00.000Z'))),
      charge('charge-newer', 500, Timestamp.fromDate(new Date('2026-11-01T03:00:00.000Z'))),
    ],
    allocations: [
      allocation('allocation-older', 'payment-a', 'charge-older', 500),
      allocation('allocation-newer', 'payment-a', 'charge-newer', 500),
    ],
  });
  const mock = createMockFirestore(seed);
  const result = await reverseManualPaymentHandler(adminRequest(request(200)), mock.db);

  assert.deepEqual(result.plan.allocationReversals, [{
    paymentAllocationId: 'allocation-newer',
    chargeId: 'charge-newer',
    amountCents: 200,
  }]);
});
