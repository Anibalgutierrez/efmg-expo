
import { isValidFeePeriod } from './fee-schedule-domain';

export type FamilyPeriodOutcomeKind = 'charge' | 'full_waiver';

export interface FamilyPeriodOutcomeBase {
  readonly familyId: string;
  readonly period: string;
  readonly createdAt: string;
  readonly createdBy: string;
}

export interface FamilyPeriodOutcomeCharge extends FamilyPeriodOutcomeBase {
  readonly kind: 'charge';
  readonly chargeId: string;
  readonly amountCents: number;
  readonly subtotalCents: number | null;
  readonly discountCents: number | null;
  readonly discountType: 'none' | 'fixed' | 'percentage' | 'unknown';
  readonly discountVersionId: string | null;
  readonly generalFeeVersionId: string | null;
  readonly individualFees: readonly {
    readonly studentId: string;
    readonly amountCents: number;
    readonly source: 'individual' | 'general';
  }[] | null;
  readonly historical: boolean;
}

export interface FamilyPeriodOutcomeFullWaiver extends FamilyPeriodOutcomeBase {
  readonly kind: 'full_waiver';
  readonly subtotalCents: number;
  readonly waiverVersionId: string;
  readonly waiverReason: string;
  readonly waiverResponsibleId: string;
  readonly effectivePeriod: string;
  readonly endExclusivePeriod?: string;
  readonly historical: boolean;
}

export type FamilyPeriodOutcome =
  | FamilyPeriodOutcomeCharge
  | FamilyPeriodOutcomeFullWaiver;

function assertAuditMetadata(
  createdAt: string,
  createdBy: string,
): void {
  const isoTimestampPattern =
    /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/;

  if (
    typeof createdAt !== 'string'
    || !isoTimestampPattern.test(createdAt)
    || !Number.isFinite(Date.parse(createdAt))
  ) {
    throw new Error('A valid ISO timestamp is required.');
  }

  if (typeof createdBy !== 'string' || !createdBy.trim()) {
    throw new Error('A creator id is required.');
  }
}

export function familyPeriodOutcomeId(
  familyId: string,
  period: string,
): string {
  if (
    typeof familyId !== 'string'
    || !familyId.trim()
    || !isValidFeePeriod(period)
  ) {
    throw new Error('A valid family id and period are required.');
  }

  return `${familyId}_${period}`;
}

