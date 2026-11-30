# Step 76.1A — Offline research candidate ranking

`rankResearchCandidates({ schemaVersion, reportCutoff, datasetKind, candidates, historyByAthlete })` returns a deterministic, versioned JSON report. Use `schemaVersion: 1` and `datasetKind` of `synthetic` or `historical`. Dates are UTC epoch milliseconds. The caller retains the original research inputs. There is no UI or live provider entry point.

## Input and evidence

- Each candidate has a unique string `observationId`, one of the eight supported `market` keys, an `evidenceMode` of `strict_point_in_time` or `retrospective_chronological`, and `target: { eventId, athleteId, teamId, opponentId?, season, phase, startAt, cutoff }`. Cutoff must be strictly before target start and at or before report cutoff. The report cutoff bounds candidate cutoffs. It does not imply the event or any quote is current.
- Optional `targetEvidence` supplies the exact target event, athlete, team, start, season, phase, optional opponent and `sourceRef`. The ranker checks structural linkage and carries a matching opponent from those fields. This is linkage against supplied metadata. Authenticity and any independent verification remain external responsibilities. Strict mode is an admission rule. The report does not certify third-party authenticity, and retrospective output is explicitly marked as such.
- Set `line` to null or an object containing `value` (nonnegative integer or half-point) and `kind` (`synthetic_research` or `observed_bookmaker`). Supported metadata includes `sourceId`, `availabilityRef`, `originalLine`, `observedAt`, `sourceEventId`, optional `bookmaker`, and declared `derivedFromEventIds`. Known at-cutoff and late lines, target-outcome derivation, links to ineligible history, and detectable source mismatches block line-based estimates. Strict observed lines require the same pre-cutoff source and availability fields as Step 76.0F.2. Retrospective observations with unknown provenance can retain experimental estimates. An old observation does not establish current availability.
- `historyByAthlete` maps exact athlete IDs to normalized evidence arrays from the existing evaluation pipeline. Training uses the target phase and season, and follows the athlete's verified team across trades. The published adapter and chronology helpers exclude the target, future rows, known late revisions and conflicted evidence. The ranker resolves forecasts from those admitted records with the same feature, projection and probability functions.
- Optional per-candidate `archiveCoverage` uses the existing attestation format. An exact matching ordered appearance list and source reference are required for an attested complete classification. Archive completeness remains distinct from statistical sample size. The output shows missing or unexpected IDs when available.
- Duplicate observation IDs reject the request. Repeated market observations with the same athlete/event, evidence mode, market, line kind/value, source ID and observation time quarantine all copies. Distinct lines or observation times remain distinguishable. Contradictory event timing, phase or season, conflicting team assignments for a player in one event, or more than two declared event teams quarantine the event. Those event IDs are also excluded when present in another candidate's history. A historical copy of a consistently declared event must agree with the declared competition phase and any team assignment for that exact athlete and event. Phase and athlete-team conflicts are reported separately by event ID. This check leaves assignments at other events and undeclared players to the existing evidence rules.
- The report carries normalized source references, training IDs, timing provenance and data-quality diagnostics. Full raw payloads are left with the caller. Only supply non-sensitive identifiers and references. Extra candidate or line fields, including validation flags, are outside the output contract.

## Classification and ordering

| Classification | Rule |
| --- | --- |
| `research_ready` | Usable line, matching supplied target linkage with a source reference, eligible point projection and all three probability models eligible. |
| `partial_research` | Some eligible point or probability output exists, with gaps in those readiness requirements. A strict observed line without established availability can retain point-only research. |
| `insufficient_evidence` | The observation passed input checks, but no point or probability model produced an eligible output. |
| `missing_line` | The line is missing. Valid point and statistical outputs remain visible. |
| `invalid_or_conflicting_input` | A malformed target, market, line or attestation, a duplicate, a contradictory identity, or a disallowed line. Independently computed point data can remain visible when only line provenance failed. |

Group by evidence mode and line kind, including separate groups for missing and malformed lines. Within each group, `research-lexicographic-v1` orders by the classification table, target linkage strength (matching with caller reference, then matching without, then declared-only, then conflicting), line provenance (caller-attested observed, declared synthetic, unknown or incomplete, then unsupplied), archive completeness (attested complete, known incomplete, then unknown), greater last-20 valid-market coverage, greater valid-market sample count, more eligible model outputs, and ascending observation ID using code-unit order. Coverage divides valid market values by available appearances in the fixed last-20 window. Empty coverage sorts below zero coverage. The model-output count includes the point projection and each of P0, P1 and P2. Probabilities, differences between them, and model agreement have no ranking role.

## Example dashboard JSON

Excerpt from a synthetic candidate with 20 played appearances, each with 2 PTS in 20 minutes, and a supplied research line of 2.5. The full report also includes identity, individual models, window membership, timing evidence and the ordering configuration.

```json
{
  "schemaVersion": 1,
  "datasetKind": "synthetic",
  "groups": [{
    "evidenceMode": "strict_point_in_time",
    "lineKind": "synthetic_research",
    "observations": [{
      "observationId": "synthetic-pts",
      "market": "PTS",
      "line": { "value": 2.5, "kind": "synthetic_research" },
      "classification": "research_ready",
      "archiveCoverage": { "status": "unknown", "acceptedRecentCount": 20 },
      "history": { "validSampleSize": 20, "coverage": 1 },
      "pointProjection": { "modelVersion": "minutes-rate-v1", "projection": 2, "eligible": true },
      "probabilities": { "P0": { "probabilities": { "over": 0.020833333333333332, "under": 0.9791666666666666, "push": 0 } } }
    }]
  }],
  "summary": { "totalObservations": 1, "researchReady": 1, "validatedBettingRecommendations": 0 },
  "bettingRecommendations": { "status": "no_validated_betting_recommendations", "count": 0 }
}
```

All forecasts remain experimental. Archive gaps, historical revisions, and the absence of genuine held-out calibration limit interpretation. Readiness is an orchestration status. It carries no recommendation or profitability claim, regardless of probabilities, model agreement or supplied flags.

## Step 76.1B integration scope

Build a read-only Research Center view that consumes this report. Show evidence-mode and line-source groups, cutoff, provenance and archive gaps next to coverage, point estimates, individual probabilities and abstentions. Preserve the ordering and clear empty states. Keep the explicit zero-recommendation state visible. Validate browser rendering and mobile layout using synthetic fixtures before considering any production integration.

Run `node --experimental-vm-modules --test tests/research-candidate-ranking.test.mjs` on Node 22.
