import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { test } from 'node:test';

const require = createRequire(new URL('../functions/package.json', import.meta.url));
const { Timestamp } = require('firebase-admin/firestore');
const {
  recordManualPaymentHandler,
  reverseManualPaymentHandler,
} = require('../functions/lib/treasury/ledger.js');
import { calculateFamilyLedger } from '../features/treasury/utils/ledger-calculator.ts';

const adminRequest = (data) => ({
  auth: { uid: 'admin-user', token: { admin: true } },
  data,
});

const centsTimestamp = (date = '2026-10-01T03:00:00.000Z') =>
  Timestamp.fromDate(new Date(date));

function charge(id, amountCents, dueAt = centsTimestamp(), overrides = {}) {
  return {
    id,
    familyId: 'family-a',
    currency: 'ARS',
    status: 'open',
    amountCents,
    dueAt,
    createdAt: centsTimestamp(),
    createdBy: 'admin-user',
    ...overrides,
  };
}

function payment({
  id,
  familyId = 'family-a',
  amountCents,
  idempotencyKey = 'payment-key',
  status = 'confirmed',
  origin = 'manual',
  overrides = {},
}) {
  return {
    id,
    familyId,
    amountCents,
    currency: 'ARS',
    origin,
    status,
    operationId: idempotencyKey,
    idempotencyKey,
    createdAt: centsTimestamp(),
    createdBy: 'admin-user',
    confirmedAt: centsTimestamp(),
    confirmedBy: 'admin-user',
    ...overrides,
  };
}

function allocation({
  id,
  familyId = 'family-a',
  paymentId,
  chargeId,
  amountCents,
}) {
  return {
    id,
    familyId,
    paymentId,
    chargeId,
    amountCents,
    createdAt: centsTimestamp(),
    createdBy: 'admin-user',
  };
}

function paymentReversal({
  id,
  familyId = 'family-a',
  paymentId,
  amountCents,
  unallocatedAmountCents,
}) {
  return {
    id,
    familyId,
    paymentId,
    amountCents,
    currency: 'ARS',
    origin: 'manual',
    operationId: id,
    idempotencyKey: id,
    unallocatedAmountCents,
    reason: 'test reversal',
    createdAt: centsTimestamp(),
    createdBy: 'admin-user',
  };
}

function allocationReversal({
  id,
  familyId = 'family-a',
  paymentId,
  paymentAllocationId,
  paymentReversalId,
  chargeId,
  amountCents,
}) {
  return {
    id,
    familyId,
    paymentId,
    paymentAllocationId,
    paymentReversalId,
    chargeId,
    amountCents,
    createdAt: centsTimestamp(),
    createdBy: 'admin-user',
  };
}

