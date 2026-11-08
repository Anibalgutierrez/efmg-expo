import {
  collection,
  doc,
  getDoc,
  getDocs,
  query,
  where,
} from 'firebase/firestore';

import { db } from '../../../firebase/config';
import { auth } from '../../../firebase/config';

import type { FamilyCharge } from '../types/charge.types';
import type { FamilyPayment, PaymentReversal } from '../types/payment.types';
import type {
  PaymentAllocation,
  PaymentAllocationReversal,
} from '../types/payment-allocation.types';

// ---------------------------------------------------------------------------
// Collection names (must match Cloud Functions)
// ---------------------------------------------------------------------------
const CHARGES_COLLECTION = 'charges';
const PAYMENTS_COLLECTION = 'payments';
const ALLOCATIONS_COLLECTION = 'paymentAllocations';
const REVERSALS_COLLECTION = 'paymentReversals';
const ALLOCATION_REVERSALS_COLLECTION = 'paymentAllocationReversals';

interface ReferencedFamilyDocument {
  readonly familyId: string;
  readonly status?: string;
}

// ---------------------------------------------------------------------------
// Auth guard
// ---------------------------------------------------------------------------
function requireAuthenticatedUserId(): string {
  const uid = auth.currentUser?.uid;
  if (!uid) {
    throw new Error('An authenticated user is required to read treasury data.');
  }
  return uid;
}

// ---------------------------------------------------------------------------
// Shape-guards (narrow Firestore DocumentData to typed models)
// ---------------------------------------------------------------------------

