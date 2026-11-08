import { createHash } from 'node:crypto';

export interface MonthlyChargeFamily {
  status: 'active' | 'archived';
  createdAtMillis: number;
  archivedAtMillis?: number;
}

export interface MonthlyChargeStudent {
  familyId: string;
  status: 'active' | 'withdrawn' | 'archived';
  enrollmentDateMillis: number;
  withdrawalDateMillis?: number;
}

export interface EffectiveFeeSchedule {
  id: string;
  effectiveFromMillis: number;
}

export interface MonthlyChargeCheckpoint {
  period: string;
  lastFamilyId: string | null;
}

export function isMonthPeriod(value: string): boolean {
  return /^\d{4}-(0[1-9]|1[0-2])$/.test(value);
}

export function compareMonthPeriods(left: string, right: string): number {
  if (!isMonthPeriod(left) || !isMonthPeriod(right)) {
    throw new Error('Month periods must use YYYY-MM format.');
  }
  return left < right ? -1 : left > right ? 1 : 0;
}

export function nextMonthPeriod(period: string): string {
  if (!isMonthPeriod(period)) {
    throw new Error('Month periods must use YYYY-MM format.');
  }
  const [year, month] = period.split('-').map(Number);
  const nextMonth = month === 12 ? 1 : month + 1;
  const nextYear = month === 12 ? year + 1 : year;
  return `${nextYear}-${String(nextMonth).padStart(2, '0')}`;
}

export function periodStartMillis(period: string): number {
  if (!isMonthPeriod(period)) {
    throw new Error('Month periods must use YYYY-MM format.');
  }
  return Date.parse(`${period}-01T00:00:00-03:00`);
}

export function isFamilyEligibleForPeriod(
  family: MonthlyChargeFamily,
  period: string,
  minimumPeriod: string,
): boolean {
  if (
    !isMonthPeriod(period)
    || !isMonthPeriod(minimumPeriod)
    || compareMonthPeriods(period, minimumPeriod) < 0
    || !Number.isFinite(family.createdAtMillis)
    // Historical archived families without a date are not assigned an invented date.
    || family.status === 'archived' && family.archivedAtMillis === undefined
  ) {
    return false;
  }

  const start = periodStartMillis(period);
  if (family.createdAtMillis >= start) return false;

  return family.status !== 'archived'
    || family.archivedAtMillis !== undefined && family.archivedAtMillis > start;
}

export function isStudentEligibleForPeriod(
  student: MonthlyChargeStudent,
  familyId: string,
  period: string,
): boolean {
  if (
    student.familyId !== familyId
    || !Number.isFinite(student.enrollmentDateMillis)
    || student.enrollmentDateMillis >= periodStartMillis(period)
  ) {
    return false;
  }

  if (student.status === 'active') {
    return student.withdrawalDateMillis === undefined
      || argentinaDayStartMillis(student.withdrawalDateMillis) > periodStartMillis(period);
  }

  return student.status === 'withdrawn'
    && student.withdrawalDateMillis !== undefined
    && argentinaDayStartMillis(student.withdrawalDateMillis) > periodStartMillis(period);
}

export function selectFeeScheduleForPeriod<T extends EffectiveFeeSchedule>(
  schedules: readonly T[],
  period: string,
): T | undefined {
  const dueAtMillis = periodStartMillis(period);
  return schedules
    .filter((schedule) => schedule.effectiveFromMillis <= dueAtMillis)
    .sort((left, right) => (
      right.effectiveFromMillis - left.effectiveFromMillis
      || left.id.localeCompare(right.id)
    ))[0];
}

export function monthlyChargeId(familyId: string, period: string): string {
  if (!familyId || !isMonthPeriod(period)) {
    throw new Error('A family id and valid month period are required.');
  }
  const hash = createHash('sha256').update(`${familyId}:${period}`).digest('hex');
  return `family_${hash}`;
}

export function checkpointAfterFamily(
  checkpoint: MonthlyChargeCheckpoint,
  familyId: string,
): MonthlyChargeCheckpoint {
  return { ...checkpoint, lastFamilyId: familyId };
}

export function checkpointAfterPeriod(
  checkpoint: MonthlyChargeCheckpoint,
): MonthlyChargeCheckpoint {
  return { period: nextMonthPeriod(checkpoint.period), lastFamilyId: null };
}

export const ORDINARY_DEBT_START_PERIOD = '2027-03';

