import { randomUUID } from 'node:crypto';
import {
  FieldPath,
  FieldValue,
  Timestamp,
  getFirestore,
  type Firestore,
} from 'firebase-admin/firestore';
import { onSchedule } from 'firebase-functions/v2/scheduler';
import { treasuryStartPeriod } from './config';
import { assertChargeCoverageAvailable, createFamilyChargeForPeriod } from './ledger';
import {
  checkpointAfterFamily,
  checkpointAfterPeriod,
  compareMonthPeriods,
  assertOrdinaryDebtPeriod,
  isMonthPeriod,
  type MonthlyChargeCheckpoint,
} from './monthly-charges-domain';

const CHECKPOINT_COLLECTION = 'treasuryMonthlyChargeScheduler';
const CHECKPOINT_ID = 'state';
const FAMILY_BATCH_SIZE = 100;
const LEASE_MILLISECONDS = 180_000;
const SCHEDULER_ACTOR = 'system:monthly-charge-scheduler';

interface StoredCheckpoint extends MonthlyChargeCheckpoint {
  leaseToken?: string;
  leaseUntil?: Timestamp;
}

function currentArgentinaPeriod(date: Date): string {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/Argentina/Buenos_Aires',
    year: 'numeric',
    month: '2-digit',
  }).formatToParts(date);
  const values = new Map(parts.map((part) => [part.type, part.value]));
  return `${values.get('year')}-${values.get('month')}`;
}

function checkpointFromData(data: FirebaseFirestore.DocumentData): StoredCheckpoint {
  if (
    typeof data.period !== 'string'
    || !isMonthPeriod(data.period)
    || !(data.lastFamilyId === null || typeof data.lastFamilyId === 'string')
    || (data.leaseToken !== undefined && typeof data.leaseToken !== 'string')
    || (data.leaseUntil !== undefined && !(data.leaseUntil instanceof Timestamp))
  ) {
    throw new Error('Monthly charge checkpoint has an invalid shape.');
  }
  return {
    period: data.period,
    lastFamilyId: data.lastFamilyId,
    ...(data.leaseToken ? { leaseToken: data.leaseToken } : {}),
    ...(data.leaseUntil ? { leaseUntil: data.leaseUntil } : {}),
  };
}

async function acquireLease(
  db: Firestore,
  minimumPeriod: string,
  throughPeriod: string,
): Promise<{ token: string; checkpoint: StoredCheckpoint } | null> {
  const ref = db.collection(CHECKPOINT_COLLECTION).doc(CHECKPOINT_ID);
  const token = randomUUID();
  const nowMillis = Date.now();
  const nowTimestamp = Timestamp.fromMillis(nowMillis);

  return db.runTransaction(async (transaction) => {
    const snapshot = await transaction.get(ref);
    const current = snapshot.exists
      ? checkpointFromData(snapshot.data() ?? {})
      : { period: minimumPeriod, lastFamilyId: null };
    const normalized = compareMonthPeriods(current.period, minimumPeriod) < 0
      ? { period: minimumPeriod, lastFamilyId: null }
      : current;
    if (compareMonthPeriods(normalized.period, throughPeriod) > 0) return null;

    if (current.leaseUntil && current.leaseUntil.toMillis() > nowTimestamp.toMillis()) {
      return null;
    }

    const checkpoint: StoredCheckpoint = {
      period: normalized.period,
      lastFamilyId: normalized.lastFamilyId,
      leaseToken: token,
      leaseUntil: Timestamp.fromMillis(nowMillis + LEASE_MILLISECONDS),
    };
    transaction.set(ref, checkpoint);
    return { token, checkpoint };
  });
}

async function updateOwnedCheckpoint(
  db: Firestore,
  token: string,
  update: (checkpoint: StoredCheckpoint) => StoredCheckpoint,
): Promise<StoredCheckpoint> {
  const ref = db.collection(CHECKPOINT_COLLECTION).doc(CHECKPOINT_ID);
  return db.runTransaction(async (transaction) => {
    const snapshot = await transaction.get(ref);
    if (!snapshot.exists) throw new Error('Monthly charge checkpoint disappeared.');
    const current = checkpointFromData(snapshot.data() ?? {});
    if (current.leaseToken !== token) {
      throw new Error('Monthly charge scheduler lease was lost.');
    }
    const next = update(current);
    transaction.set(ref, {
      ...next,
      leaseToken: token,
      leaseUntil: Timestamp.fromMillis(Date.now() + LEASE_MILLISECONDS),
      updatedAt: FieldValue.serverTimestamp(),
    });
    return next;
  });
}

async function releaseLease(db: Firestore, token: string): Promise<void> {
  const ref = db.collection(CHECKPOINT_COLLECTION).doc(CHECKPOINT_ID);
  await db.runTransaction(async (transaction) => {
    const snapshot = await transaction.get(ref);
    if (!snapshot.exists) return;
    const checkpoint = checkpointFromData(snapshot.data() ?? {});
    if (checkpoint.leaseToken !== token) return;
    transaction.update(ref, {
      leaseToken: FieldValue.delete(),
      leaseUntil: FieldValue.delete(),
      updatedAt: FieldValue.serverTimestamp(),
    });
  });
}

export async function runMonthlyChargeScheduler(
  db: Firestore,
  minimumPeriod: string,
  now: Date = new Date(),
): Promise<void> {
  if (!isMonthPeriod(minimumPeriod)) {
    throw new Error('TREASURY_START_PERIOD must use YYYY-MM format.');
  }
  assertOrdinaryDebtPeriod(minimumPeriod);
  assertChargeCoverageAvailable();
  const throughPeriod = currentArgentinaPeriod(now);
  const lease = await acquireLease(db, minimumPeriod, throughPeriod);
  if (!lease) return;

  try {
    let checkpoint: StoredCheckpoint = lease.checkpoint;
    for (;;) {
      if (compareMonthPeriods(checkpoint.period, throughPeriod) > 0) return;

      let familiesQuery = db.collection('families').orderBy(FieldPath.documentId());
      if (checkpoint.lastFamilyId) {
        familiesQuery = familiesQuery.startAfter(checkpoint.lastFamilyId);
      }
      familiesQuery = familiesQuery.limit(FAMILY_BATCH_SIZE);
      const families = await familiesQuery.get();
      if (families.empty) {
        checkpoint = await updateOwnedCheckpoint(
          db,
          lease.token,
          (current) => checkpointAfterPeriod(current),
        );
        continue;
      }

      for (const familySnapshot of families.docs) {
        await updateOwnedCheckpoint(db, lease.token, (current) => ({
          ...current,
          leaseUntil: Timestamp.fromMillis(Date.now() + LEASE_MILLISECONDS),
        }));
        await createFamilyChargeForPeriod(
          db,
          familySnapshot.id,
          checkpoint.period,
          SCHEDULER_ACTOR,
          minimumPeriod,
          undefined,
          true,
        );
        checkpoint = await updateOwnedCheckpoint(
          db,
          lease.token,
          (current) => checkpointAfterFamily(current, familySnapshot.id),
        );
      }
    }
  } finally {
    await releaseLease(db, lease.token);
  }
}

export const generateMonthlyFamilyCharges = onSchedule({
  schedule: '0 0 1 * *',
  timeZone: 'America/Argentina/Buenos_Aires',
  retryCount: 3,
  timeoutSeconds: 540,
}, async () => {
  await runMonthlyChargeScheduler(
    getFirestore(),
    treasuryStartPeriod.value(),
  );
});
