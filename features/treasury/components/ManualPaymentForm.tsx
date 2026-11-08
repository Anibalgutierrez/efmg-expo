import { useEffect, useRef, useState } from 'react';
import { View } from 'react-native';
import AsyncStorage from '@react-native-async-storage/async-storage';

import AppButton from '../../../components/ui/AppButton';
import AppText from '../../../components/ui/AppText';
import Card from '../../../components/ui/Card';
import Input from '../../../components/ui/Input';
import { auth } from '../../../firebase/config';
import useTheme from '../../../hooks/useTheme';
import { SPACING } from '../../../theme';
import type { UseFamilyLedgerResult } from '../hooks/useFamilyLedger';
import {
  newPaymentKey,
  recordManualPayment,
  type ManualPaymentRequest,
  type ManualPaymentResult,
} from '../services/manual-payment.service';
import { formatPaymentAmount, parsePaymentAmount } from '../utils/manual-payment';

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function parsePending(value: string, familyId: string): ManualPaymentRequest {
  const parsed: unknown = JSON.parse(value);
  if (typeof parsed !== 'object' || parsed === null
    || !('familyId' in parsed) || parsed.familyId !== familyId
    || !('idempotencyKey' in parsed) || typeof parsed.idempotencyKey !== 'string'
    || !parsed.idempotencyKey.trim()
    || !('amountCents' in parsed) || typeof parsed.amountCents !== 'number'
    || !Number.isSafeInteger(parsed.amountCents) || parsed.amountCents <= 0) {
    throw new Error('El pago pendiente guardado es inválido; no se puede continuar de forma segura.');
  }
  return {
    familyId,
    amountCents: parsed.amountCents,
    idempotencyKey: parsed.idempotencyKey,
  };
}

export default function ManualPaymentForm({
  familyId,
  active,
  ledger,
}: {
  familyId: string;
  active: boolean;
  ledger: UseFamilyLedgerResult;
}) {
  const { COLORS } = useTheme();
  const uid = auth.currentUser?.uid;
  const storageKey = `@efmg/manual-payment/${encodeURIComponent(auth.app.options.projectId ?? '')}/${encodeURIComponent(uid ?? '')}/${encodeURIComponent(familyId)}`;
  const [amount, setAmount] = useState('');
  const [preview, setPreview] = useState<number | null>(null);
  const [pending, setPending] = useState<ManualPaymentRequest | null>(null);
  const [result, setResult] = useState<ManualPaymentResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [storageReady, setStorageReady] = useState(false);
  const [busy, setBusy] = useState(false);
  const lock = useRef(false);

  useEffect(() => {
    let current = true;
    setStorageReady(false);
    setPending(null);
    setResult(null);
    setError(null);
    if (!uid) {
      setError('Iniciá sesión para registrar un pago.');
      return () => { current = false; };
    }
    void AsyncStorage.getItem(storageKey).then((value) => {
      if (!current) return;
      if (value !== null) setPending(parsePending(value, familyId));
      setStorageReady(true);
    }).catch((err: unknown) => {
      if (current) setError(`No se pudo recuperar el pago pendiente: ${message(err)}`);
    });
    return () => { current = false; };
  }, [familyId, storageKey, uid]);

  function prepare() {
    try {
      setPreview(parsePaymentAmount(amount));
      setError(null);
      setResult(null);
    } catch (err) {
      setError(message(err));
    }
  }

  async function submit() {
    if (lock.current || !uid || auth.currentUser?.uid !== uid || !storageReady) return;
    if (!pending && (!active || ledger.state.status !== 'ready' || preview === null)) return;
    lock.current = true;
    setBusy(true);
    setError(null);
    try {
      const request = pending ?? {
        familyId,
        amountCents: preview!,
        idempotencyKey: newPaymentKey(),
      };
      if (!pending) {
        await AsyncStorage.setItem(storageKey, JSON.stringify(request));
        setPending(request);
      }
      if (auth.currentUser?.uid !== uid) {
        throw new Error('La sesión cambió; volvé a ingresar con el usuario que inició el pago.');
      }
      const response = await recordManualPayment(request);
      await AsyncStorage.removeItem(storageKey);
      setPending(null);
      setPreview(null);
      setAmount('');
      setResult(response);
      await ledger.reload();
    } catch (err) {
      setError(`No se pudo confirmar el resultado: ${message(err)}. Si el pago pudo haberse enviado, reintentá la misma operación; no registres otra.`);
    } finally {
      lock.current = false;
      setBusy(false);
    }
  }

  const chargePeriods = ledger.state.status === 'ready'
    ? new Map(ledger.state.data.charges.map((charge) => [charge.id, charge.period]))
    : new Map<string, string>();

  return (
    <Card>
      <View style={{ gap: SPACING.sm }}>
        <AppText style={{ fontSize: 16, fontWeight: '700' }}>Registrar pago manual</AppText>
        <AppText style={{ color: COLORS.textSecondary, fontSize: 12 }}>
          La fecha, el medio y la referencia aún no se registran. Las imputaciones las realiza el servidor.
        </AppText>
        {error ? <AppText style={{ color: COLORS.danger }}>{error}</AppText> : null}
        {result ? (
          <View style={{ gap: 4 }}>
            <AppText style={{ fontWeight: '700' }}>
              {result.created ? 'Pago registrado' : 'Pago ya registrado (reintento)'}
            </AppText>
            <AppText>Pago: {result.paymentId}</AppText>
            {result.allocations.map((item, index) => (
              <AppText key={`${item.chargeId}-${index}`}>
                Imputado {formatPaymentAmount(item.amountCents)} a cuota {chargePeriods.get(item.chargeId) ?? item.chargeId}
              </AppText>
            ))}
            {result.creditApplications.map((item, index) => (
              <AppText key={`${item.paymentId}-${item.chargeId}-${index}`}>
                Crédito anterior aplicado: {formatPaymentAmount(item.amountCents)} a cuota {chargePeriods.get(item.chargeId) ?? item.chargeId}
              </AppText>
            ))}
            <AppText>Importe del pago no imputado al registrarlo: {formatPaymentAmount(result.unallocatedAmountCents)}</AppText>
            <AppText style={{ color: COLORS.textSecondary, fontSize: 12 }}>
              El saldo actualizado se muestra en la cuenta corriente.
            </AppText>
          </View>
        ) : null}
        {!active && !pending ? (
          <AppText>Solo se pueden registrar pagos para familias activas.</AppText>
        ) : pending ? (
          <>
            <AppText>Operación pendiente de confirmar: {formatPaymentAmount(pending.amountCents)}.</AppText>
            <AppText style={{ color: COLORS.textSecondary, fontSize: 12 }}>
              El resultado anterior es incierto. Reintentá con la misma clave para evitar duplicados.
            </AppText>
            <AppButton title="Reintentar el mismo pago" onPress={() => void submit()} loading={busy} disabled={!storageReady} />
          </>
        ) : preview !== null ? (
          <>
            <AppText>Confirmá el registro de {formatPaymentAmount(preview)} para esta familia.</AppText>
            <AppButton title="Confirmar pago" onPress={() => void submit()} loading={busy} disabled={ledger.state.status !== 'ready'} />
            <AppButton title="Volver" onPress={() => setPreview(null)} disabled={busy} />
          </>
        ) : (
          <>
            <Input label="Importe recibido en pesos" value={amount} onChangeText={setAmount} placeholder="Ej.: 100,00" />
            <AppButton title="Revisar pago" onPress={prepare} disabled={!storageReady || ledger.state.status !== 'ready'} />
          </>
        )}
      </View>
    </Card>
  );
}