export function assertOrdinaryDebtPeriod(period: string): void {
  if (!isMonthPeriod(period) || period < ORDINARY_DEBT_START_PERIOD) {
    throw new Error('Ordinary debt cannot be created before 2027-03.');
  }
}

export interface HistoricalFamilyStatus {
  effectiveAtMillis: number;
  status: 'active' | 'archived';
}

export interface HistoricalMembership {
  effectiveAtMillis: number;
  familyId: string;
}

export type PeriodEligibility =
  | { kind: 'eligible' }
  | { kind: 'skip'; reason: 'not_yet_enrolled' | 'withdrawn' | 'other_family' | 'family_not_active' }
  | { kind: 'issue'; reason: 'incomplete_history' };

function assertChronologicalEvents(
  events: readonly { effectiveAtMillis: number }[],
): void {
  for (let index = 0; index < events.length; index += 1) {
    if (!Number.isFinite(events[index].effectiveAtMillis)
      || (index > 0 && events[index - 1].effectiveAtMillis >= events[index].effectiveAtMillis)) {
      throw new Error('History must have valid, strictly increasing effective dates.');
    }
  }
}

export function resolveHistoricalFamilyEligibility(
  period: string,
  createdAtMillis: number,
  historyFromMillis: number,
  historyThroughMillis: number,
  history: readonly HistoricalFamilyStatus[],
): PeriodEligibility {
  const start = periodStartMillis(period);
  if (![createdAtMillis, historyFromMillis, historyThroughMillis]
    .every((value) => Number.isFinite(value) && Number.isFinite(new Date(value).getTime()))
    || historyThroughMillis < historyFromMillis) {
    throw new Error('Family history dates must be valid.');
  }
  assertChronologicalEvents(history);
  for (const event of history) {
    if ((event.status !== 'active' && event.status !== 'archived')
      || !Number.isFinite(new Date(event.effectiveAtMillis).getTime())
      || event.effectiveAtMillis < createdAtMillis) {
      throw new Error('Family history status is invalid.');
    }
  }
  if (historyFromMillis > start || historyThroughMillis < start) {
    return { kind: 'issue', reason: 'incomplete_history' };
  }
  if (createdAtMillis >= start) {
    return historyThroughMillis < createdAtMillis
      ? { kind: 'issue', reason: 'incomplete_history' }
      : { kind: 'skip', reason: 'not_yet_enrolled' };
  }
  const current = history.filter((event) => event.effectiveAtMillis <= start).at(-1);
  if (!current) return { kind: 'issue', reason: 'incomplete_history' };
  return current.status === 'active'
    ? { kind: 'eligible' }
    : { kind: 'skip', reason: 'family_not_active' };
}

function argentinaDayStartMillis(value: number): number {
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) throw new Error('Administrative date is invalid.');
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/Argentina/Buenos_Aires',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(date);
  const part = (type: 'year' | 'month' | 'day') => parts.find((entry) => entry.type === type)?.value;
  const year = part('year');
  const month = part('month');
  const day = part('day');
  if (!year || !month || !day) throw new Error('Administrative date is invalid.');
  return Date.parse(`${year}-${month}-${day}T00:00:00-03:00`);
}

export function resolveHistoricalStudentEligibility(
  period: string,
  familyId: string,
  enrollmentDateMillis: number,
  withdrawalDateMillis: number | undefined,
  historyFromMillis: number,
  historyThroughMillis: number,
  memberships: readonly HistoricalMembership[],
): PeriodEligibility {
  const start = periodStartMillis(period);
  if (
    !familyId.trim() || !Number.isFinite(enrollmentDateMillis)
    || !Number.isFinite(historyFromMillis) || !Number.isFinite(historyThroughMillis)
    || historyThroughMillis < historyFromMillis
    || (withdrawalDateMillis !== undefined
      && (!Number.isFinite(withdrawalDateMillis) || withdrawalDateMillis < enrollmentDateMillis))
  ) throw new Error('Student eligibility data is invalid.');
  assertChronologicalEvents(memberships);
  if (memberships.some((membership) => !membership.familyId.trim())) {
    throw new Error('Membership family is invalid.');
  }
  if (enrollmentDateMillis >= start) return { kind: 'skip', reason: 'not_yet_enrolled' };
  if (withdrawalDateMillis !== undefined && argentinaDayStartMillis(withdrawalDateMillis) <= start) {
    return { kind: 'skip', reason: 'withdrawn' };
  }
  if (historyFromMillis > start || historyThroughMillis < start) {
    return { kind: 'issue', reason: 'incomplete_history' };
  }
  const membership = memberships.filter((entry) => entry.effectiveAtMillis <= start).at(-1);
  if (!membership) return { kind: 'issue', reason: 'incomplete_history' };
  return membership.familyId === familyId
    ? { kind: 'eligible' }
    : { kind: 'skip', reason: 'other_family' };
}

