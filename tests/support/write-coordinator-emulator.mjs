
import { createRequire } from 'node:module';

const require = createRequire(new URL('../../functions/package.json', import.meta.url));
const { Firestore } = require('firebase-admin/firestore');
const { HttpsError } = require('firebase-functions/v2/https');
const localRequire = createRequire(import.meta.url);
const { bindCoordinator, id } = localRequire('../../functions/src/treasury/write-coordinator.ts');
const { testComposition } = localRequire('./write-coordinator-test-adapter.ts');

const PROJECT = 'demo-efmg-treasury';
const HOST = '127.0.0.1:8080';

let client;
let bound;

const traces = [];

function coordinator() {
  if (
    process.env.FIRESTORE_EMULATOR_HOST !== HOST
    || process.env.GCLOUD_PROJECT !== PROJECT
  ) {
    throw new HttpsError(
      'failed-precondition',
      'The test composition requires the local demo emulator.'
    );
  }

  if (bound) return bound;

  client = new Firestore({
    projectId: PROJECT,
    host: HOST,
    ssl: false,
  });

  const instrumented = new Proxy(client, {
    get(target, property) {
      if (property === 'runTransaction') {
        return (callback) => target.runTransaction((transaction) => {
          const events = [];
          traces.push(events);

          const wrapped = new Proxy(transaction, {
            get(tx, name) {
              const value = Reflect.get(tx, name, tx);

              if (typeof value !== 'function') return value;

              if (['get', 'set', 'update', 'create', 'delete'].includes(name)) {
                return (...args) => {
                  const isQuery =
                    name === 'get'
                    && typeof args[0]?.path !== 'string';

                  events.push(isQuery ? 'get-query' : name);

                  return value.apply(tx, args);
                };
              }

              return value.bind(tx);
            },
          });

          return callback(wrapped);
        });
      }

      const value = Reflect.get(target, property, target);

      return typeof value === 'function'
        ? value.bind(target)
        : value;
    },
  });

  bound = bindCoordinator(instrumented, testComposition);

  return bound;
}

// The UID is simulated by the test harness, not read from a request payload.
export function authenticatedTestSession(uid) {
  const context = Object.freeze({
    authenticatedUid: id(uid),
  });

  return Object.freeze({
    run(request) {
      if (arguments.length !== 1) {
        throw new HttpsError('invalid-argument', 'Unexpected arguments.');
      }

      return coordinator().run(context, request);
    },

    revisions: (familyIds) => coordinator().getRevisions(familyIds),
  });
}

export async function closeTestCoordinator() {
  if (client) {
    const current = client;

    client = undefined;
    bound = undefined;

    await current.terminate();
  }
}

export function takeTransactionTraces() {
  return traces.splice(0);
}
