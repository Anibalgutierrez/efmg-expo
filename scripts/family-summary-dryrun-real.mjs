#!/usr/bin/env node
// Read-only DRY-RUN of the family summary diagnostic (runFamilySummaryBackfillDryRun).
//
// Authentication: Application Default Credentials (gcloud auth application-default login),
// to be set up by the operator before a real run. This script never logs in by itself.
//
// requireAdmin vs IAM: requireAdmin only checks the `admin` claim of a callable request, and this
// script builds that request locally, so it is NOT a security boundary here. The Admin SDK bypasses
// Firestore Rules; the real access control is the IAM role of the ADC identity. The read-only
// guarantee therefore comes from this script: it only allows the dry-run function, rejects APPLY,
// and hands it a Firestore wrapper that exposes read operations only (see createReadOnlyDb).
import { createRequire } from 'node:module';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const EXPECTED_PROJECT = 'futbolguemes';
export const READ_ONLY_FLAG = '--i-understand-read-only';

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, '..');
const requireFromFunctions = createRequire(path.join(repoRoot, 'functions', 'package.json'));

const WRITE_METHODS = new Set([
  'set', 'create', 'update', 'delete', 'add', 'batch', 'bulkWriter', 'recursiveDelete',
]);

export class UsageError extends Error {}

export function parseArgs(argv) {
  const options = {
    project: undefined,
    readOnlyAck: false,
    mode: undefined,
    out: undefined,
    maxFamilies: undefined,
    pageSize: undefined,
  };
  const valueOf = (index, name) => {
    const value = argv[index + 1];
    if (value === undefined || value.startsWith('--')) throw new UsageError(`${name} requires a value.`);
    return value;
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (/apply/i.test(arg)) throw new UsageError('APPLY is not supported by this script.');
    if (arg === READ_ONLY_FLAG) options.readOnlyAck = true;
    else if (arg === '--project') { options.project = valueOf(i, arg); i += 1; }
    else if (arg === '--mode') { options.mode = valueOf(i, arg); i += 1; }
    else if (arg === '--out') { options.out = valueOf(i, arg); i += 1; }
    else if (arg === '--max-families') { options.maxFamilies = Number(valueOf(i, arg)); i += 1; }
    else if (arg === '--page-size') { options.pageSize = Number(valueOf(i, arg)); i += 1; }
    else throw new UsageError(`Unknown argument: ${arg}`);
    if (/apply/i.test(String(argv[i]))) throw new UsageError('APPLY is not supported by this script.');
  }
  if (options.mode !== undefined && options.mode !== 'dry-run') {
    throw new UsageError('Only --mode dry-run is supported.');
  }
  if (options.project !== EXPECTED_PROJECT) {
    throw new UsageError(`--project ${EXPECTED_PROJECT} is required.`);
  }
  if (!options.readOnlyAck) throw new UsageError(`${READ_ONLY_FLAG} is required.`);
  return options;
}

export function resolveOutputDir(out) {
  const dir = path.resolve(out ?? path.join(os.homedir(), 'efmg-reports'));
  const relative = path.relative(repoRoot, dir);
  if (relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative))) {
    throw new UsageError('The report must be saved outside the repository.');
  }
  return dir;
}

