"use strict";

const PROJECT_ID = "demo-efmg-families-isolated";
const FIRESTORE_EMULATOR_HOST = "127.0.0.1:18080";
const AUTH_EMULATOR_HOST = "127.0.0.1:19099";
const FAMILY_TEST_EMAIL = "families.user@efmg.test";
const FAMILY_DISPLAY_NAME = "EFMG Test Family User";
const FIXTURE_ACTOR = "families-isolated-emulator-bootstrap";
const FIXTURE_IDS = {
  guardianId: "fixture-guardian-families-user-v1",
  familyId: "fixture-family-families-user-v1",
  studentIds: [
    "fixture-student-families-user-1",
    "fixture-student-families-user-2",
  ],
  operationId: "f2ef0000-0000-4000-8000-000000000002",
};
const FIXTURE_TIMESTAMP_MILLIS = Date.parse("2025-01-01T12:00:00.000Z");

function validateEnvironment() {
  if (process.env.GCLOUD_PROJECT !== PROJECT_ID) {
    throw new Error(`Blocked: GCLOUD_PROJECT must be ${PROJECT_ID}.`);
  }
  for (const projectVariable of [
    "GOOGLE_CLOUD_PROJECT",
    "CLOUDSDK_CORE_PROJECT",
    "FIREBASE_PROJECT_ID",
  ]) {
    if (process.env[projectVariable] && process.env[projectVariable] !== PROJECT_ID) {
      throw new Error(`Blocked: ${projectVariable} must be ${PROJECT_ID}.`);
    }
  }
  if (process.env.FIRESTORE_EMULATOR_HOST !== FIRESTORE_EMULATOR_HOST) {
    throw new Error(
      `Blocked: FIRESTORE_EMULATOR_HOST must be ${FIRESTORE_EMULATOR_HOST}.`,
    );
  }
  if (process.env.FIREBASE_AUTH_EMULATOR_HOST !== AUTH_EMULATOR_HOST) {
    throw new Error(
      `Blocked: FIREBASE_AUTH_EMULATOR_HOST must be ${AUTH_EMULATOR_HOST}.`,
    );
  }
  if (
    process.env.GOOGLE_APPLICATION_CREDENTIALS
    || process.env.GOOGLE_APPLICATION_CREDENTIALS_JSON
  ) {
    throw new Error("Google service-account credentials must not be configured.");
  }
  for (const emulatorVariable of [
    "FIREBASE_DATABASE_EMULATOR_HOST",
    "FIREBASE_STORAGE_EMULATOR_HOST",
  ]) {
    if (process.env[emulatorVariable]) {
      throw new Error(`Blocked: ${emulatorVariable} is not used by this fixture.`);
    }
  }
  if (process.env.FIREBASE_CONFIG) {
    let firebaseConfig;
    try {
      firebaseConfig = JSON.parse(process.env.FIREBASE_CONFIG);
    } catch {
      throw new Error("FIREBASE_CONFIG must be unset or isolated JSON with only projectId.");
    }
    if (
      !firebaseConfig
      || typeof firebaseConfig !== "object"
      || Array.isArray(firebaseConfig)
      || firebaseConfig.projectId !== PROJECT_ID
      || Object.keys(firebaseConfig).some((key) => key !== "projectId")
    ) {
      throw new Error("FIREBASE_CONFIG must target only the isolated project.");
    }
  }
  if (process.argv.length > 3 || (process.argv[2] && process.argv[2] !== "--clean")) {
    throw new Error("Usage: node functions/scripts/seed-family-emulator-fixture.cjs [--clean]");
  }
  return process.argv[2] === "--clean" ? "clean" : "seed";
}

function sha256(value) {
  return require("node:crypto").createHash("sha256").update(value, "utf8").digest("hex");
}

