import {
  resolveFamilyFixedDiscountForPeriod,
  applyFamilyFixedDiscount,
  type FamilyFixedDiscountVersion,
  type FamilyFixedDiscountCalculation,
  type FamilyFixedDiscountResolution,
} from './family-fixed-discount-domain';
import {
  resolveFamilyTariffSubtotal,
  type BillableFamilyStudent,
  type CategoryStudentTariffVersion,
  type FamilyTariffSubtotalResolution,
  type GeneralStudentTariffVersion,
  type IndividualStudentTariffVersion,
  type ResolvedStudentTariff,
} from './student-fee-domain';
import { isValidFeePeriod } from './fee-schedule-domain';

export interface FamilyPeriodBillableStudent extends BillableFamilyStudent {
  readonly familyId: string;
}

export interface FamilyPeriodCalculationInput {
  readonly familyId: string;
  readonly period: string;
  readonly billableStudents: readonly FamilyPeriodBillableStudent[];
  readonly individualTariffVersions: readonly IndividualStudentTariffVersion[];
  readonly categoryTariffVersions: readonly CategoryStudentTariffVersion[];
  readonly generalTariffVersions: readonly GeneralStudentTariffVersion[];
  readonly familyDiscountVersions: readonly FamilyFixedDiscountVersion[];
}

export interface FamilyPeriodDiscountTrace {
  readonly amountCents: number;
  readonly source: FamilyFixedDiscountResolution['source'];
  readonly versionId: string | null;
  readonly effectivePeriod: string | null;
  readonly revision: number | null;
  readonly changedBy: string | null;
  readonly changedAt: string | null;
}

export interface CalculatedFamilyPeriod {
  readonly kind: 'calculated';
  readonly familyId: string;
  readonly period: string;
  readonly currency: 'ARS';
  readonly students: readonly ResolvedStudentTariff[];
  readonly subtotalCents: number;
  readonly discountCents: number;
  readonly totalCents: number;
  readonly discount: FamilyPeriodDiscountTrace;
}

export interface FamilyPeriodNoBillableStudents {
  readonly kind: 'no_billable_students';
  readonly familyId: string;
  readonly period: string;
  readonly currency: 'ARS';
}

export interface FamilyPeriodBlockedByTariffs {
  readonly kind: 'blocked';
  readonly stage: 'tariffs';
  readonly familyId: string;
  readonly period: string;
  readonly currency: 'ARS';
  readonly consideredStudents: readonly FamilyPeriodBillableStudent[];
  readonly problems: Extract<FamilyTariffSubtotalResolution, { kind: 'blocked' }>['problems'];
}

export interface FamilyPeriodBlockedByDiscount {
  readonly kind: 'blocked';
  readonly stage: 'discount';
  readonly reason: 'discount_must_be_less_than_subtotal';
  readonly familyId: string;
  readonly period: string;
  readonly currency: 'ARS';
  readonly students: readonly ResolvedStudentTariff[];
  readonly subtotalCents: number;
  readonly discountCents: number;
  readonly discount: FamilyPeriodDiscountTrace;
}

export type FamilyPeriodCalculation =
  | CalculatedFamilyPeriod
  | FamilyPeriodNoBillableStudents
  | FamilyPeriodBlockedByTariffs
  | FamilyPeriodBlockedByDiscount;

function isValidFamilyId(value: unknown): value is string {
  return typeof value === 'string'
    && value.length > 0
    && value.length <= 140
    && value === value.trim()
    && !value.includes('/');
}

function assertInputArrays(input: FamilyPeriodCalculationInput): void {
  if (
    !input || typeof input !== 'object'
    || !Array.isArray(input.billableStudents)
    || !Array.isArray(input.individualTariffVersions)
    || !Array.isArray(input.categoryTariffVersions)
    || !Array.isArray(input.generalTariffVersions)
    || !Array.isArray(input.familyDiscountVersions)
  ) {
    throw new Error('Family period calculation input lists are invalid.');
  }
}

function assertCalculationContext(input: FamilyPeriodCalculationInput): void {
  if (!isValidFamilyId(input.familyId) || !isValidFeePeriod(input.period)) {
    throw new Error('A valid family id and fee period are required.');
  }
  for (const student of input.billableStudents) {
    if (!student || typeof student !== 'object' || student.familyId !== input.familyId) {
      throw new Error('Every billable student must belong to the calculated family.');
    }
  }
}

function toDiscountTrace(
  calculation: FamilyFixedDiscountCalculation,
  resolution: FamilyFixedDiscountResolution,
): FamilyPeriodDiscountTrace {
  return {
    amountCents: calculation.discountCents,
    source: calculation.discountSource,
    versionId: calculation.discountVersionId,
    effectivePeriod: calculation.discountEffectivePeriod,
    revision: calculation.discountRevision,
    changedBy: calculation.changedBy,
    changedAt: resolution.kind === 'configured' ? resolution.changedAt : null,
  };
}

/** Resolve the family subtotal and fixed discount as one deterministic pure calculation. */
export function calculateFamilyPeriod(
  input: FamilyPeriodCalculationInput,
): FamilyPeriodCalculation {
  assertInputArrays(input);
  assertCalculationContext(input);

  if (input.billableStudents.length === 0) {
    return {
      kind: 'no_billable_students',
      familyId: input.familyId,
      period: input.period,
      currency: 'ARS',
    };
  }

  const tariffResolution = resolveFamilyTariffSubtotal(
    input.familyId,
    input.period,
    input.billableStudents,
    input.individualTariffVersions,
    input.categoryTariffVersions,
    input.generalTariffVersions,
  );

  if (tariffResolution.kind === 'blocked') {
    return {
      kind: 'blocked',
      stage: 'tariffs',
      familyId: tariffResolution.familyId,
      period: tariffResolution.period,
      currency: tariffResolution.currency,
      consideredStudents: input.billableStudents,
      problems: tariffResolution.problems,
    };
  }

  const discountResolution = resolveFamilyFixedDiscountForPeriod(
    tariffResolution.familyId,
    tariffResolution.period,
    input.familyDiscountVersions,
  );
  const discountCalculation = applyFamilyFixedDiscount({
    familyId: tariffResolution.familyId,
    period: tariffResolution.period,
    subtotalCents: tariffResolution.subtotalCents,
  }, discountResolution);
  const discountTrace = toDiscountTrace(discountCalculation, discountResolution);

  if (discountCalculation.kind === 'blocked') {
    return {
      kind: 'blocked',
      stage: 'discount',
      reason: discountCalculation.reason,
      familyId: tariffResolution.familyId,
      period: tariffResolution.period,
      currency: tariffResolution.currency,
      students: tariffResolution.studentTariffs,
      subtotalCents: tariffResolution.subtotalCents,
      discountCents: discountCalculation.discountCents,
      discount: discountTrace,
    };
  }

  return {
    kind: 'calculated',
    familyId: tariffResolution.familyId,
    period: tariffResolution.period,
    currency: tariffResolution.currency,
    students: tariffResolution.studentTariffs,
    subtotalCents: tariffResolution.subtotalCents,
    discountCents: discountCalculation.discountCents,
    totalCents: discountCalculation.netCents,
    discount: discountTrace,
  };
}
