# Step 76.1C.4 — Research Center update recovery

The Research Center entry bootstrap runs inline so it can display an error if its module or static dependency fails to load. It keeps import, demo and clear disabled until initialization succeeds. If the import is still pending after 15 seconds, the panel displays the same recovery message. Retry uses the existing **Update app** control and a fresh document. A late module load has no side effects because the module no longer mounts itself. The lazy demonstration still has its own error message. The four existing tabs and the zero-recommendation state remain available.

The corrected service worker caches a versioned snapshot of the public app shell. Before writing the new cache, it requires every allowlisted response to be HTTP 200, same-origin and nonredirected, and to match the committed SHA-256 digest. Module responses must also have a JavaScript MIME type. An interrupted or invalid response fails installation. Controlled pages read the snapshot and can repair a missing entry only from matching bytes. The activation cleanup removes the two named predecessor shell caches. Other caches and browser storage are outside the cleanup. Exact hashes pin the reviewed bytes. JavaScript parsing and browser execution are verified separately by the release tests.

**Update app** waits up to 20 seconds for a newly found worker to activate and take control. Failure leaves the current page open. The checklist write guard runs before the update and again before navigation. When there is no new worker, a successful manual check can reload normally. There is no polling or automatic reload loop.

## First migration and release

The production worker already installed on devices cannot be changed in place. Its existing network-first behavior can cache incoming candidate HTML during an incomplete first deployment. If that happens, the inline bootstrap displays the Research Center error on reopen even when the entry module is missing. The legacy worker did not guarantee a coherent Research Center cache. After the corrected worker installs, it serves the verified snapshot. Authentication remains subject to the existing application's network requirements.

For the approved release, recheck the remote production SHA and reviewed ancestry before fast-forwarding `main` through the repository's normal protection rules. GitHub Pages publishes from the root of `main`. Wait for the approved deployment to succeed, then verify the served HTML and worker plus all listed module URLs, JavaScript MIME types, and hashes before the owner uses **Update app**. When changing shell assets in a future release, refresh all applicable SHA-256 values from the actual published bytes and use a new cache version. The shell test verifies the exact dependency list and hash values against repository-normalized text. The runtime verifies response bytes directly.

For rollback, make a new commit on current `main` restoring the original production `index.html` and `sw.js`. Keep the added modules available during rollback for existing candidate tabs. Once the restored Pages build succeeds, **Update app** activates the original worker and re-creates its production shell cache. The exact-shell rollback was rehearsed. No force push or Firebase change is needed.

## Local verification

Run the focused batch with Node 22:

```powershell
node --test tests/research-center.test.mjs tests/research-dashboard.test.cjs tests/odds-diagnostic-history.test.cjs
node tests/research-center.browser.mjs
```

The separate local HTTPS upgrade rehearsal uses isolated Chromium, exact production shell bytes, and mocked external dependencies. It covers entry and static dependency absence, wrong MIME, wrong JavaScript bytes, interrupted downloads, offline reopen, explicit failure, successful recovery, cache cleanup, import storage isolation, the checklist write guard, and exact-shell rollback. Genuine GitHub Pages HTTPS, Google authentication, and a physical Android device remain owner checks after separately approved release.
