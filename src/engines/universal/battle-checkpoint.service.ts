// src/engines/universal/battle-checkpoint.service.ts
// [Fixed] Bagian ini mengatur penyimpanan checkpoint status IN_BATTLE, deteksi disconnect atau sleep,
// dan penentuan step resume yang presisi saat bot dinyalakan kembali. Verifikasi: tests/unit/battle-checkpoint.test.ts
import fs from 'fs';
import path from 'path';
import { Page } from 'puppeteer-core';
import { WorkflowTemplate } from '../../types/workflow.types.js';

export interface BattleCheckpointRecord {
  accountId: string;
  templateId: string;
  templateName: string;
  questUrl: string;
  questId: string | null;
  status: 'IN_BATTLE' | 'COMPLETED';
  raidId: string | null;
  battleHash: string | null;
  bossName: string | null;
  runNumber: number;
  currentTurn: number;
  currentWave: number;
  lastCompletedStepIndex: number;
  activeStepIndex: number;
  totalSteps: number;
  lastStepCode: string | null;
  recentActions: string[];
  updatedAt: number;
}

export interface LiveBattleSnapshot {
  isCombat: boolean;
  hash: string;
  raidId: string | null;
  questId: string | null;
  bossName: string | null;
  turn: number;
  wave: number;
  isDead: boolean;
  hasNetworkError: boolean;
}

export interface BattleResumeDecision {
  canResume: boolean;
  startStepIndex: number;
  reason: string;
  mismatch: boolean;
}

const CONTINUOUS_ACTIONS = new Set(['auto', 'smart_full_auto', 'repeat', 'confirm_result']);
const CONNECTION_ERROR_PATTERN =
  /target closed|session closed|connection closed|protocol error|protocolerror|execution context was destroyed|cannot find context|socket hang up|econnreset|network|disconnected|detached/i;

export class BattleCheckpointService {
  public static getCheckpointPath(accountId: string): string {
    const safeId = String(accountId || 'acc1').replace(/[^a-zA-Z0-9_-]/g, '') || 'acc1';
    return path.resolve(process.cwd(), 'data', `workflow-checkpoint-${safeId}.json`);
  }

  public static extractQuestIdFromUrl(questUrl?: string): string | null {
    if (!questUrl) return null;
    const m =
      questUrl.match(/supporter\/(\d+)/i) ||
      questUrl.match(/quest\/stage\/(\d+)/i) ||
      questUrl.match(/quest_id=(\d+)/i);
    return m ? m[1] : null;
  }

  public static readCheckpoint(accountId: string): BattleCheckpointRecord | null {
    const filePath = BattleCheckpointService.getCheckpointPath(accountId);
    if (!fs.existsSync(filePath)) return null;
    try {
      const parsed = JSON.parse(fs.readFileSync(filePath, 'utf-8'));
      if (!parsed || typeof parsed !== 'object' || !parsed.templateId) return null;
      return parsed as BattleCheckpointRecord;
    } catch {
      return null;
    }
  }

  public static saveCheckpoint(record: BattleCheckpointRecord): void {
    const filePath = BattleCheckpointService.getCheckpointPath(record.accountId);
    try {
      const dir = path.dirname(filePath);
      if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
      const tmpPath = `${filePath}.tmp`;
      const payload = JSON.stringify(record, null, 2) + '\n';
      try {
        fs.writeFileSync(tmpPath, payload, 'utf-8');
        fs.renameSync(tmpPath, filePath);
      } catch {
        fs.writeFileSync(filePath, payload, 'utf-8');
      }
    } catch {}
  }

  public static markCompleted(accountId: string): void {
    const existing = BattleCheckpointService.readCheckpoint(accountId);
    if (!existing) return;
    BattleCheckpointService.saveCheckpoint({
      ...existing,
      status: 'COMPLETED',
      updatedAt: Date.now(),
    });
  }

