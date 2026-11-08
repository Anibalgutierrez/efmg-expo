/**
 * Unit tests for features/treasury/utils/ledger-calculator.ts
 *
 * Run with:
 *   node --test --experimental-strip-types tests/ledger-calculator.test.mjs
 *
 * No Firestore access is needed – all inputs are plain JS objects.
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';

import { calculateFamilyLedger } from '../features/treasury/utils/ledger-calculator.ts';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Returns a minimal Firestore-like Timestamp stub. */
const ts = (millis) => ({
  toMillis: () => millis,
  seconds: Math.floor(millis / 1000),
  nanoseconds: 0,
});

const PERIOD_DUE = ts(1_000);

function makeCharge({
  id,
  amountCents = 10_000,
  status = 'open',
  period = '2026-01',
  dueAt = PERIOD_DUE,
} = {}) {
  return {
    id,
    familyId: 'family-1',
    period,
    status,
    amountCents,
    currency: 'ARS',
    feeSchedule: {
      id: 'schedule-1',
      effectiveFrom: ts(0),
      currency: 'ARS',
      oneStudentAmountCents: 10_000,
      twoStudentsAmountCents: 18_000,
      threeStudentsAmountCents: 24_000,
      additionalStudentAmountCents: 6_000,
    },
    activeStudentIds: ['student-1'],
    activeStudentCount: 1,
    dueAt,
    createdAt: ts(0),
    createdBy: 'admin',
  };
}

function makeConfirmedPayment({ id, amountCents = 10_000 } = {}) {
  return {
    id,
    familyId: 'family-1',
    amountCents,
    currency: 'ARS',
    origin: 'manual',
    status: 'confirmed',
    operationId: `op-${id}`,
    idempotencyKey: `key-${id}`,
    createdAt: ts(0),
    createdBy: 'admin',
    confirmedAt: ts(0),
    confirmedBy: 'admin',
  };
}

function makePendingPayment({ id, amountCents = 10_000 } = {}) {
  return {
    id,
    familyId: 'family-1',
    amountCents,
    currency: 'ARS',
    origin: 'manual',
    status: 'pending',
    idempotencyKey: `key-${id}`,
    createdAt: ts(0),
    createdBy: 'admin',
  };
}

function makeAllocation({ id, paymentId, chargeId, amountCents }) {
  return {
    id,
    familyId: 'family-1',
    paymentId,
    chargeId,
    amountCents,
    createdAt: ts(0),
    createdBy: 'admin',
  };
}

function makeReversal({ id, paymentId, amountCents, unallocatedAmountCents = 0 }) {
  return {
    id,
    familyId: 'family-1',
    paymentId,
    amountCents,
    currency: 'ARS',
    origin: 'manual',
    operationId: `op-rev-${id}`,
    idempotencyKey: `key-rev-${id}`,
    unallocatedAmountCents,
    reason: 'test reversal',
    createdAt: ts(0),
    createdBy: 'admin',
  };
}

function makeAllocationReversal({
  id,
  paymentId,
  paymentAllocationId,
  paymentReversalId,
  chargeId,
  amountCents,
}) {
  return {
    id,
    familyId: 'family-1',
    paymentId,
    paymentAllocationId,
    paymentReversalId,
    chargeId,
    amountCents,
    createdAt: ts(0),
    createdBy: 'admin',
  };
}

// ---------------------------------------------------------------------------
// ── TESTS VÁLIDOS (escenarios correctos) ────────────────────────────────────
// ---------------------------------------------------------------------------

test('familia sin movimientos – todos los balances en cero', () => {
  const result = calculateFamilyLedger([], [], [], [], []);

  assert.equal(result.totalDebtCents, 0);
  assert.equal(result.availableCreditCents, 0);
  assert.equal(result.netBalanceCents, 0);
  assert.deepEqual(result.charges, []);
  assert.deepEqual(result.confirmedPayments, []);
});

test('cargo impago – totalDebt igual al monto del cargo', () => {
  const charges = [makeCharge({ id: 'charge-1', amountCents: 10_000 })];

  const result = calculateFamilyLedger(charges, [], [], [], []);

  assert.equal(result.totalDebtCents, 10_000);
  assert.equal(result.availableCreditCents, 0);
  assert.equal(result.netBalanceCents, -10_000);
  assert.equal(result.charges.length, 1);
  assert.equal(result.charges[0].pendingAmountCents, 10_000);
  assert.equal(result.charges[0].netPaidAmountCents, 0);
});

