import type { Timestamp } from 'firebase/firestore';

export type FamilyGuardianLinkStatus = 'active' | 'revoked';

export interface FamilyGuardianLink {
  id: string;
  familyId: string;
  guardianId: string;
  relationship: string;
  status: FamilyGuardianLinkStatus;
  createdAt: Timestamp;
  createdBy: string;
}
