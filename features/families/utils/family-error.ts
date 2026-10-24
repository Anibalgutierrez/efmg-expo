export function getFamilyErrorMessage(error: unknown): string {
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