test('pago total – cargo queda saldado y sin crédito disponible', () => {
  const charges = [makeCharge({ id: 'charge-1', amountCents: 10_000, status: 'paid' })];
  const payments = [makeConfirmedPayment({ id: 'payment-1', amountCents: 10_000 })];
  const allocations = [
    makeAllocation({ id: 'alloc-1', paymentId: 'payment-1', chargeId: 'charge-1', amountCents: 10_000 }),
  ];

  const result = calculateFamilyLedger(charges, payments, allocations, [], []);

  assert.equal(result.totalDebtCents, 0);
  assert.equal(result.availableCreditCents, 0);
  assert.equal(result.netBalanceCents, 0);
  assert.equal(result.charges[0].netPaidAmountCents, 10_000);
  assert.equal(result.charges[0].pendingAmountCents, 0);
});

test('pago parcial – deuda residual correcta', () => {
  const charges = [makeCharge({ id: 'charge-1', amountCents: 10_000, status: 'partially_paid' })];
  const payments = [makeConfirmedPayment({ id: 'payment-1', amountCents: 4_000 })];
  const allocations = [
    makeAllocation({ id: 'alloc-1', paymentId: 'payment-1', chargeId: 'charge-1', amountCents: 4_000 }),
  ];

  const result = calculateFamilyLedger(charges, payments, allocations, [], []);

  assert.equal(result.totalDebtCents, 6_000);
  assert.equal(result.availableCreditCents, 0);
  assert.equal(result.netBalanceCents, -6_000);
  assert.equal(result.charges[0].netPaidAmountCents, 4_000);
  assert.equal(result.charges[0].pendingAmountCents, 6_000);
});

test('charge status must match its net paid amount', () => {
  const validCases = [
    { status: 'open', paidAmountCents: 0 },
    { status: 'partially_paid', paidAmountCents: 4_000 },
    { status: 'paid', paidAmountCents: 10_000 },
    { status: 'void', paidAmountCents: 0 },
  ];

  for (const { status, paidAmountCents } of validCases) {
    const charge = makeCharge({ id: `charge-${status}`, amountCents: 10_000, status });
    const payments = paidAmountCents > 0
      ? [makeConfirmedPayment({ id: `payment-${status}`, amountCents: paidAmountCents })]
      : [];
    const allocations = paidAmountCents > 0
      ? [makeAllocation({
        id: `allocation-${status}`,
        paymentId: `payment-${status}`,
        chargeId: charge.id,
        amountCents: paidAmountCents,
      })]
      : [];

    const result = calculateFamilyLedger([charge], payments, allocations, [], []);
    assert.equal(result.charges[0].netPaidAmountCents, paidAmountCents);
  }
});

test('rejects charge statuses inconsistent with their net paid amount', () => {
  const invalidCases = [
    { status: 'open', paidAmountCents: 1 },
    { status: 'partially_paid', paidAmountCents: 0 },
    { status: 'partially_paid', paidAmountCents: 10_000 },
    { status: 'paid', paidAmountCents: 9_999 },
  ];

  for (const { status, paidAmountCents } of invalidCases) {
    const charge = makeCharge({ id: `charge-${status}`, amountCents: 10_000, status });
    const payments = paidAmountCents > 0
      ? [makeConfirmedPayment({ id: `payment-${status}`, amountCents: paidAmountCents })]
      : [];
    const allocations = paidAmountCents > 0
      ? [makeAllocation({
        id: `allocation-${status}`,
        paymentId: `payment-${status}`,
        chargeId: charge.id,
        amountCents: paidAmountCents,
      })]
      : [];

    assert.throws(
      () => calculateFamilyLedger([charge], payments, allocations, [], []),
      /status ".*" is inconsistent with netPaidAmountCents/,
      `${status} with net paid ${paidAmountCents}`,
    );
  }
});

test('pago superior a la deuda – excedente queda como crédito disponible', () => {
  const charges = [makeCharge({ id: 'charge-1', amountCents: 8_000, status: 'paid' })];
  const payments = [makeConfirmedPayment({ id: 'payment-1', amountCents: 10_000 })];
  const allocations = [
    makeAllocation({ id: 'alloc-1', paymentId: 'payment-1', chargeId: 'charge-1', amountCents: 8_000 }),
  ];

  const result = calculateFamilyLedger(charges, payments, allocations, [], []);

  assert.equal(result.totalDebtCents, 0);
  assert.equal(result.availableCreditCents, 2_000);
  assert.equal(result.netBalanceCents, 2_000);
});

