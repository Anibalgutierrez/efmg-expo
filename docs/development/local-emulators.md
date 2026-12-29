# Local EFMG 2.0 family-management emulators

Use the isolated demo project `demo-efmg-families-isolated` for local EFMG
family-management work. The workflow below is the supported procedure; it
never deploys or connects to a Firebase project outside the local emulators.

## Start

From the repository root in PowerShell, choose the identity to use in Expo:

```powershell
.\scripts\emulators\start-families-isolated.ps1 -Account admin
.\scripts\emulators\start-families-isolated.ps1 -Account user
```

The default account is `admin`. Both accounts and their fixtures are
initialized on every start; `-Account` only selects which email the launcher
prints for sign-in. It does not change permissions or add an app authentication
bypass.

The script builds Functions, then starts only Auth, Firestore, and Functions
on loopback:

- Auth: `127.0.0.1:19099`
- Firestore: `127.0.0.1:18080`
- Functions: `127.0.0.1:5001`

It passes the project ID explicitly, so `.firebaserc` is not used to select a
project. It derives a temporary Firebase CLI configuration from `firebase.json`,
builds Functions, and runs a temporary copy of the compiled Functions package
without `.env` files. It isolates `APPDATA` so the emulator cannot discover the
user's Google Application Default Credentials. Temporary runtime files are
removed after shutdown.

The existing root snapshots under `emulator-data/` are preserved and are not
imported because their project provenance is ambiguous. The current isolated
Auth/Firestore state was exported to a new, dated snapshot under
`emulator-data/demo-efmg-families-isolated/`; the script automatically imports
the latest complete snapshot from that project-specific directory.

On shutdown, Firebase CLI exports to a unique staging directory under `%TEMP%`
to avoid Windows OneDrive rename failures. The script copies the completed
export to a new unique snapshot under
`emulator-data/demo-efmg-families-isolated/` and verifies file counts and
SHA-256 checksums before reporting success. Existing exports are never selected
as export destinations, overwritten, or deleted. The script refuses occupied
target ports and reports each emulator that fails its startup check.
Before initializing the test account, it also sends an unauthenticated,
read-only callable request to `resolveMyAccess` and requires the expected
authentication rejection. This confirms Functions definitions loaded rather
than merely confirming that its port is listening.

The bootstrap creates or reuses `families.manager@efmg.test`, preserves its
UID, creates its Firestore profile with `role: "user"`, and grants only
`families.manage` in `efmg2AdminAccess/{uid}`. It refuses to overwrite an
existing profile or access record with unexpected values.

The family initializer creates or reuses `families.user@efmg.test`, requires
an enabled, verified account with a `role: "user"` profile and no administrative
access record, and seeds one stable family, guardian link, and two students.
It checks every fixture path before writing and refuses mismatched or partial
fixtures instead of overwriting them. Repeated starts reuse both Auth accounts
and do not duplicate Firestore documents. The Auth and Firestore exports
preserve both identities, the manager permission, the family link, and student
records across normal shutdown and restart. No real credentials or passwords
are needed.

## Connect the Expo app

Keep the emulator PowerShell window open. In a second PowerShell terminal, set
the demo project and emulator ports before starting Expo:

```powershell
$env:EXPO_PUBLIC_FIREBASE_PROJECT_ID = 'demo-efmg-families-isolated'
$env:EXPO_PUBLIC_USE_EMULATORS = 'true'
$env:EXPO_PUBLIC_FIREBASE_API_KEY = 'demo-api-key'
$env:EXPO_PUBLIC_FIREBASE_AUTH_DOMAIN = 'demo-efmg-families-isolated.firebaseapp.com'
$env:EXPO_PUBLIC_FIREBASE_DATABASE_URL = 'https://demo-efmg-families-isolated-default-rtdb.firebaseio.com'
$env:EXPO_PUBLIC_FIREBASE_AUTH_EMULATOR_PORT = '19099'
$env:EXPO_PUBLIC_FIRESTORE_EMULATOR_PORT = '18080'
$env:EXPO_PUBLIC_FUNCTIONS_EMULATOR_PORT = '5001'
$env:EXPO_PUBLIC_FIREBASE_STORAGE_BUCKET = 'demo-efmg-families-isolated.appspot.com'
$env:EXPO_PUBLIC_FIREBASE_MESSAGING_SENDER_ID = '1234567890'
$env:EXPO_PUBLIC_FIREBASE_APP_ID = '1:1234567890:web:abcdef'
npm run web -- --port 18081
```

