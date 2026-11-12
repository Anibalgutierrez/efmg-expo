import { HttpsError, Timestamp, array, fields, id, type Json, type PlanWrite, type ReadPort, type Scope, type TrustedComposition, type TrustedOperation } from '../../functions/src/treasury/write-coordinator';

type PrepareResult = import('../../functions/src/treasury/write-coordinator').PrepareResult;

function invalid(): never {
  throw new HttpsError('failed-precondition', 'Invalid test document or plan.');
}

function item(value: unknown): { schemaVersion: number; itemId: string; familyId: string; count: number } {
  const data = fields(value, ['schemaVersion', 'itemId', 'familyId', 'count'], 'failed-precondition');
  if (data.schemaVersion !== 1 || typeof data.count !== 'number' || !Number.isSafeInteger(data.count)
    || data.count < 0) return invalid();
  return { schemaVersion: 1, itemId: id(data.itemId, 'failed-precondition'),
    familyId: id(data.familyId, 'failed-precondition'), count: data.count };
}

function globalData(value: unknown): { schemaVersion: number; value: number } {
  const data = fields(value, ['schemaVersion', 'value'], 'failed-precondition');
  if (data.schemaVersion !== 1 || typeof data.value !== 'number' || !Number.isSafeInteger(data.value)
    || data.value < 0) return invalid();
  return { schemaVersion: 1, value: data.value };
}

async function authorize(read: ReadPort, actor: string): Promise<void> {
  const value = await read.get('authorization', actor);
  if (!value) throw new HttpsError('permission-denied', 'Authorization missing.');
  const auth = fields(value, ['schemaVersion', 'enabled'], 'failed-precondition');
  if (auth.schemaVersion !== 1 || typeof auth.enabled !== 'boolean') return invalid();
  if (!auth.enabled) throw new HttpsError('permission-denied', 'Authorization revoked.');
}

async function requireFamily(read: ReadPort, familyId: string): Promise<void> {
  const data = fields(await read.get('family', familyId), ['schemaVersion', 'familyId'], 'failed-precondition');
  if (data.schemaVersion !== 1 || data.familyId !== familyId) return invalid();
}

function itemScope(resource: string, before: Json | null, after: Json): Scope {
  if (resource !== 'item') return invalid();
  const old = item(before);
  const next = item(after);
  if (old.itemId !== next.itemId || next.count < old.count || next.count > old.count + 1
    || (old.familyId !== next.familyId && old.count !== next.count)) return invalid();
  return { global: false, families: [...new Set([old.familyId, next.familyId])] };
}

const transfer: TrustedOperation = Object.freeze({
  scope: 'test-transfer-v2',
  allowNoFamilies: false,
  readResources: Object.freeze(['authorization', 'item', 'globalData', 'family']),
  writeResources: Object.freeze(['item']),
  parse(input: unknown): Json {
    const data = fields(input, ['itemId', 'destinationFamilyId'], 'invalid-argument');
    return { itemId: id(data.itemId), destinationFamilyId: id(data.destinationFamilyId) };
  },
  authorize,
  async prepare(read: ReadPort, command: Json) {
    const data = fields(command, ['itemId', 'destinationFamilyId'], 'failed-precondition');
    const itemId = id(data.itemId, 'failed-precondition');
    const destination = id(data.destinationFamilyId, 'failed-precondition');
    const old = item(await read.get('item', itemId));
    if (old.itemId !== itemId || old.familyId === destination) return invalid();
    globalData(await read.get('globalData', 'settings'));
    await Promise.all([requireFamily(read, old.familyId), requireFamily(read, destination)]);
    const affectedFamilies = [...new Set([old.familyId, destination])].sort();
    const result: PrepareResult = {
      writes: [{ kind: 'update' as const, resource: 'item', id: itemId, value: { ...old, familyId: destination } }],
      businessOutcome: { itemId, fromFamily: old.familyId, toFamily: destination },
      replayKind: 'none',
      affectedFamilies,
    };
    return result;
  },
  scopeOf(resource: string, before: Json | null, after: Json, command: Json): Scope {
    const data = fields(command, ['itemId', 'destinationFamilyId'], 'failed-precondition');
    const old = item(before);
    const next = item(after);
    if (old.itemId !== data.itemId || next.familyId !== data.destinationFamilyId
      || old.familyId === next.familyId || old.count !== next.count) return invalid();
    return itemScope(resource, before, after);
  },
});