// Allowlist wrapper. Only collection() and a forced-readOnly runTransaction() are reachable;
// references can only be narrowed and read; transactions can only get(). Real Firestore objects are
// never handed back to the caller (the `firestore` back-reference is blocked), so no write path remains.
export function createReadOnlyDb(realDb) {
  const targets = new WeakMap();
  const blocked = (what) => () => { throw new Error(`Blocked by read-only wrapper: ${what}`); };
  const unwrap = (value) => (targets.has(value) ? targets.get(value) : value);

  // Snapshots carry a writable `ref` (and `query`/`parent`); expose data only.
  const BLOCKED_PROPS = new Set([
    'firestore', '_firestore', 'ref', 'query', 'parent', 'listDocuments', 'listCollections',
    'onSnapshot', 'withConverter',
  ]);
  const wrapDocSnapshot = (snapshot) => new Proxy(snapshot, {
    get(_obj, prop) {
      if (typeof prop === 'string' && BLOCKED_PROPS.has(prop)) return blocked(`snapshot.${prop}`)();
      const value = snapshot[prop];
      return typeof value === 'function' ? value.bind(snapshot) : value;
    },
    set: blocked('property assignment'),
  });
  const wrapQuerySnapshot = (snapshot) => {
    const docs = snapshot.docs.map(wrapDocSnapshot);
    return new Proxy(snapshot, {
      get(_obj, prop) {
        if (prop === 'docs') return docs;
        if (prop === 'forEach') return (callback, thisArg) => docs.forEach(callback, thisArg);
        if (typeof prop === 'string' && BLOCKED_PROPS.has(prop)) return blocked(`snapshot.${prop}`)();
        const value = snapshot[prop];
        return typeof value === 'function' ? value.bind(snapshot) : value;
      },
      set: blocked('property assignment'),
    });
  };
  const wrapResult = (result) => {
    if (result === null || typeof result !== 'object') return result;
    if (typeof result.then === 'function') return result.then(wrapResult);
    if (Array.isArray(result.docs)) return wrapQuerySnapshot(result);
    if (typeof result.data === 'function' && 'exists' in result) return wrapDocSnapshot(result);
    if (typeof result.get === 'function') return wrapRef(result);
    return result;
  };

  const wrapRef = (target) => {
    const proxy = new Proxy(target, {
      get(_obj, prop) {
        if (typeof prop === 'string' && BLOCKED_PROPS.has(prop)) return blocked(String(prop))();
        if (typeof prop === 'string' && WRITE_METHODS.has(prop)) return blocked(prop);
        const value = target[prop];
        if (typeof value !== 'function') return value;
        return (...args) => wrapResult(value.apply(target, args.map(unwrap)));
      },
      set: blocked('property assignment'),
      defineProperty: blocked('defineProperty'),
      deleteProperty: blocked('deleteProperty'),
    });
    targets.set(proxy, target);
    return proxy;
  };

  const wrapTransaction = (tx) => ({
    get: (...args) => wrapResult(tx.get(...args.map(unwrap))),
    set: blocked('transaction.set'),
    create: blocked('transaction.create'),
    update: blocked('transaction.update'),
    delete: blocked('transaction.delete'),
  });

  return Object.freeze({
    collection: (name) => wrapRef(realDb.collection(name)),
    runTransaction: (fn) => realDb.runTransaction((tx) => fn(wrapTransaction(tx)), { readOnly: true }),
    doc: blocked('doc'),
    batch: blocked('batch'),
    bulkWriter: blocked('bulkWriter'),
    recursiveDelete: blocked('recursiveDelete'),
    collectionGroup: blocked('collectionGroup'),
  });
}

function createRealDb(env) {
  if (env.FIRESTORE_EMULATOR_HOST) {
    throw new UsageError('FIRESTORE_EMULATOR_HOST is set; refusing to run a real dry-run against an emulator.');
  }
  const { getApps, initializeApp } = requireFromFunctions('firebase-admin/app');
  const { getFirestore } = requireFromFunctions('firebase-admin/firestore');
  if (getApps().length === 0) initializeApp({ projectId: EXPECTED_PROJECT });
  return getFirestore();
}

export async function run(argv, { env = process.env, createDb, now = () => new Date() } = {}) {
  const options = parseArgs(argv);
  const outDir = resolveOutputDir(options.out);
  const { runFamilySummaryBackfillDryRun } = requireFromFunctions('./lib/treasury/family-summary-backfill-dryrun.js');

  const db = createReadOnlyDb(createDb ? await createDb() : createRealDb(env));
  const data = { mode: 'dry-run' };
  if (options.maxFamilies !== undefined) data.maxFamilies = options.maxFamilies;
  if (options.pageSize !== undefined) data.pageSize = options.pageSize;
  const request = { auth: { uid: 'local-dry-run-script', token: { admin: true } }, data };

  const report = await runFamilySummaryBackfillDryRun(request, db);

  fs.mkdirSync(outDir, { recursive: true });
  const file = path.join(outDir, `family-summary-dryrun-${now().toISOString().replace(/[:.]/g, '-')}.json`);
  fs.writeFileSync(
    file,
    JSON.stringify({ project: EXPECTED_PROJECT, mode: 'dry-run', report }, null, 2),
    { flag: 'wx' },
  );
  return { file, report };
}

const invokedDirectly = process.argv[1]
  && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url;

if (invokedDirectly) {
  run(process.argv.slice(2))
    .then(({ file, report }) => {
      console.log(`DRY-RUN complete. Families: ${report.totalFamilies}. Truncated: ${report.truncated}.`);
      console.log(JSON.stringify(report.counts));
      console.log(`Report saved to ${file}`);
    })
    .catch((error) => {
      console.error(error instanceof UsageError ? `Usage error: ${error.message}` : `Failed: ${error.message}`);
      process.exitCode = 1;
    });
}
