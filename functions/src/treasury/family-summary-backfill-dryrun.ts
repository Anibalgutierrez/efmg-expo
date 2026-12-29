import {
  FieldPath,
  FieldValue,
  getFirestore,
  type Firestore,
  type Query,
} from 'firebase-admin/firestore';
import { HttpsError, onCall } from 'firebase-functions/v2/https';
import { requireEFMGAdminPermission } from '../access/access-authorization';
import {
  diagnoseFamilySummaryById,
  type FamilySummaryDiagnosticStatus,
  type FamilySummaryDifference,
  type SerializedFamilySummary,
  type StoredFamilySummary,
} from './family-summary-diagnostic';
import { summarizeFamilyLedger, type FamilyLedgerSummary } from './family-summary';
import { loadAndValidateFamilyLedger } from './ledger-state';

const MOVEMENT_COLLECTIONS = [
  'charges',
  'payments',
  'paymentAllocations',
  'paymentReversals',
  'paymentAllocationReversals',
] as const;

const DEFAULT_PAGE_SIZE = 300;
const MAX_PAGE_SIZE = 500;
const DEFAULT_MAX_FAMILIES = 2_000;
const MAX_MAX_FAMILIES = 20_000;
const READ_CONCURRENCY = 5;

export interface FamilySummaryBackfillDryRunOptions {
  pageSize?: number;
  maxFamilies?: number;
}

export interface FamilyDryRunEntry {
  familyId: string;
  status: FamilySummaryDiagnosticStatus;
  familyExists: boolean;
  archived: boolean;
  hasMovements: boolean;
  stateExists: boolean;
  stateRevision: number | null;
  expected: SerializedFamilySummary | null;
  stored: StoredFamilySummary | null;
  differences: FamilySummaryDifference[];
  notes: string[];
}

export interface FamilyDryRunReadError {
  familyId: string;
  message: string;
}

export interface FamilySummaryBackfillDryRunReport {
  dryRun: true;
  startedAt: string;
  finishedAt: string;
  durationMs: number;
  truncated: boolean;
  totalFamilies: number;
  counts: Record<FamilySummaryDiagnosticStatus, number>;
  aggregateExpected: { debtCents: number; creditCents: number; familiesIncluded: number } | null;
  archivedFamilies: string[];
  familiesWithoutMovements: string[];
  orphanFamilies: string[];
  unattributableDocuments: Record<string, number>;
  familiesWithErrors: FamilyDryRunEntry[];
  differences: FamilyDryRunEntry[];
  readErrors: FamilyDryRunReadError[];
  warnings: string[];
}

interface Discovered {
  familyIds: Set<string>;
  withMovements: Set<string>;
  archived: Set<string>;
  familyDocs: Set<string>;
  unattributable: Record<string, number>;
  truncated: boolean;
}

function boundedInteger(value: unknown, fallback: number, min: number, max: number, name: string): number {
  if (value === undefined) return fallback;
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min || value > max) {
    throw new HttpsError('invalid-argument', `${name} must be an integer between ${min} and ${max}.`);
  }
  return value;
}

// Pages by document id so the scan is stable and bounded; only the requested fields are read.
async function forEachPage(
  base: Query,
  pageSize: number,
  fields: string[],
  onDoc: (id: string, data: FirebaseFirestore.DocumentData) => boolean | void,
): Promise<void> {
  let cursor: string | undefined;
  for (;;) {
    let query = base.orderBy(FieldPath.documentId()).select(...fields).limit(pageSize);
    if (cursor !== undefined) query = query.startAfter(cursor);
    const page = await query.get();
    for (const doc of page.docs) {
      if (onDoc(doc.id, doc.data()) === false) return;
    }
    if (page.size < pageSize) return;
    cursor = page.docs[page.docs.length - 1].id;
  }
}

async function discoverFamilies(
  db: Firestore,
  pageSize: number,
  maxFamilies: number,
): Promise<Discovered> {
  const found: Discovered = {
    familyIds: new Set(),
    withMovements: new Set(),
    archived: new Set(),
    familyDocs: new Set(),
    unattributable: {},
    truncated: false,
  };
  const add = (familyId: string): boolean => {
    if (!found.familyIds.has(familyId) && found.familyIds.size >= maxFamilies) {
      found.truncated = true;
      return false;
    }
    found.familyIds.add(familyId);
    return true;
  };

  await forEachPage(db.collection('families'), pageSize, ['status'], (id, data) => {
    if (!add(id)) return false;
    found.familyDocs.add(id);
    if (data.status === 'archived') found.archived.add(id);
    return true;
  });
  await forEachPage(db.collection('familyLedgerStates'), pageSize, [], (id) => add(id));
  for (const collection of MOVEMENT_COLLECTIONS) {
    await forEachPage(db.collection(collection), pageSize, ['familyId'], (id, data) => {
      const familyId = data.familyId;
      if (typeof familyId !== 'string' || familyId.length === 0 || familyId.includes('/')) {
        found.unattributable[collection] = (found.unattributable[collection] ?? 0) + 1;
        return true;
      }
      if (!add(familyId)) return false;
      found.withMovements.add(familyId);
      return true;
    });
  }
  return found;
}

