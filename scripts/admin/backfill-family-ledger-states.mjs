#!/usr/bin/env node

import { parseArgs } from 'node:util';
import { createInterface } from 'node:readline/promises';
import { stdin, stdout } from 'node:process';

const EXPECTED_PROJECT_ID = 'futbolguemes';
const PAGE_SIZE = 400;

const { values, positionals } = parseArgs({
  args: process.argv.slice(2),
  options: {
    project: { type: 'string' },
    apply: { type: 'boolean', default: false },
    'confirm-project': { type: 'string' },
    help: { type: 'boolean', default: false },
  },
  strict: true,
});

class SafeAbortError extends Error {}

function fail(message) {
  throw new SafeAbortError(message);
}

function usage() {
  console.info(`
Dry run:
  node scripts/admin/backfill-family-ledger-states.mjs --project ${EXPECTED_PROJECT_ID}

Apply (requires repeated project confirmation and an interactive terminal):
  node scripts/admin/backfill-family-ledger-states.mjs --project ${EXPECTED_PROJECT_ID} --apply --confirm-project ${EXPECTED_PROJECT_ID}
`);
}

async function confirmApply() {
  if (!stdin.isTTY || !stdout.isTTY) {
    fail('Apply mode requires an interactive terminal for the final confirmation.');
  }
  const prompt = createInterface({ input: stdin, output: stdout });
  try {
    const expected = `BACKFILL familyLedgerStates ${EXPECTED_PROJECT_ID}`;
    const answer = await prompt.question(`Type exactly: ${expected}\n> `);
    if (answer !== expected) fail('Confirmation did not match; no changes were made.');
  } finally {
    prompt.close();
  }
}

async function readFamilyPage(db, cursor) {
  let query = db.collection('families')
    .orderBy(FieldPath.documentId())
    .limit(PAGE_SIZE);
  if (cursor) query = query.startAfter(cursor);
  return query.get();
}

async function processPage(db, families, apply) {
  if (!apply) {
    const states = await Promise.all(families.docs.map((family) => (
      db.collection('familyLedgerStates').doc(family.id).get()
    )));
    const omitted = states.filter((state) => state.exists).length;
    return { created: 0, omitted, wouldCreate: states.length - omitted };
  }

  return db.runTransaction(async (transaction) => {
    const refs = families.docs.map((family) => (
      db.collection('familyLedgerStates').doc(family.id)
    ));
    const states = await Promise.all(refs.map((ref) => transaction.get(ref)));
    let created = 0;
    let omitted = 0;
    for (let index = 0; index < families.docs.length; index += 1) {
      if (states[index].exists) {
        omitted += 1;
        continue;
      }
      transaction.create(refs[index], {
        familyId: families.docs[index].id,
        revision: 0,
        updatedAt: FieldValue.serverTimestamp(),
      });
      created += 1;
    }
    return { created, omitted, wouldCreate: 0 };
  });
}

async function main() {
  if (values.help) {
    usage();
    return;
  }
  if (positionals.length > 0) fail('Unexpected positional arguments.');
  if (values.project !== EXPECTED_PROJECT_ID) {
    fail(`Pass --project ${EXPECTED_PROJECT_ID}; this script is pinned to that project.`);
  }
  if (values.apply && values['confirm-project'] !== EXPECTED_PROJECT_ID) {
    fail('--apply requires --confirm-project futbolguemes.');
  }
  if (!values.apply && values['confirm-project']) {
    fail('--confirm-project is only valid together with --apply.');
  }
  if (process.env.GOOGLE_APPLICATION_CREDENTIALS) {
    fail('GOOGLE_APPLICATION_CREDENTIALS is set; no credential path was logged.');
  }
  if (process.env.FIRESTORE_EMULATOR_HOST) {
    fail('Refusing to run while FIRESTORE_EMULATOR_HOST is set.');
  }
  if (values.apply) await confirmApply();

  const [{ applicationDefault, initializeApp }, {
    FieldPath,
    FieldValue,
    getFirestore,
  }] = await Promise.all([
    import('firebase-admin/app'),
    import('firebase-admin/firestore'),
  ]);
  const app = initializeApp({
    credential: applicationDefault(),
    projectId: EXPECTED_PROJECT_ID,
  }, 'efmg-family-ledger-state-backfill');
  const db = getFirestore(app);
  let cursor;
  let scanned = 0;
  let created = 0;
  let omitted = 0;
  let wouldCreate = 0;

  while (true) {
    const families = await readFamilyPage(db, cursor);
    if (families.empty) break;
    const result = await processPage(db, families, values.apply);
    scanned += families.size;
    created += result.created;
    omitted += result.omitted;
    wouldCreate += result.wouldCreate;
    cursor = families.docs[families.docs.length - 1];
    if (families.size < PAGE_SIZE) break;
  }

  console.info(`Project: ${EXPECTED_PROJECT_ID}`);
  console.info(`Mode: ${values.apply ? 'apply' : 'dry run'}`);
  console.info(`Families scanned: ${scanned}`);
  console.info(`Documents created: ${created}`);
  console.info(`Documents omitted (already existed): ${omitted}`);
  if (!values.apply) console.info(`Documents that would be created: ${wouldCreate}`);
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
