import { View } from 'react-native';

import AppButton from '../../../components/ui/AppButton';
import AppText from '../../../components/ui/AppText';
import Card from '../../../components/ui/Card';
import EmptyState from '../../../components/ui/EmptyState';
import Loader from '../../../components/ui/Loader';
import useTheme from '../../../hooks/useTheme';
import { RADIUS, SPACING } from '../../../theme';

import type { ChargeStatus } from '../types/charge.types';
import type { FamilyPayment } from '../types/payment.types';
import type { UseFamilyLedgerResult } from '../hooks/useFamilyLedger';
import ManualPaymentForm from './ManualPaymentForm';
import ManualPaymentReversalForm from './ManualPaymentReversalForm';

type ReadyState = Extract<UseFamilyLedgerResult['state'], { status: 'ready' }>;

const CHARGE_STATUS_LABEL: Record<ChargeStatus, string> = {
  open: 'Pendiente',
  partially_paid: 'Pago parcial',
  paid: 'Pagado',
  void: 'Anulado',
};

const PAYMENT_STATUS_LABEL: Record<FamilyPayment['status'], string> = {
  pending: 'Pendiente',
  confirmed: 'Confirmado',
  rejected: 'Rechazado',
  cancelled: 'Cancelado',
};

// Integer arithmetic only: cents are never converted to floating point.
function formatCents(cents: number): string {
  const sign = cents < 0 ? '-' : '';
  const abs = Math.abs(cents);
  const pesos = Math.trunc(abs / 100);
  const rest = String(abs % 100).padStart(2, '0');
  return `${sign}$ ${pesos.toLocaleString('es-AR')},${rest}`;
}

function formatDate(value: { toMillis(): number }): string {
  return new Date(value.toMillis()).toLocaleDateString('es-AR');
}

function sumBy<T>(items: readonly T[], pick: (item: T) => number): number {
  return items.reduce((total, item) => total + pick(item), 0);
}

function SectionTitle({ children }: { children: string }) {
  return (
    <View style={{ marginTop: SPACING.sm, marginBottom: SPACING.xs }}>
      <AppText style={{ fontSize: 18, fontWeight: '700' }}>{children}</AppText>
    </View>
  );
}

function Row({
  label,
  value,
  color,
  bold,
}: {
  label: string;
  value: string;
  color?: string;
  bold?: boolean;
}) {
  return (
    <View style={{ flexDirection: 'row', justifyContent: 'space-between', gap: SPACING.sm }}>
      <AppText style={{ fontSize: 13, flexShrink: 1 }}>{label}</AppText>
      <AppText style={{ fontSize: 13, fontWeight: bold ? '700' : '500', color }}>
        {value}
      </AppText>
    </View>
  );
}

function BalanceCard({ ready }: { ready: ReadyState }) {
  const { COLORS } = useTheme();
  const { totalDebtCents, availableCreditCents, netBalanceCents } = ready.summary;

  return (
    <Card>
      <View style={{ gap: SPACING.sm }}>
        <Row
          label="Deuda"
          value={formatCents(totalDebtCents)}
          color={totalDebtCents > 0 ? COLORS.danger : undefined}
          bold
        />
        <Row
          label="Crédito disponible"
          value={formatCents(availableCreditCents)}
          color={availableCreditCents > 0 ? COLORS.success : undefined}
          bold
        />
        <View style={{ height: 1, backgroundColor: COLORS.border }} />
        <Row
          label="Balance neto"
          value={formatCents(netBalanceCents)}
          color={
            netBalanceCents < 0
              ? COLORS.danger
              : netBalanceCents > 0
                ? COLORS.success
                : undefined
          }
          bold
        />
        <AppText style={{ color: COLORS.textSecondary, fontSize: 12 }}>
          Balance neto positivo: saldo a favor. Negativo: saldo adeudado.
        </AppText>
      </View>
    </Card>
  );
}

function Detail({ text }: { text: string }) {
  const { COLORS } = useTheme();
  return (
    <AppText style={{ color: COLORS.textSecondary, fontSize: 12 }}>{text}</AppText>
  );
}

function StatusChip({ children }: { children: string }) {
  const { COLORS } = useTheme();
  return (
    <View
      style={{
        backgroundColor: COLORS.surfaceLight,
        borderRadius: RADIUS.sm,
        paddingHorizontal: SPACING.sm,
        paddingVertical: 2,
      }}
    >
      <AppText style={{ fontSize: 11 }}>{children}</AppText>
    </View>
  );
}