function emptyCounts(): Record<FamilySummaryDiagnosticStatus, number> {
  return {
    match: 0,
    missing_state: 0,
    missing_summary: 0,
    mismatch: 0,
    invalid_summary: 0,
    ledger_invalid: 0,
  };
}

type BackfillRequest = { auth?: { uid: string }; data: unknown };

interface ParsedOptions {
  pageSize: number;
  maxFamilies: number;
  mode: 'dry-run' | 'apply' | undefined;
  confirm: unknown;
  resumeAfterFamilyId: string | undefined;
}

function parseOptions(data: unknown): ParsedOptions {
  const raw = data && typeof data === 'object' && !Array.isArray(data)
    ? data as Record<string, unknown>
    : {};
  if (raw.mode !== undefined && raw.mode !== 'dry-run' && raw.mode !== 'apply') {
    throw new HttpsError('invalid-argument', 'mode must be dry-run or apply.');
  }
  if (
    raw.resumeAfterFamilyId !== undefined
    && (typeof raw.resumeAfterFamilyId !== 'string' || raw.resumeAfterFamilyId.length === 0)
  ) {
    throw new HttpsError('invalid-argument', 'resumeAfterFamilyId is invalid.');
  }
  return {
    pageSize: boundedInteger(raw.pageSize, DEFAULT_PAGE_SIZE, 1, MAX_PAGE_SIZE, 'pageSize'),
    maxFamilies: boundedInteger(raw.maxFamilies, DEFAULT_MAX_FAMILIES, 1, MAX_MAX_FAMILIES, 'maxFamilies'),
    mode: raw.mode as 'dry-run' | 'apply' | undefined,
    confirm: raw.confirm,
    resumeAfterFamilyId: raw.resumeAfterFamilyId as string | undefined,
  };
}

// Strictly read-only: every family is read in a readOnly transaction and nothing is ever written.
// A missing mode means dry-run; "apply" is never accepted here.
export async function runFamilySummaryBackfillDryRun(
  request: BackfillRequest,
  db: Firestore = getFirestore(),
  now: () => number = Date.now,
): Promise<FamilySummaryBackfillDryRunReport> {
  await requireEFMGAdminPermission(request, 'treasury.diagnostics.read', db);
  const { pageSize, maxFamilies, mode } = parseOptions(request.data);
  if (mode === 'apply') {
    throw new HttpsError('invalid-argument', 'The dry-run tool does not accept mode apply.');
  }
  return (await collectDryRun(db, pageSize, maxFamilies, now)).report;
}