const increment: TrustedOperation = Object.freeze({
  scope: 'test-increment-v1',
  allowNoFamilies: false,
  readResources: Object.freeze(['authorization', 'item', 'globalData', 'family']),
  writeResources: Object.freeze(['item']),
  parse(input: unknown): Json {
    const data = fields(input, ['itemIds'], 'invalid-argument');
    const ids = array(data.itemIds, 'invalid-argument', 10).map((value) => id(value));
    if (ids.length < 1) throw new HttpsError('invalid-argument', 'Invalid test items.');
    if (new Set(ids).size !== ids.length) throw new HttpsError('invalid-argument', 'Duplicate test item.');
    return { itemIds: ids.sort() };
  },
  authorize,
  async prepare(read: ReadPort, command: Json): Promise<PrepareResult> {
    const data = fields(command, ['itemIds'], 'failed-precondition');
    if (!Array.isArray(data.itemIds)) return invalid();
    globalData(await read.get('globalData', 'settings'));
    const writes: PlanWrite[] = [];
    const affectedFamilies = new Set<string>();
    for (const raw of data.itemIds) {
      const itemId = id(raw, 'failed-precondition');
      const old = item(await read.get('item', itemId));
      if (old.itemId !== itemId || old.count === Number.MAX_SAFE_INTEGER) return invalid();
      await requireFamily(read, old.familyId);
      affectedFamilies.add(old.familyId);
      writes.push({ kind: 'update' as const, resource: 'item', id: itemId, value: { ...old, count: old.count + 1 } });
    }
    const result: PrepareResult = {
      writes,
      businessOutcome: { itemIds: data.itemIds, updatedCount: writes.length },
      replayKind: 'none',
      affectedFamilies: [...affectedFamilies].sort(),
    };
    return result;
  },
  scopeOf(resource: string, before: Json | null, after: Json, command: Json): Scope {
    const data = fields(command, ['itemIds'], 'failed-precondition');
    const ids = array(data.itemIds, 'failed-precondition', 10);
    const old = item(before);
    const next = item(after);
    if (!ids.includes(old.itemId) || old.familyId !== next.familyId || next.count !== old.count + 1) return invalid();
    return itemScope(resource, before, after);
  },
});

const globalChange: TrustedOperation = Object.freeze({
  scope: 'test-global-v1',
  allowNoFamilies: true,
  readResources: Object.freeze(['authorization', 'globalData']),
  writeResources: Object.freeze(['globalData']),
  parse(input: unknown): Json {
    const data = fields(input, ['value'], 'invalid-argument');
    if (typeof data.value !== 'number' || !Number.isSafeInteger(data.value) || data.value < 0) {
      throw new HttpsError('invalid-argument', 'Invalid global value.');
    }
    return { value: data.value };
  },
  authorize,
  async prepare(read: ReadPort, command: Json): Promise<PrepareResult> {
    const data = fields(command, ['value'], 'failed-precondition');
    globalData(await read.get('globalData', 'settings'));
    const result: PrepareResult = {
      writes: [{ kind: 'update' as const, resource: 'globalData', id: 'settings', value: { schemaVersion: 1, value: data.value as number } }],
      businessOutcome: { value: data.value },
      replayKind: 'none',
      affectedFamilies: [],
    };
    return result;
  },
  scopeOf(resource: string, before: Json | null, after: Json, command: Json): Scope {
    if (resource !== 'globalData') return invalid();
    globalData(before);
    const next = globalData(after);
    const data = fields(command, ['value'], 'failed-precondition');
    if (next.value !== data.value) return invalid();
    return { global: true, families: [] };
  },
});

const createEvent: TrustedOperation = Object.freeze({
  scope: 'test-create-event-v1',
  allowNoFamilies: false,
  readResources: Object.freeze(['authorization', 'item', 'event', 'family']),
  writeResources: Object.freeze(['item', 'event']),
  parse(input: unknown): Json {
    const data = fields(input, ['itemId', 'eventId', 'at', 'increment'], 'invalid-argument');
    if (!(data.at instanceof Timestamp) || typeof data.increment !== 'boolean') {
      throw new HttpsError('invalid-argument', 'Invalid test event.');
    }
    return { itemId: id(data.itemId), eventId: id(data.eventId), at: data.at, increment: data.increment };
  },
  authorize,
  async prepare(read: ReadPort, command: Json) {
    const data = fields(command, ['itemId', 'eventId', 'at', 'increment'], 'failed-precondition');
    const itemId = id(data.itemId, 'failed-precondition');
    const eventId = id(data.eventId, 'failed-precondition');
    const old = item(await read.get('item', itemId));
    if (old.itemId !== itemId || !(data.at instanceof Timestamp) || typeof data.increment !== 'boolean'
      || (data.increment && old.count === Number.MAX_SAFE_INTEGER)) return invalid();
    await requireFamily(read, old.familyId);
    const writes: PlanWrite[] = [{
      kind: 'create', resource: 'event', id: eventId,
      value: { schemaVersion: 1, itemId, eventId, familyId: old.familyId, at: data.at },
    }];
    if (data.increment) writes.push({ kind: 'update', resource: 'item', id: itemId, value: { count: old.count + 1 } });
    const result: PrepareResult = {
      writes,
      businessOutcome: { eventId, itemId, familyId: old.familyId, increment: data.increment },
      replayKind: 'none',
      affectedFamilies: [old.familyId],
    };
    return result;
  },
  scopeOf(resource: string, before: Json | null, after: Json, command: Json): Scope {
    const data = fields(command, ['itemId', 'eventId', 'at', 'increment'], 'failed-precondition');
    if (resource === 'item') {
      const old = item(before);
      const next = item(after);
      if (data.increment !== true || old.itemId !== data.itemId || old.familyId !== next.familyId
        || next.count !== old.count + 1) return invalid();
      return itemScope(resource, before, after);
    }
    if (resource !== 'event' || before !== null) return invalid();
    const event = fields(after, ['schemaVersion', 'itemId', 'eventId', 'familyId', 'at'], 'failed-precondition');
    if (event.schemaVersion !== 1 || event.itemId !== data.itemId || event.eventId !== data.eventId
      || !(event.at instanceof Timestamp) || !(data.at instanceof Timestamp)
      || !event.at.isEqual(data.at)) return invalid();
    return { global: false, families: [id(event.familyId, 'failed-precondition')] };
  },
});

