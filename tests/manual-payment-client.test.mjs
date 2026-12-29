import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';

const require = createRequire(import.meta.url);
const ts = require('typescript');

function load(path, dependencies = {}, environment = {}) {
  const source = readFileSync(new URL(path, import.meta.url), 'utf8');
  const compiled = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
  }).outputText;
  const exports = {};
  runInNewContext(compiled, {
    exports,
    require: (name) => {
      if (!(name in dependencies)) throw new Error(`Unexpected dependency: ${name}`);
      return dependencies[name];
    },
    process: { env: environment },
  });
  return exports;
}

test('parses pesos to safe integer cents and rejects invalid input', () => {
  const { parsePaymentAmount } = load('../features/treasury/utils/manual-payment.ts');
  for (const [value, expected] of [
    ['100', 10000], ['0,01', 1], ['12.3', 1230],
    ['90071992547409,91', Number.MAX_SAFE_INTEGER],
  ]) assert.equal(parsePaymentAmount(value), expected);
  for (const value of ['', '0', '-1', '1,234', '1e2', '1.000,00', '90071992547409,92']) {
    assert.throws(() => parsePaymentAmount(value));
  }
});

test('only emulator mode configures all three emulator endpoints', () => {
  function initialize(mode, project, ports = {}) {
    const calls = [];
    const app = { options: { projectId: project } };
    const auth = { app };
    const db = {};
    const functions = {};
    const dependencies = {
      'firebase/app': { initializeApp: () => app },
      'firebase/auth': {
        getAuth: () => auth,
        connectAuthEmulator: (_auth, url) => calls.push(['auth', url]),
      },
      'firebase/firestore': {
        getFirestore: () => db,
        connectFirestoreEmulator: (_db, host, port) => calls.push(['firestore', host, port]),
      },
      'firebase/functions': {
        getFunctions: (received) => {
          assert.equal(received, app);
          calls.push(['getFunctions']);
          return functions;
        },
        connectFunctionsEmulator: (received, host, port) => {
          assert.equal(received, functions);
          calls.push(['functions', host, port]);
        },
      },
      'firebase/storage': { getStorage: () => ({}) },
    };
    const env = {
      EXPO_PUBLIC_USE_EMULATORS: mode,
      EXPO_PUBLIC_FIREBASE_PROJECT_ID: project,
      ...ports,
    };
    return { calls, run: () => load('../firebase/config.ts', dependencies, env) };
  }
  const demo = initialize('true', 'demo-efmg-treasury');
  demo.run();
  assert.deepEqual(demo.calls, [
    ['auth', 'http://127.0.0.1:9099'], ['firestore', '127.0.0.1', 8080],
    ['getFunctions'], ['functions', '127.0.0.1', 5001],
  ]);
  const invalid = initialize('true', 'futbolguemes');
  assert.throws(() => invalid.run(), /requires.*demo-/);
  assert.deepEqual(invalid.calls, []);
  const normal = initialize(undefined, 'futbolguemes');
  normal.run();
  assert.deepEqual(normal.calls, []);

  const customPorts = initialize('true', 'demo-efmg-treasury', {
    EXPO_PUBLIC_FIREBASE_AUTH_EMULATOR_PORT: '19099',
    EXPO_PUBLIC_FIRESTORE_EMULATOR_PORT: '18080',
    EXPO_PUBLIC_FUNCTIONS_EMULATOR_PORT: '15001',
  });
  customPorts.run();
  assert.deepEqual(customPorts.calls, [
    ['auth', 'http://127.0.0.1:19099'], ['firestore', '127.0.0.1', 18080],
    ['getFunctions'], ['functions', '127.0.0.1', 15001],
  ]);

  for (const [variable, value] of [
    ['EXPO_PUBLIC_FIREBASE_AUTH_EMULATOR_PORT', '0'],
    ['EXPO_PUBLIC_FIRESTORE_EMULATOR_PORT', '65536'],
    ['EXPO_PUBLIC_FUNCTIONS_EMULATOR_PORT', 'not-a-port'],
  ]) {
    const invalidPort = initialize('true', 'demo-efmg-treasury', { [variable]: value });
    assert.throws(() => invalidPort.run(), new RegExp(variable));
    assert.deepEqual(invalidPort.calls, []);
  }

  const productionWithInvalidEmulatorPorts = initialize(undefined, 'futbolguemes', {
    EXPO_PUBLIC_FIREBASE_AUTH_EMULATOR_PORT: '0',
    EXPO_PUBLIC_FIRESTORE_EMULATOR_PORT: '65536',
    EXPO_PUBLIC_FUNCTIONS_EMULATOR_PORT: 'not-a-port',
  });
  productionWithInvalidEmulatorPorts.run();
  assert.deepEqual(productionWithInvalidEmulatorPorts.calls, []);
});

