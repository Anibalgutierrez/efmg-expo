import type { FamilyCharge } from '../types/charge.types';
import type {
  FamilyPayment,
  ConfirmedFamilyPayment,
  PaymentReversal,
} from '../types/payment.types';
import type {
  PaymentAllocation,
  PaymentAllocationReversal,
} from '../types/payment-allocation.types';

// ---------------------------------------------------------------------------
// Public result types
// ---------------------------------------------------------------------------

/**
 * Per-charge breakdown within the ledger summary.
 */
export interface ChargeEntry {
  /** The original charge document. */
  readonly charge: FamilyCharge;
  /**
   * Net amount already paid toward this charge (allocations minus their
   * reversals). Always a non-negative safe integer.
   */
  readonly netPaidAmountCents: number;
  /**
   * Amount still owed on this charge.
   * = charge.amountCents − netPaidAmountCents  (0 when fully paid / voided)
   */
  readonly pendingAmountCents: number;
}

/**
 * Complete ledger summary for a family.
 *
 * Calculation notes:
 * ─────────────────
 * 1. Only **confirmed** payments are included in any balance.
 *
 * 2. **Net paid per charge**  =  Σ allocation.amountCents
 *                              − Σ allocationReversal.amountCents
 *    where every allocationReversal references an allocation of that charge,
 *    after verifying cross-reference consistency.
 *
 * 3. **Total debt**           = Σ (charge.amountCents − netPaid)
 *    Voided charges contribute 0. Error if netPaid > charge.amountCents.
 *
 * 4. **Available credit**     = Σ confirmedPayment.amountCents
 *                              − Σ paymentReversal.amountCents   (per payment)
 *                              − Σ netAllocatedAmountCents        (per payment)
 *    "Credit" is money that arrived and has not been applied to any charge
 *    (nor reversed).
 *
 * 5. **Net balance**          = availableCredit − totalDebt
 *    Positive → credit surplus; negative → net owed to the institution.
 *
 * Integrity guarantees enforced at read time:
 * ─────────────────────────────────────────────
 * VAL-1  All amountCents on charges and confirmed payments must be positive
 *        safe integers. Non-confirmed payments and allocations of non-confirmed
 *        payments are excluded before any arithmetic.
 * VAL-2  No duplicate IDs within charges, payments, allocations, reversals, or
 *        allocationReversals collections.
 * VAL-3  Each allocation must reference a confirmed payment and an existing
 *        charge.
 * VAL-3b Every payment reversal must reference an existing confirmed payment.
 * VAL-4  Each allocationReversal must reference an existing paymentReversal, and
 *        its paymentId must match the reversal's paymentId.
 * VAL-5  allocationReversal.paymentId must match the original allocation.
 *        allocationReversal.chargeId must match the original allocation.
 *        Cumulative reversals per allocation ≤ allocation.amountCents.
 * VAL-6  For every paymentReversal:
 *          unallocatedAmountCents + Σ linked allocationReversal.amountCents
 *          === rev.amountCents
 * VAL-7  Cumulative paymentReversal.amountCents per payment ≤ payment.amountCents.
 * VAL-8  All running sums (totalDebt, availableCredit, per-payment allocated) are
 *        safe integers. Voided charges must have netPaid === 0;
 *        netPaid > charge.amountCents and netAllocated > effectiveCents
 *        both throw rather than silently clamp.
 */
export interface FamilyLedgerSummary {
  /** Breakdown per charge (all charges, including paid and voided ones). */
  readonly charges: readonly ChargeEntry[];
  /** Confirmed payments only. */
  readonly confirmedPayments: readonly ConfirmedFamilyPayment[];
  /**
   * Total outstanding debt across all non-voided charges. Always ≥ 0.
   */
  readonly totalDebtCents: number;
  /**
   * Unallocated (non-reversed) credit from confirmed payments. Always ≥ 0.
   */
  readonly availableCreditCents: number;
  /**
   * Net balance: positive → surplus, negative → owed.
   */
  readonly netBalanceCents: number;
}

// ---------------------------------------------------------------------------
// Primitive assertions
// ---------------------------------------------------------------------------

function isNonNegativeSafeInteger(value: number): boolean {
  return Number.isSafeInteger(value) && value >= 0;
}

function isPositiveSafeInteger(value: number): boolean {
  return Number.isSafeInteger(value) && value > 0;
}

