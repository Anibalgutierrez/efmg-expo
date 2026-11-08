import { Timestamp, getFirestore, type Firestore } from 'firebase-admin/firestore';
import { HttpsError, onCall } from 'firebase-functions/v2/https';
import { summarizeFamilyLedger, type FamilyLedgerSummary } from './family-summary';
import { loadAndValidateFamilyLedger } from './ledger-state';

export type FamilySummaryDiagnosticStatus =
  | 'match'
  | 'missing_state'
  | 'missing_summary'
  | 'mismatch'
  | 'invalid_summary'
  | 'ledger_invalid';

export interface SerializedFamilySummary {
  debtCents: number;
  creditCents: number;
  openChargeCount: number;
  nextDueAt: string | null;
}

export interface StoredFamilySummary extends SerializedFamilySummary {
  revision: number;
  updatedAt: string;
}

export interface FamilySummaryDifference {
  field: keyof SerializedFamilySummary;
  expected: number | string | null;
  stored: number | string | null;
}

export interface FamilySummaryDiagnostic {
  status: FamilySummaryDiagnosticStatus;
  familyId: string;
  familyExists: boolean;
  stateExists: boolean;
  stateRevision: number | null;
  expected: SerializedFamilySummary | null;
  stored: StoredFamilySummary | null;
  differences: FamilySummaryDifference[];
  notes: string[];
}

const COMPARED_FIELDS: readonly (keyof SerializedFamilySummary)[] = [
  'debtCents',
  'creditCents',
  'openChargeCount',
  'nextDueAt',
];

export function requireAdmin(request: { auth?: { uid: string; token: Record<string, unknown> } }): void {
  if (!request.auth || request.auth.token.admin !== true) {
    throw new HttpsError('permission-denied', 'An administrator claim is required.');
  }
}

function requireFamilyId(data: unknown): string {
  const familyId = data && typeof data === 'object' && !Array.isArray(data)
    ? (data as Record<string, unknown>).familyId
    : undefined;
  if (
    typeof familyId !== 'string'
    || familyId.trim().length === 0
    || familyId.length > 200
    || familyId.includes('/')
  ) {
    throw new HttpsError('invalid-argument', 'familyId is invalid.');
  }
  return familyId.trim();
}

function serializeExpected(summary: FamilyLedgerSummary): SerializedFamilySummary {
  return {
    debtCents: summary.debtCents,
    creditCents: summary.creditCents,
    openChargeCount: summary.openChargeCount,
    nextDueAt: summary.nextDueAt ? summary.nextDueAt.toDate().toISOString() : null,
  };
}

function isNonNegativeSafeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

// Returns the parsed stored summary, or the list of problems found. Never repairs anything.
function parseStoredSummary(
  raw: unknown,
  stateRevision: number,
): { stored: StoredFamilySummary } | { problems: string[] } {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { problems: ['summary must be a map.'] };
  }
  const summary = raw as Record<string, unknown>;
  const problems: string[] = [];
  for (const field of ['debtCents', 'creditCents', 'openChargeCount'] as const) {
    if (!isNonNegativeSafeInteger(summary[field])) {
      problems.push(`${field} must be a non-negative safe integer.`);
    }
  }
  if (summary.nextDueAt !== null && !(summary.nextDueAt instanceof Timestamp)) {
    problems.push('nextDueAt must be a timestamp or null.');
  }
  if (!(summary.updatedAt instanceof Timestamp)) {
    problems.push('updatedAt must be a timestamp.');
  }
  if (!isNonNegativeSafeInteger(summary.revision)) {
    problems.push('revision must be a non-negative safe integer.');
  } else if (summary.revision !== stateRevision) {
    problems.push(
      `summary revision ${summary.revision} does not match state revision ${stateRevision}.`,
    );
  }
  if (
    isNonNegativeSafeInteger(summary.openChargeCount)
    && isNonNegativeSafeInteger(summary.debtCents)
    && ((summary.openChargeCount === 0) !== (summary.debtCents === 0))
  ) {
    problems.push('openChargeCount and debtCents are inconsistent.');
  }
  if (
    isNonNegativeSafeInteger(summary.openChargeCount)
    && ((summary.openChargeCount === 0) !== (summary.nextDueAt === null))
  ) {
    problems.push('openChargeCount and nextDueAt are inconsistent.');
  }
  if (problems.length > 0) return { problems };

  return {
    stored: {
      debtCents: summary.debtCents as number,
      creditCents: summary.creditCents as number,
      openChargeCount: summary.openChargeCount as number,
      nextDueAt: summary.nextDueAt ? (summary.nextDueAt as Timestamp).toDate().toISOString() : null,
      revision: summary.revision as number,
      updatedAt: (summary.updatedAt as Timestamp).toDate().toISOString(),
    },
  };
}