export interface TrialAttendance {
  studentId: string;
  classId: string;
  attendedAtMillis: number;
}

export function validateTrialAttendance(attendance: readonly TrialAttendance[]): void {
  const classesByStudent = new Map<string, Set<string>>();
  for (const entry of attendance) {
    if (!entry.studentId.trim() || !entry.classId.trim() || !Number.isFinite(entry.attendedAtMillis)) {
      throw new Error('Trial attendance is invalid or duplicated.');
    }
    const classes = classesByStudent.get(entry.studentId) ?? new Set<string>();
    if (classes.has(entry.classId)) {
      throw new Error('Trial attendance is invalid or duplicated.');
    }
    classes.add(entry.classId);
    if (classes.size > 2) throw new Error('A student has at most two free trial classes.');
    classesByStudent.set(entry.studentId, classes);
  }
}

export type ReviewCoverageClaim =
  | {
    kind: 'roster';
    universe: string;
    studentIds: readonly string[];
    complete: boolean;
    fromMillis: number;
    untilMillis: number;
    evidenceRefs: readonly string[];
    exclusions: readonly string[];
  }
  | {
    kind: 'fact';
    subjectId: string;
    fact: string;
    value: string;
    fromMillis: number;
    untilMillis: number;
    evidenceRefs: readonly string[];
    exclusions: readonly string[];
  };

export interface FamilyReview {
  id: string;
  familyId: string;
  approvedBy: string;
  approvedAtMillis: number;
  claims: readonly ReviewCoverageClaim[];
}

export type ReviewCoverageRequirement =
  | { kind: 'roster'; universe: string; fromMillis: number; untilMillis: number }
  | { kind: 'fact'; subjectId: string; fact: string; fromMillis: number; untilMillis: number };

// studentIds are the economic responsibility roster for the period, not the current membership.
export interface AccreditedStudentUniverse {
  id: string;
  familyId: string;
  universe: string;
  period: string;
  fromMillis: number;
  untilMillis: number;
  studentIds: readonly string[];
  verifiedBy: string;
  verifiedAtMillis: number;
  scopeDescription: string;
  verificationMethod: string;
  evidenceRefs: readonly string[];
  exclusions: readonly string[];
}

// No trusted review source exists yet. Production must remain closed until one is integrated.
function hasTrustedHistoricalEvidence(
  _universe: AccreditedStudentUniverse,
  _reviews: readonly FamilyReview[],
): boolean {
  return false;
}

// Coverage intervals are half-open: [fromMillis, untilMillis).
function assertCoverageInterval(fromMillis: number, untilMillis: number): void {
  if (!Number.isSafeInteger(fromMillis) || !Number.isSafeInteger(untilMillis) || fromMillis >= untilMillis) {
    throw new Error('Review coverage must use a valid half-open interval in milliseconds.');
  }
}

function sameCoverageSubject(
  claim: ReviewCoverageClaim,
  requirement: ReviewCoverageRequirement,
): boolean {
  if (claim.kind === 'roster' && requirement.kind === 'roster') {
    return claim.universe === requirement.universe;
  }
  return claim.kind === 'fact' && requirement.kind === 'fact'
    && claim.subjectId === requirement.subjectId && claim.fact === requirement.fact;
}

