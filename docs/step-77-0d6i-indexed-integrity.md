# Step 77.0D.6I indexed integrity and seek pagination

## SQL changes

The three additive SQLite indexes are:

```sql
CREATE INDEX batch_digest_lookup ON batch(digest);
CREATE INDEX revision_batch_lookup ON revision(batch_id);
CREATE INDEX mapping_batch_lookup ON mapping(batch_id);
```

The integrity query predicates and verification loops remain the same. In the baseline plan, SQLite scans the revision or mapping table for each artifact and looks up its batch by primary key. With the new indexes, SQLite starts with the artifact digest in batch_digest_lookup, then looks up revisions or mappings by batch_id. The verifier still walks every artifact and applies source binding, ancestry and mapping checks. It also retains SQLite integrity and foreign-key verification.

First-page reads use the snapshot ID predicate. Later pages add the strict subject greater-than predicate, and provider-filtered calls add the provider predicate. Only fixed SQL fragments are selected in code. All caller values remain bound parameters. The composite (snapshot_id, subject) key, collation, cursor content, limit-plus-one, provider filtering, result shape, and bounded cache behavior remain unchanged. The reported seek claim requires the actual query plan to show both snapshot ID equality and the subject range.

## Synthetic-v2 compatibility and rollback

The source contract and SQLite user_version remain synthetic-v2 and 2. A new empty file receives the existing schema and the three indexes inside the initialization transaction. Before accepting an existing database, the store checks its application ID, user version and existing durability requirements, then compares its complete sqlite_schema identity with reference schemas built in memory from the published DDL. It accepts either the exact legacy schema or the exact indexed schema. A supported legacy file gets all three indexes inside the existing BEGIN IMMEDIATE transaction. A supported indexed file is opened without reapplying DDL. A foreign application ID, incompatible version, extra schema object, partial index set or differing index definition fails closed. This deliberately does not accept arbitrary equivalent hand-edited DDL, extra indexes, or analytics-created schema objects.

The upgrade preserves tables and rows. No v1 migration, table rebuild or durability setting change is included. An injected error after the first index statement rolls back all index creation. The previous published store can read an upgraded synthetic-v2 database because the application ID, user version and table layouts are unchanged. The compatibility test opens a real upgraded synthetic fixture with both versions and compares results. To roll back the executable, use the reviewed previous store and retain the additive indexes. To restore the exact old layout, restore a verified pre-upgrade backup into a separate directory and reconcile any later valid changes. No automatic index removal is provided.

## Reproducing the controlled campaign

Extract the exact published store bytes for Git blob 5989dcecf45a3da52782e6bf429b572e6c4c256c using Git. Run from a checkout containing the candidate. The comparison driver requires an existing empty output location for its generated mirrors and results.

```powershell
node tools/synthetic-historical-sql-compare.mjs <published-store-source-file> <existing-output-directory>
```

The driver verifies the published source hash. The baseline uses the published bytes. Index-only uses candidate schema logic with the baseline page query. Seek-only uses the baseline store with the candidate page query. Combined uses the candidate bytes. Those separate harness copies are benchmark-only and expose no store flags. Standard tiers are 1,000 and 10,000 appearances, the mapping stress tier is 1,000 appearances and 200 mappings, and the small-batch workload is 4,000 appearances with 8 appearances per bulk batch. All four variants use the same generator, page size and correction/snapshot selections per workload.

The campaign uses one active writer, one shared 20-minute budget including a 30-second shutdown reserve, a 2 GiB temporary storage ceiling and 1 GiB sampled worker RSS ceiling. Phase and stage measurements are persisted incrementally. The driver validates full readback, known snapshot samples, restored digests and counts across matched variants. Full-page samples at first, middle and deep positions exclude any undersized tail. No OS cache was flushed. The measurements do not establish physical power-loss durability, real-source readiness or one-season capacity.
