import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { getAuth } from 'firebase-admin/auth';
import {
  Timestamp,
  getFirestore,
  type Firestore,
  type QueryDocumentSnapshot,
} from 'firebase-admin/firestore';
import { HttpsError, onCall } from 'firebase-functions/v2/https';
import { defineString } from 'firebase-functions/params';
import { requireEFMGAdminAnyPermission } from '../access/access-authorization';
import { hasEFMGAdminPermission } from '../access/access-policy';
import {
  normalizeVerifiedEmail,
  requireVerifiedGoogleIdentity,
  type CallableAuthIdentity,
  type GoogleIdentityUser,
} from '../access/google-identity';

const GUARDIANS = 'guardians';
const FAMILIES = 'families';
const FAMILY_GUARDIAN_LINKS = 'familyGuardianLinks';
const ACCOUNT_LINKS = 'guardianAccountLinks';
const ACTIVE_ACCOUNTS = 'guardianActiveAccountByGuardian';
const PENDING_OPERATIONS = 'guardianPendingAccountLinkByGuardian';
const OPERATIONS = 'guardianAccountLinkOperations';
const AUDIT = 'guardianAccountLinkAudit';
const OPERATION_TTL_MILLISECONDS = 24 * 60 * 60 * 1000;
const GUARDIAN_PERMISSIONS = ['families.manage', 'families.guardians.manage'] as const;
const OPERATION_SCHEMA_VERSION = 2;
const APPROVED_GUARDIAN_INVITATION_ORIGIN = 'https://efmartinguemes.web.app';
const GUARDIAN_INVITATION_BASE_URL = defineString('GUARDIAN_INVITATION_BASE_URL', {
  default: APPROVED_GUARDIAN_INVITATION_ORIGIN,
});

type OperationType = 'link' | 'change' | 'revoke';
type OperationStatus = 'pending' | 'completed' | 'expired' | 'rejected' | 'cancelled';

type CallableRequest = {
  auth?: CallableAuthIdentity;
  data: unknown;
};

type HandlerDependencies = {
  db?: Firestore;
  now?: () => number;
  invitationBaseUrl?: string;
  getAuthUser?: (uid: string) => Promise<GoogleIdentityUser>;
  deliverInvitation?: (input: {
    email: string;
    operationId: string;
    token: string;
    expiresAt: Timestamp;
  }) => Promise<void>;
};

type OperationResult = {
  guardianId: string;
  status: 'active' | 'revoked';
  previousUid: string | null;
  uid: string | null;
};

type StoredOperation = {
  operationId: string;
  operationType: OperationType;
  status: OperationStatus;
  guardianId: string;
  requestedBy: string;
  authorizedBy: string;
  requestHash: string;
  idempotencyKeyHash: string;
  schemaVersion?: number;
  createdAt: Timestamp;
  expiresAt?: Timestamp;
  targetUid?: string;
  targetEmailHash?: string;
  tokenHash?: string;
  tokenTransport?: 'url-fragment-v1';
  expectedOldUid?: string;
  expectedOldLastOperationId?: string;
  acceptedByUid?: string;
  completedAt?: Timestamp;
  result?: OperationResult;
  rejectionCode?: string;
};

type AccountLink = {
  uid: string;
  guardianId: string;
  status: 'active' | 'revoked';
  createdAt: Timestamp;
  updatedAt: Timestamp;
  lastOperationId: string;
  verifiedEmailHash?: string;
};

type ActiveAccountIndex = {
  guardianId: string;
  uid: string;
  status: 'active';
  updatedAt: Timestamp;
  lastOperationId: string;
};

function requireObject(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new HttpsError('invalid-argument', 'Request data must be an object.');
  }
  return value as Record<string, unknown>;
}

function requireOnlyKeys(
  data: Record<string, unknown>,
  allowed: readonly string[],
): void {
  if (Object.keys(data).some((key) => !allowed.includes(key))) {
    throw new HttpsError('invalid-argument', 'Request data contains unsupported fields.');
  }
}

function requireId(value: unknown, field: string): string {
  if (
    typeof value !== 'string'
    || value.trim().length === 0
    || value.length > 140
    || value.includes('/')
  ) {
    throw new HttpsError('invalid-argument', `${field} is invalid.`);
  }
  return value.trim();
}

function requireUid(value: unknown, field = 'uid'): string {
  return requireId(value, field);
}

function requireIdempotencyKey(value: unknown): string {
  if (typeof value !== 'string') {
    throw new HttpsError(
      'invalid-argument',
      'idempotencyKey must be a UUID v4 or a Firebase-generated document ID.',
    );
  }
  if (/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value)) {
    return value.toLowerCase();
  }
  if (/^[A-Za-z0-9_-]{20}$/.test(value)) return value;
  throw new HttpsError(
    'invalid-argument',
    'idempotencyKey must be a UUID v4 or a Firebase-generated document ID.',
  );
}

function requireOperationId(value: unknown): string {
  if (typeof value !== 'string') {
    throw new HttpsError('invalid-argument', 'operationId is invalid.');
  }
  if (/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value)) {
    return value.toLowerCase();
  }
  if (/^[A-Za-z0-9_-]{20}$/.test(value)) return value;
  throw new HttpsError('invalid-argument', 'operationId is invalid.');
}

function hash(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

function stableHash(value: Record<string, unknown>): string {
  return hash(JSON.stringify(value));
}

function operationIdentity(idempotencyKey: string) {
  const idempotencyKeyHash = hash(idempotencyKey);
  return {
    // Opaque UUID or Firebase auto-ID; the invitation token remains the only
    // credential that authorizes acceptance.
    operationId: idempotencyKey,
    idempotencyKeyHash,
  };
}

function operationRef(db: Firestore, operationId: string) {
  return db.collection(OPERATIONS).doc(operationId);
}

async function assertAdminPermissionInTransaction(
  transaction: FirebaseFirestore.Transaction,
  db: Firestore,
  uid: string,
): Promise<void> {
  const authorization = await transaction.get(db.collection('efmg2AdminAccess').doc(uid));
  if (!GUARDIAN_PERMISSIONS.some((permission) => hasEFMGAdminPermission(
    authorization.data(),
    uid,
    permission,
  ))) {
    throw new HttpsError('permission-denied', 'This account lacks the required EFMG 2.0 permission.');
  }
}

function auditRef(db: Firestore, operationId: string) {
  return db.collection(AUDIT).doc(`guardianAccountLink_${operationId}`);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value));
}

function readOperation(value: unknown, operationId: string): StoredOperation {
  if (!isRecord(value)) {
    throw new HttpsError('failed-precondition', 'Stored account-link operation is invalid.');
  }
  const data = value;
  if (
    data.operationId !== operationId
    || !['link', 'change', 'revoke'].includes(String(data.operationType))
    || !['pending', 'completed', 'expired', 'rejected', 'cancelled'].includes(String(data.status))
    || typeof data.guardianId !== 'string'
    || typeof data.requestedBy !== 'string'
    || typeof data.authorizedBy !== 'string'
    || typeof data.requestHash !== 'string'
    || !/^[0-9a-f]{64}$/.test(data.requestHash)
    || typeof data.idempotencyKeyHash !== 'string'
    || !/^[0-9a-f]{64}$/.test(data.idempotencyKeyHash)
    || !(data.createdAt instanceof Timestamp)
    || (data.expiresAt !== undefined && !(data.expiresAt instanceof Timestamp))
    || (data.targetUid !== undefined && typeof data.targetUid !== 'string')
    || (data.targetEmailHash !== undefined && (
      typeof data.targetEmailHash !== 'string'
      || !/^[0-9a-f]{64}$/.test(data.targetEmailHash)
    ))
    || (data.tokenHash !== undefined && (
      typeof data.tokenHash !== 'string'
      || !/^[0-9a-f]{64}$/.test(data.tokenHash)
    ))
    || (data.tokenTransport !== undefined && data.tokenTransport !== 'url-fragment-v1')
    || (data.schemaVersion !== undefined && data.schemaVersion !== OPERATION_SCHEMA_VERSION)
    || (data.expectedOldUid !== undefined && typeof data.expectedOldUid !== 'string')
    || (
      data.expectedOldLastOperationId !== undefined
      && typeof data.expectedOldLastOperationId !== 'string'
    )
    || (data.acceptedByUid !== undefined && typeof data.acceptedByUid !== 'string')
    || (data.completedAt !== undefined && !(data.completedAt instanceof Timestamp))
    || (data.rejectionCode !== undefined && typeof data.rejectionCode !== 'string')
  ) {
    throw new HttpsError('failed-precondition', 'Stored account-link operation is invalid.');
  }
  if (data.status === 'pending' && !(data.expiresAt instanceof Timestamp)) {
    throw new HttpsError('failed-precondition', 'Pending account-link operation has no expiry.');
  }
  if (
    data.status === 'pending'
    && data.schemaVersion === OPERATION_SCHEMA_VERSION
    && data.operationType !== 'revoke'
    && (
      typeof data.targetEmailHash !== 'string'
      || typeof data.tokenHash !== 'string'
    )
  ) {
    throw new HttpsError('failed-precondition', 'Pending invitation is missing its security data.');
  }
  if (data.status === 'completed' && (!data.completedAt || !isOperationResult(data.result))) {
    throw new HttpsError('failed-precondition', 'Completed account-link operation has no result.');
  }
  return data as unknown as StoredOperation;
}