function assertNonNegativeSafeInteger(value: number, label: string): void {
  if (!isNonNegativeSafeInteger(value)) {
    throw new Error(
      `Ledger integrity error: ${label} must be a non-negative safe integer, got ${value}.`,
    );
  }
}

function assertPositiveSafeInteger(value: number, label: string): void {
  if (!isPositiveSafeInteger(value)) {
    throw new Error(
      `Ledger integrity error: ${label} must be a positive safe integer, got ${value}.`,
    );
  }
}

function assertSafeInteger(value: number, label: string): void {
  if (!Number.isSafeInteger(value)) {
    throw new Error(
      `Ledger integrity error: ${label} overflowed or is not a safe integer, got ${value}.`,
    );
  }
}

// ---------------------------------------------------------------------------
// VAL-1 – amounts on raw documents
// ---------------------------------------------------------------------------

/**
 * VAL-1a: Charge amountCents must be a positive safe integer.
 * Voided charges are included (they carry an amount even if not counted as debt).
 */
function validateChargeAmounts(charges: readonly FamilyCharge[]): void {
  for (const charge of charges) {
    assertPositiveSafeInteger(charge.amountCents, `Charge ${charge.id}.amountCents`);
  }
}

/**
 * VAL-1b: Confirmed-payment amountCents must be a positive safe integer.
 */
function validateConfirmedPaymentAmounts(
  confirmedPayments: readonly ConfirmedFamilyPayment[],
): void {
  for (const payment of confirmedPayments) {
    assertPositiveSafeInteger(payment.amountCents, `Payment ${payment.id}.amountCents`);
  }
}

/**
 * VAL-1c: Allocation amountCents must be a positive safe integer.
 */
function validateAllocationAmounts(allocations: readonly PaymentAllocation[]): void {
  for (const alloc of allocations) {
    assertPositiveSafeInteger(alloc.amountCents, `PaymentAllocation ${alloc.id}.amountCents`);
  }
}

/**
 * VAL-1d: PaymentReversal amounts.
 */
function validateReversalAmounts(reversals: readonly PaymentReversal[]): void {
  for (const rev of reversals) {
    assertPositiveSafeInteger(rev.amountCents, `PaymentReversal ${rev.id}.amountCents`);
    assertNonNegativeSafeInteger(
      rev.unallocatedAmountCents,
      `PaymentReversal ${rev.id}.unallocatedAmountCents`,
    );
    if (rev.unallocatedAmountCents > rev.amountCents) {
      throw new Error(
        `Ledger integrity error: PaymentReversal ${rev.id}.unallocatedAmountCents `
        + `(${rev.unallocatedAmountCents}) exceeds its own amountCents (${rev.amountCents}).`,
      );
    }
  }
}

/**
 * VAL-1e: PaymentAllocationReversal amountCents must be a positive safe integer.
 */
function validateAllocationReversalAmounts(
  allocationReversals: readonly PaymentAllocationReversal[],
): void {
  for (const rev of allocationReversals) {
    assertPositiveSafeInteger(
      rev.amountCents,
      `PaymentAllocationReversal ${rev.id}.amountCents`,
    );
  }
}

// ---------------------------------------------------------------------------
// VAL-2 – duplicate ID detection
// ---------------------------------------------------------------------------

function assertNoDuplicateIds<T extends { id: string }>(
  items: readonly T[],
  collectionName: string,
): void {
  const seen = new Set<string>();
  for (const item of items) {
    if (seen.has(item.id)) {
      throw new Error(
        `Ledger integrity error: Duplicate id "${item.id}" found in ${collectionName}.`,
      );
    }
    seen.add(item.id);
  }
}

// ---------------------------------------------------------------------------
// VAL-3 – allocations reference confirmed payments and existing charges
// ---------------------------------------------------------------------------

function validateAllocationReferences(
  allocations: readonly PaymentAllocation[],
  confirmedPaymentIds: ReadonlySet<string>,
  chargeIds: ReadonlySet<string>,
): void {
  for (const alloc of allocations) {
    // Only validate allocations of confirmed payments (others are skipped later).
    if (!confirmedPaymentIds.has(alloc.paymentId)) continue;

    if (!chargeIds.has(alloc.chargeId)) {
      throw new Error(
        `Ledger integrity error: PaymentAllocation ${alloc.id} references `
        + `unknown charge "${alloc.chargeId}".`,
      );
    }
  }
}

