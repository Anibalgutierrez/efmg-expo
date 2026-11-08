export type FamilyDiscount =
  | { type: 'none' }
  | { type: 'fixed'; amountCents: number }
  | { type: 'percentage'; percentBasisPoints: number }
  | { type: 'full_waiver'; reason: string };

export type OrdinaryFamilyDiscount = Exclude<FamilyDiscount, { type: 'full_waiver' }>;

export interface StudentFeeVersion {
  id: string;
  studentId: string;
  effectivePeriod: string;
  revision: number;
  amountCents: number;
}

export interface FamilyDiscountVersion {
  id: string;
  familyId: string;
  effectivePeriod: string;
  revision: number;
  discount: OrdinaryFamilyDiscount;
}

export type ResolvedFamilyDiscountVersion = FamilyDiscountVersion & {
  discountStatus: 'valid' | 'invalid_configuration';
};

export interface FullWaiver {
  versionId: string;
  reason: string;
  responsibleId: string;
  effectivePeriod: string;
  endExclusivePeriod?: string;
}

export type FamilyChargeCalculation =
  | {
    kind: 'charge';
    subtotalCents: number;
    discountCents: number;
    amountCents: number;
  }
  | {
    kind: 'full_waiver';
    subtotalCents: number;
    discountCents: number;
  };

export function isValidFeePeriod(period: string): boolean {
  return /^\d{4}-(0[1-9]|1[0-2])$/.test(period);
}

export function assertFutureFeeConfigurationPeriod(
  effectivePeriod: string,
  currentPeriod: string,
  resolvedPeriods: readonly string[],
): void {
  if (!isValidFeePeriod(effectivePeriod) || !isValidFeePeriod(currentPeriod)
    || resolvedPeriods.some((period) => !isValidFeePeriod(period))) {
    throw new Error('Fee configuration periods must use YYYY-MM format.');
  }
  if (effectivePeriod <= currentPeriod || resolvedPeriods.some((period) => period >= effectivePeriod)) {
    throw new Error('Fee configuration must be future and cannot change a resolved period.');
  }
}

export function normalizeOrdinaryFamilyDiscount(
  discount: OrdinaryFamilyDiscount,
): OrdinaryFamilyDiscount {
  if (discount.type === 'percentage' && discount.percentBasisPoints === 0) {
    return { type: 'none' };
  }
  if (discount.type === 'percentage' && discount.percentBasisPoints === 10_000) {
    return discount;
  }
  calculateOrdinaryDiscountCents(1, discount);
  return discount;
}

export function resolveStudentFeeForPeriod(
  studentId: string,
  period: string,
  versions: readonly StudentFeeVersion[],
): StudentFeeVersion | undefined {
  if (!studentId.trim() || !isValidFeePeriod(period)) {
    throw new Error('Student and valid fee period are required.');
  }
  const ids = new Set<string>();
  const revisions = new Set<number>();
  for (const version of versions) {
    if (
      !version.id.trim() || ids.has(version.id)
      || version.studentId !== studentId
      || !isValidFeePeriod(version.effectivePeriod)
      || !Number.isSafeInteger(version.revision) || version.revision <= 0
      || revisions.has(version.revision)
      || !Number.isSafeInteger(version.amountCents) || version.amountCents <= 0
    ) {
      throw new Error('Student fee version is invalid or duplicated.');
    }
    ids.add(version.id);
    revisions.add(version.revision);
  }
  return versions.reduce<StudentFeeVersion | undefined>((selected, version) => {
    if (version.effectivePeriod > period) return selected;
    if (
      !selected || version.effectivePeriod > selected.effectivePeriod
      || (version.effectivePeriod === selected.effectivePeriod && version.revision > selected.revision)
    ) return version;
    return selected;
  }, undefined);
}

export function resolveFamilyDiscountForPeriod(
  familyId: string,
  period: string,
  versions: readonly FamilyDiscountVersion[],
): ResolvedFamilyDiscountVersion | undefined {
  if (!familyId.trim() || !isValidFeePeriod(period)) {
    throw new Error('Family and valid discount period are required.');
  }
  const ids = new Set<string>();
  const revisions = new Set<number>();
  let selected: FamilyDiscountVersion | undefined;
  for (const version of versions) {
    if (
      !version.id.trim() || ids.has(version.id) || version.familyId !== familyId
      || !isValidFeePeriod(version.effectivePeriod)
      || !Number.isSafeInteger(version.revision) || version.revision <= 0
      || revisions.has(version.revision)
    ) throw new Error('Family discount version is invalid or duplicated.');
    if (version.discount === undefined) {
      throw new Error('Family discount version value is missing.');
    }
    ids.add(version.id);
    revisions.add(version.revision);
    if (version.effectivePeriod <= period
      && (!selected || version.effectivePeriod > selected.effectivePeriod
        || (version.effectivePeriod === selected.effectivePeriod && version.revision > selected.revision))) {
      selected = version;
    }
  }
  return selected && {
    ...selected,
    discountStatus: isValidOrdinaryDiscount(selected.discount) ? 'valid' : 'invalid_configuration',
  };
}

function calculateOrdinaryDiscountCents(
  subtotalCents: number,
  discount: OrdinaryFamilyDiscount,
): number {
  switch (discount.type) {
    case 'none':
      return 0;
    case 'fixed':
      if (!Number.isSafeInteger(discount.amountCents) || discount.amountCents <= 0) {
        throw new Error('Fixed discounts must be positive safe integers in ARS cents.');
      }
      return discount.amountCents;
    case 'percentage':
      if (
        !Number.isSafeInteger(discount.percentBasisPoints)
        || discount.percentBasisPoints < 1
        || discount.percentBasisPoints > 9_999
      ) {
        throw new Error('Partial discounts must be between 1 and 9999 basis points.');
      }
      return Number(
        (BigInt(subtotalCents) * BigInt(discount.percentBasisPoints) + 5_000n) / 10_000n,
      );
    default:
      throw new Error('Family discount type is invalid.');
  }
}

