import type { Auth } from 'firebase-admin/auth';
import {
  Timestamp,
  type Firestore,
} from 'firebase-admin/firestore';
import {
  EFMG_ADMIN_PERMISSIONS,
  isEFMGAdminAuthorization,
} from './access-policy';

export type InitialAdminIdentity = {
  uid: string;
  email: string;
};

function normalizeEmail(value: unknown): string {
  if (typeof value !== 'string') {
    throw new Error('Los correos iniciales deben ser cadenas de texto.');
  }

  const email = value.trim().toLowerCase();
  if (
    email.length > 254
    || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)
  ) {
    throw new Error('Hay un correo inicial inválido.');
  }

  return email;
}

function validateInitialEmails(input: unknown): [string, string] {
  if (!Array.isArray(input) || input.length !== 2) {
    throw new Error('La inicialización requiere exactamente dos administradores.');
  }

  const emails = input.map(normalizeEmail);
  if (emails[0] === emails[1]) {
    throw new Error('Los dos correos iniciales deben ser distintos.');
  }

  return emails as [string, string];
}

function hasExpectedAuthorization(value: unknown, uid: string): boolean {
  if (!isEFMGAdminAuthorization(value, uid) || value.status !== 'active') {
    return false;
  }
  return (
    [...value.permissions].sort().join('|')
    === [...EFMG_ADMIN_PERMISSIONS].sort().join('|')
  );
}

/**
 * Controlled, non-callable bootstrap. It writes EFMG 2.0 authorization
 * records only; Firebase Authentication claims are never read or changed.
 */
export async function bootstrapInitialAdmins(
  auth: Auth,
  db: Firestore,
  input: unknown,
): Promise<InitialAdminIdentity[]> {
  const emails = validateInitialEmails(input);
  const targets = await Promise.all(
    emails.map((email) => auth.getUserByEmail(email)),
  );
  const targetUids = new Set<string>();

  for (const [index, user] of targets.entries()) {
    if (
      !user.email
      || user.email.trim().toLowerCase() !== emails[index]
      || user.emailVerified !== true
      || targetUids.has(user.uid)
    ) {
      throw new Error('Las dos cuentas iniciales deben ser distintas y verificadas.');
    }
    targetUids.add(user.uid);
  }

  const now = Timestamp.now();
  const records = targets.map((user) => ({
    user,
    accessRef: db.collection('efmg2AdminAccess').doc(user.uid),
    auditRef: db.collection('accessAudit').doc(`initial-admin-${user.uid}`),
  }));

  await db.runTransaction(async (transaction) => {
    const snapshots = await Promise.all(records.map(async (record) => ({
      ...record,
      accessSnapshot: await transaction.get(record.accessRef),
      auditSnapshot: await transaction.get(record.auditRef),
    })));

    for (const { user, accessSnapshot } of snapshots) {
      if (
        accessSnapshot.exists
        && !hasExpectedAuthorization(accessSnapshot.data(), user.uid)
      ) {
        throw new Error(
          'Ya existe una autorización EFMG 2.0 distinta; el bootstrap no la sobrescribe.',
        );
      }
    }

    for (const { user, accessRef, auditRef, accessSnapshot, auditSnapshot } of snapshots) {
      if (!accessSnapshot.exists) {
        transaction.create(accessRef, {
          uid: user.uid,
          email: user.email!.trim().toLowerCase(),
          status: 'active',
          permissions: [...EFMG_ADMIN_PERMISSIONS],
          schemaVersion: 1,
          createdAt: now,
          updatedAt: now,
          createdBy: 'controlled-bootstrap',
          reason: 'Initial EFMG 2.0 administrator bootstrap',
        });
      }

      if (!auditSnapshot.exists) {
        transaction.create(auditRef, {
          action: 'access.admin.bootstrap.created',
          targetUid: user.uid,
          actorUid: 'controlled-bootstrap',
          permissions: [...EFMG_ADMIN_PERMISSIONS],
          reason: 'Initial EFMG 2.0 administrator bootstrap',
          createdAt: now,
        });
      }
    }
  });

  return targets.map((user) => ({ uid: user.uid, email: user.email! }));
}