function deepEqual(left, right, Timestamp) {
  if (left instanceof Timestamp || right instanceof Timestamp) {
    return left instanceof Timestamp && right instanceof Timestamp && left.isEqual(right);
  }
  if (left === right) return true;
  if (!left || !right || typeof left !== "object" || typeof right !== "object") return false;
  if (Array.isArray(left) || Array.isArray(right)) {
    return Array.isArray(left)
      && Array.isArray(right)
      && left.length === right.length
      && left.every((value, index) => deepEqual(value, right[index], Timestamp));
  }
  const leftKeys = Object.keys(left).sort();
  const rightKeys = Object.keys(right).sort();
  return leftKeys.length === rightKeys.length
    && leftKeys.every((key, index) => (
      key === rightKeys[index] && deepEqual(left[key], right[key], Timestamp)
    ));
}

async function main() {
  const mode = validateEnvironment();
  const { initializeApp, deleteApp } = require("firebase-admin/app");
  const { getAuth } = require("firebase-admin/auth");
  const { getFirestore, Timestamp } = require("firebase-admin/firestore");
  const app = initializeApp({ projectId: PROJECT_ID });

  try {
    const auth = getAuth(app);
    const db = getFirestore(app);
    let authUser;
    let createdAuthUser = false;
    try {
      authUser = await auth.getUserByEmail(FAMILY_TEST_EMAIL);
    } catch (error) {
      if (error.code !== "auth/user-not-found" || mode === "clean") {
        throw error;
      }

      authUser = await auth.createUser({
        email: FAMILY_TEST_EMAIL,
        displayName: FAMILY_DISPLAY_NAME,
        emailVerified: true,
        disabled: false,
      });
      createdAuthUser = true;
    }

    if (authUser.disabled || authUser.emailVerified !== true) {
      throw new Error(
        `The test account ${FAMILY_TEST_EMAIL} must be enabled and email-verified.`,
      );
    }

    const uid = authUser.uid;
    console.log(
      `${createdAuthUser ? "Initialized" : "Reused"} ${FAMILY_TEST_EMAIL} (uid ${uid})`,
    );
    const profileRef = db.collection("users").doc(uid);
    const adminAccessRef = db.collection("efmg2AdminAccess").doc(uid);
    const profile = {
      id: uid,
      name: FAMILY_DISPLAY_NAME,
      avatar: "",
      bio: "",
      followersCount: 0,
      followingCount: 0,
      postsCount: 0,
      role: "user",
    };

    const [profileSnapshot, adminAccessSnapshot] = await Promise.all([
      profileRef.get(),
      adminAccessRef.get(),
    ]);
    if (adminAccessSnapshot.exists) {
      throw new Error(
        `The family test account ${FAMILY_TEST_EMAIL} has an administrative access record; no data was changed.`,
      );
    }
    if (
      profileSnapshot.exists
      && (
        profileSnapshot.data().id !== uid
        || profileSnapshot.data().role !== "user"
      )
    ) {
      throw new Error(
        `The family test account ${FAMILY_TEST_EMAIL} must have a role=user profile; no profile was changed.`,
      );
    }
    if (mode === "seed" && !profileSnapshot.exists) {
      await profileRef.create(profile);
    }

    const now = Timestamp.fromMillis(FIXTURE_TIMESTAMP_MILLIS);
    const expiresAt = Timestamp.fromMillis(FIXTURE_TIMESTAMP_MILLIS + 24 * 60 * 60 * 1000);
    const { guardianId, familyId, studentIds, operationId } = FIXTURE_IDS;
    const result = {
      guardianId,
      status: "active",
      previousUid: null,
      uid,
    };
    const requestHash = sha256(JSON.stringify({
      actorUid: FIXTURE_ACTOR,
      operationType: "link",
      guardianId,
      targetUid: uid,
      expectedOldUid: null,
      expectedOldLastOperationId: null,
    }));

    const documents = [
      {
        path: `guardians/${guardianId}`,
        data: {
          id: guardianId,
          firstName: "Responsable",
          lastName: "Prueba",
          phone: "+5491100000000",
          email: FAMILY_TEST_EMAIL,
          status: "active",
          createdAt: now,
          updatedAt: now,
          createdBy: FIXTURE_ACTOR,
        },
      },
      {
        path: `guardianAccountLinks/${uid}`,
        data: {
          uid,
          guardianId,
          status: "active",
          createdAt: now,
          updatedAt: now,
          lastOperationId: operationId,
        },
      },
      {
        path: `guardianActiveAccountByGuardian/${guardianId}`,
        data: {
          guardianId,
          uid,
          status: "active",
          updatedAt: now,
          lastOperationId: operationId,
        },
      },
      {
        path: `guardianAccountLinkOperations/${operationId}`,
        data: {
          operationId,
          operationType: "link",
          status: "completed",
          guardianId,
          requestedBy: FIXTURE_ACTOR,
          authorizedBy: FIXTURE_ACTOR,
          idempotencyKeyHash: sha256(operationId),
          requestHash,
          createdAt: now,
          expiresAt,
          targetUid: uid,
          acceptedByUid: uid,
          completedAt: now,
          result,
        },
      },
      {
        path: `guardianAccountLinkAudit/guardianAccountLink_${operationId}`,
        data: {
          eventId: `guardianAccountLink_${operationId}`,
          operationId,
          action: "guardian.account.linked",
          guardianId,
          previousUid: null,
          newUid: uid,
          requestedBy: FIXTURE_ACTOR,
          authorizedBy: FIXTURE_ACTOR,
          acceptedByUid: uid,
          createdAt: now,
          result,
        },
      },
      {
        path: `families/${familyId}`,
        data: {
          id: familyId,
          status: "active",
          createdAt: now,
          updatedAt: now,
          createdBy: FIXTURE_ACTOR,
        },
      },
      {
        path: `families/${familyId}/familyGuardianLinks/${guardianId}`,
        data: {
          id: guardianId,
          familyId,
          guardianId,
          relationship: "parent",
          status: "active",
          createdAt: now,
          createdBy: FIXTURE_ACTOR,
        },
      },
      ...studentIds.map((studentId, index) => ({
        path: `administrativeStudents/${studentId}`,
        data: {
          id: studentId,
          familyId,
          firstName: `Alumno ${index + 1}`,
          lastName: "Familia Prueba",
          categoryId: "cat2017",
          status: "active",
          enrollmentDate: now,
          createdAt: now,
          updatedAt: now,
          createdBy: FIXTURE_ACTOR,
        },
      })),
    ];

    const refs = documents.map(({ path }) => db.doc(path));
    const snapshots = await Promise.all(refs.map((ref) => ref.get()));
    const existing = snapshots
      .map((snapshot, index) => ({ snapshot, expected: documents[index], ref: refs[index] }))
      .filter(({ snapshot }) => snapshot.exists);

    if (mode === "clean") {
      const unexpected = existing.filter(({ snapshot, expected }) => (
        !deepEqual(snapshot.data(), expected.data, Timestamp)
      ));
      if (unexpected.length > 0) {
        throw new Error(`Cleanup stopped: fixture document differs at ${unexpected[0].expected.path}.`);
      }
      const batch = db.batch();
      for (const { ref } of existing) batch.delete(ref);
      if (existing.length > 0) await batch.commit();
      console.log(`Cleaned ${existing.length} fixture documents for ${FAMILY_TEST_EMAIL}.`);
      return;
    }

    if (existing.length === documents.length) {
      const mismatched = existing.find(({ snapshot, expected }) => (
        !deepEqual(snapshot.data(), expected.data, Timestamp)
      ));
      if (mismatched) {
        throw new Error(`Seed stopped: fixture document differs at ${mismatched.expected.path}.`);
      }
      console.log(`Fixture already matches at all ${documents.length} paths for ${FAMILY_TEST_EMAIL}.`);
      return;
    }
    if (existing.length > 0) {
      throw new Error(
        `Seed stopped: found ${existing.length} of ${documents.length} fixture documents; no writes were made.`,
      );
    }

    const batch = db.batch();
    for (let index = 0; index < documents.length; index += 1) {
      batch.create(refs[index], documents[index].data);
    }
    await batch.commit();
    console.log(`Created ${documents.length} fixture documents for ${FAMILY_TEST_EMAIL}.`);
    for (const { path } of documents) console.log(` - ${path}`);
  } finally {
    await deleteApp(app);
  }
}

main().catch((error) => {
  console.error(`Fixture ${process.argv[2] === "--clean" ? "cleanup" : "seed"} failed:`);
  console.error(error.message);
  process.exitCode = 1;
});
