import { initializeApp } from 'firebase-admin/app';

initializeApp();

export { notifyPostLikeCreated } from './notifications/likes';
export { notifyFollowCreated } from './notifications/follows';
export { updateFamilyGuardianLink } from './families/guardian-links';
export {
  createFamilyCharge,
  recordManualPayment,
  reverseManualPayment,
  setFamilyPrimaryPayer,
  updateFamilyStatus,
} from './treasury/ledger';
export { setFamilyDiscount, setStudentMonthlyFee } from './treasury/fee-schedules';
export { generateMonthlyFamilyCharges } from './treasury/monthly-charges';