// ---------------------------------------------------------------------------
// VAL-4 – allocationReversals reference existing paymentReversals, and the
//          paymentId on the allocationReversal matches the reversal's paymentId
// ---------------------------------------------------------------------------

function validateAllocationReversalToReversalLinks(
  allocationReversals: readonly PaymentAllocationReversal[],
  reversalById: ReadonlyMap<string, PaymentReversal>,
): void {
  for (const allocRev of allocationReversals) {
    const reversal = reversalById.get(allocRev.paymentReversalId);
    if (!reversal) {
      throw new Error(
        `Ledger integrity error: PaymentAllocationReversal ${allocRev.id} references `
        + `unknown PaymentReversal "${allocRev.paymentReversalId}".`,
      );
    }
    if (allocRev.paymentId !== reversal.paymentId) {
      throw new Error(
        `Ledger integrity error: PaymentAllocationReversal ${allocRev.id} declares `
        + `paymentId "${allocRev.paymentId}" but PaymentReversal "${allocRev.paymentReversalId}" `
        + `belongs to paymentId "${reversal.paymentId}".`,
      );
    }
  }
}

// ---------------------------------------------------------------------------
// VAL-5 – allocationReversal cross-references + per-allocation cap
// ---------------------------------------------------------------------------

/**
 * Validates all allocationReversals against the confirmed-allocation index and
 * returns a Map of allocationId → total reversed cents.
 *
 * Checks (VAL-5):
 * - paymentAllocationId must exist among confirmed allocations.
 * - allocationReversal.paymentId must match the original allocation's paymentId.
 * - allocationReversal.chargeId must match the original allocation's chargeId.
 * - Cumulative reversals per allocation must not exceed the allocation amount.
 */
function validateAndBuildReversedByAllocation(
  allocationById: ReadonlyMap<string, PaymentAllocation>,
  confirmedPaymentIds: ReadonlySet<string>,
  allocationReversals: readonly PaymentAllocationReversal[],
): Map<string, number> {
  const reversedByAllocation = new Map<string, number>();

  for (const rev of allocationReversals) {
    const originalAlloc = allocationById.get(rev.paymentAllocationId);

    if (!originalAlloc) {
      if (!confirmedPaymentIds.has(rev.paymentId)) {
        throw new Error(
          `Ledger integrity error: PaymentAllocationReversal ${rev.id} references `
          + `PaymentAllocation "${rev.paymentAllocationId}" which belongs to a `
          + `non-confirmed payment. Reversal cannot be applied.`,
        );
      }
      throw new Error(
        `Ledger integrity error: PaymentAllocationReversal ${rev.id} references `
        + `unknown PaymentAllocation "${rev.paymentAllocationId}".`,
      );
    }

    // paymentId must match.
    if (rev.paymentId !== originalAlloc.paymentId) {
      throw new Error(
        `Ledger integrity error: PaymentAllocationReversal ${rev.id} references `
        + `paymentId "${rev.paymentId}" but PaymentAllocation ${rev.paymentAllocationId} `
        + `belongs to paymentId "${originalAlloc.paymentId}".`,
      );
    }

    // chargeId must match.
    if (rev.chargeId !== originalAlloc.chargeId) {
      throw new Error(
        `Ledger integrity error: PaymentAllocationReversal ${rev.id} declares `
        + `chargeId "${rev.chargeId}" but PaymentAllocation ${rev.paymentAllocationId} `
        + `is linked to chargeId "${originalAlloc.chargeId}".`,
      );
    }

    // Accumulate and check the per-allocation cap.
    const previous = reversedByAllocation.get(rev.paymentAllocationId) ?? 0;
    const next = previous + rev.amountCents;
    assertSafeInteger(next, `Cumulative reversals for PaymentAllocation ${rev.paymentAllocationId}`);
    if (next > originalAlloc.amountCents) {
      throw new Error(
        `Ledger integrity error: Cumulative reversals for PaymentAllocation `
        + `${rev.paymentAllocationId} (${next} ¢) exceed its original amount `
        + `(${originalAlloc.amountCents} ¢).`,
      );
    }
    reversedByAllocation.set(rev.paymentAllocationId, next);
  }

  return reversedByAllocation;
}

// ---------------------------------------------------------------------------
// VAL-6 – reversal breakdown coherence
//   For each PaymentReversal:
//     unallocatedAmountCents + Σ linked allocationReversal.amountCents === amountCents
// ---------------------------------------------------------------------------

