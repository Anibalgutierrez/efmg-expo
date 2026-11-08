import {
  useCallback,
  useRef,
  useState,
} from 'react';

import { useFocusEffect } from 'expo-router';

import {
  getFamilyLedgerData,
  type FamilyLedgerData,
} from '../services/treasury.service';

import {
  calculateFamilyLedger,
  type FamilyLedgerSummary,
} from '../utils/ledger-calculator';

export type FamilyLedgerState =
  | { readonly status: 'loading' }
  | { readonly status: 'error'; readonly message: string }
  | {
      readonly status: 'ready';
      readonly data: FamilyLedgerData;
      readonly summary: FamilyLedgerSummary;
    };

export interface UseFamilyLedgerResult {
  readonly state: FamilyLedgerState;
  readonly reload: () => Promise<void>;
}

function toMessage(error: unknown): string {
  if (error instanceof Error && error.message) return error.message;
  return 'No se pudo cargar la cuenta corriente.';
}

/**
 * Loads the family ledger and derives balances exclusively from the ledger
 * movements. Any read or integrity error yields an `error` state without
 * balances, so a partial or invented balance is never exposed.
 */
export function useFamilyLedger(
  familyId: string | undefined,
): UseFamilyLedgerResult {
  const [state, setState] = useState<FamilyLedgerState>({ status: 'loading' });
  const requestRef = useRef(0);

  const reload = useCallback(async () => {
    const requestId = ++requestRef.current;

    if (!familyId) {
      setState({ status: 'error', message: 'Falta el identificador de la familia.' });
      return;
    }

    setState({ status: 'loading' });

    try {
      const data = await getFamilyLedgerData(familyId);
      const summary = calculateFamilyLedger(
        data.charges,
        data.payments,
        data.paymentAllocations,
        data.paymentReversals,
        data.paymentAllocationReversals,
      );
      if (requestId !== requestRef.current) return;
      setState({ status: 'ready', data, summary });
    } catch (error) {
      if (requestId !== requestRef.current) return;
      setState({ status: 'error', message: toMessage(error) });
    }
  }, [familyId]);

  useFocusEffect(
    useCallback(() => {
      void reload();
      return () => {
        requestRef.current += 1;
      };
    }, [reload]),
  );

  return { state, reload };
}
