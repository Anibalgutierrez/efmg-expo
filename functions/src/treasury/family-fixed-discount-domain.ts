import { isValidFeePeriod } from './fee-schedule-domain';

export interface FamilyFixedDiscountVersion {
  readonly id: string;
  readonly familyId: string;
  readonly effectivePeriod: string;
  readonly revision: number;
  readonly amountCents: number;
  readonly currency: 'ARS';
  readonly changedBy: string;
  readonly changedAt: string;
}

export interface ResolvedFamilyFixedDiscount {
  readonly kind: 'configured';
  readonly familyId: string;
  readonly requestedPeriod: string;
  readonly versionId: string;
  readonly effectivePeriod: string;
  readonly revision: number;
  readonly amountCents: number;
  readonly currency: 'ARS';
  readonly changedBy: string;
  readonly changedAt: string;
  readonly source: 'family_fixed_discount_configuration';
}

export interface NoFamilyFixedDiscount {
  readonly kind: 'none';
  readonly familyId: string;
  readonly requestedPeriod: string;
  readonly amountCents: 0;
  readonly source: 'no_family_discount_configuration';
}

export type FamilyFixedDiscountResolution =
  | ResolvedFamilyFixedDiscount
  | NoFamilyFixedDiscount;

interface FamilyFixedDiscountCalculationBase {
  readonly familyId: string;
  readonly period: string;
  readonly currency: 'ARS';
  readonly subtotalCents: number;
  readonly discountCents: number;
  readonly discountSource: FamilyFixedDiscountResolution['source'];
}

export interface AppliedFamilyFixedDiscount extends FamilyFixedDiscountCalculationBase {
  readonly kind: 'applied';
  readonly netCents: number;
  readonly discountVersionId: string | null;
  readonly discountEffectivePeriod: string | null;
  readonly discountRevision: number | null;
  readonly changedBy: string | null;
}

export interface BlockedFamilyFixedDiscount extends FamilyFixedDiscountCalculationBase {
  readonly kind: 'blocked';
  readonly reason: 'discount_must_be_less_than_subtotal';
  readonly discountVersionId: string;
  readonly discountEffectivePeriod: string;
  readonly discountRevision: number;
  readonly changedBy: string;
}

export type FamilyFixedDiscountCalculation =
  | AppliedFamilyFixedDiscount
  | BlockedFamilyFixedDiscount;

function isValidIdentifier(value: unknown): value is string {
  return typeof value === 'string'
    && value.length > 0
    && value.length <= 140
    && value === value.trim()
    && !value.includes('/');
}

function isValidAuditTimestamp(value: unknown): value is string {
  return typeof value === 'string'
    && value.length > 0
    && value === value.trim()
    && Number.isFinite(Date.parse(value));
}

function assertVersion(version: FamilyFixedDiscountVersion, familyId: string): void {
  if (
    !version || typeof version !== 'object'
    || !isValidIdentifier(version.id)
    || !isValidIdentifier(version.familyId)
    || version.familyId !== familyId
    || !isValidFeePeriod(version.effectivePeriod)
    || !Number.isSafeInteger(version.revision)
    || version.revision <= 0
    || !Number.isSafeInteger(version.amountCents)
    || version.amountCents <= 0
    || version.currency !== 'ARS'
    || !isValidIdentifier(version.changedBy)
    || !isValidAuditTimestamp(version.changedAt)
  ) {
    throw new Error('Family fixed discount version or audit metadata is invalid.');
  }
}

/** Resolve the last family fixed discount version effective for the requested period. */
export function resolveFamilyFixedDiscountForPeriod(
  familyId: string,
  period: string,
  versions: readonly FamilyFixedDiscountVersion[],
): FamilyFixedDiscountResolution {
  if (!isValidIdentifier(familyId) || !isValidFeePeriod(period) || !Array.isArray(versions)) {
    throw new Error('A valid family, period, and discount version list are required.');
  }

  const ids = new Set<string>();
  const revisions = new Set<number>();
  let selected: FamilyFixedDiscountVersion | undefined;

  for (const version of versions) {
    assertVersion(version, familyId);
    if (ids.has(version.id) || revisions.has(version.revision)) {
      throw new Error('Family fixed discount version ID or revision is duplicated.');
    }
    ids.add(version.id);
    revisions.add(version.revision);

    if (version.effectivePeriod <= period && (
      !selected
      || version.effectivePeriod > selected.effectivePeriod
      || (version.effectivePeriod === selected.effectivePeriod && version.revision > selected.revision)
    )) {
      selected = version;
    }
  }

  if (!selected) {
    return {
      kind: 'none',
      familyId,
      requestedPeriod: period,
      amountCents: 0,
      source: 'no_family_discount_configuration',
    };
  }

  return {
    kind: 'configured',
    familyId,
    requestedPeriod: period,
    versionId: selected.id,
    effectivePeriod: selected.effectivePeriod,
    revision: selected.revision,
    amountCents: selected.amountCents,
    currency: selected.currency,
    changedBy: selected.changedBy,
    changedAt: selected.changedAt,
    source: 'family_fixed_discount_configuration',
  };
}

