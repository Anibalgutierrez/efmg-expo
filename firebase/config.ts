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

// Local-only: emulators are opt-in and restricted to demo-* projects.
if (process.env.EXPO_PUBLIC_USE_EMULATORS === 'true') {
  const projectId = firebaseConfig.projectId;

  if (typeof projectId !== 'string' || !projectId.startsWith('demo-')) {
    throw new Error(
      'EXPO_PUBLIC_USE_EMULATORS=true requires EXPO_PUBLIC_FIREBASE_PROJECT_ID to start with "demo-". Aborting Firebase initialization.'
    );
  }

  const globalState = globalThis as {
    __efmgEmulatorsConnected?: boolean;
    __efmgFunctionsEmulator?: ReturnType<typeof getFunctions>;
  };

  // Guards against duplicate connections on hot reload.
  if (!globalState.__efmgEmulatorsConnected) {
    connectAuthEmulator(auth, 'http://127.0.0.1:9099', { disableWarnings: true });
    connectFirestoreEmulator(db, '127.0.0.1', 8080);
    globalState.__efmgEmulatorsConnected = true;
  }

  const functions = getFunctions(app);
  if (globalState.__efmgFunctionsEmulator !== functions) {
    connectFunctionsEmulator(functions, '127.0.0.1', 5001);
    globalState.__efmgFunctionsEmulator = functions;
  }
}

export const storage =
  getStorage(app);