const DEFAULT_AUTHENTICATED_PATH = '/(tabs)';
const INVITATION_PATH = '/guardian-invitation';
const URL_BASE = 'https://efmg.invalid';

function isValidOperationId(value: string): boolean {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value)
    || /^[A-Za-z0-9_-]{20}$/.test(value);
}

function isValidInvitationFragment(fragment: string): boolean {
  return /^#token=[A-Za-z0-9_-]{43}$/.test(fragment);
}

export function isGuardianInvitationPath(pathname: string): boolean {
  return pathname.replace(/\/+$/, '') === INVITATION_PATH;
}

export function shouldRedirectUnauthenticatedToLogin(
  hasUser: boolean,
  pathname: string,
): boolean {
  return !hasUser
    && pathname !== '/login'
    && !isGuardianInvitationPath(pathname);
}

export function buildCurrentDestination(
  pathname: string,
  search: string,
  hash: string,
): string {
  return `${pathname}${search}${hash}` || pathname;
}

export function buildLoginRedirectHref(destination: string): string {
  let target: URL;
  try {
    target = new URL(destination, URL_BASE);
  } catch {
    return `/login?returnTo=${encodeURIComponent(DEFAULT_AUTHENTICATED_PATH)}`;
  }

  if (target.origin !== URL_BASE || target.pathname === '/login') {
    return `/login?returnTo=${encodeURIComponent(DEFAULT_AUTHENTICATED_PATH)}`;
  }

  if (isGuardianInvitationPath(target.pathname)) {
    const operationIds = target.searchParams.getAll('operationId');
    if (
      target.pathname !== INVITATION_PATH
      || operationIds.length !== 1
      || !isValidOperationId(operationIds[0])
      || !isValidInvitationFragment(target.hash)
    ) {
      return `/login?returnTo=${encodeURIComponent(DEFAULT_AUTHENTICATED_PATH)}`;
    }

    const returnTo = `${target.pathname}${target.search}`;
    return `/login?returnTo=${encodeURIComponent(returnTo)}${target.hash}`;
  }

  const returnTo = `${target.pathname}${target.search}${target.hash}`;
  return `/login?returnTo=${encodeURIComponent(returnTo)}`;
}

export function resolveSafeReturnTo(
  value: string | string[] | undefined,
  loginFragment: string,
): string {
  const candidate = Array.isArray(value) ? value[0] : value;

  if (!candidate || !candidate.startsWith('/') || candidate.startsWith('//')) {
    return DEFAULT_AUTHENTICATED_PATH;
  }

  try {
    const target = new URL(candidate, URL_BASE);
    if (target.origin !== URL_BASE || target.pathname === '/login') {
      return DEFAULT_AUTHENTICATED_PATH;
    }

    if (isGuardianInvitationPath(target.pathname)) {
      const operationIds = target.searchParams.getAll('operationId');
      if (
        target.pathname !== INVITATION_PATH
        || target.hash
        || operationIds.length !== 1
        || !isValidOperationId(operationIds[0])
        || !isValidInvitationFragment(loginFragment)
      ) {
        return DEFAULT_AUTHENTICATED_PATH;
      }
      return `${target.pathname}${target.search}${loginFragment}`;
    }

    return `${target.pathname}${target.search}${target.hash}`;
  } catch {
    return DEFAULT_AUTHENTICATED_PATH;
  }
}
