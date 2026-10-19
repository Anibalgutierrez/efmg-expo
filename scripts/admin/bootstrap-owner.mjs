#!/usr/bin/env node

import { isDeepStrictEqual, parseArgs } from 'node:util';
import { createInterface } from 'node:readline/promises';
import { stdin, stdout } from 'node:process';

import { applicationDefault, initializeApp } from 'firebase-admin/app';
import { getAuth } from 'firebase-admin/auth';
import { getFirestore } from 'firebase-admin/firestore';

// Deliberately fixed to the project inspected for this repository. Changing this
// value requires an explicit code review; the script never reads .env or gcloud's
// active project to choose a target.
const EXPECTED_PROJECT_ID = 'futbolguemes';
const PROFILE_KEYS = [
  'id',
  'name',
  'avatar',
  'bio',
  'followersCount',
  'followingCount',
  'postsCount',
  'role',
];

const { values, positionals } = parseArgs({
  args: process.argv.slice(2),
  options: {
    project: { type: 'string' },
    uid: { type: 'string' },
    apply: { type: 'boolean', default: false },
    'confirm-project': { type: 'string' },
    'confirm-uid': { type: 'string' },
    help: { type: 'boolean', default: false },
  },
  strict: true,
});

function usage() {
  console.info(`
Dry run (reads Auth and Firestore only):
  node scripts/admin/bootstrap-owner.mjs --project ${EXPECTED_PROJECT_ID} --uid UID_VERIFICADO

Apply (requires repeated project/UID confirmation and an interactive terminal):
  node scripts/admin/bootstrap-owner.mjs --project ${EXPECTED_PROJECT_ID} --uid UID_VERIFICADO --apply --confirm-project ${EXPECTED_PROJECT_ID} --confirm-uid UID_VERIFICADO
`);
}

function fail(message) {
  throw new SafeAbortError(message);
}

class SafeAbortError extends Error {}

function isValidProfile(profile, uid) {
  if (!profile || typeof profile !== 'object') return false;

  const keys = Object.keys(profile).sort();
  const expectedKeys = [...PROFILE_KEYS].sort();
  return isDeepStrictEqual(keys, expectedKeys)
    && profile.id === uid
    && profile.role === 'user'
    && typeof profile.name === 'string'
    && profile.name.length <= 120
    && typeof profile.avatar === 'string'
    && profile.avatar.length <= 2048
    && typeof profile.bio === 'string'
    && profile.bio.length <= 500
    && Number.isInteger(profile.followersCount)
    && profile.followersCount >= 0
    && Number.isInteger(profile.followingCount)
    && profile.followingCount >= 0
    && Number.isInteger(profile.postsCount)
    && profile.postsCount >= 0;
}

async function confirmInteractive(projectId, uid) {
  if (!stdin.isTTY || !stdout.isTTY) {
    fail('Apply mode requires an interactive terminal for the final confirmation.');
  }

  const prompt = createInterface({ input: stdin, output: stdout });
  try {
    const answer = await prompt.question(
      `Confirm the exclusive writer window and type exactly: BOOTSTRAP ${projectId}/${uid} EXCLUSIVE-WRITER-WINDOW\n> `,
    );
    if (answer !== `BOOTSTRAP ${projectId}/${uid} EXCLUSIVE-WRITER-WINDOW`) {
      fail('Confirmation did not match; no changes were made.');
    }
  } finally {
    prompt.close();
  }
}