export function resolveReviewCoverage(
  familyId: string,
  reviews: readonly FamilyReview[],
  requirements: readonly ReviewCoverageRequirement[],
  period: string,
  universes: readonly AccreditedStudentUniverse[],
): { kind: 'covered'; reviewIds: string[]; universeIds: string[]; studentIds: string[] }
  | { kind: 'issue'; reason: 'incomplete_history' | 'contradictory_history' } {
  if (!familyId.trim() || !requirements.some((requirement) => requirement.kind === 'roster')) {
    throw new Error('A family and a roster coverage requirement are required.');
  }
  assertOrdinaryDebtPeriod(period);
  const cutoff = periodStartMillis(period);
  const periodEnd = periodStartMillis(nextMonthPeriod(period));
  if (!universes) {
    return { kind: 'issue', reason: 'incomplete_history' };
  }
  const ids = new Set<string>();
  for (const review of reviews) {
    if (!review.id.trim() || ids.has(review.id) || review.familyId !== familyId
      || !review.approvedBy.trim() || !Number.isSafeInteger(review.approvedAtMillis)
      || review.claims.length === 0) {
      throw new Error('Family review is invalid or duplicated.');
    }
    ids.add(review.id);
    for (const claim of review.claims) {
      assertCoverageInterval(claim.fromMillis, claim.untilMillis);
      if (claim.evidenceRefs.length === 0 || claim.evidenceRefs.some((ref) => !ref.trim())
        || claim.exclusions.some((exclusion) => !exclusion.trim())) {
        throw new Error('Review evidence or exclusions are invalid.');
      }
      if (claim.kind === 'roster') {
        if (!claim.universe.trim() || typeof claim.complete !== 'boolean'
          || claim.studentIds.some((id) => !id.trim())
          || new Set(claim.studentIds).size !== claim.studentIds.length) {
          throw new Error('Review roster is invalid.');
        }
      } else if (claim.kind === 'fact') {
        if (!claim.subjectId.trim() || !claim.fact.trim() || !claim.value.trim()) {
          throw new Error('Review fact is invalid.');
        }
      } else {
        throw new Error('Review claim kind is invalid.');
      }
    }
  }
  const universeIds = new Set<string>();
  for (const universe of universes) {
    assertCoverageInterval(universe.fromMillis, universe.untilMillis);
    if (!universe.id.trim() || universeIds.has(universe.id) || !universe.familyId.trim()
      || !universe.universe.trim() || !isMonthPeriod(universe.period)
      || universe.exclusions.some((exclusion) => !exclusion.trim())
      || universe.studentIds.some((id) => !id.trim())
      || new Set(universe.studentIds).size !== universe.studentIds.length) {
      throw new Error('Accredited student universe is invalid or duplicated.');
    }
    if (typeof universe.verifiedBy !== 'string' || !universe.verifiedBy.trim()
      || !Number.isSafeInteger(universe.verifiedAtMillis)
      || typeof universe.scopeDescription !== 'string' || !universe.scopeDescription.trim()
      || typeof universe.verificationMethod !== 'string' || !universe.verificationMethod.trim()
      || !Array.isArray(universe.evidenceRefs) || universe.evidenceRefs.length === 0
      || universe.evidenceRefs.some((ref) => typeof ref !== 'string' || !ref.trim())) {
      return { kind: 'issue', reason: 'incomplete_history' };
    }
    universeIds.add(universe.id);
  }
  const used = new Set<string>();
  const usedUniverses = new Set<string>();
  let rosterStudents: Set<string> | undefined;
  const allClaims = reviews.flatMap((review) => review.claims.map((claim) => ({ claim, reviewId: review.id })));
  for (const requirement of requirements) {
    assertCoverageInterval(requirement.fromMillis, requirement.untilMillis);
    if (requirement.fromMillis < cutoff || requirement.untilMillis > periodEnd) {
      return { kind: 'issue', reason: 'incomplete_history' };
    }
    if (requirement.kind === 'roster' ? !requirement.universe.trim()
      : !requirement.subjectId.trim() || !requirement.fact.trim()) {
      throw new Error('Review coverage requirement is invalid.');
    }
    const claims = allClaims.filter(({ claim }) => sameCoverageSubject(claim, requirement)
      && claim.fromMillis < requirement.untilMillis && claim.untilMillis > requirement.fromMillis);
    for (let i = 0; i < claims.length; i += 1) {
      const left = claims[i].claim;
      for (let j = i + 1; j < claims.length; j += 1) {
        const right = claims[j].claim;
        if (left.fromMillis >= right.untilMillis || right.fromMillis >= left.untilMillis) continue;
        if (left.kind === 'fact' && right.kind === 'fact' && left.value !== right.value) {
          return { kind: 'issue', reason: 'contradictory_history' };
        }
        if (left.kind === 'roster' && right.kind === 'roster') {
          const leftIds = new Set(left.studentIds);
          const rightIds = new Set(right.studentIds);
          if ((left.complete && right.studentIds.some((id) => !leftIds.has(id)))
            || (right.complete && left.studentIds.some((id) => !rightIds.has(id)))) {
            return { kind: 'issue', reason: 'contradictory_history' };
          }
        }
      }
    }
    let cursor = requirement.fromMillis;
    const applicable = claims.filter(({ claim }) => claim.exclusions.length === 0
      && (claim.kind !== 'roster' || claim.complete))
      .sort((left, right) => left.claim.fromMillis - right.claim.fromMillis);
    for (const { claim, reviewId } of applicable) {
      if (claim.fromMillis > cursor) break;
      if (claim.untilMillis > cursor) {
        cursor = claim.untilMillis;
        used.add(reviewId);
      }
      if (cursor >= requirement.untilMillis) break;
    }
    if (cursor < requirement.untilMillis) return { kind: 'issue', reason: 'incomplete_history' };
    if (requirement.kind === 'roster') {
      const rosterClaims = applicable.filter((entry) => entry.claim.kind === 'roster');
      const accreditation = universes.filter((item) => item.familyId === familyId
        && item.universe === requirement.universe && item.period === period
        && item.exclusions.length === 0
        && item.fromMillis < requirement.untilMillis && item.untilMillis > requirement.fromMillis)
        .sort((a, b) => a.fromMillis - b.fromMillis);
      let verifiedThrough = requirement.fromMillis;
      for (const item of accreditation) {
        if (item.fromMillis > verifiedThrough) break;
        if (!hasTrustedHistoricalEvidence(item, reviews)) {
          return { kind: 'issue', reason: 'incomplete_history' };
        }
        const from = Math.max(item.fromMillis, requirement.fromMillis);
        const until = Math.min(item.untilMillis, requirement.untilMillis);
        for (const { claim } of rosterClaims) {
          if (claim.kind !== 'roster' || claim.fromMillis >= until || claim.untilMillis <= from) continue;
          if (claim.evidenceRefs.some((ref) => item.evidenceRefs.includes(ref))) {
            return { kind: 'issue', reason: 'incomplete_history' };
          }
          const declared = new Set(claim.studentIds);
          if (declared.size !== item.studentIds.length || item.studentIds.some((id) => !declared.has(id))) {
            return { kind: 'issue', reason: 'contradictory_history' };
          }
        }
        const students = new Set(item.studentIds);
        if (rosterStudents && (students.size !== rosterStudents.size
          || [...students].some((id) => !rosterStudents?.has(id)))) {
          return { kind: 'issue', reason: 'contradictory_history' };
        }
        rosterStudents = students;
        if (item.untilMillis > verifiedThrough) {
          verifiedThrough = item.untilMillis;
          usedUniverses.add(item.id);
        }
      }
      if (verifiedThrough < requirement.untilMillis) return { kind: 'issue', reason: 'incomplete_history' };
    }
  }
  if (!rosterStudents) return { kind: 'issue', reason: 'incomplete_history' };
  const membershipClaims = allClaims.filter(({ claim }) => claim.kind === 'fact'
    && claim.fact === 'membership' && claim.fromMillis < periodEnd && claim.untilMillis > cutoff);
  for (let i = 0; i < membershipClaims.length; i += 1) {
    const left = membershipClaims[i].claim;
    if (left.kind !== 'fact') continue;
    for (let j = i + 1; j < membershipClaims.length; j += 1) {
      const right = membershipClaims[j].claim;
      if (right.kind === 'fact' && left.subjectId === right.subjectId && left.value !== right.value
        && left.fromMillis < right.untilMillis && right.fromMillis < left.untilMillis) {
        return { kind: 'issue', reason: 'contradictory_history' };
      }
    }
  }
  const membership = allClaims.filter(({ claim }) => claim.kind === 'fact'
    && claim.fact === 'membership' && claim.fromMillis <= cutoff && cutoff < claim.untilMillis);
  const values = new Map<string, string>();
  for (const { claim, reviewId } of membership) {
    if (claim.kind !== 'fact') continue;
    if (claim.exclusions.length > 0) return { kind: 'issue', reason: 'incomplete_history' };
    const previous = values.get(claim.subjectId);
    if (previous !== undefined && previous !== claim.value) {
      return { kind: 'issue', reason: 'contradictory_history' };
    }
    values.set(claim.subjectId, claim.value);
    used.add(reviewId);
  }
  for (const [studentId, responsibleFamily] of values) {
    if ((responsibleFamily === familyId) !== rosterStudents.has(studentId)) {
      return { kind: 'issue', reason: 'contradictory_history' };
    }
  }
  if ([...rosterStudents].some((studentId) => !values.has(studentId))) {
    return { kind: 'issue', reason: 'incomplete_history' };
  }
  return {
    kind: 'covered', reviewIds: [...used].sort(), universeIds: [...usedUniverses].sort(),
    studentIds: [...rosterStudents].sort(),
  };
}

