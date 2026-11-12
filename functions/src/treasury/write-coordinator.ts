import { createHash } from 'node:crypto';
import { FieldPath, FieldValue, Timestamp, type DocumentReference, type DocumentSnapshot, type Firestore, type Transaction } from 'firebase-admin/firestore';
import { HttpsError } from 'firebase-functions/v2/https';

export { HttpsError, Timestamp };
export type Json = null | boolean | number | string | Timestamp | Json[] | { [key: string]: Json };
export type RevisionSet = { globalRevision: number; families: { familyId: string; revision: number }[] };
export type QueryOptions = {
  readonly orderBy: readonly string[];
  readonly orderDirection: readonly ('asc' | 'desc')[];
  readonly limit: number;
};

export type QueryResult = {
  readonly documents: readonly { readonly id: string; readonly data: Json }[];
  readonly truncated: boolean;
};

export type ReadPort = {
  readonly get: (resource: string, id: string) => Promise<Json | null>;
  readonly query: (
    resource: string,
    filters: readonly [string, '==', unknown][],
    options: QueryOptions
  ) => Promise<QueryResult>;
};

export type PlanWrite = { kind: 'create' | 'update'; resource: string; id: string; value: { [key: string]: Json } };

export type PrepareResult = {
  readonly writes: readonly PlanWrite[];
  readonly businessOutcome: Json | null;
  readonly replayKind: 'none' | 'legacy';
  readonly affectedFamilies: readonly string[];
  readonly ledgerStates?: Readonly<Record<string, Json>>;
};

export type Plan = { writes: PlanWrite[] };
export type Scope = { global: boolean; families: string[] };

// Only trusted server composition supplies these capabilities; they are never request data.
export interface TrustedOperation {
  scope: string;
  allowNoFamilies: boolean;
  readResources: readonly string[];
  writeResources: readonly string[];
  parse(input: unknown): Json;
  authorize(read: ReadPort, actor: string, command: Json): Promise<void>;
  prepare(read: ReadPort, command: Json): Promise<PrepareResult>;
  scopeOf(resource: string, before: Json | null, after: Json, command: Json): Scope;
}

export interface TrustedComposition {
  resources: Readonly<Record<string, string>>;
  globalResources: readonly string[];
  operations: Readonly<Record<string, TrustedOperation>>;
}

export interface TrustedServerContext {
  readonly authenticatedUid: string;
}

const GLOBAL = 'treasuryWriteCoordinator/global';
const FAMILIES = 'familyWriteRevisions';
const FAMILY_LEDGER_STATES = 'familyLedgerStates';
const OPERATIONS = 'treasuryWriteOperations';
const RECEIPTS = 'treasuryWriteReceipts';
const MAX_FAMILIES = 100;
const MAX_WRITES = 100;
// Per transaction attempt: application safeguards, not Firestore read-count limits.
// Firestore separately enforces a 10 MiB request limit and a 270-second transaction limit
// (60-second idle timeout); these budgets do not replace those limits.
// The total includes adapter reads and all internal document reads, per attempt.
const MAX_ADAPTER_READS = 32;
const MAX_TRANSACTION_READS = 128;

// globalRevision covers only resources classified as global by the trusted policies.
// Every covered change must use this coordinator; it is not the correction barrier.
function error(code: 'invalid-argument' | 'failed-precondition', message: string): never {
  throw new HttpsError(code, message);
}

export function id(value: unknown, code: 'invalid-argument' | 'failed-precondition' = 'invalid-argument'): string {
  if (typeof value !== 'string' || value.length < 1 || value.length > 128 || value.trim() !== value
    || value.includes('/') || value === '.' || value === '..' || /^__.*__$/.test(value)
    || /[\u0000-\u001f\u007f]/.test(value)
    || /(?:[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff])/.test(value)) {
    return error(code, 'Invalid identifier.');
  }
  return value;
}

