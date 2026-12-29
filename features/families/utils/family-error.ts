export function getFamilyErrorMessage(error: unknown): string {
  if (
    error instanceof Error
    && error.message.includes('Guardian invitation email delivery is not configured.')
  ) {
    return 'El proveedor de email no está configurado. No se creó ni se envió la invitación.';
  }

  if (
    error &&
    typeof error === 'object' &&
    'code' in error &&
    error.code === 'permission-denied'
  ) {
    return 'No tenés permiso para realizar esta operación.';
  }

  if (error instanceof Error && error.message) {
    return error.message;
  }

  return 'Ocurrió un error inesperado. Intentá nuevamente.';
}
