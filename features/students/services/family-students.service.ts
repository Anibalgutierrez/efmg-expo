import {
  Timestamp,
  collection,
  getDocs,
  query,
  where,
} from 'firebase/firestore';

import { auth, db } from '../../../firebase/config';
import type { AdministrativeStudent } from '../types/administrative-student.types';

const STUDENTS_COLLECTION = 'administrativeStudents';

function logFamilyAccessDiagnostic(
  operation: string,
  result: 'success' | 'error',
  code: string | null = null,
): void {
  console.info('[family-access-diagnostic]', { operation, result, code });
}

function getSafeFamilyAccessErrorCode(error: unknown): string {
  const code = error !== null && typeof error === 'object' && 'code' in error
    ? error.code
    : undefined;
  return typeof code === 'string'
    && /^[a-z][a-z0-9-]*(?:\/[a-z][a-z0-9-]*)?$/i.test(code)
    ? code
    : 'unknown';
}

function requireAuthenticatedUser(): void {
  if (!auth.currentUser?.uid) {
    throw new Error('An authenticated user is required to read family students.');
  }
}

function isFamilyStudent(
  value: unknown,
  studentId: string,
  familyId: string,
): value is AdministrativeStudent {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const student = value as Record<string, unknown>;
  return student.id === studentId
    && student.familyId === familyId
    && typeof student.firstName === 'string'
    && typeof student.lastName === 'string'
    && typeof student.categoryId === 'string'
    && ['active', 'withdrawn', 'archived'].includes(String(student.status))
    && student.enrollmentDate instanceof Timestamp
    && (student.withdrawalDate === undefined || student.withdrawalDate instanceof Timestamp)
    && (student.status !== 'withdrawn' || student.withdrawalDate instanceof Timestamp)
    && (student.sportsPlayerId === undefined || typeof student.sportsPlayerId === 'string')
    && student.createdAt instanceof Timestamp
    && student.updatedAt instanceof Timestamp
    && typeof student.createdBy === 'string';
}

/**
 * Reads students for one already-authorized family. Firestore Rules verify the
 * authenticated guardian's active family link and reject arbitrary family IDs.
 */
export async function listFamilyStudents(familyId: string): Promise<AdministrativeStudent[]> {
  requireAuthenticatedUser();
  if (
    typeof familyId !== 'string'
    || familyId.trim().length === 0
    || familyId.length > 140
    || familyId.includes('/')
  ) {
    throw new Error('familyId must be a valid document ID.');
  }

  const studentsQuery = query(
    collection(db, STUDENTS_COLLECTION),
    where('familyId', '==', familyId),
  );
  let snapshot;
  try {
    snapshot = await getDocs(studentsQuery);
    logFamilyAccessDiagnostic('queryFamilyStudents', 'success');
  } catch (error) {
    logFamilyAccessDiagnostic('queryFamilyStudents', 'error', getSafeFamilyAccessErrorCode(error));
    throw error;
  }

  return snapshot.docs.map((studentSnapshot) => {
    const data: unknown = studentSnapshot.data();
    if (!isFamilyStudent(data, studentSnapshot.id, familyId)) {
      throw new Error(`Student ${studentSnapshot.id} has an invalid family document shape.`);
    }
    return data;
  });
}