async function collectDryRun(
  db: Firestore,
  pageSize: number,
  maxFamilies: number,
  now: () => number,
): Promise<{ report: FamilySummaryBackfillDryRunReport; entries: FamilyDryRunEntry[] }> {
  const started = now();
  const discovered = await discoverFamilies(db, pageSize, maxFamilies);
  const familyIds = [...discovered.familyIds].sort();

  const entries: FamilyDryRunEntry[] = [];
  const readErrors: FamilyDryRunReadError[] = [];
  for (let index = 0; index < familyIds.length; index += READ_CONCURRENCY) {
    const batch = familyIds.slice(index, index + READ_CONCURRENCY);
    const results = await Promise.all(batch.map(async (familyId) => {
      try {
        const diagnostic = await diagnoseFamilySummaryById(db, familyId);
        const entry: FamilyDryRunEntry = {
          familyId,
          status: diagnostic.status,
          familyExists: diagnostic.familyExists,
          archived: discovered.archived.has(familyId),
          hasMovements: discovered.withMovements.has(familyId),
          stateExists: diagnostic.stateExists,
          stateRevision: diagnostic.stateRevision,
          expected: diagnostic.expected,
          stored: diagnostic.stored,
          differences: diagnostic.differences,
          notes: diagnostic.notes,
        };
        return entry;
      } catch (error) {
        readErrors.push({
          familyId,
          message: error instanceof Error ? error.message : 'Unknown read error.',
        });
        return null;
      }
    }));
    for (const entry of results) if (entry) entries.push(entry);
  }

  const counts = emptyCounts();
  let debt = 0;
  let credit = 0;
  let included = 0;
  let aggregateSafe = true;
  for (const entry of entries) {
    counts[entry.status] += 1;
    if (entry.status !== 'ledger_invalid' && entry.expected) {
      debt += entry.expected.debtCents;
      credit += entry.expected.creditCents;
      included += 1;
      if (!Number.isSafeInteger(debt) || !Number.isSafeInteger(credit)) aggregateSafe = false;
    }
  }

  const warnings: string[] = [
    'Each family is read in its own consistent readOnly transaction; the family list is paginated and is not a single global snapshot, so families created during the run may be missed.',
    'A missing familyLedgerStates document is never treated as zero; expected values always come from the ledger.',
  ];
  if (discovered.truncated) {
    warnings.push(`Discovery stopped at maxFamilies=${maxFamilies}; the report is incomplete.`);
  }
  if (!aggregateSafe) warnings.push('Aggregate totals exceed the safe integer range and were omitted.');
  const unattributableTotal = Object.values(discovered.unattributable).reduce((a, b) => a + b, 0);
  if (unattributableTotal > 0) {
    warnings.push(`${unattributableTotal} movement documents have no usable familyId and cannot be attributed to a family.`);
  }
  if (readErrors.length > 0) {
    warnings.push(`${readErrors.length} families could not be read and are not classified.`);
  }

  const finished = now();
  const report: FamilySummaryBackfillDryRunReport = {
    dryRun: true,
    startedAt: new Date(started).toISOString(),
    finishedAt: new Date(finished).toISOString(),
    durationMs: finished - started,
    truncated: discovered.truncated,
    totalFamilies: entries.length,
    counts,
    aggregateExpected: aggregateSafe
      ? { debtCents: debt, creditCents: credit, familiesIncluded: included }
      : null,
    archivedFamilies: entries.filter((e) => e.archived).map((e) => e.familyId),
    familiesWithoutMovements: entries
      .filter((e) => e.familyExists && !e.hasMovements && !e.stateExists)
      .map((e) => e.familyId),
    orphanFamilies: entries.filter((e) => !e.familyExists).map((e) => e.familyId),
    unattributableDocuments: discovered.unattributable,
    familiesWithErrors: entries.filter(
      (e) => e.status === 'ledger_invalid' || e.status === 'invalid_summary',
    ),
    differences: entries.filter((e) => e.status === 'mismatch'),
    readErrors,
    warnings,
  };
  return { report, entries };
}

export type FamilyApplyOutcome = 'repaired' | 'skipped' | 'failed';

export type FamilyApplyReason =
  | 'already_match'
  | 'manual_review'
  | 'no_movements'
  | 'family_missing'
  | 'state_changed'
  | 'ledger_invalid_now'
  | 'initialized_state_revision_0'
  | 'summary_added_to_existing_state'
  | 'error';

export interface FamilyApplyResult {
  familyId: string;
  diagnosedStatus: FamilySummaryDiagnosticStatus;
  outcome: FamilyApplyOutcome;
  reason: FamilyApplyReason;
  detail?: string;
}

export interface FamilySummaryBackfillApplyReport {
  mode: 'apply';
  startedAt: string;
  finishedAt: string;
  diagnosis: FamilySummaryBackfillDryRunReport;
  resumedAfterFamilyId: string | null;
  // Ordered by familyId. Pass the last processed id as resumeAfterFamilyId to continue; re-running is also safe.
  results: FamilyApplyResult[];
  counts: { repaired: number; skipped: number; failed: number };
  lastProcessedFamilyId: string | null;
}

export const APPLY_CONFIRMATION = 'APPLY_FAMILY_SUMMARY_BACKFILL';
const REPAIRABLE: readonly FamilySummaryDiagnosticStatus[] = ['missing_state', 'missing_summary'];