test('varios cargos – FIFO: el cargo más antiguo se paga primero', () => {
  const charges = [
    makeCharge({ id: 'charge-jan', amountCents: 5_000, status: 'paid',           dueAt: ts(1_000), period: '2026-01' }),
    makeCharge({ id: 'charge-feb', amountCents: 5_000, status: 'partially_paid', dueAt: ts(2_000), period: '2026-02' }),
    makeCharge({ id: 'charge-mar', amountCents: 5_000, status: 'open',           dueAt: ts(3_000), period: '2026-03' }),
  ];
  const payments = [makeConfirmedPayment({ id: 'payment-1', amountCents: 7_000 })];
  // FIFO: 5 000 a enero, 2 000 a febrero
  const allocations = [
    makeAllocation({ id: 'alloc-jan', paymentId: 'payment-1', chargeId: 'charge-jan', amountCents: 5_000 }),
    makeAllocation({ id: 'alloc-feb', paymentId: 'payment-1', chargeId: 'charge-feb', amountCents: 2_000 }),
  ];

  const result = calculateFamilyLedger(charges, payments, allocations, [], []);

  assert.equal(result.totalDebtCents, 3_000 + 5_000); // feb residual + mar completo
  assert.equal(result.availableCreditCents, 0);
  assert.equal(result.netBalanceCents, -8_000);

  const jan = result.charges.find((c) => c.charge.id === 'charge-jan');
  const feb = result.charges.find((c) => c.charge.id === 'charge-feb');
  const mar = result.charges.find((c) => c.charge.id === 'charge-mar');

  assert.equal(jan.netPaidAmountCents, 5_000);
  assert.equal(jan.pendingAmountCents, 0);
  assert.equal(feb.netPaidAmountCents, 2_000);
  assert.equal(feb.pendingAmountCents, 3_000);
  assert.equal(mar.netPaidAmountCents, 0);
  assert.equal(mar.pendingAmountCents, 5_000);
});

test('reversa parcial – parte de la imputación vuelve a ser deuda', () => {
  const charges = [makeCharge({ id: 'charge-1', amountCents: 10_000, status: 'partially_paid' })];
  const payments = [makeConfirmedPayment({ id: 'payment-1', amountCents: 10_000 })];
  const allocations = [
    makeAllocation({ id: 'alloc-1', paymentId: 'payment-1', chargeId: 'charge-1', amountCents: 10_000 }),
  ];
  const reversals = [makeReversal({ id: 'rev-1', paymentId: 'payment-1', amountCents: 3_000, unallocatedAmountCents: 0 })];
  const allocationReversals = [
    makeAllocationReversal({
      id: 'alloc-rev-1',
      paymentId: 'payment-1',
      paymentAllocationId: 'alloc-1',
      paymentReversalId: 'rev-1',
      chargeId: 'charge-1',
      amountCents: 3_000,
    }),
  ];

  const result = calculateFamilyLedger(charges, payments, allocations, reversals, allocationReversals);

  // netPaid = 10 000 − 3 000 = 7 000; pendiente = 10 000 − 7 000 = 3 000
  assert.equal(result.charges[0].netPaidAmountCents, 7_000);
  assert.equal(result.charges[0].pendingAmountCents, 3_000);
  assert.equal(result.totalDebtCents, 3_000);
  assert.equal(result.availableCreditCents, 0);
  assert.equal(result.netBalanceCents, -3_000);
});

test('reversa total – toda la imputación se deshace y el cargo vuelve a estar abierto', () => {
  const charges = [makeCharge({ id: 'charge-1', amountCents: 10_000, status: 'open' })];
  const payments = [makeConfirmedPayment({ id: 'payment-1', amountCents: 10_000 })];
  const allocations = [
    makeAllocation({ id: 'alloc-1', paymentId: 'payment-1', chargeId: 'charge-1', amountCents: 10_000 }),
  ];
  const reversals = [makeReversal({ id: 'rev-1', paymentId: 'payment-1', amountCents: 10_000, unallocatedAmountCents: 0 })];
  const allocationReversals = [
    makeAllocationReversal({
      id: 'alloc-rev-1',
      paymentId: 'payment-1',
      paymentAllocationId: 'alloc-1',
      paymentReversalId: 'rev-1',
      chargeId: 'charge-1',
      amountCents: 10_000,
    }),
  ];

  const result = calculateFamilyLedger(charges, payments, allocations, reversals, allocationReversals);

  assert.equal(result.charges[0].netPaidAmountCents, 0);
  assert.equal(result.charges[0].pendingAmountCents, 10_000);
  assert.equal(result.totalDebtCents, 10_000);
  assert.equal(result.availableCreditCents, 0);
  assert.equal(result.netBalanceCents, -10_000);
});

