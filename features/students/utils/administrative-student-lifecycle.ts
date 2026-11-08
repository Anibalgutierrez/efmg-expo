export type AdministrativeStudentLifecycleStatus = 'active' | 'withdrawn' | 'archived';

const ARGENTINA_TIME_ZONE = 'America/Argentina/Buenos_Aires';

export function normalizeArgentinaCalendarDateMillis(valueMillis: number): number {
  if (!Number.isFinite(valueMillis)) {
    throw new Error('Administrative dates must be valid timestamps.');
  }

  const dateParts = new Intl.DateTimeFormat('en-CA', {
    timeZone: ARGENTINA_TIME_ZONE,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(new Date(valueMillis));
  const part = (type: 'year' | 'month' | 'day') => (
    dateParts.find((datePart) => datePart.type === type)?.value
  );
  const year = part('year');
  const month = part('month');
  const day = part('day');
  if (!year || !month || !day) {
    throw new Error('Could not determine the administrative date in Buenos Aires.');
  }

  return Date.parse(`${year}-${month}-${day}T00:00:00-03:00`);
}

export function assertAdministrativeStudentLifecycle(
  status: AdministrativeStudentLifecycleStatus,
  enrollmentDateMillis: number,
  withdrawalDateMillis?: number,
): void {
  if (!Number.isFinite(enrollmentDateMillis)) {
    throw new Error('enrollmentDate must be a valid administrative date.');
  }

  if (
    withdrawalDateMillis !== undefined
    && (
      !Number.isFinite(withdrawalDateMillis)
      || normalizeArgentinaCalendarDateMillis(withdrawalDateMillis)
        < normalizeArgentinaCalendarDateMillis(enrollmentDateMillis)
    )
  ) {
    throw new Error('The withdrawal date cannot be earlier than the enrollment date.');
  }

  if (status === 'withdrawn' && withdrawalDateMillis === undefined) {
    throw new Error('A withdrawn student must include a withdrawal date.');
  }
}
