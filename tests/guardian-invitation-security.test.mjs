import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

const require = createRequire(import.meta.url);
const ts = require('typescript');
const sourcePath = new URL(
  '../features/families/utils/guardian-invitation-security.ts',
  import.meta.url,
);
const source = readFileSync(sourcePath, 'utf8');
const { outputText } = ts.transpileModule(source, {
  compilerOptions: {
    module: ts.ModuleKind.CommonJS,
    target: ts.ScriptTarget.ES2022,
  },
});
const securityModule = { exports: {} };
new Function('exports', 'module', outputText)(securityModule.exports, securityModule);
function loadFreshSecurityModule() {
  const freshModule = { exports: {} };
  new Function('exports', 'module', outputText)(freshModule.exports, freshModule);
  return freshModule.exports;
}
const {
  captureNativeGuardianInvitationUrl,
  captureWebGuardianInvitationFragment,
  getGuardianInvitationErrorMessage,
  rewriteGuardianInvitationUrlForLocalEmulator,
  subscribeToGuardianInvitationCaptures,
  takeGuardianInvitationCapture,
} = securityModule.exports;

const operationOne = 'b6b99c4f-9d39-4e03-b3ef-5f5ef1c9bd87';
const operationTwo = '1f355c6c-886c-490b-a002-e9ad29c8647c';
const tokenOne = 'A'.repeat(43);
const tokenTwo = 'B'.repeat(43);

test('local emulator rewrite changes only the trusted origin and preserves operation and token fragment', () => {
  const token = 'Z'.repeat(43);
  const publicUrl = `https://efmartinguemes.web.app/guardian-invitation?operationId=${operationOne}#token=${token}`;
  const localUrl = rewriteGuardianInvitationUrlForLocalEmulator(publicUrl);
  assert.equal(localUrl, `http://localhost:8081/guardian-invitation?operationId=${operationOne}#token=${token}`);
  const parsed = new URL(localUrl);
  assert.equal(parsed.searchParams.get('operationId'), operationOne);
  assert.equal(parsed.hash, `#token=${token}`);
  for (const invalid of [
    publicUrl.replace('https://efmartinguemes.web.app', 'https://example.com'),
    publicUrl.replace('/guardian-invitation?', '/other?'),
    publicUrl.replace(`#token=${token}`, ''),
  ]) {
    assert.throws(() => rewriteGuardianInvitationUrlForLocalEmulator(invalid));
  }
});

function withBrowserUrl(href, callback) {
  const url = new URL(href);
  const previousWindow = globalThis.window;
  globalThis.window = {
    location: url,
    history: {
      state: { router: true },
      replaceState(_state, _title, next) {
        url.href = new URL(next, url).href;
      },
    },
  };
  try {
    return callback(url);
  } finally {
    if (previousWindow === undefined) delete globalThis.window;
    else globalThis.window = previousWindow;
  }
}

test('cold load consumes the atomic capture prepared by the early HTML bootstrap', () => {
  withBrowserUrl(
    `http://localhost:8081/guardian-invitation?operationId=${operationOne}`,
    () => {
      globalThis.window.__EFMG_GUARDIAN_INVITATION_CAPTURE__ = {
        operationId: operationOne,
        token: tokenOne,
        captureId: 'cold-load-capture',
      };
      const capture = takeGuardianInvitationCapture(operationOne);
      assert.deepEqual(capture, {
        operationId: operationOne,
        token: tokenOne,
        captureId: 'cold-load-capture',
      });
      assert.equal(takeGuardianInvitationCapture(operationOne), null);
    },
  );
});

test('internal navigation captures a fragment already present when the screen effect starts', () => {
  withBrowserUrl(
    `http://localhost:8081/guardian-invitation?operationId=${operationOne}#token=${tokenOne}`,
    (url) => {
      assert.equal(captureWebGuardianInvitationFragment(), true);
      const capture = takeGuardianInvitationCapture(operationOne);
      assert.equal(capture.token, tokenOne);
      assert.equal(capture.operationId, operationOne);
      assert.equal(url.hash, '');
    },
  );
});

