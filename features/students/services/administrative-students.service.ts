import {
  Timestamp,
  collection,
  doc,
  getDoc,
  getDocs,
  query,
  where,
} from 'firebase/firestore';

import {
  auth,
  db,
} from '../../../firebase/config';

import type {
  AdministrativeStudent,
  AdministrativeStudentStatus,
} from '../types/administrative-student.types';
import { normalizeArgentinaCalendarDateMillis } from '../utils/administrative-student-lifecycle';

const STUDENTS_COLLECTION = 'administrativeStudents';
export const STUDENT_WRITE_BLOCKED_MESSAGE =
  'El alta y la modificación de alumnos están temporalmente bloqueadas: requieren el nuevo mecanismo administrativo.';

export type CreateAdministrativeStudentInput = {
  familyId: string;
  firstName: string;
  lastName: string;
  categoryId: string;
  status: AdministrativeStudentStatus;
  enrollmentDate: Timestamp;
  withdrawalDate?: Timestamp;
  sportsPlayerId?: string;
};

export type UpdateAdministrativeStudentInput = {
  firstName?: string;
  lastName?: string;
  categoryId?: string;
  status?: AdministrativeStudentStatus;
  enrollmentDate?: Timestamp;
  withdrawalDate?: Timestamp | null;
  sportsPlayerId?: string | null;
};

function requireAuthenticatedUserId(): string {
  const userId = auth.currentUser?.uid;
  if (!userId) {
    throw new Error('An authenticated user is required to manage students.');
  }
  return userId;
}

function assertNonEmptyString(value: string, field: string, maxLength: number): void {
  if (typeof value !== 'string' || value.trim().length === 0 || value.length > maxLength) {
    throw new Error(`${field} must be a non-empty string of at most ${maxLength} characters.`);
  }
}

function isAdministrativeStudent(
  data: unknown,
  studentId: string,
): data is AdministrativeStudent {
  if (!data || typeof data !== 'object') {
    return false;
  }

  const student = data as Record<string, unknown>;
  return student.id === studentId
    && typeof student.familyId === 'string'
    && typeof student.firstName === 'string'
    && typeof student.lastName === 'string'
    && typeof student.categoryId === 'string'
    && ['active', 'withdrawn', 'archived'].includes(String(student.status))
    && student.enrollmentDate instanceof Timestamp
    && (student.withdrawalDate === undefined || student.withdrawalDate instanceof Timestamp)
    && (
      student.status !== 'withdrawn'
      || student.withdrawalDate instanceof Timestamp
    )
    && (
      student.withdrawalDate === undefined
      || normalizeArgentinaCalendarDateMillis(student.withdrawalDate.toMillis())
        >= normalizeArgentinaCalendarDateMillis(student.enrollmentDate.toMillis())
    )
    && (student.sportsPlayerId === undefined || typeof student.sportsPlayerId === 'string')
    && student.createdAt instanceof Timestamp
    && student.updatedAt instanceof Timestamp
    && typeof student.createdBy === 'string';
}

export async function createAdministrativeStudent(
  _input: CreateAdministrativeStudentInput,
): Promise<string> {
  throw new Error(STUDENT_WRITE_BLOCKED_MESSAGE);
}

export async function getAdministrativeStudent(
  studentId: string,
): Promise<AdministrativeStudent | null> {
  requireAuthenticatedUserId();
  const snapshot = await getDoc(doc(db, STUDENTS_COLLECTION, studentId));

  if (!snapshot.exists()) {
    return null;
  }

  const data: unknown = snapshot.data();
  if (!isAdministrativeStudent(data, snapshot.id)) {
    throw new Error(`Administrative student ${snapshot.id} has an invalid document shape.`);
  }

  return data;
}

export async function listAdministrativeStudentsByFamily(
  familyId: string,
): Promise<AdministrativeStudent[]> {
  requireAuthenticatedUserId();
  assertNonEmptyString(familyId, 'familyId', 140);
  const studentsQuery = query(
    collection(db, STUDENTS_COLLECTION),
    where('familyId', '==', familyId),
  );
  const snapshot = await getDocs(studentsQuery);

  return snapshot.docs.map((studentSnapshot) => {
    const data: unknown = studentSnapshot.data();
    if (!isAdministrativeStudent(data, studentSnapshot.id)) {
      throw new Error(
        `Administrative student ${studentSnapshot.id} has an invalid document shape.`,
      );
    }
    return data;
  });
}

export async function updateAdministrativeStudent(
  _studentId: string,
  _input: UpdateAdministrativeStudentInput,
): Promise<void> {
  throw new Error(STUDENT_WRITE_BLOCKED_MESSAGE);
}
