import { useEffect, useRef, useState } from 'react';
import { View } from 'react-native';
import AsyncStorage from '@react-native-async-storage/async-storage';

import AppButton from '../../../components/ui/AppButton';
import AppText from '../../../components/ui/AppText';
import Input from '../../../components/ui/Input';
import { auth } from '../../../firebase/config';
import useTheme from '../../../hooks/useTheme';
import { SPACING } from '../../../theme';
import type { UseFamilyLedgerResult } from '../hooks/useFamilyLedger';
import {
  newPaymentKey,
  reverseManualPayment,
  type ManualPaymentReversalRequest,
  type ManualPaymentReversalResult,
} from '../services/manual-payment.service';
import { formatPaymentAmount, parsePaymentAmount } from '../utils/manual-payment';

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function parsePending(value: string, paymentId: string): ManualPaymentReversalRequest {
  const parsed: unknown = JSON.parse(value);
  if (typeof parsed !== 'object' || parsed === null
    || !('paymentId' in parsed) || parsed.paymentId !== paymentId
    || !('idempotencyKey' in parsed) || typeof parsed.idempotencyKey !== 'string'
    || !parsed.idempotencyKey.trim()
    || !('amountCents' in parsed) || typeof parsed.amountCents !== 'number'
    || !Number.isSafeInteger(parsed.amountCents) || parsed.amountCents <= 0
    || !('reason' in parsed) || typeof parsed.reason !== 'string'
    || !parsed.reason.trim() || parsed.reason.trim().length > 500) {
    throw new Error('La reversa pendiente guardada es inválida; no se puede continuar de forma segura.');
  }
  return {
    paymentId,
    amountCents: parsed.amountCents,
    reason: parsed.reason,
    idempotencyKey: parsed.idempotencyKey,
  };
}

