import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { test } from 'node:test';

import { calculateFamilyLedger } from '../features/treasury/utils/ledger-calculator.ts';

const projectId = 'demo-efmg-treasury';
const emulatorReady = process.env.GCLOUD_PROJECT === projectId
  && process.env.FIRESTORE_EMULATOR_HOST === '127.0.0.1:8080';
const require = createRequire(new URL('../functions/package.json', import.meta.url));

const adminRequest = (data) => ({
  auth: { uid: 'emulator-admin', token: { admin: true } },
  data,
});

test('partial then total reversals preserve the payment and enforce the cumulative cap', {
  skip: !emulatorReady,
}, async () => {
  const { getApps, initializeApp } = require('firebase-admin/app');
  const { Timestamp, getFirestore } = require('firebase-admin/firestore');
  const {
    recordManualPaymentHandler,
    reverseManualPaymentHandler,
  } = require('../functions/lib/treasury/ledger.js');
  if (getApps().length === 0) initializeApp({ projectId });
  const db = getFirestore();
  const familyId = `emulator-payment-reversal-${randomUUID()}`;
  const chargeId = `${familyId}-charge`;
  const at = (iso) => Timestamp.fromDate(new Date(iso));
  const collections = [
    'charges',
    'payments',
    'paymentAllocations',
    'paymentReversals',
    'paymentAllocationReversals',
  ];

  const readFamilyDocs = async (name) => (
    (await db.collection(name).where('familyId', '==', familyId).get()).docs
  );

  try {
    await db.collection('families').doc(familyId).set({
      id: familyId,
      status: 'active',
      createdAt: at('2026-01-01T03:00:00.000Z'),
      createdBy: 'emulator-test',
    });
    await db.collection('charges').doc(chargeId).set({
      id: chargeId,
      familyId,
      period: '2026-10',
      status: 'open',
      amountCents: 8_000,
      currency: 'ARS',
      feeSchedule: {
        id: `${familyId}-schedule`,
        effectiveFrom: at('2026-01-01T03:00:00.000Z'),
        currency: 'ARS',
        oneStudentAmountCents: 8_000,
        twoStudentsAmountCents: 16_000,
        threeStudentsAmountCents: 20_000,
        additionalStudentAmountCents: 4_000,
      },
      activeStudentIds: [`${familyId}-student`],
      activeStudentCount: 1,
      dueAt: at('2026-10-01T03:00:00.000Z'),
      createdAt: at('2026-01-01T03:00:00.000Z'),
      createdBy: 'emulator-test',
    });

    const paymentResult = await recordManualPaymentHandler(adminRequest({
      familyId,
      idempotencyKey: `${familyId}-payment`,
      amountCents: 5_000,
    }), db);
    const paymentRef = db.collection('payments').doc(paymentResult.paymentId);
    const paymentBefore = (await paymentRef.get()).data();
    assert.equal(paymentBefore.amountCents, 5_000);
    assert.deepEqual(paymentResult.allocations, [{ chargeId, amountCents: 5_000 }]);

    const firstRequest = {
      paymentId: paymentResult.paymentId,
      idempotencyKey: `${familyId}-reversal-1`,
      amountCents: 2_000,
      reason: 'Prueba de reversa parcial',
    };
    const first = await reverseManualPaymentHandler(adminRequest(firstRequest), db);
    assert.equal(first.created, true);
    assert.equal(first.plan.unallocatedAmountCents, 0);
    assert.equal(first.plan.allocationReversals[0].amountCents, 2_000);

    const retry = await reverseManualPaymentHandler(adminRequest(firstRequest), db);
    assert.equal(retry.created, false);
    assert.equal(retry.reversalId, first.reversalId);
    assert.equal((await readFamilyDocs('paymentReversals')).length, 1);
    assert.deepEqual((await paymentRef.get()).data(), paymentBefore);

    let docs = await Promise.all(collections.map(readFamilyDocs));
    let summary = calculateFamilyLedger(
      docs[0].map((doc) => doc.data()),
      docs[1].map((doc) => doc.data()),
      docs[2].map((doc) => doc.data()),
      docs[3].map((doc) => doc.data()),
      docs[4].map((doc) => doc.data()),
    );
    assert.equal(summary.totalDebtCents, 5_000);
    assert.equal(summary.confirmedPayments[0].amountCents, 5_000);
    assert.equal(summary.availableCreditCents, 0);
    assert.equal(summary.charges[0].netPaidAmountCents, 3_000);
    assert.equal(docs[3][0].data().amountCents, 2_000);
    assert.equal(docs[3][0].data().paymentId, paymentResult.paymentId);

    const second = await reverseManualPaymentHandler(adminRequest({
      paymentId: paymentResult.paymentId,
      idempotencyKey: `${familyId}-reversal-2`,
      amountCents: 3_000,
      reason: 'Prueba de reversa total restante',
    }), db);
    assert.equal(second.created, true);
    assert.equal(second.plan.allocationReversals[0].amountCents, 3_000);
    assert.deepEqual((await paymentRef.get()).data(), paymentBefore);

    docs = await Promise.all(collections.map(readFamilyDocs));
    summary = calculateFamilyLedger(
      docs[0].map((doc) => doc.data()),
      docs[1].map((doc) => doc.data()),
      docs[2].map((doc) => doc.data()),
      docs[3].map((doc) => doc.data()),
      docs[4].map((doc) => doc.data()),
    );
    assert.equal(docs[3].length, 2);
    assert.equal(docs[3].reduce((sum, doc) => sum + doc.get('amountCents'), 0), 5_000);
    assert.equal(docs[4].reduce((sum, doc) => sum + doc.get('amountCents'), 0), 5_000);
    assert.equal(summary.totalDebtCents, 8_000);
    assert.equal(summary.confirmedPayments[0].amountCents, 5_000);
    assert.equal(summary.charges[0].netPaidAmountCents, 0);

    await assert.rejects(
      reverseManualPaymentHandler(adminRequest({
        paymentId: paymentResult.paymentId,
        idempotencyKey: `${familyId}-reversal-over-limit`,
        amountCents: 1,
        reason: 'No debe superar el importe original',
      }), db),
      (error) => error.code === 'failed-precondition',
    );
    assert.equal((await readFamilyDocs('paymentReversals')).length, 2);
  } finally {
    const refs = [];
    for (const name of collections) {
      refs.push(...(await readFamilyDocs(name)).map((doc) => doc.ref));
    }
    const payments = await readFamilyDocs('payments');
    refs.push(...payments.map((doc) => db.collection('paymentReversalStates').doc(doc.id)));
    refs.push(db.collection('familyLedgerStates').doc(familyId));
    refs.push(db.collection('families').doc(familyId));
    await Promise.all(refs.map((ref) => ref.delete()));
  }
});
