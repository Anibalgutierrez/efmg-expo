# EFMG owner administrator bootstrap

This is a one-time, local Firebase Admin SDK procedure. It is separate from the Expo client, creates no account or profile, changes no password, and prints no email, token, claim contents, or credential material. The script was not run as part of this preparation.

## Target and safeguards

The script is pinned in source to project `futbolguemes`; it does not read `.env`, `.firebaserc`, or the active `gcloud` project to select a target. It requires the project ID and Firebase Auth UID as explicit arguments. Apply mode additionally requires repeated project and UID arguments plus an interactive confirmation containing both values. It refuses missing profiles, non-Google accounts, disabled accounts, existing admin claims, profiles with unexpected fields, or profiles whose role is not `user`.

The script uses Application Default Credentials (ADC). Run it only from a trusted operator workstation with an approved administrative identity. Never put a service-account key or ADC file in this repository or the Expo app. The script refuses to run if `GOOGLE_APPLICATION_CREDENTIALS` is set, so an unexpected key-file override cannot silently replace the intended gcloud ADC context; it does not print that variable or its value. The project pin prevents selecting a different project by argument or ambient project setting; it is not a substitute for confirming that `futbolguemes` is the approved target before an apply run.

### Windows credentials and target checks

These commands are documentation only; none were run during this task. Use a dedicated, approved service account and short-lived impersonation where the organization's IAM setup supports it. Do not use a personal account with project-wide Owner/Editor access for convenience.

```powershell
gcloud auth login
gcloud auth list
gcloud auth application-default login --impersonate-service-account=APPROVED_ADMIN_SERVICE_ACCOUNT
gcloud projects describe futbolguemes --format="value(projectId)"
```

Inspect `gcloud auth list` locally to verify the operator identity is approved to impersonate the named service account. Do not redirect, save, paste, or include its email output in logs or reports. Verify the service account and its project in the Cloud IAM interface; the impersonated service-account name passed to ADC must be the approved one. The project lookup must return exactly `futbolguemes`. The script independently pins and checks the same project ID; `gcloud`'s active project does not override it.

The impersonated identity needs permission to read the target Auth user, update that user's custom claims, and read/update only the existing Firestore profile. Likely API permissions include `firebaseauth.users.get`, `firebaseauth.users.update`, `datastore.entities.get`, and `datastore.entities.update`; verify the exact required permissions against the deployed IAM/API setup before use. The operator identity also needs permission to mint short-lived credentials for only the approved service account (commonly granted at that service-account resource, not project-wide). Firebase Admin SDK Firestore access bypasses Firestore Security Rules and is controlled by IAM. Do not grant broad Owner/Editor roles; if least-privilege permissions cannot be verified, stop and have the IAM owner review them. No IAM changes are part of this procedure.

## Verify the owner UID

1. Sign in to EFMG with the owner's Google account so the app creates the ordinary `user` profile.
2. Obtain that signed-in Firebase user's UID from the app's authenticated `currentUser.uid` in a trusted development inspection, and independently compare it with the UID shown for the same Google-linked user in Firebase Authentication for the pinned project.
3. Do not use email as the sole identifier. The script operates only on the explicit UID and verifies that the Firebase Auth user has the `google.com` provider.
4. Confirm the project ID `futbolguemes` is the approved target before proceeding. No script run is part of this preparation task.

## Isolated administrative dependency

`firebase-admin` is declared only in `scripts/admin/package.json`; the root package has no npm workspaces and the Expo app does not import the admin script. The admin package currently has no lockfile, so its transitive versions are not yet reproducible. When npm registry access is explicitly authorized, generate the isolated lockfile from the repository root without installing packages or changing Expo dependencies:

```powershell
npm install --prefix scripts/admin --package-lock-only --ignore-scripts --no-audit --no-fund
```

Review that only `scripts/admin/package-lock.json` was created or changed. Do not copy credentials into this directory. Once the lockfile has been reviewed and committed by an authorized maintainer, install the isolated package with `npm ci --prefix scripts/admin --ignore-scripts` when operational setup is approved.

This keeps the Admin SDK outside the Expo bundle and root dependency tree. Do not run `npm install` at the repository root to resolve this package.

## Family ledger state backfill

The backfill script is pinned to `futbolguemes`, uses ADC, and defaults to a read-only dry run. Apply mode requires the project confirmation flag and an interactive confirmation. It creates only missing `familyLedgerStates/{familyId}` documents with revision `0`; existing state documents are never modified. The script processes at most 400 families per transaction and can be rerun safely. It was not run as part of this task.

```powershell
node scripts/admin/backfill-family-ledger-states.mjs --project futbolguemes
node scripts/admin/backfill-family-ledger-states.mjs --project futbolguemes --apply --confirm-project futbolguemes
```

Run only under an approved operator identity after verifying the target and reviewing the dry-run counts. The Admin SDK bypasses Firestore Security Rules, so access is controlled by IAM. The script does not read or contain credentials.