test('calls the existing callable with the original operation and validates its response', async () => {
  const calls = [];
  const app = {};
  const auth = { app, currentUser: { uid: 'admin' } };
  const functions = {};
  let response = {
    paymentId: 'p1', created: true,
    allocations: [{ chargeId: 'september', amountCents: 10000 }],
    creditApplications: [], unallocatedAmountCents: 0,
  };
  const service = load('../features/treasury/services/manual-payment.service.ts', {
    '../../../firebase/config': { auth, db: {} },
    'firebase/firestore': {
      collection: () => ({}), doc: () => ({ id: 'random-key' }),
    },
    'firebase/functions': {
      getFunctions: (value) => { assert.equal(value, app); return functions; },
      httpsCallable: (value, name) => {
        assert.equal(value, functions);
        assert.equal(name, 'recordManualPayment');
        return async (data) => { calls.push(data); return { data: response }; };
      },
    },
  });
  const request = { familyId: 'family-b', amountCents: 10000, idempotencyKey: 'key-1' };
  assert.equal(service.newPaymentKey(), 'random-key');
  assert.equal(await service.recordManualPayment(request), response);
  response = { ...response, created: false };
  await service.recordManualPayment(request);
  assert.equal(calls[0], request);
  assert.equal(calls[1], request);
  response = { ...response, unallocatedAmountCents: 1 };
  await assert.rejects(service.recordManualPayment(request), /no coincide/);
  auth.currentUser = null;
  await assert.rejects(service.recordManualPayment(request), /Iniciá sesión/);
});

test('normalizes both reverseManualPayment response shapes and retains the idempotency key', async () => {
  const app = {};
  const auth = { app, currentUser: { uid: 'admin' } };
  const requests = [];
  let response = {
    reversalId: 'reversal-a',
    created: true,
    plan: {
      allocationReversals: [{
        paymentAllocationId: 'allocation-a',
        chargeId: 'charge-a',
        amountCents: 2_000,
      }],
      unallocatedAmountCents: 0,
    },
    creditApplications: [],
  };
  const service = load('../features/treasury/services/manual-payment.service.ts', {
    '../../../firebase/config': { auth, db: {} },
    'firebase/firestore': { collection: () => ({}), doc: () => ({ id: 'key-1' }) },
    'firebase/functions': {
      getFunctions: () => ({}),
      httpsCallable: (_functions, name) => {
        assert.equal(name, 'reverseManualPayment');
        return async (request) => { requests.push(request); return { data: response }; };
      },
    },
  });
  const request = {
    paymentId: 'payment-a',
    amountCents: 2_000,
    reason: 'Devolución parcial',
    idempotencyKey: 'key-a',
  };
  const first = await service.reverseManualPayment(request);
  assert.equal(first.reversalId, 'reversal-a');
  assert.equal(first.created, true);
  assert.equal(first.allocationReversals[0].paymentAllocationId, 'allocation-a');
  assert.equal(first.allocationReversals[0].amountCents, 2_000);

  response = {
    reversalId: 'reversal-a',
    created: false,
    allocationReversals: [{ chargeId: 'charge-a', amountCents: 2_000 }],
    unallocatedAmountCents: 0,
    creditApplications: [],
  };
  const retry = await service.reverseManualPayment(request);
  assert.equal(retry.reversalId, 'reversal-a');
  assert.equal(retry.created, false);
  assert.equal(requests[0], request);
  assert.equal(requests[1], request);
  response = { ...response, unallocatedAmountCents: 1 };
  await assert.rejects(service.reverseManualPayment(request), /no coincide/);
});
