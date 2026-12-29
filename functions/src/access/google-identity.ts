import { HttpsError } from 'firebase-functions/v2/https';

export interface GoogleIdentityUser {
  uid: string;
  email?: string;
  emailVerified: boolean;
  disabled: boolean;
  providerData: Array<{ providerId: string }>;
}

type FirebaseAuthToken = {
  email?: unknown;
  email_verified?: unknown;
  firebase?: {
    sign_in_provider?: unknown;
  };
};

export type CallableAuthIdentity = {
  uid: string;
  token?: FirebaseAuthToken;
};

export function normalizeVerifiedEmail(value: unknown): string {
  if (
    typeof value !== 'string'
    || value.trim().length === 0
    || value.length > 254
  ) {
    throw new HttpsError('permission-denied', 'A verified Google account email is required.');
  }

  const email = value.trim().toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    throw new HttpsError('permission-denied', 'A verified Google account email is required.');
  }
  return email;
}

export function isVerifiedGoogleIdentity(
  auth: CallableAuthIdentity | undefined,
  user: GoogleIdentityUser,
  expectedUid: string,
): boolean {
  if (
    !auth
    || auth.uid !== expectedUid
    || auth.token?.email_verified !== true
    || auth.token.firebase?.sign_in_provider !== 'google.com'
    || user.uid !== expectedUid
    || user.disabled
    || user.emailVerified !== true
    || !user.email
    || !user.providerData.some((provider) => provider.providerId === 'google.com')
  ) {
    return false;
  }

  try {
    return normalizeVerifiedEmail(auth.token.email) === normalizeVerifiedEmail(user.email);
  } catch {
    return false;
  }
}

export function requireVerifiedGoogleIdentity(
  auth: CallableAuthIdentity | undefined,
  user: GoogleIdentityUser,
  expectedUid: string,
): string {
  if (!isVerifiedGoogleIdentity(auth, user, expectedUid)) {
    throw new HttpsError(
      'permission-denied',
      'A verified Google account matching the invitation is required.',
    );
  }

  return normalizeVerifiedEmail(user.email);
}