function validateReversalBreakdown(
  reversals: readonly PaymentReversal[],
  allocationReversals: readonly PaymentAllocationReversal[],
): void {
  const allocatedReversedByReversalId = new Map<string, number>();
  for (const allocRev of allocationReversals) {
    const previous = allocatedReversedByReversalId.get(allocRev.paymentReversalId) ?? 0;
    const next = previous + allocRev.amountCents;
    assertSafeInteger(
      next,
      `Sum of allocationReversals for PaymentReversal ${allocRev.paymentReversalId}`,
    );
    allocatedReversedByReversalId.set(allocRev.paymentReversalId, next);
  }

  for (const rev of reversals) {
    const allocatedReversed = allocatedReversedByReversalId.get(rev.id) ?? 0;
    const sum = rev.unallocatedAmountCents + allocatedReversed;
    assertSafeInteger(sum, `Breakdown sum for PaymentReversal ${rev.id}`);
    if (sum !== rev.amountCents) {
      throw new Error(
        `Ledger integrity error: PaymentReversal ${rev.id} declares amountCents=${rev.amountCents} `
        + `but unallocatedAmountCents (${rev.unallocatedAmountCents}) + `
        + `linked allocation reversals (${allocatedReversed}) = ${sum}.`,
      );
    }
  }
}

// ---------------------------------------------------------------------------
// VAL-7 – per-payment total reversal cap
// ---------------------------------------------------------------------------

function validateReversalTotalsPerPayment(
  confirmedPayments: readonly ConfirmedFamilyPayment[],
  reversals: readonly PaymentReversal[],
): Map<string, number> {
  const totalReversedByPayment = new Map<string, number>();

  for (const rev of reversals) {
    const previous = totalReversedByPayment.get(rev.paymentId) ?? 0;
    const next = previous + rev.amountCents;
    assertSafeInteger(next, `Cumulative reversals for payment ${rev.paymentId}`);
    totalReversedByPayment.set(rev.paymentId, next);
  }

  for (const payment of confirmedPayments) {
    const totalReversed = totalReversedByPayment.get(payment.id) ?? 0;
    if (totalReversed > payment.amountCents) {
      throw new Error(
        `Ledger integrity error: Cumulative reversals for payment ${payment.id} `
        + `(${totalReversed} ¢) exceed its original amount (${payment.amountCents} ¢).`,
      );
    }
  }

  return totalReversedByPayment;
}

// ---------------------------------------------------------------------------
// Type guard
// ---------------------------------------------------------------------------

function isConfirmed(payment: FamilyPayment): payment is ConfirmedFamilyPayment {
  return payment.status === 'confirmed';
}

function validateReversalPaymentReferences(
  payments: readonly FamilyPayment[],
  reversals: readonly PaymentReversal[],
): void {
  const paymentById = new Map(payments.map((payment) => [payment.id, payment]));

  for (const reversal of reversals) {
    const payment = paymentById.get(reversal.paymentId);
    if (!payment) {
      throw new Error(
        `Ledger integrity error: PaymentReversal ${reversal.id} references `
        + `unknown Payment "${reversal.paymentId}".`,
      );
    }
    if (!isConfirmed(payment)) {
      throw new Error(
        `Ledger integrity error: PaymentReversal ${reversal.id} references `
        + `Payment "${reversal.paymentId}" with status "${payment.status}"; `
        + 'the payment must be confirmed.',
      );
    }
  }
}

// ---------------------------------------------------------------------------
// Build net-paid-per-charge (post-validation)
// ---------------------------------------------------------------------------

function buildNetPaidByCharge(
  confirmedPaymentIds: ReadonlySet<string>,
  allocations: readonly PaymentAllocation[],
  reversedByAllocation: ReadonlyMap<string, number>,
): Map<string, number> {
  const paidByCharge = new Map<string, number>();

  for (const alloc of allocations) {
    if (!confirmedPaymentIds.has(alloc.paymentId)) continue;

    const reversedForAlloc = reversedByAllocation.get(alloc.id) ?? 0;
    const netForAlloc = alloc.amountCents - reversedForAlloc; // ≥ 0, guaranteed by VAL-5
    const current = paidByCharge.get(alloc.chargeId) ?? 0;
    const next = current + netForAlloc;
    assertSafeInteger(next, `Net paid accumulator for charge ${alloc.chargeId}`);
    paidByCharge.set(alloc.chargeId, next);
  }

  return paidByCharge;
}

