"use strict";

const EXPECTED_PROJECT_ID = "demo-efmg-treasury";
const EXPECTED_AUTH_HOSTS = new Set([
  "127.0.0.1:9099",
  "localhost:9099",
  "[::1]:9099",
]);
const EXPECTED_FIRESTORE_HOSTS = new Set([
  "127.0.0.1:8080",
  "localhost:8080",
  "[::1]:8080",
]);

function validateEnvironment() {
  const emulatorHost = process.env.FIREBASE_AUTH_EMULATOR_HOST;
  const projectId = process.env.GCLOUD_PROJECT;

  if (!emulatorHost || !EXPECTED_AUTH_HOSTS.has(emulatorHost)) {
    throw new Error(
      "Ejecución bloqueada: Auth Emulator debe estar en localhost:9099.",
    );
  }

  const firestoreHost = process.env.FIRESTORE_EMULATOR_HOST;
  if (!firestoreHost || !EXPECTED_FIRESTORE_HOSTS.has(firestoreHost)) {
    throw new Error(
      "Ejecución bloqueada: Firestore Emulator debe estar en localhost:8080.",
    );
  }

  if (projectId !== EXPECTED_PROJECT_ID) {
    throw new Error(
      `Ejecución bloqueada: el proyecto debe ser ${EXPECTED_PROJECT_ID}.`,
    );
  }

  const configuredEmails = process.env.EFMG_INITIAL_ADMIN_EMAILS;

  if (!configuredEmails) {
    throw new Error(
      "Faltan los dos correos en EFMG_INITIAL_ADMIN_EMAILS.",
    );
  }

  const emails = configuredEmails
    .split(";")
    .map((email) => email.trim())
    .filter(Boolean);

  if (emails.length !== 2) {
    throw new Error(
      "Se requieren exactamente dos correos separados por punto y coma.",
    );
  }

  return emails;
}

async function main() {
  const emails = validateEnvironment();

  const { initializeApp, deleteApp } = require("firebase-admin/app");
  const { getAuth } = require("firebase-admin/auth");
  const { getFirestore } = require("firebase-admin/firestore");

  const { bootstrapInitialAdmins } = require(
    "../lib/access/admin-bootstrap.js",
  );

  const app = initializeApp({
    projectId: EXPECTED_PROJECT_ID,
  });

  try {
    const auth = getAuth(app);
    const db = getFirestore(app);

    console.log("Proyecto:", EXPECTED_PROJECT_ID);
    console.log("Destino: Firebase Auth Emulator (localhost:9099)");
    console.log("Cuentas que se verificarán:");

    for (const email of emails) {
      console.log(" -", email);
    }

    const result = await bootstrapInitialAdmins(auth, db, emails);

    console.log("");
    console.log("Inicialización completada y verificada.");

    for (const account of result) {
      console.log(` - ${account.email} | UID: ${account.uid}`);
    }
  } finally {
    await deleteApp(app);
  }
}

main().catch((error) => {
  console.error("");
  console.error("INICIALIZACIÓN CANCELADA:");
  console.error(error.message);
  process.exitCode = 1;
});