## Dry run

The dry run reads the specified Auth account and existing profile from the pinned Firebase project and performs no writes. It still contacts Firebase, so it must only be used after confirming the target project and operator credentials.

```powershell
node scripts/admin/bootstrap-owner.mjs --project futbolguemes --uid UID_VERIFICADO
```

Review the displayed project, UID, Google provider, and current profile role. Stop if any information is unexpected. This read-only command still contacts Firebase; it was not run during this preparation.

## Apply — do not run without explicit owner authorization

```powershell
node scripts/admin/bootstrap-owner.mjs --project futbolguemes --uid UID_VERIFICADO --apply --confirm-project futbolguemes --confirm-uid UID_VERIFICADO
```

Replace both `UID_VERIFICADO` values with the independently verified UID. The script then requires typing `BOOTSTRAP futbolguemes/<UID> EXCLUSIVE-WRITER-WINDOW` with that UID substituted. This is an operator attestation that the exclusive window below is active. It updates only the existing profile's `role` field and then adds `admin: true` to the claims observed before the write. Firebase `setCustomUserClaims()` replaces the complete claims object; the script preserves all claims it observed, but the API has no conditional update/CAS. It rereads claims immediately before writing and aborts if they differ from the initial snapshot, but this narrows the stale-read window; it does not eliminate the race.

Require a single-writer maintenance window for the whole apply operation: no other person, script, service, console workflow, or automation may change custom claims during bootstrap. Keep that window exclusive until both systems have been manually checked. The script does not create an Auth account or Firestore profile and does not retry claim writes. Auth and Firestore are not an atomic transaction.

### Partial-state handling

| State | Meaning | Action |
| --- | --- | --- |
| Preflight only | Profile remains `user`; original claims remain. | Safe to stop. No writes were attempted. |
| Firestore transaction reports an error | The profile write may or may not have committed; Auth claims were not written. | Stop. With the current rules, an `admin` profile without the `admin` claim cannot publish or upload post images. Inspect the profile and claims manually before deciding whether to retry. |
| Firestore returns success, then claim write errors or times out | Profile role is `admin`; Auth claim state is unknown. | Stop. With the current rules, both profile role `admin` and custom claim `admin: true` are required for publishing or post image uploads, so this partial state does not enable them. No automatic rollback, reread-and-write, or retry is performed. Inspect both systems manually and reconcile under an exclusive writer window. |
| Both write calls return success | Profile role is `admin`; the requested custom claims update returned success. Token propagation may still be pending. | Verify both values independently before using admin functions. |

On any uncertain result, compare the Auth account's custom claims and the existing `users/<UID>` profile in trusted administrative interfaces. Preserve unrelated claims and profile fields. Only after confirming the exact current state should an authorized operator choose the one missing update; do not blindly rerun the bootstrap. The pre-write claim reread detects changes already made during the operator's confirmation pause, but cannot prevent a concurrent change between reread and `setCustomUserClaims()`. The exclusive single-writer window is therefore a required control, not an optional precaution.

## Verify after an authorized apply

1. In Firebase Authentication, confirm the same UID is still linked to Google and has the expected admin custom claim. Do not copy or share ID tokens.
2. In Firestore, confirm the existing `users/<UID>` document has `role: "admin"` and that unrelated profile fields are unchanged.
3. In the owner's session, sign out and sign in again, or force-refresh the ID token with `getIdToken(true)`. Firebase propagates custom claims on a newly issued or force-refreshed ID token.
4. Verify app access through the normal UI and rules-protected operations; do not test against production unless the owner has explicitly authorized that verification.

## Revoke the owner's administrator access

Use a trusted Admin SDK operator process, never the client, to remove broad claim-based admin access first, then set the existing profile role to `user`, then revoke refresh tokens. This order minimizes the period with admin privileges for newly issued tokens. Preserve every other claim and profile field. Perform the operation in the same exclusive single-writer window; Auth and Firestore do not share an atomic transaction. If a call fails or times out, stop and inspect both systems rather than automatically reversing or retrying a write. Target the verified UID and pinned project:

```js
const userRecord = await auth.getUser(uid);
const remainingClaims = { ...(userRecord.customClaims ?? {}) };
delete remainingClaims.admin;

await auth.setCustomUserClaims(uid, remainingClaims);
await db.collection('users').doc(uid).update({ role: 'user' });
await auth.revokeRefreshTokens(uid);
```

The current rules authorize some operations directly from the `admin` claim and do not check token revocation; revoking refresh tokens does not immediately invalidate ID tokens already issued, which may remain valid until their natural expiration (about one hour). Lowering the profile role blocks publication checks that use `users/<UID>.role`, but claim-based permissions can persist until old ID tokens expire. Confirm role and claim removal from trusted administrative interfaces without copying ID tokens.