The launcher prints the selected identity:

- Admin: `families.manager@efmg.test` — can open Gestión de familias.
- Family user: `families.user@efmg.test` — can view only their linked family
  and its students; direct navigation to Gestión de familias redirects to
  their family page.

The production Google popup uses `signInWithPopup`. The repository-local
Auth Emulator version reports that popup sign-in is not implemented, so the
login screen shows two local test buttons instead. They use the officially
supported Auth Emulator flow: `signInWithCredential` with a mock Google ID
token represented as JSON, as described in the
[Firebase Auth Emulator documentation](https://firebase.google.com/docs/emulator-suite/connect_auth#non-interactive-testing).
The app offers these buttons only when both
`EXPO_PUBLIC_USE_EMULATORS=true` and
`EXPO_PUBLIC_FIREBASE_PROJECT_ID=demo-efmg-families-isolated`; the auth service
also verifies the Firebase app's actual project ID. The normal Google login
remains unchanged for every other configuration. These local test identities
need no passwords or real provider credentials.

To switch identities, use **Perfil → Cerrar Sesión**, then choose the other
test-account button on the login screen. The `-Account` parameter only sets
which account the launcher prints; both test buttons remain available in the
app.

Verify the admin by opening Perfil and selecting **Gestión de familias**.
Verify the family user by confirming that option is absent, then navigate
directly to `/admin/families`; the route guard redirects to `/my-family`.
The guard and all backend reads continue to use server-resolved
`resolveMyAccess()`; the family user has no administrative access record.

The emulator-backed access test can still verify both persistent identities,
the `resolveMyAccess` callable, and Firestore scoping without changing app
authentication:

```powershell
$env:GCLOUD_PROJECT = 'demo-efmg-families-isolated'
$env:GOOGLE_CLOUD_PROJECT = 'demo-efmg-families-isolated'
$env:CLOUDSDK_CORE_PROJECT = 'demo-efmg-families-isolated'
$env:FIREBASE_PROJECT_ID = 'demo-efmg-families-isolated'
$env:FIRESTORE_EMULATOR_HOST = '127.0.0.1:18080'
$env:FIREBASE_AUTH_EMULATOR_HOST = '127.0.0.1:19099'
$env:FUNCTIONS_EMULATOR_HOST = '127.0.0.1:5001'
Remove-Item Env:GOOGLE_APPLICATION_CREDENTIALS, Env:GOOGLE_APPLICATION_CREDENTIALS_JSON, Env:FIREBASE_CONFIG -ErrorAction SilentlyContinue
node --test tests/families-isolated-accounts-emulator.test.mjs
```

The administrative student-creation test runs against a separate demo Firestore
Emulator project. It verifies callable-handler authorization and validation,
family association, audit/idempotency writes, and rejection of direct client
writes:

```powershell
$env:GCLOUD_PROJECT = 'demo-efmg-treasury'
$env:GOOGLE_CLOUD_PROJECT = 'demo-efmg-treasury'
Remove-Item Env:GOOGLE_APPLICATION_CREDENTIALS, Env:GOOGLE_APPLICATION_CREDENTIALS_JSON, Env:FIREBASE_CONFIG -ErrorAction SilentlyContinue
.\node_modules\.bin\firebase.cmd emulators:exec --only firestore --project demo-efmg-treasury --config firebase.json "npm --prefix functions run build && node --test tests/administrative-student-create-emulator.test.mjs"
```

Interactive sign-in from the app requires either a compatible Auth Emulator
version or the emulator-only credential flow implemented above.

## Stop

Return to the PowerShell window running the emulator script and press
**Ctrl+C**. Wait for the process to finish exporting the new snapshot and
confirm the printed `Persistent snapshot created and verified: ...` message before
closing the terminal.
