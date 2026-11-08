// Seeds fictitious Treasury data into the Firebase Emulator ONLY (demo-* projects).
// Requires GCLOUD_PROJECT=demo-*, FIRESTORE_EMULATOR_HOST=127.0.0.1:8080 and
// FIREBASE_AUTH_EMULATOR_HOST=127.0.0.1:9099. Uses no ADC or production credentials.
import { createRequire } from 'node:module';

const EXPECTED_FIRESTORE_HOST = '127.0.0.1:8080';
const EXPECTED_AUTH_HOST = '127.0.0.1:9099';

function abort(message) {
  console.error(`ABORTED: ${message}`);
  process.exit(1);
}

const projectId = process.env.GCLOUD_PROJECT ?? '';
if (!projectId.startsWith('demo-')) {
  abort('GCLOUD_PROJECT must be set to a demo-* project.');
}
if (process.env.FIRESTORE_EMULATOR_HOST !== EXPECTED_FIRESTORE_HOST) {
  abort(`FIRESTORE_EMULATOR_HOST must be exactly ${EXPECTED_FIRESTORE_HOST}.`);
}
if (process.env.FIREBASE_AUTH_EMULATOR_HOST !== EXPECTED_AUTH_HOST) {
  abort(`FIREBASE_AUTH_EMULATOR_HOST must be exactly ${EXPECTED_AUTH_HOST}.`);
}
if (process.env.GOOGLE_APPLICATION_CREDENTIALS) {
  abort('GOOGLE_APPLICATION_CREDENTIALS must not be set for emulator seeding.');
}

const require = createRequire(new URL('../../functions/package.json', import.meta.url));
const { getApps, initializeApp } = require('firebase-admin/app');
const { getAuth } = require('firebase-admin/auth');
const { Timestamp, getFirestore } = require('firebase-admin/firestore');
const {
  createFamilyChargeForPeriod,
  recordManualPaymentHandler,
  reverseManualPaymentHandler,
} = require('./lib/treasury/ledger.js');

if (getApps().length === 0) {
  initializeApp({ projectId });
}

const db = getFirestore();
const at = (iso) => Timestamp.fromDate(new Date(iso));
const BASE = '2026-01-01T03:00:00.000Z';
const ADMIN_UID = 'visual-admin';
const ADMIN_EMAIL = 'admin.visual@example.test';
const SCHEDULE_ID = 'visual-schedule';

const adminRequest = (data) => ({
  auth: { uid: ADMIN_UID, token: { admin: true } },
  data,
});

async function seedAdmin() {
  const auth = getAuth();
  try {
    await auth.getUser(ADMIN_UID);
  } catch {
    await auth.createUser({
      uid: ADMIN_UID,
      email: ADMIN_EMAIL,
      emailVerified: true,
      displayName: 'Admin Visual',
    });
  }
  await auth.setCustomUserClaims(ADMIN_UID, { admin: true });
  await db.collection('users').doc(ADMIN_UID).set({
    id: ADMIN_UID,
    name: 'Admin Visual',
    avatar: '',
    bio: '',
    followersCount: 0,
    followingCount: 0,
    postsCount: 0,
    role: 'admin',
  });
}

async function seedFamily(familyId, studentName) {
  const existing = await db.collection('families').doc(familyId).get();
  if (existing.exists) {
    abort(`Family ${familyId} already exists in the emulator. Restart the emulator for a clean seed.`);
  }
  const studentId = `${familyId}-student`;
  await Promise.all([
    db.collection('families').doc(familyId).set({
      id: familyId,
      status: 'active',
      createdAt: at(BASE),
      updatedAt: at(BASE),
      createdBy: ADMIN_UID,
    }),
    db.collection('administrativeStudents').doc(studentId).set({
      id: studentId,
      familyId,
      firstName: studentName,
      lastName: 'Demo',
      categoryId: 'cat2015',
      status: 'active',
      enrollmentDate: at(BASE),
      createdAt: at(BASE),
      updatedAt: at(BASE),
      createdBy: ADMIN_UID,
    }),
  ]);
}

const charge = (familyId, period) => createFamilyChargeForPeriod(
  db, familyId, period, ADMIN_UID, period, SCHEDULE_ID,
);
const pay = (familyId, idempotencyKey, amountCents) => recordManualPaymentHandler(
  adminRequest({ familyId, idempotencyKey, amountCents }), db,
);

async function main() {
  await db.collection('feeSchedules').doc(SCHEDULE_ID).set({
    id: SCHEDULE_ID,
    effectiveFrom: at(BASE),
    currency: 'ARS',
    oneStudentAmountCents: 8_000,
    twoStudentsAmountCents: 16_000,
    threeStudentsAmountCents: 20_000,
    additionalStudentAmountCents: 4_000,
  });
  await seedAdmin();

  const ids = {
    A: 'visual-family-a-empty',
    B: 'visual-family-b-pending',
    C: 'visual-family-c-partial',
    D: 'visual-family-d-credit',
    E: 'visual-family-e-reversal',
  };
  await seedFamily(ids.A, 'Alumno A');
  await seedFamily(ids.B, 'Alumno B');
  await seedFamily(ids.C, 'Alumno C');
  await seedFamily(ids.D, 'Alumno D');
  await seedFamily(ids.E, 'Alumno E');

  // B: two pending charges.
  await charge(ids.B, '2026-09');
  await charge(ids.B, '2026-10');

  // C: one charge of 8000 with a partial payment of 3000.
  await charge(ids.C, '2026-10');
  await pay(ids.C, 'visual-c-pay-1', 3_000);

  // D: one charge of 8000 with a payment of 12000, leaving 4000 of credit.
  await charge(ids.D, '2026-10');
  await pay(ids.D, 'visual-d-pay-1', 12_000);

  // E: one charge fully paid, then a partial reversal of 3000.
  await charge(ids.E, '2026-10');
  const payment = await pay(ids.E, 'visual-e-pay-1', 8_000);
  await reverseManualPaymentHandler(
    adminRequest({
      paymentId: payment.paymentId,
      idempotencyKey: 'visual-e-reversal-1',
      amountCents: 3_000,
      reason: 'Reversa parcial de prueba visual',
    }),
    db,
  );

  console.log(`Seeded ${projectId}: admin ${ADMIN_EMAIL}; families: ${Object.values(ids).join(', ')}`);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
