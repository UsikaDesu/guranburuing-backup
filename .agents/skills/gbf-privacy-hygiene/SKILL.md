---
name: gbf-privacy-hygiene
description: >-
  Enforces privacy, account-name redaction, and secret hygiene across Git tracking,
  commit history, Status Catalog contexts, macro recorder names, tests, and local templates.
  Use before committing or pushing changes, when editing telemetry/status-catalog/template-recorder code,
  or whenever auditing the repository for leaked user account names or credentials.
---

# GBF Privacy & Secret Hygiene Runbook

Use this skill whenever preparing commits, auditing tracked files, or touching features that handle account metadata, templates, logs, or status catalogs.

## Core Privacy Rules

1. **Zero Account Names or Personal Data in Git**:
   - Never commit real in-game account names from `accounts.config.json`, cookies, `.env`, browser profiles, or personal recorded templates (`templates/rekaman-*.json`, `templates/event_meat.json`, `templates/event_extreme.json`).
   - Never hardcode real user account names in `src/`, `public/`, `tests/`, `docs/`, or commit messages. Always use generic placeholders (`SampleUser`, `acc1`, `acc2`).
   - If a personal template or local data file is accidentally tracked by Git, remove it from the index with `git rm --cached <path>` and add it to `.gitignore`. Never delete or overwrite the user's local template file on disk (`AGENTS.md` Rule 1 #13).

2. **Enemy-Only Contexts in Status Catalog**:
   - `StatusCatalogService` (`src/engines/universal/status-catalog.service.ts`) `contexts` must record **enemy/boss names only** extracted from battle payloads (`boss.param`).
   - Never pass `account.name`, `Live Scan (...)`, `Rekaman Rotasi (...)`, `template.name`, or character skill names into `observeBattlePayload` context labels.
   - Keep macro recorder default names generic (`Rekaman Rotasi`), without appending account names.

3. **Unpushed History Audit**:
   - Removing a leaked name in a follow-up commit is NOT sufficient if an earlier unpushed commit still contains it. Always verify `origin/<branch>..HEAD` before reporting the repo clean.

## Pre-Commit Verification Procedure

Run these checks in Windows PowerShell (`;` + `$LASTEXITCODE`):

1. **Standard secret & hygiene audit**:
   ```powershell
   bun run audit:secrets
   ```
2. **Dynamic account-name leak check (tracked files + unpushed commits)**:
   ```powershell
   @'
   import fs from 'fs';
   import cp from 'child_process';

   if (!fs.existsSync('accounts.config.json')) {
     console.log('accounts.config.json not present; skipping local account name scan.');
     process.exit(0);
   }
   const cfg = JSON.parse(fs.readFileSync('accounts.config.json', 'utf8'));
   const list = Array.isArray(cfg) ? cfg : (cfg.accounts || []);
   const names = list.map((a: any) => String(a?.name || '').trim()).filter((n: string) => n.length >= 2);

   const tracked = cp.execSync('git ls-files', { encoding: 'utf8' }).split(/\r?\n/).filter(Boolean);
   let leaks = 0;
   for (const file of tracked) {
     if (!fs.existsSync(file)) continue;
     const content = fs.readFileSync(file, 'utf8');
     for (const name of names) {
       if (content.includes(name)) {
         console.error('LEAK in tracked file:', file);
         leaks++;
       }
     }
   }

   let upstreamRef = '';
   try {
     upstreamRef = cp.execSync('git rev-parse --abbrev-ref --symbolic-full-name @{u}', { encoding: 'utf8' }).trim();
   } catch {}
   if (upstreamRef) {
     for (const name of names) {
       const hit = cp.execSync(`git log -S "${name}" --oneline ${upstreamRef}..HEAD`, { encoding: 'utf8' }).trim();
       if (hit) {
         console.error('LEAK in unpushed commit history:', hit);
         leaks++;
       }
     }
   }

   if (leaks > 0) process.exit(1);
   console.log('PASS: 0 account name leaks in tracked files and unpushed commits.');
   '@ | bun run -
   ```
3. **Check `git status --short`** to verify no `.env`, `accounts.config.json`, `data/*.json`, screenshots, or personal `templates/rekaman-*.json` files are staged.

## When Cleaning Polluted Local Catalogs

- Preserve every user annotation (`source: 'user'`), `seenCount`, and cached PNG icon in `data/status-icons/`.
- Use `sanitizeStatusEnemyContext()` and `StatusCatalogService.loadStore()` to strip non-enemy contexts cleanly.
- Update or run `bun test tests/unit/status-catalog.test.ts` to confirm sanitization rules stay locked.
