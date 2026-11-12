
import {
  calculateFamilyChargeAmount,
  calculateVersionedFamilyCharge,
  isValidFeePeriod,
  resolveStudentFeeForPeriod as resolveVersionedStudentFee,
  type FullWaiver,
  type OrdinaryFamilyDiscount,
  type StudentFeeVersion,
} from './fee-schedule-domain';

export type { FamilyChargeProblem } from './family-charge-problem';

export type StudentFeeSource = 'individual' | 'general';

export interface StudentGeneralFeeVersion {
  readonly id: string;
  readonly effectivePeriod: string;
  readonly revision: number;
  readonly amountCents: number;
  readonly reason: string;
  readonly changedBy: string;
  readonly changedAt: string;
}

export interface StudentIndividualFeeVersion {
  readonly id: string;
  readonly studentId: string;
  readonly effectivePeriod: string;
  readonly revision: number;
  readonly amountCents: number;
  readonly reason: string;
  readonly changedBy: string;
  readonly changedAt: string;
}

export interface ResolvedStudentFee {
  readonly studentId: string;
  readonly amountCents: number;
  readonly source: StudentFeeSource;
  readonly versionId: string;
  readonly period: string;
}

export interface MissingStudentFee {
  readonly studentId: string;
  readonly reason: string;
}

export interface BlockedFamilyFee {
  readonly kind: 'blocked';
  readonly familyId: string;
  readonly period: string;
  readonly problems: readonly MissingStudentFee[];
}

interface FamilyFeeResolutionBase {
  readonly familyId: string;
  readonly period: string;
  readonly studentFees: readonly ResolvedStudentFee[];
  readonly subtotalCents: number;
  readonly discount: OrdinaryFamilyDiscount;
}

export interface FamilyFeeChargeResolution extends FamilyFeeResolutionBase {
  readonly kind: 'charge';
  readonly discountCents: number;
  readonly amountCents: number;
}

export interface FamilyFeeWaiverResolution extends FamilyFeeResolutionBase {
  readonly kind: 'full_waiver';
  readonly coveredCents: number;
  readonly waiverVersionId: string;
  readonly waiverReason: string;
  readonly waiverResponsibleId: string;
  readonly ordinaryDiscountStatus:
    | 'valid'
    | 'invalid_configuration'
    | 'invalid_for_subtotal';
  readonly ordinaryDiscountCents?: number;
  readonly netWaivedCents?: number;
}

export type FamilyFeeResolution =
  | FamilyFeeChargeResolution
  | FamilyFeeWaiverResolution;

function assertVersionAudit(
  version: {
    readonly reason: string;
    readonly changedBy: string;
    readonly changedAt: string;
  },
): void {
  if (
    typeof version.reason !== 'string'
    || !version.reason.trim()
    || typeof version.changedBy !== 'string'
    || !version.changedBy.trim()
    || typeof version.changedAt !== 'string'
    || !version.changedAt.trim()
    || !Number.isFinite(Date.parse(version.changedAt))
  ) {
    throw new Error('Fee version audit metadata is invalid.');
  }
}

export function studentGeneralFeeVersionId(
  configId: string,
  revision: number,
): string {
  if (!configId.trim()) {
    throw new Error('A config id is required.');
  }
  if (!Number.isSafeInteger(revision) || revision <= 0) {
    throw new Error('A positive revision is required.');
  }
  return `general_${configId}_${String(revision).padStart(10, '0')}`;
}

export function studentIndividualFeeVersionId(
  studentId: string,
  revision: number,
): string {
  if (!studentId.trim()) {
    throw new Error('A student id is required.');
  }
  if (!Number.isSafeInteger(revision) || revision <= 0) {
    throw new Error('A positive revision is required.');
  }
  return `individual_${studentId}_${String(revision).padStart(10, '0')}`;
}

