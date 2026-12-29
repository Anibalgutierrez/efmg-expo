import { initializeApp } from 'firebase-admin/app';

initializeApp();

export { notifyPostLikeCreated } from './notifications/likes';
export { notifyFollowCreated } from './notifications/follows';
export { updateFamilyGuardianLink } from './families/guardian-links';
export {
  createGuardianProfile,
  createFamilyGuardianLink,
  updateGuardianProfile,
  listMyFamilyIds,
} from './families/guardian-admin';
export { createFamily } from './families/create-family';
export { createAdministrativeStudent } from './families/create-administrative-student';
export {
  createFamilyCharge,
  recordManualPayment,
  reverseManualPayment,
  setFamilyPrimaryPayer,
  updateFamilyStatus,
} from './treasury/ledger';
export { setFamilyDiscount, setStudentMonthlyFee } from './treasury/fee-schedules';
export { generateMonthlyFamilyCharges } from './treasury/monthly-charges';

export {
  setUserAccess,
  resolveMyAccess,
} from './access/access-admin';

export {
  startGuardianAccountLink,
  startManualGuardianAccountLink,
  startGuardianAccountChange,
  acceptGuardianAccountLinkOperation,
  cancelGuardianAccountLinkOperation,
  revokeGuardianAccount,
  getGuardianAccountLinkOperation,
  getGuardianAccountLinkState,
} from './families/guardian-account-links';
