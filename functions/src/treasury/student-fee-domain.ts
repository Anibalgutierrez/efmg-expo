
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

export type StudentFeeSource = 'individual' | 'category' | 'general';

export type StudentTariffCurrency = 'ARS';

interface StudentTariffVersionBase {
  readonly id: string;
  readonly effectivePeriod: string;
  readonly revision: number;
  readonly amountCents: number;
  readonly currency: StudentTariffCurrency;
  readonly reason: string;
  readonly changedBy: string;
  readonly changedAt: string;
}

export interface GeneralStudentTariffVersion extends StudentTariffVersionBase {}

export interface CategoryStudentTariffVersion extends StudentTariffVersionBase {
  readonly categoryId: string;
}

export interface IndividualStudentTariffVersion extends StudentTariffVersionBase {
  readonly studentId: string;
}

export interface BillableFamilyStudent {
  readonly studentId: string;
  readonly categoryId: string;
}

export interface ResolvedStudentTariff {
  readonly studentId: string;
  readonly categoryId: string;
  readonly amountCents: number;
  readonly currency: StudentTariffCurrency;
  readonly source: StudentFeeSource;
  readonly versionId: string;
  readonly effectivePeriod: string;
  readonly revision: number;
}

export interface MissingStudentTariff {
  readonly studentId: string;
  readonly categoryId: string;
  readonly reason: string;
}

export interface ResolvedFamilyTariffSubtotal {
  readonly kind: 'resolved';
  readonly familyId: string;
  readonly period: string;
  readonly currency: StudentTariffCurrency;
  readonly studentTariffs: readonly ResolvedStudentTariff[];
  readonly subtotalCents: number;
}

export interface BlockedFamilyTariffSubtotal {
  readonly kind: 'blocked';
  readonly familyId: string;
  readonly period: string;
  readonly currency: StudentTariffCurrency;
  readonly problems: readonly MissingStudentTariff[];
}

export type FamilyTariffSubtotalResolution =
  | ResolvedFamilyTariffSubtotal
  | BlockedFamilyTariffSubtotal;

function assertStudentTariffVersion(version: StudentTariffVersionBase): void {
  if (
    !version
    || typeof version !== 'object'
    || !isValidTariffIdentifier(version.id)
    || !isValidFeePeriod(version.effectivePeriod)
    || !Number.isSafeInteger(version.revision)
    || version.revision <= 0
    || !Number.isSafeInteger(version.amountCents)
    || version.amountCents <= 0
    || version.currency !== 'ARS'
  ) {
    throw new Error('Student tariff version is invalid.');
  }
  assertVersionAudit(version);
}

function isValidTariffIdentifier(value: unknown): value is string {
  return typeof value === 'string'
    && value.length > 0
    && value.length <= 140
    && value === value.trim()
    && !value.includes('/');
}

function assertTariffIdentifier(value: unknown, fieldName: string): asserts value is string {
  if (!isValidTariffIdentifier(value)) {
    throw new Error(`${fieldName} is invalid.`);
  }
}

function assertScopedStudentTariffVersions(
  individualVersions: readonly IndividualStudentTariffVersion[],
  categoryVersions: readonly CategoryStudentTariffVersion[],
): void {
  individualVersions.forEach((version) => {
    assertStudentTariffVersion(version);
    assertTariffIdentifier(version.studentId, 'Tariff student id');
  });
  categoryVersions.forEach((version) => {
    assertStudentTariffVersion(version);
    assertTariffIdentifier(version.categoryId, 'Tariff category id');
  });
}

function asStudentFeeVersions(
  studentId: string,
  versions: readonly StudentTariffVersionBase[],
): StudentFeeVersion[] {
  return versions.map((version) => ({
    id: version.id,
    studentId,
    effectivePeriod: version.effectivePeriod,
    revision: version.revision,
    amountCents: version.amountCents,
  }));
}

