# Big Balls ordinal prospective research

The version `bigballs:nba:ordinal-prospective-research:v1` contract runs offline against the retained lookup, game log, finished match list, and individual box-score bodies and sidecars. It calls the normalizer for raw integrity and reconciliation on each run. Its scope is the retained 20-appearance Brunson acquisition bundle. The cutoff is a UTC instant no later than generation. Each admitted appearance requires the latest retrieval of all its joined evidence to precede the cutoff strictly. Ingestion and revision metadata describe the provider archive and cannot reconstruct an earlier snapshot.

## Run locally

```text
node tools/bigballs-prospective-research.mjs PRIVATE_REQUEST_JSON PRIVATE_REPORT_JSON
```

The request has exactly five keys. Set `contract` to the version above, `subjectKey` to the full `bigballs:nba:player:<uuid>` key, and `cutoffUtc` to an ISO UTC timestamp with at most millisecond precision. Supply `rawEvidence` with `lookupStem`, `logStem`, `matchStem`, `firstBoxStem`, and `batchDirectory` as in the normalizer. `syntheticLines` can be empty or contain supported market keys with values such as `{"kind":"synthetic_research","value":12.5}`. The report file must be new, under an existing private parent outside Git.

## Temporal and identity boundaries

Provider NBA-local dates supply a strict ordering for the admitted appearances. Ties fail closed. Private ordinal ranks go into engines whose windows depend on ordering and sample counts. These coordinates never appear as physical dates or times in the report. The output excludes elapsed-time, rest-day, and target-tip-off features. Provider kickoff and its precision, actual tip-off and verified played UTC day are carried separately in provenance. Exact seconds drive per-minute calculations when available, with explicit whole-minute fallback.

Source identities and public report keys remain provider-namespaced. The adapter does not enter the ESPN forecast or settlement path. The current report has zero strict ESPN-eligible appearances. It makes an unconditioned next-appearance point projection across PTS, REB, AST, 3PT, PR, PA, RA and PRA. Synthetic lines demonstrate model calculations without an event, sportsbook, or offered quote. This selected sample is not a calibration set. Outputs may not be promoted to a settled betting observation, validated recommendation, claimed betting edge, or ESPN forecast or settlement. Local sidecars support integrity checks against retained bytes and provide local observation times. They do not authenticate the provider as a signer.
