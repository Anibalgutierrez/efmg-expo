import type { Timestamp } from 'firebase/firestore';
import type { FamilyStatus } from '../types/family.types';

export function assertFamilyStatusTransition(
  currentStatus: FamilyStatus,
  archivedAt: Timestamp | undefined,
  nextStatus: FamilyStatus,
): void {
  if (
    currentStatus === 'archived'
    && nextStatus === 'active'
    && archivedAt === undefined
  ) {
    throw new Error(
      'This archived family has no archivedAt date and cannot be reactivated automatically.',
    );
  }
}
