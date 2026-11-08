import { defineString } from 'firebase-functions/params';

export const treasuryStartPeriod = defineString('TREASURY_START_PERIOD', {
  default: '2027-03',
});
