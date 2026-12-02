---
name: gbf-combat-logic-audit
description: >-
  Structured logic audit and regression verification runbook for Granblue Fantasy combat engines,
  raid navigation, supporter/deck selection, telemetry, and [Fixed] tactical mechanics.
  Use whenever modifying battle execution, combat resolution, quest navigation, raid evaluation,
  or debugging combat stalls, race conditions, or conflicting automation features.
---

# GBF Combat & Navigation Logic Audit Runbook

Use this skill whenever editing combat, navigation, raid evaluation, or telemetry code, or when checking for subtle logic conflicts between features.

## 1. Check Locked `[Fixed]` Boundaries First

Before touching any engine file, read `AGENTS.md` and `.agents/rules/code-protection.md`. Verify whether the target touches any `[Fixed]` module:
- Outcome server-authoritative & multi-wave guard (`combat-resolution.service.ts`, `telemetry.service.ts`, `combat-execution.service.ts`)
- Boss Intel auto-learner (`boss-intel.service.ts`)
- Tactical Skill Smart Full Auto (`tactical-skill.service.ts`)
- Triple Zero wing alternation (`triple-zero.service.ts`)
- Vikala Skill 2 dual-form (`vikala-field.service.ts`)
- Raid Start Sticker ID/label matching (`raid-sticker.service.ts`)
- Status Catalog enemy-only contexts & Wiki lookup (`status-catalog.service.ts`)
- User Intervention `isTrusted` 5s cooldown (`user-intervention.service.ts`)
- Mid-battle checkpoint & sleep/crash resume (`battle-checkpoint.service.ts`, `universal-workflow.engine.ts`)
- Skill choice modal resolution (`combat-execution.service.ts`)

Do not simplify or remove stability fallbacks inside `[Fixed]` blocks unless explicitly requested.

## 2. Combat & Navigation Logic Audit Checklist

Inspect every edited code path against these common failure modes:

1. **Outcome Detection & Multi-Wave Safety**:
   - Confirm server payload inspection (`summon_result.json`, `ability_result.json`, `normal_attack_result.json`) checks `isMultiWave` / remaining living enemies so Wave 1 kills never end a multi-wave quest early.
   - Confirm wipe recovery (`tryCheerIfWiped`) ONLY runs in multi-raids (`isMultiRaid`) and immediately skips solo quests.

2. **Reload & Charge Attack (CA) State Consistency**:
   - When `executeReload()` runs mid-battle, verify `preserveCaState` or explicit `chargeAttack: 'off' | 'hold' | false` is honored so CA Hold is not accidentally reset to Auto.
   - When `hasSubsequentCombatSteps` is true, ensure `waitForCombatInputReady()` finishes before firing the next turn/step.

3. **Raid Evaluation & Join Guards**:
   - Check `HOST_ABANDONED` (`skipHostAbandoned`) and `TIME_EXPIRED` (`minRemainingSec`) in `raid-evaluator.ts` so dead/expiring raids are disqualified before spending BP.
   - Check Finder Slot DOM checks (`.disable` class handling) so unavailable assist slots are not clicked repeatedly.

4. **Supporter, Deck & AP/EP Recovery**:
   - Verify `strictSupporter` prevents unintended fallback supporter picks when enabled.
   - Verify `deckPriority` + `strictDeck` + `DeckVerify` cache confirm the active deck slide before starting battle.
   - Verify Half-Elixir / Soul Berry auto-replenish (`tryReplenishHalfElixirOnPage`) and click telemetry (`emitClickTelemetry`) remain intact.
   - Enforce single-dispatch in-page DOM/Zepto click/tap (`page.evaluate`) to avoid double-triggering buttons or Puppeteer `clickablePoint()` crashes.

5. **Catalog & Schema Parity**:
   - Any raid ID/stage update in `src/domain/assist/search-raid.catalog.ts` must stay synced with `FALLBACK_RAID_CATALOG` in `public/dashboard.html`.
   - Any new workflow option in `src/types/workflow.types.ts` must be validated in `src/templates/template-schema.ts`.

6. **Headless Browser & Performance Diet**:
   - Check `CdpConnectionManager.buildPageDietScript(rafFps)` respects `HEADLESS_RAF_FPS` (default 60 local / 15 prod) and preserves `AUTO_MUTE_GAME` audio gating and per-account CDP port/profile isolation.

## 3. Mandatory Verification Gate

After any `.ts` edit, run the full gate in PowerShell:

```powershell
bunx tsc --noEmit; if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }; bun test tests/unit; if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }; bun run audit:secrets
```

- Every unit test must pass (`0 fail`).
- If behavior in a `[Fixed]` subsystem changed by explicit user request, add or update targeted regression tests in `tests/unit/<module>.test.ts`.
- Never kill or disturb running user bot processes or active Chrome CDP sessions.
