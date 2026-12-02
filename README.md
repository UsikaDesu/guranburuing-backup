# Granblue Fantasy Local Control Dashboard & Automation

> **Language / Bahasa:** **English** | [Bahasa Indonesia](./README.id.md)

Local automation suite and control panel for **Granblue Fantasy (GBF)** powered by **Bun** and **Chrome DevTools Protocol (CDP)**. All primary controls live in a local Web Dashboard (`http://localhost:3030`) with isolated multi-account support, human-like mouse motor simulation, CAPTCHA detection, per-account statistics, and a real-time mouse click heatmap.

> [!WARNING]
> **Disclaimer (Use at Your Own Risk):** Using this bot means you fully understand all potential future consequences, including CAPTCHA verification prompts, temporary account restrictions, or permanent account suspension under Granblue Fantasy / Cygames Terms of Service. Everything that happens to your account, progress, or device is borne entirely by you. The author and contributors assume zero responsibility or liability for any loss or sanction resulting from the use of this tool.

---

## Prerequisites

1. **Google Chrome** (or any Chromium-based browser).
2. **[Bun](https://bun.sh)** v1.2 or newer.
   - On Windows (PowerShell):
     ```powershell
     powershell -c "irm bun.sh/install.ps1 | iex"
     ```
3. **Git** (optional, if you want to clone and pull updates from the terminal).

---

## One-Time Setup Guide

### 1. Clone & Install Dependencies
Open PowerShell in your target folder and run:

```powershell
git clone https://github.com/UsikaDesu/guranburuing-backup.git
cd guranburuing-backup
bun install
```

### 2. Create Local Configuration Files
Copy the example templates into active config files:

```powershell
copy .env.example .env
copy accounts.config.example.json accounts.config.json
```

### 3. Configure Accounts (`accounts.config.json`)
Edit `accounts.config.json` for your accounts. Each account must use a unique **`cdpPort`** and **`profileDir`** so sessions never collide.

```json
[
  {
    "id": "acc1",
    "name": "Main Account",
    "enabled": true,
    "service": "mobage",
    "cdpPort": 9225,
    "profileDir": "~/.gbf-profiles/acc1",
    "proxy": null
  },
  {
    "id": "acc2",
    "name": "Alt Account",
    "enabled": true,
    "service": "mobage",
    "cdpPort": 9226,
    "profileDir": "~/.gbf-profiles/acc2",
    "proxy": null
  }
]
```

> **Windows Tip:** Start ports at `9225`, `9226`, etc. Port `9222` is frequently occupied by Microsoft Edge WebView2 on Windows.

### 4. First-Time Login (Save Session & Cookies)
Run the setup command for each account to open a visible Chrome window and sign in manually once:

```powershell
bun run account:setup acc1 --windowed
```

1. Log in to your Granblue Fantasy account (Mobage / DMM / Google) in the Chrome window until `#mypage` loads.
2. The tool automatically saves your session and cookies to `data/acc1-cookies.json`.
3. If you have a second account, repeat with `bun run account:setup acc2 --windowed`.

Once done, the bot can run in the background (Headless) without cold re-logins.

---

## Running the Bot (App Mode & Web Dashboard)

Double-click **`Start-GBF-UI.bat`** in the root folder (or run `bun run ui` in the terminal). It automatically launches **GBF Control Panel** in a standalone desktop App window (without address bar or browser tabs) at **`http://localhost:3030`**.

### Key Dashboard Features

- **Concurrent Multi-Account Control**: An always-visible top status bar shows all accounts so you can monitor and switch between them in one click. You can also open side-by-side windows via `http://localhost:3030/?account=acc1` and `?account=acc2`.
- **Tabbed Left Workspace (`Workflow` | `Speed` | `Stats & Map`)**: Speed profile, `Execution Mode` (`hybrid`/`dom`), animation speedup, and last-used preset are stored separately per account. Settings lock automatically while that account is running.
- **Visual Preset Editor & Macro Recorder**: Build or edit per-turn rotations using dropdowns without writing raw JSON, or click **Record Rotation** (`Rekam Rotasi`) and play 1 battle manually to turn Turn 1, Turn 2, etc. into a workflow preset automatically.
- **Stop Modes & Graceful Stop**: Stop by **Run Count**, **Duration (Minutes)**, or **Unlimited**. Clicking **Stop** once finishes the active battle through the result screen before exiting cleanly; a second click (**Force Stop Now**) terminates immediately.
- **Auto-Heal Potions in Smart Full Auto**: Prioritizes free character heal skills first, then automatically uses **Blue Potion** (< 50% avg HP) or **Green Potion** (< 45% HP on lowest ally) with Zombified and Strong Armed protection.
- **Live Preview & CPU/RAM Saver Mode**: Watch the Headless Chrome screen live (including manual clicks and text input when CAPTCHA appears), plus a **Close Bot Chrome** button to free RAM when idle.
- **Sound & Desktop Alerts**: Built-in WebAudio alarms (mutable) and browser/Windows desktop notifications for **CAPTCHA**, **Gold Bar drops**, and **run completion**.
- **Account Stats & Click Heatmap**: Tracks total runs, active hours, CAPTCHA frequency, and a real-time mouse click distribution heatmap.
- **Simple vs Debug Logs**: Switch between **Simple Mode** (clean per-run summary of pass/fail, duration, honors) and **Debug Mode** (full raw console output).

---

## Creating or Editing Workflow Presets

All presets are stored as JSON files in `templates/`. You can create or edit them in 3 ways:
1. Click **Rekam Rotasi** (Record Rotation) in the dashboard and play 1 battle manually.
2. Click **Buat Baru** (New) or **Edit Preset** in the dashboard using the **Visual Editor** (or switch to **JSON Mode**).
3. Edit files directly in `templates/` and validate with `bun run workflow:validate`.

> **Full Reference & Examples:** Read the **[Preset & Feature Wiki](./docs/WIKI.md)** for all header fields, every step action (`skill`, `summon`, `auto` + `reloadAfterAttack`, `smart_full_auto` + Auto Potion, `repeat`, `guard`, `wait_wave`), and 6 ready-to-use preset examples (1T burst, 2-3T manual, NM150 FA Refresh, Smart FA, PBHL Raid Finder, and Multi-Wave).

Minimal preset structure:

```json
{
  "name": "Example 1-Turn Rotation",
  "accountId": "acc1",
  "mode": "combat",
  "questUrl": "https://game.granbluefantasy.jp/#quest/supporter/980671/1/0/10116",
  "isSolo": true,
  "supporterPriority": ["Hades", "Bahamut"],
  "autoElixir": true,
  "speedProfile": "fast",
  "steps": [
    { "code": "skill", "character": 4, "skill": 1, "ensureCast": true, "waitForNetwork": "ability_result.json" },
    { "code": "summon", "slot": 2, "ensureCast": true, "waitForNetwork": "summon_result.json" },
    { "code": "attack", "waitForNetwork": "normal_attack_result.json" },
    { "code": "reload" },
    { "code": "confirm_result" }
  ]
}
```

- The **`accountId`** field is optional. When set (e.g. `"acc1"`), the preset only appears in that account's dropdown.

### Most Used Action Codes

| Action Code | Key Parameters | Purpose |
| :--- | :--- | :--- |
| `skill` | `character` (1-4), `skill` (1-4) | Cast a character skill |
| `summon` | `slot` (1-6) | Call a summon by slot |
| `quick_call` | - | Trigger Quick Summon |
| `attack` | - | Click the Attack button |
| `reload` | - | Refresh page (F5) to skip combat animations |
| `auto` | `mode` (`full`/`semi`), `reloadAfterAttack` | Enable in-game Full Auto (can auto-refresh after each attack) |
| `smart_full_auto` | `tacticalSkillsMode`, `quickSummon` | Tactical auto-skill casting + Quick Summon + F5 reload + Auto Potion |
| `guard` | - | Enable Guard All |
| `heal` | `potionType` (`green`/`blue`/`elixir`) | Use a temporary battle potion |
| `confirm_result` | - | Confirm the result screen and loop to the next run |

After editing presets manually, validate all templates with:

```powershell
bun run workflow:validate
```

---

## Useful CLI Commands

| Command | Purpose |
| :--- | :--- |
| `bun run ui` | Start the local Web Dashboard at `http://localhost:3030` |
| `bun run account:setup acc1 --windowed` | First-time browser login setup for `acc1` |
| `bun src/cli/run-workflow.ts acc1 <template-name> <runs>` | Run a specific template from the terminal |
| `bun run daily` | Run daily chores (Pro Skips, Rupie Gacha) |
| `bun run daily:host` | Run daily raid hosting |
| `bun run discord:bot` | Start the Discord bot (alerts & 2-way CAPTCHA DM relay) |
| `bun run audit:secrets` | Audit tracked files to ensure no credentials or private data leak |

---

## Optional Notification Integrations

To receive CAPTCHA or rare drop alerts externally, fill in the relevant keys in `.env`:

- **Discord (2-Way CAPTCHA DM & Remote)**: set `DISCORD_BOT_TOKEN` and `DISCORD_USER_ID`.
- **Discord Webhook (Drop Alerts)**: set `DISCORD_WEBHOOK_URL`.
- **Telegram (Emergency Alerts)**: set `TELEGRAM_BOT_TOKEN` and `TELEGRAM_CHAT_ID`.
- **WhatsApp (1-Way Urgent Alerts)**: set `CALLMEBOT_PHONE` and `CALLMEBOT_APIKEY`.

Leave unused fields blank.

---

## Security & Privacy

The following files are blocked by `.gitignore` so they are never uploaded to GitHub:

- `.env` (bot tokens, webhooks, API keys)
- `accounts.config.json` (account registry)
- `data/*-cookies.json` (session login cookies)
- `data/dashboard-account-settings.json` & `data/dashboard-account-stats.json` (local settings & stats)
- `logs/` and local Chrome browser profiles

Before running `git push` at any time, run the security audit:

```powershell
bun run audit:secrets
```

---

## Disclaimer & License

This tool is provided for educational and personal workflow automation purposes. Granblue Fantasy is a registered trademark of Cygames, Inc. By running or using this bot, you acknowledge that you understand all potential consequences (including violations of the game's Terms of Service, CAPTCHA checks, restrictions, or account bans). **Everything that happens is entirely your own responsibility**; the author and contributors are not liable for any damage, loss, or account action.

License: [MIT License](./LICENSE).