function createMockFirestore(seed = {}, queryOverrides = []) {
  const documents = new Map();
  const writes = [];
  let writeStarted = false;
  let readCount = 0;

  for (const [collectionName, entries] of Object.entries(seed)) {
    for (const [id, data] of Object.entries(entries)) {
      documents.set(`${collectionName}/${id}`, data);
    }
  }

  function reference(collectionName, id) {
    return {
      collectionName,
      id,
      path: `${collectionName}/${id}`,
      __kind: 'document',
    };
  }

  function collection(collectionName) {
    return {
      collectionName,
      doc: (id) => reference(collectionName, id),
      where(field, operator, value) {
        assert.equal(operator, '==');
        return {
          collectionName,
          field,
          value,
          __kind: 'query',
        };
      },
    };
  }

  function snapshot(id, data) {
    return {
      id,
      exists: data !== undefined,
      data: () => data,
      ref: reference('charges', id),
    };
  }

  const db = {
    collection,
    async runTransaction(callback) {
      return callback({
        async get(ref) {
          assert.equal(writeStarted, false, 'all transaction reads must happen before writes');
          readCount += 1;
          if (ref.__kind === 'query') {
            const override = queryOverrides.find((candidate) => (
              candidate.collectionName === ref.collectionName
              && candidate.field === ref.field
              && candidate.value === ref.value
            ));
            const docs = [];
            for (const [path, data] of documents) {
              const [collectionName, id] = path.split('/');
              if (
                collectionName === ref.collectionName
                && (
                  override
                    ? override.ids.includes(id)
                    : data[ref.field] === ref.value
                )
              ) {
                docs.push(snapshot(id, data));
              }
            }
            return { docs };
          }
          const data = documents.get(ref.path);
          return {
            exists: data !== undefined,
            data: () => data,
          };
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

  return {
    db,
    writes,
    get readCount() {
      return readCount;
    },
  };
}

function baseSeed(charges = [charge('charge-a', 1_000)]) {
  return {
    families: { 'family-a': { id: 'family-a', status: 'active' } },
    charges: Object.fromEntries(charges.map((item) => [item.id, item])),
    payments: {},
    paymentAllocations: {},
    paymentReversals: {},
    paymentAllocationReversals: {},
  };
}

function paymentId(familyId = 'family-a', key = 'payment-key') {
  const hash = createHash('sha256').update(`${familyId}:${key}`).digest('hex');
  return `manual_${hash}`;
}

function creditAllocationId(triggerId, sourcePaymentId, chargeId) {
  const tuple = JSON.stringify([triggerId, sourcePaymentId, chargeId]);
  const hash = createHash('sha256').update(tuple).digest('hex');
  return `credit_allocation_${hash}`;
}

function creditApplication({
  triggerId,
  paymentId,
  chargeId,
  amountCents,
  familyId = 'family-a',
  ...overrides
}) {
  const id = creditAllocationId(triggerId, paymentId, chargeId);

  return {
    id,
    familyId,
    paymentId,
    chargeId,
    amountCents,
    source: 'credit_application',
    triggerId,
    ledgerRevision: 1,
    createdAt: centsTimestamp(),
    createdBy: 'admin-user',
    ...overrides,
  };
}

test('creates a fully allocated manual payment atomically', async () => {
  const mock = createMockFirestore(baseSeed());
  const result = await recordManualPaymentHandler(adminRequest({
    familyId: 'family-a',
    idempotencyKey: 'payment-key',
    amountCents: 1_000,
  }), mock.db);

  assert.equal(result.created, true);
  assert.equal(result.unallocatedAmountCents, 0);
  assert.deepEqual(result.allocations, [{ chargeId: 'charge-a', amountCents: 1_000 }]);
  assert.equal(mock.writes.length, 4);
  assert.equal(mock.writes.filter((write) => write.type === 'create').length, 3);
  assert.equal(mock.writes.filter((write) => write.type === 'update').length, 1);
  assert.equal(mock.writes.find((write) => write.path === `payments/${result.paymentId}`).data.status, 'confirmed');
  const ledgerStateWrite = mock.writes.find(
    (write) => write.path === 'familyLedgerStates/family-a',
  );
  assert.equal(ledgerStateWrite.data.familyId, 'family-a');
  assert.equal(ledgerStateWrite.data.revision, 1);
  assert.ok(ledgerStateWrite.data.updatedAt);
  assert.equal(ledgerStateWrite.data.updatedBy, 'admin-user');
});

test('allocates a partial payment and preserves FIFO ordering', async () => {
  const mock = createMockFirestore(baseSeed([
    charge('charge-newer', 1_000, centsTimestamp('2026-11-01T03:00:00.000Z')),
    charge('charge-older', 1_000, centsTimestamp('2026-10-01T03:00:00.000Z')),
  ]));
  const result = await recordManualPaymentHandler(adminRequest({
    familyId: 'family-a',
    idempotencyKey: 'payment-key',
    amountCents: 600,
  }), mock.db);

  assert.deepEqual(result.allocations, [{ chargeId: 'charge-older', amountCents: 600 }]);
  assert.equal(result.unallocatedAmountCents, 0);
  const updatedCharge = mock.writes.find((write) => write.path === 'charges/charge-older');
  assert.equal(updatedCharge.data.status, 'partially_paid');
});

test('returns the unapplied remainder when payment exceeds family debt', async () => {
  const mock = createMockFirestore(baseSeed([charge('charge-a', 600)]));
  const result = await recordManualPaymentHandler(adminRequest({
    familyId: 'family-a',
    idempotencyKey: 'payment-key',
    amountCents: 1_000,
  }), mock.db);

  assert.deepEqual(result.allocations, [{ chargeId: 'charge-a', amountCents: 600 }]);
  assert.equal(result.unallocatedAmountCents, 400);
});

test('does not create a new payment for an archived family', async () => {
  const seed = baseSeed();
  seed.families['family-a'].status = 'archived';
  const mock = createMockFirestore(seed);

  await assert.rejects(
    recordManualPaymentHandler(adminRequest({
      familyId: 'family-a',
      idempotencyKey: 'payment-key',
      amountCents: 1_000,
    }), mock.db),
    (error) => error.code === 'failed-precondition',
  );
  assert.equal(mock.writes.length, 0);
});

test('returns a coherent existing idempotent payment without writes', async () => {
  const id = paymentId();
  const seed = baseSeed();
  seed.payments[id] = payment({ id, amountCents: 1_000 });
  seed.charges['charge-a'].status = 'partially_paid';
  seed.paymentAllocations.allocationExisting = {
    ...allocation({
      id: 'allocationExisting',
      paymentId: id,
      chargeId: 'charge-a',
      amountCents: 400,
    }),
    source: 'payment_time',
    triggerId: id,
  };

  const mock = createMockFirestore(seed);

  const result = await recordManualPaymentHandler(adminRequest({
    familyId: 'family-a',
    idempotencyKey: 'payment-key',
    amountCents: 1_000,
  }), mock.db);

  assert.equal(result.paymentId, id);
  assert.equal(result.created, false);
  assert.deepEqual(result.allocations, [{ chargeId: 'charge-a', amountCents: 400 }]);
  assert.equal(result.unallocatedAmountCents, 600);
  assert.equal(mock.writes.length, 0);
});


test('rejects idempotent retry when triggered credit applications are inconsistent', async (t) => {
  const cases = [
    ['zero credit application amount', {
      amountCents: 0,
    }],
    ['credit application has a non-deterministic document ID', {
      id: 'credit_allocation_invalid',
    }],
    ['credit application from another family', {
      familyId: 'family-b',
    }],
    ['credit application references a missing family charge', {
      chargeId: 'missing-charge',
    }],
    ['credit application references a missing source payment', {
      missingSourcePayment: true,
    }],
  ];

  for (const [label, overrides] of cases) {
    await t.test(label, async () => {
      const id = paymentId();
      const sourcePaymentId = 'older-payment';
      const seed = baseSeed();

      seed.payments[id] = payment({ id, amountCents: 1_000 });

      if (!overrides.missingSourcePayment) {
        seed.payments[sourcePaymentId] = payment({
          id: sourcePaymentId,
          amountCents: 1_000,
        });
      }

      const {
        missingSourcePayment,
        chargeId: applicationChargeId,
        ...allocationOverrides
      } = overrides;

      const application = creditApplication({
        triggerId: id,
        paymentId: sourcePaymentId,
        chargeId: applicationChargeId ?? 'charge-a',
        amountCents: 100,
        ...allocationOverrides,
      });

      seed.paymentAllocations[application.id] = application;

      const mock = createMockFirestore(seed);

      await assert.rejects(
        recordManualPaymentHandler(adminRequest({
          familyId: 'family-a',
          idempotencyKey: 'payment-key',
          amountCents: 1_000,
        }), mock.db),
        (error) => error.code === 'failed-precondition',
      );

      assert.equal(mock.writes.length, 0);
    });
  }
});

test('rejects credit applications whose aggregate exceeds the source payment', async () => {
  const id = paymentId();
  const secondTriggerId = paymentId('family-a', 'second-trigger');
  const sourcePaymentId = 'older-payment';

  const seed = baseSeed([
    charge('charge-a', 1_000),
    charge('charge-b', 1_000),
  ]);

  seed.charges['charge-a'].status = 'partially_paid';
  seed.charges['charge-b'].status = 'partially_paid';

  seed.payments[id] = payment({ id, amountCents: 1_000 });
  seed.payments[secondTriggerId] = payment({
    id: secondTriggerId,
    amountCents: 1_000,
  });
  seed.payments[sourcePaymentId] = payment({
    id: sourcePaymentId,
    amountCents: 1_000,
  });

  const firstApplication = creditApplication({
    triggerId: id,
    paymentId: sourcePaymentId,
    chargeId: 'charge-a',
    amountCents: 700,
  });

  const secondApplication = creditApplication({
    triggerId: secondTriggerId,
    paymentId: sourcePaymentId,
    chargeId: 'charge-b',
    amountCents: 400,
  });

  seed.paymentAllocations[firstApplication.id] = firstApplication;
  seed.paymentAllocations[secondApplication.id] = secondApplication;

  const mock = createMockFirestore(seed);

  await assert.rejects(
    recordManualPaymentHandler(adminRequest({
      familyId: 'family-a',
      idempotencyKey: 'payment-key',
      amountCents: 1_000,
    }), mock.db),
    (error) => error.code === 'failed-precondition',
  );

  assert.equal(mock.writes.length, 0);
});

test('rejects reusing an idempotency key with a different requested amount', async () => {
  const id = paymentId();
  const seed = baseSeed();
  seed.payments[id] = payment({ id, amountCents: 900 });
  const mock = createMockFirestore(seed);

  await assert.rejects(
    recordManualPaymentHandler(adminRequest({
      familyId: 'family-a',
      idempotencyKey: 'payment-key',
      amountCents: 1_000,
    }), mock.db),
    (error) => error.code === 'already-exists',
  );
  assert.equal(mock.writes.length, 0);
});

test('rejects idempotent reuse when stored payment is not manual confirmed ARS data', async (t) => {
  const invalidCases = [
    ['wrong origin', { origin: 'mercado_pago' }],
    ['non-confirmed state', { status: 'pending' }],
    ['wrong currency', { currency: 'USD' }],
    ['missing confirmation metadata', { confirmedAt: undefined }],
  ];

  for (const [label, overrides] of invalidCases) {
    await t.test(label, async () => {
      const id = paymentId();
      const seed = baseSeed();
      seed.payments[id] = payment({
        id,
        amountCents: 1_000,
        overrides,
      });
      const mock = createMockFirestore(seed);
      await assert.rejects(
        recordManualPaymentHandler(adminRequest({
          familyId: 'family-a',
          idempotencyKey: 'payment-key',
          amountCents: 1_000,
        }), mock.db),
        (error) => error.code === 'already-exists',
      );
      assert.equal(mock.writes.length, 0);
    });
  }
});

test('rejects idempotent reuse when stored allocations are inconsistent', async (t) => {
  const cases = [
    ['wrong payment', { paymentId: 'another-payment' }, true],
    ['wrong family', { familyId: 'family-b' }],
    ['missing charge', { chargeId: 'missing-charge' }],
    ['zero amount', { amountCents: 0 }],
    ['sum greater than original', { amountCents: 1_001 }],
  ];

  for (const [label, allocationOverrides, overrideQuery] of cases) {
    await t.test(label, async () => {
      const id = paymentId();
      const seed = baseSeed();
      seed.payments[id] = payment({ id, amountCents: 1_000 });
      seed.paymentAllocations.allocationExisting = allocation({
        id: 'allocationExisting',
        paymentId: id,
        chargeId: 'charge-a',
        amountCents: 400,
        ...allocationOverrides,
      });
      const mock = createMockFirestore(
        seed,
        overrideQuery
          ? [{
            collectionName: 'paymentAllocations',
            field: 'paymentId',
            value: id,
            ids: ['allocationExisting'],
          }]
          : [],
      );
      await assert.rejects(
        recordManualPaymentHandler(adminRequest({
          familyId: 'family-a',
          idempotencyKey: 'payment-key',
          amountCents: 1_000,
        }), mock.db),
      );
      assert.equal(mock.writes.length, 0);
    });
  }
});

test('rejects historical confirmed allocations that exceed their payment amount', async (t) => {
  const cases = [
    {
      label: 'allocation total exceeds original amount',
      paymentAmountCents: 1_000,
      firstAmountCents: 800,
      secondAmountCents: 201,
      charges: [charge('charge-a', 1_000), charge('charge-b', 1_000)],
    },
    {
      label: 'allocation sum exceeds safe integer range',
      paymentAmountCents: Number.MAX_SAFE_INTEGER,
      firstAmountCents: Number.MAX_SAFE_INTEGER,
      secondAmountCents: 1,
      charges: [
        charge('charge-a', Number.MAX_SAFE_INTEGER),
        charge('charge-b', Number.MAX_SAFE_INTEGER),
      ],
    },
  ];

  for (const testCase of cases) {
    await t.test(testCase.label, async () => {
      const seed = baseSeed(testCase.charges);
      const historyPaymentId = 'historical-payment';
      seed.payments[historyPaymentId] = payment({
        id: historyPaymentId,
        amountCents: testCase.paymentAmountCents,
      });
      seed.paymentAllocations.first = allocation({
        id: 'first',
        paymentId: historyPaymentId,
        chargeId: 'charge-a',
        amountCents: testCase.firstAmountCents,
      });
      seed.paymentAllocations.second = allocation({
        id: 'second',
        paymentId: historyPaymentId,
        chargeId: 'charge-b',
        amountCents: testCase.secondAmountCents,
      });
      const mock = createMockFirestore(seed);

      await assert.rejects(
        recordManualPaymentHandler(adminRequest({
          familyId: 'family-a',
          idempotencyKey: 'payment-key',
          amountCents: 100,
        }), mock.db),
        (error) => error.code === 'failed-precondition',
      );
      assert.equal(mock.writes.length, 0);
    });
  }
});

test('rejects a new payment when a reversal state disagrees with family history', async () => {
  const seed = baseSeed();
  const originalPayment = payment({ id: 'historical-payment', amountCents: 500 });
  seed.payments[originalPayment.id] = originalPayment;
  seed.paymentReversalStates = {};
  seed.paymentReversals['historical-reversal'] = paymentReversal({
    id: 'historical-reversal',
    paymentId: originalPayment.id,
    amountCents: 100,
    unallocatedAmountCents: 100,
  });
  seed.paymentReversalStates[originalPayment.id] = {
    id: originalPayment.id,
    paymentId: originalPayment.id,
    totalReversedAmountCents: 99,
    updatedAt: centsTimestamp(),
    updatedBy: 'admin-user',
  };
  const mock = createMockFirestore(seed);

  await assert.rejects(
    recordManualPaymentHandler(adminRequest({
      familyId: 'family-a',
      idempotencyKey: 'payment-key',
      amountCents: 100,
    }), mock.db),
    (error) => error.code === 'failed-precondition',
  );
  assert.equal(mock.writes.length, 0);
});

test('accepts a legacy payment whose reversal state has not been created', async () => {
  const seed = baseSeed([
    charge('charge-a', 1_000, centsTimestamp(), { status: 'partially_paid' }),
  ]);
  const originalPayment = payment({ id: 'historical-payment', amountCents: 500 });
  seed.payments[originalPayment.id] = originalPayment;
  seed.paymentAllocations['historical-allocation'] = allocation({
    id: 'historical-allocation',
    paymentId: originalPayment.id,
    chargeId: 'charge-a',
    amountCents: 500,
  });
  const mock = createMockFirestore(seed);

  const result = await recordManualPaymentHandler(adminRequest({
    familyId: 'family-a',
    idempotencyKey: 'payment-key',
    amountCents: 500,
  }), mock.db);

  assert.equal(result.created, true);
  assert.deepEqual(result.allocations, [{ chargeId: 'charge-a', amountCents: 500 }]);
  assert.equal(mock.writes.some((write) => write.path === `payments/${result.paymentId}`), true);
  assert.equal(mock.writes.length, 4);
});

test('ignores historical allocations for non-confirmed or missing payments', async (t) => {
  for (const status of ['pending', 'rejected', 'cancelled', 'missing']) {
    await t.test(status, async () => {
      const seed = baseSeed();
      if (status !== 'missing') {
        seed.payments[`${status}-payment`] = payment({
          id: `${status}-payment`,
          amountCents: 1_000,
          status,
        });
      }
      seed.paymentAllocations[`${status}-allocation`] = allocation({
        id: `${status}-allocation`,
        paymentId: status === 'missing' ? 'missing-payment' : `${status}-payment`,
        chargeId: 'missing-charge',
        amountCents: Number.MAX_SAFE_INTEGER,
      });
      const mock = createMockFirestore(seed);

      const result = await recordManualPaymentHandler(adminRequest({
        familyId: 'family-a',
        idempotencyKey: 'payment-key',
        amountCents: 1_000,
      }), mock.db);

      assert.deepEqual(result.allocations, [{ chargeId: 'charge-a', amountCents: 1_000 }]);
    });
  }
});

test('rejects allocation reversals without a valid matching payment reversal', async (t) => {
  const cases = [
    {
      label: 'missing payment reversal',
      paymentReversalId: 'missing-reversal',
      paymentReversals: {},
    },
    {
      label: 'payment reversal belongs to another payment',
      paymentReversalId: 'other-payment-reversal',
      paymentReversals: {
        'other-payment-reversal': paymentReversal({
          id: 'other-payment-reversal',
          paymentId: 'other-payment',
          amountCents: 100,
          unallocatedAmountCents: 0,
        }),
      },
      otherPayment: payment({
        id: 'other-payment',
        amountCents: 100,
        idempotencyKey: 'other-payment-key',
      }),
    },
    {
      label: 'payment reversal belongs to another family',
      paymentReversalId: 'other-family-reversal',
      paymentReversals: {
        'other-family-reversal': paymentReversal({
          id: 'other-family-reversal',
          familyId: 'family-b',
          paymentId: 'other-family-payment',
          amountCents: 100,
          unallocatedAmountCents: 0,
        }),
      },
    },
  ];

  for (const testCase of cases) {
    await t.test(testCase.label, async () => {
      const seed = baseSeed([charge('charge-a', 1_000)]);
      const originalPayment = payment({
        id: 'historical-payment',
        amountCents: 500,
      });
      seed.payments[originalPayment.id] = originalPayment;
      if (testCase.otherPayment) {
        seed.payments[testCase.otherPayment.id] = testCase.otherPayment;
      }
      seed.paymentAllocations['historical-allocation'] = allocation({
        id: 'historical-allocation',
        paymentId: originalPayment.id,
        chargeId: 'charge-a',
        amountCents: 500,
      });
      seed.paymentReversals = testCase.paymentReversals;
      seed.paymentAllocationReversals['allocation-reversal'] = allocationReversal({
        id: 'allocation-reversal',
        paymentId: originalPayment.id,
        paymentAllocationId: 'historical-allocation',
        paymentReversalId: testCase.paymentReversalId,
        chargeId: 'charge-a',
        amountCents: 100,
      });
      const mock = createMockFirestore(seed);

      await assert.rejects(
        recordManualPaymentHandler(adminRequest({
          familyId: 'family-a',
          idempotencyKey: 'payment-key',
          amountCents: 100,
        }), mock.db),
        (error) => error.code === 'failed-precondition',
      );
      assert.equal(mock.writes.length, 0);
    });
  }
});

test('rejects allocation reversal amounts not backed by their payment reversal breakdown', async () => {
  const seed = baseSeed([charge('charge-a', 1_000)]);
  const originalPayment = payment({ id: 'historical-payment', amountCents: 500 });
  seed.payments[originalPayment.id] = originalPayment;
  seed.paymentAllocations['historical-allocation'] = allocation({
    id: 'historical-allocation',
    paymentId: originalPayment.id,
    chargeId: 'charge-a',
    amountCents: 500,
  });
  seed.paymentReversals['historical-reversal'] = paymentReversal({
    id: 'historical-reversal',
    paymentId: originalPayment.id,
    amountCents: 100,
    unallocatedAmountCents: 0,
  });
  seed.paymentAllocationReversals['allocation-reversal'] = allocationReversal({
    id: 'allocation-reversal',
    paymentId: originalPayment.id,
    paymentAllocationId: 'historical-allocation',
    paymentReversalId: 'historical-reversal',
    chargeId: 'charge-a',
    amountCents: 150,
  });
  const mock = createMockFirestore(seed);

  await assert.rejects(
    recordManualPaymentHandler(adminRequest({
      familyId: 'family-a',
      idempotencyKey: 'payment-key',
      amountCents: 100,
    }), mock.db),
    (error) => error.code === 'failed-precondition',
  );
  assert.equal(mock.writes.length, 0);
});

test('uses a coherent partial reversal when calculating the next payment allocation', async () => {
  const seed = baseSeed([
    charge('charge-a', 1_000, centsTimestamp(), { status: 'partially_paid' }),
  ]);
  const originalPayment = payment({ id: 'historical-payment', amountCents: 500 });
  seed.payments[originalPayment.id] = originalPayment;
  seed.paymentAllocations['historical-allocation'] = allocation({
    id: 'historical-allocation',
    paymentId: originalPayment.id,
    chargeId: 'charge-a',
    amountCents: 500,
  });
  seed.paymentReversals['historical-reversal'] = paymentReversal({
    id: 'historical-reversal',
    paymentId: originalPayment.id,
    amountCents: 150,
    unallocatedAmountCents: 0,
  });
  seed.paymentAllocationReversals['allocation-reversal'] = allocationReversal({
    id: 'allocation-reversal',
    paymentId: originalPayment.id,
    paymentAllocationId: 'historical-allocation',
    paymentReversalId: 'historical-reversal',
    chargeId: 'charge-a',
    amountCents: 150,
  });
  const mock = createMockFirestore(seed);

  const result = await recordManualPaymentHandler(adminRequest({
    familyId: 'family-a',
    idempotencyKey: 'payment-key',
    amountCents: 100,
  }), mock.db);

  assert.equal(result.created, true);
  assert.deepEqual(result.allocations, [{ chargeId: 'charge-a', amountCents: 100 }]);
  const chargeWrite = mock.writes.find((write) => write.path === 'charges/charge-a');
  assert.equal(chargeWrite.data.status, 'partially_paid');
});

function createStatefulFirestore(seed) {
  const documents = new Map();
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
  const snapshot = (collectionName, id, data) => ({
    id,
    exists: data !== undefined,
    data: () => data,
    ref: reference(collectionName, id),
  });
  // Server timestamp sentinels are the only object values written by the handlers.
  const resolve = (data) => Object.fromEntries(Object.entries(data).map(([key, value]) => [
    key,
    value !== null && typeof value === 'object' && !(value instanceof Timestamp)
      ? Timestamp.fromDate(new Date('2026-10-15T12:00:00.000Z'))
      : value,
  ]));

  const db = {
    collection: (collectionName) => ({
      doc: (id) => reference(collectionName, id),
      where: (field, operator, value) => {
        assert.equal(operator, '==');
        return { collectionName, field, value, __kind: 'query' };
      },
    }),
    async runTransaction(callback) {
      const pending = [];
      const result = await callback({
        async get(ref) {
          assert.equal(pending.length, 0, 'all transaction reads must happen before writes');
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
          return snapshot(ref.collectionName, ref.id, documents.get(ref.path));
        },
        create(ref, data) {
          pending.push({ path: ref.path, data: resolve(data), merge: false });
        },
        update(ref, data) {
          pending.push({ path: ref.path, data: resolve(data), merge: true });
        },
      });
      for (const write of pending) {
        documents.set(write.path, write.merge ? { ...documents.get(write.path), ...write.data } : write.data);
      }
      return result;
    },
  };

  const collectionDocs = (collectionName) => [...documents]
    .filter(([path]) => path.startsWith(`${collectionName}/`))
    .map(([, data]) => data);
  return { db, documents, collectionDocs };
}

test('allows reversing an earlier payment while a later payment stays allocated to a newer charge', async () => {
  const feeSchedule = {
    id: 'schedule-1',
    effectiveFrom: centsTimestamp('2026-01-01T03:00:00.000Z'),
    currency: 'ARS',
    oneStudentAmountCents: 10_000,
    twoStudentsAmountCents: 18_000,
    threeStudentsAmountCents: 24_000,
    additionalStudentAmountCents: 6_000,
  };
  const chargeOverrides = (period) => ({
    period,
    feeSchedule,
    activeStudentIds: ['student-1'],
    activeStudentCount: 1,
  });
  const seed = baseSeed([
    charge('charge-old', 10_000, centsTimestamp('2026-10-01T03:00:00.000Z'), chargeOverrides('2026-10')),
    charge('charge-new', 10_000, centsTimestamp('2026-11-01T03:00:00.000Z'), chargeOverrides('2026-11')),
  ]);
  seed.paymentReversalStates = {};
  const state = createStatefulFirestore(seed);

  const first = await recordManualPaymentHandler(adminRequest({
    familyId: 'family-a',
    idempotencyKey: 'pay-1',
    amountCents: 10_000,
  }), state.db);
  assert.deepEqual(first.allocations, [{ chargeId: 'charge-old', amountCents: 10_000 }]);
  assert.equal(first.unallocatedAmountCents, 0);

  const second = await recordManualPaymentHandler(adminRequest({
    familyId: 'family-a',
    idempotencyKey: 'pay-2',
    amountCents: 10_000,
  }), state.db);
  assert.deepEqual(second.allocations, [{ chargeId: 'charge-new', amountCents: 10_000 }]);
  assert.equal(second.unallocatedAmountCents, 0);

  const secondPaymentBefore = ({ ...state.documents.get(`payments/${second.paymentId}`) });
  const firstPaymentBefore = ({ ...state.documents.get(`payments/${first.paymentId}`) });

  const reversal = await reverseManualPaymentHandler(adminRequest({
    paymentId: first.paymentId,
    idempotencyKey: 'reverse-pay-1',
    amountCents: 10_000,
    reason: 'duplicate payment',
  }), state.db);
  assert.equal(reversal.created, true);
  assert.deepEqual(reversal.plan, {
    allocationReversals: [{
      paymentAllocationId: state.collectionDocs('paymentAllocations')
        .find((item) => item.paymentId === first.paymentId).id,
      chargeId: 'charge-old',
      amountCents: 10_000,
    }],
    unallocatedAmountCents: 0,
  });

  // Original payments are immutable and the later payment is untouched.
  assert.deepEqual(state.documents.get(`payments/${second.paymentId}`), secondPaymentBefore);
  assert.deepEqual(state.documents.get(`payments/${first.paymentId}`), firstPaymentBefore);
  assert.equal(state.documents.get(`payments/${second.paymentId}`).status, 'confirmed');
  assert.equal(state.documents.get('charges/charge-old').status, 'open');
  assert.equal(state.documents.get('charges/charge-new').status, 'paid');

  const reversals = state.collectionDocs('paymentReversals');
  assert.equal(reversals.length, 1);
  assert.equal(reversals[0].paymentId, first.paymentId);
  assert.equal(reversals[0].amountCents, 10_000);
  assert.equal(reversals[0].unallocatedAmountCents, 0);
  assert.equal(
    state.documents.get(`paymentReversalStates/${first.paymentId}`).totalReversedAmountCents,
    10_000,
  );
  const allocationReversals = state.collectionDocs('paymentAllocationReversals');
  assert.equal(allocationReversals.length, 1);
  assert.equal(allocationReversals[0].paymentReversalId, reversals[0].id);
  assert.equal(allocationReversals[0].chargeId, 'charge-old');
  assert.equal(allocationReversals[0].amountCents, 10_000);
  assert.equal(state.collectionDocs('paymentAllocations').length, 2);

  // An older charge with debt next to a newer paid charge is a valid ledger state.
  const summary = calculateFamilyLedger(
    state.collectionDocs('charges'),
    state.collectionDocs('payments'),
    state.collectionDocs('paymentAllocations'),
    reversals,
    allocationReversals,
  );
  const entry = (id) => summary.charges.find((item) => item.charge.id === id);
  assert.equal(entry('charge-old').netPaidAmountCents, 0);
  assert.equal(entry('charge-old').pendingAmountCents, 10_000);
  assert.equal(entry('charge-new').netPaidAmountCents, 10_000);
  assert.equal(entry('charge-new').pendingAmountCents, 0);
  assert.equal(summary.totalDebtCents, 10_000);
  assert.equal(summary.availableCreditCents, 0);
  assert.equal(summary.netBalanceCents, -10_000);
});