/** Resolve one student's fee using individual > category > general precedence. */
export function resolveStudentTariffForPeriod(
  student: BillableFamilyStudent,
  period: string,
  individualVersions: readonly IndividualStudentTariffVersion[],
  categoryVersions: readonly CategoryStudentTariffVersion[],
  generalVersions: readonly GeneralStudentTariffVersion[],
): ResolvedStudentTariff | MissingStudentTariff {
  if (
    !student || typeof student !== 'object'
    || !isValidTariffIdentifier(student.studentId)
    || !isValidTariffIdentifier(student.categoryId)
    || typeof period !== 'string' || !isValidFeePeriod(period)
  ) {
    throw new Error('A valid student, category, and fee period are required.');
  }

  // Validate scope identifiers before filtering so malformed versions cannot
  // silently disappear and allow a lower-precedence source to win.
  assertScopedStudentTariffVersions(individualVersions, categoryVersions);
  generalVersions.forEach(assertStudentTariffVersion);

  const applicableSources: Array<{
    source: StudentFeeSource;
    versions: readonly StudentTariffVersionBase[];
  }> = [
    {
      source: 'individual',
      versions: individualVersions.filter((version) => version.studentId === student.studentId),
    },
    {
      source: 'category',
      versions: categoryVersions.filter((version) => version.categoryId === student.categoryId),
    },
    { source: 'general', versions: generalVersions },
  ];

  const resolvedSources = applicableSources.map(({ source, versions }) => ({
    source,
    versions,
    selected: resolveVersionedStudentFee(
      student.studentId,
      period,
      asStudentFeeVersions(student.studentId, versions),
    ),
  }));
  const selectedSource = resolvedSources.find(({ selected }) => selected !== undefined);
  if (selectedSource?.selected) {
    const selectedVersion = selectedSource.versions.find(
      (version) => version.id === selectedSource.selected?.id,
    );
    if (!selectedVersion) throw new Error('Selected student tariff version disappeared.');
    return {
      studentId: student.studentId,
      categoryId: student.categoryId,
      amountCents: selectedVersion.amountCents,
      currency: selectedVersion.currency,
      source: selectedSource.source,
      versionId: selectedVersion.id,
      effectivePeriod: selectedVersion.effectivePeriod,
      revision: selectedVersion.revision,
    };
  }

  return {
    studentId: student.studentId,
    categoryId: student.categoryId,
    reason: `No applicable tariff found for student ${student.studentId} in period ${period}`,
  };
}

/** Resolve and sum only the students supplied as billable for this period. */
export function resolveFamilyTariffSubtotal(
  familyId: string,
  period: string,
  billableStudents: readonly BillableFamilyStudent[],
  individualVersions: readonly IndividualStudentTariffVersion[],
  categoryVersions: readonly CategoryStudentTariffVersion[],
  generalVersions: readonly GeneralStudentTariffVersion[],
): FamilyTariffSubtotalResolution {
  if (
    !isValidTariffIdentifier(familyId)
    || typeof period !== 'string'
    || !isValidFeePeriod(period)
    || !Array.isArray(billableStudents)
  ) {
    throw new Error('A valid family id and fee period are required.');
  }

  const seenStudentIds = new Set<string>();
  const studentTariffs: ResolvedStudentTariff[] = [];
  const problems: MissingStudentTariff[] = [];
  let subtotalCents = 0;

  for (const student of billableStudents) {
    if (
      !student || typeof student !== 'object'
      || !isValidTariffIdentifier(student.studentId)
      || !isValidTariffIdentifier(student.categoryId)
    ) {
      throw new Error('Every billable student must have a valid id and category.');
    }
    if (seenStudentIds.has(student.studentId)) {
      throw new Error('Duplicate billable student ids are not allowed.');
    }
    seenStudentIds.add(student.studentId);

    const tariff = resolveStudentTariffForPeriod(
      student,
      period,
      individualVersions,
      categoryVersions,
      generalVersions,
    );
    if ('reason' in tariff) {
      problems.push(tariff);
      continue;
    }

    subtotalCents += tariff.amountCents;
    if (!Number.isSafeInteger(subtotalCents)) {
      throw new Error('Family tariff subtotal exceeds the safe integer range.');
    }
    studentTariffs.push(tariff);
  }

  if (problems.length > 0) {
    return { kind: 'blocked', familyId, period, currency: 'ARS', problems };
  }

  return {
    kind: 'resolved',
    familyId,
    period,
    currency: 'ARS',
    studentTariffs,
    subtotalCents,
  };
}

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