test('reversa de importe no imputado – el crédito disponible disminuye', () => {
  // Pago de 10 000, solo 6 000 imputados → 4 000 eran crédito libre.
  // Se revierte 2 000 puramente del importe no imputado.
  const charges = [makeCharge({ id: 'charge-1', amountCents: 6_000, status: 'paid' })];
  const payments = [makeConfirmedPayment({ id: 'payment-1', amountCents: 10_000 })];
  const allocations = [
    makeAllocation({ id: 'alloc-1', paymentId: 'payment-1', chargeId: 'charge-1', amountCents: 6_000 }),
  ];
  // unallocatedAmountCents == amountCents → ninguna imputación revertida
  const reversals = [
    makeReversal({ id: 'rev-1', paymentId: 'payment-1', amountCents: 2_000, unallocatedAmountCents: 2_000 }),
  ];

  const result = calculateFamilyLedger(charges, payments, allocations, reversals, []);

  // effectiveCents = 10 000 − 2 000 = 8 000
  // netAllocated   = 6 000 (ninguna reversa de imputación)
  // unallocated    = 8 000 − 6 000 = 2 000
  assert.equal(result.availableCreditCents, 2_000);
  assert.equal(result.totalDebtCents, 0);
  assert.equal(result.netBalanceCents, 2_000);
});

test('pagos pendientes, rechazados y cancelados se excluyen del cálculo', () => {
  const charges = [makeCharge({ id: 'charge-1', amountCents: 10_000 })];
  const payments = [
    makePendingPayment({ id: 'pay-pending', amountCents: 10_000 }),
    { ...makeConfirmedPayment({ id: 'pay-rejected',  amountCents: 10_000 }), status: 'rejected' },
    { ...makeConfirmedPayment({ id: 'pay-cancelled', amountCents: 10_000 }), status: 'cancelled' },
  ];
  const allocations = [
    makeAllocation({ id: 'alloc-p', paymentId: 'pay-pending',   chargeId: 'charge-1', amountCents: 10_000 }),
    makeAllocation({ id: 'alloc-r', paymentId: 'pay-rejected',  chargeId: 'charge-1', amountCents: 10_000 }),
    makeAllocation({ id: 'alloc-c', paymentId: 'pay-cancelled', chargeId: 'charge-1', amountCents: 10_000 }),
  ];

  const result = calculateFamilyLedger(charges, payments, allocations, [], []);

  assert.equal(result.totalDebtCents, 10_000);
  assert.equal(result.availableCreditCents, 0);
  assert.equal(result.netBalanceCents, -10_000);
  assert.equal(result.confirmedPayments.length, 0);
});

// ---------------------------------------------------------------------------
// ── TESTS DE INTEGRIDAD (escenarios inválidos deben lanzar Error) ───────────
// ---------------------------------------------------------------------------

test('ERROR – reversa que referencia un cargo incorrecto', () => {
  // alloc-1 pertenece a charge-1, pero la reversa declara charge-2.
  const charges = [
    makeCharge({ id: 'charge-1', amountCents: 10_000 }),
    makeCharge({ id: 'charge-2', amountCents: 10_000 }),
  ];
  const payments = [makeConfirmedPayment({ id: 'payment-1', amountCents: 10_000 })];
  const allocations = [
    makeAllocation({ id: 'alloc-1', paymentId: 'payment-1', chargeId: 'charge-1', amountCents: 10_000 }),
  ];
  const reversals = [
    makeReversal({ id: 'rev-1', paymentId: 'payment-1', amountCents: 5_000, unallocatedAmountCents: 0 }),
  ];
  const allocationReversals = [
    makeAllocationReversal({
      id: 'alloc-rev-1',
      paymentId: 'payment-1',
      paymentAllocationId: 'alloc-1',
      paymentReversalId: 'rev-1',
      chargeId: 'charge-2',          // ← cargo incorrecto
      amountCents: 5_000,
    }),
  ];

  assert.throws(
    () => calculateFamilyLedger(charges, payments, allocations, reversals, allocationReversals),
    /chargeId "charge-2".*chargeId "charge-1"|chargeId "charge-1".*chargeId "charge-2"/,
  );
});