test('the +html.tsx bootstrap handoff is consumed once by the invitation route', () => {
  const htmlSource = readFileSync(new URL('../app/+html.tsx', import.meta.url), 'utf8');
  const freshSecurity = loadFreshSecurityModule();
  assert.match(htmlSource, /__EFMG_GUARDIAN_INVITATION_CAPTURE__=\{operationId:o,token:t,captureId:c\}/);
  assert.match(htmlSource, /history\.replaceState/);
  withBrowserUrl(
    `http://localhost:8081/guardian-invitation?operationId=${operationTwo}`,
    () => {
      globalThis.window.__EFMG_GUARDIAN_INVITATION_CAPTURE__ = {
        operationId: operationTwo,
        token: tokenTwo,
        captureId: 'html-bootstrap-capture',
      };
      assert.equal(freshSecurity.captureWebGuardianInvitationFragment(), false);
      assert.equal(freshSecurity.takeGuardianInvitationCapture(operationTwo).token, tokenTwo);
      assert.equal(freshSecurity.takeGuardianInvitationCapture(operationTwo), null);
    },
  );
});

test('no fragment and no bootstrap capture leaves the invitation empty', () => {
  withBrowserUrl(
    `http://localhost:8081/guardian-invitation?operationId=${operationOne}`,
    () => {
      assert.equal(captureWebGuardianInvitationFragment(), false);
      assert.equal(takeGuardianInvitationCapture(operationOne), null);
    },
  );
});

test('initial capture and later hashchange handling cannot consume one capture twice', () => {
  const notifications = [];
  const unsubscribe = subscribeToGuardianInvitationCaptures((capture) => notifications.push(capture));
  try {
    withBrowserUrl(
      `http://localhost:8081/guardian-invitation?operationId=${operationOne}#token=${tokenOne}`,
      (url) => {
        assert.equal(captureWebGuardianInvitationFragment(), true);
        const capture = takeGuardianInvitationCapture(operationOne);
        assert.equal(capture.token, tokenOne);
        assert.equal(takeGuardianInvitationCapture(operationOne), null);
        assert.equal(notifications.length, 1);
        assert.equal(notifications[0].captureId, capture.captureId);
        assert.equal(url.hash, '');
        assert.equal(captureWebGuardianInvitationFragment(), false);
        assert.equal(takeGuardianInvitationCapture(operationOne), null);
        assert.equal(notifications.length, 1);
      },
    );
  } finally {
    unsubscribe();
  }
});

test('web capture atomically binds operation, token and unique capture ID before removing the fragment', () => {
  withBrowserUrl(
    `https://efmg.test/guardian-invitation?operationId=${operationOne}#token=${tokenOne}`,
    (url) => {
      const initialDocumentRequest = `${url.origin}${url.pathname}${url.search}`;
      assert.equal(initialDocumentRequest.includes(tokenOne), false);
      assert.equal(captureWebGuardianInvitationFragment(), true);
      const capture = takeGuardianInvitationCapture(operationOne);
      assert.deepEqual(
        { operationId: capture.operationId, token: capture.token },
        { operationId: operationOne, token: tokenOne },
      );
      assert.ok(capture.captureId);
      assert.equal(takeGuardianInvitationCapture(operationOne), null);
      assert.equal(url.hash, '');
      assert.equal(url.href.includes(tokenOne), false);
    },
  );
});

