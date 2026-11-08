import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const ts = require('typescript');
const servicePath = fileURLToPath(
  new URL('../features/treasury/services/treasury.service.ts', import.meta.url),
);
const serviceSource = readFileSync(servicePath, 'utf8');
const compiledService = ts.transpileModule(serviceSource, {
  compilerOptions: {
    module: ts.ModuleKind.CommonJS,
    target: ts.ScriptTarget.ES2020,
  },
}).outputText;

const timestamp = (millis = 1_800_000_000_000) => ({
  toMillis: () => millis,
});

const feeSchedule = () => ({
  id: 'schedule-1',
  effectiveFrom: timestamp(),
  currency: 'ARS',
  oneStudentAmountCents: 10_000,
  twoStudentsAmountCents: 15_000,
  threeStudentsAmountCents: 20_000,
  additionalStudentAmountCents: 5_000,
});

const charge = (overrides = {}) => ({
  familyId: 'family-1',
  period: '2026-10',
  status: 'open',
  amountCents: 10_000,
  currency: 'ARS',
  feeSchedule: feeSchedule(),
  activeStudentIds: ['student-1'],
  activeStudentCount: 1,
  dueAt: timestamp(),
  createdAt: timestamp(),
  createdBy: 'admin-1',
  ...overrides,
});

const payment = (overrides = {}) => ({
  familyId: 'family-1',
  amountCents: 10_000,
  currency: 'ARS',
  origin: 'manual',
  status: 'confirmed',
  operationId: 'operation-1',
  idempotencyKey: 'payment-key-1',
  createdAt: timestamp(),
  createdBy: 'admin-1',
  confirmedAt: timestamp(),
  confirmedBy: 'admin-1',
  ...overrides,
});

const allocation = (overrides = {}) => ({
  familyId: 'family-1',
  paymentId: 'payment-1',
  chargeId: 'charge-1',
  amountCents: 5_000,
  createdAt: timestamp(),
  createdBy: 'admin-1',
  ...overrides,
});

const reversal = (overrides = {}) => ({
  familyId: 'family-1',
  paymentId: 'payment-1',
  amountCents: 2_000,
  currency: 'ARS',
  origin: 'manual',
  operationId: 'operation-2',
  idempotencyKey: 'reversal-key-1',
  unallocatedAmountCents: 1_000,
  reason: 'Correction',
  createdAt: timestamp(),
  createdBy: 'admin-1',
  ...overrides,
});

const allocationReversal = (overrides = {}) => ({
  familyId: 'family-1',
  paymentId: 'payment-1',
  paymentAllocationId: 'allocation-1',
  paymentReversalId: 'reversal-1',
  chargeId: 'charge-1',
  amountCents: 1_000,
  createdAt: timestamp(),
  createdBy: 'admin-1',
  ...overrides,
});

function makeService(documents = {}) {
  let queryCount = 0;
  const documentReads = [];
  const firestore = {
    collection: (_db, name) => ({ name }),
    doc: (collectionRef, id) => ({ name: collectionRef.name, id }),
    where: (field, operator, value) => ({ field, operator, value }),
    query: (collectionRef, ...filters) => ({ ...collectionRef, filters }),
    getDocs: async ({ name, filters }) => {
      queryCount += 1;
      const familyFilter = filters.find((filter) => filter.field === 'familyId');
      return {
        docs: (documents[name] ?? [])
          .filter(({ data }) => !familyFilter || data[familyFilter.field] === familyFilter.value)
          .map(({ id, data }) => ({ id, data: () => data })),
      };
    },
    getDoc: async ({ name, id }) => {
      documentReads.push(`${name}/${id}`);
      const found = (documents[name] ?? []).find((document) => document.id === id);
      return {
        exists: () => Boolean(found),
        data: () => found?.data,
      };
    },
  };
  const config = {
    db: {},
    auth: { currentUser: { uid: 'admin-1' } },
  };
  const exports = {};
  const mockedRequire = (specifier) => {
    if (specifier === 'firebase/firestore') return firestore;
    if (specifier === '../../../firebase/config') return config;
    throw new Error(`Unexpected dependency requested by treasury.service.ts: ${specifier}`);
  };

  runInNewContext(compiledService, { exports, require: mockedRequire });
  return {
    getFamilyLedgerData: exports.getFamilyLedgerData,
    get queryCount() {
      return queryCount;
    },
    get documentReads() {
      return [...documentReads];
    },
  };
}

