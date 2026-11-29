# Step 52D.71 · mock-only Windows collector

This standalone collector uses Node.js 22 and Windows PowerShell 5.1. It has no provider client, real credential reader, web listener, Firebase integration or scheduler. All observations from this package are synthetic test data, excluded from research. A future genuine capture would be labelled an OddsPapi-reported Betano PT observation with bookmaker verification unverified.

## Manual use

From an interactive Windows console in this directory, run the following.

1. `node cli.cjs init` creates one new, initially **DISABLED** installation in the signed-in user's Local AppData. Initialization sets a protected NTFS ACL before creating the database. The CLI checks the fixed local NTFS location, current ownership, folder ACL and child ACLs on subsequent opens.
2. `node cli.cjs activate` explicitly enables synthetic runs for this installation. `node cli.cjs status` shows UTC reservations and synthetic subscription headroom. Use `node cli.cjs refresh` to renew an expired **synthetic** allowance snapshot. This has no provider side effect.
3. `node cli.cjs run fresh` shows the exact synthetic selection and separately asks for a synthetic ESPN approval. `node cli.cjs run bound` uses the fixture and ESPN evidence from the bundled qualifying synthetic scenario. Each run requires a separate interactive confirmation. The fixed mock sequences use 3+1 and 2+0 respectively.
4. `node cli.cjs export <new-file>` and `node cli.cjs verify <file>` write and verify a versioned, hash-checked synthetic bundle. Export requires a new file. No data import is wired.
5. `node cli.cjs seal` persists a terminal seal. `node cli.cjs recover` reconciles supported interrupted states and seals the installation once its executor is gone. Missing/damaged state and contradictory lineage require manual review. No automatic recreation, resume, retry or quota reset occurs.

## Offline validation

```powershell
node --no-warnings --experimental-test-isolation=none --require ./test/offline-guard.cjs --test ./test/collector.test.cjs
node --no-warnings --experimental-test-isolation=none --require ./test/offline-guard.cjs --test ./test/credential.test.cjs
node --no-warnings --require ./test/offline-guard.cjs ./test/make-review.cjs
```

The qualification fixture uses a fixed fake-only PowerShell script and bounded anonymous binary pipes. Windows PowerShell on the reviewed host blocked execution with effective `Restricted` policy. The credential release gate remains open. The CLI only calls PowerShell for local state ACL operations.

Shared SQLite settings at runtime are rollback journal `DELETE`, `synchronous=EXTRA`, foreign keys enabled, and trusted schema disabled. The checkpoint is a flushed, replaced companion file checked before mock admission. A crash can leave SQLite and the checkpoint temporarily out of agreement. The only supported reconciliation for an interrupted publication requires matching installation lineage and one intervening revision. The app seals and charges the full current day in this case. Existing SQLite databases open with `mode=rw` so missing files cannot be silently recreated. Process-kill tests do not establish physical power-loss durability or protect a coordinated restore of the database and checkpoint.

`source-reuse.json` records exact source blobs and the standalone static dependency closure. The release boundary still requires approved real credential handling, exclusion of all ten legacy provider callers, provider-backed key cutoff, verified Free entitlement and available allowance, and separate approval of one live trial. Production release remains **BLOCKED**.

## Step 52D.72 candidate

The CLI remains synthetic-only. The credential input helper accepts bounded visible ASCII in a Windows interactive TTY, suppresses echo, restores terminal mode on completion or cancellation, and clears its local buffers. It is detached from the operational CLI. It creates no credential file or persistent store.

The detached HTTPS candidate accepts only the reviewed fixed profiles and an explicitly injected Node HTTPS-compatible boundary. This patch supplies synthetic test boundaries only. A durable start marker precedes I/O, no SQLite transaction spans the asynchronous response, and sealing fences future admissions without recalling a started request.

New synthetic observations include exact selected source excerpts. The offline verifier checks semantic consistency and rejects rehashed contradictions. Prior synthetic exports remain readable. The verifier cannot establish provider authenticity or prove bookmaker verification from a hash.

## Step 52D.73 operational composition

Run `node operational-cli.cjs` to view the blocked genuine status. All activation options are denied, and the existing mock CLI is unchanged. No configuration can open the release fence. A separate SQLite application identity and genesis marker protect genuine/synthetic separation. The synthetic operational harness demonstrates both fixed envelopes with a per-run fake credential and one short-lived copy for each admitted provider request.

Before any future genuine operation, independently review and authorize the operational release change and obtain a qualifying genuine packet. The packet binds the owner, installation, exact fixture/player/market, source evidence, estimated-model requirements, current eligibility and cutover proofs. Genuine evidence explicitly states OddsPapi-reported Betano PT observation and bookmaker verification UNVERIFIED.

Run the added qualifications with `node --no-warnings --experimental-test-isolation=none --require ./test/offline-guard.cjs --test ./test/operational.test.cjs`. The companion review outside the repository contains the proposed cutover and owner readiness checks.

## Step 52D.74 first-observation preparation

The genuine executable stays blocked at startup. It has prepared commands for owner-private initialization, status, bounded packet validation, exact arming and run confirmation, sealing, recovery and verified export. The same release SQLite authority supports one optional preliminary source acquisition and one independently approved observation. A successful acquisition saves only unreviewed source bytes, closes the arm and permits a separate observation approval. Failed or ambiguous acquisition and every terminal observation seal the installation.

For an exact eligible fixture and player scope, preliminary acquisition is odds-only when a matching catalogue is already retained, otherwise catalogue then odds. It adds no ESPN call, and sufficient roster identity evidence still needs independent owner review. The synthetic fixtures simulate that review; production code never auto-promotes a source. Both phases retain daily and subscription debits.
