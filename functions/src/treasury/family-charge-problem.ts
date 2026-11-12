
import { isValidFeePeriod } from './fee-schedule-domain';

export type FamilyChargeProblemStatus = 'open' | 'resolved';

export interface FamilyChargeProblemStudent {
  readonly studentId: string;
  readonly reason: string;
  readonly detectedAt: string;
}

export interface FamilyChargeProblemResolution {
  readonly resolvedBy: string;
  readonly resolvedAt: string;
}

export interface FamilyChargeProblem {
  readonly id: string;
  readonly familyId: string;
  readonly period: string;
  readonly students: readonly FamilyChargeProblemStudent[];
  readonly status: FamilyChargeProblemStatus;
  readonly createdAt: string;
  readonly createdBy: string;
  readonly resolvedAt?: string;
  readonly resolvedBy?: string;
  readonly resolutionHistory?: readonly FamilyChargeProblemResolution[];
}

function assertValidDate(value: string, field: string): void {
  if (typeof value !== 'string' || !value.trim() || !Number.isFinite(Date.parse(value))) {
    throw new Error(`${field} must be a valid date.`);
  }
}

function assertStudentIssue(student: FamilyChargeProblemStudent): void {
  if (!student || typeof student.studentId !== 'string' || !student.studentId.trim()) {
    throw new Error('A student id is required.');
  }
  if (typeof student.reason !== 'string' || !student.reason.trim()) {
    throw new Error('A reason is required.');
  }
  assertValidDate(student.detectedAt, 'Detection date');
}

export function familyChargeProblemId(familyId: string, period: string): string {
  if (!familyId.trim() || !isValidFeePeriod(period)) {
    throw new Error('A valid family id and period are required.');
  }
  return `${familyId}_${period}`;
}

export function assertFamilyChargeProblem(problem: FamilyChargeProblem): void {
  if (!problem || typeof problem.familyId !== 'string' || !problem.familyId.trim()
    || !isValidFeePeriod(problem.period)) {
    throw new Error('A family charge problem must have a valid family id and period.');
  }

  if (problem.id !== familyChargeProblemId(problem.familyId, problem.period)) {
    throw new Error('A family charge problem must have its deterministic id.');
  }

  if (!Array.isArray(problem.students) || problem.students.length === 0) {
    throw new Error('A family charge problem must list at least one student.');
  }

  for (const student of problem.students) {
    assertStudentIssue(student);
  }

  if (typeof problem.createdBy !== 'string' || !problem.createdBy.trim()) {
    throw new Error('A creator id is required.');
  }
  assertValidDate(problem.createdAt, 'Creation date');

  if (problem.status !== 'open' && problem.status !== 'resolved') {
    throw new Error('A family charge problem status must be open or resolved.');
  }

  if (problem.status === 'resolved') {
    if (typeof problem.resolvedBy !== 'string' || !problem.resolvedBy.trim()) {
      throw new Error('A resolved problem must have a resolver id.');
    }
    assertValidDate(problem.resolvedAt ?? '', 'Resolution date');
  } else if (problem.resolvedBy !== undefined || problem.resolvedAt !== undefined) {
    throw new Error('An open problem cannot contain current resolution metadata.');
  }

  if (problem.resolutionHistory !== undefined) {
    if (!Array.isArray(problem.resolutionHistory)) {
      throw new Error('Resolution history must be an array.');
    }
    for (const resolution of problem.resolutionHistory) {
      if (!resolution || typeof resolution.resolvedBy !== 'string' || !resolution.resolvedBy.trim()) {
        throw new Error('Resolution history contains an invalid resolver.');
      }
      assertValidDate(resolution.resolvedAt, 'Historical resolution date');
    }
  }
}

export function buildFamilyChargeProblem(
  familyId: string,
  period: string,
  students: readonly FamilyChargeProblemStudent[],
  createdBy: string,
  createdAt: string,
): FamilyChargeProblem {
  if (!familyId.trim() || !isValidFeePeriod(period)) {
    throw new Error('A valid family id and period are required.');
  }
  if (!Array.isArray(students) || students.length === 0) {
    throw new Error('At least one student is required.');
  }
  if (!createdBy.trim()) {
    throw new Error('A creator id is required.');
  }

  assertValidDate(createdAt, 'Creation date');

  const seen = new Set<string>();
  for (const student of students) {
    assertStudentIssue(student);
    if (seen.has(student.studentId)) {
      throw new Error('A student cannot be duplicated in the initial problem.');
    }
    seen.add(student.studentId);
  }

  const problem: FamilyChargeProblem = {
    id: familyChargeProblemId(familyId, period),
    familyId,
    period,
    students,
    status: 'open',
    createdAt,
    createdBy,
    resolutionHistory: [],
  };

  assertFamilyChargeProblem(problem);
  return problem;
}

export function resolveFamilyChargeProblem(
  problem: FamilyChargeProblem,
  resolvedBy: string,
  resolvedAt: string,
): FamilyChargeProblem {
  assertFamilyChargeProblem(problem);

  if (problem.status === 'resolved') {
    throw new Error('A resolved problem cannot be resolved again.');
  }
  if (!resolvedBy.trim()) {
    throw new Error('A resolver id is required.');
  }
  assertValidDate(resolvedAt, 'Resolution date');

  const resolved: FamilyChargeProblem = {
    ...problem,
    status: 'resolved',
    resolvedBy,
    resolvedAt,
  };

  assertFamilyChargeProblem(resolved);
  return resolved;
}

export function addStudentToProblem(
  problem: FamilyChargeProblem,
  studentId: string,
  reason: string,
  detectedAt: string,
): FamilyChargeProblem {
  assertFamilyChargeProblem(problem);

  if (!studentId.trim()) {
    throw new Error('A student id is required.');
  }
  if (!reason.trim()) {
    throw new Error('A reason is required.');
  }
  assertValidDate(detectedAt, 'Detection date');

  // Repeated detection of the same open issue is idempotent.
  if (problem.status === 'open' && problem.students.some(
    (student) => student.studentId === studentId && student.reason === reason,
  )) {
    return problem;
  }

  const history = [...(problem.resolutionHistory ?? [])];

  // Preserve the previous resolution before reopening the family-period problem.
  if (problem.status === 'resolved') {
    history.push({
      resolvedBy: problem.resolvedBy!,
      resolvedAt: problem.resolvedAt!,
    });
  }

  const { resolvedBy: _resolvedBy, resolvedAt: _resolvedAt, ...base } = problem;

  const updated: FamilyChargeProblem = {
    ...base,
    students: [
      ...problem.students,
      { studentId, reason, detectedAt },
    ],
    status: 'open',
    resolutionHistory: history,
  };

  assertFamilyChargeProblem(updated);
  return updated;
}

export function isProblemOpen(problem: FamilyChargeProblem): boolean {
  return problem.status === 'open';
}

export function isProblemResolved(problem: FamilyChargeProblem): boolean {
  return problem.status === 'resolved';
}

export function problemStudentIds(problem: FamilyChargeProblem): readonly string[] {
  return [...new Set(problem.students.map((student) => student.studentId))];
}