/** Apply a resolved fixed discount after the family tariff subtotal is known. */
export function applyFamilyFixedDiscount(
  subtotal: {
    readonly familyId: string;
    readonly period: string;
    readonly subtotalCents: number;
  },
  discount: FamilyFixedDiscountResolution,
): FamilyFixedDiscountCalculation {
  if (
    !subtotal || typeof subtotal !== 'object'
    || !isValidIdentifier(subtotal.familyId)
    || !isValidFeePeriod(subtotal.period)
    || !Number.isSafeInteger(subtotal.subtotalCents)
    || subtotal.subtotalCents < 0
  ) {
    throw new Error('Family subtotal must be a non-negative safe integer in ARS cents.');
  }
  if (!discount || typeof discount !== 'object'
    || !Number.isSafeInteger(discount.amountCents) || discount.amountCents < 0) {
    throw new Error('Family fixed discount resolution is invalid.');
  }

  if (discount.kind === 'none') {
    if (
      discount.amountCents !== 0
      || !isValidIdentifier(discount.familyId)
      || !isValidFeePeriod(discount.requestedPeriod)
      || discount.source !== 'no_family_discount_configuration'
      || discount.familyId !== subtotal.familyId
      || discount.requestedPeriod !== subtotal.period
    ) {
      throw new Error('Absent family discount does not match the subtotal context.');
    }
    return {
      kind: 'applied',
      familyId: discount.familyId,
      period: subtotal.period,
      currency: 'ARS',
      subtotalCents: subtotal.subtotalCents,
      discountCents: 0,
      netCents: subtotal.subtotalCents,
      discountVersionId: null,
      discountEffectivePeriod: null,
      discountRevision: null,
      changedBy: null,
      discountSource: discount.source,
    };
  }

  if (discount.kind !== 'configured'
    || !isValidIdentifier(discount.familyId)
    || !isValidFeePeriod(discount.requestedPeriod)
    || !isValidIdentifier(discount.versionId)
    || !isValidFeePeriod(discount.effectivePeriod)
    || discount.effectivePeriod > discount.requestedPeriod
    || discount.familyId !== subtotal.familyId
    || discount.requestedPeriod !== subtotal.period
    || discount.source !== 'family_fixed_discount_configuration'
    || !Number.isSafeInteger(discount.revision) || discount.revision <= 0
    || discount.amountCents <= 0
    || discount.currency !== 'ARS'
    || !isValidIdentifier(discount.changedBy)
    || !isValidAuditTimestamp(discount.changedAt)) {
    throw new Error('Resolved family fixed discount is invalid.');
  }

  const base = {
    familyId: discount.familyId,
    period: subtotal.period,
    currency: 'ARS',
    subtotalCents: subtotal.subtotalCents,
    discountCents: discount.amountCents,
    discountSource: discount.source,
  } as const;

  if (discount.amountCents >= subtotal.subtotalCents) {
    return {
      kind: 'blocked',
      ...base,
      reason: 'discount_must_be_less_than_subtotal',
      discountVersionId: discount.versionId,
      discountEffectivePeriod: discount.effectivePeriod,
      discountRevision: discount.revision,
      changedBy: discount.changedBy,
    };
  }

  return {
    kind: 'applied',
    ...base,
    netCents: subtotal.subtotalCents - discount.amountCents,
    discountVersionId: discount.versionId,
    discountEffectivePeriod: discount.effectivePeriod,
    discountRevision: discount.revision,
    changedBy: discount.changedBy,
  };
}