export type FamilyPeriodResult =
  | { kind: 'charge'; familyId: string; period: string; chargeId: string; amountCents: number }
  | { kind: 'full_waiver'; familyId: string; period: string; subtotalCents: number;
    waiverVersionId: string; responsibleId: string; reason: string }
  | { kind: 'skip'; familyId: string; period: string; reason: string };

export type FamilyPeriodIssue = { kind: 'issue'; familyId: string; period: string; reason: string };

export function assertFamilyPeriodResult(result: FamilyPeriodResult | FamilyPeriodIssue): void {
  if (!result.familyId.trim() || !isMonthPeriod(result.period)) {
    throw new Error('Family period result has an invalid family or period.');
  }
  assertOrdinaryDebtPeriod(result.period);
  switch (result.kind) {
    case 'charge':
      // The outcome and charge are distinct documents using the same family-period key.
      if (result.chargeId !== monthlyChargeId(result.familyId, result.period)
        || !Number.isSafeInteger(result.amountCents) || result.amountCents <= 0) {
        throw new Error('Charge result must include a positive safe amount and the deterministic charge id.');
      }
      return;
    case 'full_waiver':
      if (!result.reason.trim() || !result.waiverVersionId.trim() || !result.responsibleId.trim()
        || !Number.isSafeInteger(result.subtotalCents) || result.subtotalCents <= 0) {
        throw new Error('Full waiver result is invalid.');
      }
      return;
    case 'skip':
    case 'issue':
      if (!result.reason.trim()) throw new Error('A skip or issue requires a reason.');
      return;
    default:
      throw new Error('Family period result kind is invalid.');
  }
}