function documentsFor(collectionName, id, data, additional = {}) {
  return {
    ...additional,
    [collectionName]: [{ id, data }],
  };
}

test('rejects family ids containing a slash before querying Firestore', async () => {
  const service = makeService();

  await assert.rejects(
    service.getFamilyLedgerData('family/other'),
    /familyId must be a non-empty string without slashes/,
  );
  assert.equal(service.queryCount, 0);
});

test('validates positive amounts on charges, allocations, and reversals', async (t) => {
  const cases = [
    ['charges', 'charge-1', charge({ amountCents: 0 }), /Charge document charge-1 has an invalid shape/],
    ['paymentAllocations', 'allocation-1', allocation({ amountCents: 0 }), /PaymentAllocation document allocation-1 has an invalid shape/],
    ['paymentReversals', 'reversal-1', reversal({ amountCents: 0 }), /PaymentReversal document reversal-1 has an invalid shape/],
    ['paymentAllocationReversals', 'allocation-reversal-1', allocationReversal({ amountCents: 0 }), /PaymentAllocationReversal document allocation-reversal-1 has an invalid shape/],
  ];

  for (const [collectionName, id, data, message] of cases) {
    await t.test(`${collectionName} rejects zero`, async () => {
      const service = makeService(documentsFor(collectionName, id, data));
      await assert.rejects(service.getFamilyLedgerData('family-1'), message);
    });
  }
});

test('applies payment amount validation according to payment status', async (t) => {
  await t.test('confirmed payments require a positive amount', async () => {
    const service = makeService(
      documentsFor('payments', 'payment-1', payment({ amountCents: 0 })),
    );
    await assert.rejects(
      service.getFamilyLedgerData('family-1'),
      /Payment document payment-1 has an invalid shape/,
    );
  });

  await t.test('non-confirmed payments may have a zero amount', async () => {
    const service = makeService(
      documentsFor('payments', 'payment-1', payment({
        status: 'pending',
        amountCents: 0,
        operationId: undefined,
        confirmedAt: undefined,
        confirmedBy: undefined,
      })),
    );
    const result = await service.getFamilyLedgerData('family-1');
    assert.equal(result.payments[0].amountCents, 0);
  });

  for (const status of ['rejected', 'cancelled']) {
    await t.test(`${status} payments may have a zero amount`, async () => {
      const service = makeService(
        documentsFor('payments', 'payment-1', payment({
          status,
          amountCents: 0,
          operationId: undefined,
          confirmedAt: undefined,
          confirmedBy: undefined,
        })),
      );
      const result = await service.getFamilyLedgerData('family-1');
      assert.equal(result.payments[0].status, status);
      assert.equal(result.payments[0].amountCents, 0);
    });
  }

  await t.test('non-confirmed payments still reject negative amounts', async () => {
    const service = makeService(
      documentsFor('payments', 'payment-1', payment({
        status: 'pending',
        amountCents: -1,
        operationId: undefined,
        confirmedAt: undefined,
        confirmedBy: undefined,
      })),
    );
    await assert.rejects(
      service.getFamilyLedgerData('family-1'),
      /Payment document payment-1 has an invalid shape/,
    );
  });
});

