# Step 76.1B — Integrated Research Center

The existing signed-in app has a fifth tab, Research Center. AI Scanner remains the default. The tab list supports native button activation plus Arrow Left, Arrow Right, Home and End focus movement. The existing wide/mobile preference and viewport configuration are unchanged.

## Reports and demonstration

Import a local JSON file up to 2 MiB with at most 300 observations. Use a complete version 1 `research-lexicographic-v1` ranking report, including each observation's display fields. The shorter JSON excerpt in the ranking documentation illustrates the shape but omits some required fields. The dashboard checks schema, group labels, observation uniqueness, declared event identity, chronology, probability conservation and consistency of readiness, coverage and forecast counts. The validator checks admitted-event membership and pre-cutoff provenance, caller reference and linkage consistency, the published model sample and coverage gates where their inputs are reported, and strict observed-line availability fields. It validates P0's displayed counts and the point, dispersion and rate inputs used by P1 and P2. The P0–P2 disagreement field must match the per-outcome maximum minus minimum across eligible models within an absolute tolerance of 1e-12. With fewer than two eligible models, disagreement may be null or a record of null outcome ranges. These checks cover consistency of the supplied report. Raw statistics and independent source authentication remain upstream. A rejected import leaves the current report visible, if present. Clear removes the loaded report and cancels any in-flight import or demonstration render. Reports are kept in page memory until Clear, reload or page close.

The synthetic demonstration is generated only when explicitly selected. It passes deterministic fictional game histories and declared lines through the published ranking pipeline. It includes strict and retrospective examples, two research-ready observations, one partial observation, one missing line, and one with insufficient evidence. No forecast values are hardcoded.

Market, classification and evidence filters preserve group order. Native expandable details display individual P0, P1 and P2 Over, Under and Push probabilities, historical sample SD, model disagreement, archive status, timestamps, training IDs, exclusions, and abstentions. In this interface, eligible forecasts counts the point output and each eligible probability output separately. Unknown values show as unavailable. Imported strings are rendered as text. Imported validation and recommendation claims are ignored. The interface always shows zero validated betting recommendations.

Strict admission and source references describe the supplied evidence contract. The UI provides no independent authentication or current offer verification. Archived reports can also contain revisions whose historical availability is unknown.

## Local verification

From the isolated worktree, use Node 22.23.4:

```powershell
node --test tests/research-center.test.mjs
node tests/research-center.browser.mjs F:/Documents/nba-76-1b-review-screenshots
```

The second command uses installed Chrome by default. To use another installed Chromium executable, set `$env:CHROME_BIN` to its absolute path before running it. The browser test serves the actual app at a repository-style subpath, uses a temporary browser profile, intercepts external requests, and uses synthetic Firebase stubs. It checks keyboard navigation, empty and error states, the generated demo, integer Push, filters, valid local file import, safe text, long strings, a 120-row group, Clear, desktop and Android-sized layout, pinch-scale emulation, and lack of Research Center provider or Firebase activity. It saves desktop, mobile overview, and mobile details PNGs. It does not sign in to a real account or exercise a physical Android device.

The service worker contains an exact same-origin allowlist for the new dashboard and its module graph. Its network-first shell behavior stays in place. The regression test verifies the graph and origin restriction. A deployed HTTPS upgrade or offline reload with real authentication requires separate owner validation.

For owner UI review in an available signed-in local preview, open Research Center and confirm the initial empty state. Load the synthetic demonstration, choose PTS and expand Models and evidence to inspect integer-line Push. Test a valid exported ranking report and a malformed JSON file, clear the report, and switch between Wide and Mobile view. Confirm AI Scanner, NBA Games, Props Analyzer and Checklist still switch normally. The browser harness is the offline path when real authentication or provider access must remain disabled.

## Step 76.1C scope

Validate report creation and import together with owner-reviewed fixtures, then review real-device accessibility, layout, and update/cache behavior. Keep the Research Center read-only and preserve the zero-recommendation state while genuine evaluation is unavailable.