  public static clearCheckpoint(accountId: string): void {
    const filePath = BattleCheckpointService.getCheckpointPath(accountId);
    try {
      if (fs.existsSync(filePath)) fs.unlinkSync(filePath);
    } catch {}
  }

  public static readRecentWorkflowLogPreset(
    accountId: string
  ): { templateName: string; timestamp: number; runNumber: number } | null {
    const logsDir = path.resolve(process.cwd(), 'logs');
    if (!fs.existsSync(logsDir)) return null;
    try {
      const prefix = `workflow-${accountId}-`;
      const candidates = fs
        .readdirSync(logsDir)
        .filter(f => f.startsWith(prefix) && f.endsWith('.jsonl'))
        .map(f => {
          const full = path.join(logsDir, f);
          const stat = fs.statSync(full);
          return { full, mtimeMs: stat.mtimeMs };
        })
        .sort((a, b) => b.mtimeMs - a.mtimeMs);

      for (const item of candidates) {
        const content = fs.readFileSync(item.full, 'utf-8').trim();
        if (!content) continue;
        const lines = content.split(/\r?\n/);
        for (let i = lines.length - 1; i >= 0; i--) {
          const line = lines[i].trim();
          if (!line) continue;
          try {
            const parsed = JSON.parse(line);
            const templateName = String(parsed.templateName || '').trim();
            const ts = parsed.timestamp ? Date.parse(parsed.timestamp) : item.mtimeMs;
            if (templateName) {
              return {
                templateName,
                timestamp: Number.isFinite(ts) ? ts : item.mtimeMs,
                runNumber: Number(parsed.runNumber || 0) || 0,
              };
            }
          } catch {}
        }
      }
    } catch {}
    return null;
  }

  public static isConnectionLostError(err: unknown): boolean {
    const msg = String((err as any)?.message || err || '');
    return CONNECTION_ERROR_PATTERN.test(msg);
  }

  public async inspectLiveBattle(page: Page): Promise<LiveBattleSnapshot> {
    try {
      return await page.evaluate(() => {
        const hash = String(window.location.hash || '');
        const isCombat = /^#(raid(_multi|_semi)?|battle)\/\d+/.test(hash) || hash.includes('replicard/battle');
        const raidMatch = hash.match(/\/(\d+)/);
        const raidId = raidMatch ? raidMatch[1] : null;

        const stage = (window as any).stage;
        const pJsn = stage?.pJsnData;
        const gStatus = stage?.gGameStatus;
        const turn = Number(pJsn?.turn || gStatus?.turn || 0) || 0;
        const wave = Number(pJsn?.battle?.count || gStatus?.battle?.count || gStatus?.wave || 1) || 1;
        const questIdRaw = pJsn?.quest_id || gStatus?.quest_id || null;
        const questId = questIdRaw ? String(questIdRaw) : null;

        const rawBoss = gStatus?.boss?.param || pJsn?.boss?.param || stage?.gEnemyStatus;
        const bosses = Array.isArray(rawBoss)
          ? rawBoss
          : (rawBoss?.param && Array.isArray(rawBoss.param) ? rawBoss.param : Object.values(rawBoss || {}));
        const firstBoss = bosses.find((b: any) => b && b.hp !== undefined && Number(b.hp) > 0) || bosses[0] || null;
        const rawBossName = firstBoss && typeof firstBoss.name === 'object' && firstBoss.name
          ? (firstBoss.name.en || firstBoss.name.ja || '')
          : (firstBoss?.name || '');
        const bossName = String(rawBossName || firstBoss?.monster || '').trim() || null;

        const hasAliveBoss = bosses.some((b: any) => b && b.hp !== undefined && Number(b.hp) > 0);
        const hasVisibleResult = Array.from(
          document.querySelectorAll('.pop-raid-result, .prt-result-head, .btn-result, .prt-command-end')
        ).some(el => (el as HTMLElement).offsetParent !== null && window.getComputedStyle(el).display !== 'none');
        const isDead =
          (bosses.length > 0 && !hasAliveBoss) ||
          Boolean(gStatus?.win || gStatus?.lose || pJsn?.is_clear || pJsn?.finish || hasVisibleResult);

        const errEl = document.querySelector('.cnt-error, .pop-error, .prt-error');
        const bodyTxt = String(document.body?.innerText || '').toLowerCase();
        const hasNetworkError = Boolean(
          (errEl && (errEl as HTMLElement).offsetParent !== null) ||
          /network error|communication error|connection lost|通信エラー|エラーが発生/.test(bodyTxt)
        );

        return {
          isCombat,
          hash,
          raidId,
          questId,
          bossName,
          turn,
          wave,
          isDead,
          hasNetworkError,
        };
      });
    } catch {
      return {
        isCombat: false,
        hash: '',
        raidId: null,
        questId: null,
        bossName: null,
        turn: 0,
        wave: 1,
        isDead: false,
        hasNetworkError: false,
      };
    }
  }

