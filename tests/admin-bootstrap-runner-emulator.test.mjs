import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";

const require = createRequire(
  new URL("../functions/package.json", import.meta.url),
);

const { initializeApp, deleteApp } = require("firebase-admin/app");
const { getAuth } = require("firebase-admin/auth");
const { getFirestore } = require("firebase-admin/firestore");

const SCRIPT = "functions/scripts/bootstrap-initial-admins.cjs";
const PROJECT = "demo-efmg-treasury";
const localAuthHosts = new Set(["127.0.0.1:9099", "localhost:9099", "[::1]:9099"]);
const localFirestoreHosts = new Set(["127.0.0.1:8080", "localhost:8080", "[::1]:8080"]);
const configuredAuthHost = process.env.FIREBASE_AUTH_EMULATOR_HOST;
const configuredFirestoreHost = process.env.FIRESTORE_EMULATOR_HOST;
if (configuredAuthHost && !localAuthHosts.has(configuredAuthHost)) {
  throw new Error("Tests must only connect to the local Auth Emulator.");
}
if (configuredFirestoreHost && !localFirestoreHosts.has(configuredFirestoreHost)) {
  throw new Error("Tests must only connect to the local Firestore Emulator.");
}
if (process.env.GCLOUD_PROJECT && process.env.GCLOUD_PROJECT !== PROJECT) {
  throw new Error(`Tests require the isolated project ${PROJECT}.`);
}
const emulatorsAvailable = Boolean(
  configuredAuthHost
  && configuredFirestoreHost,
);

function runRunner(overrides = {}) {
  return spawnSync(process.execPath, [SCRIPT], {
    encoding: "utf8",
    env: {
      ...process.env,
      GCLOUD_PROJECT: PROJECT,
      EFMG_INITIAL_ADMIN_EMAILS: "",
      ...overrides,
    },
  });
}

test(
  "el ejecutor protegido requiere Auth y Firestore Emulator y conserva claims",
  { skip: !emulatorsAvailable },
  async () => {
    // 1. Rechazar un servidor que no sea local.
    const remoteHost = runRunner({
      FIREBASE_AUTH_EMULATOR_HOST: "example.com:9099",
    });

    assert.notEqual(remoteHost.status, 0);
    assert.match(remoteHost.stderr, /debe estar en localhost/);

    const remoteFirestoreHost = runRunner({
      FIRESTORE_EMULATOR_HOST: "example.com:8080",
    });
    assert.notEqual(remoteFirestoreHost.status, 0);
    assert.match(remoteFirestoreHost.stderr, /Firestore Emulator/);

    // 2. Rechazar un proyecto diferente.
    const wrongProject = runRunner({
      GCLOUD_PROJECT: "futbolguemes",
    });

    assert.notEqual(wrongProject.status, 0);
    assert.match(wrongProject.stderr, /proyecto debe ser/);

    // 3. Rechazar una cantidad incorrecta de correos.
    const wrongEmailCount = runRunner({
      EFMG_INITIAL_ADMIN_EMAILS: "una-cuenta@example.com",
    });

    assert.notEqual(wrongEmailCount.status, 0);
    assert.match(wrongEmailCount.stderr, /exactamente dos correos/);

    // 4. Probar el recorrido correcto con dos cuentas ficticias.
    const app = initializeApp(
      { projectId: PROJECT },
      "admin-bootstrap-runner-test",
    );

    const auth = getAuth(app);
    const db = getFirestore(app);
    const createdUsers = [];

    try {
      const suffix = `${Date.now()}-${Math.random()
        .toString(36)
        .slice(2)}`;

      const adminA = await auth.createUser({
        email: `runner-a-${suffix}@example.com`,
        emailVerified: true,
      });
      createdUsers.push(adminA.uid);

      const adminB = await auth.createUser({
        email: `runner-b-${suffix}@example.com`,
        emailVerified: true,
      });
      createdUsers.push(adminB.uid);

      const success = runRunner({
        EFMG_INITIAL_ADMIN_EMAILS:
          `${adminA.email};${adminB.email}`,
      });

      assert.equal(
        success.status,
        0,
        `El ejecutor falló:\n${success.stdout}\n${success.stderr}`,
      );

      assert.match(
        success.stdout,
        /Inicialización completada y verificada/,
      );

      assert.equal(
        (await auth.getUser(adminA.uid)).customClaims,
        undefined,
      );

      assert.equal(
        (await auth.getUser(adminB.uid)).customClaims,
        undefined,
      );
      for (const uid of createdUsers) {
        assert.equal((await db.collection("efmg2AdminAccess").doc(uid).get()).exists, true);
      }
    } finally {
      await Promise.all(
        createdUsers.flatMap((uid) => [
          auth.deleteUser(uid).catch(() => undefined),
          db.collection("efmg2AdminAccess").doc(uid).delete().catch(() => undefined),
          db.collection("accessAudit").doc(`initial-admin-${uid}`).delete().catch(() => undefined),
        ]),
      );

      await deleteApp(app);
    }
  },
);
