# Preset & Feature Wiki

> **Language / Bahasa:** **English** | [Bahasa Indonesia](./WIKI.id.md) | [Back to README](../README.md)

Detailed reference for creating, editing, and testing workflow presets in **GBF Control Panel** (via **Macro Recorder**, **Visual Editor**, or **manual JSON**).

> [!WARNING]
> **Disclaimer (Use at Your Own Risk):** Using this bot or any preset documented in this Wiki means you fully understand all potential future consequences, including CAPTCHA checks, temporary restrictions, or permanent account bans under Granblue Fantasy / Cygames Terms of Service. Everything that happens is borne entirely by the user; the author and contributors accept no liability for any account action or loss.

## Table of Contents

1. [3 Ways to Create Presets](#1-3-ways-to-create-presets)
2. [How to Get the Right Quest URL](#2-how-to-get-the-right-quest-url)
3. [Preset Header Field Reference](#3-preset-header-field-reference)
4. [Full Step Action Reference (`steps`)](#4-full-step-action-reference-steps)
5. [Ready-to-Use Preset Examples](#5-ready-to-use-preset-examples)
   - [Example 1: 1-Turn Burst (Meat / NM90 / NM95)](#example-1-1-turn-burst-meat--nm90--nm95)
   - [Example 2: 2-3 Turn Manual Rotation (Per Turn + Targeted Skill + Guard)](#example-2-2-3-turn-manual-rotation-per-turn--targeted-skill--guard)
   - [Example 3: Manual Opening then Full Auto + Refresh (NM150 / NM200)](#example-3-manual-opening-then-full-auto--refresh-nm150--nm200)
   - [Example 4: Smart Full Auto + Auto Green/Blue Potion](#example-4-smart-full-auto--auto-greenblue-potion)
   - [Example 5: Raid Finder / Gold Bar Farm with Target Honors](#example-5-raid-finder--gold-bar-farm-with-target-honors)
   - [Example 6: Multi-Wave Quest (2 Waves)](#example-6-multi-wave-quest-2-waves)
6. [Click Rhythm, Statistics, and Heatmap](#6-click-rhythm-statistics-and-heatmap)
7. [Quick Troubleshooting](#7-quick-troubleshooting)
8. [How the Bot Processes a Template (Workflow Flowchart)](#8-how-the-bot-processes-a-template-workflow-flowchart)

---

## 1. 3 Ways to Create Presets

### Method A: Macro Recorder (Easiest)
Ideal if you want to play 1 battle manually and convert it into an automated preset:
1. Select an account in the top bar and make sure that account's bot Chrome is open (or click **Buka GBF (Headless)** and enable **Live Preview**).
2. In the **Workflow** tab, click **Rekam Rotasi** (Record Rotation).
3. Open the quest **Supporter** page so `questUrl` and your Supporter choice are captured automatically, then play 1 battle manually:
   - Click Skills (including targeted ally skills), Summon slots 1-6, Quick Summon, Guard, Ougi ON/OFF, Potions, Attack, or press **F5** to reload.
   - If you turn on **Full Auto** and press **F5** after Attack, the recorder automatically upgrades it to `Full Auto + Refresh F5`.
4. Every action appears live in the **Rekam Rotasi** card, grouped into **Turn 1**, **Turn 2**, **Turn 3**, up to the **Result Screen**.
5. Click **Selesai & Buka Editor** -> review in the **Visual Editor** -> enter a file name -> click **Validasi dan Simpan**.

> When executed later, recorded presets still run through the **Universal Workflow Engine + Human Motor** (Gaussian click jitter, Bezier cursor curves, Log-Normal delays, and CAPTCHA detection), not fixed-pixel replay.

### Method B: Visual Preset Editor (No JSON Typing)
1. In the **Workflow** tab, click **Buat Baru** (New) or select an existing preset and click **Edit Preset**.
2. Fill in the header fields: Name, Account Owner, Quest URL, Supporter priority, Ougi, Speed Profile.
3. Build your step sequence with the quick-add buttons (`+ Skill`, `+ Summon`, `+ Attack`, `+ Reload F5`, `+ Full Auto Refresh`, `+ Smart Full Auto`, `+ Guard`, `+ Potion`, `+ Confirm Result`).
4. Reorder or remove steps with **Naik** (Up), **Turun** (Down), or **Hapus** (Delete), then click **Validasi dan Simpan**.
5. Switch to the **Mode JSON** tab anytime to inspect or edit the raw JSON directly.

### Method C: Edit JSON Files Directly
All presets live in `templates/` as `.json` files (filenames may only contain lowercase letters, numbers, `-`, or `_`). After manual edits, validate all templates with:

```powershell
bun run workflow:validate
```

---

## 2. How to Get the Right Quest URL

- **Solo / Guild War / Event / Trial Quests**:
  1. Navigate to the **Select a Support Summon** screen in GBF (right before starting the battle).
  2. Copy the URL from your browser address bar, for example:
     `https://game.granbluefantasy.jp/#quest/supporter/980701/1/0/10116`
  3. Paste it into `questUrl`.
- **Raid Finder (Joining Public Raids / Gold Bar Farming)**:
  - Set `questUrl` to `https://game.granbluefantasy.jp/#quest/assist`.
  - Set `raidSlot` to `1`, `2`, `3`, or `4` matching your Finder filter slot.

---

## 3. Preset Header Field Reference

| Field | Type | Required? | Description |
| :--- | :--- | :--- | :--- |
| `name` | string | Yes | Display name shown in the dashboard and logs |
| `description` | string | No | Short summary of the rotation |
| `accountId` | string | No | Restricts the preset to a specific account (e.g. `"acc1"` or `"acc2"`). Omit to allow all accounts |
| `mode` | `"combat"` \| `"assist"` \| `"routine"` | No | Defaults to `"combat"`. Use `"assist"` for Raid Finder |
| `questUrl` | string | Yes | Supporter quest URL or `#quest/assist` |
| `isSolo` | boolean | No | Set `true` for solo/GW/Arcarum quests to bypass multi-raid honor guard |
| `supporterPriority` | string[] | No | Preferred summon names in order, e.g. `["Hades", "Bahamut"]`. Empty `[]` picks the first available supporter |
| `chargeAttack` | `"on"` \| `"off"` | No | Sets the Ougi toggle at battle start (`"on"` = Auto, `"off"` = Hold) |
| `speedProfile` | `"stealth"` \| `"fast"` \| `"turbo"` | No | Default speed profile for this preset |
| `autoElixir` | boolean | No | Defaults to `true`. Automatically uses Half-Elixirs when AP is low |
| `autoBerry` | boolean | No | Defaults to `true`. Automatically uses Soul Berries when EP is low (raids) |
| `humanMotor` | boolean | No | Defaults to `true`. Enables Bezier mouse movement, Gaussian click jitter, and Log-Normal delays |
| `stopOnCaptcha` | boolean | No | Defaults to `true`. Halts immediately and alerts if a CAPTCHA screen appears |
| `raidSlot` | number (1-4) | No | Finder tab filter slot (for `#quest/assist`) |
| `targetScore` | number | No | Minimum target honors (e.g. `1500000` for PBHL Blue Chest) |
| `exitIfHpPct` | number (0-100) | No | Exits combat early once boss HP drops to or below this percentage (e.g. `12` for Seofon HL) |
| `waves` | number | No | Total waves in multi-wave quests (e.g. `2` for Shiny Slime Search) |
| `defaultRuns` | number | No | Default run count when launched from CLI without a count argument |
| `steps` | array | Yes | Ordered list of combat steps to execute |

---

## 4. Full Step Action Reference (`steps`)

Items inside `"steps": [ ... ]` run sequentially from top to bottom. If the boss dies early (e.g. on Turn 2 of a 3-turn plan), the engine automatically skips remaining combat steps and proceeds to `confirm_result`.

### `skill` (Character Skill)
```json
{
  "code": "skill",
  "character": 4,
  "skill": 1,
  "targetCharacter": 1,
  "ensureCast": true,
  "waitForNetwork": "ability_result.json"
}
```
- `character`: frontline character slot (`1` = MC, `2` = char 2, `3` = char 3, `4` = char 4).
- `skill`: skill slot (`1` to `4`).
- `targetCharacter` *(optional)*: set `1` to `4` for single-target ally skills (e.g. targeting MC).
- `ensureCast`: set `true` to verify the skill fired and retry if a drawer or popup blocked it.

### `summon` (Summon Slot 1-6)
```json
{
  "code": "summon",
  "slot": 2,
  "ensureCast": true,
  "waitForNetwork": "summon_result.json"
}
```
- `slot`: summon slot from left to right (`1` to `6`: `1` = main, `2-5` = sub summons, `6` = supporter).

### `quick_call` (Quick Summon)
```json
{
  "code": "quick_call",
  "waitForNetwork": "summon_result.json"
}
```

### `attack` & `reload` (Attack + Fast Turn Advance)
```json
{
  "code": "attack",
  "waitForNetwork": "normal_attack_result.json"
},
{
  "code": "reload"
}
```
- Pairing `attack` with `reload` (F5) cancels attack animations and advances directly to the next turn.
- If you do not want to reload, use `wait_turn` after `attack` instead.

### `auto` (In-Game Full Auto / Semi Auto)
```json
{
  "code": "auto",
  "mode": "full",
  "reloadAfterAttack": true,
  "delayAfterMs": 400,
  "timeoutMs": 600000
}
```
- Important: the canonical action code is `"auto"` (not `"full_auto"`).
- `mode`: `"full"` (Full Auto) or `"semi"` (Semi Auto).
- `reloadAfterAttack`: when `true`, the bot watches for `normal_attack_result.json`, waits `delayAfterMs` (e.g. `400` ms), reloads with F5, and re-enables Full Auto until the battle ends.
- `timeoutMs`: max battle wait in milliseconds (`600000` = 10 minutes).

### `smart_full_auto` (Smart Full Auto + Auto Potion)
```json
{
  "code": "smart_full_auto",
  "tacticalSkillsMode": "smart",
  "quickSummon": true,
  "autoPotion": true,
  "autoBluePotion": true,
  "autoGreenPotion": true,
  "bluePotionHpThreshold": 0.5,
  "greenPotionHpThreshold": 0.45,
  "healHpThreshold": 0.75,
  "minHealHpThreshold": 0.6,
  "delayAfterMs": 350,
  "maxLoops": 25
}
```
- `tacticalSkillsMode`:
  - `"smart"`: casts ready skills each turn in Field -> Debuff -> Buff -> Damage -> Heal priority.
  - `"turn1_only"`: casts skills on Turn 1 only, then Attack + Reload on later turns.
  - `"off"`: skips skills (Quick Summon + Attack + Reload only).
- `quickSummon`: `true` to trigger Quick Summon on Turn 1 when ready.
- `healHpThreshold` (`0.75`) & `minHealHpThreshold` (`0.60`): HP thresholds for casting free character green heal skills.
- `autoPotion`: defaults to `true` to use **Blue Potion** and **Green Potion** automatically after checking free heal skills (never uses Full Elixir, and automatically skips when **Zombified** or **Strong Armed** is active):
  - `bluePotionHpThreshold`: default `0.50` (uses Blue Potion if average frontline HP < 50% or at least 2 allies are below 55%).
  - `greenPotionHpThreshold`: default `0.45` (uses Green Potion on the lowest-HP ally if below 45%).
- `characters` *(optional)*: restrict skill casting to specific slots, e.g. `[1, 2]`.

### `guard` (Guard All)
```json
{ "code": "guard" }
```

### `heal` (Use Potion at a Specific Step)
```json
{
  "code": "heal",
  "potionType": "blue",
  "optional": true
}
```
- `potionType`: `"green"` (single ally; defaults to lowest HP or specify `"targetCharacter": 1-4`), `"blue"` (all allies), or `"elixir"`.

### `target_enemy` (Switch Enemy Target)
```json
{ "code": "target_enemy", "enemyIndex": 2 }
```
- `enemyIndex`: `1` (top), `2` (middle), or `3` (bottom).

### `repeat` & `exit_if_score` (Loop & Honors Target Exit)
```json
{
  "code": "repeat",
  "repeatCount": 6,
  "subSteps": [
    { "code": "exit_if_score", "targetScore": 1500000 },
    { "code": "attack", "waitForNetwork": "normal_attack_result.json" },
    { "code": "reload" }
  ]
}
```

### `wait`, `wait_random`, `wait_wave`, `confirm_result`
- `{ "code": "wait", "ms": 800 }`: fixed wait in milliseconds.
- `{ "code": "wait_random", "minMs": 500, "maxMs": 1200 }`: randomized delay.
- `{ "code": "wait_wave", "wave": 2 }`: waits for Wave 2 in multi-wave quests.
- `{ "code": "confirm_result" }`: confirms the result screen, logs honors/drops, and finishes the loop iteration.

### Common Step Modifiers
- `"optional": true`: if the step fails (e.g. skill on cooldown), continue instead of aborting the run.
- `"delayAfterMs": 300`: extra pause after the step finishes.
- `"retries": 2`: retry count on failure.

---

## 5. Ready-to-Use Preset Examples

### Example 1: 1-Turn Burst (Meat / NM90 / NM95)
Fast 1-turn clear (Quick Summon -> Skills -> Attack -> Reload -> Result):

```json
{
  "name": "GW NM90 - 1T Burst",
  "description": "Quick Call -> C1S1 -> C2S1 -> Attack -> F5 -> Result",
  "accountId": "acc1",
  "mode": "combat",
  "questUrl": "https://game.granbluefantasy.jp/#quest/supporter/980671/1/0/10116",
  "isSolo": true,
  "chargeAttack": "off",
  "supporterPriority": ["Hades", "Celeste"],
  "autoElixir": true,
  "speedProfile": "fast",
  "steps": [
    { "code": "quick_call", "waitForNetwork": "summon_result.json" },
    { "code": "skill", "character": 1, "skill": 1, "ensureCast": true, "waitForNetwork": "ability_result.json" },
    { "code": "skill", "character": 2, "skill": 1, "ensureCast": true, "waitForNetwork": "ability_result.json" },
    { "code": "attack", "waitForNetwork": "normal_attack_result.json" },
    { "code": "reload" },
    { "code": "confirm_result" }
  ]
}
```

### Example 2: 2-3 Turn Manual Rotation (Per Turn + Targeted Skill + Guard)
Step-by-step manual rotation across 3 turns with targeted ally buff and Guard:

```json
{
  "name": "Manual 3-Turn Rotation",
  "description": "T1: C4S1 + Summon 2 + Attack | T2: C2S1 on MC + Guard + Attack | T3: Quick Call + Attack",
  "accountId": "acc2",
  "mode": "combat",
  "questUrl": "https://game.granbluefantasy.jp/#quest/supporter/980701/1/0/10116",
  "isSolo": true,
  "chargeAttack": "on",
  "supporterPriority": ["Hades"],
  "autoElixir": true,
  "speedProfile": "fast",
  "steps": [
    { "code": "skill", "name": "T1: C4S1", "character": 4, "skill": 1, "ensureCast": true, "waitForNetwork": "ability_result.json" },
    { "code": "summon", "name": "T1: Summon Slot 2", "slot": 2, "ensureCast": true, "waitForNetwork": "summon_result.json" },
    { "code": "attack", "name": "T1: Attack", "waitForNetwork": "normal_attack_result.json" },
    { "code": "reload", "name": "T1: F5 to Turn 2" },

    { "code": "skill", "name": "T2: C2S1 target MC", "character": 2, "skill": 1, "targetCharacter": 1, "ensureCast": true, "waitForNetwork": "ability_result.json" },
    { "code": "guard", "name": "T2: Guard All" },
    { "code": "attack", "name": "T2: Attack", "waitForNetwork": "normal_attack_result.json" },
    { "code": "reload", "name": "T2: F5 to Turn 3" },

    { "code": "quick_call", "name": "T3: Quick Summon", "waitForNetwork": "summon_result.json" },
    { "code": "attack", "name": "T3: Attack", "waitForNetwork": "normal_attack_result.json" },
    { "code": "reload", "name": "T3: F5 finish" },
    { "code": "confirm_result" }
  ]
}
```

### Example 3: Manual Opening then Full Auto + Refresh (NM150 / NM200)
Runs Turn 1 setup (e.g. Nier/Death swap), then hands over the rest of the fight to in-game Full Auto with automatic F5 after every attack:

```json
{
  "name": "GW NM150 - T1 Setup + FA Refresh",
  "description": "C4S1 -> Death (Slot 2) -> Full Auto with auto F5 after each attack",
  "accountId": "acc2",
  "mode": "combat",
  "questUrl": "https://game.granbluefantasy.jp/#quest/supporter/980701/1/0/10116",
  "isSolo": true,
  "supporterPriority": [],
  "autoElixir": true,
  "speedProfile": "fast",
  "steps": [
    { "code": "skill", "character": 4, "skill": 1, "ensureCast": true, "waitForNetwork": "ability_result.json" },
    { "code": "summon", "slot": 2, "ensureCast": true, "waitForNetwork": "summon_result.json" },
    {
      "code": "auto",
      "mode": "full",
      "reloadAfterAttack": true,
      "delayAfterMs": 400,
      "timeoutMs": 600000
    },
    { "code": "confirm_result" }
  ]
}
```

### Example 4: Smart Full Auto + Auto Green/Blue Potion
Reads ready skills automatically, invokes Turn 1 Quick Summon, drinks Blue/Green Potions when HP drops below threshold, and reloads each turn:

```json
{
  "name": "GW NM90 - Smart FA + Auto Potion",
  "accountId": "acc1",
  "mode": "combat",
  "questUrl": "https://game.granbluefantasy.jp/#quest/supporter/980671/1/0/10116",
  "isSolo": true,
  "supporterPriority": [],
  "autoElixir": true,
  "speedProfile": "fast",
  "steps": [
    {
      "code": "smart_full_auto",
      "tacticalSkillsMode": "smart",
      "quickSummon": true,
      "autoPotion": true,
      "bluePotionHpThreshold": 0.5,
      "greenPotionHpThreshold": 0.45,
      "delayAfterMs": 350,
      "maxLoops": 25
    },
    { "code": "confirm_result" }
  ]
}
```

### Example 5: Raid Finder / Gold Bar Farm with Target Honors
Joins raids from Finder (`#quest/assist`), bursts until Blue Chest target honors are reached, then exits for the next raid:

```json
{
  "name": "PBHL Blue Chest Burst",
  "mode": "assist",
  "questUrl": "https://game.granbluefantasy.jp/#quest/assist",
  "raidSlot": 4,
  "targetScore": 1500000,
  "supporterPriority": ["Hades", "Bahamut"],
  "autoElixir": false,
  "autoBerry": true,
  "speedProfile": "fast",
  "steps": [
    { "code": "quick_call", "waitForNetwork": "summon_result.json" },
    { "code": "reload" },
    { "code": "skill", "character": 4, "skill": 1, "ensureCast": true, "waitForNetwork": "ability_result.json" },
    { "code": "skill", "character": 3, "skill": 1, "ensureCast": true, "waitForNetwork": "ability_result.json" },
    { "code": "attack", "waitForNetwork": "normal_attack_result.json" },
    { "code": "reload" },
    {
      "code": "repeat",
      "repeatCount": 4,
      "subSteps": [
        { "code": "exit_if_score", "targetScore": 1500000 },
        { "code": "attack", "optional": true, "waitForNetwork": "normal_attack_result.json" },
        { "code": "reload" }
      ]
    },
    { "code": "confirm_result" }
  ]
}
```

### Example 6: Multi-Wave Quest (2 Waves)
Useful for Shiny Slime Search or 2-3 wave quests using `wait_wave`:

```json
{
  "name": "Fast 2-Wave Slime",
  "mode": "combat",
  "questUrl": "https://game.granbluefantasy.jp/#quest/supporter/400181/4",
  "isSolo": true,
  "waves": 2,
  "supporterPriority": ["Kaguya", "Nobiyo"],
  "autoElixir": true,
  "speedProfile": "fast",
  "steps": [
    { "code": "skill", "name": "Wave 1: MC S1 Nuke", "character": 1, "skill": 1, "ensureCast": true, "waitForNetwork": "ability_result.json" },
    { "code": "wait_wave", "wave": 2 },
    { "code": "skill", "name": "Wave 2: MC S2 Nuke", "character": 1, "skill": 2, "ensureCast": true, "waitForNetwork": "ability_result.json" },
    { "code": "confirm_result" }
  ]
}
```

---

## 6. Click Rhythm, Statistics, and Heatmap

In the **Speed** (`Kecepatan`) and **Stats & Map** (`Statistik & Peta`) tabs:

- **Speed Profile**:
  - `stealth`: slowest, most relaxed pacing (1.8 - 8.8s between runs plus 7.5 - 22s micro-breaks).
  - `fast`: balanced for daily farming and Guild War (0.95 - 4.2s between runs plus 4.5 - 13.5s micro-breaks).
  - `turbo`: minimal delays for speed-farming.
- **Execution Mode**:
  - `hybrid` *(recommended)*: moves the cursor along a Cubic Bezier curve to a Gaussian-sampled point inside the target button with natural press hold times.
  - `dom`: direct DOM tap without virtual mouse movement.
- **CPU/RAM Saver Mode**: Headless-only resource-saving option designed to reduce CPU, RAM, and GPU usage when running multiple accounts in parallel while keeping essential controls and CAPTCHA prompts clear.
- **Mouse Click Heatmap**:
  - **GBF Screen Map**: white/light-cyan dots represent virtual mouse clicks (`Hybrid`), while violet dots represent DOM taps (`DOM`).
  - **Button-Center Offset Spread**: plots `(dx, dy)` relative to each button's center. A circular scatter confirms clicks are randomized rather than hitting a single static pixel.

---

## 7. Quick Troubleshooting

- **Preset validation error on save**: ensure `questUrl` starts with `https://game.granbluefantasy.jp/...`, `character` and `skill` are `1-4`, `slot` is `1-6`, and use `"code": "auto"` (not `"full_auto"`).
- **Windows CDP port conflict**: avoid `9222` (often held by Edge WebView2). Use `9225`, `9226`, etc. in `accounts.config.json`.
- **Expired session / login prompt**: re-run `bun run account:setup acc1 --windowed` (or `acc2`), log in until `#mypage`, then close.
- **Free RAM from idle Chrome**: click **Tutup Chrome Bot (Bebaskan RAM)** in the Workflow tab (closes only that account's bot Chrome, leaving your personal browser untouched).
- **Pulling future updates from `upstream`**:
  ```powershell
  git fetch upstream
  git merge upstream/main
  bun run workflow:validate
  bun run audit:secrets
  git push origin custom-dashboard
  ```

---

## 8. How the Bot Processes a Template (Workflow Flowchart)

At a high level, every template you run goes through a structured pipeline designed to keep execution deterministic, safe, and resilient to interruptions.

```mermaid
flowchart TD
    A["1. Select Template & Target Runs"] --> B["2. Schema & Config Validation"]
    B -->|Invalid| B_ERR["Abort & Show Validation Error"]
    B -->|Valid| C["3. Account Session & Checkpoint Check"]

    C --> D{"Interrupted Battle Checkpoint?"}
    D -->|Yes| E["Resume From Saved Turn / Step"]
    D -->|No| F{"Template Mode"}

    F -->|"Solo / Event / GW (combat)"| G["Open Quest, Check AP & Pick Supporter"]
    F -->|"Raid Finder (assist)"| H["Filter Raids (HP, Players, Timer, Active Host)"]
    F -->|"Daily Chores (routine)"| R["Execute Scheduled Routine Tasks"]

    H --> H_OK{"Matching Raid Found?"}
    H_OK -->|No| H_WAIT["Short Standby & Re-check"] --> H
    H_OK -->|Yes| G_RAID["Join Raid, Check EP & Pick Supporter"]

    G --> I["Pre-Battle Party & Deck Verification"]
    G_RAID --> I
    I -->|Mismatch / Strict Fail| I_STOP["Cancel Entry & Retry / Stop Safely"]
    I -->|Verified| J["Enter Battle"]

    E --> K["4. Step-by-Step Combat Loop"]
    J --> K

    K --> L{"Safety Guards Active"}
    L -->|"CAPTCHA Detected"| L_CAP["Pause Bot & Notify User Until Solved"] --> K
    L -->|"User Manual Input"| L_USR["Yield Control Briefly (Cooldown)"] --> K
    L -->|"All Clear"| M["Execute Next Template Step (Skill / Summon / Guard / FA / Attack / Reload)"]

    M --> N{"Battle Finished?"}
    N -->|"Next Wave / Still Ongoing"| K
    N -->|"Victory / Ended"| O["5. Confirm Results & Record Local Stats"]

    R --> O
    O --> P{"Target Runs Reached or Stop Requested?"}
    P -->|No| Q["Natural Inter-Run Cooldown"] --> C
    P -->|Yes| Z["Finish Cleanly & Return to Idle"]
```

### Stage-by-Stage Overview

1. **Template Validation**:
   - Before any action begins, the template header and `steps` list are checked against the schema (valid mode, quest URL format, character/skill ranges, and optional guards such as `strictSupporter`, `deckPriority`, or `honorGuard`).
2. **Session & Recovery Check**:
   - The runner confirms the selected account is ready. If a previous run was interrupted mid-battle (for example after PC sleep or a temporary disconnect), the checkpoint guard resumes from the saved progress instead of abandoning the fight.
3. **Quest / Raid Entry & Pre-Battle Verification**:
   - **Combat mode**: navigates to the configured quest, handles AP recovery if enabled, selects a supporter summon following `supporterPriority` (refusing fallbacks if `strictSupporter` is enabled), and verifies the active party deck before entering.
   - **Assist mode**: evaluates available raids against template criteria (HP range, player count, minimum remaining time, and active host status) so unsuitable or nearly expired raids are skipped before spending EP.
   - **Routine mode**: runs multi-step non-combat daily sequences (such as skips, missions, or exchanges) in order.
4. **Combat Execution & Parallel Safety Guards**:
   - Steps execute sequentially in the exact order defined by your template (Skills, Summons, Quick Summon, Guard, Potions, Charge Attack toggle, Full Auto / Smart Full Auto, Attack, Reload, or conditional loops).
   - While running, three protective guards stay active continuously:
     - **CAPTCHA Guard**: pauses automation immediately and alerts you via the Dashboard (and optional external alerts) until the verification is resolved.
     - **Manual Intervention Guard**: pauses automated actions briefly whenever you take direct manual control, preventing conflicting inputs.
     - **Multi-Wave & Outcome Guard**: distinguishes between wave transitions and final battle completion so multi-wave quests are not cut short and finished battles settle cleanly.
5. **Result Settlement & Run Loop**:
   - Once a battle finishes, results are confirmed, local run statistics and drop summaries are updated, and the bot waits for a natural randomized cooldown before starting the next run until the target count is reached or you click **Stop**.