export function fields(value: unknown, keys: readonly string[], code: 'invalid-argument' | 'failed-precondition'): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)
    || (Object.getPrototypeOf(value) !== Object.prototype && Object.getPrototypeOf(value) !== null)) {
    return error(code, 'Invalid object.');
  }
  const descriptors = Object.getOwnPropertyDescriptors(value);
  const found = Reflect.ownKeys(value);
  if (found.length !== keys.length || found.some((key) => (
    typeof key !== 'string' || !keys.includes(key) || !descriptors[key]?.enumerable
    || !('value' in descriptors[key])
  ))) return error(code, 'Invalid object fields.');
  return value as Record<string, unknown>;
}

function integer(value: unknown, code: 'invalid-argument' | 'failed-precondition'): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0 || Object.is(value, -0)) {
    return error(code, 'Invalid revision.');
  }
  return value;
}

export function array(value: unknown, code: 'invalid-argument' | 'failed-precondition', max: number): unknown[] {
  if (!Array.isArray(value) || Object.getPrototypeOf(value) !== Array.prototype || value.length > max
    || Reflect.ownKeys(value).length !== value.length + 1) return error(code, 'Invalid array.');
  const result: unknown[] = [];
  for (let i = 0; i < value.length; i += 1) {
    const descriptor = Object.getOwnPropertyDescriptor(value, String(i));
    if (!descriptor || !descriptor.enumerable || !('value' in descriptor)) return error(code, 'Invalid array.');
    result.push(descriptor.value);
  }
  return result;
}

function normalized(value: unknown, code: 'invalid-argument' | 'failed-precondition'): RevisionSet {
  const data = fields(value, ['globalRevision', 'families'], code);
  const families = array(data.families, code, MAX_FAMILIES).map((entry) => {
    const item = fields(entry, ['familyId', 'revision'], code);
    return { familyId: id(item.familyId, code), revision: integer(item.revision, code) };
  }).sort((a, b) => a.familyId < b.familyId ? -1 : a.familyId > b.familyId ? 1 : 0);
  if (families.some((item, index) => index > 0 && item.familyId === families[index - 1].familyId)) {
    return error(code, 'Duplicate family.');
  }
  return { globalRevision: integer(data.globalRevision, code), families };
}

// Version 2 encodes every value with an explicit type, so maps cannot impersonate timestamps.
function encode(input: unknown, depth = 0, seen = new Set<object>()): unknown[] {
  if (depth > 20) return error('invalid-argument', 'Payload too deep.');
  if (input === null) return ['null'];
  if (typeof input === 'string') return ['string', input];
  if (typeof input === 'boolean') return ['boolean', input];
  if (typeof input === 'number' && Number.isSafeInteger(input) && !Object.is(input, -0)) return ['integer', input];
  if (!input || typeof input !== 'object' || seen.has(input)) return error('invalid-argument', 'Invalid payload.');
  if (input instanceof Timestamp) {
    if (Object.getPrototypeOf(input) !== Timestamp.prototype) return error('invalid-argument', 'Invalid timestamp.');
    const descriptors = Object.getOwnPropertyDescriptors(input);
    if (Reflect.ownKeys(input).length !== 2
      || !descriptors._seconds?.enumerable || !('value' in descriptors._seconds)
      || !descriptors._nanoseconds?.enumerable || !('value' in descriptors._nanoseconds)) {
      return error('invalid-argument', 'Invalid timestamp fields.');
    }
    const seconds: unknown = descriptors._seconds.value;
    const nanos: unknown = descriptors._nanoseconds.value;
    if (typeof seconds !== 'number' || !Number.isSafeInteger(seconds) || Object.is(seconds, -0)
      || seconds < -62135596800 || seconds > 253402300799
      || typeof nanos !== 'number' || !Number.isInteger(nanos) || Object.is(nanos, -0)
      || nanos < 0 || nanos >= 1_000_000_000 || nanos % 1000 !== 0) {
      return error('invalid-argument', 'Timestamp must have valid, microsecond-aligned precision.');
    }
    return ['timestamp', seconds, nanos];
  }
  seen.add(input);
  let result: unknown[];
  if (Array.isArray(input)) {
    result = ['array', array(input, 'invalid-argument', 100).map((item) => encode(item, depth + 1, seen))];
  } else {
    const keys = Reflect.ownKeys(input);
    if (keys.length > 100 || keys.some((key) => typeof key !== 'string')) return error('invalid-argument', 'Invalid payload keys.');
    const names = (keys as string[]).sort();
    const data = fields(input, names, 'invalid-argument');
    result = ['map', names.map((key) => [key, encode(data[key], depth + 1, seen)])];
  }
  seen.delete(input);
  return result;
}

