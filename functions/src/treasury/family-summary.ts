import { Timestamp, type QueryDocumentSnapshot } from 'firebase-admin/firestore';
import { HttpsError } from 'firebase-functions/v2/https';
import { assertChargeStatusMatchesBalance, chargeStatusForBalance } from './charge-status';
import {
  calculateFamilyCreditFromLedger,
  type FamilyLedgerState,
} from './ledger-state';

export interface FamilyLedgerSummary {
  debtCents: number;
  creditCents: number;
  openChargeCount: number;
  // Oldest due date among charges with a pending balance; it may be in the past.
  nextDueAt: Timestamp | null;
}

function invalid(message: string): never {
  throw new HttpsError('failed-precondition', message);
}

function addSafe(left: number, right: number, label: string): number {
  const total = left + right;
  if (!Number.isSafeInteger(total)) invalid(`${label} exceeds the safe integer range.`);
  return total;
}

// Derives the family summary from a ledger already validated by loadAndValidateFamilyLedger.
export function summarizeFamilyLedger(
  ledger: FamilyLedgerState,
  familyId: string,
): FamilyLedgerSummary {
  let debtCents = 0;
  let openChargeCount = 0;
  let nextDueAt: Timestamp | null = null;

  for (const snapshot of ledger.charges) {
    const charge = snapshot.data();
    const amountCents = charge.amountCents;
    if (charge.familyId !== familyId) invalid(`Charge ${snapshot.id} belongs to another family.`);
    const paidCents = ledger.paidAmounts.get(snapshot.id) ?? 0;
    assertChargeStatusMatchesBalance(snapshot.id, amountCents, paidCents, charge.status);
    if (charge.status === 'void') continue;

    const balanceCents = amountCents - paidCents;
    if (balanceCents === 0) continue;
    if (!(charge.dueAt instanceof Timestamp)) {
      invalid(`Charge ${snapshot.id} has an invalid due date.`);
    }
    debtCents = addSafe(debtCents, balanceCents, 'Family debt');
    openChargeCount += 1;
    if (nextDueAt === null || charge.dueAt.toMillis() < nextDueAt.toMillis()) {
      nextDueAt = charge.dueAt;
    }
  }

  return {
    debtCents,
    creditCents: calculateFamilyCreditFromLedger(ledger, familyId).totalAvailableCreditCents,
    openChargeCount,
    nextDueAt,
  };
}

type VirtualSnapshot = { id: string; data: () => Record<string, unknown> };

// Movements an operation is about to write; the summary is computed as if they were already stored.
export interface LedgerOperationDelta {
  charges?: ReadonlyArray<{ id: string; data: Record<string, unknown> }>;
  payments?: ReadonlyArray<{ id: string; data: Record<string, unknown> }>;
  allocations?: ReadonlyArray<{ id: string; paymentId: string; chargeId: string; amountCents: number }>;
  paymentReversals?: ReadonlyArray<{
    id: string;
    paymentId: string;
    amountCents: number;
    unallocatedAmountCents: number;
  }>;
  allocationReversals?: ReadonlyArray<{
    id: string;
    paymentId: string;
    paymentAllocationId: string;
    paymentReversalId: string;
    chargeId: string;
    amountCents: number;
  }>;
}

function virtualSnapshot(id: string, data: Record<string, unknown>): QueryDocumentSnapshot {
  const snapshot: VirtualSnapshot = { id, data: () => data };
  return snapshot as unknown as QueryDocumentSnapshot;
}

// Summary of the ledger as it will be once `delta` is committed. Reuses summarizeFamilyLedger,
// so every rule and validation (including credit) is the one applied to stored data.
export function summarizeFamilyLedgerAfter(
  ledger: FamilyLedgerState,
  familyId: string,
  delta: LedgerOperationDelta,
): FamilyLedgerSummary {
  const allocations = delta.allocations ?? [];
  const allocationReversals = delta.allocationReversals ?? [];
  const netByCharge = new Map<string, number>();
  const assertPlannedAmount = (chargeId: string, amountCents: number) => {
    if (!Number.isSafeInteger(amountCents) || amountCents <= 0) {
      invalid(`Planned movement for charge ${chargeId} has an invalid amount.`);
    }
  };
  for (const allocation of allocations) {
    assertPlannedAmount(allocation.chargeId, allocation.amountCents);
    netByCharge.set(
      allocation.chargeId,
      addSafe(netByCharge.get(allocation.chargeId) ?? 0, allocation.amountCents, 'Charge allocation total'),
    );
  }
  for (const reversal of allocationReversals) {
    assertPlannedAmount(reversal.chargeId, reversal.amountCents);
    netByCharge.set(
      reversal.chargeId,
      addSafe(netByCharge.get(reversal.chargeId) ?? 0, -reversal.amountCents, 'Charge allocation total'),
    );
  }

  const paidAmounts = new Map(ledger.paidAmounts);
  const existingIds = new Set(ledger.charges.map((charge) => charge.id));
  const newCharges = delta.charges ?? [];
  for (const charge of newCharges) {
    if (existingIds.has(charge.id)) invalid(`Charge ${charge.id} already exists in the ledger.`);
    paidAmounts.set(charge.id, 0);
  }
  const chargeById = new Map<string, { id: string; data: Record<string, unknown> }>([
    ...ledger.charges.map((charge) => [charge.id, { id: charge.id, data: charge.data() }] as const),
    ...newCharges.map((charge) => [charge.id, charge] as const),
  ]);
  for (const [chargeId, net] of netByCharge) {
    if (!chargeById.has(chargeId)) invalid(`Planned movement references missing charge ${chargeId}.`);
    paidAmounts.set(chargeId, addSafe(paidAmounts.get(chargeId) ?? 0, net, 'Charge paid amount'));
  }

  const charges = [...chargeById.values()].map(({ id, data }) => {
    const paidCents = paidAmounts.get(id) ?? 0;
    const amountCents = data.amountCents;
    const status = data.status === 'void' || typeof amountCents !== 'number'
      || !Number.isSafeInteger(amountCents) || amountCents <= 0 || paidCents < 0 || paidCents > amountCents
      ? data.status
      : chargeStatusForBalance(amountCents, paidCents);
    return virtualSnapshot(id, { ...data, status });
  });

  const afterLedger: FamilyLedgerState = {
    ...ledger,
    charges,
    payments: [
      ...ledger.payments,
      ...(delta.payments ?? []).map((payment) => virtualSnapshot(payment.id, payment.data)),
    ],
    confirmedAllocations: [
      ...ledger.confirmedAllocations,
      ...allocations.map((allocation) => virtualSnapshot(allocation.id, { ...allocation, familyId })),
    ],
    paymentReversals: [
      ...ledger.paymentReversals,
      ...(delta.paymentReversals ?? []).map((reversal) => virtualSnapshot(reversal.id, { ...reversal, familyId })),
    ],
    confirmedAllocationReversals: [
      ...ledger.confirmedAllocationReversals,
      ...allocationReversals.map((reversal) => virtualSnapshot(reversal.id, { ...reversal, familyId })),
    ],
    paidAmounts,
  };
  return summarizeFamilyLedger(afterLedger, familyId);
}