function ChargesList({ ready }: { ready: ReadyState }) {
  const { data, summary } = ready;
  const entries = [...summary.charges].sort(
    (a, b) => b.charge.dueAt.toMillis() - a.charge.dueAt.toMillis()
      || b.charge.id.localeCompare(a.charge.id),
  );

  if (entries.length === 0) {
    return <Card><EmptyState title="Sin cargos registrados" /></Card>;
  }

  return (
    <>
      {entries.map(({ charge, netPaidAmountCents, pendingAmountCents }) => {
        const allocations = data.paymentAllocations
          .filter((a) => a.chargeId === charge.id)
          .sort((a, b) => b.createdAt.toMillis() - a.createdAt.toMillis());
        const reversals = data.paymentAllocationReversals
          .filter((r) => r.chargeId === charge.id)
          .sort((a, b) => b.createdAt.toMillis() - a.createdAt.toMillis());

        return (
          <Card key={charge.id}>
            <View style={{ gap: 4 }}>
              <View
                style={{
                  flexDirection: 'row',
                  justifyContent: 'space-between',
                  alignItems: 'center',
                }}
              >
                <AppText style={{ fontWeight: '700', fontSize: 15 }}>
                  Cuota {charge.period}
                </AppText>
                <StatusChip>{CHARGE_STATUS_LABEL[charge.status]}</StatusChip>
              </View>
              <Row label="Importe" value={formatCents(charge.amountCents)} />
              <Row label="Imputado neto" value={formatCents(netPaidAmountCents)} />
              <Row label="Pendiente" value={formatCents(pendingAmountCents)} bold />
              <Detail text={`Vence: ${formatDate(charge.dueAt)}`} />
              {allocations.map((allocation) => (
                <Detail
                  key={allocation.id}
                  text={`Imputación ${formatCents(allocation.amountCents)} (${formatDate(allocation.createdAt)})`}
                />
              ))}
              {reversals.map((reversal) => (
                <Detail
                  key={reversal.id}
                  text={`Reversa de imputación ${formatCents(reversal.amountCents)} (${formatDate(reversal.createdAt)})`}
                />
              ))}
            </View>
          </Card>
        );
      })}
    </>
  );
}