test('a new capture invalidates the prior pair and notifies open-screen subscribers', () => {
  const notifications = [];
  const unsubscribe = subscribeToGuardianInvitationCaptures((capture) => {
    notifications.push(capture);
  });
  try {
    captureNativeGuardianInvitationUrl(
      `https://efmg.test/guardian-invitation?operationId=${operationOne}#token=${tokenOne}`,
    );
    const first = notifications.at(-1);
    captureNativeGuardianInvitationUrl(
      `efmg://guardian-invitation?operationId=${operationTwo}#token=${tokenTwo}`,
    );
    const second = notifications.at(-1);
    assert.equal(first.operationId, operationOne);
    assert.equal(second.operationId, operationTwo);
    assert.equal(first.token, tokenOne);
    assert.equal(second.token, tokenTwo);
    assert.notEqual(first.captureId, second.captureId);
    assert.equal(takeGuardianInvitationCapture(operationOne), null);
    assert.deepEqual(takeGuardianInvitationCapture(operationTwo), second);
    assert.equal(takeGuardianInvitationCapture(), null);
  } finally {
    unsubscribe();
  }
});

test('two links with the same operation ID and different tokens remain distinct captures', () => {
  captureNativeGuardianInvitationUrl(
    `https://efmg.test/guardian-invitation?operationId=${operationOne}#token=${tokenOne}`,
  );
  const first = takeGuardianInvitationCapture(operationOne);
  captureNativeGuardianInvitationUrl(
    `https://efmg.test/guardian-invitation?operationId=${operationOne}#token=${tokenTwo}`,
  );
  const second = takeGuardianInvitationCapture(operationOne);
  assert.equal(first.token, tokenOne);
  assert.equal(second.token, tokenTwo);
  assert.notEqual(first.captureId, second.captureId);
});

test('native cold and warm links preserve the atomic pair and remove the fragment from the routed URL', () => {
  const incoming = `https://efmg.test/guardian-invitation?operationId=${operationOne}#token=${tokenOne}`;
  assert.equal(
    captureNativeGuardianInvitationUrl(incoming),
    `/guardian-invitation?operationId=${operationOne}`,
  );
  assert.equal(takeGuardianInvitationCapture(operationOne).token, tokenOne);
  assert.equal(
    captureNativeGuardianInvitationUrl(
      `efmg://guardian-invitation?operationId=${operationTwo}#token=${tokenTwo}`,
    ),
    `/guardian-invitation?operationId=${operationTwo}`,
  );
  assert.equal(takeGuardianInvitationCapture(operationTwo).token, tokenTwo);
});

test('malformed or mismatched captures invalidate prior state and cannot be consumed as another operation', () => {
  captureNativeGuardianInvitationUrl(
    `https://efmg.test/guardian-invitation?operationId=${operationOne}#token=${tokenOne}`,
  );
  assert.equal(takeGuardianInvitationCapture(operationTwo), null);
  assert.equal(takeGuardianInvitationCapture(operationOne).token, tokenOne);

  withBrowserUrl(
    `https://efmg.test/guardian-invitation?operationId=${operationTwo}#token=short`,
    (url) => {
      assert.equal(captureWebGuardianInvitationFragment(), true);
      assert.equal(takeGuardianInvitationCapture(operationTwo), null);
      assert.equal(url.hash, '');
    },
  );
});

