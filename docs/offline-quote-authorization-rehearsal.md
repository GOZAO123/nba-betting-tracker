# Offline quote authorization and shared quota rehearsal

The factories in `functions/offline-quote-authorization` are disconnected from
the Firebase entry point. The tests reuse the repository's quote normalizer,
Firestore review journal, evidence readers and linked quote collector. The
rehearsal supplies synthetic approvals, source records, catalogue and odds.
The one-slot broker and two-slot collector share the repository Firestore
adapter and its six-slot UTC-day counter in the demo project. The production
one-quote flag stays false.

## Run locally

From the repository root, run the ordinary syntax and unit checks:

```powershell
npm run lint --prefix functions
npm test --prefix functions
```

Run `npm run test:offline:all --prefix functions` to repeat the registered
suite and the 14 additional offline suites. This command uses an explicit file
list and leaves the existing CI commands intact.

The emulator suites run separately. The launcher requires Node.js 22, Java 21,
an existing local Firebase CLI 15.35.0 installation, the already-cached
Firestore emulator v1.22.0 JAR and the repository's existing Functions
dependencies. If using a sibling checkout with compatible installed
dependencies, set `NODE_PATH` to its `functions/node_modules` directory for
this shell. Supply the existing CLI entry file to the launcher:

```powershell
$cli = Join-Path (Split-Path (Get-Command firebase.cmd).Source) 'node_modules/firebase-tools/lib/bin/firebase.js'
node functions/offline-quote-authorization/emulator/start.cjs $cli
```

If the CLI uses a different installation layout, supply its
`firebase-tools/lib/bin/firebase.js` path directly. The launcher checks the
CLI version and checks for the JAR in `FIREBASE_EMULATORS_PATH` or the normal
Firebase emulator cache before starting. Use an unused set of loopback ports
8087, 9197, 4400, 4500 and 9150.

The launcher copies the repository rules to a fresh temporary directory and runs
`emulators:exec` for Auth and Firestore with the fixed project
`demo-nba-quote-rehearsal`. It uses an isolated CLI home and keeps diagnostic
logs in that directory. The runner checks the project, exact loopback
addresses, disabled flag and service inventory before loading the SDK. The
eight suites run sequentially with synthetic accounts, create-only seeds and
targeted cleanup. Check each suite's cleanup line and the emulator shutdown
messages. The runner does not import or export emulator data.

To run the separate legacy one-quote suite in a second fresh emulator, add
`--legacy` to the launcher command. The legacy suite uses Firestore port 8187
and the same Auth port 9197. It creates a transient synthetic datastore and
relies on emulator shutdown without export to discard its contents.

The transaction suites use actual Auth emulator ID tokens and verify the
decoded project, UID and email verification claim. The Firestore rules
rehearsal uses client REST requests for the permissions assertions. The
corrected v2 end-to-end rehearsal verifies private receipt creation,
fixture matching, and status-only linkage with the existing collector. It
also checks same-permit and distinct-permit concurrency and verifies the stored
counter across a pre-commit abort and synthetic lost acknowledgements.
The dedicated shared-budget suite covers the six-slot limit, mixed callers,
counter validation, UTC rollover, and transaction retries.

The fixed-transport rehearsal reuses the same fixture, Firestore claim and
quota transactions, and evidence checks. It calls the repository HTTP helper
with a synthetic credential and an explicit in-process HTTP implementation.
The rehearsal counts credential reads and HTTP attempts separately, and
checks the counter after authorization, quota and transport failures.
The request deadline is the earliest of the claim expiry, UTC midnight and
the 35-second transport limit. Cancellation is best effort for the underlying
injected implementation. An ambiguous or failed request is never retried or
refunded.

## Trusted permit issuance

`makeScopeBoundPermitProvisioner` is an offline server-side factory. It is
disabled unless enabled by trusted code. It requires verified owner context
and an empty request payload. A separate injected `readApprovedIntent()`
operator adapter supplies a version 1 decision with exactly these fields:

- `schemaVersion`, `intentId`, `fixtureId`, `scope`
- `reviewRevision`, `reviewEventDigest`, `sourcePacketDigest`
- `approvedAtMs`, `intentExpiresAtMs`, `maxPermitLifetimeMs`

The scope uses the existing participant IDs, start time, player, market
family and line fields. The reader receives no request arguments. A future
operator system must prove the origin of the decision and assign a stable
32-character lowercase hexadecimal ID to each deliberate approval. It must
keep that ID tied to the original scope even after unsuccessful attempts.
The injected synthetic decisions establish no production owner consent.

Issuance and claim share the read-only transaction loader for the approved
journal, source custody, provider and ESPN freshness, and the matching
registry rows. Issuance caps the lifetime at the earliest of the approved
maximum, 15 minutes, intent expiry, evidence and review limits, five minutes
before tipoff, and UTC midnight. It checks time before evidence access,
after reads, on each transaction attempt, and after acknowledgement. Clock
samples are nondecreasing within one provisioner instance. This check does
not establish cross-process monotonicity.

One Firestore transaction creates the existing permit and a separate
history document with the same ID. The history document lives at
`_internal/oneQuoteCollection/issuanceIntents/{intentId}` and contains only
`schemaVersion`, `scopeDigest`, `issuedAtMs`, and `expiresAtMs`. Both paths
are denied to browser clients by the existing default-deny rules. History
survives permit consumption, expiration, or out-of-band permit removal.
Never delete or expire production history to reset an intent.

Only a current acknowledged commit returns `{status:'ISSUED'}`. Any repeat,
collision, or uncertain commit returns `{status:'DENIED'}`. The private
operator already knows the ID and can reconcile by reading the two paths
through a separate trusted process. A denial does not prove that no commit
occurred. Never infer a fresh approval or automatically retry with a new
ID. Issuance has no quota, credential, HTTP, or collection effects.

The provisioning rehearsal issues the permit through this service, then
invokes collection separately. It exercises concurrent issuance and claims,
ambiguous acknowledgement, evidence changes, expiration and revocation,
and verifies the persisted quota and original private receipts. The rules
rehearsal also checks four client identities across four operations on the
new history path.

Release requires review of any production shared quota integration, genuine
provider evidence, independent ESPN evidence, global mapping completeness,
production IAM and recovery, and explicit owner authorization.