  public async dismissNetworkErrorAndReload(page: Page): Promise<boolean> {
    try {
      const clicked = await page.evaluate(() => {
        const okBtn = document.querySelector('.pop-error .btn-usual-ok, .cnt-error .btn-usual-ok, .btn-usual-ok') as HTMLElement | null;
        if (okBtn && okBtn.offsetParent !== null) {
          okBtn.click();
          return true;
        }
        return false;
      }).catch(() => false);

      if (!clicked) {
        await Promise.race([
          page.waitForNavigation({ waitUntil: 'domcontentloaded', timeout: 8000 }).catch(() => null),
          page.evaluate(() => window.location.reload()).catch(() => null),
        ]);
      } else {
        await new Promise(r => setTimeout(r, 1200));
      }
      return true;
    } catch {
      return false;
    }
  }

  public static computeResumeStepIndex(
    template: WorkflowTemplate,
    checkpoint: BattleCheckpointRecord | null,
    liveTurn: number
  ): number {
    const steps = Array.isArray(template.steps) ? template.steps : [];
    if (steps.length === 0) return 0;

    if (!checkpoint) {
      if (liveTurn > 1) {
        const autoIdx = steps.findIndex(s => CONTINUOUS_ACTIONS.has(String(s.code || s.action || '')));
        if (autoIdx >= 0) return autoIdx;
      }
      return 0;
    }

    let baseIdx =
      checkpoint.lastCompletedStepIndex >= checkpoint.activeStepIndex
        ? checkpoint.lastCompletedStepIndex + 1
        : Math.max(0, checkpoint.activeStepIndex);

    if (liveTurn > Math.max(1, checkpoint.currentTurn)) {
      const continuousAfter = steps.findIndex(
        (s, idx) => idx >= baseIdx && CONTINUOUS_ACTIONS.has(String(s.code || s.action || ''))
      );
      if (continuousAfter >= 0) {
        baseIdx = continuousAfter;
      } else if (baseIdx + 1 < steps.length) {
        baseIdx = baseIdx + 1;
      }
    }

    return Math.max(0, Math.min(steps.length - 1, baseIdx));
  }

