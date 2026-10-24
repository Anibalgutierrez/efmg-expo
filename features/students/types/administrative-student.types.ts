import type { Timestamp } from 'firebase/firestore';

export type AdministrativeStudentStatus = 'active' | 'withdrawn' | 'archived';

export interface AdministrativeStudent {
  id: string;
  familyId: string;
  firstName: string;
  lastName: string;
  categoryId: string;
  status: AdministrativeStudentStatus;
  enrollmentDate: Timestamp;
  withdrawalDate?: Timestamp;
  sportsPlayerId?: string;
  createdAt: Timestamp;
  updatedAt: Timestamp;
  createdBy: string;
}
