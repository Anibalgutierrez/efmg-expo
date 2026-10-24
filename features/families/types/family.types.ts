import type { Timestamp } from 'firebase/firestore';

export type FamilyStatus = 'active' | 'archived';

export interface Family {
  id: string;
  status: FamilyStatus;
  createdAt: Timestamp;
  updatedAt: Timestamp;
  createdBy: string;
}
