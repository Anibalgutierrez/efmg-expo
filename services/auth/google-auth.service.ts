import {
  GoogleAuthProvider,
  signInWithCredential,
  signInWithPopup,
} from 'firebase/auth';

import {
  auth,
  isIsolatedFamiliesEmulatorEnvironment,
} from '../../firebase/config';

const ISOLATED_FAMILIES_PROJECT = 'demo-efmg-families-isolated';

const isolatedTestAccounts = {
  admin: {
    email: 'families.manager@efmg.test',
    name: 'EFMG Test Family Manager',
    subject: 'efmg-isolated-families-manager-efmg-test',
  },
  user: {
    email: 'families.user@efmg.test',
    name: 'EFMG Test Family User',
    subject: 'efmg-isolated-families-user-efmg-test',
  },
} as const;

export type IsolatedFamilyTestAccount = keyof typeof isolatedTestAccounts;

export function isIsolatedFamilyTestSignInEnabled(): boolean {
  return isIsolatedFamiliesEmulatorEnvironment();
}

export async function signInWithGoogle() {

  const provider =
    new GoogleAuthProvider();

  const result =
    await signInWithPopup(
      auth,
      provider
    );

  return result.user;
}

export async function signInWithIsolatedFamilyTestAccount(
  account: IsolatedFamilyTestAccount,
) {
  if (
    !isIsolatedFamilyTestSignInEnabled()
    || auth.app.options.projectId !== ISOLATED_FAMILIES_PROJECT
  ) {
    throw new Error('Test-account sign-in is available only in the isolated EFMG emulator.');
  }

  const identity = isolatedTestAccounts[account];
  const credential = GoogleAuthProvider.credential(JSON.stringify({
    sub: identity.subject,
    email: identity.email,
    email_verified: true,
    name: identity.name,
  }));
  const result = await signInWithCredential(auth, credential);
  return result.user;
}

export async function signInWithIsolatedGuardianInvitationIdentity(email: string) {
  const normalizedEmail = email.trim().toLowerCase();
  if (
    !isIsolatedFamilyTestSignInEnabled()
    || auth.app.options.projectId !== ISOLATED_FAMILIES_PROJECT
    || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(normalizedEmail)
    || Object.values(isolatedTestAccounts).some((account) => account.email === normalizedEmail)
  ) {
    throw new Error('La identidad de prueba solo está disponible para un correo nuevo en el emulador aislado.');
  }

  const identity = {
    email: normalizedEmail,
    name: 'EFMG Test Guardian Invitee',
    subject: `efmg-isolated-invitee-${normalizedEmail}`,
  };
  const credential = GoogleAuthProvider.credential(JSON.stringify({
    sub: identity.subject,
    email: identity.email,
    email_verified: true,
    name: identity.name,
  }));
  const result = await signInWithCredential(auth, credential);
  return result.user;
}