function isOperationResult(value: unknown): value is OperationResult {
  if (!isRecord(value)) return false;
  return typeof value.guardianId === 'string'
    && (value.status === 'active' || value.status === 'revoked')
    && (value.previousUid === null || typeof value.previousUid === 'string')
    && (value.uid === null || typeof value.uid === 'string');
}

function readAccountLink(value: unknown, uid: string): AccountLink {
  if (!isRecord(value)
    || value.uid !== uid
    || typeof value.guardianId !== 'string'
    || (value.status !== 'active' && value.status !== 'revoked')
    || !(value.createdAt instanceof Timestamp)
    || !(value.updatedAt instanceof Timestamp)
    || typeof value.lastOperationId !== 'string'
    || value.lastOperationId.length === 0) {
    throw new HttpsError('failed-precondition', `Account link ${uid} is invalid.`);
  }
  if (
    value.verifiedEmailHash !== undefined
    && (
      typeof value.verifiedEmailHash !== 'string'
      || !/^[0-9a-f]{64}$/.test(value.verifiedEmailHash)
    )
  ) {
    throw new HttpsError('failed-precondition', `Account link ${uid} is invalid.`);
  }
  return value as unknown as AccountLink;
}

function readActiveIndex(value: unknown, guardianId: string): ActiveAccountIndex {
  if (!isRecord(value)
    || value.guardianId !== guardianId
    || typeof value.uid !== 'string'
    || value.status !== 'active'
    || !(value.updatedAt instanceof Timestamp)
    || typeof value.lastOperationId !== 'string'
    || value.lastOperationId.length === 0) {
    throw new HttpsError('failed-precondition', `Active account index for ${guardianId} is invalid.`);
  }
  return value as unknown as ActiveAccountIndex;
}

function assertGuardianExists(value: unknown, guardianId: string): asserts value is Record<string, unknown> {
  if (!isRecord(value) || value.id !== guardianId) {
    throw new HttpsError('not-found', 'Guardian profile does not exist.');
  }
}

function assertGuardianActive(value: unknown, guardianId: string): void {
  assertGuardianExists(value, guardianId);
  if (!isRecord(value)) return;
  if (value.status !== 'active') {
    throw new HttpsError('failed-precondition', 'Guardian profile is not active.');
  }
}

function assertIndexPair(
  index: ActiveAccountIndex,
  link: AccountLink,
  guardianId: string,
  uid: string,
): void {
  if (
    index.guardianId !== guardianId
    || index.uid !== uid
    || index.lastOperationId !== link.lastOperationId
    || link.guardianId !== guardianId
    || link.uid !== uid
    || link.status !== 'active'
  ) {
    throw new HttpsError('failed-precondition', 'Guardian account indexes are inconsistent.');
  }
}

function validateExpectedCurrent(
  indexValue: unknown,
  oldLinkValue: unknown,
  activeLinks: Array<{ snapshot: QueryDocumentSnapshot; link: AccountLink }>,
  guardianId: string,
  expectedUid: string,
  expectedLastOperationId: string,
): { index: ActiveAccountIndex; oldLink: AccountLink } {
  if (!isRecord(indexValue)) {
    throw new HttpsError('failed-precondition', 'The expected active account index is missing.');
  }
  const index = readActiveIndex(indexValue, guardianId);
  const oldLink = readAccountLink(oldLinkValue, expectedUid);
  assertIndexPair(index, oldLink, guardianId, expectedUid);
  if (
    index.lastOperationId !== expectedLastOperationId
    || oldLink.lastOperationId !== expectedLastOperationId
    || activeLinks.length !== 1
    || activeLinks[0].link.uid !== expectedUid
  ) {
    throw new HttpsError('failed-precondition', 'The expected active account has changed.');
  }
  return { index, oldLink };
}

function operationResult(data: StoredOperation) {
  return {
    operationId: data.operationId,
    operationType: data.operationType,
    status: data.status,
    guardianId: data.guardianId,
    expiresAt: data.expiresAt ?? null,
    acceptedByUid: data.acceptedByUid ?? null,
    result: data.result ?? null,
    rejectionCode: data.rejectionCode ?? null,
  };
}

function readAdminOperationInput(data: unknown, allowedKeys: readonly string[]) {
  const record = requireObject(data);
  requireOnlyKeys(record, allowedKeys);
  const guardianId = requireId(record.guardianId, 'guardianId');
  const idempotencyKey = requireIdempotencyKey(record.idempotencyKey);
  return { record, guardianId, idempotencyKey };
}

function operationDocument(
  operationId: string,
  idempotencyKeyHash: string,
  requestHash: string,
  actorUid: string,
  operationType: OperationType,
  guardianId: string,
  now: Timestamp,
  expected: { oldUid?: string; oldLastOperationId?: string },
  status: OperationStatus,
  extra: Record<string, unknown> = {},
) {
  return {
    operationId,
    operationType,
    status,
    guardianId,
    requestedBy: actorUid,
    authorizedBy: actorUid,
    idempotencyKeyHash,
    requestHash,
    createdAt: now,
    schemaVersion: OPERATION_SCHEMA_VERSION,
    ...(status === 'pending'
      ? { expiresAt: Timestamp.fromMillis(now.toMillis() + OPERATION_TTL_MILLISECONDS) }
      : {}),
    ...(expected.oldUid ? { expectedOldUid: expected.oldUid } : {}),
    ...(expected.oldLastOperationId
      ? { expectedOldLastOperationId: expected.oldLastOperationId }
      : {}),
    ...extra,
  };
}

type PendingInvitationState = {
  reference: FirebaseFirestore.DocumentReference;
  snapshot: FirebaseFirestore.DocumentSnapshot;
  operationId: string | null;
  operationReference: FirebaseFirestore.DocumentReference | null;
  operationSnapshot: FirebaseFirestore.DocumentSnapshot | null;
};

async function readPendingInvitation(
  transaction: FirebaseFirestore.Transaction,
  db: Firestore,
  guardianId: string,
): Promise<PendingInvitationState> {
  const reference = db.collection(PENDING_OPERATIONS).doc(guardianId);
  const snapshot = await transaction.get(reference);
  const operationId = snapshot.exists && typeof snapshot.get('operationId') === 'string'
    ? snapshot.get('operationId') as string
    : null;
  const operationReference = operationId ? operationRef(db, operationId) : null;
  const operationSnapshot = operationReference
    ? await transaction.get(operationReference)
    : null;

  return {
    reference,
    snapshot,
    operationId,
    operationReference,
    operationSnapshot,
  };
}