// ---------------------------------------------------------------------------
// VAL-8 helpers – strict arithmetic: no Math.max() to hide inconsistencies
// ---------------------------------------------------------------------------

/**
 * Computes netPaid for a charge and asserts it never exceeds amountCents.
 * Voided charges must have 0 net paid, regardless of their raw allocations.
 */
function deriveChargeEntry(
  charge: FamilyCharge,
  netPaidByCharge: ReadonlyMap<string, number>,
): ChargeEntry {
  const rawNetPaid = netPaidByCharge.get(charge.id) ?? 0;

  assertNonNegativeSafeInteger(rawNetPaid, `Net paid for charge ${charge.id}`);

  if (charge.status === 'void' && rawNetPaid !== 0) {
    throw new Error(
      `Ledger integrity error: Void charge ${charge.id} must have `
      + `netPaidAmountCents equal to 0, got ${rawNetPaid}.`,
    );
  }

  if (charge.status !== 'void' && rawNetPaid > charge.amountCents) {
    throw new Error(
      `Ledger integrity error: Net paid for charge ${charge.id} (${rawNetPaid} ¢) `
      + `exceeds its total amount (${charge.amountCents} ¢).`,
    );
  }

  const statusMatchesNetPaid = (
    (charge.status === 'open' && rawNetPaid === 0)
    || (
      charge.status === 'partially_paid'
      && rawNetPaid > 0
      && rawNetPaid < charge.amountCents
    )
    || (charge.status === 'paid' && rawNetPaid === charge.amountCents)
    || (charge.status === 'void' && rawNetPaid === 0)
  );
  if (!statusMatchesNetPaid) {
    throw new Error(
      `Ledger integrity error: Charge ${charge.id} status "${charge.status}" `
      + `is inconsistent with netPaidAmountCents ${rawNetPaid}.`,
    );
  }

  const netPaidAmountCents = rawNetPaid;
  const pendingAmountCents = charge.status === 'void'
    ? 0
    : charge.amountCents - netPaidAmountCents; // guaranteed ≥ 0 by the check above

  return { charge, netPaidAmountCents, pendingAmountCents };
}

// ---------------------------------------------------------------------------
// Main calculator – pure function, no Firestore writes
// ---------------------------------------------------------------------------

/**
 * Calculates the full ledger summary for a family from its raw Firestore data.
 *
 * **Pure**: does not read or write Firestore.
 * **Strict**: throws a descriptive Error on any inconsistency rather than
 *   silently producing an incorrect result.
 *
 * See {@link FamilyLedgerSummary} for the full list of integrity guarantees.
 *
 * @param charges                      All charge documents for the family.
 * @param payments                     All payment documents for the family.
 * @param paymentAllocations           All paymentAllocation documents.
 * @param paymentReversals             All paymentReversal documents.
 * @param paymentAllocationReversals   All paymentAllocationReversal documents.
 */