function isValidOrdinaryDiscount(discount: OrdinaryFamilyDiscount): boolean {
  if (!discount || typeof discount !== 'object') return false;
  switch (discount.type) {
    case 'none':
      return true;
    case 'fixed':
      return Number.isSafeInteger(discount.amountCents) && discount.amountCents > 0;
    case 'percentage':
      return Number.isSafeInteger(discount.percentBasisPoints)
        && discount.percentBasisPoints >= 0 && discount.percentBasisPoints <= 10_000;
    default:
      return false;
  }
}

export function calculateFamilyChargeAmount(
  subtotalCents: number,
  discount: FamilyDiscount,
  period: string,
): FamilyChargeCalculation {
  if (!isValidFeePeriod(period)) {
    throw new Error('A valid charge period is required.');
  }
  if (!Number.isSafeInteger(subtotalCents) || subtotalCents <= 0) {
    throw new Error('Family subtotal must be a positive safe integer in ARS cents.');
  }

  if (discount.type === 'full_waiver') {
    if (!discount.reason.trim()) {
      throw new Error('A full waiver requires a reason.');
    }
    return {
      kind: 'full_waiver',
      subtotalCents,
      discountCents: subtotalCents,
    };
  }

  assertOrdinaryDebtPeriod(period);
  const discountCents = calculateOrdinaryDiscountCents(subtotalCents, discount);

  if (discountCents >= subtotalCents) {
    throw new Error('Discount must be less than the family subtotal; use a full waiver instead.');
  }

  return {
    kind: 'charge',
    subtotalCents,
    discountCents,
    amountCents: subtotalCents - discountCents,
  };
}

export function calculateVersionedFamilyCharge(
  period: string,
  fees: readonly StudentFeeVersion[],
  discount: OrdinaryFamilyDiscount = { type: 'none' },
  waiver?: FullWaiver,
): {
  kind: 'charge';
  subtotalCents: number;
  discountCents: number;
  amountCents: number;
} | {
  kind: 'full_waiver';
  subtotalCents: number;
  coveredCents: number;
  waiverVersionId: string;
  waiverReason: string;
  waiverResponsibleId: string;
  ordinaryDiscount: OrdinaryFamilyDiscount;
  ordinaryDiscountStatus: 'valid' | 'invalid_configuration' | 'invalid_for_subtotal';
  ordinaryDiscountCents?: number;
  netWaivedCents?: number;
} {
  if (!isValidFeePeriod(period) || fees.length === 0) {
    throw new Error('A valid period and at least one student fee are required.');
  }
  const students = new Set<string>();
  let subtotalCents = 0;
  for (const fee of fees) {
    if (students.has(fee.studentId) || !resolveStudentFeeForPeriod(fee.studentId, period, [fee])) {
      throw new Error('Each student requires one applicable fee version.');
    }
    students.add(fee.studentId);
    subtotalCents += fee.amountCents;
    if (!Number.isSafeInteger(subtotalCents)) {
      throw new Error('Family subtotal exceeds the safe integer range.');
    }
  }
  if (waiver) {
    if (
      !waiver.versionId.trim() || !waiver.reason.trim() || !waiver.responsibleId.trim()
      || !isValidFeePeriod(waiver.effectivePeriod)
      || (waiver.endExclusivePeriod !== undefined
        && (!isValidFeePeriod(waiver.endExclusivePeriod)
          || waiver.endExclusivePeriod <= waiver.effectivePeriod))
    ) throw new Error('Full waiver configuration is invalid.');
    if (waiver.effectivePeriod <= period
      && (waiver.endExclusivePeriod === undefined || period < waiver.endExclusivePeriod)) {
      const waiverResult = {
        kind: 'full_waiver' as const,
        subtotalCents,
        coveredCents: subtotalCents,
        waiverVersionId: waiver.versionId,
        waiverReason: waiver.reason,
        waiverResponsibleId: waiver.responsibleId,
        ordinaryDiscount: discount,
      };
      if (!isValidOrdinaryDiscount(discount)) {
        return { ...waiverResult, ordinaryDiscountStatus: 'invalid_configuration' };
      }
      if (discount.type === 'percentage' && discount.percentBasisPoints === 10_000) {
        return { ...waiverResult, ordinaryDiscountStatus: 'invalid_for_subtotal' };
      }
      const ordinaryDiscountCents = calculateOrdinaryDiscountCents(
        subtotalCents,
        normalizeOrdinaryFamilyDiscount(discount),
      );
      if (ordinaryDiscountCents >= subtotalCents) {
        return { ...waiverResult, ordinaryDiscountStatus: 'invalid_for_subtotal' };
      }
      return {
        ...waiverResult,
        ordinaryDiscountStatus: 'valid',
        ordinaryDiscountCents,
        netWaivedCents: subtotalCents - ordinaryDiscountCents,
      };
    }
  }
  assertOrdinaryDebtPeriod(period);
  discount = normalizeOrdinaryFamilyDiscount(discount);
  if (discount.type === 'percentage' && discount.percentBasisPoints === 10_000) {
    throw new Error('Discount must be less than the family subtotal; use a full waiver instead.');
  }
  const result = calculateFamilyChargeAmount(subtotalCents, discount, period);
  if (result.kind !== 'charge') throw new Error('Ordinary discount cannot be a full waiver.');
  return result;
}
import { assertOrdinaryDebtPeriod } from './monthly-charges-domain';