function compareSummaries(
  expected: SerializedFamilySummary,
  stored: SerializedFamilySummary,
): FamilySummaryDifference[] {
  return COMPARED_FIELDS
    .filter((field) => expected[field] !== stored[field])
    .map((field) => ({ field, expected: expected[field], stored: stored[field] }));
}

function isLedgerDataError(error: unknown): error is HttpsError {
  return error instanceof HttpsError
    && (error.code === 'failed-precondition' || error.code === 'invalid-argument');
}

// Strictly read-only: a readOnly transaction gives a consistent snapshot and rejects any write.
export async function diagnoseFamilySummaryHandler(
  request: { auth?: { uid: string; token: Record<string, unknown> }; data: unknown },
  db: Firestore = getFirestore(),
): Promise<FamilySummaryDiagnostic> {
  requireAdmin(request);
  const familyId = requireFamilyId(request.data);
  return diagnoseFamilySummaryById(db, familyId);
}

// Shared read-only core; callers are responsible for authorization.
export async function diagnoseFamilySummaryById(
  db: Firestore,
  familyId: string,
): Promise<FamilySummaryDiagnostic> {
  return db.runTransaction(async (transaction) => {
    const familySnapshot = await transaction.get(db.collection('families').doc(familyId));
    const base = {
      familyId,
      familyExists: familySnapshot.exists,
      stateExists: false,
      stateRevision: null as number | null,
      expected: null as SerializedFamilySummary | null,
      stored: null as StoredFamilySummary | null,
      differences: [] as FamilySummaryDifference[],
      notes: [] as string[],
    };
    if (!familySnapshot.exists) {
      base.notes.push('The family document does not exist.');
    }

    let expected: SerializedFamilySummary;
    let stateSnapshot;
    try {
      const ledger = await loadAndValidateFamilyLedger(transaction, db, familyId);
      stateSnapshot = ledger.familyLedgerStateSnapshot;
      expected = serializeExpected(summarizeFamilyLedger(ledger, familyId));
    } catch (error) {
      if (!isLedgerDataError(error)) throw error;
      base.notes.push(error.message);
      return { status: 'ledger_invalid' as const, ...base };
    }

    base.expected = expected;
    base.stateExists = stateSnapshot.exists;
    if (!stateSnapshot.exists) {
      base.notes.push('familyLedgerStates does not exist; expected values come from the ledger, not from zero.');
      return { status: 'missing_state' as const, ...base };
    }

    const state = stateSnapshot.data() ?? {};
    const stateRevision = state.revision as number;
    base.stateRevision = stateRevision;
    if (state.summary === undefined) {
      base.notes.push('familyLedgerStates has no summary block.');
      return { status: 'missing_summary' as const, ...base };
    }

    const parsed = parseStoredSummary(state.summary, stateRevision);
    if ('problems' in parsed) {
      base.notes.push(...parsed.problems);
      return { status: 'invalid_summary' as const, ...base };
    }
    base.stored = parsed.stored;
    base.differences = compareSummaries(expected, parsed.stored);
    return {
      status: base.differences.length === 0 ? 'match' as const : 'mismatch' as const,
      ...base,
    };
  }, { readOnly: true });
}

export const diagnoseFamilySummary = onCall(
  (request) => diagnoseFamilySummaryHandler(request),
);
