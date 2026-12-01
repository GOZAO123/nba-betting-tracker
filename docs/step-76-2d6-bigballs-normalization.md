# Big Balls historical evidence normalization

This offline tool reads one retained Brunson acquisition bundle. Each response requires its original `.body` and `.json` sidecar. The tool verifies the bytes, source URL, HTTP status, and retrieval time, then reconciles the lookup, 20 game-log rows, match list, and 20 box scores. It ignores the batch corroboration summary.

```text
node tools/bigballs-history.mjs LOOKUP_STEM LOG_STEM MATCH_STEM FIRST_BOX_STEM BATCH_DIR OUTPUT_DIR [CUTOFF_UTC]
```

Stems omit the extension. The batch directory must contain the remaining 19 UUID-named bodies and their sidecars. Use a new directory name under an existing private parent outside Git. Keep genuine input and output out of source control. `dataset.json` contains provider-native records and provenance. `report.json` describes this selected Knicks-game sample and counts eligible and excluded evidence.

Every identity is namespaced by provider, sport, and entity type. The season label explicitly maps starting year 2026 to ending year 2027. The subject's team comes from the box-score side joined to that match's team, with the current team used to scope the original query. The full side rows retain original statistical values. Whole minutes use the provider's half-up rule when exact seconds exist. With no seconds, preserve whole minutes alone. Descriptive model inputs follow the statistical feature engine: positive playing time from 1 second through 60 minutes inclusive, or 1 through 60 whole minutes when exact seconds are unavailable. This is a model-input policy. Provider values above the range are retained and flagged separately from missing values and zero play time. They are excluded from descriptive candidates. The report counts other player rows with unique within-match identity, positive participation, and complete counting stats. Their availability is confined to this selected collection of games.

## Chronology and compatibility

Provider NBA-local dates support descriptive ordering. Same-date appearances have no asserted within-day order. The provider kickoff timestamp and precision are preserved separately. Neither field establishes independent played UTC chronology or actual tip-off. A finished match and its box score support completion by observed retrieval, with all joined evidence available by the latest of its retrieval timestamps. The optional UTC cutoff admits only joins observed strictly before it. Provider ingestion and revision metadata are retained for audit. They cannot establish earlier availability or reconstruct prior versions.

An independently verified UTC played day and a pre-cutoff Final snapshot are still required by the existing completion-bound adapter. Verified Big Balls-to-ESPN player, team, and event mappings are also required before any ESPN-linked forecast or settlement. The current tool makes no change to the forecast adapter, feature engine, or settlement.

```text
node --test tests/bigballs-history.test.mjs tests/prospective-forecast.test.mjs tests/player-statistical-features.test.mjs
```