export interface StudentPeriodAssignment {
  studentId: string;
  familyId: string;
  period: string;
  outcomeId: string;
  kind: FamilyPeriodResult['kind'];
  studentDecision: 'included' | 'not_billable';
  reasonCode?: string;
  evidenceRefs: readonly string[];
}

export type ExpectedStudentPeriodAssignment = Pick<StudentPeriodAssignment,
  'studentId' | 'familyId' | 'period' | 'outcomeId' | 'kind' | 'studentDecision' | 'reasonCode'>;

export interface StudentPeriodHistory {
  studentId: string;
  enrollmentDateMillis: number;
  withdrawalDateMillis?: number;
  historyFromMillis: number;
  historyThroughMillis: number;
  memberships: readonly HistoricalMembership[];
  evidenceRefs: readonly string[];
}

export interface AssignmentEvidence {
  reviews: readonly FamilyReview[];
  requirements: readonly ReviewCoverageRequirement[];
  universes: readonly AccreditedStudentUniverse[];
  students: readonly StudentPeriodHistory[];
  familyHistory?: {
    familyId: string;
    createdAtMillis: number;
    historyFromMillis: number;
    historyThroughMillis: number;
    events: readonly HistoricalFamilyStatus[];
    evidenceRefs: readonly string[];
  };
}

