import type { Timestamp } from 'firebase/firestore';

export type GuardianStatus = 'active' | 'inactive' | 'disabled';

export interface Guardian {
  id: string;
  status: GuardianStatus;
  // Optional only while legacy UID-keyed documents are upgraded administratively.
  firstName?: string;
  lastName?: string;
  phone?: string;
  email?: string;
  createdAt: Timestamp;
  updatedAt: Timestamp;
  createdBy: string;
}