function PaymentsList({
  ready,
  ledger,
}: {
  ready: ReadyState;
  ledger: UseFamilyLedgerResult;
}) {
  const { COLORS } = useTheme();
  const { data } = ready;
  const periodByCharge = new Map(data.charges.map((c) => [c.id, c.period]));
  const payments = [...data.payments].sort(
    (a, b) => b.createdAt.toMillis() - a.createdAt.toMillis()
      || b.id.localeCompare(a.id),
  );

  if (payments.length === 0) {
    return <Card><EmptyState title="Sin pagos registrados" /></Card>;
  }

  return (
    <>
      {payments.map((payment) => {
        const confirmed = payment.status === 'confirmed';
        const reversals = data.paymentReversals
          .filter((r) => r.paymentId === payment.id)
          .sort((a, b) => b.createdAt.toMillis() - a.createdAt.toMillis());
        const allocations = data.paymentAllocations
          .filter((a) => a.paymentId === payment.id)
          .sort((a, b) => b.createdAt.toMillis() - a.createdAt.toMillis());
        const reversedCents = sumBy(reversals, (r) => r.amountCents);
        const allocatedCents = sumBy(allocations, (a) => a.amountCents)
          - sumBy(
            data.paymentAllocationReversals.filter((r) => r.paymentId === payment.id),
            (r) => r.amountCents,
          );
        const allocationReversals = data.paymentAllocationReversals
          .filter((r) => r.paymentId === payment.id)
          .sort((a, b) => b.createdAt.toMillis() - a.createdAt.toMillis()
            || b.id.localeCompare(a.id));
        const creditCents = payment.amountCents - reversedCents - allocatedCents;

        return (
          <Card key={payment.id}>
            <View style={{ gap: 4 }}>
              <View
                style={{
                  flexDirection: 'row',
                  justifyContent: 'space-between',
                  alignItems: 'center',
                }}
              >
                <AppText style={{ fontWeight: '700', fontSize: 15 }}>
                  Pago {formatDate(payment.createdAt)}
                </AppText>
                <StatusChip>{PAYMENT_STATUS_LABEL[payment.status]}</StatusChip>
              </View>
              <View style={{ gap: 2 }}>
                <AppText style={{ fontSize: 12, fontWeight: '600' }}>
                  ID del pago
                </AppText>
                <AppText
                  selectable
                  style={{
                    color: COLORS.textSecondary,
                    fontSize: 12,
                    flexShrink: 1,
                    flexWrap: 'wrap',
                  }}
                >
                  {payment.id}
                </AppText>
              </View>
              <Row label="Importe" value={formatCents(payment.amountCents)} />
              <Detail
                text={payment.origin === 'manual' ? 'Origen: manual' : 'Origen: Mercado Pago'}
              />
              {confirmed ? (
                <>
                  <Row label="Revertido" value={formatCents(reversedCents)} />
                  <Row label="Imputado neto" value={formatCents(allocatedCents)} />
                  <Row label="Crédito restante" value={formatCents(creditCents)} bold />
                </>
              ) : (
                <Detail text="No genera crédito ni se imputa a cargos." />
              )}
              {allocations.map((allocation) => (
                <Detail
                  key={allocation.id}
                  text={`Imputado ${formatCents(allocation.amountCents)} a la cuota ${periodByCharge.get(allocation.chargeId) ?? allocation.chargeId}`}
                />
              ))}
              {allocationReversals.map((allocationReversal) => (
                <Detail
                  key={allocationReversal.id}
                  text={`Reversa de imputación ${formatCents(allocationReversal.amountCents)} de la cuota ${periodByCharge.get(allocationReversal.chargeId) ?? allocationReversal.chargeId} (${formatDate(allocationReversal.createdAt)})`}
                />
              ))}
              {reversals.map((reversal) => (
                <View
                  key={reversal.id}
                  style={{
                    marginTop: SPACING.xs,
                    paddingTop: SPACING.xs,
                    borderTopWidth: 1,
                    borderTopColor: COLORS.border,
                    gap: 3,
                  }}
                >
                  <AppText style={{ fontSize: 13, fontWeight: '700' }}>
                    Reversa {formatDate(reversal.createdAt)}
                  </AppText>
                  <Row label="Importe revertido" value={formatCents(reversal.amountCents)} />
                  <Detail text={`Motivo: ${reversal.reason}`} />
                  <Detail text={`Movimiento asociado al pago ${payment.id}`} />
                  <Detail text={`Importe no imputado revertido: ${formatCents(reversal.unallocatedAmountCents)}`} />
                  <AppText selectable style={{ color: COLORS.textSecondary, fontSize: 12, flexWrap: 'wrap' }}>
                    ID de reversa: {reversal.id}
                  </AppText>
                </View>
              ))}
              {confirmed && payment.origin === 'manual' ? (
                <ManualPaymentReversalForm
                  key={`${payment.id}-reversal`}
                  familyId={payment.familyId}
                  paymentId={payment.id}
                  originalAmountCents={payment.amountCents}
                  reversedAmountCents={reversedCents}
                  maxReversibleCents={payment.amountCents - reversedCents}
                  ledger={ledger}
                />
              ) : confirmed ? (
                <Detail text="El backend actual solo permite revertir pagos manuales." />
              ) : null}
            </View>
          </Card>
        );
      })}
    </>
  );
}

export default function FamilyLedgerSection({
  ledger,
  familyId,
  active,
}: {
  ledger: UseFamilyLedgerResult;
  familyId: string;
  active: boolean;
}) {
  const { COLORS } = useTheme();
  const { state, reload } = ledger;

  return (
    <>
      <SectionTitle>Cuenta corriente</SectionTitle>
      <ManualPaymentForm key={familyId} familyId={familyId} active={active} ledger={ledger} />

      {state.status === 'loading' ? (
        <Card><Loader /></Card>
      ) : state.status === 'error' ? (
        <Card>
          <View style={{ gap: SPACING.sm }}>
            <AppText style={{ color: COLORS.danger, fontSize: 14, fontWeight: '700' }}>
              No se pudo calcular la cuenta corriente
            </AppText>
            <AppText style={{ color: COLORS.textSecondary, fontSize: 13 }}>
              {state.message}
            </AppText>
            <AppText style={{ color: COLORS.textSecondary, fontSize: 12 }}>
              No se muestran saldos mientras la cuenta no pueda verificarse.
            </AppText>
            <AppButton title="Reintentar" onPress={() => void reload()} />
          </View>
        </Card>
      ) : (
        <>
          <BalanceCard ready={state} />
          <SectionTitle>Cargos</SectionTitle>
          <ChargesList ready={state} />
          <SectionTitle>Pagos</SectionTitle>
          <PaymentsList ready={state} ledger={ledger} />
        </>
      )}
    </>
  );
}