  public static evaluateResumeMatch(params: {
    checkpoint: BattleCheckpointRecord | null;
    recentLogPreset: { templateName: string; timestamp: number } | null;
    liveBattle: LiveBattleSnapshot;
    template: WorkflowTemplate;
    templateId: string;
  }): BattleResumeDecision {
    const { checkpoint, recentLogPreset, liveBattle, template, templateId } = params;
    const now = Date.now();
    const expectedQuestId = String(
      template.questId ||
      template.targetRaidQuestId ||
      BattleCheckpointService.extractQuestIdFromUrl(template.questUrl) ||
      ''
    );

    if (checkpoint && checkpoint.status === 'IN_BATTLE' && now - checkpoint.updatedAt < 12 * 3600_000) {
      const sameTemplate =
        checkpoint.templateId === templateId ||
        checkpoint.templateName === template.name ||
        Boolean(checkpoint.questUrl && template.questUrl && checkpoint.questUrl === template.questUrl);

      const sameBattleIdentity =
        (checkpoint.raidId && liveBattle.raidId && checkpoint.raidId === liveBattle.raidId) ||
        (checkpoint.questId && liveBattle.questId && checkpoint.questId === liveBattle.questId) ||
        (checkpoint.bossName &&
          liveBattle.bossName &&
          checkpoint.bossName.toLowerCase() === liveBattle.bossName.toLowerCase()) ||
        (!checkpoint.raidId && !checkpoint.bossName);

      if (sameTemplate && sameBattleIdentity) {
        const startStepIndex = BattleCheckpointService.computeResumeStepIndex(template, checkpoint, liveBattle.turn);
        return {
          canResume: true,
          startStepIndex,
          mismatch: false,
          reason: `Cocok dengan checkpoint terakhir (Turn ${liveBattle.turn || checkpoint.currentTurn}, Step ${startStepIndex + 1}/${template.steps.length})`,
        };
      }

      if (!sameTemplate && sameBattleIdentity) {
        return {
          canResume: false,
          startStepIndex: 0,
          mismatch: true,
          reason: `Battle aktif berasal dari preset "${checkpoint.templateName}", berbeda dengan preset "${template.name}"`,
        };
      }
    }

    if (liveBattle.questId && expectedQuestId) {
      if (liveBattle.questId === expectedQuestId) {
        const startStepIndex = BattleCheckpointService.computeResumeStepIndex(template, null, liveBattle.turn);
        return {
          canResume: true,
          startStepIndex,
          mismatch: false,
          reason: `Quest ID battle (${liveBattle.questId}) cocok dengan preset aktif`,
        };
      }
      return {
        canResume: false,
        startStepIndex: 0,
        mismatch: true,
        reason: `Quest ID battle (${liveBattle.questId}) tidak cocok dengan preset "${template.name}" (${expectedQuestId})`,
      };
    }

    if (template.targetEnemy && liveBattle.bossName) {
      if (liveBattle.bossName.toLowerCase().includes(template.targetEnemy.toLowerCase())) {
        const startStepIndex = BattleCheckpointService.computeResumeStepIndex(template, null, liveBattle.turn);
        return {
          canResume: true,
          startStepIndex,
          mismatch: false,
          reason: `Boss aktif (${liveBattle.bossName}) cocok dengan target preset`,
        };
      }
      return {
        canResume: false,
        startStepIndex: 0,
        mismatch: true,
        reason: `Boss aktif (${liveBattle.bossName}) tidak cocok dengan target "${template.targetEnemy}"`,
      };
    }

    if (recentLogPreset && now - recentLogPreset.timestamp < 12 * 3600_000) {
      if (recentLogPreset.templateName === template.name) {
        const startStepIndex = BattleCheckpointService.computeResumeStepIndex(template, null, liveBattle.turn);
        return {
          canResume: true,
          startStepIndex,
          mismatch: false,
          reason: `Log terakhir menunjukkan preset yang sama (${template.name})`,
        };
      }
      return {
        canResume: false,
        startStepIndex: 0,
        mismatch: true,
        reason: `Log terakhir memakai preset "${recentLogPreset.templateName}", berbeda dengan preset "${template.name}"`,
      };
    }

    if (liveBattle.turn <= 1 && liveBattle.wave === 1) {
      return {
        canResume: true,
        startStepIndex: 0,
        mismatch: false,
        reason: 'Battle baru dimulai di Turn 1 Wave 1',
      };
    }

    return {
      canResume: false,
      startStepIndex: 0,
      mismatch: true,
      reason: 'Tidak dapat memastikan kecocokan battle aktif dengan preset saat ini',
    };
  }
}
