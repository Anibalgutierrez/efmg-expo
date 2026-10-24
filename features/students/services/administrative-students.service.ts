import {
  Timestamp,
  collection,
  deleteField,
  doc,
  getDoc,
  getDocs,
  query,
  serverTimestamp,
  setDoc,
  updateDoc,
  where,
} from 'firebase/firestore';

import {
  auth,
  db,
} from '../../../firebase/config';

import {
  categories,
} from '../../categories/data';

import {
  allPlayers,
} from '../../categories/data';

import type {
  AdministrativeStudent,
  AdministrativeStudentStatus,
} from '../types/administrative-student.types';

const STUDENTS_COLLECTION = 'administrativeStudents';
const FAMILIES_COLLECTION = 'families';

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
  familyId?: string;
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

function assertStatus(status: AdministrativeStudentStatus): void {
  if (!['active', 'withdrawn', 'archived'].includes(status)) {
    throw new Error('Invalid administrative student status.');
  }
}

function assertCategoryExists(categoryId: string): void {
  assertNonEmptyString(categoryId, 'categoryId', 100);
  if (!categories.some((category) => category.id === categoryId)) {
    throw new Error(`Category ${categoryId} does not exist in the local category data.`);
  }
}

function assertTimestamp(value: Timestamp, field: string): void {
  if (!(value instanceof Timestamp)) {
    throw new Error(`${field} must be a Firestore Timestamp.`);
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
    && (student.sportsPlayerId === undefined || typeof student.sportsPlayerId === 'string')
    && student.createdAt instanceof Timestamp
    && student.updatedAt instanceof Timestamp
    && typeof student.createdBy === 'string';
}

async function assertActiveFamily(familyId: string): Promise<void> {
  assertNonEmptyString(familyId, 'familyId', 140);
  const familySnapshot = await getDoc(doc(db, FAMILIES_COLLECTION, familyId));
  if (!familySnapshot.exists()) {
    throw new Error(`Family ${familyId} does not exist or is not readable.`);
  }
  if (familySnapshot.data().status !== 'active') {
    throw new Error(`Family ${familyId} is not active.`);
  }
}

async function assertExistingSportsPlayer(
  sportsPlayerId: string,
  excludingStudentId?: string,
): Promise<void> {
  assertNonEmptyString(sportsPlayerId, 'sportsPlayerId', 160);
  if (!allPlayers.some((player) => player.id === sportsPlayerId)) {
    throw new Error(`Sports player ${sportsPlayerId} does not exist in the local player data.`);
  }

  const linkedStudents = await getDocs(query(
    collection(db, STUDENTS_COLLECTION),
    where('sportsPlayerId', '==', sportsPlayerId),
  ));
  const duplicateLink = linkedStudents.docs.find(
    (studentSnapshot) => studentSnapshot.id !== excludingStudentId,
  );
  if (duplicateLink) {
    throw new Error(`Sports player ${sportsPlayerId} is already linked to an administrative student.`);
  }
}

export async function createAdministrativeStudent(
  input: CreateAdministrativeStudentInput,
): Promise<string> {
  const createdBy = requireAuthenticatedUserId();
  assertNonEmptyString(input.firstName, 'firstName', 100);
  assertNonEmptyString(input.lastName, 'lastName', 100);
  assertCategoryExists(input.categoryId);
  assertStatus(input.status);
  assertTimestamp(input.enrollmentDate, 'enrollmentDate');
  if (input.withdrawalDate) {
    assertTimestamp(input.withdrawalDate, 'withdrawalDate');
  }

  await assertActiveFamily(input.familyId);
  if (input.sportsPlayerId !== undefined) {
    await assertExistingSportsPlayer(input.sportsPlayerId);
  }

  const studentRef = doc(collection(db, STUDENTS_COLLECTION));
  await setDoc(studentRef, {
    id: studentRef.id,
    familyId: input.familyId,
    firstName: input.firstName.trim(),
    lastName: input.lastName.trim(),
    categoryId: input.categoryId,
    status: input.status,
    enrollmentDate: input.enrollmentDate,
    ...(input.withdrawalDate ? { withdrawalDate: input.withdrawalDate } : {}),
    ...(input.sportsPlayerId ? { sportsPlayerId: input.sportsPlayerId } : {}),
    createdAt: serverTimestamp(),
    updatedAt: serverTimestamp(),
    createdBy,
  });

  return studentRef.id;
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
  studentId: string,
  input: UpdateAdministrativeStudentInput,
): Promise<void> {
  requireAuthenticatedUserId();
  const studentRef = doc(db, STUDENTS_COLLECTION, studentId);
  const currentSnapshot = await getDoc(studentRef);
  if (!currentSnapshot.exists()) {
    throw new Error(`Administrative student ${studentId} does not exist or is not readable.`);
  }

  const updates: Record<string, unknown> = {};

  if (input.familyId !== undefined) {
    await assertActiveFamily(input.familyId);
    updates.familyId = input.familyId;
  }
  if (input.firstName !== undefined) {
    assertNonEmptyString(input.firstName, 'firstName', 100);
    updates.firstName = input.firstName.trim();
  }
  if (input.lastName !== undefined) {
    assertNonEmptyString(input.lastName, 'lastName', 100);
    updates.lastName = input.lastName.trim();
  }
  if (input.categoryId !== undefined) {
    assertCategoryExists(input.categoryId);
    updates.categoryId = input.categoryId;
  }
  if (input.status !== undefined) {
    assertStatus(input.status);
    updates.status = input.status;
  }
  if (input.enrollmentDate !== undefined) {
    assertTimestamp(input.enrollmentDate, 'enrollmentDate');
    updates.enrollmentDate = input.enrollmentDate;
  }
  if (input.withdrawalDate !== undefined) {
    if (input.withdrawalDate === null) {
      updates.withdrawalDate = deleteField();
    } else {
      assertTimestamp(input.withdrawalDate, 'withdrawalDate');
      updates.withdrawalDate = input.withdrawalDate;
    }
  }
  if (input.sportsPlayerId !== undefined) {
    if (input.sportsPlayerId === null) {
      updates.sportsPlayerId = deleteField();
    } else {
      await assertExistingSportsPlayer(input.sportsPlayerId, studentId);
      updates.sportsPlayerId = input.sportsPlayerId;
    }
  }

  updates.updatedAt = serverTimestamp();
  await updateDoc(studentRef, updates);
}