export function resolveExpectedStudentPeriodAssignments(
  outcome: FamilyPeriodResult,
  evidence: AssignmentEvidence,
): { kind: 'resolved'; assignments: ExpectedStudentPeriodAssignment[] }
  | { kind: 'issue'; reason: 'incomplete_history' | 'contradictory_history' | 'incompatible_decision' } {
  assertFamilyPeriodResult(outcome);
  const family = evidence.familyHistory;
  if (!family || family.familyId !== outcome.familyId || !family.evidenceRefs?.length
    || family.evidenceRefs.some((ref) => !ref.trim())) {
    return { kind: 'issue', reason: 'incomplete_history' };
  }
  const familyDecision = resolveHistoricalFamilyEligibility(
    outcome.period, family.createdAtMillis, family.historyFromMillis,
    family.historyThroughMillis, family.events,
  );
  if (familyDecision.kind === 'issue') return familyDecision;
  if (outcome.kind !== 'skip' && familyDecision.kind !== 'eligible') {
    return { kind: 'issue', reason: 'incompatible_decision' };
  }
  const start = periodStartMillis(outcome.period);
  const end = periodStartMillis(nextMonthPeriod(outcome.period));
  if (!evidence.requirements.some((requirement) => requirement.kind === 'roster'
    && requirement.fromMillis === start && requirement.untilMillis === end)) {
    return { kind: 'issue', reason: 'incomplete_history' };
  }
  const coverage = resolveReviewCoverage(
    outcome.familyId, evidence.reviews, evidence.requirements, outcome.period, evidence.universes,
  );
  if (coverage.kind === 'issue') return coverage;
  const byStudent = new Map<string, StudentPeriodHistory>();
  for (const student of evidence.students) {
    if (!student.studentId.trim() || byStudent.has(student.studentId)
      || student.evidenceRefs.length === 0 || student.evidenceRefs.some((ref) => !ref.trim())) {
      throw new Error('Student period history is invalid or duplicated.');
    }
    byStudent.set(student.studentId, student);
    if (!Number.isFinite(student.historyFromMillis) || !Number.isFinite(student.historyThroughMillis)
      || student.historyFromMillis > start || student.historyThroughMillis < start) {
      return { kind: 'issue', reason: 'incomplete_history' };
    }
    assertChronologicalEvents(student.memberships);
    if (student.memberships.some((item) => !item.familyId.trim())) {
      throw new Error('Membership family is invalid.');
    }
    const membership = student.memberships.filter((item) => item.effectiveAtMillis <= start).at(-1);
    if (!membership) return { kind: 'issue', reason: 'incomplete_history' };
    if ((membership.familyId === outcome.familyId) !== coverage.studentIds.includes(student.studentId)) {
      return { kind: 'issue', reason: 'contradictory_history' };
    }
  }
  const expected: ExpectedStudentPeriodAssignment[] = [];
  for (const studentId of coverage.studentIds) {
    const student = byStudent.get(studentId);
    if (!student || student.historyFromMillis > start || student.historyThroughMillis < start) {
      return { kind: 'issue', reason: 'incomplete_history' };
    }
    const membership = student.memberships.filter((item) => item.effectiveAtMillis <= start).at(-1);
    if (!membership) return { kind: 'issue', reason: 'incomplete_history' };
    if (membership.familyId !== outcome.familyId) return { kind: 'issue', reason: 'contradictory_history' };
    const eligibility = resolveHistoricalStudentEligibility(
      outcome.period, outcome.familyId, student.enrollmentDateMillis, student.withdrawalDateMillis,
      student.historyFromMillis, student.historyThroughMillis, student.memberships,
    );
    if (eligibility.kind === 'issue') return eligibility;
    if (eligibility.kind === 'skip' && eligibility.reason === 'other_family') {
      return { kind: 'issue', reason: 'contradictory_history' };
    }
    let decision = eligibility;
    if (outcome.kind === 'skip' && eligibility.kind === 'eligible') {
      if (familyDecision.kind === 'eligible') return { kind: 'issue', reason: 'incompatible_decision' };
      decision = familyDecision;
    }
    expected.push({
      studentId,
      familyId: outcome.familyId,
      period: outcome.period,
      outcomeId: monthlyChargeId(outcome.familyId, outcome.period),
      kind: outcome.kind,
      studentDecision: decision.kind === 'eligible' ? 'included' : 'not_billable',
      ...(decision.kind === 'skip' ? { reasonCode: decision.reason } : {}),
    });
  }
  if (outcome.kind !== 'skip' && !expected.some((item) => item.studentDecision === 'included')) {
    return { kind: 'issue', reason: 'incompatible_decision' };
  }
  return { kind: 'resolved', assignments: expected };
}

