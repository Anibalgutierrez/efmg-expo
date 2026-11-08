import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { test } from 'node:test';

const require = createRequire(new URL('../functions/package.json', import.meta.url));
const {
  assertChargeStatusMatchesBalance,
  chargeStatusForBalance,
} = require('./lib/treasury/charge-status.js');

test('chargeStatusForBalance derives open, partially_paid and paid', () => {
  assert.equal(chargeStatusForBalance(1_000, 0), 'open');
  assert.equal(chargeStatusForBalance(1_000, 400), 'partially_paid');
  assert.equal(chargeStatusForBalance(1_000, 1_000), 'paid');
});

test('consistent charges are accepted', () => {
  assertChargeStatusMatchesBalance('c1', 1_000, 0, 'open');
  assertChargeStatusMatchesBalance('c1', 1_000, 400, 'partially_paid');
  assertChargeStatusMatchesBalance('c1', 1_000, 1_000, 'paid');
  assertChargeStatusMatchesBalance('c1', 1_000, 0, 'void');
});

test('status incompatible with the balance is rejected', () => {
  assert.throws(() => assertChargeStatusMatchesBalance('c1', 1_000, 400, 'open'), /status does not match/);
  assert.throws(() => assertChargeStatusMatchesBalance('c1', 1_000, 0, 'paid'), /status does not match/);
  assert.throws(() => assertChargeStatusMatchesBalance('c1', 1_000, 1_000, 'partially_paid'), /status does not match/);
});

test('invalid amounts, paid amounts and statuses are rejected', () => {
  for (const amount of [0, -5, 1.5, Number.MAX_SAFE_INTEGER + 1, '1000', undefined, null]) {
    assert.throws(() => assertChargeStatusMatchesBalance('c1', amount, 0, 'open'), /inconsistent ledger data/);
  }
  for (const paid of [-1, 1_001, 0.5, undefined]) {
    assert.throws(() => assertChargeStatusMatchesBalance('c1', 1_000, paid, 'open'), /inconsistent ledger data/);
  }
  assert.throws(() => assertChargeStatusMatchesBalance('c1', 1_000, 0, 'bogus'), /inconsistent ledger data/);
  assert.throws(() => assertChargeStatusMatchesBalance('c1', 1_000, 0, undefined), /inconsistent ledger data/);
});

test('void charges cannot hold allocations', () => {
  assert.throws(() => assertChargeStatusMatchesBalance('c1', 1_000, 1, 'void'), /Voided charge c1 has allocations/);
});
