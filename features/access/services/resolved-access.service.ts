import { getFunctions, httpsCallable } from 'firebase/functions';

import { auth } from '../../../firebase/config';

export type ResolvedMyAccess = {
  uid: string;
  assignments: Array<Record<string, unknown>>;
  guardianId: string | null;
  canManageFamilies: boolean;
  canManageFamilyGuardians: boolean;
};

/** Resolves the current account through the authenticated callable, without client-supplied identity. */
export async function resolveMyAccess(): Promise<ResolvedMyAccess> {
  const emulatorDiagnostics =
    process.env.EXPO_PUBLIC_USE_EMULATORS === 'true';
  const currentUser = auth.currentUser;
  const uid = currentUser?.uid;

  if (emulatorDiagnostics) {
    console.info('[resolveMyAccess] auth state', {
      hasCurrentUser: currentUser !== null,
      hasUid: typeof uid === 'string' && uid.length > 0,
    });
  }

  if (!uid) {
    if (emulatorDiagnostics) {
      console.error('[resolveMyAccess] auth failed', {
        code: 'client/authenticated-user-required',
        message: 'An authenticated user is required to resolve access.',
      });
    }
    throw new Error('An authenticated user is required to resolve access.');
  }

  const resolve = httpsCallable<void, ResolvedMyAccess>(
    getFunctions(auth.app),
    'resolveMyAccess',
  );
  if (emulatorDiagnostics) {
    console.info('[resolveMyAccess] invoking callable');
  }

  let response: Awaited<ReturnType<typeof resolve>>;
  try {
    response = await resolve();
  } catch (error: unknown) {
    if (emulatorDiagnostics) {
      const errorCode =
        error !== null && typeof error === 'object' && 'code' in error
          ? error.code
          : undefined;
      const safeCode =
        typeof errorCode === 'string'
        && /^[a-z][a-z0-9-]*(?:\/[a-z][a-z0-9-]*)?$/i.test(errorCode)
          ? errorCode
          : 'unknown';
      const rawMessage = error instanceof Error ? error.message : '';
      const safeMessages = new Set([
        'An authenticated user is required to resolve access.',
        'Authentication is required.',
        'The authenticated account could not be verified.',
        'A verified Google account email is required.',
        'This account has no active authorization.',
        'This authorization is already linked to another account.',
        'The account is linked to a different authorization.',
        'Access resolution failed.',
      ]);
      const isGenericFirebaseMessage =
        /^Firebase: Error \(functions\/[a-z0-9-]+\)\.?$/i.test(rawMessage);

      console.error('[resolveMyAccess] callable failed', {
        responseReceived: false,
        code: safeCode,
        message: safeMessages.has(rawMessage) || isGenericFirebaseMessage
          ? rawMessage
          : 'Non-standard error message omitted for privacy.',
      });
    }
    throw error;
  }

  if (emulatorDiagnostics) {
    console.info('[resolveMyAccess] callable response received', {
      responseReceived: true,
    });
  }

  const access = response.data;
  if (emulatorDiagnostics) {
    const guardianId = access?.guardianId;
    console.info('[resolveMyAccess] response shape', {
      isNullish: access === null || access === undefined,
      propertyNames:
        access !== null && typeof access === 'object'
          ? Object.keys(access)
          : [],
      uidType: typeof access?.uid,
      assignmentsType: typeof access?.assignments,
      assignmentsIsArray: Array.isArray(access?.assignments),
      canManageFamiliesType: typeof access?.canManageFamilies,
      canManageFamilyGuardiansType: typeof access?.canManageFamilyGuardians,
      guardianId: {
        kind: guardianId === null ? 'null' : typeof guardianId,
        ...(typeof guardianId === 'string'
          ? { length: guardianId.length }
          : {}),
      },
    });

    const failedConditions: string[] = [];
    if (!access) failedConditions.push('response is truthy');
    if (access && access.uid !== uid) {
      failedConditions.push('uid matches authenticated uid');
    }
    if (access && !Array.isArray(access.assignments)) {
      failedConditions.push('assignments is an array');
    }
    if (access && typeof access.canManageFamilies !== 'boolean') {
      failedConditions.push('canManageFamilies is boolean');
    }
    if (access && typeof access.canManageFamilyGuardians !== 'boolean') {
      failedConditions.push('canManageFamilyGuardians is boolean');
    }
    if (
      access
      && access.guardianId !== null
      && (
        typeof access.guardianId !== 'string'
        || access.guardianId.trim().length === 0
        || access.guardianId.length > 140
        || access.guardianId.includes('/')
      )
    ) {
      failedConditions.push(
        'guardianId is null or a valid non-empty string of at most 140 characters without "/"',
      );
    }

    console.info('[resolveMyAccess] validation', {
      passed: failedConditions.length === 0,
      failedConditions,
    });
  }
  if (
    !access
    || access.uid !== uid
    || !Array.isArray(access.assignments)
    || typeof access.canManageFamilies !== 'boolean'
    || typeof access.canManageFamilyGuardians !== 'boolean'
    || (
      access.guardianId !== null
      && (
        typeof access.guardianId !== 'string'
        || access.guardianId.trim().length === 0
        || access.guardianId.length > 140
        || access.guardianId.includes('/')
      )
    )
  ) {
    throw new Error('The resolved access response is invalid.');
  }
  return access;
}