export function assertStudentPeriodAssignments(
  assignments: readonly StudentPeriodAssignment[],
  outcomes: readonly FamilyPeriodResult[],
  evidence: readonly AssignmentEvidence[],
): { kind: 'valid' } | { kind: 'issue'; reason: 'incomplete_history' | 'contradictory_history' | 'incompatible_decision' } {
  if (outcomes.length === 0 || evidence.length !== outcomes.length) {
    return { kind: 'issue', reason: 'incomplete_history' };
  }
  const outcomesById = new Map<string, FamilyPeriodResult>();
  for (const outcome of outcomes) {
    assertFamilyPeriodResult(outcome);
    if (outcome.kind !== 'charge' && outcome.kind !== 'full_waiver' && outcome.kind !== 'skip') {
      throw new Error('Student period assignment requires a definitive outcome.');
    }
    const id = monthlyChargeId(outcome.familyId, outcome.period);
    if (outcomesById.has(id)) throw new Error('Duplicate family period outcome.');
    outcomesById.set(id, outcome);
  }
  const expectedByStudentPeriod = new Map<string, ExpectedStudentPeriodAssignment>();
  const expected: ExpectedStudentPeriodAssignment[] = [];
  for (let index = 0; index < outcomes.length; index += 1) {
    const resolution = resolveExpectedStudentPeriodAssignments(outcomes[index], evidence[index]);
    if (resolution.kind === 'issue') return resolution;
    expected.push(...resolution.assignments);
  }
  for (const item of expected) {
    const key = JSON.stringify([item.studentId, item.period]);
    if (!item.studentId.trim() || !item.familyId.trim() || !isMonthPeriod(item.period)
      || expectedByStudentPeriod.has(key)) {
      throw new Error('Expected student period assignment is invalid or duplicated.');
    }
    const outcome = outcomesById.get(item.outcomeId);
    if (!outcome || outcome.familyId !== item.familyId || outcome.period !== item.period
      || outcome.kind !== item.kind
      || (item.studentDecision === 'not_billable' && !item.reasonCode?.trim())
      || (item.kind === 'skip' && item.studentDecision !== 'not_billable')) {
      throw new Error('Expected student period assignment is incompatible with its outcome.');
    }
    expectedByStudentPeriod.set(key, item);
  }
  const assigned = new Set<string>();
  for (const assignment of assignments) {
    if (!assignment.studentId.trim() || !assignment.familyId.trim() || !isMonthPeriod(assignment.period)
      || !assignment.outcomeId.trim() || assignment.evidenceRefs.length === 0
      || assignment.evidenceRefs.some((ref) => !ref.trim())) {
      throw new Error('Student period assignment is invalid.');
    }
    const key = JSON.stringify([assignment.studentId, assignment.period]);
    if (assigned.has(key)) throw new Error('Student period assignment is duplicated or incompatible.');
    assigned.add(key);
    const expectedAssignment = expectedByStudentPeriod.get(key);
    if (!expectedAssignment) throw new Error('Unexpected student period assignment.');
    if (assignment.familyId !== expectedAssignment.familyId
      || assignment.outcomeId !== expectedAssignment.outcomeId
      || assignment.kind !== expectedAssignment.kind
      || assignment.studentDecision !== expectedAssignment.studentDecision
      || assignment.reasonCode !== expectedAssignment.reasonCode) {
      throw new Error('Student period assignment is incompatible with the expected decision.');
    }
    const outcome = outcomesById.get(assignment.outcomeId);
    if (!outcome || outcome.familyId !== assignment.familyId || outcome.period !== assignment.period
      || outcome.kind !== assignment.kind
      || (assignment.studentDecision === 'not_billable' && !assignment.reasonCode?.trim())
      || (assignment.kind === 'skip' && assignment.studentDecision !== 'not_billable')) {
      throw new Error('Student period assignment is incompatible with its outcome.');
    }
  }
  if (assigned.size !== expectedByStudentPeriod.size) {
    throw new Error('Expected student period assignment is missing.');
  }
  return { kind: 'valid' };
}

export function findPendingFamilyPeriods(
  firstPeriod: string,
  targetPeriod: string,
  results: readonly (FamilyPeriodResult | FamilyPeriodIssue)[],
): string[] {
  assertOrdinaryDebtPeriod(firstPeriod);
  assertOrdinaryDebtPeriod(targetPeriod);
  if (targetPeriod < firstPeriod) throw new Error('Target period precedes continuity start.');
  const resolved = new Set<string>();
  const seen = new Set<string>();
  let familyId: string | undefined;
  for (const result of results) {
    assertFamilyPeriodResult(result);
    if (familyId !== undefined && familyId !== result.familyId) {
      throw new Error('Continuity results must belong to one family.');
    }
    familyId = result.familyId;
    if (seen.has(result.period)) throw new Error('Duplicate family period result.');
    seen.add(result.period);
    if (result.kind !== 'issue') resolved.add(result.period);
  }
  const pending: string[] = [];
  let scanned = 0;
  for (let period = firstPeriod; period < targetPeriod; period = nextMonthPeriod(period)) {
    scanned += 1;
    if (scanned > 1200) throw new Error('Continuity range exceeds the supported range.');
    if (!resolved.has(period)) pending.push(period);
  }
  return pending;
}
