import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

test('profile gates family management using server-resolved capability', () => {
  const profileSource = readFileSync(
    new URL('../app/(tabs)/profile.tsx', import.meta.url),
    'utf8',
  );
  assert.match(profileSource, /resolveMyAccess/);
  assert.match(profileSource, /setCanManageFamilies\(access\.canManageFamilies\)/);
  assert.match(profileSource, /canManageFamilies\s*&&\s*\(/);
  assert.match(profileSource, /title="Gestión de familias"[\s\S]*?router\.push\('\/admin\/families'\)/);
});

test('emulator test-account login is restricted to the isolated project', () => {
  const authService = readFileSync(
    new URL('../services/auth/google-auth.service.ts', import.meta.url),
    'utf8',
  );
  const loginSource = readFileSync(new URL('../app/login.tsx', import.meta.url), 'utf8');

  const firebaseConfig = readFileSync(new URL('../firebase/config.ts', import.meta.url), 'utf8');
  assert.match(firebaseConfig, /EXPO_PUBLIC_USE_EMULATORS === 'true'/);
  assert.match(firebaseConfig, /EXPO_PUBLIC_FIREBASE_PROJECT_ID === ISOLATED_FAMILIES_PROJECT/);
  assert.match(firebaseConfig, /__efmgAuthEmulatorPort === ISOLATED_AUTH_EMULATOR_PORT/);
  assert.match(firebaseConfig, /__efmgFunctionsEmulatorPort === ISOLATED_FUNCTIONS_EMULATOR_PORT/);
  assert.match(authService, /auth\.app\.options\.projectId !== ISOLATED_FAMILIES_PROJECT/);
  assert.match(authService, /GoogleAuthProvider\.credential\(JSON\.stringify\(/);
  assert.match(authService, /signInWithCredential\(auth, credential\)/);
  assert.match(loginSource, /isIsolatedFamilyTestSignInEnabled\(\)/);
  assert.match(loginSource, /Entrar como administrador \(prueba\)/);
  assert.match(loginSource, /Entrar como usuario familiar \(prueba\)/);
  assert.match(loginSource, /Continuar con Google/);
});

test('family-management routes require the server-resolved capability', () => {
  const layoutSource = readFileSync(
    new URL('../app/admin/families/_layout.tsx', import.meta.url),
    'utf8',
  );
  assert.match(layoutSource, /resolveMyAccess\(\)/);
  assert.match(layoutSource, /access\.canManageFamilies\s*\?\s*'allowed'\s*:\s*'denied'/);
  assert.match(layoutSource, /status === 'denied'[\s\S]*?Redirect href="\/my-family"/);
  assert.match(layoutSource, /status === 'error'/);
});

test('guardian family listing uses server-resolved IDs and canonical link reads', () => {
  const service = readFileSync(
    new URL('../features/families/services/families.service.ts', import.meta.url),
    'utf8',
  );
  const backend = readFileSync(
    new URL('../functions/src/families/guardian-admin.ts', import.meta.url),
    'utf8',
  );
  assert.match(service, /'listMyFamilyIds'/);
  assert.match(service, /doc\(db, FAMILIES_COLLECTION, familyId, 'familyGuardianLinks', guardianId\)/);
  assert.doesNotMatch(service, /collectionGroup\(db, 'familyGuardianLinks'\)/);
  assert.match(backend, /export async function listMyFamilyIdsHandler/);
  assert.match(backend, /resolveActiveGuardianIdInTransaction\(/);
  assert.match(backend, /segments\[3\] !== guardianId/);
  assert.match(backend, /link\.familyId !== familyId/);
  assert.match(backend, /family\.status === 'active'/);
});

test('family guardian management preserves family context when registering a new profile', () => {
  const familyGuardians = readFileSync(
    new URL('../app/admin/families/[familyId]/guardians/index.tsx', import.meta.url),
    'utf8',
  );
  const newGuardian = readFileSync(
    new URL('../app/admin/guardians/new.tsx', import.meta.url),
    'utf8',
  );
  const service = readFileSync(
    new URL('../features/families/services/guardians.service.ts', import.meta.url),
    'utf8',
  );

  assert.match(familyGuardians, /\/admin\/guardians\/new\?familyId=\$\{encodeURIComponent\(family\.id\)\}/);
  assert.match(newGuardian, /useLocalSearchParams<\{ familyId\?: string \}>/);
  assert.match(newGuardian, /await createFamilyGuardianLink\(\{[\s\S]*?familyId,[\s\S]*?guardianId,[\s\S]*?relationship/);
  assert.match(familyGuardians, /encodeURIComponent\(family\.id\)/);
  assert.match(newGuardian, /\/admin\/guardians\/\$\{encodeURIComponent\(guardianId\)\}\?familyId=/);
  assert.match(service, /httpsCallable<[\s\S]*?'createGuardianProfile'/);
  assert.match(service, /httpsCallable<[\s\S]*?'createFamilyGuardianLink'/);
});

test('administrative access is resolved from capabilities and each module is permission-gated', () => {
  const profileSource = readFileSync(
    new URL('../app/(tabs)/profile.tsx', import.meta.url),
    'utf8',
  );
  const dashboardSource = readFileSync(new URL('../app/admin/index.tsx', import.meta.url), 'utf8');
  const guardiansLayout = readFileSync(
    new URL('../app/admin/guardians/_layout.tsx', import.meta.url),
    'utf8',
  );
  assert.match(profileSource, /access\.canManageFamilyGuardians/);
  assert.doesNotMatch(profileSource, /user\?\.role\s*===\s*'admin'/);
  assert.match(dashboardSource, /resolveMyAccess\(\)/);
  assert.doesNotMatch(dashboardSource, /user\?\.role\s*===\s*'admin'/);
  assert.match(dashboardSource, /currentAccess\.canManageFamilies\s*\?/);
  assert.match(dashboardSource, /currentAccess\.canManageFamilyGuardians\s*\?/);
  assert.match(dashboardSource, /title="Reintentar"/);
  assert.match(guardiansLayout, /access\.canManageFamilyGuardians\s*\?\s*'allowed'\s*:\s*'denied'/);
});

test('guardian invitation acceptance only submits operation ID and token to the server', () => {
  const service = readFileSync(
    new URL('../features/families/services/guardians.service.ts', import.meta.url),
    'utf8',
  );
  const invitationScreen = readFileSync(
    new URL('../app/guardian-invitation.tsx', import.meta.url),
    'utf8',
  );
  const guardianAdminScreen = readFileSync(
    new URL('../app/admin/guardians/[guardianId].tsx', import.meta.url),
    'utf8',
  );
  assert.match(service, /acceptGuardianAccountLink\([\s\S]*?\{ operationId, invitationToken \}/);
  assert.match(invitationScreen, /acceptGuardianAccountLink\(consumedCapture\.operationId, consumedCapture\.token\)/);
  assert.match(guardianAdminScreen, /confirmEmail: true/);
  assert.match(guardianAdminScreen, /startManualGuardianAccountLink\(/);
  assert.match(guardianAdminScreen, /title="Generar invitación"/);
  assert.match(guardianAdminScreen, /navigator\.clipboard\?\.writeText/);
  assert.match(guardianAdminScreen, /selectTextOnFocus/);
  assert.match(guardianAdminScreen, /setManualInvitationUrl\(null\)/);
  assert.match(service, /startManualGuardianAccountLink/);
  assert.match(guardianAdminScreen, /cancelGuardianAccountLinkOperation\(/);
  assert.match(guardianAdminScreen, /revokeGuardianAccount\(/);
  assert.match(guardianAdminScreen, /El email de contacto no es la identidad vinculada/);
});

test('family form requires the reference name and list preserves unnamed historical records', () => {
  const form = readFileSync(new URL('../app/admin/families/new.tsx', import.meta.url), 'utf8');
  const list = readFileSync(new URL('../app/admin/families/index.tsx', import.meta.url), 'utf8');
  assert.match(form, /label="Nombre de referencia"/);
  assert.match(form, /displayName\.trim\(\)/);
  assert.match(form, /createFamily\(normalizedDisplayName, status/);
  assert.match(list, /family\.displayName \?\? `Familia \(ID: \$\{family\.id\}\)`/);
});