function cancelPendingInvitation(
  transaction: FirebaseFirestore.Transaction,
  db: Firestore,
  pending: PendingInvitationState,
  actorUid: string,
  now: Timestamp,
  reason:
    | 'guardian_email_changed'
    | 'guardian_email_confirmation_changed'
    | 'guardian_account_revoked'
    | 'guardian_deactivated'
    | 'guardian_status_changed',
): void {
  if (!pending.snapshot.exists) return;

  if (
    pending.operationId
    && pending.operationReference
    && pending.operationSnapshot?.exists
    && pending.operationSnapshot.get('status') === 'pending'
  ) {
    transaction.update(pending.operationReference, {
      status: 'cancelled',
      rejectionCode: reason,
      updatedAt: now,
    });
    const cancellationAuditRef = db.collection(AUDIT)
      .doc(`guardianAccountLinkCancelled_${pending.operationId}`);
    transaction.create(cancellationAuditRef, {
      eventId: cancellationAuditRef.id,
      operationId: pending.operationId,
      action: 'guardian.account.invitation.cancelled',
      guardianId: pending.snapshot.get('guardianId') ?? pending.reference.id,
      requestedBy: pending.operationSnapshot.get('requestedBy') ?? actorUid,
      authorizedBy: pending.operationSnapshot.get('authorizedBy') ?? actorUid,
      cancelledBy: actorUid,
      rejectionCode: reason,
      createdAt: now,
    });
  }

  transaction.delete(pending.reference);
}

export async function cancelGuardianPendingInvitation(
  transaction: FirebaseFirestore.Transaction,
  db: Firestore,
  guardianId: string,
  actorUid: string,
  now: Timestamp,
  reason: 'guardian_email_changed' | 'guardian_email_confirmation_changed',
): Promise<void> {
  const pending = await readPendingInvitation(transaction, db, guardianId);
  cancelPendingInvitation(transaction, db, pending, actorUid, now, reason);
}

export async function revokeGuardianAccountAndPendingInvitation(
  transaction: FirebaseFirestore.Transaction,
  db: Firestore,
  guardianId: string,
  actorUid: string,
  now: Timestamp,
  reason: 'guardian_deactivated' | 'guardian_status_changed',
): Promise<void> {
  const inverseRef = db.collection(ACTIVE_ACCOUNTS).doc(guardianId);
  const accountLinksQuery = db.collection(ACCOUNT_LINKS).where('guardianId', '==', guardianId);
  const [inverseSnapshot, accountLinksSnapshot, pending] = await Promise.all([
    transaction.get(inverseRef),
    transaction.get(accountLinksQuery),
    readPendingInvitation(transaction, db, guardianId),
  ]);
  const indexedUid = inverseSnapshot.exists && typeof inverseSnapshot.get('uid') === 'string'
    ? inverseSnapshot.get('uid') as string
    : null;
  const indexedLinkSnapshot = indexedUid
    ? await transaction.get(db.collection(ACCOUNT_LINKS).doc(indexedUid))
    : null;
  const activeLinksByUid = new Map<string, FirebaseFirestore.DocumentSnapshot>();
  for (const snapshot of accountLinksSnapshot.docs) {
    if (snapshot.get('status') === 'active') activeLinksByUid.set(snapshot.id, snapshot);
  }
  if (
    indexedLinkSnapshot?.exists
    && indexedLinkSnapshot.get('guardianId') === guardianId
    && indexedLinkSnapshot.get('status') === 'active'
  ) {
    activeLinksByUid.set(indexedLinkSnapshot.id, indexedLinkSnapshot);
  }

  const activeUids = [...activeLinksByUid.keys()];
  if (activeUids.length > 0) {
    const operationId = randomUUID();
    const requestHash = stableHash({
      actorUid,
      guardianId,
      action: 'deactivate-revoke',
      activeUids: activeUids.sort(),
    });
    const operation = operationDocument(
      operationId,
      hash(`deactivate:${guardianId}:${activeUids.join(',')}`),
      requestHash,
      actorUid,
      'revoke',
      guardianId,
      now,
      { oldUid: activeUids[0] },
      'completed',
      {
        completedAt: now,
        result: {
          guardianId,
          status: 'revoked',
          previousUid: activeUids[0],
          uid: null,
        },
        revokedUids: activeUids,
      },
    );
    const accountAuditRef = auditRef(db, operationId);
    transaction.create(operationRef(db, operationId), operation);
    transaction.create(accountAuditRef, {
      eventId: accountAuditRef.id,
      operationId,
      action: 'guardian.account.revoked',
      guardianId,
      previousUids: activeUids,
      newUid: null,
      requestedBy: actorUid,
      authorizedBy: actorUid,
      acceptedByUid: null,
      reason,
      createdAt: now,
    });
    for (const [uid, snapshot] of activeLinksByUid) {
      transaction.update(snapshot.ref, {
        status: 'revoked',
        updatedAt: now,
        lastOperationId: operationId,
      });
    }
  }
  if (inverseSnapshot.exists) transaction.delete(inverseRef);

  cancelPendingInvitation(transaction, db, pending, actorUid, now, reason);
}

function requireInvitationToken(value: unknown): string {
  if (typeof value !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(value)) {
    throw new HttpsError('invalid-argument', 'invitationToken is invalid.');
  }
  return value;
}

