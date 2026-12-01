# Step 76.2D — Historical completion bounds

The offline prospective freeze command still accepts its version 1 request. Its history array can mix the existing exact-start rows with the following explicitly marked rows. Other statistical entry points retain their published contracts.

```json
{
  "event": {
    "id": "900",
    "season": 2027,
    "phase": "regular",
    "teamIds": ["601", "602"],
    "status": "final",
    "timingKind": "historical_completion_bound_v1",
    "scheduleStatus": "confirmed",
    "actualStartAt": null,
    "scheduledStartAt": 1794225600000,
    "playedOnUtcDate": "2026-11-09",
    "chronologySourceRef": "synthetic-verified-played-date"
  },
  "result": {
    "eventId": "900",
    "athleteId": "701",
    "teamId": "601",
    "status": "final",
    "participation": "played",
    "stats": { "PTS": 14, "REB": 6, "AST": 4, "3PT": 1, "MIN": 28 }
  },
  "observation": {
    "kind": "archived_final_snapshot",
    "datasetKind": "synthetic",
    "observedAt": 1795694399000,
    "sourceRef": "synthetic-final-900",
    "rawSha256": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
  }
}
```

The example fingerprint is illustrative. For real use, retain the original permitted Final response privately, fingerprint its raw bytes, and reference it by an opaque, non-sensitive identifier. The tool records the supplied fingerprint and checks its format. It receives normalized rows and cannot authenticate the original response, caller attestations, or the local capture clock. The snapshot dataset kind must match the request. The snapshot must contain the exact event, teams, athlete, Final status and played box line. All five required stats must be present.

All instants use UTC epoch milliseconds. The caller must verify the UTC day on which the game was played. A verified effective schedule with corroboration that play took place on that UTC day can establish the date. If there is no verified scheduled timestamp, use null and cite independent evidence establishing the played UTC day. Schedule alone, especially an obsolete scheduled date, does not establish that the game took place on that day. Postponed and unresolved rescheduled entries are excluded. A resolved reschedule requires fresh evidence of the final played date and the effective schedule, with status confirmed. A known actual start must be independently verified and consistent with the played day.

The Final snapshot establishes completion by its observation timestamp. An optional earlier completedByAt requires its own completionBoundSourceRef and cannot be later than observation. Observation must be strictly before cutoff. No supplied temporal bound is treated as an exact final whistle or first publication time. A response retrieved after a cutoff cannot establish earlier availability. The new path requires the full Final snapshot contract and rejects a retrospective observation or a mere change of its label.

Recency uses the verified played day for unknown starts and actual start for precise rows. The model's internal date for a day-only row is a UTC-day ordering coordinate. The frozen provenance keeps it separate from scheduled and actual start. If a day-only row has a competing appearance on that UTC day, all eligible candidates for that day are excluded. Conflicting duplicate evidence is quarantined. Matching bound duplicates retain the earliest observation, and an event duplicated across the two contracts is conservatively quarantined. Diagnostics identify these exclusions. Window labels describe admitted appearances, and do not imply an uninterrupted archive.

The prospective target's pregame deadlines, generation and preservation checks, and later actual-start confirmation retain their existing contract. The historical completion bound supports only training on a known Final snapshot.