export function resolveStudentFeeForPeriod(
  studentId: string,
  period: string,
  individualVersions: readonly StudentIndividualFeeVersion[],
  generalVersions: readonly StudentGeneralFeeVersion[],
): ResolvedStudentFee | MissingStudentFee {
  if (!studentId.trim() || !isValidFeePeriod(period)) {
    throw new Error('A valid student id and period are required.');
  }

  const individualForStudent = individualVersions.filter(
    (version) => version.studentId === studentId,
  );

  individualForStudent.forEach(assertVersionAudit);
  generalVersions.forEach(assertVersionAudit);

  const individual = resolveVersionedStudentFee(
    studentId,
    period,
    individualForStudent,
  );

  if (individual) {
    return {
      studentId,
      amountCents: individual.amountCents,
      source: 'individual',
      versionId: individual.id,
      period,
    };
  }

  const generalForStudent: StudentFeeVersion[] = generalVersions.map(
    (version) => ({
      id: version.id,
      studentId,
      effectivePeriod: version.effectivePeriod,
      revision: version.revision,
      amountCents: version.amountCents,
    }),
  );

  const general = resolveVersionedStudentFee(
    studentId,
    period,
    generalForStudent,
  );

  if (general) {
    return {
      studentId,
      amountCents: general.amountCents,
      source: 'general',
      versionId: general.id,
      period,
    };
  }

  return {
    studentId,
    reason: `No fee configuration found for student ${studentId} in period ${period}`,
  };
}

export function resolveFamilyFees(
  familyId: string,
  period: string,
  studentIds: readonly string[],
  individualVersions: readonly StudentIndividualFeeVersion[],
  generalVersions: readonly StudentGeneralFeeVersion[],
  discount: OrdinaryFamilyDiscount,
  waiver?: FullWaiver,
): {
  readonly resolution: FamilyFeeResolution | BlockedFamilyFee;
  readonly problems: readonly MissingStudentFee[];
} {
  if (!familyId.trim() || !isValidFeePeriod(period)) {
    throw new Error('A valid family id and period are required.');
  }

  if (studentIds.length === 0) {
    throw new Error('At least one student is required for a family fee.');
  }

  const uniqueStudentIds = new Set<string>();

  for (const studentId of studentIds) {
    if (typeof studentId !== 'string' || !studentId.trim()) {
      throw new Error('Every student must have a valid id.');
    }
    if (uniqueStudentIds.has(studentId)) {
      throw new Error('Duplicate student ids are not allowed.');
    }
    uniqueStudentIds.add(studentId);
  }

  const resolvedFees: ResolvedStudentFee[] = [];
  const problems: MissingStudentFee[] = [];

  for (const studentId of studentIds) {
    const result = resolveStudentFeeForPeriod(
      studentId,
      period,
      individualVersions,
      generalVersions,
    );

    if ('reason' in result) {
      problems.push(result);
    } else {
      resolvedFees.push(result);
    }
  }

  if (problems.length > 0) {
    return {
      resolution: {
        kind: 'blocked',
        familyId,
        period,
        problems,
      },
      problems,
    };
  }

  const engineFees: StudentFeeVersion[] = resolvedFees.map((fee) => ({
    id: fee.versionId,
    studentId: fee.studentId,
    effectivePeriod: period,
    revision: 1,
    amountCents: fee.amountCents,
  }));

  const calculation = calculateVersionedFamilyCharge(
    period,
    engineFees,
    discount,
    waiver,
  );

  if (calculation.kind === 'charge') {
    return {
      resolution: {
        familyId,
        period,
        studentFees: resolvedFees,
        discount,
        ...calculation,
      },
      problems: [],
    };
  }

  return {
    resolution: {
      familyId,
      period,
      studentFees: resolvedFees,
      discount,
      ...calculation,
    },
    problems: [],
  };
}

export function calculateDiscountCents(
  subtotalCents: number,
  discount: OrdinaryFamilyDiscount,
): number {
  const result = calculateFamilyChargeAmount(
    subtotalCents,
    discount,
    '2027-03',
  );

  if (result.kind !== 'charge') {
    throw new Error('An ordinary discount cannot be a full waiver.');
  }

  return result.discountCents;
}

export function validateDiscountAgainstSubtotal(
  subtotalCents: number,
  discount: OrdinaryFamilyDiscount,
): void {
  const result = calculateFamilyChargeAmount(
    subtotalCents,
    discount,
    '2027-03',
  );

  if (result.kind !== 'charge') {
    throw new Error('A full waiver must be supplied separately.');
  }
}