export function assertFamilyPeriodOutcome(
  outcome: FamilyPeriodOutcome,
): void {
  if (
    !outcome
    || typeof outcome.familyId !== 'string'
    || !outcome.familyId.trim()
    || !isValidFeePeriod(outcome.period)
  ) {
    throw new Error(
      'A family period outcome must have a valid family id and period.',
    );
  }

  assertAuditMetadata(outcome.createdAt, outcome.createdBy);

  if (typeof outcome.historical !== 'boolean') {
    throw new Error('A family period outcome must declare its historical status.');
  }

  switch (outcome.kind) {
    case 'charge': {
      if (typeof outcome.chargeId !== 'string' || !outcome.chargeId.trim()) {
        throw new Error('A charge outcome must have a charge id.');
      }

      if (
        !Number.isSafeInteger(outcome.amountCents)
        || outcome.amountCents <= 0
      ) {
        throw new Error(
          'A charge outcome must have a positive amount in cents.',
        );
      }

      if (
        outcome.discountType !== 'none'
        && outcome.discountType !== 'fixed'
        && outcome.discountType !== 'percentage'
        && outcome.discountType !== 'unknown'
      ) {
        throw new Error('A charge outcome must have a valid discount type.');
      }

      if (
        outcome.subtotalCents !== null
        && (
          !Number.isSafeInteger(outcome.subtotalCents)
          || outcome.subtotalCents <= 0
        )
      ) {
        throw new Error(
          'A charge outcome subtotal must be a positive safe integer when present.',
        );
      }

      if (
        outcome.discountCents !== null
        && (
          !Number.isSafeInteger(outcome.discountCents)
          || outcome.discountCents < 0
        )
      ) {
        throw new Error(
          'A charge outcome discount cents must be a non-negative safe integer when present.',
        );
      }

      if (
        outcome.discountType === 'none'
        && outcome.discountCents !== null
        && outcome.discountCents !== 0
      ) {
        throw new Error(
          'A charge without a discount must have zero discount cents.',
        );
      }

            if (!outcome.historical) {
          if (
            outcome.subtotalCents === null
            || outcome.discountCents === null
            || outcome.discountType === 'unknown'
          ) {
            throw new Error(
              'A new charge outcome must have a complete discount breakdown.',
            );
          }
        }

        if (
          outcome.subtotalCents !== null
          && outcome.discountCents !== null
        ) {
          if (outcome.discountCents > outcome.subtotalCents) {
            throw new Error(
              'A charge outcome discount cannot exceed its subtotal.',
            );
          }

          if (
            outcome.amountCents
            !== outcome.subtotalCents - outcome.discountCents
          ) {
            throw new Error(
              'A charge outcome amount must equal subtotal minus discount.',
            );
          }
        }

      break;
    }

    case 'full_waiver': {
      if (
        typeof outcome.waiverVersionId !== 'string'
        || !outcome.waiverVersionId.trim()
      ) {
        throw new Error(
          'A full waiver outcome must have a waiver version id.',
        );
      }

      if (
        typeof outcome.waiverReason !== 'string'
        || !outcome.waiverReason.trim()
      ) {
        throw new Error('A full waiver outcome must have a reason.');
      }

      if (
        typeof outcome.waiverResponsibleId !== 'string'
        || !outcome.waiverResponsibleId.trim()
      ) {
        throw new Error(
          'A full waiver outcome must have a responsible id.',
        );
      }

      if (!isValidFeePeriod(outcome.effectivePeriod)) {
        throw new Error(
          'A full waiver outcome must have a valid effective period.',
        );
      }

      if (
        !Number.isSafeInteger(outcome.subtotalCents)
        || outcome.subtotalCents <= 0
      ) {
        throw new Error(
          'A full waiver outcome must have a positive subtotal in cents.',
        );
      }

      if (outcome.effectivePeriod > outcome.period) {
        throw new Error(
          'A full waiver cannot apply before its effective period.',
        );
      }

      if (outcome.endExclusivePeriod !== undefined) {
        if (
          !isValidFeePeriod(outcome.endExclusivePeriod)
          || outcome.endExclusivePeriod <= outcome.effectivePeriod
        ) {
          throw new Error(
            'A full waiver end period must be valid and later than its effective period.',
          );
        }

        if (outcome.period >= outcome.endExclusivePeriod) {
          throw new Error(
            'A full waiver cannot apply at or after its end-exclusive period.',
          );
        }
      }

      break;
    }

    default:
      throw new Error('Unknown family period outcome kind.');
  }
}

export function isChargeOutcome(
  outcome: FamilyPeriodOutcome,
): outcome is FamilyPeriodOutcomeCharge {
  return outcome.kind === 'charge';
}

export function isFullWaiverOutcome(
  outcome: FamilyPeriodOutcome,
): outcome is FamilyPeriodOutcomeFullWaiver {
  return outcome.kind === 'full_waiver';
}

export function hasChargeAndWaiverConflict(
  outcomes: readonly FamilyPeriodOutcome[],
): boolean {
  const seen = new Map<string, Set<FamilyPeriodOutcomeKind>>();

  for (const outcome of outcomes) {
    const key = JSON.stringify([outcome.familyId, outcome.period]);
    const kinds = seen.get(key) ?? new Set<FamilyPeriodOutcomeKind>();

    kinds.add(outcome.kind);
    seen.set(key, kinds);

    if (kinds.has('charge') && kinds.has('full_waiver')) {
      return true;
    }
  }

  return false;
}

export function buildHistoricalChargeOutcome(
  familyId: string,
  period: string,
  chargeId: string,
  amountCents: number,
  createdBy: string,
  createdAt: string,
): FamilyPeriodOutcomeCharge {
  if (
    typeof familyId !== 'string'
    || !familyId.trim()
    || !isValidFeePeriod(period)
  ) {
    throw new Error('A valid family id and period are required.');
  }

  if (typeof chargeId !== 'string' || !chargeId.trim()) {
    throw new Error('A charge id is required.');
  }

  if (!Number.isSafeInteger(amountCents) || amountCents <= 0) {
    throw new Error('A positive amount in cents is required.');
  }

  assertAuditMetadata(createdAt, createdBy);

  const outcome: FamilyPeriodOutcomeCharge = {
    kind: 'charge',
    familyId,
    period,
    chargeId,
    amountCents,
    subtotalCents: null,
    discountCents: null,
    discountType: 'unknown',
    discountVersionId: null,
    generalFeeVersionId: null,
    individualFees: null,
    historical: true,
    createdAt,
    createdBy,
  };

  assertFamilyPeriodOutcome(outcome);

  return outcome;
}