function hashMatches(value: string, expectedHash: string): boolean {
  const actual = Buffer.from(hash(value), 'hex');
  const expected = Buffer.from(expectedHash, 'hex');
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

function confirmedGuardianEmail(value: unknown): string {
  if (
    !isRecord(value)
    || !(value.emailConfirmedByAdminAt instanceof Timestamp)
    || typeof value.emailConfirmedByAdminUid !== 'string'
    || !value.emailConfirmedByAdminUid
  ) {
    throw new HttpsError(
      'failed-precondition',
      'Guardian email must be confirmed by an administrator before invitation.',
    );
  }
  try {
    return normalizeVerifiedEmail(value.email);
  } catch {
    throw new HttpsError(
      'failed-precondition',
      'Guardian email must be confirmed by an administrator before invitation.',
    );
  }
}

async function hasActiveFamilyAssociation(
  transaction: FirebaseFirestore.Transaction,
  db: Firestore,
  guardianId: string,
): Promise<boolean> {
  const linksSnapshot = await transaction.get(
    db.collectionGroup(FAMILY_GUARDIAN_LINKS)
      .where('guardianId', '==', guardianId),
  );
  const familyIds = [...new Set(linksSnapshot.docs
    .filter((snapshot) => snapshot.get('status') === 'active'
      && snapshot.get('familyId') === snapshot.ref.parent.parent?.id
      && snapshot.get('id') === guardianId)
    .map((snapshot) => snapshot.get('familyId') as string))];
  if (familyIds.length === 0) return false;

  const familySnapshots = await Promise.all(familyIds.map((familyId) => (
    transaction.get(db.collection(FAMILIES).doc(familyId))
  )));
  return familySnapshots.some((snapshot, index) => (
    snapshot.exists
    && snapshot.get('id') === familyIds[index]
    && snapshot.get('status') === 'active'
  ));
}

async function beginPendingOperation(
  request: CallableRequest,
  operationType: 'link' | 'change',
  dependencies: HandlerDependencies,
  deliveryMode: 'provider' | 'manual' = 'provider',
) {
  if (deliveryMode === 'provider' && !dependencies.deliverInvitation) {
    throw new HttpsError(
      'failed-precondition',
      'Guardian invitation email delivery is not configured.',
    );
  }
  const db = dependencies.db ?? getFirestore();
  const actorUid = await requireEFMGAdminAnyPermission(
    request,
    GUARDIAN_PERMISSIONS,
    db,
  );
  const allowed = operationType === 'link'
    ? ['guardianId', 'idempotencyKey']
    : [
      'guardianId', 'expectedOldUid',
      'expectedOldLastOperationId', 'idempotencyKey',
    ];
  const { record, guardianId, idempotencyKey } = readAdminOperationInput(request.data, allowed);
  const expectedOldUid = operationType === 'change'
    ? requireUid(record.expectedOldUid, 'expectedOldUid')
    : undefined;
  const expectedOldLastOperationId = operationType === 'change'
    ? requireOperationId(record.expectedOldLastOperationId)
    : undefined;

  const { operationId, idempotencyKeyHash } = operationIdentity(idempotencyKey);
  const requestInputs = {
    actorUid,
    operationType,
    guardianId,
    expectedOldUid: expectedOldUid ?? null,
    expectedOldLastOperationId: expectedOldLastOperationId ?? null,
  };
  const opRef = operationRef(db, operationId);
  const guardianRef = db.collection(GUARDIANS).doc(guardianId);
  const inverseRef = db.collection(ACTIVE_ACCOUNTS).doc(guardianId);
  const activeLinksQuery = db.collection(ACCOUNT_LINKS).where('guardianId', '==', guardianId);
  const pendingRef = db.collection(PENDING_OPERATIONS).doc(guardianId);
  const oldLinkRef = expectedOldUid
    ? db.collection(ACCOUNT_LINKS).doc(expectedOldUid)
    : null;
  let invitationBaseOrigin: string | null = null;
  if (deliveryMode === 'manual') {
    try {
      const configuredBaseValue = dependencies.invitationBaseUrl ?? '';
      if (configuredBaseValue !== APPROVED_GUARDIAN_INVITATION_ORIGIN) {
        throw new Error('Invalid invitation base URL.');
      }
      const configuredBase = new URL(configuredBaseValue);
      if (
        configuredBase.origin !== APPROVED_GUARDIAN_INVITATION_ORIGIN
        || configuredBase.pathname !== '/'
        || configuredBase.username
        || configuredBase.password
        || configuredBase.search
        || configuredBase.hash
      ) {
        throw new Error('Invalid invitation base URL.');
      }
      invitationBaseOrigin = configuredBase.origin;
    } catch {
      throw new HttpsError('failed-precondition', 'Manual invitation URL is not configured.');
    }
  }
  const token = randomBytes(32).toString('base64url');
  const outcome = await db.runTransaction(async (transaction) => {
    await assertAdminPermissionInTransaction(transaction, db, actorUid);
    const [existingOperationSnapshot, guardianSnapshot, inverseSnapshot, activeLinksSnapshot, pendingSnapshot] = await Promise.all([
      transaction.get(opRef),
      transaction.get(guardianRef),
      transaction.get(inverseRef),
      transaction.get(activeLinksQuery),
      transaction.get(pendingRef),
    ]);
    const oldLinkSnapshot = oldLinkRef ? await transaction.get(oldLinkRef) : null;
    assertGuardianActive(guardianSnapshot.data(), guardianId);
    const guardianData = guardianSnapshot.data() ?? {};
    const email = confirmedGuardianEmail(guardianData);
    const targetEmailHash = hash(email);
    const requestHash = stableHash({ ...requestInputs, targetEmailHash });
    if (existingOperationSnapshot.exists) {
      const existingOperation = readOperation(existingOperationSnapshot.data(), operationId);
      if (
        existingOperation.requestedBy !== actorUid
        || existingOperation.idempotencyKeyHash !== idempotencyKeyHash
        || existingOperation.requestHash !== requestHash
        || existingOperation.schemaVersion !== OPERATION_SCHEMA_VERSION
      ) {
        throw new HttpsError('already-exists', 'Idempotency key was already used or is incompatible.');
      }
      return { result: operationResult(existingOperation), delivery: null };
    }

    if (!await hasActiveFamilyAssociation(transaction, db, guardianId)) {
      throw new HttpsError(
        'failed-precondition',
        'Guardian must be associated with an active family before invitation.',
      );
    }

    let expected: { oldUid?: string; oldLastOperationId?: string } = {};
    const activeLinks = activeLinksSnapshot.docs.map((snapshot) => ({
      snapshot,
      link: readAccountLink(snapshot.data(), snapshot.id),
    })).filter(({ link }) => link.status === 'active');
    if (operationType === 'link') {
      if (inverseSnapshot.exists) {
        const inverse = readActiveIndex(inverseSnapshot.data(), guardianId);
        const matching = activeLinks.find(({ link }) => link.uid === inverse.uid);
        if (!matching || activeLinks.length !== 1) {
          throw new HttpsError('failed-precondition', 'Guardian account indexes are inconsistent.');
        }
        assertIndexPair(inverse, matching.link, guardianId, inverse.uid);
        throw new HttpsError('already-exists', 'Guardian already has an active account; use change.');
      }
      if (activeLinks.length > 0) {
        throw new HttpsError('failed-precondition', 'Guardian account indexes are inconsistent.');
      }
    } else {
      if (!oldLinkSnapshot?.exists) {
        throw new HttpsError('failed-precondition', 'The expected account link is missing.');
      }
      const { oldLink } = validateExpectedCurrent(
        inverseSnapshot.data(),
        oldLinkSnapshot.data(),
        activeLinks,
        guardianId,
        expectedOldUid!,
        expectedOldLastOperationId!,
      );
      expected = {
        ...expected,
        oldUid: expectedOldUid,
        oldLastOperationId: oldLink.lastOperationId,
      };
    }

    const now = Timestamp.fromMillis((dependencies.now ?? Date.now)());
    if (pendingSnapshot.exists) {
      const pending = pendingSnapshot.data() ?? {};
      if (typeof pending.operationId !== 'string') {
        throw new HttpsError('failed-precondition', 'Pending invitation index is invalid.');
      }
      const previousOpRef = operationRef(db, pending.operationId);
      const previousOpSnapshot = await transaction.get(previousOpRef);
      if (!previousOpSnapshot.exists) {
        throw new HttpsError('failed-precondition', 'Pending invitation operation is missing.');
      }
      const previousOperation = readOperation(previousOpSnapshot.data(), pending.operationId);
      if (
        previousOperation.status !== 'pending'
        || !(pending.expiresAt instanceof Timestamp)
      ) {
        throw new HttpsError('failed-precondition', 'Pending invitation index is inconsistent.');
      }
      if (now.toMillis() < pending.expiresAt.toMillis()) {
        throw new HttpsError('already-exists', 'A guardian invitation is already pending.');
      }
      transaction.update(previousOpRef, {
        status: 'expired',
        rejectionCode: 'expired',
        updatedAt: now,
      });
      transaction.delete(pendingRef);
      transaction.create(auditRef(db, pending.operationId), {
        eventId: auditRef(db, pending.operationId).id,
        operationId: pending.operationId,
        action: 'guardian.account.invitation.expired',
        guardianId,
        requestedBy: previousOperation.requestedBy,
        authorizedBy: previousOperation.authorizedBy,
        createdAt: now,
      });
    }

    const expiresAt = Timestamp.fromMillis(now.toMillis() + OPERATION_TTL_MILLISECONDS);
    const operation = operationDocument(
      operationId,
      idempotencyKeyHash,
      requestHash,
      actorUid,
      operationType,
      guardianId,
      now,
      expected,
      'pending',
      {
        targetEmailHash,
        tokenHash: hash(token),
        tokenTransport: 'url-fragment-v1',
        expiresAt,
      },
    );
    transaction.create(opRef, operation);
    transaction.create(pendingRef, {
      guardianId,
      operationId,
      expiresAt,
      schemaVersion: OPERATION_SCHEMA_VERSION,
    });
    const startedAuditRef = db.collection(AUDIT).doc(`guardianAccountLinkStarted_${operationId}`);
    transaction.create(startedAuditRef, {
      eventId: startedAuditRef.id,
      operationId,
      action: operationType === 'change'
        ? 'guardian.account.change.invitation.started'
        : 'guardian.account.invitation.started',
      deliveryMethod: deliveryMode,
      guardianId,
      requestedBy: actorUid,
      authorizedBy: actorUid,
      expiresAt,
      createdAt: now,
    });
    return {
      result: operationResult(readOperation(operation, operationId)),
      delivery: { email, operationId, token, expiresAt },
    };
  });

  if (deliveryMode === 'manual') {
    if (!outcome.delivery) {
      return { operation: outcome.result, invitationUrl: null };
    }
    const invitationUrl = new URL('/guardian-invitation', invitationBaseOrigin!);
    invitationUrl.searchParams.set('operationId', outcome.delivery.operationId);
    invitationUrl.hash = `token=${outcome.delivery.token}`;
    return { operation: outcome.result, invitationUrl: invitationUrl.toString() };
  }

  if (outcome.delivery) {
    try {
      await dependencies.deliverInvitation!(outcome.delivery);
    } catch {
      const now = Timestamp.fromMillis((dependencies.now ?? Date.now)());
      await db.runTransaction(async (transaction) => {
        const [operationSnapshot, pendingSnapshot] = await Promise.all([
          transaction.get(opRef),
          transaction.get(db.collection(PENDING_OPERATIONS).doc(guardianId)),
        ]);
        if (!operationSnapshot.exists) return;
        const current = readOperation(operationSnapshot.data(), operationId);
        if (current.status !== 'pending') return;
        const eventRef = auditRef(db, operationId);
        const eventSnapshot = await transaction.get(eventRef);
        if (eventSnapshot.exists) {
          throw new HttpsError('failed-precondition', 'Invitation rejection audit already exists.');
        }
        transaction.update(opRef, {
          status: 'rejected',
          rejectionCode: 'delivery_failed',
          updatedAt: now,
        });
        if (pendingSnapshot.exists && pendingSnapshot.get('operationId') === operationId) {
          transaction.delete(db.collection(PENDING_OPERATIONS).doc(guardianId));
        }
        transaction.create(eventRef, {
          eventId: eventRef.id,
          operationId,
          action: 'guardian.account.invitation.rejected',
          guardianId,
          requestedBy: actorUid,
          authorizedBy: actorUid,
          rejectionCode: 'delivery_failed',
          createdAt: now,
        });
      });
      throw new HttpsError(
        'unavailable',
        'Guardian invitation could not be delivered.',
      );
    }
  }

  return outcome.result;
}

export async function startGuardianAccountLinkHandler(
  request: CallableRequest,
  dependencies: HandlerDependencies = {},
) {
  return beginPendingOperation(request, 'link', dependencies);
}

export async function startManualGuardianAccountLinkHandler(
  request: CallableRequest,
  dependencies: HandlerDependencies = {},
) {
  return beginPendingOperation(request, 'link', dependencies, 'manual');
}

export async function startGuardianAccountChangeHandler(
  request: CallableRequest,
  dependencies: HandlerDependencies = {},
) {
  return beginPendingOperation(request, 'change', dependencies);
}

async function rejectPendingOperation(
  transaction: FirebaseFirestore.Transaction,
  db: Firestore,
  opRef: FirebaseFirestore.DocumentReference,
  operation: StoredOperation,
  now: Timestamp,
  rejectionCode: string,
) {
  const pendingRef = db.collection(PENDING_OPERATIONS).doc(operation.guardianId);
  const eventRef = auditRef(db, operation.operationId);
  const [pendingSnapshot, eventSnapshot] = await Promise.all([
    transaction.get(pendingRef),
    transaction.get(eventRef),
  ]);
  if (eventSnapshot.exists) {
    throw new HttpsError('failed-precondition', 'Account-link rejection audit already exists.');
  }
  const status = rejectionCode === 'expired' ? 'expired' : 'rejected';
  transaction.update(opRef, {
    status,
    rejectionCode,
    updatedAt: now,
  });
  if (
    pendingSnapshot.exists
    && pendingSnapshot.get('operationId') === operation.operationId
  ) {
    transaction.delete(pendingRef);
  }
  transaction.create(eventRef, {
    eventId: eventRef.id,
    operationId: operation.operationId,
    action: status === 'expired'
      ? 'guardian.account.invitation.expired'
      : 'guardian.account.invitation.rejected',
    guardianId: operation.guardianId,
    requestedBy: operation.requestedBy,
    authorizedBy: operation.authorizedBy,
    rejectionCode,
    createdAt: now,
  });
  return { kind: 'rejected' as const, rejectionCode, operation };
}

function requireSuccessfulOutcome(
  outcome: { kind: 'result'; result: OperationResult }
    | { kind: 'rejected'; rejectionCode: string; operation: StoredOperation }
    | { kind: 'attempt-rejected'; rejectionCode: string },
): OperationResult {
  if (outcome.kind === 'result') return outcome.result;
  const errorByCode: Record<string, { code: 'deadline-exceeded' | 'failed-precondition' | 'already-exists' | 'permission-denied'; message: string }> = {
    expired: { code: 'deadline-exceeded', message: 'Account-link operation has expired.' },
    guardian_inactive: { code: 'failed-precondition', message: 'Guardian profile is not active.' },
    index_inconsistent: { code: 'failed-precondition', message: 'Guardian account indexes are inconsistent.' },
    expected_account_changed: { code: 'failed-precondition', message: 'The expected active account has changed.' },
    target_account_active: { code: 'already-exists', message: 'The target account is already active.' },
    target_account_owned: { code: 'permission-denied', message: 'A revoked account cannot be reassigned to another guardian.' },
    guardian_already_has_account: { code: 'already-exists', message: 'Guardian already has an active account; use change.' },
    invitation_not_pending: { code: 'failed-precondition', message: 'Invitation is no longer pending.' },
    legacy_operation_incompatible: { code: 'failed-precondition', message: 'Invitation must be restarted.' },
    email_changed: { code: 'failed-precondition', message: 'Guardian email changed; create a new invitation.' },
    family_inactive: { code: 'failed-precondition', message: 'Guardian has no active family association.' },
  };
  const error = errorByCode[outcome.rejectionCode] ?? {
    code: 'failed-precondition' as const,
    message: 'Account-link operation was rejected.',
  };
  throw new HttpsError(error.code, error.message);
}

async function recordRejectedAcceptanceAttempt(
  db: Firestore,
  operationId: string,
  actorUid: string,
  rejectionCode: string,
  now: Timestamp,
): Promise<void> {
  await db.runTransaction(async (transaction) => {
    const opSnapshot = await transaction.get(operationRef(db, operationId));
    if (!opSnapshot.exists) return;
    const operation = readOperation(opSnapshot.data(), operationId);
    const eventId = `guardianAccountAttempt_${hash(`${operationId}:${actorUid}:${rejectionCode}`)}`;
    const eventRef = db.collection(AUDIT).doc(eventId);
    const eventSnapshot = await transaction.get(eventRef);
    if (eventSnapshot.exists) return;
    transaction.create(eventRef, {
      eventId,
      operationId,
      action: 'guardian.account.invitation.acceptance_rejected',
      guardianId: operation.guardianId,
      actorUid,
      rejectionCode,
      createdAt: now,
    });
  });
}

export async function acceptGuardianAccountLinkOperationHandler(
  request: CallableRequest,
  dependencies: HandlerDependencies = {},
) {
  const acceptedByUid = request.auth?.uid;
  if (!acceptedByUid) {
    throw new HttpsError('unauthenticated', 'Authentication is required.');
  }
  const data = requireObject(request.data);
  requireOnlyKeys(data, ['operationId', 'invitationToken']);
  const operationId = requireOperationId(data.operationId);
  const db = dependencies.db ?? getFirestore();
  const nowMillis = dependencies.now ?? Date.now;
  let invitationToken: string;
  try {
    invitationToken = requireInvitationToken(data.invitationToken);
  } catch (error) {
    await recordRejectedAcceptanceAttempt(
      db,
      operationId,
      acceptedByUid,
      'invalid_token_format',
      Timestamp.fromMillis(nowMillis()),
    );
    throw error;
  }
  let authUser: GoogleIdentityUser;
  try {
    authUser = await (dependencies.getAuthUser ?? ((uid) => getAuth().getUser(uid)))(acceptedByUid);
  } catch {
    await recordRejectedAcceptanceAttempt(
      db,
      operationId,
      acceptedByUid,
      'google_identity_unavailable',
      Timestamp.fromMillis(nowMillis()),
    );
    throw new HttpsError('permission-denied', 'A verified Google account is required.');
  }
  let acceptedEmail: string;
  try {
    acceptedEmail = requireVerifiedGoogleIdentity(request.auth, authUser, acceptedByUid);
  } catch (error) {
    await recordRejectedAcceptanceAttempt(
      db,
      operationId,
      acceptedByUid,
      'google_identity_invalid',
      Timestamp.fromMillis(nowMillis()),
    );
    throw error;
  }
  const acceptedEmailHash = hash(acceptedEmail);
  const opRef = operationRef(db, operationId);
  const auditDocumentRef = auditRef(db, operationId);
  const outcome = await db.runTransaction(async (transaction) => {
    const opSnapshot = await transaction.get(opRef);
    if (!opSnapshot.exists) {
      throw new HttpsError('not-found', 'Account-link operation does not exist.');
    }
    const operation = readOperation(opSnapshot.data(), operationId);
    if (operation.status === 'completed') {
      const auditSnapshot = await transaction.get(auditDocumentRef);
      if (!auditSnapshot.exists) {
        throw new HttpsError('failed-precondition', 'Completed operation has no audit event.');
      }
      if (
        operation.schemaVersion !== OPERATION_SCHEMA_VERSION
        || operation.tokenTransport !== 'url-fragment-v1'
        || operation.acceptedByUid !== acceptedByUid
        || operation.targetEmailHash !== acceptedEmailHash
        || !operation.tokenHash
        || !hashMatches(invitationToken, operation.tokenHash)
      ) {
        return { kind: 'attempt-rejected' as const, rejectionCode: 'invitation_mismatch' };
      }
      // readOperation already validates the completed result with isOperationResult.
      // A matching replay returns the original value without performing writes.
      return { kind: 'result' as const, result: operation.result! };
    }
    if (operation.status !== 'pending' || operation.operationType === 'revoke') {
      throw new HttpsError('failed-precondition', 'Account-link operation cannot be accepted.');
    }

    const now = Timestamp.fromMillis((dependencies.now ?? Date.now)());
    if (
      operation.schemaVersion !== OPERATION_SCHEMA_VERSION
      || !operation.targetEmailHash
      || !operation.tokenHash
      || operation.tokenTransport !== 'url-fragment-v1'
    ) {
      return rejectPendingOperation(
        transaction,
        db,
        opRef,
        operation,
        now,
        operation.tokenTransport === 'url-fragment-v1'
          ? 'legacy_operation_incompatible'
          : 'legacy_url_token_transport',
      );
    }
    if (
      operation.targetEmailHash !== acceptedEmailHash
      || !hashMatches(invitationToken, operation.tokenHash)
    ) {
      return { kind: 'attempt-rejected' as const, rejectionCode: 'invitation_mismatch' };
    }
    if (!operation.expiresAt || now.toMillis() >= operation.expiresAt.toMillis()) {
      return rejectPendingOperation(transaction, db, opRef, operation, now, 'expired');
    }

    const guardianRef = db.collection(GUARDIANS).doc(operation.guardianId);
    const inverseRef = db.collection(ACTIVE_ACCOUNTS).doc(operation.guardianId);
    const pendingRef = db.collection(PENDING_OPERATIONS).doc(operation.guardianId);
    const newLinkRef = db.collection(ACCOUNT_LINKS).doc(acceptedByUid);
    const newIndexQuery = db.collection(ACCOUNT_LINKS)
      .where('guardianId', '==', operation.guardianId);
    const oldLinkRef = operation.expectedOldUid
      ? db.collection(ACCOUNT_LINKS).doc(operation.expectedOldUid)
      : null;
    const auditSnapshot = await transaction.get(auditDocumentRef);
    const [guardianSnapshot, inverseSnapshot, activeLinksSnapshot, newLinkSnapshot, pendingSnapshot] = await Promise.all([
      transaction.get(guardianRef),
      transaction.get(inverseRef),
      transaction.get(newIndexQuery),
      transaction.get(newLinkRef),
      transaction.get(pendingRef),
    ]);
    const oldLinkSnapshot = oldLinkRef ? await transaction.get(oldLinkRef) : null;

    if (auditSnapshot.exists) {
      throw new HttpsError('failed-precondition', 'Pending operation already has a terminal audit event.');
    }
    const pendingExpiresAt = pendingSnapshot.get('expiresAt');
    if (
      !pendingSnapshot.exists
      || pendingSnapshot.get('operationId') !== operationId
      || !(pendingExpiresAt instanceof Timestamp)
      || !operation.expiresAt
      || pendingExpiresAt.toMillis() !== operation.expiresAt.toMillis()
    ) {
      return rejectPendingOperation(transaction, db, opRef, operation, now, 'invitation_not_pending');
    }
    if (!guardianSnapshot.exists || guardianSnapshot.get('id') !== operation.guardianId) {
      return rejectPendingOperation(transaction, db, opRef, operation, now, 'index_inconsistent');
    }
    if (guardianSnapshot.get('status') !== 'active') {
      return rejectPendingOperation(transaction, db, opRef, operation, now, 'guardian_inactive');
    }
    if (
      hash(confirmedGuardianEmail(guardianSnapshot.data())) !== operation.targetEmailHash
    ) {
      return rejectPendingOperation(transaction, db, opRef, operation, now, 'email_changed');
    }
    if (!await hasActiveFamilyAssociation(transaction, db, operation.guardianId)) {
      return rejectPendingOperation(transaction, db, opRef, operation, now, 'family_inactive');
    }

    const activeLinks = activeLinksSnapshot.docs.map((snapshot) => ({
      snapshot,
      link: readAccountLink(snapshot.data(), snapshot.id),
    })).filter(({ link }) => link.status === 'active');
    let previousUid: string | null = null;
    let previousLink: AccountLink | null = null;
    if (operation.operationType === 'link') {
      if (inverseSnapshot.exists) {
        let index: ActiveAccountIndex;
        try {
          index = readActiveIndex(inverseSnapshot.data(), operation.guardianId);
        } catch {
          return rejectPendingOperation(transaction, db, opRef, operation, now, 'index_inconsistent');
        }
        const indexedLink = activeLinks.find(({ link }) => link.uid === index.uid);
        if (!indexedLink || activeLinks.length !== 1) {
          return rejectPendingOperation(transaction, db, opRef, operation, now, 'index_inconsistent');
        }
        try {
          assertIndexPair(index, indexedLink.link, operation.guardianId, index.uid);
        } catch {
          return rejectPendingOperation(transaction, db, opRef, operation, now, 'index_inconsistent');
        }
        return rejectPendingOperation(transaction, db, opRef, operation, now, 'guardian_already_has_account');
      }
      if (activeLinks.length > 0) {
        return rejectPendingOperation(transaction, db, opRef, operation, now, 'index_inconsistent');
      }
    } else {
      if (!operation.expectedOldUid || !operation.expectedOldLastOperationId || !oldLinkSnapshot?.exists) {
        return rejectPendingOperation(transaction, db, opRef, operation, now, 'index_inconsistent');
      }
      try {
        const current = validateExpectedCurrent(
          inverseSnapshot.data(),
          oldLinkSnapshot.data(),
          activeLinks,
          operation.guardianId,
          operation.expectedOldUid,
          operation.expectedOldLastOperationId,
        );
        previousUid = operation.expectedOldUid;
        previousLink = current.oldLink;
      } catch {
        return rejectPendingOperation(transaction, db, opRef, operation, now, 'expected_account_changed');
      }
    }

    let existingNewLink: AccountLink | null = null;
    if (newLinkSnapshot.exists) {
      try {
        existingNewLink = readAccountLink(newLinkSnapshot.data(), acceptedByUid);
      } catch {
        return rejectPendingOperation(transaction, db, opRef, operation, now, 'index_inconsistent');
      }
      if (existingNewLink.status === 'active') {
        return rejectPendingOperation(transaction, db, opRef, operation, now, 'target_account_active');
      }
      if (existingNewLink.guardianId !== operation.guardianId) {
        return rejectPendingOperation(transaction, db, opRef, operation, now, 'target_account_owned');
      }
    }
    if (operation.operationType === 'change' && acceptedByUid === previousUid) {
      return rejectPendingOperation(transaction, db, opRef, operation, now, 'target_account_active');
    }

    const indexRef = inverseRef;
    const result: OperationResult = {
      guardianId: operation.guardianId,
      status: 'active',
      previousUid,
      uid: acceptedByUid,
    };
    const accountLink: AccountLink = {
      uid: acceptedByUid,
      guardianId: operation.guardianId,
      status: 'active',
      createdAt: existingNewLink?.createdAt ?? now,
      updatedAt: now,
      lastOperationId: operationId,
      verifiedEmailHash: acceptedEmailHash,
    };

    if (previousUid && previousLink) {
      transaction.update(db.collection(ACCOUNT_LINKS).doc(previousUid), {
        status: 'revoked',
        updatedAt: now,
        lastOperationId: operationId,
      });
    }
    if (existingNewLink) {
      transaction.update(newLinkRef, accountLink);
    } else {
      transaction.create(newLinkRef, accountLink);
    }
    transaction.set(indexRef, {
      guardianId: operation.guardianId,
      uid: acceptedByUid,
      status: 'active',
      updatedAt: now,
      lastOperationId: operationId,
    } satisfies ActiveAccountIndex);
    transaction.update(opRef, {
      status: 'completed',
      acceptedByUid,
      completedAt: now,
      result,
      updatedAt: now,
    });
    transaction.delete(pendingRef);
    transaction.create(auditDocumentRef, {
      eventId: auditDocumentRef.id,
      operationId,
      action: operation.operationType === 'change'
        ? 'guardian.account.changed'
        : 'guardian.account.linked',
      guardianId: operation.guardianId,
      previousUid,
      newUid: acceptedByUid,
      requestedBy: operation.requestedBy,
      authorizedBy: operation.authorizedBy,
      acceptedByUid,
      createdAt: now,
      result,
    });
    return { kind: 'result' as const, result };
  });
  if (outcome.kind === 'attempt-rejected') {
    await recordRejectedAcceptanceAttempt(
      db,
      operationId,
      acceptedByUid,
      outcome.rejectionCode,
      Timestamp.fromMillis(nowMillis()),
    );
    throw new HttpsError(
      'permission-denied',
      'Invitation is invalid or belongs to another account.',
    );
  }
  return requireSuccessfulOutcome(outcome);
}

export async function cancelGuardianAccountLinkOperationHandler(
  request: CallableRequest,
  dependencies: HandlerDependencies = {},
) {
  const db = dependencies.db ?? getFirestore();
  const actorUid = await requireEFMGAdminAnyPermission(
    request,
    GUARDIAN_PERMISSIONS,
    db,
  );
  const data = requireObject(request.data);
  requireOnlyKeys(data, ['operationId']);
  const operationId = requireOperationId(data.operationId);
  const opRef = operationRef(db, operationId);
  const pendingRef = db.collection(PENDING_OPERATIONS);
  const terminalAuditRef = auditRef(db, operationId);
  const autoCancelAuditRef = db.collection(AUDIT)
    .doc(`guardianAccountLinkCancelled_${operationId}`);

  return db.runTransaction(async (transaction) => {
    await assertAdminPermissionInTransaction(transaction, db, actorUid);
    const operationSnapshot = await transaction.get(opRef);
    if (!operationSnapshot.exists) {
      throw new HttpsError('not-found', 'Account-link operation does not exist.');
    }
    const operation = readOperation(operationSnapshot.data(), operationId);
    if (operation.status === 'cancelled' || operation.status === 'expired') {
      const [terminalSnapshot, automaticSnapshot] = await Promise.all([
        transaction.get(terminalAuditRef),
        transaction.get(autoCancelAuditRef),
      ]);
      if (!terminalSnapshot.exists && !automaticSnapshot.exists) {
        throw new HttpsError('failed-precondition', 'Cancelled operation has no audit event.');
      }
      return operationResult(operation);
    }
    if (operation.status !== 'pending' || operation.operationType === 'revoke') {
      throw new HttpsError('failed-precondition', 'Account-link operation cannot be cancelled.');
    }

    const guardianPendingRef = pendingRef.doc(operation.guardianId);
    const [pendingSnapshot, terminalSnapshot] = await Promise.all([
      transaction.get(guardianPendingRef),
      transaction.get(terminalAuditRef),
    ]);
    if (terminalSnapshot.exists) {
      throw new HttpsError('failed-precondition', 'Pending operation already has a terminal audit event.');
    }
    const now = Timestamp.fromMillis((dependencies.now ?? Date.now)());
    const expired = !operation.expiresAt || now.toMillis() >= operation.expiresAt.toMillis();
    const status = expired ? 'expired' : 'cancelled';
    const reason = expired ? 'expired' : 'cancelled_by_admin';
    transaction.update(opRef, {
      status,
      rejectionCode: reason,
      updatedAt: now,
    });
    if (
      pendingSnapshot.exists
      && pendingSnapshot.get('operationId') === operationId
    ) {
      transaction.delete(guardianPendingRef);
    }
    transaction.create(terminalAuditRef, {
      eventId: terminalAuditRef.id,
      operationId,
      action: expired
        ? 'guardian.account.invitation.expired'
        : 'guardian.account.invitation.cancelled',
      guardianId: operation.guardianId,
      requestedBy: operation.requestedBy,
      authorizedBy: operation.authorizedBy,
      cancelledBy: expired ? null : actorUid,
      rejectionCode: reason,
      createdAt: now,
    });
    const updated = {
      ...operation,
      status,
      rejectionCode: reason,
    } as StoredOperation;
    return operationResult(updated);
  });
}

export async function revokeGuardianAccountHandler(
  request: CallableRequest,
  dependencies: HandlerDependencies = {},
) {
  const db = dependencies.db ?? getFirestore();
  const actorUid = await requireEFMGAdminAnyPermission(
    request,
    GUARDIAN_PERMISSIONS,
    db,
  );
  const { record, guardianId, idempotencyKey } = readAdminOperationInput(
    request.data,
    ['guardianId', 'uid', 'expectedLastOperationId', 'idempotencyKey'],
  );
  const uid = requireUid(record.uid);
  const expectedLastOperationId = requireOperationId(record.expectedLastOperationId);
  const { operationId, idempotencyKeyHash } = operationIdentity(idempotencyKey);
  const requestHash = stableHash({
    actorUid,
    operationType: 'revoke',
    guardianId,
    uid,
    expectedLastOperationId,
  });
  const opRef = operationRef(db, operationId);
  const auditDocumentRef = auditRef(db, operationId);
  const guardianRef = db.collection(GUARDIANS).doc(guardianId);
  const inverseRef = db.collection(ACTIVE_ACCOUNTS).doc(guardianId);
  const accountLinkRef = db.collection(ACCOUNT_LINKS).doc(uid);
  const activeLinksQuery = db.collection(ACCOUNT_LINKS).where('guardianId', '==', guardianId);

  return db.runTransaction(async (transaction) => {
    await assertAdminPermissionInTransaction(transaction, db, actorUid);
    const existingOperationSnapshot = await transaction.get(opRef);
    if (existingOperationSnapshot.exists) {
      const existing = readOperation(existingOperationSnapshot.data(), operationId);
      if (
        existing.requestedBy !== actorUid
        || existing.idempotencyKeyHash !== idempotencyKeyHash
        || existing.requestHash !== requestHash
      ) {
        throw new HttpsError('already-exists', 'Idempotency key was reused with different data.');
      }
      if (existing.status === 'completed' && existing.result) return existing.result;
      if (existing.status === 'rejected' || existing.status === 'expired') {
        throw new HttpsError('failed-precondition', 'Account revocation was already rejected.');
      }
      throw new HttpsError('failed-precondition', 'Account revocation operation is incomplete.');
    }

    const [guardianSnapshot, inverseSnapshot, accountSnapshot, activeLinksSnapshot] = await Promise.all([
      transaction.get(guardianRef),
      transaction.get(inverseRef),
      transaction.get(accountLinkRef),
      transaction.get(activeLinksQuery),
    ]);
    const auditSnapshot = await transaction.get(auditDocumentRef);
    const pending = await readPendingInvitation(transaction, db, guardianId);
    const now = Timestamp.fromMillis((dependencies.now ?? Date.now)());
    if (auditSnapshot.exists) {
      throw new HttpsError('failed-precondition', 'Account-link audit is inconsistent.');
    }
    assertGuardianExists(guardianSnapshot.data(), guardianId);
    if (!accountSnapshot.exists) {
      throw new HttpsError('failed-precondition', 'The expected account link is missing.');
    }
    const activeLinks = activeLinksSnapshot.docs.map((snapshot) => ({
      snapshot,
      link: readAccountLink(snapshot.data(), snapshot.id),
    })).filter(({ link }) => link.status === 'active');
    const { oldLink } = validateExpectedCurrent(
      inverseSnapshot.data(),
      accountSnapshot.data(),
      activeLinks,
      guardianId,
      uid,
      expectedLastOperationId,
    );
    const result: OperationResult = {
      guardianId,
      status: 'revoked',
      previousUid: uid,
      uid: null,
    };
    const operation = operationDocument(
      operationId,
      idempotencyKeyHash,
      requestHash,
      actorUid,
      'revoke',
      guardianId,
      now,
      { oldUid: uid, oldLastOperationId: oldLink.lastOperationId },
      'completed',
      { completedAt: now, result },
    );
    cancelPendingInvitation(
      transaction,
      db,
      pending,
      actorUid,
      now,
      'guardian_account_revoked',
    );
    transaction.update(accountLinkRef, {
      status: 'revoked',
      updatedAt: now,
      lastOperationId: operationId,
    });
    transaction.delete(inverseRef);
    transaction.create(opRef, operation);
    transaction.create(auditDocumentRef, {
      eventId: auditDocumentRef.id,
      operationId,
      action: 'guardian.account.revoked',
      guardianId,
      previousUid: uid,
      newUid: null,
      requestedBy: actorUid,
      authorizedBy: actorUid,
      acceptedByUid: null,
      createdAt: now,
      result,
    });
    return result;
  });
}

export async function getGuardianAccountLinkOperationHandler(
  request: CallableRequest,
  dependencies: HandlerDependencies = {},
) {
  const db = dependencies.db ?? getFirestore();
  await requireEFMGAdminAnyPermission(request, GUARDIAN_PERMISSIONS, db);
  const data = requireObject(request.data);
  requireOnlyKeys(data, ['operationId']);
  const operationId = requireOperationId(data.operationId);
  const snapshot = await operationRef(db, operationId).get();
  if (!snapshot.exists) {
    throw new HttpsError('not-found', 'Account-link operation does not exist.');
  }
  return operationResult(readOperation(snapshot.data(), operationId));
}

export async function getGuardianAccountLinkStateHandler(
  request: CallableRequest,
  dependencies: HandlerDependencies = {},
) {
  const db = dependencies.db ?? getFirestore();
  const actorUid = await requireEFMGAdminAnyPermission(
    request,
    GUARDIAN_PERMISSIONS,
    db,
  );
  const data = requireObject(request.data);
  requireOnlyKeys(data, ['guardianId']);
  const guardianId = requireId(data.guardianId, 'guardianId');

  return db.runTransaction(async (transaction) => {
    await assertAdminPermissionInTransaction(transaction, db, actorUid);
    const guardianRef = db.collection(GUARDIANS).doc(guardianId);
    const inverseRef = db.collection(ACTIVE_ACCOUNTS).doc(guardianId);
    const activeLinksQuery = db.collection(ACCOUNT_LINKS)
      .where('guardianId', '==', guardianId);
    const [guardianSnapshot, inverseSnapshot, activeLinksSnapshot, pending] = await Promise.all([
      transaction.get(guardianRef),
      transaction.get(inverseRef),
      transaction.get(activeLinksQuery),
      readPendingInvitation(transaction, db, guardianId),
    ]);

    assertGuardianExists(guardianSnapshot.data(), guardianId);
    const activeLinks = activeLinksSnapshot.docs.map((snapshot) => ({
      uid: snapshot.id,
      link: readAccountLink(snapshot.data(), snapshot.id),
    })).filter(({ link }) => link.status === 'active');

    let account: { uid: string; lastOperationId: string } | null = null;
    if (inverseSnapshot.exists) {
      const index = readActiveIndex(inverseSnapshot.data(), guardianId);
      const matchingLink = activeLinks.find(({ uid }) => uid === index.uid);
      if (
        guardianSnapshot.get('status') !== 'active'
        || !matchingLink
        || typeof matchingLink.link.verifiedEmailHash !== 'string'
        || activeLinks.length !== 1
      ) {
        throw new HttpsError('failed-precondition', 'Guardian account indexes are inconsistent.');
      }
      assertIndexPair(index, matchingLink.link, guardianId, index.uid);
      account = { uid: index.uid, lastOperationId: index.lastOperationId };
    } else if (activeLinks.length > 0) {
      throw new HttpsError('failed-precondition', 'Guardian account indexes are inconsistent.');
    }

    let invitation: {
      operationId: string;
      status: 'pending' | 'expired';
      expiresAtMillis: number;
    } | null = null;
    if (pending.snapshot.exists) {
      if (
        !pending.operationId
        || !pending.operationSnapshot?.exists
      ) {
        throw new HttpsError('failed-precondition', 'Pending invitation index is inconsistent.');
      }
      const operation = readOperation(pending.operationSnapshot.data(), pending.operationId);
      const pendingExpiresAt = pending.snapshot.get('expiresAt');
      if (
        operation.guardianId !== guardianId
        || operation.status !== 'pending'
        || operation.operationType === 'revoke'
        || !(pendingExpiresAt instanceof Timestamp)
        || !operation.expiresAt
        || operation.expiresAt.toMillis() !== pendingExpiresAt.toMillis()
      ) {
        throw new HttpsError('failed-precondition', 'Pending invitation index is inconsistent.');
      }
      const expiresAtMillis = pendingExpiresAt.toMillis();
      invitation = {
        operationId: operation.operationId,
        status: (dependencies.now ?? Date.now)() >= expiresAtMillis ? 'expired' : 'pending',
        expiresAtMillis,
      };
    }

    return { guardianId, account, invitation };
  });
}

export const startGuardianAccountLink = onCall((request) => (
  startGuardianAccountLinkHandler(request)
));
export const startManualGuardianAccountLink = onCall((request) => (
  startManualGuardianAccountLinkHandler(request, {
    invitationBaseUrl: GUARDIAN_INVITATION_BASE_URL.value(),
  })
));
export const startGuardianAccountChange = onCall((request) => (
  startGuardianAccountChangeHandler(request)
));
export const acceptGuardianAccountLinkOperation = onCall((request) => (
  acceptGuardianAccountLinkOperationHandler(request)
));
export const cancelGuardianAccountLinkOperation = onCall((request) => (
  cancelGuardianAccountLinkOperationHandler(request)
));
export const revokeGuardianAccount = onCall((request) => (
  revokeGuardianAccountHandler(request)
));
export const getGuardianAccountLinkOperation = onCall((request) => (
  getGuardianAccountLinkOperationHandler(request)
));
export const getGuardianAccountLinkState = onCall((request) => (
  getGuardianAccountLinkStateHandler(request)
));