function canonical(input: unknown): string {
  const result = JSON.stringify([2, encode(input)]);
  if (Buffer.byteLength(result, 'utf8') > 65536) return error('invalid-argument', 'Payload too large.');
  return result;
}

function copy(input: unknown): Json {
  if (input === null || typeof input === 'boolean' || typeof input === 'string' || typeof input === 'number') return input;
  if (input instanceof Timestamp) return Object.freeze(new Timestamp(input.seconds, input.nanoseconds));
  if (Array.isArray(input)) {
    const result = input.map(copy);
    Object.freeze(result);
    return result;
  }
  const result: { [key: string]: Json } = {};
  for (const [key, value] of Object.entries(input as Record<string, unknown>)) {
    Object.defineProperty(result, key, { value: copy(value), enumerable: true });
  }
  return Object.freeze(result);
}

function validatedCopy(input: unknown): Json {
  canonical(input);
  return copy(input);
}

function digest(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

function next(value: number): number {
  if (value === Number.MAX_SAFE_INTEGER) throw new HttpsError('resource-exhausted', 'Revision exhausted.');
  return value + 1;
}


function transactionReads(
  tx: Transaction,
  db: Firestore,
  resources: Readonly<Record<string, string>>,
  readResources: readonly string[]
) {
  const snapshots = new Map<string, Promise<DocumentSnapshot>>();
  const adapterPaths = new Set<string>();
  let exceeded = false;

  function check(): void {
    if (exceeded) {
      throw new HttpsError('resource-exhausted', 'Transaction read budget exceeded.');
    }
  }

  async function get(ref: DocumentReference, adapter = false): Promise<DocumentSnapshot> {
    check();

    const path = ref.path;

    if (
      (adapter && !adapterPaths.has(path) && adapterPaths.size >= MAX_ADAPTER_READS)
      || (!snapshots.has(path) && snapshots.size >= MAX_TRANSACTION_READS)
    ) {
      exceeded = true;
      check();
    }

    if (adapter) adapterPaths.add(path);

    let snapshot = snapshots.get(path);

    if (!snapshot) {
      snapshot = tx.get(ref);
      snapshots.set(path, snapshot);
    }

    return snapshot;
  }

  async function query(
    resource: string,
    filters: readonly [string, '==', unknown][],
    options: QueryOptions,
    adapter = false
  ): Promise<QueryResult> {
    check();

    if (!readResources.includes(resource)) {
      exceeded = true;
      check();
    }

    const collectionPath = resources[resource];

    if (!collectionPath) {
      exceeded = true;
      check();
    }

    let q = db.collection(collectionPath) as FirebaseFirestore.Query;

    for (const [field, op, value] of filters) {
      if (op !== '==') {
        exceeded = true;
        check();
      }

      q = q.where(field as string, op as FirebaseFirestore.WhereFilterOp, value);
    }

    for (let i = 0; i < options.orderBy.length; i += 1) {
      q = q.orderBy(options.orderBy[i] as string, options.orderDirection[i]);
    }

    if (!options.orderBy.includes('__name__')) {
      q = q.orderBy('__name__', 'asc');
    }

    // La consulta forma parte de la transacción.
    // El documento adicional permite detectar truncamiento.
    const snapshot = await tx.get(q.limit(options.limit + 1));
    const returnedDocs = snapshot.docs;
    const documents = returnedDocs.slice(0, options.limit);
    const truncated = returnedDocs.length > options.limit;

    // Contabilizar todos los documentos realmente leídos, incluido el
    // documento centinela. Los paths repetidos no consumen presupuesto.
    const returnedPaths = new Set(returnedDocs.map((doc) => doc.ref.path));
    const newSnapshotPaths = [...returnedPaths].filter((path) => !snapshots.has(path));
    const newAdapterPaths = adapter
      ? [...returnedPaths].filter((path) => !adapterPaths.has(path))
      : [];

    if (
      snapshots.size + newSnapshotPaths.length > MAX_TRANSACTION_READS
      || adapterPaths.size + newAdapterPaths.length > MAX_ADAPTER_READS
    ) {
      exceeded = true;
      check();
    }

    // Conservar los snapshots obtenidos por la consulta transaccional.
    // Así, una lectura posterior del mismo documento reutiliza el snapshot.
    for (const doc of returnedDocs) {
      const path = doc.ref.path;

      if (!snapshots.has(path)) {
        snapshots.set(path, Promise.resolve(doc));
      }

      if (adapter) {
        adapterPaths.add(path);
      }
    }

    if (truncated) {
      throw new HttpsError('failed-precondition', 'Ledger incomplete: query truncated.');
    }

    return {
      documents: documents.map((doc) => ({
        id: doc.id,
        data: validatedCopy(doc.data()),
      })),
      truncated: false,
    };
  }

  return { get, query, check };
}


async function revisions(read: ReturnType<typeof transactionReads>, db: Firestore, familyIds: string[]): Promise<RevisionSet> {
  const [global, ...snapshots] = await Promise.all([
    read.get(db.doc(GLOBAL)),
    ...familyIds.map((familyId) => read.get(db.collection(FAMILIES).doc(familyId))),
  ]);
  if (!global.exists) return error('failed-precondition', 'Missing global coordinator.');
  const g = fields(global.data(), ['schemaVersion', 'revision', 'status'], 'failed-precondition');
  if (g.schemaVersion !== 1 || g.status !== 'active') return error('failed-precondition', 'Invalid global coordinator.');
  return {
    globalRevision: integer(g.revision, 'failed-precondition'),
    families: snapshots.map((snapshot, index) => {
      if (!snapshot.exists) return error('failed-precondition', 'Missing family coordinator.');
      const item = fields(snapshot.data(), ['schemaVersion', 'familyId', 'revision'], 'failed-precondition');
      if (item.schemaVersion !== 1 || item.familyId !== familyIds[index]) return error('failed-precondition', 'Invalid family coordinator.');
      return { familyId: familyIds[index], revision: integer(item.revision, 'failed-precondition') };
    }),
  };
}

// The composition is bound once by trusted server code; request data cannot supply it.
export function bindCoordinator(db: Firestore, composition: TrustedComposition) {
  const resources = Object.freeze({ ...composition.resources });
  const globalResources = Object.freeze([...composition.globalResources]);
  const operations = Object.freeze(Object.fromEntries(Object.entries(composition.operations).map(([name, operation]) => [
    name,
    Object.freeze({
      ...operation,
      readResources: Object.freeze([...operation.readResources]),
      writeResources: Object.freeze([...operation.writeResources]),
    }),
  ])));
  for (const [name, path] of Object.entries(resources)) {
    id(name);
    id(path);
    if ([FAMILIES, OPERATIONS, RECEIPTS, 'treasuryWriteCoordinator'].includes(path)) {
      return error('failed-precondition', 'Reserved resource.');
    }
  }
  if (new Set(Object.values(resources)).size !== Object.keys(resources).length
    || new Set(globalResources).size !== globalResources.length
    || globalResources.some((resource) => !Object.hasOwn(resources, resource))) {
    return error('failed-precondition', 'Invalid resource registry.');
  }
  const scopes = new Set<string>();
  for (const [name, operation] of Object.entries(operations)) {
    id(name);
    id(operation.scope);
    if (typeof operation.allowNoFamilies !== 'boolean'
      || typeof operation.parse !== 'function' || typeof operation.prepare !== 'function'
      || typeof operation.authorize !== 'function' || typeof operation.scopeOf !== 'function'
      || scopes.has(operation.scope)
      || [...operation.readResources, ...operation.writeResources].some((resource) => !Object.hasOwn(resources, resource))
      || operation.writeResources.some((resource) => !operation.readResources.includes(resource))) {
      return error('failed-precondition', 'Invalid operation resource policy.');
    }
    scopes.add(operation.scope);
  }

  async function getRevisions(familyIds: readonly string[]): Promise<RevisionSet> {
    const input = normalized({
      globalRevision: 0,
      families: array(familyIds, 'invalid-argument', MAX_FAMILIES).map((familyId) => ({ familyId, revision: 0 })),
    }, 'invalid-argument');
    return db.runTransaction((tx) => revisions(transactionReads(tx, db, resources, []), db, input.families.map((entry) => entry.familyId)));
  }

  // The trusted coordinator result includes the business outcome and replay kind.
  type CoordinatorRunResult = {
    readonly operationId: string;
    readonly created: boolean;
    readonly revisions: RevisionSet;
    readonly businessOutcome: Json | null;
    readonly replayKind: 'none' | 'legacy' | 'receipt';
  };

  // The trusted composition must obtain this identity from server authentication.
  async function run(context: TrustedServerContext, input: unknown): Promise<CoordinatorRunResult> {
    if (arguments.length !== 2) return error('invalid-argument', 'Unexpected arguments.');
    const actor = id(fields(context, ['authenticatedUid'], 'failed-precondition').authenticatedUid, 'failed-precondition');
    const request = fields(input, ['kind', 'idempotencyKey', 'command', 'expected'], 'invalid-argument');
    const kind = id(request.kind);
    const key = id(request.idempotencyKey);
    const operation = (Object.hasOwn(operations, kind) ? operations[kind] : undefined)
      ?? error('invalid-argument', 'Unknown operation.');
    const command = validatedCopy(operation.parse(request.command));
    const expected = normalized(request.expected, 'invalid-argument');
    const operationId = digest(JSON.stringify([operation.scope, key]));
    const fingerprint = digest(canonical([2, operation.scope, actor, kind, command]));
    const operationRef = db.collection(OPERATIONS).doc(operationId);
    const receiptRef = db.collection(RECEIPTS).doc(operationId);

    return db.runTransaction(async (tx) => {
      const reads = transactionReads(tx, db, resources, operation.readResources);
      const cache = new Map<string, Promise<Json | null>>();
      let reading = true;
      async function readResource(resource: string, documentId: string, adapter: boolean): Promise<Json | null> {
        if (!reading) return error('failed-precondition', 'Read phase has ended.');
        if (!Object.hasOwn(resources, resource) || !operation.readResources.includes(resource)) {
          return error('failed-precondition', 'Read resource is not permitted for this operation.');
        }
        id(documentId, 'failed-precondition');
        const ref = db.collection(resources[resource]).doc(documentId);
        const snapshot = reads.get(ref, adapter);
        const cacheKey = ref.path;
        if (!cache.has(cacheKey)) {
          cache.set(cacheKey, snapshot.then((result) => {
            const data = result.exists ? result.data() : null;
            return data === null ? null : validatedCopy(data);
          }));
        } else {
          await snapshot;
        }
        return cache.get(cacheKey)!;
      }
      const port: ReadPort = Object.freeze({
        async get(resource, documentId) {
          if (!Object.hasOwn(resources, resource) || !operation.readResources.includes(resource)) {
            return error('failed-precondition', 'Read resource is not permitted for this operation.');
          }
          id(documentId, 'failed-precondition');
          const ref = db.collection(resources[resource]).doc(documentId);
          const snap = await reads.get(ref, true);
          return snap.exists ? (validatedCopy(snap.data()) as Json) : null;
        },
        query: (resource, filters, options) => reads.query(resource, filters, options, true),
      });
      await operation.authorize(port, actor, command);
      const existing = await reads.get(operationRef, false);
      if (existing.exists) {
        const data = fields(existing.data(), [
          'schemaVersion', 'hashVersion', 'scope', 'operationId', 'actor', 'fingerprint', 'revisions', 'createdAt',
        ], 'failed-precondition');
        const createdAt = data.createdAt;
        const isValidTimestamp = createdAt != null
          && typeof createdAt === 'object'
          && typeof (createdAt as { seconds?: unknown }).seconds === 'number'
          && typeof (createdAt as { nanoseconds?: unknown }).nanoseconds === 'number';
        if (data.schemaVersion !== 1 || data.hashVersion !== 2 || data.scope !== operation.scope
          || data.operationId !== operationId || data.actor !== actor || data.fingerprint !== fingerprint
          || !isValidTimestamp) return error('failed-precondition', 'Invalid operation.');
        const stored = normalized(data.revisions, 'failed-precondition');
        const ids = stored.families.map((entry) => entry.familyId);
        if (ids.length === 0 && !operation.allowNoFamilies) return error('failed-precondition', 'Invalid replay scope.');
        if (canonical(ids) !== canonical(expected.families.map((entry) => entry.familyId))) {
          return error('failed-precondition', 'Replay family scope mismatch.');
        }
        const [current, receipt] = await Promise.all([revisions(reads, db, ids), reads.get(receiptRef, false)]);
        if (current.globalRevision < stored.globalRevision
          || stored.families.some((entry, index) => entry.revision > current.families[index].revision)) {
          return error('failed-precondition', 'Invalid stored revisions.');
        }
        const proof = fields(receipt.data(), ['schemaVersion', 'operationId', 'fingerprint', 'revisions'], 'failed-precondition');
        if (!receipt.exists || proof.schemaVersion !== 1 || proof.operationId !== operationId
          || proof.fingerprint !== fingerprint || canonical(proof.revisions) !== canonical(stored)) {
          return error('failed-precondition', 'Invalid receipt.');
        }
        reads.check();
        reading = false;
        return { operationId, created: false, revisions: stored, businessOutcome: null, replayKind: 'receipt' };
      }

      // Include the receipt in the initial read budget as well as on replay.
      await reads.get(receiptRef, false);
      let result: PrepareResult;
      try {
        result = await operation.prepare(port, command);
      } catch (error) {
        if (error instanceof HttpsError) throw error;
        throw new HttpsError('failed-precondition', 'Adapter preparation failed.');
      }
      const writes = array(result.writes, 'failed-precondition', MAX_WRITES).map((write) => {
        const target = fields(write, ['kind', 'resource', 'id', 'value'], 'failed-precondition');
        if (target.kind !== 'create' && target.kind !== 'update') {
          return error('failed-precondition', 'Invalid write kind.');
        }
        const resource = id(target.resource, 'failed-precondition');
        const documentId = id(target.id, 'failed-precondition');
        const value = validatedCopy(target.value);
        if (!value || typeof value !== 'object' || Array.isArray(value) || value instanceof Timestamp
          || Object.keys(value).length === 0) {
          return error('failed-precondition', 'Invalid write value.');
        }
        return { kind: target.kind, resource, id: documentId, value };
      });
      if (writes.length === 0 && result.replayKind !== 'legacy') {
        return error('failed-precondition', 'Invalid plan.');
      }
      const families = new Set<string>();
      const targets = new Set<string>();
      let global = false;
      for (const write of writes) {
        const { resource, id: documentId, value } = write;
        if (resource === FAMILIES || resource === FAMILY_LEDGER_STATES) {
          return error('failed-precondition', 'Write resource is reserved for the coordinator.');
        }
        if (!Object.hasOwn(resources, resource) || !operation.writeResources.includes(resource)) {
          return error('failed-precondition', 'Write resource is not permitted for this operation.');
        }
        const targetKey = JSON.stringify([resources[resource], documentId]);
        if (targets.has(targetKey)) return error('failed-precondition', 'Duplicate write target.');
        targets.add(targetKey);
        const before = await readResource(resource, documentId, false);
        if (write.kind === 'create' && before !== null) return error('failed-precondition', 'Create target already exists.');
        if (write.kind === 'update' && before === null) return error('failed-precondition', 'Update target is missing.');
        const after = write.kind === 'update' ? validatedCopy({ ...(before as { [key: string]: Json }), ...value }) : value;
        const scope = operation.scopeOf(resource, before, after, command);
        if (typeof scope.global !== 'boolean' || scope.global !== globalResources.includes(resource)
          || !Array.isArray(scope.families)) return error('failed-precondition', 'Invalid scope.');
        global ||= scope.global;
        for (const family of scope.families) families.add(id(family, 'failed-precondition'));
      }
      const ids = [...families].sort();
      const affectedFamilies = result.affectedFamilies.map((f) => id(f, 'failed-precondition')).sort();
      const validationFamilies = result.replayKind === 'legacy' ? affectedFamilies : ids;
      if (validationFamilies.length === 0 && (!operation.allowNoFamilies || !global)) {
        return error('failed-precondition', 'Operation does not permit a global-only scope.');
      }
      if (validationFamilies.length > MAX_FAMILIES || canonical(validationFamilies) !== canonical(expected.families.map((entry) => entry.familyId))) {
        return error('failed-precondition', 'Affected family scope mismatch.');
      }
      const current = await revisions(reads, db, validationFamilies);
      if (canonical(current) !== canonical(expected)) throw new HttpsError('aborted', 'Revisions are stale.');
      const ledgerStates = result.ledgerStates ?? {};
      const ledgerStateDocs = new Map<string, { exists: boolean; revision: number }>();
      if (result.replayKind !== 'legacy') {
        for (const familyId of validationFamilies) {
          const ref = db.collection(FAMILY_LEDGER_STATES).doc(familyId);
          const snap = await reads.get(ref, false);
          let baseRevision = 0;
          if (snap.exists) {
            const revData = snap.data() as { revision?: number } | undefined;
            if (revData && typeof revData.revision === 'number') baseRevision = revData.revision;
          }
          ledgerStateDocs.set(familyId, { exists: snap.exists, revision: baseRevision });
        }
      }
      const updated: RevisionSet = {
        globalRevision: global && result.replayKind !== 'legacy' ? next(current.globalRevision) : current.globalRevision,
        families: current.families.map((entry) => ({
          familyId: entry.familyId,
          revision: result.replayKind !== 'legacy' ? next(entry.revision) : entry.revision,
        })),
      };
      reads.check();
      reading = false;
      for (const write of writes) {
        const ref = db.collection(resources[write.resource]).doc(write.id);
        if (write.kind === 'create') {
          tx.create(ref, write.value);
        } else {
          const entries = Object.entries(write.value);
          const [key, value] = entries[0];
          tx.update(ref, new FieldPath(key), value, ...entries.slice(1).flatMap(([name, item]) => [new FieldPath(name), item]));
        }
      }
      if (result.replayKind !== 'legacy') {
        for (const familyId of validationFamilies) {
          const docInfo = ledgerStateDocs.get(familyId)!;
          const revision = docInfo.exists ? docInfo.revision + 1 : 1;
          const ref = db.collection(FAMILY_LEDGER_STATES).doc(familyId);
          const familyState = ledgerStates[familyId] as { [key: string]: Json } | undefined;
          const value = { ...(familyState ?? {}), revision };
          if (docInfo.exists) {
            tx.update(ref, value);
          } else {
            tx.create(ref, value);
          }
        }
        for (const entry of updated.families) tx.update(db.collection(FAMILIES).doc(entry.familyId), { revision: entry.revision });
        if (global) tx.update(db.doc(GLOBAL), { revision: updated.globalRevision });
      }
      tx.create(receiptRef, { schemaVersion: 1, operationId, fingerprint, revisions: updated });
      tx.create(operationRef, {
        schemaVersion: 1, hashVersion: 2, scope: operation.scope, operationId, actor, fingerprint,
        revisions: updated, createdAt: FieldValue.serverTimestamp(),
      });
      return {
        operationId,
        created: result.replayKind !== 'legacy',
        revisions: updated,
        businessOutcome: result.businessOutcome,
        replayKind: result.replayKind,
      };
    });
  }
  return Object.freeze({ getRevisions, run });
}