test('ERROR – reversa que referencia un pago incorrecto', () => {
  // alloc-1 pertenece a payment-1, pero la reversa declara payment-2.
  const charges = [makeCharge({ id: 'charge-1', amountCents: 10_000 })];
  const payments = [
    makeConfirmedPayment({ id: 'payment-1', amountCents: 10_000 }),
    makeConfirmedPayment({ id: 'payment-2', amountCents: 10_000 }),
  ];
  const allocations = [
    makeAllocation({ id: 'alloc-1', paymentId: 'payment-1', chargeId: 'charge-1', amountCents: 10_000 }),
  ];
  const reversals = [
    makeReversal({ id: 'rev-1', paymentId: 'payment-1', amountCents: 5_000, unallocatedAmountCents: 0 }),
  ];
  const allocationReversals = [
    makeAllocationReversal({
      id: 'alloc-rev-1',
      paymentId: 'payment-2',        // ← pago incorrecto
      paymentAllocationId: 'alloc-1',
      paymentReversalId: 'rev-1',
      chargeId: 'charge-1',
      amountCents: 5_000,
    }),
  ];

  assert.throws(
    () => calculateFamilyLedger(charges, payments, allocations, reversals, allocationReversals),
    /paymentId "payment-2".*paymentId "payment-1"|paymentId "payment-1".*paymentId "payment-2"/,
  );
});

test('ERROR – reversas acumuladas superiores a la imputación original', () => {
  // alloc-1 vale 5 000, pero se intentan revertir 3 000 + 3 000 = 6 000.
  const charges = [makeCharge({ id: 'charge-1', amountCents: 10_000, status: 'partially_paid' })];
  const payments = [makeConfirmedPayment({ id: 'payment-1', amountCents: 10_000 })];
  const allocations = [
    makeAllocation({ id: 'alloc-1', paymentId: 'payment-1', chargeId: 'charge-1', amountCents: 5_000 }),
  ];
  // Dos reversas separadas que suman más que la imputación.
  const reversals = [
    makeReversal({ id: 'rev-1', paymentId: 'payment-1', amountCents: 3_000, unallocatedAmountCents: 0 }),
    makeReversal({ id: 'rev-2', paymentId: 'payment-1', amountCents: 3_000, unallocatedAmountCents: 0 }),
  ];
  const allocationReversals = [
    makeAllocationReversal({
      id: 'alloc-rev-1',
      paymentId: 'payment-1',
      paymentAllocationId: 'alloc-1',
      paymentReversalId: 'rev-1',
      chargeId: 'charge-1',
      amountCents: 3_000,
    }),
    makeAllocationReversal({
      id: 'alloc-rev-2',
      paymentId: 'payment-1',
      paymentAllocationId: 'alloc-1',  // ← misma imputación
      paymentReversalId: 'rev-2',
      chargeId: 'charge-1',
      amountCents: 3_000,              // ← total = 6 000 > 5 000
    }),
  ];

  assert.throws(
    () => calculateFamilyLedger(charges, payments, allocations, reversals, allocationReversals),
    /Cumulative reversals for PaymentAllocation alloc-1/,
  );
});

test('ERROR – reversas acumuladas superiores al pago original', () => {
  // payment-1 vale 8 000, se intentan revertir 5 000 + 5 000 = 10 000.
  const charges = [makeCharge({ id: 'charge-1', amountCents: 8_000, status: 'open' })];
  const payments = [makeConfirmedPayment({ id: 'payment-1', amountCents: 8_000 })];
  const allocations = [];
  // Dos reversas que superan el monto del pago.
  const reversals = [
    makeReversal({ id: 'rev-1', paymentId: 'payment-1', amountCents: 5_000, unallocatedAmountCents: 5_000 }),
    makeReversal({ id: 'rev-2', paymentId: 'payment-1', amountCents: 5_000, unallocatedAmountCents: 5_000 }),
  ];

  assert.throws(
    () => calculateFamilyLedger(charges, payments, allocations, reversals, []),
    /Cumulative reversals for payment payment-1/,
  );
});

test('ERROR – desglose incorrecto: unallocated + allocations no suma el total de la reversa', () => {
  // rev-1 declara amountCents=10 000, unallocated=2 000, pero la única
  // reversa de imputación vinculada es de 6 000 → 2 000 + 6 000 = 8 000 ≠ 10 000.
  const charges = [makeCharge({ id: 'charge-1', amountCents: 10_000, status: 'partially_paid' })];
  const payments = [makeConfirmedPayment({ id: 'payment-1', amountCents: 10_000 })];
  const allocations = [
    makeAllocation({ id: 'alloc-1', paymentId: 'payment-1', chargeId: 'charge-1', amountCents: 8_000 }),
  ];
  const reversals = [
    makeReversal({ id: 'rev-1', paymentId: 'payment-1', amountCents: 10_000, unallocatedAmountCents: 2_000 }),
  ];
  const allocationReversals = [
    makeAllocationReversal({
      id: 'alloc-rev-1',
      paymentId: 'payment-1',
      paymentAllocationId: 'alloc-1',
      paymentReversalId: 'rev-1',
      chargeId: 'charge-1',
      amountCents: 6_000, // 2 000 + 6 000 = 8 000 ≠ 10 000
    }),
  ];

  assert.throws(
    () => calculateFamilyLedger(charges, payments, allocations, reversals, allocationReversals),
    /PaymentReversal rev-1 declares amountCents=10000/,
  );
});