function isValidId(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function isValidDocumentId(value: unknown): value is string {
  return isValidId(value) && !value.includes('/');
}

function isValidFamilyId(value: unknown): value is string {
  return isValidDocumentId(value);
}

function isValidCents(value: unknown): value is number {
  return Number.isSafeInteger(value) && (value as number) >= 0;
}

function isValidPositiveCents(value: unknown): value is number {
  return Number.isSafeInteger(value) && (value as number) > 0;
}

function isValidTimestamp(value: unknown): boolean {
  if (
    typeof value !== 'object'
    || value === null
    || !('toMillis' in value)
    || typeof value.toMillis !== 'function'
  ) {
    return false;
  }
  return Number.isFinite(value.toMillis());
}

function isValidFeeScheduleSnapshot(value: unknown): boolean {
  if (typeof value !== 'object' || value === null) return false;

  const snapshot = value as Record<string, unknown>;
  return isValidId(snapshot.id)
    && isValidTimestamp(snapshot.effectiveFrom)
    && snapshot.currency === 'ARS'
    && isValidCents(snapshot.oneStudentAmountCents)
    && isValidCents(snapshot.twoStudentsAmountCents)
    && isValidCents(snapshot.threeStudentsAmountCents)
    && isValidCents(snapshot.additionalStudentAmountCents);
}

function assertFamilyCharge(data: Record<string, unknown>, id: string): FamilyCharge {
  const activeStudentIds = data.activeStudentIds;
  const hasValidStudentData = Array.isArray(activeStudentIds)
    && activeStudentIds.every(isValidId)
    && new Set(activeStudentIds).size === activeStudentIds.length
    && isValidCents(data.activeStudentCount)
    && data.activeStudentCount === activeStudentIds.length;

  if (
    !isValidFamilyId(data.familyId)
    || !isValidId(data.period)
    || !isValidPositiveCents(data.amountCents)
    || typeof data.status !== 'string'
    || !['open', 'partially_paid', 'paid', 'void'].includes(data.status)
    || data.currency !== 'ARS'
    || !isValidFeeScheduleSnapshot(data.feeSchedule)
    || !hasValidStudentData
    || !isValidTimestamp(data.dueAt)
    || !isValidTimestamp(data.createdAt)
    || !isValidId(data.createdBy)
    || (data.updatedAt !== undefined && !isValidTimestamp(data.updatedAt))
    || (data.updatedBy !== undefined && !isValidId(data.updatedBy))
  ) {
    throw new Error(`Charge document ${id} has an invalid shape.`);
  }
  return { ...data, id } as unknown as FamilyCharge;
}

function assertFamilyPayment(data: Record<string, unknown>, id: string): FamilyPayment {
  const status = data.status;
  const hasValidAmount = status === 'confirmed'
    ? isValidPositiveCents(data.amountCents)
    : isValidCents(data.amountCents);

  if (
    !isValidFamilyId(data.familyId)
    || !hasValidAmount
    || data.currency !== 'ARS'
    || !['mercado_pago', 'manual'].includes(String(data.origin))
    || !['pending', 'confirmed', 'rejected', 'cancelled'].includes(String(status))
    || !isValidId(data.idempotencyKey)
    || !isValidTimestamp(data.createdAt)
    || !isValidId(data.createdBy)
    || (status === 'confirmed'
      && (
        !isValidId(data.operationId)
        || !isValidTimestamp(data.confirmedAt)
        || !isValidId(data.confirmedBy)
      ))
    || (status === 'pending' && data.operationId !== undefined && !isValidId(data.operationId))
  ) {
    throw new Error(`Payment document ${id} has an invalid shape.`);
  }
  return { ...data, id } as unknown as FamilyPayment;
}

function assertPaymentAllocation(
  data: Record<string, unknown>,
  id: string,
): PaymentAllocation {
  if (
    !isValidFamilyId(data.familyId)
    || !isValidDocumentId(data.paymentId)
    || !isValidDocumentId(data.chargeId)
    || !isValidPositiveCents(data.amountCents)
    || !isValidTimestamp(data.createdAt)
    || !isValidId(data.createdBy)
  ) {
    throw new Error(`PaymentAllocation document ${id} has an invalid shape.`);
  }
  return { ...data, id } as unknown as PaymentAllocation;
}

function assertPaymentReversal(
  data: Record<string, unknown>,
  id: string,
): PaymentReversal {
  if (
    !isValidFamilyId(data.familyId)
    || !isValidDocumentId(data.paymentId)
    || !isValidPositiveCents(data.amountCents)
    || data.currency !== 'ARS'
    || !['mercado_pago', 'manual'].includes(String(data.origin))
    || !isValidId(data.operationId)
    || !isValidId(data.idempotencyKey)
    || !isValidCents(data.unallocatedAmountCents)
    || data.unallocatedAmountCents > data.amountCents
    || typeof data.reason !== 'string'
    || !isValidTimestamp(data.createdAt)
    || !isValidId(data.createdBy)
  ) {
    throw new Error(`PaymentReversal document ${id} has an invalid shape.`);
  }
  return { ...data, id } as unknown as PaymentReversal;
}

function assertPaymentAllocationReversal(
  data: Record<string, unknown>,
  id: string,
): PaymentAllocationReversal {
  if (
    !isValidFamilyId(data.familyId)
    || !isValidDocumentId(data.paymentId)
    || !isValidDocumentId(data.paymentAllocationId)
    || !isValidDocumentId(data.paymentReversalId)
    || !isValidDocumentId(data.chargeId)
    || !isValidPositiveCents(data.amountCents)
    || !isValidTimestamp(data.createdAt)
    || !isValidId(data.createdBy)
  ) {
    throw new Error(`PaymentAllocationReversal document ${id} has an invalid shape.`);
  }
  return { ...data, id } as unknown as PaymentAllocationReversal;
}

async function loadReferencedFamilyIds(
  collectionName: string,
  knownDocuments: readonly {
    readonly id: string;
    readonly familyId: string;
    readonly status?: string;
  }[],
  referencedIds: readonly string[],
): Promise<Map<string, ReferencedFamilyDocument>> {
  const documents = new Map<string, ReferencedFamilyDocument>(knownDocuments.map((document) => [
    document.id,
    {
      familyId: document.familyId,
      ...(document.status === undefined ? {} : { status: document.status }),
    },
  ]));
  const idsToLoad = [...new Set(referencedIds)].filter((id) => !documents.has(id));

  await Promise.all(idsToLoad.map(async (id) => {
    const snapshot = await getDoc(doc(collection(db, collectionName), id));
    if (!snapshot.exists()) return;

    const data = snapshot.data() as Record<string, unknown>;
    if (!isValidFamilyId(data.familyId)) {
      throw new Error(
        `${collectionName} document ${id} has an invalid familyId.`,
      );
    }
    documents.set(id, {
      familyId: data.familyId,
      ...(typeof data.status === 'string' ? { status: data.status } : {}),
    });
  }));

  return documents;
}

function assertReferencedDocumentsExist(
  documentType: string,
  documentId: string,
  references: readonly {
    readonly type: string;
    readonly id: string;
    readonly familyIds: ReadonlyMap<string, ReferencedFamilyDocument>;
  }[],
): void {
  for (const reference of references) {
    if (!reference.familyIds.has(reference.id)) {
      throw new Error(
        `${documentType} document ${documentId} references missing `
        + `${reference.type} "${reference.id}".`,
      );
    }
  }
}

function assertFamilyReferenceConsistency(
  allocations: readonly PaymentAllocation[],
  reversals: readonly PaymentReversal[],
  allocationReversals: readonly PaymentAllocationReversal[],
  chargeFamilyIds: ReadonlyMap<string, ReferencedFamilyDocument>,
  paymentFamilyIds: ReadonlyMap<string, ReferencedFamilyDocument>,
  allocationFamilyIds: ReadonlyMap<string, ReferencedFamilyDocument>,
  reversalFamilyIds: ReadonlyMap<string, ReferencedFamilyDocument>,
): void {
  const allocationById = new Map(allocations.map((allocation) => [allocation.id, allocation]));
  const reversalById = new Map(reversals.map((reversal) => [reversal.id, reversal]));

  const assertSameFamily = (
    documentType: string,
    documentId: string,
    familyId: string,
    referenceType: string,
    referenceId: string,
    referencedFamilyIds: ReadonlyMap<string, ReferencedFamilyDocument>,
  ): void => {
    const referencedFamilyId = referencedFamilyIds.get(referenceId);
    if (referencedFamilyId === undefined) return;
    if (familyId !== referencedFamilyId.familyId) {
      throw new Error(
        `${documentType} document ${documentId} belongs to family "${familyId}" `
        + `but ${referenceType} "${referenceId}" belongs to family "${referencedFamilyId.familyId}".`,
      );
    }
  };

  for (const allocation of allocations) {
    const payment = paymentFamilyIds.get(allocation.paymentId);
    if (payment?.status !== 'confirmed') continue;

    assertReferencedDocumentsExist('PaymentAllocation', allocation.id, [
      { type: 'charge', id: allocation.chargeId, familyIds: chargeFamilyIds },
    ]);
    assertSameFamily(
      'PaymentAllocation',
      allocation.id,
      allocation.familyId,
      'payment',
      allocation.paymentId,
      paymentFamilyIds,
    );
    assertSameFamily(
      'PaymentAllocation',
      allocation.id,
      allocation.familyId,
      'charge',
      allocation.chargeId,
      chargeFamilyIds,
    );
  }

  for (const reversal of reversals) {
    assertReferencedDocumentsExist('PaymentReversal', reversal.id, [
      { type: 'payment', id: reversal.paymentId, familyIds: paymentFamilyIds },
    ]);
    assertSameFamily(
      'PaymentReversal',
      reversal.id,
      reversal.familyId,
      'payment',
      reversal.paymentId,
      paymentFamilyIds,
    );
  }

  for (const allocationReversal of allocationReversals) {
    assertReferencedDocumentsExist('PaymentAllocationReversal', allocationReversal.id, [
      { type: 'payment', id: allocationReversal.paymentId, familyIds: paymentFamilyIds },
      {
        type: 'payment allocation',
        id: allocationReversal.paymentAllocationId,
        familyIds: allocationFamilyIds,
      },
      {
        type: 'payment reversal',
        id: allocationReversal.paymentReversalId,
        familyIds: reversalFamilyIds,
      },
      { type: 'charge', id: allocationReversal.chargeId, familyIds: chargeFamilyIds },
    ]);
    assertSameFamily(
      'PaymentAllocationReversal',
      allocationReversal.id,
      allocationReversal.familyId,
      'payment',
      allocationReversal.paymentId,
      paymentFamilyIds,
    );

    assertSameFamily(
      'PaymentAllocationReversal',
      allocationReversal.id,
      allocationReversal.familyId,
      'payment allocation',
      allocationReversal.paymentAllocationId,
      allocationFamilyIds,
    );
    const allocation = allocationById.get(allocationReversal.paymentAllocationId);

    const reversal = reversalById.get(allocationReversal.paymentReversalId);
    assertSameFamily(
      'PaymentAllocationReversal',
      allocationReversal.id,
      allocationReversal.familyId,
      'payment reversal',
      allocationReversal.paymentReversalId,
      reversalFamilyIds,
    );
    if (reversal) {
      if (allocationReversal.paymentId !== reversal.paymentId) {
        throw new Error(
          `PaymentAllocationReversal document ${allocationReversal.id} references `
          + `payment reversal "${reversal.id}" for a different payment.`,
        );
      }
    }

    assertSameFamily(
      'PaymentAllocationReversal',
      allocationReversal.id,
      allocationReversal.familyId,
      'charge',
      allocationReversal.chargeId,
      chargeFamilyIds,
    );

    if (
      allocation
      && (
        allocationReversal.paymentId !== allocation.paymentId
        || allocationReversal.chargeId !== allocation.chargeId
      )
    ) {
      throw new Error(
        `PaymentAllocationReversal document ${allocationReversal.id} has references `
        + `that do not match payment allocation "${allocation.id}".`,
      );
    }
  }
}

// ---------------------------------------------------------------------------
// Public result type
// ---------------------------------------------------------------------------

export interface FamilyLedgerData {
  readonly charges: readonly FamilyCharge[];
  readonly payments: readonly FamilyPayment[];
  readonly paymentAllocations: readonly PaymentAllocation[];
  readonly paymentReversals: readonly PaymentReversal[];
  readonly paymentAllocationReversals: readonly PaymentAllocationReversal[];
}

// ---------------------------------------------------------------------------
// Main query function
// ---------------------------------------------------------------------------

/**
 * Fetches all treasury documents for a family from Firestore.
 *
 * Design decisions:
 * - Runs five family-scoped queries in parallel and reads referenced documents
 *   outside those results to verify family ownership.
 * - Returns raw typed documents; business-logic derivation is left to
 *   `ledger-calculator.ts` so this function stays a pure data-access layer.
 * - Does NOT modify any Firestore document.
 */
export async function getFamilyLedgerData(familyId: string): Promise<FamilyLedgerData> {
  requireAuthenticatedUserId();

  if (!isValidFamilyId(familyId)) {
    throw new Error('familyId must be a non-empty string without slashes.');
  }

  const byFamily = where('familyId', '==', familyId);

  const [
    chargesSnapshot,
    paymentsSnapshot,
    allocationsSnapshot,
    reversalsSnapshot,
    allocationReversalsSnapshot,
  ] = await Promise.all([
    getDocs(query(collection(db, CHARGES_COLLECTION), byFamily)),
    getDocs(query(collection(db, PAYMENTS_COLLECTION), byFamily)),
    getDocs(query(collection(db, ALLOCATIONS_COLLECTION), byFamily)),
    getDocs(query(collection(db, REVERSALS_COLLECTION), byFamily)),
    getDocs(query(collection(db, ALLOCATION_REVERSALS_COLLECTION), byFamily)),
  ]);

  const charges = chargesSnapshot.docs.map((snap) =>
    assertFamilyCharge(snap.data() as Record<string, unknown>, snap.id),
  );

  const payments = paymentsSnapshot.docs.map((snap) =>
    assertFamilyPayment(snap.data() as Record<string, unknown>, snap.id),
  );

  const paymentAllocations = allocationsSnapshot.docs.map((snap) =>
    assertPaymentAllocation(snap.data() as Record<string, unknown>, snap.id),
  );

  const paymentReversals = reversalsSnapshot.docs.map((snap) =>
    assertPaymentReversal(snap.data() as Record<string, unknown>, snap.id),
  );

  const paymentAllocationReversals = allocationReversalsSnapshot.docs.map((snap) =>
    assertPaymentAllocationReversal(snap.data() as Record<string, unknown>, snap.id),
  );

  const paymentFamilyIds = await loadReferencedFamilyIds(
    PAYMENTS_COLLECTION,
    payments,
    [
      ...paymentAllocations.map((allocation) => allocation.paymentId),
      ...paymentReversals.map((reversal) => reversal.paymentId),
      ...paymentAllocationReversals.map((reversal) => reversal.paymentId),
    ],
  );
  const confirmedAllocations = paymentAllocations.filter(
    (allocation) => paymentFamilyIds.get(allocation.paymentId)?.status === 'confirmed',
  );

  const [chargeFamilyIds, allocationFamilyIds, reversalFamilyIds] = await Promise.all([
    loadReferencedFamilyIds(
      CHARGES_COLLECTION,
      charges,
      [
        ...confirmedAllocations.map((allocation) => allocation.chargeId),
        ...paymentAllocationReversals.map((reversal) => reversal.chargeId),
      ],
    ),
    loadReferencedFamilyIds(
      ALLOCATIONS_COLLECTION,
      paymentAllocations,
      paymentAllocationReversals.map((reversal) => reversal.paymentAllocationId),
    ),
    loadReferencedFamilyIds(
      REVERSALS_COLLECTION,
      paymentReversals,
      paymentAllocationReversals.map((reversal) => reversal.paymentReversalId),
    ),
  ]);

  assertFamilyReferenceConsistency(
    paymentAllocations,
    paymentReversals,
    paymentAllocationReversals,
    chargeFamilyIds,
    paymentFamilyIds,
    allocationFamilyIds,
    reversalFamilyIds,
  );

  return {
    charges,
    payments,
    paymentAllocations,
    paymentReversals,
    paymentAllocationReversals,
  };
}