test('rejects references to documents that do not exist', async (t) => {
  const cases = [
    {
      label: 'allocation charge',
      documents: {
        payments: [{ id: 'payment-1', data: payment() }],
        paymentAllocations: [{ id: 'allocation-1', data: allocation() }],
      },
      expected: /PaymentAllocation document allocation-1 references missing charge "charge-1"/,
    },
    {
      label: 'payment reversal payment',
      documents: {
        paymentReversals: [{ id: 'reversal-1', data: reversal() }],
      },
      expected: /PaymentReversal document reversal-1 references missing payment "payment-1"/,
    },
    {
      label: 'allocation reversal payment',
      documents: {
        payments: [{ id: 'payment-1', data: payment() }],
        charges: [{ id: 'charge-1', data: charge() }],
        paymentAllocations: [{ id: 'allocation-1', data: allocation() }],
        paymentReversals: [{ id: 'reversal-1', data: reversal() }],
        paymentAllocationReversals: [{
          id: 'allocation-reversal-1',
          data: allocationReversal({ paymentId: 'missing-payment' }),
        }],
      },
      expected: /PaymentAllocationReversal document allocation-reversal-1 references missing payment "missing-payment"/,
    },
    {
      label: 'allocation reversal allocation',
      documents: {
        charges: [{ id: 'charge-1', data: charge() }],
        payments: [{ id: 'payment-1', data: payment() }],
        paymentReversals: [{ id: 'reversal-1', data: reversal() }],
        paymentAllocationReversals: [{
          id: 'allocation-reversal-1',
          data: allocationReversal(),
        }],
      },
      expected: /PaymentAllocationReversal document allocation-reversal-1 references missing payment allocation "allocation-1"/,
    },
    {
      label: 'allocation reversal payment reversal',
      documents: {
        charges: [{ id: 'charge-1', data: charge() }],
        payments: [{ id: 'payment-1', data: payment() }],
        paymentAllocations: [{ id: 'allocation-1', data: allocation() }],
        paymentAllocationReversals: [{
          id: 'allocation-reversal-1',
          data: allocationReversal(),
        }],
      },
      expected: /PaymentAllocationReversal document allocation-reversal-1 references missing payment reversal "reversal-1"/,
    },
    {
      label: 'allocation reversal charge',
      documents: {
        charges: [{ id: 'charge-1', data: charge() }],
        payments: [{ id: 'payment-1', data: payment() }],
        paymentAllocations: [{
          id: 'allocation-1',
          data: allocation({ chargeId: 'charge-1' }),
        }],
        paymentReversals: [{ id: 'reversal-1', data: reversal() }],
        paymentAllocationReversals: [{
          id: 'allocation-reversal-1',
          data: allocationReversal({ chargeId: 'missing-charge' }),
        }],
      },
      expected: /PaymentAllocationReversal document allocation-reversal-1 references missing charge "missing-charge"/,
    },
  ];

  for (const { label, documents, expected } of cases) {
    await t.test(`missing ${label}`, async () => {
      const service = makeService(documents);
      await assert.rejects(service.getFamilyLedgerData('family-1'), expected);
    });
  }
});

test('ignores missing allocation charges unless the referenced payment is confirmed', async (t) => {
  for (const status of ['pending', 'rejected', 'cancelled']) {
    await t.test(`${status} payment`, async () => {
      const service = makeService({
        payments: [{ id: 'payment-1', data: payment({
          status,
          operationId: undefined,
          confirmedAt: undefined,
          confirmedBy: undefined,
        }) }],
        paymentAllocations: [{ id: 'allocation-1', data: allocation() }],
      });

      const result = await service.getFamilyLedgerData('family-1');
      assert.equal(result.paymentAllocations.length, 1);
      assert.equal(service.documentReads.includes('charges/charge-1'), false);
    });
  }

  await t.test('missing payment', async () => {
    const service = makeService({
      paymentAllocations: [{ id: 'allocation-1', data: allocation() }],
    });

    const result = await service.getFamilyLedgerData('family-1');
    assert.equal(result.paymentAllocations.length, 1);
    assert.equal(service.documentReads.includes('charges/charge-1'), false);
  });
});

test('deduplicates referenced document reads and only reads referenced ids', async () => {
  const service = makeService({
    charges: [
      { id: 'charge-foreign', data: charge({ familyId: 'family-2' }) },
      { id: 'charge-unreferenced', data: charge({ familyId: 'family-2' }) },
    ],
    payments: [
      { id: 'payment-foreign', data: payment({ familyId: 'family-2' }) },
      { id: 'payment-unreferenced', data: payment({ familyId: 'family-2' }) },
    ],
    paymentAllocations: [
      { id: 'allocation-foreign', data: allocation({ familyId: 'family-2' }) },
      { id: 'allocation-unreferenced', data: allocation({ familyId: 'family-2' }) },
      { id: 'allocation-1', data: allocation({
        paymentId: 'payment-foreign',
        chargeId: 'charge-foreign',
      }) },
      { id: 'allocation-2', data: allocation({
        paymentId: 'payment-foreign',
        chargeId: 'charge-foreign',
      }) },
    ],
    paymentReversals: [
      { id: 'reversal-foreign', data: reversal({ familyId: 'family-2' }) },
      { id: 'reversal-unreferenced', data: reversal({ familyId: 'family-2' }) },
      { id: 'reversal-1', data: reversal({ paymentId: 'payment-foreign' }) },
    ],
    paymentAllocationReversals: [{
      id: 'allocation-reversal-1',
      data: allocationReversal({
        paymentId: 'payment-foreign',
        paymentAllocationId: 'allocation-foreign',
        paymentReversalId: 'reversal-foreign',
        chargeId: 'charge-foreign',
      }),
    }],
  });

  await assert.rejects(
    service.getFamilyLedgerData('family-1'),
    /belongs to family "family-2"/,
  );
  assert.deepEqual(service.documentReads.sort(), [
    'charges/charge-foreign',
    'paymentAllocations/allocation-foreign',
    'paymentReversals/reversal-foreign',
    'payments/payment-foreign',
  ]);
});

