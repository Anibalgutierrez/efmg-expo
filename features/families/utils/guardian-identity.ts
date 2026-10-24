export type GuardianIdentityInput = {
  phone: string;
  email?: string | null;
};

export type NormalizedGuardianIdentity = {
  phone: string;
  email?: string;
};

export function normalizeGuardianIdentity(
  identity: GuardianIdentityInput,
): NormalizedGuardianIdentity {
  const normalizedEmail = identity.email?.trim().toLowerCase();

  return {
    phone: identity.phone.replace(/\D/g, ''),
    ...(normalizedEmail ? { email: normalizedEmail } : {}),
  };
}
