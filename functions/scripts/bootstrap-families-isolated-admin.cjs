"use strict";

const PROJECT_ID = "demo-efmg-families-isolated";
const AUTH_EMULATOR_HOST = "127.0.0.1:19099";
const FIRESTORE_EMULATOR_HOST = "127.0.0.1:18080";
const ADMIN_EMAIL = "families.manager@efmg.test";
const ADMIN_DISPLAY_NAME = "EFMG Test Family Manager";
const EXPECTED_PERMISSIONS = [
  "families.manage",
  "treasury.ledger.read",
];

function validateEnvironment() {
  if (process.env.GCLOUD_PROJECT !== PROJECT_ID) {
    throw new Error(`GCLOUD_PROJECT must be ${PROJECT_ID}.`);
  }
  for (const projectVariable of [
    "GOOGLE_CLOUD_PROJECT",
    "CLOUDSDK_CORE_PROJECT",
    "FIREBASE_PROJECT_ID",
  ]) {
    if (process.env[projectVariable] && process.env[projectVariable] !== PROJECT_ID) {
      throw new Error(`${projectVariable} must be ${PROJECT_ID}.`);
    }
  }
  if (process.env.FIREBASE_AUTH_EMULATOR_HOST !== AUTH_EMULATOR_HOST) {
    throw new Error(
      `FIREBASE_AUTH_EMULATOR_HOST must be ${AUTH_EMULATOR_HOST}.`,
    );
  }
  if (process.env.FIRESTORE_EMULATOR_HOST !== FIRESTORE_EMULATOR_HOST) {
    throw new Error(
      `FIRESTORE_EMULATOR_HOST must be ${FIRESTORE_EMULATOR_HOST}.`,
    );
  }
  if (
    process.env.GOOGLE_APPLICATION_CREDENTIALS
    || process.env.GOOGLE_APPLICATION_CREDENTIALS_JSON
  ) {
    throw new Error("Google service-account credentials must not be configured.");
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
}

function isExpectedAdminAccess(value, uid) {
  return value !== undefined
    && value.uid === uid
    && value.status === "active"
    && value.schemaVersion === 1
    && Array.isArray(value.permissions)
    && value.permissions.length === EXPECTED_PERMISSIONS.length
    && EXPECTED_PERMISSIONS.every((permission) => value.permissions.includes(permission));
}

async function main() {
  validateEnvironment();

  const { initializeApp, deleteApp } = require("firebase-admin/app");
  const { getAuth } = require("firebase-admin/auth");
  const {
    FieldValue,
    getFirestore,
  } = require("firebase-admin/firestore");

  const app = initializeApp({ projectId: PROJECT_ID });
  try {
    const auth = getAuth(app);
    let user;
    let createdUser = false;

    try {
      user = await auth.getUserByEmail(ADMIN_EMAIL);
      if (user.disabled || !user.emailVerified) {
        throw new Error(
          `The existing test account ${ADMIN_EMAIL} must be enabled and email-verified.`,
        );
      }
    } catch (error) {
      if (error.code !== "auth/user-not-found") {
        throw error;
      }

      user = await auth.createUser({
        email: ADMIN_EMAIL,
        displayName: ADMIN_DISPLAY_NAME,
        emailVerified: true,
        disabled: false,
      });
      createdUser = true;
      console.log(`Created the local Auth Emulator account ${ADMIN_EMAIL}.`);
    }

    const db = getFirestore(app);
    const accessRef = db.collection("efmg2AdminAccess").doc(user.uid);
    const profileRef = db.collection("users").doc(user.uid);

    await db.runTransaction(async (transaction) => {
      const [accessSnapshot, profileSnapshot] = await Promise.all([
        transaction.get(accessRef),
        transaction.get(profileRef),
      ]);

      if (
        accessSnapshot.exists
        && !isExpectedAdminAccess(accessSnapshot.data(), user.uid)
      ) {
        throw new Error(
          "Existing EFMG admin access differs from the exact isolated family and treasury ledger fixture; no document was changed.",
        );
      }
      if (
        profileSnapshot.exists
        && (
          profileSnapshot.data().id !== user.uid
          || profileSnapshot.data().role !== "user"
        )
      ) {
        throw new Error(
          "Existing user profile is not a role=user test profile; no document was changed.",
        );
      }

      const now = FieldValue.serverTimestamp();
      if (!accessSnapshot.exists) {
        transaction.create(accessRef, {
          uid: user.uid,
          status: "active",
          permissions: [...EXPECTED_PERMISSIONS],
          schemaVersion: 1,
          createdAt: now,
          updatedAt: now,
          createdBy: "families-isolated-emulator-bootstrap",
          reason: "Local-only family management and treasury ledger read test account",
        });
      }

      if (!profileSnapshot.exists) {
        transaction.create(profileRef, {
          id: user.uid,
          name: ADMIN_DISPLAY_NAME,
          avatar: "",
          bio: "",
          followersCount: 0,
          followingCount: 0,
          postsCount: 0,
          role: "user",
        });
      }
    });

    const accessSnapshot = await accessRef.get();
    const profileSnapshot = await profileRef.get();
    if (
      !isExpectedAdminAccess(accessSnapshot.data(), user.uid)
      || profileSnapshot.data()?.role !== "user"
    ) {
      throw new Error("Post-bootstrap verification failed.");
    }

    console.log(
      `${createdUser ? "Initialized" : "Reused"} ${ADMIN_EMAIL} (uid ${user.uid})`,
    );
    console.log("Verified role=user and exactly families.manage plus treasury.ledger.read.");
  } finally {
    await deleteApp(app);
  }
}

main().catch((error) => {
  console.error("Isolated test administrator bootstrap failed:");
  console.error(error.message);
  process.exitCode = 1;
});
