import { doc, collection } from 'firebase/firestore';
import { getFunctions, httpsCallable } from 'firebase/functions';

import { auth, db } from '../../../firebase/config';

export interface ManualPaymentRequest {
  readonly familyId: string;
  readonly amountCents: number;
  readonly idempotencyKey: string;
}

export interface ManualPaymentResult {
  readonly paymentId: string;
  readonly created: boolean;
  readonly allocations: readonly { chargeId: string; amountCents: number }[];
  readonly creditApplications: readonly { paymentId: string; chargeId: string; amountCents: number }[];
  readonly unallocatedAmountCents: number;
}

export interface ManualPaymentReversalRequest {
  readonly paymentId: string;
  readonly amountCents: number;
  readonly reason: string;
  readonly idempotencyKey: string;
}

export interface ManualPaymentReversalResult {
  readonly reversalId: string;
  readonly created: boolean;
  readonly allocationReversals: readonly {
    readonly chargeId: string;
    readonly amountCents: number;
    readonly paymentAllocationId?: string;
  }[];
  readonly unallocatedAmountCents: number;
  readonly creditApplications: readonly {
    readonly paymentId: string;
    readonly chargeId: string;
    readonly amountCents: number;
  }[];
}

export function newPaymentKey(): string {
  return doc(collection(db, 'payments')).id;
}

function validateResult(value: unknown, amountCents: number): asserts value is ManualPaymentResult {
  if (typeof value !== 'object' || value === null
    || !('paymentId' in value) || typeof value.paymentId !== 'string' || !value.paymentId.trim()
    || !('created' in value) || typeof value.created !== 'boolean'
    || !('allocations' in value) || !Array.isArray(value.allocations)
    || !('creditApplications' in value) || !Array.isArray(value.creditApplications)
    || !('unallocatedAmountCents' in value) || typeof value.unallocatedAmountCents !== 'number'
    || !Number.isSafeInteger(value.unallocatedAmountCents) || value.unallocatedAmountCents < 0) {
    throw new Error('El servidor devolvió una respuesta de pago inválida.');
  }
  const isAllocation = (item: unknown, requiresPayment: boolean): boolean => (
    typeof item === 'object' && item !== null
    && 'chargeId' in item && typeof item.chargeId === 'string' && item.chargeId.trim().length > 0
    && 'amountCents' in item && typeof item.amountCents === 'number'
    && Number.isSafeInteger(item.amountCents) && item.amountCents > 0
    && (!requiresPayment || ('paymentId' in item && typeof item.paymentId === 'string'
      && item.paymentId.trim().length > 0))
  );
  if (!value.allocations.every((item: unknown) => isAllocation(item, false))
    || !value.creditApplications.every((item: unknown) => isAllocation(item, true))) {
    throw new Error('El servidor devolvió imputaciones inválidas.');
  }
  let total = value.unallocatedAmountCents;
  for (const item of value.allocations) {
    total += item.amountCents;
    if (!Number.isSafeInteger(total)) throw new Error('El total de imputaciones es inválido.');
  }
  if (total !== amountCents) throw new Error('El resultado del pago no coincide con el importe enviado.');
}

export async function recordManualPayment(request: ManualPaymentRequest): Promise<ManualPaymentResult> {
  if (!auth.currentUser) throw new Error('Iniciá sesión para registrar un pago.');
  const functions = getFunctions(auth.app);
  const callable = httpsCallable<ManualPaymentRequest, unknown>(
    functions, 'recordManualPayment',
  );
  const { data } = await callable(request);
  validateResult(data, request.amountCents);
  return data;
}

function isReversalAllocation(value: unknown): value is {
  chargeId: string;
  amountCents: number;
  paymentAllocationId?: string;
} {
  return typeof value === 'object' && value !== null
    && 'chargeId' in value && typeof value.chargeId === 'string' && value.chargeId.trim().length > 0
    && 'amountCents' in value && typeof value.amountCents === 'number'
    && Number.isSafeInteger(value.amountCents) && value.amountCents > 0
    && (!('paymentAllocationId' in value)
      || (typeof value.paymentAllocationId === 'string' && value.paymentAllocationId.trim().length > 0));
}

function isCreditApplication(value: unknown): value is {
  paymentId: string;
  chargeId: string;
  amountCents: number;
} {
  return typeof value === 'object' && value !== null
    && 'paymentId' in value && typeof value.paymentId === 'string' && value.paymentId.trim().length > 0
    && 'chargeId' in value && typeof value.chargeId === 'string' && value.chargeId.trim().length > 0
    && 'amountCents' in value && typeof value.amountCents === 'number'
    && Number.isSafeInteger(value.amountCents) && value.amountCents > 0;
}

function parseReversalResult(
  value: unknown,
  requestedAmountCents: number,
): ManualPaymentReversalResult {
  if (typeof value !== 'object' || value === null
    || !('reversalId' in value) || typeof value.reversalId !== 'string' || !value.reversalId.trim()
    || !('created' in value) || typeof value.created !== 'boolean'
    || !('creditApplications' in value) || !Array.isArray(value.creditApplications)
    || !value.creditApplications.every(isCreditApplication)) {
    throw new Error('El servidor devolvió una respuesta de reversa inválida.');
  }

  let allocationReversals: unknown;
  let unallocatedAmountCents: unknown;
  if ('plan' in value && typeof value.plan === 'object' && value.plan !== null
    && 'allocationReversals' in value.plan && Array.isArray(value.plan.allocationReversals)) {
    allocationReversals = value.plan.allocationReversals;
    unallocatedAmountCents = 'unallocatedAmountCents' in value.plan
      ? value.plan.unallocatedAmountCents
      : undefined;
  } else if ('allocationReversals' in value && Array.isArray(value.allocationReversals)
    && 'unallocatedAmountCents' in value) {
    allocationReversals = value.allocationReversals;
    unallocatedAmountCents = value.unallocatedAmountCents;
  }
  if (!Array.isArray(allocationReversals) || !allocationReversals.every(isReversalAllocation)
    || typeof unallocatedAmountCents !== 'number'
    || !Number.isSafeInteger(unallocatedAmountCents) || unallocatedAmountCents < 0) {
    throw new Error('El servidor devolvió reversiones de imputación inválidas.');
  }

  let total = unallocatedAmountCents;
  for (const allocation of allocationReversals) {
    total += allocation.amountCents;
    if (!Number.isSafeInteger(total)) throw new Error('El total de la reversa es inválido.');
  }
  if (total !== requestedAmountCents) {
    throw new Error('La reversa devuelta no coincide con el importe solicitado.');
  }

  return {
    reversalId: value.reversalId,
    created: value.created,
    allocationReversals,
    unallocatedAmountCents,
    creditApplications: value.creditApplications,
  };
}

export async function reverseManualPayment(
  request: ManualPaymentReversalRequest,
): Promise<ManualPaymentReversalResult> {
  if (!request.paymentId.trim()
    || !Number.isSafeInteger(request.amountCents) || request.amountCents <= 0
    || !request.idempotencyKey.trim() || request.idempotencyKey.length > 128
    || !request.reason.trim() || request.reason.trim().length > 500) {
    throw new Error('Los datos de la reversa no son válidos.');
  }
  if (!auth.currentUser) throw new Error('Iniciá sesión para revertir un pago.');
  const functions = getFunctions(auth.app);
  const callable = httpsCallable<ManualPaymentReversalRequest, unknown>(
    functions, 'reverseManualPayment',
  );
  const { data } = await callable(request);
  return parseReversalResult(data, request.amountCents);
}
