export type GuardianInvitationCapture = {
  operationId: string;
  token: string;
  captureId: string;
};

const APPROVED_GUARDIAN_INVITATION_ORIGIN = 'https://efmartinguemes.web.app';
const LOCAL_GUARDIAN_INVITATION_ORIGIN = 'http://localhost:8081';

export function rewriteGuardianInvitationUrlForLocalEmulator(invitationUrl: string): string {
  if (!invitationUrl.startsWith(`${APPROVED_GUARDIAN_INVITATION_ORIGIN}/guardian-invitation?`)) {
    throw new Error('La URL de invitación no tiene el origen o la ruta esperados.');
  }
  const suffix = invitationUrl.slice(APPROVED_GUARDIAN_INVITATION_ORIGIN.length);
  const parsed = new URL(invitationUrl);
  const operationIds = parsed.searchParams.getAll('operationId');
  const fragmentEntries = [...new URLSearchParams(parsed.hash.slice(1)).entries()];
  if (
    parsed.origin !== APPROVED_GUARDIAN_INVITATION_ORIGIN
    || parsed.pathname !== '/guardian-invitation'
    || operationIds.length !== 1
    || fragmentEntries.length !== 1
    || fragmentEntries[0][0] !== 'token'
    || !/^[A-Za-z0-9_-]{43}$/.test(fragmentEntries[0][1])
  ) {
    throw new Error('La URL de invitación local no contiene una operación y un token válidos.');
  }
  return `${LOCAL_GUARDIAN_INVITATION_ORIGIN}${suffix}`;
}

type GuardianInvitationWindow = Window & {
  __EFMG_GUARDIAN_INVITATION_CAPTURE__?: GuardianInvitationCapture;
};

type CaptureListener = (capture: GuardianInvitationCapture | null) => void;

const listeners = new Set<CaptureListener>();
let capturedInvitation: GuardianInvitationCapture | null = null;
let captureStateInitialized = false;
let captureSequence = 0;

function parseOperationId(value: string | null): string | null {
  if (!value) return null;
  if (/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value)) {
    return value.toLowerCase();
  }
  return /^[A-Za-z0-9_-]{20}$/.test(value) ? value : null;
}

function parseTokenFragment(fragment: string): string | null {
  const params = new URLSearchParams(fragment.startsWith('#') ? fragment.slice(1) : fragment);
  const entries = [...params.entries()];
  if (entries.length !== 1 || entries[0][0] !== 'token') return null;
  const token = entries[0][1];
  return /^[A-Za-z0-9_-]{43}$/.test(token) ? token : null;
}

function newCaptureId(): string {
  captureSequence += 1;
  const random = typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
    ? crypto.randomUUID()
    : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
  return `${random}-${captureSequence.toString(36)}`;
}

function parseCapture(
  operationId: string | null,
  fragment: string,
  captureId = newCaptureId(),
): GuardianInvitationCapture | null {
  const parsedOperationId = parseOperationId(operationId);
  const token = parseTokenFragment(fragment);
  if (!parsedOperationId || !token || !captureId) return null;
  return { operationId: parsedOperationId, token, captureId };
}

function publishCapture(capture: GuardianInvitationCapture | null): void {
  capturedInvitation = capture;
  captureStateInitialized = true;
  for (const listener of listeners) listener(capture);
}

export function captureWebGuardianInvitationFragment(): boolean {
  if (typeof window === 'undefined' || window.location.pathname !== '/guardian-invitation') {
    return false;
  }
  const fragment = window.location.hash;
  if (!fragment) return false;
  const params = new URLSearchParams(window.location.search);
  const operationIds = params.getAll('operationId');
  publishCapture(parseCapture(operationIds.length === 1 ? operationIds[0] : null, fragment));
  window.history.replaceState(
    window.history.state,
    '',
    `${window.location.pathname}${window.location.search}`,
  );
  return true;
}

export function captureNativeGuardianInvitationUrl(path: string): string {
  try {
    const url = new URL(path, 'https://efmg.invalid');
    const routePath = url.protocol === 'http:' || url.protocol === 'https:'
      ? url.pathname
      : `/${url.host}${url.pathname}`;
    if (routePath === '/guardian-invitation' && url.hash) {
      const operationIds = url.searchParams.getAll('operationId');
      publishCapture(parseCapture(operationIds.length === 1 ? operationIds[0] : null, url.hash));
      url.hash = '';
      return `${routePath}${url.search}`;
    }
  } catch {
    // Expo Router will handle malformed deep links as it normally does.
  }
  return path;
}

export function subscribeToGuardianInvitationCaptures(listener: CaptureListener): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function takeGuardianInvitationCapture(
  expectedOperationId?: string,
): GuardianInvitationCapture | null {
  if (typeof window !== 'undefined') {
    const browserWindow = window as GuardianInvitationWindow;
    const bootstrapCapture = browserWindow.__EFMG_GUARDIAN_INVITATION_CAPTURE__;
    if (bootstrapCapture) {
      delete browserWindow.__EFMG_GUARDIAN_INVITATION_CAPTURE__;
      if (!captureStateInitialized) {
        const parsed = parseCapture(
          bootstrapCapture.operationId,
          `token=${encodeURIComponent(bootstrapCapture.token)}`,
          bootstrapCapture.captureId,
        );
        capturedInvitation = parsed;
        captureStateInitialized = true;
      }
    }
  }
  if (!capturedInvitation) return null;
  if (expectedOperationId && capturedInvitation.operationId !== expectedOperationId) return null;
  const capture = capturedInvitation;
  capturedInvitation = null;
  return capture;
}

export function getGuardianInvitationErrorMessage(error: unknown): string {
  const code = error !== null && typeof error === 'object' && 'code' in error
    ? error.code
    : undefined;

  if (code === 'functions/permission-denied') {
    return 'No se pudo verificar que esta cuenta Google tenga el email confirmado destinatario.';
  }
  if (code === 'functions/deadline-exceeded') {
    return 'La invitación venció. Pedile a administración que genere una nueva.';
  }
  if (code === 'functions/failed-precondition') {
    return 'La invitación fue cancelada o ya no está disponible. Pedí una nueva.';
  }
  if (code === 'functions/not-found') {
    return 'No se encontró la invitación. Abrí el enlace original o pedí uno nuevo.';
  }
  if (code === 'functions/already-exists') {
    return 'Esta cuenta ya tiene una vinculación activa. Contactá a administración si necesitás cambiarla.';
  }
  if (code === 'functions/invalid-argument') {
    return 'El enlace de invitación no es válido. Pedí uno nuevo.';
  }
  if (code === 'auth/popup-closed-by-user' || code === 'auth/cancelled-popup-request') {
    return 'Se canceló el inicio de sesión con Google.';
  }

  return 'No se pudo completar la vinculación.';
}
