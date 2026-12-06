# Step 77.0D.6H bounded verified artifact reuse

## Scope and trust boundary

readSnapshot verifies a source artifact on its first use in one synchronous invocation. It validates the digest, recorded size, regular-file status and bounded file length. It opens the file and reads at most the recorded length plus one byte. Exact byte length and SHA-256 must match before the loader parses those same bytes under the existing synthetic v2 contract. It still validates each appearance and mapping individually against the selected artifact records.

An invocation retains up to eight parsed artifacts and an estimated 8 MiB of cache weight, charging 32 times the artifact byte length plus 4 KiB per cached entry. The estimate allows for parsed objects, strings and bookkeeping. It is an accounting ceiling, not a hard V8 heap quota. An artifact that cannot fit is verified and parsed uncached, including near-2 MiB artifacts. The cache uses digest keys with an expected-size check, has no cross-invocation or cross-page lifetime, and is cleared in a finally block. The cache does not retain raw Buffers. Each uncached load is bounded to one artifact plus a one-byte overflow probe. Already-existing result arrays and the work of parsing a single artifact also consume memory.

Import, full integrity verification, recovery and backup use their existing paths. No schema, durability settings, SQL pagination, correction chains or public response fields change. Files must remain under a trusted caller-controlled private directory. The operation-local reuse policy does not guarantee detection of an adversarial concurrent file replacement after a digest has already been checked within the same invocation, and does not defend against privileged coordinated database and evidence rewriting. Every new invocation verifies the bytes again before use.

## Controlled comparison

Prepare a temporary comparison mirror containing the identical four candidate harness modules (runner, generator, stage and probe), the exact fixture serializer, and the published historical store file extracted from Git blob 17260e636fba512b9b5c97824bf04e0769e771b0. Preserve bytes when copying. Run the comparison against separate owned benchmark roots on the same machine.

```powershell
node tools/synthetic-historical-benchmark-compare.mjs <baseline-harness-root> <existing-output-directory>
```

The driver verifies the baseline blob and byte-identical harness files. The runs use seed 770067, a public page size of 120, standard targets of 1,000 and 10,000 logical appearances, and a 1,000-appearance stress run with up to 20 mappings per bulk batch. The standard runs use 24 mappings in total. The stress workload spreads its mappings across additional digests. The driver uses one writer at a time and a common 20-minute monotonic deadline with a 30-second shutdown reserve. The 2 GiB temporary storage and 1 GiB worker RSS protections remain sampled resource checks. The owned roots are verified before cleanup. Phase samples and completed results are persisted incrementally, with completed stage records flushed to disk.

Two full validated latest readback trials per stage use the same snapshot. The second follows prior reads of the same snapshot. Neither trial flushes or controls the OS file cache. First and deep-page latency come from those traversals. Separate, untimed test instrumentation counts artifact opens or full reads, source hash inputs, and source JSON parses on representative first, deep and mapping-only pages. It wraps Node's built-ins only in the isolated benchmark or test process and restores them on exceptions. It does not expose a store hook or permit skipping validation. Exact equality checks cover canonical ordered readback digests, frozen sample digests, restored digests and archive/snapshot counts. Benchmark results and phase samples contain no generated databases or raw artifact payloads.
