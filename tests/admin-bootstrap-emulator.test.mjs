import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";

const require = createRequire(
  new URL("../functions/package.json", import.meta.url),
);

const { initializeApp, deleteApp } = require("firebase-admin/app");
const { getAuth } = require("firebase-admin/auth");
const { getFirestore } = require("firebase-admin/firestore");
const {
  EFMG_ADMIN_PERMISSIONS,
  hasEFMGAdminPermission,
} = require("../functions/lib/access/access-policy.js");
const {
  bootstrapInitialAdmins,
} = require("../functions/lib/access/admin-bootstrap.js");

const projectId = "demo-efmg-treasury";
const localAuthHosts = new Set([
  "127.0.0.1:9099",
  "localhost:9099",
  "[::1]:9099",
]);
const localFirestoreHosts = new Set([
  "127.0.0.1:8080",
  "localhost:8080",
  "[::1]:8080",
]);
const configuredAuthHost = process.env.FIREBASE_AUTH_EMULATOR_HOST;
const configuredFirestoreHost = process.env.FIRESTORE_EMULATOR_HOST;
if (configuredAuthHost && !localAuthHosts.has(configuredAuthHost)) {
  throw new Error("Tests must only connect to the local Auth Emulator.");
}
if (
  configuredFirestoreHost &&
  !localFirestoreHosts.has(configuredFirestoreHost)
) {
  throw new Error("Tests must only connect to the local Firestore Emulator.");
}
if (process.env.GCLOUD_PROJECT && process.env.GCLOUD_PROJECT !== projectId) {
  throw new Error(`Tests require the isolated project ${projectId}.`);
}
const emulatorsAvailable = Boolean(
  configuredAuthHost && configuredFirestoreHost,
);

test(
  "el bootstrap crea permisos EFMG 2.0 auditables sin modificar claims",
  { skip: !emulatorsAvailable },
  async () => {
    assert.notEqual(projectId, "futbolguemes");
    const app = initializeApp({ projectId }, "admin-bootstrap-test");
    const auth = getAuth(app);
    const db = getFirestore(app);
    const createdUsers = [];

    async function createTestUser(email, emailVerified = true) {
      const user = await auth.createUser({ email, emailVerified });
      createdUsers.push(user.uid);
      return user;
    }

    try {
      const suffix = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
      const adminA = await createTestUser(`admin-a-${suffix}@example.com`);
      const adminB = await createTestUser(`admin-b-${suffix}@example.com`);
      const ordinary = await createTestUser(`ordinary-${suffix}@example.com`);
      const legacyAdmin = await createTestUser(`legacy-${suffix}@example.com`);

      const originalClaims = {
        [adminA.uid]: { featureFlag: "keep", admin: true },
        [adminB.uid]: { appMode: "old", admin: false },
        [legacyAdmin.uid]: { admin: true },
      };
      for (const [uid, claims] of Object.entries(originalClaims)) {
        await auth.setCustomUserClaims(uid, claims);
      }

      const inputs = [adminA.email, adminB.email];
      const result = await bootstrapInitialAdmins(auth, db, inputs);
      assert.equal(result.length, 2);

      for (const user of [adminA, adminB]) {
        const record = (
          await db.collection("efmg2AdminAccess").doc(user.uid).get()
        ).data();
        assert.equal(record.uid, user.uid);
        assert.equal(record.status, "active");
        assert.deepEqual(
          [...record.permissions].sort(),
          [...EFMG_ADMIN_PERMISSIONS].sort(),
        );
        assert.equal(
          hasEFMGAdminPermission(record, user.uid, "access.manage"),
          true,
        );
        assert.deepEqual(
          (await auth.getUser(user.uid)).customClaims,
          originalClaims[user.uid],
        );
      }

      assert.equal(
        (await db.collection("efmg2AdminAccess").doc(legacyAdmin.uid).get())
          .exists,
        false,
        "una claim antigua no debe crear autorización EFMG 2.0",
      );
      assert.equal(
        (await db.collection("efmg2AdminAccess").doc(ordinary.uid).get())
          .exists,
        false,
      );
      assert.deepEqual(
        (await auth.getUser(legacyAdmin.uid)).customClaims,
        originalClaims[legacyAdmin.uid],
      );

      const auditRefs = [adminA, adminB].map((user) =>
        db.collection("accessAudit").doc(`initial-admin-${user.uid}`),
      );
      for (const auditRef of auditRefs) {
        const audit = (await auditRef.get()).data();
        assert.equal(audit.action, "access.admin.bootstrap.created");
        assert.ok(audit.permissions.includes("access.manage"));
      }

      // A repeated run is idempotent and does not rewrite claims or records.
      await bootstrapInitialAdmins(auth, db, inputs);
      assert.deepEqual(
        (await auth.getUser(adminA.uid)).customClaims,
        originalClaims[adminA.uid],
      );
      assert.deepEqual(
        (await auth.getUser(adminB.uid)).customClaims,
        originalClaims[adminB.uid],
      );

      // A conflicting existing authorization must never be overwritten.
      const adminARef = db.collection("efmg2AdminAccess").doc(adminA.uid);
      const adminABeforeConflict = (await adminARef.get()).data();
      const conflictingPermissions = adminABeforeConflict.permissions.filter(
        (permission) => permission !== "access.manage",
      );

      await adminARef.update({ permissions: conflictingPermissions });

      await assert.rejects(() => bootstrapInitialAdmins(auth, db, inputs));

      const adminAAfterConflict = (await adminARef.get()).data();
      assert.deepEqual(adminAAfterConflict.permissions, conflictingPermissions);
      assert.equal(
        (await db.collection("efmg2AdminAccess").doc(adminB.uid).get()).exists,
        true,
        "el otro administrador no debe ser eliminado",
      );

      const unverified = await createTestUser(
        `unverified-${suffix}@example.com`,
        false,
      );
      await assert.rejects(
        () =>
          bootstrapInitialAdmins(auth, db, [adminA.email, unverified.email]),
        /verificadas/,
      );
      assert.equal(
        (await db.collection("efmg2AdminAccess").doc(unverified.uid).get())
          .exists,
        false,
      );
    } finally {
      await Promise.all([
        ...createdUsers.map((uid) =>
          auth.deleteUser(uid).catch(() => undefined),
        ),
        ...createdUsers.flatMap((uid) => [
          db
            .collection("efmg2AdminAccess")
            .doc(uid)
            .delete()
            .catch(() => undefined),
          db
            .collection("accessAudit")
            .doc(`initial-admin-${uid}`)
            .delete()
            .catch(() => undefined),
        ]),
      ]);
      await deleteApp(app);
    }
  },
);