test('VÁLIDO – reversa parcial mixta: afecta simultáneamente crédito libre e importe imputado', () => {
  // Pago de 10 000:
  //   - 7 000 imputados al charge-1
  //   - 3 000 crédito libre (no imputado)
  // Reversa de 5 000:
  //   - 2 000 del crédito libre (unallocatedAmountCents = 2 000)
  //   - 3 000 revertidos de la imputación (allocationReversal de 3 000)
  const charges = [makeCharge({ id: 'charge-1', amountCents: 10_000, status: 'partially_paid' })];
  const payments = [makeConfirmedPayment({ id: 'payment-1', amountCents: 10_000 })];
  const allocations = [
    makeAllocation({ id: 'alloc-1', paymentId: 'payment-1', chargeId: 'charge-1', amountCents: 7_000 }),
  ];
  const reversals = [
    makeReversal({ id: 'rev-1', paymentId: 'payment-1', amountCents: 5_000, unallocatedAmountCents: 2_000 }),
  ];
  const allocationReversals = [
    makeAllocationReversal({
      id: 'alloc-rev-1',
      paymentId: 'payment-1',
      paymentAllocationId: 'alloc-1',
      paymentReversalId: 'rev-1',
      chargeId: 'charge-1',
      amountCents: 3_000, // 2 000 (unalloc) + 3 000 (alloc) = 5 000 ✓
    }),
  ];

  const result = calculateFamilyLedger(charges, payments, allocations, reversals, allocationReversals);

  // netPaid al charge-1 = 7 000 − 3 000 = 4 000
  // pendiente charge-1  = 10 000 − 4 000 = 6 000
  assert.equal(result.charges[0].netPaidAmountCents, 4_000);
  assert.equal(result.charges[0].pendingAmountCents, 6_000);
  assert.equal(result.totalDebtCents, 6_000);

  // effectiveCents  = 10 000 − 5 000 = 5 000
  // netAllocated    = 7 000 − 3 000  = 4 000
  // unallocated     = 5 000 − 4 000  = 1 000
  assert.equal(result.availableCreditCents, 1_000);
  assert.equal(result.netBalanceCents, 1_000 - 6_000); // -5 000
});

test('ERROR – toda reversa debe referenciar un pago existente y confirmado', () => {
  const reversal = makeReversal({
    id: 'rev-1',
    paymentId: 'payment-1',
    amountCents: 1_000,
    unallocatedAmountCents: 1_000,
  });

  assert.throws(
    () => calculateFamilyLedger([], [], [], [reversal], []),
    /PaymentReversal rev-1 references unknown Payment "payment-1"/,
  );
  assert.throws(
    () => calculateFamilyLedger(
      [],
      [makePendingPayment({ id: 'payment-1' })],
      [],
      [reversal],
      [],
    ),
    /PaymentReversal rev-1 references Payment "payment-1" with status "pending".*confirmed/,
  );
});

test('ERROR – un cargo void no puede conservar imputaciones netas', () => {
  const charge = makeCharge({ id: 'charge-void', status: 'void' });
  const payment = makeConfirmedPayment({ id: 'payment-1' });
  const allocation = makeAllocation({
    id: 'alloc-1',
    paymentId: payment.id,
    chargeId: charge.id,
    amountCents: 1_000,
  });

  assert.throws(
    () => calculateFamilyLedger([charge], [payment], [allocation], [], []),
    /Void charge charge-void must have netPaidAmountCents equal to 0, got 1000/,
  );
});