test('confirmed payments require valid operation and confirmation metadata', async (t) => {
  const cases = [
    ['operationId', ''],
    ['confirmedAt', null],
    ['confirmedBy', ''],
  ];

  for (const [field, invalidValue] of cases) {
    await t.test(`rejects invalid ${field}`, async () => {
      const service = makeService(
        documentsFor('payments', 'payment-1', payment({ [field]: invalidValue })),
      );
      await assert.rejects(
        service.getFamilyLedgerData('family-1'),
        /Payment document payment-1 has an invalid shape/,
      );
    });
  }
});

test('payment reversals cannot have unallocated amount greater than the reversal', async () => {
  const service = makeService(
    documentsFor('paymentReversals', 'reversal-1', reversal({
      amountCents: 1_000,
      unallocatedAmountCents: 1_001,
    })),
  );
  await assert.rejects(
    service.getFamilyLedgerData('family-1'),
    /PaymentReversal document reversal-1 has an invalid shape/,
  );
});

test('charges require a valid fee snapshot and consistent student data', async (t) => {
  const cases = [
    ['feeSchedule snapshot', charge({ feeSchedule: undefined })],
    ['feeSchedule rate', charge({ feeSchedule: { ...feeSchedule(), twoStudentsAmountCents: -1 } })],
    ['feeSchedule effective date', charge({
      feeSchedule: { ...feeSchedule(), effectiveFrom: undefined },
    })],
    ['feeSchedule required field', charge({
      feeSchedule: { ...feeSchedule(), threeStudentsAmountCents: undefined },
    })],
    ['active student ids', charge({ activeStudentIds: [''] })],
    ['active student count', charge({ activeStudentCount: 2 })],
    ['duplicate active student ids', charge({ activeStudentIds: ['student-1', 'student-1'], activeStudentCount: 2 })],
    ['due timestamp', charge({ dueAt: '2026-10-01' })],
  ];

  for (const [label, invalidCharge] of cases) {
    await t.test(`rejects invalid ${label}`, async () => {
      const service = makeService(documentsFor('charges', 'charge-1', invalidCharge));
      await assert.rejects(
        service.getFamilyLedgerData('family-1'),
        /Charge document charge-1 has an invalid shape/,
      );
    });
  }

  await t.test('allows a zero fee rate stored by the backend contract', async () => {
    const service = makeService(documentsFor('charges', 'charge-1', charge({
      feeSchedule: { ...feeSchedule(), additionalStudentAmountCents: 0 },
    })));
    const result = await service.getFamilyLedgerData('family-1');
    assert.equal(result.charges[0].feeSchedule.additionalStudentAmountCents, 0);
  });
});

test('rejects allocations whose family differs from their payment or charge', async (t) => {
  const cases = [
    {
      label: 'payment',
      documents: {
        charges: [{ id: 'charge-1', data: charge() }],
        payments: [{ id: 'payment-1', data: payment({ familyId: 'family-2' }) }],
        paymentAllocations: [{ id: 'allocation-1', data: allocation() }],
      },
    },
    {
      label: 'charge',
      documents: {
        payments: [{ id: 'payment-1', data: payment() }],
        charges: [{ id: 'charge-1', data: charge({ familyId: 'family-2' }) }],
        paymentAllocations: [{ id: 'allocation-1', data: allocation() }],
      },
    },
  ];

  for (const { label, documents } of cases) {
    await t.test(`mismatched ${label}`, async () => {
      const service = makeService(documents);
      await assert.rejects(
        service.getFamilyLedgerData('family-1'),
        /PaymentAllocation document allocation-1 belongs to family/,
      );
    });
  }
});

test('rejects reversals whose family differs from their payment', async () => {
  const service = makeService({
    payments: [{ id: 'payment-1', data: payment({ familyId: 'family-2' }) }],
    paymentReversals: [{ id: 'reversal-1', data: reversal() }],
  });
  await assert.rejects(
    service.getFamilyLedgerData('family-1'),
    /PaymentReversal document reversal-1 belongs to family/,
  );
});