const queryAndUpdate: TrustedOperation = Object.freeze({
  scope: 'test-query-and-update-v1',
  allowNoFamilies: false,
  readResources: Object.freeze(['authorization', 'item', 'family']),
  writeResources: Object.freeze(['item']),
  parse(input: unknown): Json {
    const data = fields(input, ['familyId'], 'invalid-argument');
    return { familyId: id(data.familyId) };
  },
  authorize,
  async prepare(read: ReadPort, command: Json) {
    const data = fields(command, ['familyId'], 'failed-precondition');
    const familyId = id(data.familyId, 'failed-precondition');
    await requireFamily(read, familyId);
    const found = await read.query('item', [['familyId', '==', familyId]], {
      orderBy: ['count', '__name__'],
      orderDirection: ['asc', 'asc'],
      limit: 5,
    });
    if (found.documents.length > 0) {
      const first = found.documents[0];
      const old = item(first.data);
      const writes: import('../../functions/src/treasury/write-coordinator').PlanWrite[] = [{
        kind: 'update',
        resource: 'item',
        id: old.itemId,
        value: { ...old, count: old.count + 1 },
      }];
      return {
        writes,
        businessOutcome: { familyId, itemsFound: found.documents.length, updatedItemId: old.itemId },
        replayKind: 'none',
        affectedFamilies: [familyId],
        ledgerStates: { [familyId]: { debtCents: 0, creditCents: 0, openChargeCount: 0, nextDueAt: null } },
      };
    }
    const newItemId = `new-${familyId}`;
    const writes: import('../../functions/src/treasury/write-coordinator').PlanWrite[] = [{
      kind: 'create',
      resource: 'item',
      id: newItemId,
      value: { schemaVersion: 1, itemId: newItemId, familyId, count: 1 },
    }];
    return {
      writes,
      businessOutcome: { familyId, itemsFound: 0, createdItemId: newItemId },
      replayKind: 'none',
      affectedFamilies: [familyId],
      ledgerStates: { [familyId]: { debtCents: 0, creditCents: 0, openChargeCount: 0, nextDueAt: null } },
    };
  },
  scopeOf(resource: string, before: Json | null, after: Json, command: Json): Scope {
    const data = fields(command, ['familyId'], 'failed-precondition');
    const familyId = id(data.familyId, 'failed-precondition');
    if (resource === 'item') {
      if (before !== null) {
        const old = item(before);
        const next = item(after);
        if (old.itemId !== next.itemId || old.familyId !== next.familyId || next.count !== old.count + 1) {
          return invalid();
        }
        return { global: false, families: [old.familyId] };
      }
      const next = item(after);
      if (next.familyId !== familyId || next.count !== 1) return invalid();
      return { global: false, families: [familyId] };
    }
    return invalid();
  },
});

// Only this artificial settings document is covered by globalRevision in the test composition.
export const testComposition: TrustedComposition = Object.freeze({
  globalResources: Object.freeze(['globalData']),
  resources: Object.freeze({
    authorization: 'coordinatorTestAuthorizations',
    family: 'coordinatorTestFamilies',
    item: 'coordinatorTestItems',
    event: 'coordinatorTestEvents',
    globalData: 'coordinatorTestGlobalData',
  }),
  operations: Object.freeze({ transfer, increment, globalChange, createEvent, queryAndUpdate }),
});