test('ERROR – IDs duplicados se rechazan en todas las colecciones', () => {
  const charge = makeCharge({ id: 'charge-1' });
  const payment = makeConfirmedPayment({ id: 'payment-1' });
  const allocation = makeAllocation({
    id: 'alloc-1',
    paymentId: payment.id,
    chargeId: charge.id,
    amountCents: 1_000,
  });
  const reversal = makeReversal({
    id: 'rev-1',
    paymentId: payment.id,
    amountCents: 1_000,
    unallocatedAmountCents: 1_000,
  });
  const allocationReversal = makeAllocationReversal({
    id: 'alloc-rev-1',
    paymentId: payment.id,
    paymentAllocationId: allocation.id,
    paymentReversalId: reversal.id,
    chargeId: charge.id,
    amountCents: 1_000,
  });
  const cases = [
    { collection: 'charges', args: [[charge, { ...charge }], [], [], [], []] },
    { collection: 'payments', args: [[], [payment, { ...payment }], [], [], []] },
    { collection: 'paymentAllocations', args: [[], [], [allocation, { ...allocation }], [], []] },
    { collection: 'paymentReversals', args: [[], [], [], [reversal, { ...reversal }], []] },
    {
      collection: 'paymentAllocationReversals',
      args: [[], [], [], [], [allocationReversal, { ...allocationReversal }]],
    },
  ];

  for (const { collection, args } of cases) {
    assert.throws(
      () => calculateFamilyLedger(...args),
      new RegExp(`Duplicate id .* found in ${collection}`),
    );
  }
});

test('ERROR – importes inválidos se rechazan en cada tipo de movimiento', () => {
  const charge = makeCharge({ id: 'charge-1' });
  const payment = makeConfirmedPayment({ id: 'payment-1' });
  const allocation = makeAllocation({
    id: 'alloc-1',
    paymentId: payment.id,
    chargeId: charge.id,
    amountCents: 1_000,
  });
  const reversal = makeReversal({
    id: 'rev-1',
    paymentId: payment.id,
    amountCents: 1_000,
    unallocatedAmountCents: 1_000,
  });
  const allocationReversal = makeAllocationReversal({
    id: 'alloc-rev-1',
    paymentId: payment.id,
    paymentAllocationId: allocation.id,
    paymentReversalId: reversal.id,
    chargeId: charge.id,
    amountCents: 1_000,
  });
  const cases = [
    {
      args: [[{ ...charge, amountCents: 0 }], [], [], [], []],
      message: /Charge charge-1\.amountCents must be a positive safe integer/,
    },
    {
      args: [[], [{ ...payment, amountCents: 0 }], [], [], []],
      message: /Payment payment-1\.amountCents must be a positive safe integer/,
    },
    {
      args: [[], [payment], [{ ...allocation, amountCents: 0 }], [], []],
      message: /PaymentAllocation alloc-1\.amountCents must be a positive safe integer/,
    },
    {
      args: [[], [], [], [{ ...reversal, amountCents: 0 }], []],
      message: /PaymentReversal rev-1\.amountCents must be a positive safe integer/,
    },
    {
      args: [[], [], [], [{ ...reversal, unallocatedAmountCents: -1 }], []],
      message: /PaymentReversal rev-1\.unallocatedAmountCents must be a non-negative safe integer/,
    },
    {
      args: [[], [], [], [], [{ ...allocationReversal, amountCents: 0 }]],
      message: /PaymentAllocationReversal alloc-rev-1\.amountCents must be a positive safe integer/,
    },
  ];

  for (const { args, message } of cases) {
    assert.throws(() => calculateFamilyLedger(...args), message);
  }
});

test('ERROR – referencias desconocidas de asignaciones y reversas se rechazan', () => {
  const charge = makeCharge({ id: 'charge-1' });
  const payment = makeConfirmedPayment({ id: 'payment-1' });
  const allocation = makeAllocation({
    id: 'alloc-1',
    paymentId: payment.id,
    chargeId: charge.id,
    amountCents: 1_000,
  });
  const reversal = makeReversal({
    id: 'rev-1',
    paymentId: payment.id,
    amountCents: 1_000,
    unallocatedAmountCents: 0,
  });
  const allocationReversal = makeAllocationReversal({
    id: 'alloc-rev-1',
    paymentId: payment.id,
    paymentAllocationId: allocation.id,
    paymentReversalId: reversal.id,
    chargeId: charge.id,
    amountCents: 1_000,
  });

  assert.throws(
    () => calculateFamilyLedger(
      [],
      [payment],
      [makeAllocation({ ...allocation, chargeId: 'missing-charge' })],
      [],
      [],
    ),
    /PaymentAllocation alloc-1 references unknown charge "missing-charge"/,
  );
  assert.throws(
    () => calculateFamilyLedger(
      [charge],
      [payment],
      [allocation],
      [],
      [allocationReversal],
    ),
    /PaymentAllocationReversal alloc-rev-1 references unknown PaymentReversal "rev-1"/,
  );
  assert.throws(
    () => calculateFamilyLedger(
      [charge],
      [payment],
      [allocation],
      [reversal],
      [{ ...allocationReversal, paymentAllocationId: 'missing-allocation' }],
    ),
    /PaymentAllocationReversal alloc-rev-1 references unknown PaymentAllocation "missing-allocation"/,
  );
});

