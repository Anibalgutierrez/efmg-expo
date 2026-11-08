export function parsePaymentAmount(value: string): number {
  const match = /^(\d+)(?:[.,](\d{1,2}))?$/.exec(value.trim());
  if (!match) {
    throw new Error('Ingresá un importe válido en pesos, con hasta dos decimales.');
  }
  const pesos = Number(match[1]);
  const cents = pesos * 100 + Number((match[2] ?? '').padEnd(2, '0'));
  if (!Number.isSafeInteger(cents) || cents <= 0) {
    throw new Error('El importe debe ser positivo y estar dentro del límite permitido.');
  }
  return cents;
}

export function formatPaymentAmount(cents: number): string {
  const sign = cents < 0 ? '-' : '';
  const absolute = Math.abs(cents);
  return `${sign}$ ${Math.trunc(absolute / 100).toLocaleString('es-AR')},${String(absolute % 100).padStart(2, '0')}`;
}