test('attempt handling clears the client capture before auth or callable work and requires reopening after failure', () => {
  const screenSource = readFileSync(
    new URL('../app/guardian-invitation.tsx', import.meta.url),
    'utf8',
  );
  assert.match(screenSource, /submittingRef\.current = true;[\s\S]*?invitationRef\.current = null;[\s\S]*?setInvitation\(null\);[\s\S]*?await signInWithGoogle\(\)/);
  assert.match(screenSource, /Abrí nuevamente el enlace recibido por correo/);
  assert.match(screenSource, /isIsolatedFamilyTestSignInEnabled\(\)/);
  assert.match(screenSource, /signInWithIsolatedGuardianInvitationIdentity\(testEmail\)/);
  assert.match(screenSource, /await signInWithGoogle\(\)/);
  assert.match(screenSource, /captureWebGuardianInvitationFragment\(\);[\s\S]*?subscribeToGuardianInvitationCaptures/);
  assert.match(screenSource, /applyCapture\(takeGuardianInvitationCapture\(operationId\)\)/);
  assert.match(screenSource, /onPress=\{\(\) => void handleAccept\(\)\}/);
  assert.doesNotMatch(screenSource, /console\.(?:log|warn|error)\s*\(/);
  assert.equal(
    getGuardianInvitationErrorMessage({ message: `Failure: ${tokenOne}` }).includes(tokenOne),
    false,
  );
});

test('synthetic identity is isolated and local invitation cannot fall back to production auth', () => {
  const configSource = readFileSync(new URL('../firebase/config.ts', import.meta.url), 'utf8');
  const authSource = readFileSync(new URL('../services/auth/google-auth.service.ts', import.meta.url), 'utf8');
  const adminSource = readFileSync(new URL('../app/admin/guardians/[guardianId].tsx', import.meta.url), 'utf8');
  assert.match(configSource, /EXPO_PUBLIC_USE_EMULATORS === 'true'/);
  assert.match(configSource, /ISOLATED_FAMILIES_PROJECT = 'demo-efmg-families-isolated'/);
  assert.match(configSource, /ISOLATED_AUTH_EMULATOR_PORT = 19099/);
  assert.match(configSource, /ISOLATED_FUNCTIONS_EMULATOR_PORT = 5001/);
  assert.match(configSource, /__efmgAuthEmulatorPort === ISOLATED_AUTH_EMULATOR_PORT/);
  assert.match(configSource, /__efmgFunctionsEmulatorPort === ISOLATED_FUNCTIONS_EMULATOR_PORT/);
  assert.match(authSource, /signInWithIsolatedGuardianInvitationIdentity/);
  assert.match(authSource, /Object\.values\(isolatedTestAccounts\)\.some/);
  assert.match(authSource, /email_verified: true/);
  const inviteIdentityFunction = authSource.split('export async function signInWithIsolatedGuardianInvitationIdentity')[1];
  assert.ok(inviteIdentityFunction);
  assert.doesNotMatch(inviteIdentityFunction, /families\.user@efmg\.test/);
  assert.match(inviteIdentityFunction, /Object\.values\(isolatedTestAccounts\)\.some/);
  assert.match(adminSource, /rewriteGuardianInvitationUrlForLocalEmulator\(response\.invitationUrl\)/);
});

test('server binds token hash to operation and returns the validated completed result idempotently', () => {
  const serverSource = readFileSync(
    new URL('../functions/src/families/guardian-account-links.ts', import.meta.url),
    'utf8',
  );
  assert.match(serverSource, /tokenTransport: 'url-fragment-v1'/);
  assert.match(serverSource, /hashMatches\(invitationToken, operation\.tokenHash\)/);
  assert.match(serverSource, /operation\.status === 'completed'[\s\S]*?if \(!auditSnapshot\.exists\)/);
  assert.match(serverSource, /operation\.acceptedByUid !== acceptedByUid/);
  assert.match(serverSource, /operation\.targetEmailHash !== acceptedEmailHash/);
  assert.match(serverSource, /result: operation\.result!/);
  assert.doesNotMatch(serverSource, /invitation_already_consumed/);
  assert.match(serverSource, /operation\.status !== 'pending'/);
  assert.match(serverSource, /transaction\.update\(opRef, \{\s*status: 'completed'/);
  assert.match(serverSource, /transaction\.create\(newLinkRef, accountLink\)/);
  assert.match(serverSource, /transaction\.set\(indexRef/);
  assert.match(serverSource, /guardianSnapshot\.get\('status'\) !== 'active'/);
  assert.match(serverSource, /hasActiveFamilyAssociation\(transaction, db, operation\.guardianId\)/);
  assert.match(serverSource, /startManualGuardianAccountLinkHandler/);
  assert.match(serverSource, /return \{ operation: outcome\.result, invitationUrl: null \}/);
  assert.match(serverSource, /deliveryMethod: deliveryMode/);
  assert.doesNotMatch(serverSource, /console\.(?:log|info|warn|error)\s*\(/);
});