async function main() {
  if (values.help) {
    usage();
    return;
  }

  if (positionals.length > 0) fail('Unexpected positional arguments.');

  const projectId = values.project;
  const uid = values.uid;
  if (!projectId || !uid) fail('Both --project and --uid are required.');
  if (projectId !== EXPECTED_PROJECT_ID) {
    fail(`Refusing project mismatch. This script is pinned to ${EXPECTED_PROJECT_ID}.`);
  }
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(uid)) fail('UID format is invalid.');

  if (values.apply) {
    if (values['confirm-project'] !== projectId) {
      fail('--apply requires --confirm-project matching --project.');
    }
    if (values['confirm-uid'] !== uid) {
      fail('--apply requires --confirm-uid matching --uid.');
    }
  } else if (values['confirm-project'] || values['confirm-uid']) {
    fail('Confirmation flags are only valid together with --apply.');
  }

  if (process.env.GOOGLE_APPLICATION_CREDENTIALS) {
    fail('GOOGLE_APPLICATION_CREDENTIALS is set. This procedure requires the verified standard ADC context; no credential path was logged.');
  }

  const app = initializeApp({
    credential: applicationDefault(),
    projectId: EXPECTED_PROJECT_ID,
  }, 'efmg-owner-bootstrap');

  try {
    const auth = getAuth(app);
    const db = getFirestore(app);

    let account;
    try {
      account = await auth.getUser(uid);
    } catch {
      fail('Could not find the specified Auth UID in the pinned project.');
    }

    if (account.uid !== uid) fail('Auth returned a different UID; aborting.');
    if (account.disabled) fail('The Auth account is disabled; aborting.');
    if (!account.providerData.some(({ providerId }) => providerId === 'google.com')) {
      fail('The Auth account is not linked to Google; aborting.');
    }
    if (account.customClaims?.admin === true) {
      fail('The account already has the admin custom claim; investigate manually.');
    }

    const profileRef = db.collection('users').doc(uid);
    const profileSnapshot = await profileRef.get();
    if (!profileSnapshot.exists) {
      fail('The profile does not exist. Sign in to the app first; this script never creates profiles.');
    }

    const profile = profileSnapshot.data();
    if (!isValidProfile(profile, uid)) {
      fail('The profile has an unexpected shape or role; no changes were made.');
    }

    console.info(`Project: ${projectId}`);
    console.info(`UID: ${uid}`);
    console.info('Auth provider: Google');
    console.info(`Current profile role: ${profile.role}`);
    console.info('Planned changes: profile role -> admin; add admin:true while preserving other custom claims.');

    if (!values.apply) {
      console.info('Dry run complete. No writes were made.');
      return;
    }

    await confirmInteractive(projectId, uid);

    const originalClaims = structuredClone(account.customClaims ?? {});

    // Detect changes made while the operator reviewed the preflight. Firebase
    // Auth has no compare-and-set API for custom claims, so an exclusive
    // single-writer window is still mandatory through the following write.
    let accountBeforeWrite;
    try {
      accountBeforeWrite = await auth.getUser(uid);
    } catch {
      fail('Could not re-read Auth before writing; no changes were made.');
    }
    if (accountBeforeWrite.uid !== uid
      || accountBeforeWrite.disabled
      || !accountBeforeWrite.providerData.some(({ providerId }) => providerId === 'google.com')) {
      fail('Auth account state changed during preflight; no changes were made.');
    }
    const claimsBeforeWrite = structuredClone(accountBeforeWrite.customClaims ?? {});
    if (!isDeepStrictEqual(claimsBeforeWrite, originalClaims)) {
      fail('Custom claims changed during preflight; no changes were made. Reconcile manually.');
    }

    const desiredClaims = { ...claimsBeforeWrite, admin: true };

    // All checks are complete. Update the profile first so an Auth failure
    // cannot grant claim-based admin access; the two services are not atomic.
    try {
      await db.runTransaction(async (transaction) => {
        const current = await transaction.get(profileRef);
        if (!current.exists() || !isDeepStrictEqual(current.data(), profile)) {
          fail('Profile changed after preflight; no changes were made.');
        }
        transaction.update(profileRef, { role: 'admin' });
      });
    } catch (error) {
      if (error instanceof SafeAbortError) throw error;
      console.error('Firestore profile update failed or its result is uncertain. Auth claims were not written. Inspect both systems manually before retrying.');
      process.exitCode = 1;
      return;
    }

    try {
      await auth.setCustomUserClaims(uid, desiredClaims);
    } catch {
      console.error('PARTIAL STATE: Firestore role update returned success; Auth claim update failed or its result is uncertain. No rollback, follow-up write, or automatic retry was attempted. Reconcile both systems manually before retrying.');
      process.exitCode = 1;
      return;
    }

    console.info('Both write calls returned success. Auth and Firestore are not an atomic transaction; verify both states manually. Sign out/in or force-refresh the owner ID token before testing claim-based access.');
  } finally {
    await app.delete();
  }
}

main().catch((error) => {
  // Do not print SDK error objects or arbitrary SDK messages: they may expose
  // request details. Only print messages created by this script.
  if (error instanceof SafeAbortError) {
    console.error(`Bootstrap aborted: ${error.message}`);
  } else {
    console.error('Bootstrap aborted due to an SDK or system error. No detailed error was logged; inspect the state manually before retrying.');
  }
  process.exitCode = 1;
});
