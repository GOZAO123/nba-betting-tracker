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
nine suites run sequentially with synthetic accounts, create-only seeds and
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

## Independent source acquisition

`makeOfflineSourceAcquisition` is a disconnected manual backend composition.
It requires verified owner context, an empty request, a trusted fixture and
start time, a separate single-use discovery approval, and two explicit HTTP
adapters. Fixture discovery commits that approval and one reservation on the
existing shared budget before credential access. ESPN uses its own fixed NBA
scoreboard path, with the date selected in America/New_York. It uses no
provider credential or budget. Each call is a separate manual operation.
The source acquisition and review APIs have no production exports.

The shared bounded HTTP helper preserves the fixed destination and response
limits for each caller. It imposes a 35-second maximum on fixture discovery
and a 12-second maximum on ESPN capture. Discovery also rechecks the claim
deadline and UTC day before quota, credential access and HTTP. Waiting for
HTTP, body reads, or cancellation is bounded. An underlying HTTP adapter
must cooperate to cancel its own network work. Ambiguous or failed attempts
are never retried or refunded.

The ESPN acquisition still requires exactly one eligible regular-season
pregame game within five minutes of the supplied start. It rejects ambiguous
same-tipoff games and refuses explicit cancelled, postponed or contradictory
pre-state statuses before normalization can discard those markers. The
existing packet selector is time-based and the custody shape has no field
for a reviewer-pinned event selection. Supporting ambiguous slates safely
would require a separately reviewed selection and custody design.

Private acknowledged source handoffs retain a source type, reference,
capture timestamp and immutable digest in process memory. The binding
transaction recomputes the provider snapshot digest, full normalized ESPN
scoreboard digest, selected ESPN event digest and packet digest. Binding
requires a separate approved packet and exact source references. A digest
alone or a directly written record cannot restore the acquisition pins.
Loss of process memory requires trusted recovery, and an ambiguous binding
does not start reacquisition or approve review. No source is deleted when
a later operation fails.

A separate trusted mapping decision authorizes the existing source-bound
journal and registry guard. Changing a previously established mapping is
rejected. The time match alone cannot establish an initial team pairing
and registry consistency cannot establish global coverage. After an
acknowledged review, the existing provisioner still requires a separate
exact quote approval, and collection must be invoked separately.

The lifecycle rehearsal verifies one fixture request, one ESPN request,
one catalogue request and one odds request, with three slots on the one
shared provider budget. Every HTTP response is synthetic. The legacy
rehearsal is still available independently.

Release requires review of any production shared quota integration, genuine
provider evidence, independent ESPN evidence, global mapping completeness,
production IAM and recovery, and explicit owner authorization.
