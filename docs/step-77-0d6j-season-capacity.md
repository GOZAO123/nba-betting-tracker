# Step 77.0D.6J season-scale validation

Run on a checkout containing the exact published indexed store. The driver requires an existing output directory and refuses to overwrite an existing journal or result.

```powershell
node tools/synthetic-historical-season.mjs <existing-output-directory>
```

The driver hashes the published store before and after the campaign. It keeps all stage databases, backups and restoration copies in separate benchmark-owned temporary paths. Results and incremental phase measurements are saved outside those paths. The worker sends exactly one terminal result, waits for its send callback and the parent acknowledgement, and then disconnects IPC. The supervisor waits for child close before classifying the stage or allowing cleanup. It checks the exit status against the terminal result. A final phase checkpoint cannot complete a stage. Missing, invalid or duplicate terminal messages and phase logging errors fail closed. A watchdog stop still applies until the worker has terminated. One shared 20-minute timer reserves 30 seconds for shutdown. Sampled resource checks use a 2 GiB temporary storage allowance and a 1 GiB worker RSS allowance, with one active writer.

Workload A uses 50,000 logical appearances, seed 770067, the original 24-mapping generator, batch and page size 120, and the published correction and timing patterns. It reads all four frozen views in full. The initial view is compared before and after corrections. The backup is restored separately, fully verified and checked against all four complete view digests. The replay check uses the original batch and receipt after bulk import and verifies that cursors do not advance.

After A, a 1,440-row calibration has all 1,260 mappings and estimates the cost of the two full latest traversals needed for B. It is a resource gate and is not a second smaller capacity benchmark. The gate scales the measured readback by row count, adds a 20% margin and reserves at least another 60 seconds for import, freezes and verification. It does not predict actual capacity. If the estimate does not fit, workload B remains unattempted. The total budget includes A, calibration and any attempted B.

Workload B uses the same batch and page sizes with 600 generated canonical athletes and 30 canonical teams in each of two provider namespaces. Mappings are streamed from identities present in the generated observations, with separate immutable v2 mapping records and at most 120 mappings in each source envelope. Each provider sees repeated player appearances and historical team changes. Cross-provider game and athlete labels deliberately overlap. No provider appearance is deduplicated. Coverage is counted against the actual returned appearances. B validates full latest readback and restored latest digests. Earlier and cutoff views are sampled by first page and checked against full independently expected counts. These limits reduce the cost of the budget calibration. The dense profile does not perform equivalent four-view verification. Any future dense season-capacity campaign needs a separately defined acceptance scope.

All data is synthetic. The sequence is not an NBA roster or schedule reconstruction. First, middle and deep samples use full 120-row pages. Mapping-only timings and full integrity verification are repeated. No operating-system cache was flushed. Physical power loss, genuine acquisition rights and correctness of any real provider are outside scope.

## Reliability corrections

Cleanup tests use dedicated temporary parents, record the exact owned root of each invocation and verify an unrelated sentinel remains intact. Overlapping invocations exercise the previous global-listing failure condition. Path ownership and realpath checks in the harness remain unchanged.

The accepted standard 50,000-appearance evidence and incomplete historical calibration were recorded before this acknowledgement protocol. The capacity campaign was not rerun. Targeted workers cover IPC backpressure, late and missing results, process failures, deadline termination, logging failure and duplicate messages. The original missing-terminal event was not deterministically reproduced.

[Node.js v22 child process and IPC documentation](https://r2.nodejs.org/dist/v22.21.0/docs/api/child_process.html)