test('ERROR – acumuladores que exceden el entero seguro se rechazan', () => {
  const halfSafe = 4_503_599_627_370_496;
  const maxSafe = Number.MAX_SAFE_INTEGER;

  assert.throws(
    () => calculateFamilyLedger([
      makeCharge({ id: 'charge-1', amountCents: maxSafe }),
      makeCharge({ id: 'charge-2', amountCents: maxSafe }),
    ], [], [], [], []),
    /totalDebtCents accumulator overflowed/,
  );

  assert.throws(
    () => calculateFamilyLedger(
      [],
      [
        makeConfirmedPayment({ id: 'payment-1', amountCents: maxSafe }),
        makeConfirmedPayment({ id: 'payment-2', amountCents: maxSafe }),
      ],
      [],
      [],
      [],
    ),
    /availableCreditCents accumulator overflowed/,
  );

  assert.throws(
    () => calculateFamilyLedger(
      [makeCharge({ id: 'charge-1', amountCents: maxSafe })],
      [
        makeConfirmedPayment({ id: 'payment-1', amountCents: maxSafe }),
        makeConfirmedPayment({ id: 'payment-2', amountCents: maxSafe }),
      ],
      [
        makeAllocation({
          id: 'alloc-1',
          paymentId: 'payment-1',
          chargeId: 'charge-1',
          amountCents: halfSafe,
        }),
        makeAllocation({
          id: 'alloc-2',
          paymentId: 'payment-2',
          chargeId: 'charge-1',
          amountCents: halfSafe,
        }),
      ],
      [],
      [],
    ),
    /Net paid accumulator for charge charge-1 overflowed/,
  );

  assert.throws(
    () => calculateFamilyLedger(
      [
        makeCharge({ id: 'charge-1', amountCents: halfSafe, status: 'paid' }),
        makeCharge({ id: 'charge-2', amountCents: halfSafe, status: 'paid' }),
      ],
      [makeConfirmedPayment({ id: 'payment-1', amountCents: maxSafe })],
      [
        makeAllocation({
          id: 'alloc-1',
          paymentId: 'payment-1',
          chargeId: 'charge-1',
          amountCents: halfSafe,
        }),
        makeAllocation({
          id: 'alloc-2',
          paymentId: 'payment-1',
          chargeId: 'charge-2',
          amountCents: halfSafe,
        }),
      ],
      [],
      [],
    ),
    /Net-allocated accumulator for payment payment-1 overflowed/,
  );

  assert.throws(
    () => calculateFamilyLedger(
      [],
      [makeConfirmedPayment({ id: 'payment-1', amountCents: maxSafe })],
      [],
      [
        makeReversal({
          id: 'rev-1',
          paymentId: 'payment-1',
          amountCents: halfSafe,
          unallocatedAmountCents: halfSafe,
        }),
        makeReversal({
          id: 'rev-2',
          paymentId: 'payment-1',
          amountCents: halfSafe,
          unallocatedAmountCents: halfSafe,
        }),
      ],
      [],
    ),
    /Cumulative reversals for payment payment-1 overflowed/,
  );

  assert.throws(
    () => calculateFamilyLedger(
      [
        makeCharge({ id: 'charge-1', amountCents: halfSafe }),
        makeCharge({ id: 'charge-2', amountCents: halfSafe }),
      ],
      [makeConfirmedPayment({ id: 'payment-1', amountCents: maxSafe })],
      [
        makeAllocation({
          id: 'alloc-1',
          paymentId: 'payment-1',
          chargeId: 'charge-1',
          amountCents: halfSafe,
        }),
        makeAllocation({
          id: 'alloc-2',
          paymentId: 'payment-1',
          chargeId: 'charge-2',
          amountCents: halfSafe,
        }),
      ],
      [makeReversal({
        id: 'rev-1',
        paymentId: 'payment-1',
        amountCents: maxSafe,
      })],
      [
        makeAllocationReversal({
          id: 'alloc-rev-1',
          paymentId: 'payment-1',
          paymentAllocationId: 'alloc-1',
          paymentReversalId: 'rev-1',
          chargeId: 'charge-1',
          amountCents: halfSafe,
        }),
        makeAllocationReversal({
          id: 'alloc-rev-2',
          paymentId: 'payment-1',
          paymentAllocationId: 'alloc-2',
          paymentReversalId: 'rev-1',
          chargeId: 'charge-2',
          amountCents: halfSafe,
        }),
      ],
    ),
    /Sum of allocationReversals for PaymentReversal rev-1 overflowed/,
  );
});