export function calculateFamilyLedger(
  charges: readonly FamilyCharge[],
  payments: readonly FamilyPayment[],
  paymentAllocations: readonly PaymentAllocation[],
  paymentReversals: readonly PaymentReversal[],
  paymentAllocationReversals: readonly PaymentAllocationReversal[],
): FamilyLedgerSummary {
  // ── Step 1: filter confirmed payments ───────────────────────────────────
  const confirmedPayments = payments.filter(isConfirmed);
  const confirmedPaymentIds = new Set(confirmedPayments.map((p) => p.id));

  // ── Step 2 (VAL-2): detect duplicate IDs in every collection ────────────
  assertNoDuplicateIds(charges, 'charges');
  assertNoDuplicateIds(payments, 'payments');
  assertNoDuplicateIds(paymentAllocations, 'paymentAllocations');
  assertNoDuplicateIds(paymentReversals, 'paymentReversals');
  assertNoDuplicateIds(paymentAllocationReversals, 'paymentAllocationReversals');

  // ── Step 3 (VAL-1): validate raw amounts ────────────────────────────────
  validateChargeAmounts(charges);
  validateConfirmedPaymentAmounts(confirmedPayments);
  validateAllocationAmounts(paymentAllocations);
  validateReversalAmounts(paymentReversals);
  validateAllocationReversalAmounts(paymentAllocationReversals);

  // ── Step 4: build lookup indexes ────────────────────────────────────────
  const chargeIds = new Set(charges.map((c) => c.id));

  // Index confirmed allocations by id.
  const allocationById = new Map<string, PaymentAllocation>();
  for (const alloc of paymentAllocations) {
    if (!confirmedPaymentIds.has(alloc.paymentId)) continue;
    allocationById.set(alloc.id, alloc);
  }

  // Index payment reversals by id.
  const reversalById = new Map<string, PaymentReversal>();
  for (const rev of paymentReversals) {
    reversalById.set(rev.id, rev);
  }

  // ── Step 5 (VAL-3): allocations reference confirmed payments + known charges
  validateAllocationReferences(paymentAllocations, confirmedPaymentIds, chargeIds);

  // ── Step 6 (VAL-4): allocationReversals link to existing paymentReversals ─
  validateAllocationReversalToReversalLinks(paymentAllocationReversals, reversalById);

  // ── Step 6b: paymentReversals reference existing confirmed payments ──────
  validateReversalPaymentReferences(payments, paymentReversals);

  // ── Step 7 (VAL-5): allocationReversal cross-refs + per-allocation cap ──
  const reversedByAllocation = validateAndBuildReversedByAllocation(
    allocationById,
    confirmedPaymentIds,
    paymentAllocationReversals,
  );

  // ── Step 8 (VAL-6): reversal breakdown coherence ────────────────────────
  validateReversalBreakdown(paymentReversals, paymentAllocationReversals);

  // ── Step 9 (VAL-7): per-payment total reversal cap ──────────────────────
  const totalReversedByPayment = validateReversalTotalsPerPayment(
    confirmedPayments,
    paymentReversals,
  );

  // ── Step 10: build net paid per charge ──────────────────────────────────
  const netPaidByCharge = buildNetPaidByCharge(
    confirmedPaymentIds,
    paymentAllocations,
    reversedByAllocation,
  );

  // ── Step 11 (VAL-8a): build charge entries, no Math.max() ───────────────
  let totalDebtCents = 0;
  const chargeEntries: ChargeEntry[] = charges.map((charge) => {
    const entry = deriveChargeEntry(charge, netPaidByCharge);
    const nextDebt = totalDebtCents + entry.pendingAmountCents;
    assertSafeInteger(nextDebt, 'totalDebtCents accumulator');
    totalDebtCents = nextDebt;
    return entry;
  });

  // ── Step 12 (VAL-8b): available credit per payment ──────────────────────
  //   effectiveCents  = amountCents − totalReversedCents
  //   netAllocated    = Σ (alloc.amountCents − reversedForAlloc)
  //   unallocated     = effectiveCents − netAllocated   (error if negative)

  const netAllocatedByPayment = new Map<string, number>();
  for (const alloc of paymentAllocations) {
    if (!confirmedPaymentIds.has(alloc.paymentId)) continue;
    const reversedForAlloc = reversedByAllocation.get(alloc.id) ?? 0;
    const netForAlloc = alloc.amountCents - reversedForAlloc;
    const previous = netAllocatedByPayment.get(alloc.paymentId) ?? 0;
    const next = previous + netForAlloc;
    assertSafeInteger(next, `Net-allocated accumulator for payment ${alloc.paymentId}`);
    netAllocatedByPayment.set(alloc.paymentId, next);
  }

  let availableCreditCents = 0;
  for (const payment of confirmedPayments) {
    const totalReversed = totalReversedByPayment.get(payment.id) ?? 0;
    const effectiveCents = payment.amountCents - totalReversed; // ≥ 0, guaranteed by VAL-7
    const netAllocated = netAllocatedByPayment.get(payment.id) ?? 0;

    if (netAllocated > effectiveCents) {
      throw new Error(
        `Ledger integrity error: Net allocations for payment ${payment.id} `
        + `(${netAllocated} ¢) exceed its effective amount after reversals `
        + `(${effectiveCents} ¢).`,
      );
    }

    const unallocated = effectiveCents - netAllocated;
    const nextCredit = availableCreditCents + unallocated;
    assertSafeInteger(nextCredit, 'availableCreditCents accumulator');
    availableCreditCents = nextCredit;
  }

  // ── Step 13: net balance ─────────────────────────────────────────────────
  const netBalanceCents = availableCreditCents - totalDebtCents;
  assertSafeInteger(netBalanceCents, 'netBalanceCents');

  return {
    charges: chargeEntries,
    confirmedPayments,
    totalDebtCents,
    availableCreditCents,
    netBalanceCents,
  };
}
