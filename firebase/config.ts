import { initializeApp } from 'firebase/app';
import { getStorage } from 'firebase/storage';
import { connectAuthEmulator, getAuth } from 'firebase/auth';
import { connectFirestoreEmulator, getFirestore } from 'firebase/firestore';
import { connectFunctionsEmulator, getFunctions } from 'firebase/functions';

const firebaseConfig = {
  apiKey:
    process.env.EXPO_PUBLIC_FIREBASE_API_KEY,

  authDomain:
    process.env.EXPO_PUBLIC_FIREBASE_AUTH_DOMAIN,

  databaseURL:
    process.env.EXPO_PUBLIC_FIREBASE_DATABASE_URL,

  projectId:
    process.env.EXPO_PUBLIC_FIREBASE_PROJECT_ID,

  storageBucket:
    process.env.EXPO_PUBLIC_FIREBASE_STORAGE_BUCKET,

  messagingSenderId:
    process.env.EXPO_PUBLIC_FIREBASE_MESSAGING_SENDER_ID,

  appId:
    process.env.EXPO_PUBLIC_FIREBASE_APP_ID,
};

const app =
  initializeApp(firebaseConfig);

export const auth =
  getAuth(app);

export const db =
  getFirestore(app);

const ISOLATED_FAMILIES_PROJECT = 'demo-efmg-families-isolated';
const ISOLATED_AUTH_EMULATOR_PORT = 19099;
const ISOLATED_FUNCTIONS_EMULATOR_PORT = 5001;

function getEmulatorPort(
  value: string | undefined,
  variableName: string,
  defaultPort: number,
): number {
  if (value === undefined) return defaultPort;

  if (!/^\d+$/.test(value)) {
    throw new Error(`${variableName} must be an integer between 1 and 65535.`);
  }

  const port = Number(value);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`${variableName} must be an integer between 1 and 65535.`);
  }

  return port;
}

// Local-only: emulators are opt-in and restricted to demo-* projects.
if (process.env.EXPO_PUBLIC_USE_EMULATORS === 'true') {
  const projectId = firebaseConfig.projectId;

  if (typeof projectId !== 'string' || !projectId.startsWith('demo-')) {
    throw new Error(
      'EXPO_PUBLIC_USE_EMULATORS=true requires EXPO_PUBLIC_FIREBASE_PROJECT_ID to start with "demo-". Aborting Firebase initialization.'
    );
  }

  const authEmulatorPort = getEmulatorPort(
    process.env.EXPO_PUBLIC_FIREBASE_AUTH_EMULATOR_PORT,
    'EXPO_PUBLIC_FIREBASE_AUTH_EMULATOR_PORT',
    9099,
  );
  const firestoreEmulatorPort = getEmulatorPort(
    process.env.EXPO_PUBLIC_FIRESTORE_EMULATOR_PORT,
    'EXPO_PUBLIC_FIRESTORE_EMULATOR_PORT',
    8080,
  );
  const functionsEmulatorPort = getEmulatorPort(
    process.env.EXPO_PUBLIC_FUNCTIONS_EMULATOR_PORT,
    'EXPO_PUBLIC_FUNCTIONS_EMULATOR_PORT',
    5001,
  );

  const globalState = globalThis as {
    __efmgEmulatorsConnected?: boolean;
    __efmgAuthEmulatorPort?: number;
    __efmgFirestoreEmulatorHost?: string;
    __efmgFirestoreEmulatorPort?: number;
    __efmgFunctionsEmulator?: ReturnType<typeof getFunctions>;
    __efmgFunctionsEmulatorPort?: number;
  };

  // Guards against duplicate connections on hot reload.
  if (!globalState.__efmgEmulatorsConnected) {
    connectAuthEmulator(auth, `http://127.0.0.1:${authEmulatorPort}`, { disableWarnings: true });
    const firestoreEmulatorHost = '127.0.0.1';
    connectFirestoreEmulator(db, firestoreEmulatorHost, firestoreEmulatorPort);
    globalState.__efmgFirestoreEmulatorHost = firestoreEmulatorHost;
    globalState.__efmgFirestoreEmulatorPort = firestoreEmulatorPort;
    globalState.__efmgEmulatorsConnected = true;
    globalState.__efmgAuthEmulatorPort = authEmulatorPort;
  } else {
    globalState.__efmgFirestoreEmulatorHost ??= '127.0.0.1';
    globalState.__efmgFirestoreEmulatorPort ??= firestoreEmulatorPort;
  }

  const functions = getFunctions(app);
  if (globalState.__efmgFunctionsEmulator !== functions) {
    connectFunctionsEmulator(functions, '127.0.0.1', functionsEmulatorPort);
    globalState.__efmgFunctionsEmulator = functions;
    globalState.__efmgFunctionsEmulatorPort = functionsEmulatorPort;
  }
}

export function isIsolatedFamiliesEmulatorEnvironment(): boolean {
  const globalState = globalThis as {
    __efmgEmulatorsConnected?: boolean;
    __efmgAuthEmulatorPort?: number;
    __efmgFunctionsEmulator?: ReturnType<typeof getFunctions>;
    __efmgFunctionsEmulatorPort?: number;
  };

  return process.env.EXPO_PUBLIC_USE_EMULATORS === 'true'
    && process.env.EXPO_PUBLIC_FIREBASE_PROJECT_ID === ISOLATED_FAMILIES_PROJECT
    && app.options.projectId === ISOLATED_FAMILIES_PROJECT
    && getEmulatorPort(
      process.env.EXPO_PUBLIC_FIREBASE_AUTH_EMULATOR_PORT,
      'EXPO_PUBLIC_FIREBASE_AUTH_EMULATOR_PORT',
      9099,
    ) === ISOLATED_AUTH_EMULATOR_PORT
    && getEmulatorPort(
      process.env.EXPO_PUBLIC_FUNCTIONS_EMULATOR_PORT,
      'EXPO_PUBLIC_FUNCTIONS_EMULATOR_PORT',
      5001,
    ) === ISOLATED_FUNCTIONS_EMULATOR_PORT
    && globalState.__efmgEmulatorsConnected === true
    && globalState.__efmgAuthEmulatorPort === ISOLATED_AUTH_EMULATOR_PORT
    && globalState.__efmgFunctionsEmulator === getFunctions(app)
    && globalState.__efmgFunctionsEmulatorPort === ISOLATED_FUNCTIONS_EMULATOR_PORT;
}

export function getFirestoreEmulatorEndpointForDiagnostics(): {
  host: string;
  port: number;
} | null {
  const globalState = globalThis as {
    __efmgEmulatorsConnected?: boolean;
    __efmgFirestoreEmulatorHost?: string;
    __efmgFirestoreEmulatorPort?: number;
  };

  if (
    globalState.__efmgEmulatorsConnected !== true
    || !globalState.__efmgFirestoreEmulatorHost
    || !globalState.__efmgFirestoreEmulatorPort
  ) {
    return null;
  }

  return {
    host: globalState.__efmgFirestoreEmulatorHost,
    port: globalState.__efmgFirestoreEmulatorPort,
  };
}

export const storage =
  getStorage(app);
