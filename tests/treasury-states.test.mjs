import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  canTransitionPaymentStatus,
  isChargeStatus,
  isPaymentOrigin,
  isPaymentStatus,
} from '../features/treasury/utils/payment-status.ts';

test('exposes the supported charge, payment, and payment-origin states', () => {
  assert.equal(isChargeStatus('partially_paid'), true);
  assert.equal(isChargeStatus('open'), true);
  assert.equal(isChargeStatus('paid'), true);
  assert.equal(isChargeStatus('void'), true);
  assert.equal(isChargeStatus('reversed'), false);
  assert.equal(isPaymentOrigin('mercado_pago'), true);
  assert.equal(isPaymentOrigin('manual'), true);
  assert.equal(isPaymentOrigin('unknown'), false);
  assert.equal(isPaymentStatus('confirmed'), true);
  assert.equal(isPaymentStatus('pending'), true);
  assert.equal(isPaymentStatus('rejected'), true);
  assert.equal(isPaymentStatus('cancelled'), true);
  assert.equal(isPaymentStatus('reversed'), false);
});

test('allows pending payments to resolve once and keeps resolved states immutable', () => {
  for (const nextStatus of ['confirmed', 'rejected', 'cancelled']) {
    assert.equal(canTransitionPaymentStatus('pending', nextStatus), true);
  }
  for (const currentStatus of ['confirmed', 'rejected', 'cancelled']) {
    for (const nextStatus of ['pending', 'confirmed', 'rejected', 'cancelled']) {
      assert.equal(canTransitionPaymentStatus(currentStatus, nextStatus), false);
    }
  }
  assert.equal(canTransitionPaymentStatus('pending', 'reversed'), false);
  assert.equal(canTransitionPaymentStatus('unknown', 'confirmed'), false);
});
