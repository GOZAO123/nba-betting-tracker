# Step 77.0D.6K scalable snapshot mapping retrieval

## API and completion contract

The existing readSnapshot(snapshotId, options) still returns its original kind, appearance rows, complete selected mapping set and next appearance cursor. Every call retains the existing legacy verification behavior.

- readSnapshotAppearances(snapshotId, { after, limit, provider }) returns kind partial-validated-appearances, snapshotId, provider, rows and next. It applies the existing appearance ordering, cursor, selection and source binding.
- readSnapshotMappings(snapshotId, { after, limit, provider }) returns kind partial-validated-mappings, snapshotId, provider, mappings and next. An opaque canonical base64url token encodes snapshot name, provider scope and the last provider/kind/native tuple. Tokens are local placement cursors, not authorizations or globally unique database identities. Invalid syntax and mismatched snapshot or provider scope fail closed.
- traverseVerifiedSnapshot(snapshotId, { limit, provider }) returns a synchronous iterator. It yields the two partial streams and returns a complete-verified-snapshot-traversal receipt as the final done result. A for-of loop consumes pages but discards the return value. Use explicit next calls when a receipt is needed.

Both page APIs accept 1–120 records and default to 50. The traversal defaults to 120. It counts frozen members independently of pagination joins and validates strictly increasing keys and exact counts. It incrementally computes SHA-256 over JSON serialization of each ordered full record followed by LF. Appearance and mapping digests are independent. There is no full dataset in memory. An aborted iterator has no receipt. An unexpected count, duplicate, order error or source failure prevents completion. Iteration includes a terminal next call after the last page.

Each page uses the existing operation-local cache and source binding (eight retained entries, 8 MiB estimated weight, verified uncached overflow). It holds no verified artifacts between pages. Legacy shares its cache within the original single call. No schema or index changes are needed. Mapping keyset order uses the existing snapshot_mapping primary key (snapshot_id, provider, kind, native_id). Queries select fixed SQL fragments and bind all user values.

The iterator assumes an immutable frozen selection and the same private caller-controlled directory assumptions as the store. A successful receipt describes the records validated during those calls. It does not assert that every source artifact was simultaneously unchanged or authorize trust in later operations. No protection is claimed against privileged coordinated database changes or adversarial concurrent file replacement. A receipt is synthetic research evidence only and does not qualify as an existing evaluation or forecast input.

## Controlled comparison

Extract the exact parent store Git blob db4eb063f936915a9238b97f22fc8adfa588caf6 as raw Git bytes. From the candidate checkout run:

```powershell
node tools/synthetic-historical-mapping-compare.mjs <baseline-store-file> <existing-output-directory>
```

The driver verifies the baseline Git blob and SHA-256, uses the same generator and harness for both variants, and persists the phase journal outside temporary databases. Complete candidate traversal includes both streams. Legacy timing covers its complete public readSnapshot calls, with repeated mapping validation. For cross-variant comparison, the legacy readback derives the respective canonical ordered record digests, hashing its first mapping response once and comparing later responses. The raw historical report digest uses a different framing. Restored counts and both canonical digests are compared independently from timing.

One budget covers every stage, with a 30-second shutdown reserve and sampled 2 GiB storage / 1 GiB worker RSS ceilings. Workload D is admitted only if its dense calibration projection fits. No OS cache is flushed. This milestone does not rerun or expand the accepted 50,000-appearance workload. Generated data are fictional.