export default function ManualPaymentReversalForm({
  familyId,
  paymentId,
  originalAmountCents,
  reversedAmountCents,
  maxReversibleCents,
  ledger,
}: {
  familyId: string;
  paymentId: string;
  originalAmountCents: number;
  reversedAmountCents: number;
  maxReversibleCents: number;
  ledger: UseFamilyLedgerResult;
}) {
  const { COLORS } = useTheme();
  const uid = auth.currentUser?.uid;
  const storageKey = `@efmg/manual-payment-reversal/${encodeURIComponent(auth.app.options.projectId ?? '')}/${encodeURIComponent(uid ?? '')}/${encodeURIComponent(familyId)}/${encodeURIComponent(paymentId)}`;
  const [open, setOpen] = useState(false);
  const [amount, setAmount] = useState('');
  const [reason, setReason] = useState('');
  const [preview, setPreview] = useState<number | null>(null);
  const [pending, setPending] = useState<ManualPaymentReversalRequest | null>(null);
  const [result, setResult] = useState<ManualPaymentReversalResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [storageReady, setStorageReady] = useState(false);
  const [busy, setBusy] = useState(false);
  const [ledgerReloadError, setLedgerReloadError] = useState<string | null>(null);
  const lock = useRef(false);

  useEffect(() => {
    let current = true;
    setStorageReady(false);
    setPending(null);
    setResult(null);
    setError(null);
    if (!uid) {
      setError('Iniciá sesión para revertir un pago.');
      return () => { current = false; };
    }
    void AsyncStorage.getItem(storageKey).then((value) => {
      if (!current) return;
      if (value !== null) {
        setPending(parsePending(value, paymentId));
        setOpen(true);
      }
      setStorageReady(true);
    }).catch((failure: unknown) => {
      if (current) setError(`No se pudo recuperar la reversa pendiente: ${errorMessage(failure)}`);
    });
    return () => { current = false; };
  }, [paymentId, storageKey, uid]);

  function review() {
    try {
      const amountCents = parsePaymentAmount(amount);
      const normalizedReason = reason.trim();
      if (!normalizedReason) throw new Error('Ingresá el motivo de la reversa.');
      if (normalizedReason.length > 500) throw new Error('El motivo no puede superar 500 caracteres.');
      if (amountCents > maxReversibleCents) {
        throw new Error(`El máximo reversible es ${formatPaymentAmount(maxReversibleCents)}.`);
      }
      setPreview(amountCents);
      setError(null);
      setLedgerReloadError(null);
    } catch (failure) {
      setError(errorMessage(failure));
    }
  }

  async function submit() {
    if (lock.current || !uid || auth.currentUser?.uid !== uid || !storageReady) return;
    if (!pending && (preview === null || preview > maxReversibleCents)) return;
    lock.current = true;
    setBusy(true);
    setError(null);
    setLedgerReloadError(null);
    let response: ManualPaymentReversalResult;

    try {
      const request = pending ?? {
        paymentId,
        amountCents: preview!,
        reason: reason.trim(),
        idempotencyKey: newPaymentKey(),
      };
      if (!pending) {
        await AsyncStorage.setItem(storageKey, JSON.stringify(request));
        setPending(request);
      }
      if (auth.currentUser?.uid !== uid) {
        throw new Error('La sesión cambió; volvé a ingresar con el usuario que inició la reversa.');
      }
      response = await reverseManualPayment(request);
    } catch (failure) {
      setError(`No se pudo confirmar la reversa: ${errorMessage(failure)}. Reintentá esta misma operación; no crees otra.`);
      lock.current = false;
      setBusy(false);
      return;
    }

    setResult(response);
    setPending(null);
    setPreview(null);
    setAmount('');
    setReason('');
    setOpen(false);
    try {
      await AsyncStorage.removeItem(storageKey);
    } catch (failure) {
      setError(`La reversa fue confirmada, pero no se pudo limpiar el reintento guardado: ${errorMessage(failure)}`);
    }
    try {
      await ledger.reload();
    } catch (failure) {
      setLedgerReloadError(`La reversa se confirmó, pero no se pudo recargar la cuenta corriente: ${errorMessage(failure)}`);
    } finally {
      lock.current = false;
      setBusy(false);
    }
  }

  return (
    <View style={{ gap: SPACING.xs }}>
      {result ? (
        <View style={{ gap: 3 }}>
          <AppText style={{ fontWeight: '700' }}>
            {result.created ? 'Reversa registrada' : 'Reversa ya registrada (reintento)'}
          </AppText>
          <AppText selectable style={{ color: COLORS.textSecondary, fontSize: 12, flexWrap: 'wrap' }}>
            ID de reversa: {result.reversalId}
          </AppText>
          {result.allocationReversals.map((item, index) => (
            <AppText key={`${item.chargeId}-${index}`} style={{ color: COLORS.textSecondary, fontSize: 12 }}>
              Desimputado {formatPaymentAmount(item.amountCents)} de cuota {item.chargeId}
            </AppText>
          ))}
          <AppText style={{ color: COLORS.textSecondary, fontSize: 12 }}>
            Reversa de importe no imputado: {formatPaymentAmount(result.unallocatedAmountCents)}
          </AppText>
          {result.creditApplications.map((item, index) => (
            <AppText key={`${item.paymentId}-${item.chargeId}-${index}`} style={{ color: COLORS.textSecondary, fontSize: 12 }}>
              Crédito aplicado por backend: {formatPaymentAmount(item.amountCents)} a cuota {item.chargeId}
            </AppText>
          ))}
        </View>
      ) : null}
      {ledgerReloadError ? (
        <AppText style={{ color: COLORS.danger, fontSize: 12 }}>{ledgerReloadError}</AppText>
      ) : null}
      {error ? <AppText style={{ color: COLORS.danger, fontSize: 12 }}>{error}</AppText> : null}

      {maxReversibleCents === 0 && !pending ? (
        <AppText style={{ color: COLORS.textSecondary, fontSize: 12 }}>
          El pago ya no tiene importe reversible.
        </AppText>
      ) : pending ? (
        <View style={{ gap: SPACING.xs }}>
          <AppText>Reversa pendiente: {formatPaymentAmount(pending.amountCents)} — {pending.reason}</AppText>
          <AppText style={{ color: COLORS.textSecondary, fontSize: 12 }}>
            Reintentá con la misma clave para confirmar el resultado sin duplicar la operación.
          </AppText>
          <AppButton
            title="Reintentar la misma reversa"
            onPress={() => void submit()}
            loading={busy}
            disabled={!storageReady}
          />
        </View>
      ) : open ? (
        <View style={{ gap: SPACING.sm }}>
          <AppText style={{ fontWeight: '700' }}>Revertir pago</AppText>
          <AppText>Importe original: {formatPaymentAmount(originalAmountCents)}</AppText>
          <AppText>Ya revertido: {formatPaymentAmount(reversedAmountCents)}</AppText>
          <AppText>Máximo reversible: {formatPaymentAmount(maxReversibleCents)}</AppText>
          {preview !== null ? (
            <>
              <AppText style={{ fontWeight: '700' }}>
                Confirmá la reversa de {formatPaymentAmount(preview)}.
              </AppText>
              <AppText>Motivo: {reason.trim()}</AppText>
              <AppButton title="Confirmar reversa" onPress={() => void submit()} loading={busy} />
              <AppButton title="Volver" onPress={() => setPreview(null)} disabled={busy} />
            </>
          ) : (
            <>
              <Input
                label="Importe a revertir (pesos)"
                value={amount}
                onChangeText={setAmount}
                placeholder="Ej.: 20,00"
              />
              <Input
                label="Motivo obligatorio"
                value={reason}
                onChangeText={setReason}
                placeholder="Describí por qué se revierte"
                multiline
              />
              <AppButton title="Revisar reversa" onPress={review} disabled={!storageReady || busy} />
              <AppButton title="Cancelar" onPress={() => setOpen(false)} disabled={busy} />
            </>
          )}
        </View>
      ) : maxReversibleCents > 0 ? (
        <AppButton title="Revertir pago" onPress={() => { setOpen(true); setError(null); }} />
      ) : null}
    </View>
  );
}
