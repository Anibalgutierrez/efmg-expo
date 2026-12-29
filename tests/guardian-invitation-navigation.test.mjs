import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

const require = createRequire(import.meta.url);
const ts = require('typescript');
const source = readFileSync(
  new URL('../features/families/utils/guardian-invitation-navigation.ts', import.meta.url),
  'utf8',
);
const { outputText } = ts.transpileModule(source, {
  compilerOptions: {
    module: ts.ModuleKind.CommonJS,
    target: ts.ScriptTarget.ES2022,
  },
});
const navigationModule = { exports: {} };
new Function('exports', 'module', outputText)(navigationModule.exports, navigationModule);
const {
  buildCurrentDestination,
  buildLoginRedirectHref,
  isGuardianInvitationPath,
  resolveSafeReturnTo,
  shouldRedirectUnauthenticatedToLogin,
} = navigationModule.exports;

const operationId = 'b6b99c4f-9d39-4e03-b3ef-5f5ef1c9bd87';
const token = 'Z'.repeat(43);
const invitationHash = `#token=${token}`;
const invitationDestination = `/guardian-invitation?operationId=${operationId}${invitationHash}`;

test('initial invitation URL keeps operationId in query and token in fragment without login redirect', () => {
  const parsed = new URL(invitationDestination, 'http://localhost:8081');
  assert.equal(parsed.pathname, '/guardian-invitation');
  assert.equal(parsed.searchParams.get('operationId'), operationId);
  assert.equal(parsed.hash, invitationHash);
  assert.equal(shouldRedirectUnauthenticatedToLogin(false, parsed.pathname), false);
});

test('login round trip keeps invitation token in the outer fragment and restores the exact destination', () => {
  const loginHref = buildLoginRedirectHref(invitationDestination);
  const loginUrl = new URL(loginHref, 'http://localhost:8081');
  const returnTo = loginUrl.searchParams.get('returnTo');

  assert.equal(returnTo, `/guardian-invitation?operationId=${operationId}`);
  assert.equal(loginUrl.hash, invitationHash);
  assert.equal(loginUrl.search.includes(token), false);
  assert.equal(resolveSafeReturnTo(returnTo, loginUrl.hash), invitationDestination);
});

test('internal Expo Router destination preserves query and fragment and does not redirect invitation to login', () => {
  const destination = buildCurrentDestination(
    '/guardian-invitation',
    `?operationId=${operationId}`,
    invitationHash,
  );
  assert.equal(destination, invitationDestination);
  assert.equal(isGuardianInvitationPath('/guardian-invitation/'), true);
  assert.equal(shouldRedirectUnauthenticatedToLogin(false, '/guardian-invitation/'), false);
});

test('malformed invitation returnTo values are rejected safely', () => {
  const malformed = [
    [`/guardian-invitation#token=${token}`, invitationHash],
    [`/guardian-invitation?operationId=${operationId}${invitationHash}`, ''],
    [`/guardian-invitation?operationId=${operationId}#token=${token}?operationId=${operationId}`, ''],
    [`/guardian-invitation?operationId=${operationId}&operationId=${operationId}`, invitationHash],
    ['https://example.com/guardian-invitation?operationId=bad', invitationHash],
  ];

  for (const [returnTo, hash] of malformed) {
    assert.equal(resolveSafeReturnTo(returnTo, hash), '/(tabs)');
  }
  assert.equal(
    buildLoginRedirectHref(`/guardian-invitation#token=${token}?operationId=${operationId}`),
    '/login?returnTo=%2F(tabs)',
  );
});

test('ordinary authentication returnTo behavior remains intact', () => {
  const destination = '/settings?tab=profile#details';
  const loginHref = buildLoginRedirectHref(destination);
  const loginUrl = new URL(loginHref, 'http://localhost:8081');
  assert.equal(loginUrl.searchParams.get('returnTo'), destination);
  assert.equal(resolveSafeReturnTo(loginUrl.searchParams.get('returnTo'), loginUrl.hash), destination);
});

test('root layout uses the invitation route guard and safe returnTo helpers', () => {
  const layoutSource = readFileSync(new URL('../app/_layout.tsx', import.meta.url), 'utf8');
  assert.match(layoutSource, /isGuardianInvitationPath\(pathname\)/);
  assert.match(layoutSource, /shouldRedirectUnauthenticatedToLogin\(Boolean\(user\), pathname\)/);
  assert.match(layoutSource, /buildLoginRedirectHref\(destination\)/);
  assert.match(layoutSource, /resolveSafeReturnTo\(returnTo, loginFragment\)/);
});
