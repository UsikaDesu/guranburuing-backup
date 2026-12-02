---
name: gbf-upstream-sync
description: >-
  Safe selective synchronization workflow for comparing and cherry-picking updates from upstream
  guranburuing (upstream/main) into this custom fork without breaking local SaaS dashboard UI,
  Mass Monitoring, [Fixed] combat engines, or user templates.
  Use when the user asks to check upstream updates, compare upstream diffs, or merge upstream features.
---

# GBF Upstream Selective Sync Runbook

Never run blind `git merge upstream/main` or `git rebase upstream/main` on this fork. Always inspect, triage, and integrate selectively so local custom features remain intact.

## Step 1: Fetch & Inspect Upstream Diff

```powershell
git fetch upstream
git log --oneline HEAD..upstream/main
git diff --stat HEAD..upstream/main
```

Review each upstream commit and classify it into three buckets:
1. **Adopt Directly**: Pure bugfixes, raid catalog IDs, schema options, or isolated helpers with zero conflict against local architecture.
2. **Adapt Selectively**: Improvements in shared files (`cdp-connection.ts`, `quest-navigation.service.ts`, `combat-resolution.service.ts`, `combat-execution.service.ts`, `raid-evaluator.ts`) where local enhancements must be preserved.
3. **Skip / Reject**: Upstream UI/layout rewrites that conflict with local `public/dashboard.html`, deletions of local `[Fixed]` engines, or changes touching `public/dashboard.modern.backup.html` / user `templates/*.json`.

Report the risk analysis and trade-offs to the user before integrating unless they already approved the merge.

## Step 2: Ensure a Clean Local Checkpoint First

Before applying upstream changes:
1. Check `git status --short`.
2. If there are many uncommitted local improvements, advise or create a local checkpoint commit first (run the `gbf-privacy-hygiene` checks before committing so no account names or personal templates enter history).
3. Never run `git push` unless the user explicitly asks.

## Step 3: Preserve Local Enhancements During Selective Integration

When porting changes into overlapping files, explicitly re-verify these local contracts:
- `src/cdp-connection.ts`: Keep `AUTO_MUTE_GAME` gate, per-account CDP port/profile isolation, and `HEADLESS_RAF_FPS` configurability.
- `src/engines/universal/quest-navigation.service.ts`: Keep `tryReplenishHalfElixirOnPage`, `emitClickTelemetry`, and single-dispatch tap/click alongside upstream supporter/deck/raid guards.
- `src/engines/universal/combat-resolution.service.ts`: Keep `[Fixed]` #1 server-authoritative outcome detection and multi-wave guard intact alongside wipe-cheer logic.
- `src/engines/universal/combat-execution.service.ts`: Keep `[Fixed]` tactical skill, Triple Zero, Vikala Skill 2, skill choice modal, and `waitForCombatInputReady()` behavior intact alongside CA preservation.
- `src/domain/assist/search-raid.catalog.ts` & `public/dashboard.html`: Keep `FALLBACK_RAID_CATALOG` synced with any updated raid IDs/stages.
- `public/dashboard.modern.backup.html` & `templates/*.json`: Keep strictly untouched.

## Step 4: Regression Testing & Verification Gate

1. Add or update integration regression tests in `tests/unit/upstream-integration.test.ts` covering every newly adopted upstream behavior combined with local guards.
2. Run the mandatory verification gate:
   ```powershell
   bunx tsc --noEmit; if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }; bun test tests/unit; if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }; bun run audit:secrets
   ```
3. Confirm `0` TypeScript errors, `0` test failures, and `0` hygiene violations.