// Repairs one family atomically. Everything is re-read and re-validated inside the transaction.
// - missing_state: creates familyLedgerStates with revision 0. The ledger treats a missing state as
//   revision 0 (validateFamilyLedgerState), so revision 0 is the exact equivalent of "never mutated
//   under the serialized model"; the next mutation moves it to 1. No revision is invented.
// - missing_summary: only adds the summary block; the existing revision, updatedAt and updatedBy are untouched.
async function repairFamily(
  db: Firestore,
  entry: FamilyDryRunEntry,
  updatedBy: string,
): Promise<FamilyApplyResult> {
  const base = { familyId: entry.familyId, diagnosedStatus: entry.status };
  return db.runTransaction(async (transaction): Promise<FamilyApplyResult> => {
    const familySnapshot = await transaction.get(db.collection('families').doc(entry.familyId));
    let ledger;
    let expected: FamilyLedgerSummary;
    try {
      ledger = await loadAndValidateFamilyLedger(transaction, db, entry.familyId);
      expected = summarizeFamilyLedger(ledger, entry.familyId);
    } catch (error) {
      if (
        error instanceof HttpsError
        && (error.code === 'failed-precondition' || error.code === 'invalid-argument')
      ) {
        return { ...base, outcome: 'skipped', reason: 'ledger_invalid_now', detail: error.message };
      }
      throw error;
    }

    const stateSnapshot = ledger.familyLedgerStateSnapshot;
    const currentStatus: FamilySummaryDiagnosticStatus = !stateSnapshot.exists
      ? 'missing_state'
      : stateSnapshot.data()?.summary === undefined ? 'missing_summary' : 'mismatch';
    const currentRevision = stateSnapshot.exists ? stateSnapshot.data()?.revision : null;
    if (
      currentStatus !== entry.status
      || (entry.status === 'missing_summary' && currentRevision !== entry.stateRevision)
    ) {
      return { ...base, outcome: 'skipped', reason: 'state_changed' };
    }

    const stateRef = db.collection('familyLedgerStates').doc(entry.familyId);
    if (entry.status === 'missing_state') {
      if (!familySnapshot.exists) return { ...base, outcome: 'skipped', reason: 'family_missing' };
      if (!entry.hasMovements) return { ...base, outcome: 'skipped', reason: 'no_movements' };
      transaction.create(stateRef, {
        familyId: entry.familyId,
        revision: 0,
        updatedAt: FieldValue.serverTimestamp(),
        updatedBy,
        summary: toStoredSummary(expected, 0),
      });
      return { ...base, outcome: 'repaired', reason: 'initialized_state_revision_0' };
    }

    transaction.update(stateRef, { summary: toStoredSummary(expected, currentRevision as number) });
    return { ...base, outcome: 'repaired', reason: 'summary_added_to_existing_state' };
  });
}

function toStoredSummary(summary: FamilyLedgerSummary, revision: number) {
  return {
    debtCents: summary.debtCents,
    creditCents: summary.creditCents,
    openChargeCount: summary.openChargeCount,
    nextDueAt: summary.nextDueAt,
    revision,
    updatedAt: FieldValue.serverTimestamp(),
  };
}

// Prepared, not exported from index.ts. Writes only happen with mode "apply" plus the explicit confirmation.
export async function runFamilySummaryBackfillApply(
  request: BackfillRequest,
  db: Firestore = getFirestore(),
  now: () => number = Date.now,
): Promise<FamilySummaryBackfillApplyReport> {
  await requireEFMGAdminPermission(request, 'treasury.summaries.backfill', db);
  const options = parseOptions(request.data);
  if (options.mode !== 'apply' || options.confirm !== APPLY_CONFIRMATION) {
    throw new HttpsError(
      'invalid-argument',
      `Apply requires mode "apply" and confirm "${APPLY_CONFIRMATION}".`,
    );
  }
  const started = now();
  const updatedBy = `family-summary-backfill:${request.auth?.uid ?? 'unknown'}`;
  const { report, entries } = await collectDryRun(db, options.pageSize, options.maxFamilies, now);

  const results: FamilyApplyResult[] = [];
  for (const entry of entries) {
    if (options.resumeAfterFamilyId !== undefined && entry.familyId <= options.resumeAfterFamilyId) continue;
    const base = { familyId: entry.familyId, diagnosedStatus: entry.status };
    if (entry.status === 'match') {
      results.push({ ...base, outcome: 'skipped', reason: 'already_match' });
    } else if (!REPAIRABLE.includes(entry.status)) {
      results.push({ ...base, outcome: 'skipped', reason: 'manual_review' });
    } else if (entry.status === 'missing_state' && !entry.familyExists) {
      results.push({ ...base, outcome: 'skipped', reason: 'family_missing' });
    } else if (entry.status === 'missing_state' && !entry.hasMovements) {
      results.push({ ...base, outcome: 'skipped', reason: 'no_movements' });
    } else {
      try {
        results.push(await repairFamily(db, entry, updatedBy));
      } catch (error) {
        results.push({
          ...base,
          outcome: 'failed',
          reason: 'error',
          detail: error instanceof Error ? error.message : 'Unknown error.',
        });
      }
    }
  }

  const count = (outcome: FamilyApplyOutcome) => results.filter((r) => r.outcome === outcome).length;
  return {
    mode: 'apply',
    startedAt: new Date(started).toISOString(),
    finishedAt: new Date(now()).toISOString(),
    diagnosis: report,
    resumedAfterFamilyId: options.resumeAfterFamilyId ?? null,
    results,
    counts: { repaired: count('repaired'), skipped: count('skipped'), failed: count('failed') },
    lastProcessedFamilyId: results.length > 0 ? results[results.length - 1].familyId : null,
  };
}

// Intentionally not exported from index.ts until the implementation is reviewed.
export const backfillFamilySummariesDryRun = onCall(
  { timeoutSeconds: 540 },
  (request) => runFamilySummaryBackfillDryRun(request),
);

// Intentionally not exported from index.ts: apply must not be reachable from the app yet.
export const backfillFamilySummariesApply = onCall(
  { timeoutSeconds: 540 },
  (request) => runFamilySummaryBackfillApply(request),
);