test('rejects allocation reversals with cross-family related documents', async (t) => {
  const cases = [
    {
      label: 'payment',
      documents: {
        charges: [{ id: 'charge-1', data: charge() }],
        payments: [
          { id: 'payment-1', data: payment({ familyId: 'family-2' }) },
          { id: 'other-payment', data: payment({ idempotencyKey: 'other-key' }) },
        ],
        paymentAllocations: [{
          id: 'allocation-1',
          data: allocation({ paymentId: 'other-payment' }),
        }],
        paymentReversals: [{
          id: 'reversal-1',
          data: reversal({ paymentId: 'other-payment' }),
        }],
        paymentAllocationReversals: [{
          id: 'allocation-reversal-1',
          data: allocationReversal({ paymentId: 'payment-1' }),
        }],
      },
    },
    {
      label: 'allocation',
      documents: {
        charges: [
          { id: 'charge-1', data: charge() },
          { id: 'charge-foreign', data: charge({ familyId: 'family-2' }) },
        ],
        payments: [
          { id: 'payment-1', data: payment() },
          { id: 'payment-foreign', data: payment({ familyId: 'family-2' }) },
        ],
        paymentAllocations: [{
          id: 'allocation-1',
          data: allocation({
            familyId: 'family-2',
            paymentId: 'payment-foreign',
            chargeId: 'charge-foreign',
          }),
        }],
        paymentReversals: [{ id: 'reversal-1', data: reversal() }],
        paymentAllocationReversals: [{ id: 'allocation-reversal-1', data: allocationReversal() }],
      },
    },
    {
      label: 'payment reversal',
      documents: {
        charges: [{ id: 'charge-1', data: charge() }],
        payments: [
          { id: 'payment-1', data: payment() },
          { id: 'payment-foreign', data: payment({ familyId: 'family-2' }) },
        ],
        paymentAllocations: [{ id: 'allocation-1', data: allocation() }],
        paymentReversals: [{
          id: 'reversal-1',
          data: reversal({ familyId: 'family-2', paymentId: 'payment-foreign' }),
        }],
        paymentAllocationReversals: [{ id: 'allocation-reversal-1', data: allocationReversal() }],
      },
    },
    {
      label: 'charge',
      documents: {
        charges: [
          { id: 'charge-1', data: charge({ familyId: 'family-2' }) },
          { id: 'charge-local', data: charge() },
        ],
        payments: [{ id: 'payment-1', data: payment() }],
        paymentAllocations: [{
          id: 'allocation-1',
          data: allocation({ chargeId: 'charge-local' }),
        }],
        paymentReversals: [{ id: 'reversal-1', data: reversal() }],
        paymentAllocationReversals: [{ id: 'allocation-reversal-1', data: allocationReversal() }],
      },
    },
  ];

  for (const { label, documents } of cases) {
    await t.test(`mismatched ${label}`, async () => {
      const service = makeService(documents);
      await assert.rejects(
        service.getFamilyLedgerData('family-1'),
        /PaymentAllocationReversal document allocation-reversal-1 belongs to family/,
      );
    });
  }
});

test('rejects allocation reversal references that disagree with the original allocation or reversal', async (t) => {
  const cases = [
    {
      label: 'payment allocation',
      documents: {
        charges: [{ id: 'charge-1', data: charge() }],
        payments: [
          { id: 'payment-1', data: payment() },
          { id: 'other-payment', data: payment({ idempotencyKey: 'other-key' }) },
        ],
        paymentAllocations: [{ id: 'allocation-1', data: allocation({ paymentId: 'other-payment' }) }],
        paymentReversals: [{ id: 'reversal-1', data: reversal() }],
        paymentAllocationReversals: [{ id: 'allocation-reversal-1', data: allocationReversal() }],
      },
      expected: /references that do not match payment allocation/,
    },
    {
      label: 'payment reversal',
      documents: {
        charges: [{ id: 'charge-1', data: charge() }],
        payments: [
          { id: 'payment-1', data: payment() },
          { id: 'other-payment', data: payment({ idempotencyKey: 'other-key' }) },
        ],
        paymentAllocations: [{ id: 'allocation-1', data: allocation() }],
        paymentReversals: [{ id: 'reversal-1', data: reversal({ paymentId: 'other-payment' }) }],
        paymentAllocationReversals: [{ id: 'allocation-reversal-1', data: allocationReversal() }],
      },
      expected: /references payment reversal .* for a different payment/,
    },
  ];

  for (const { label, documents, expected } of cases) {
    await t.test(`inconsistent ${label}`, async () => {
      const service = makeService(documents);
      await assert.rejects(service.getFamilyLedgerData('family-1'), expected);
    });
  }
});
