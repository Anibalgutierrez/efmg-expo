# Guardian account invitations

Guardian account invitations support manual delivery from the administrative
panel. An authorized administrator generates a one-time link and sends it from
Gmail. Automatic email delivery remains fail-closed because no server-side
email provider is configured.

The manual callable returns the link only when it creates a new operation. A
same-key idempotent retry returns the operation without the link. The token is
stored only as a hash in Firestore; the raw token is held in memory long enough
to construct the link and return it to the authorized administrator. The panel
keeps it in memory and clears it when the screen loses focus. The server builds
the URL from `GUARDIAN_INVITATION_BASE_URL` (defaulting to the Firebase Hosting
site configured for this application); clients cannot choose the base URL.
Audit events record the manual delivery method but never the link or token.

If the link is lost after generation, cancel the pending invitation and issue a
new one with a new idempotency key. The token cannot be recovered from storage.

Invitation links must place the token in the URL fragment, for example
`/guardian-invitation?operationId=<operation-id>#token=<one-time-token>`. A
fragment is not sent in the initial HTTP document request. The web HTML bootstrap
and Expo Router native-intent handler capture it into process memory and remove
it before normal route parsing. Do not put the token in a path or query parameter.
Pending operations created before the `url-fragment-v1` transport marker are
rejected by the acceptance callable; administrators must cancel them and issue
a fresh invitation after deployment.

The isolated guardian Rules suite uses only Firestore on port `28080`:

```powershell
firebase emulators:exec --only firestore --project demo-efmg-guardian-rules-isolated --config firebase.guardian-rules-test.json "node --test tests/guardian-family-rules-isolated.test.mjs"
```

The synthetic Auth/Firestore/Functions integration suite uses a different demo
project and dedicated ports. Its test-only in-memory delivery adapter supplies
the token to the test process; the callable email start is separately verified
to fail without a configured provider. Manual-link generation is covered in
the guardian account-link emulator suite:

```powershell
npm --prefix functions run build
firebase emulators:exec --only auth,firestore,functions --project demo-efmg-guardian-flow-isolated --config firebase.guardian-flow-test.json "node --test tests/guardian-account-link-functions-emulator.integration.test.mjs"
```
