// src/engines/universal/combat-execution.service.ts
// Peta file:
// - handleRepeat s/d handleTargetEnemy: kontrol loop repeat, exit condition, wait turn, wait wave
// - useBattlePotion, sendBattleStartRaidSticker, handleHeal: potion, stiker raid awal, heal & backup
// - handleSkill: eksekusi skill manual, modal target/pilihan, dan short-circuit saat boss mati di server
// - handleSummon: eksekusi summon manual, tracking Triple Zero, dan short-circuit animasi boss mati
// - handleAuto, handleGuard, handleSmartFullAuto: kontrol Auto/Guard dan loop Smart Full Auto
// - executeTacticalReadySkills: prioritas skill taktis Smart Full Auto (Ulfhedinn, Vikala, Battleheart, Hype)
// - inspectTripleZeroState & executeBeelzebubSummonIfAvailable: inspeksi wing Triple Zero dan omen musuh
// - handleTapReady, handleQuickCall, handleAttack, handleReload, handleClick: eksekusi burst & reload cepat
// - ensureMinimumHonors & ensureBattleConcluded: target honors minimum dan penutup battle + reload sinkronisasi
import { Page } from 'puppeteer-core';
import { UniversalContext } from './types.js';
import { CombatResolutionService } from './combat-resolution.service.js';
import { StepExecutionMonitorService } from './step-execution-monitor.service.js';
import {
  isTripleZeroIdentity,
  resolveTripleZeroNextWing,
  evaluateTripleZeroDecision,
  extractTripleZeroWingStacks,
  DEFAULT_TRIPLE_ZERO_BLACK_WING_MIN_BUFFS,
  TripleZeroWing,
} from './triple-zero.service.js';
import { BossIntelService } from './boss-intel.service.js';
import { StatusCatalogService } from './status-catalog.service.js';
import {
  detectVikalaSkill2Form,
  extractUtopiaRemainingTurns,
  evaluateVikalaSkill2Decision,
} from './vikala-field.service.js';
import {
  parseChargeBarCost,
  detectSelfSkillSeal,
  isTacticalSkillReady,
  sortTacticalSkills,
  selectTacticalSkillsForPass,
  isCharacterLockedByUlfhedinn,
  checkSkillConditionRequirement,
} from './tactical-skill.service.js';
import { waitForUserInterventionCooldown } from './user-intervention.service.js';
import {
  resolveRaidStickerConfig,
  selectRaidStickerCandidate,
  RaidStickerCandidate,
} from './raid-sticker.service.js';
import { WorkflowStep, isSoloWorkflowTemplate } from '../../types/workflow.types.js';
import { config, getAnimationSpeedupSettings } from '../../config.js';
import {
  humanizedClick,
  emitClickTelemetry,
  humanReactionDelay,
  randomDelay,
  logNormalDelay,
  sampleGaussian,
  sampleTargetCoordinate,
  sampleHumanDelayMs,
  sampleHumanSpamCadence,
  recordMotorAction,
  moveMouseSmoothly,
  getSpeedProfile
} from '../../human-motor.js';

export interface SummonTrayGeometryInput {
  hasSummonOnClass: boolean;
  slot1Left: number;
  slot1Width: number;
  slot2Left: number;
  slot2Width: number;
  targetSlot: number;
  targetLeft?: number;
  targetWidth?: number;
}

/**
 * Verifies from bounding boxes whether the GBF summon tray finished fanning out for targetSlot.
 */
export function isSummonCardFannedOut(input: SummonTrayGeometryInput): boolean {
  const hasBaseSpread =
    input.slot1Width > 0 &&
    input.slot2Width > 0 &&
    input.slot2Left - input.slot1Left >= 35;
  const trayOpen = hasBaseSpread || (input.hasSummonOnClass && input.slot2Width <= 0);
  if (!trayOpen) return false;
  if (input.targetSlot <= 1) return true;
  if (input.targetWidth !== undefined && input.targetLeft !== undefined) {
    if (input.targetWidth <= 0) return false;
    if (input.slot1Width > 0 && input.targetLeft - input.slot1Left < 35) return false;
  }
  return true;
}

export interface CombatExecutionDependencies {
  combatResolution: CombatResolutionService;
  stepMonitor?: StepExecutionMonitorService;
  executeSingleStep?: (step: WorkflowStep, stepNum: number, runNumber: number) => Promise<boolean>;
  isManualWorkflow?: () => boolean;
  observeBossTurnPayload?: (payload: any, kind: 'attack' | 'ability' | 'summon') => void;
}

export class CombatExecutionService {
  public readonly stepMonitor: StepExecutionMonitorService;

  constructor(
    private ctx: UniversalContext,
    private deps: CombatExecutionDependencies
  ) {
    this.stepMonitor = deps.stepMonitor || new StepExecutionMonitorService(ctx);
  }

  public get page(): Page {
    return this.ctx.page;
  }

  public isManualWorkflow(): boolean {
    if (this.deps.isManualWorkflow) return this.deps.isManualWorkflow();
    const mode = this.ctx.template.mode as string | undefined;
    if (mode === 'auto' || mode === 'smart_auto') return false;

    const hasAuto = this.ctx.template.steps?.some(s =>
      s.code === 'auto' || s.action === 'auto' ||
      s.code === 'smart_full_auto' || s.action === 'smart_full_auto' ||
      s.code === 'tap_ready' || s.action === 'tap_ready'
    );
    if (hasAuto) return false;

    const hasManualSteps = this.ctx.template.steps?.some(s =>
      s.code === 'skill' || s.action === 'skill' ||
      s.code === 'attack' || s.action === 'attack' ||
      s.code === 'summon' || s.action === 'summon' ||
      s.code === 'quick_call' || s.action === 'quick_call' ||
      s.code === 'wait_element' || s.action === 'wait_element'
    );
    if (hasManualSteps) return true;

    if (mode === 'single' || mode === 'multi' || mode === 'routine' || mode === 'combat' || mode === 'manual') return true;
    if (mode === 'assist') return false;

    return this.ctx.template.isSolo === true;
  }

  // Bagian ini mengatur kontrol alur repeat, kondisi keluar dini (exit_if_*), dan menunggu turn atau wave baru.
  /**
   * Executes a repeat block of subSteps.
   */
  public async handleRepeat(step: WorkflowStep, runNumber: number): Promise<boolean> {
    if (!step.subSteps || step.subSteps.length === 0) return true;
    const count = step.repeatCount || 1;

    for (let r = 0; r < count; r++) {
      if (this.ctx.state.stopRequested) return false;
      if (this.ctx.template.stopOnCaptcha !== false) await this.ctx.sentinel.assertSafe();

      if (await this.deps.combatResolution.isBattleEnded()) {
        await this.deps.combatResolution.syncCurrentHonors();
        console.log(`[Run ${runNumber}] Battle concluded during repeat block loop ${r + 1}/${count}. Final Honors: ${this.ctx.state.currentScore.toLocaleString()} pt.`);
        return true;
      }

      if (this.isSoloQuest()) {
        const enemy = await this.deps.combatResolution.getAndLogEnemyHp();
        if (enemy?.isDefeated || enemy?.currentHp === 0 || (await this.deps.combatResolution.isBattleEnded())) {
          console.log(`[Run ${runNumber}] 🏁 Solo Boss Defeated during repeat loop. Exiting repeat block early.`);
          return true;
        }
      }

      // Check targetScore honorGuard before starting iteration
      if (this.ctx.template.honorGuard !== false && this.ctx.template.targetScore && this.ctx.state.currentScore >= this.ctx.template.targetScore) {
        console.log(`[Run ${runNumber}] Target score already reached (${this.ctx.state.currentScore.toLocaleString()} >= ${this.ctx.template.targetScore.toLocaleString()} pt). Exiting repeat block.`);
        return true;
      }

      console.log(`[Run ${runNumber}] Repeat loop ${r + 1}/${count}...`);

      for (let s = 0; s < step.subSteps.length; s++) {
        const sub = step.subSteps[s];
        if (this.ctx.state.stopRequested) return false;

        const subAction = sub.code || sub.action;

        // Honor exit_if_score directly within repeat loop to break out of repeat block immediately
        if (subAction === 'exit_if_score') {
          if (this.isSoloQuest()) {
            const enemy = await this.deps.combatResolution.getAndLogEnemyHp();
            if (enemy?.isDefeated || enemy?.currentHp === 0 || (await this.deps.combatResolution.isBattleEnded())) {
              console.log(`[Run ${runNumber}] 🏁 Solo Boss Defeated (evaluated at exit_if_score). Exiting repeat block early.`);
              return true;
            }
            continue;
          }
          await this.deps.combatResolution.syncCurrentHonors();
          const threshold = sub.targetScore || this.ctx.template.targetScore || 1480000;
          if (this.ctx.state.currentScore >= threshold) {
            console.log(`[Run ${runNumber}] Honor threshold met (${this.ctx.state.currentScore.toLocaleString()} >= ${threshold.toLocaleString()} pt). Exiting combat pipeline early.`);
            (this.ctx.state as any).targetScoreMet = true;
            return true;
          }
          continue;
        }

        if (subAction === 'exit_if_dead') {
          const isDead = await this.handleExitIfDead();
          if (isDead) return true;
          continue;
        }

        if (subAction === 'exit_if_hp') {
          const isBelow = await this.handleExitIfHp(sub);
          if (isBelow) return true;
          continue;
        }

        // Suppress attacks if targetScore has already been met
        if ((subAction === 'attack' || subAction === 'tap_ready') &&
            this.ctx.template.honorGuard !== false &&
            this.ctx.template.targetScore &&
            this.ctx.state.currentScore >= this.ctx.template.targetScore) {
          console.log(`[Run ${runNumber}] Target score already satisfied (${this.ctx.state.currentScore.toLocaleString()} >= ${this.ctx.template.targetScore.toLocaleString()} pt). Suppressing attack in repeat block.`);
          return true;
        }

        let ok = false;
        if (this.deps.executeSingleStep) {
          ok = await this.deps.executeSingleStep(sub, s + 1, runNumber);
        } else {
          ok = await this.executeFallbackSubStep(sub);
        }

        if (!ok && !sub.optional) {
          if (await this.deps.combatResolution.isBattleEnded()) {
            await this.deps.combatResolution.syncCurrentHonors();
            return true;
          }
          console.warn(`[Run ${runNumber}] Sub-step ${s + 1} (${sub.code}) failed inside repeat.`);
          return false;
        }
      }
    }

    return true;
  }

  public isSoloQuest(): boolean {
    return isSoloWorkflowTemplate(this.ctx?.template);
  }

  private async executeFallbackSubStep(step: WorkflowStep): Promise<boolean> {
    const code = step.code || step.action;
    switch (code) {
      case 'attack': return await this.handleAttack(step);
      case 'reload': case 'f5': return await this.handleReload(step);
      case 'tap_ready': return await this.handleTapReady(step);
      case 'skill': return await this.handleSkill(step);
      case 'summon': return await this.handleSummon(step);
      case 'quick_call': return await this.handleQuickCall(step);
      case 'log_enemy_hp':
        await this.deps.combatResolution.getAndLogEnemyHp(step.name || 'Manual Log');
        return true;
      case 'exit_if_dead':
        return await this.handleExitIfDead();
      case 'exit_if_hp':
        return await this.handleExitIfHp(step);
      case 'wait':
        await new Promise(r => setTimeout(r, step.ms || 500));
        return true;
      case 'wait_random':
      case 'wait_randomize':
        {
          const min = step.minMs || 500;
          const max = step.maxMs || 1500;
          const delay = Math.floor(Math.random() * (max - min + 1)) + min;
          console.log(`[Combat] ⏳ Random delay: ${delay}ms`);
          await new Promise(r => setTimeout(r, delay));
          return true;
        }
      case 'wait_element':
        if (step.target) {
          await this.page.waitForSelector(step.target, { visible: true, timeout: step.timeoutMs || 5000 }).catch(() => null);
        }
        return true;
      case 'wait_network':
        if (step.waitForNetwork) {
          await this.deps.combatResolution.waitForNetworkResponse(step.waitForNetwork, step.timeoutMs || 5000);
        }
        return true;
      case 'wait_wave':
      case 'wait_for_wave':
        return await this.handleWaitWave(step);
      default: return true;
    }
  }

  /**
   * Evaluates early exit condition based on current honors (or boss remaining HP in solo quests).
   */
  public async handleExitIfScore(step: WorkflowStep): Promise<boolean> {
    if (this.isSoloQuest()) {
      const enemy = await this.deps.combatResolution.getAndLogEnemyHp();
      if (enemy?.isDefeated || enemy?.currentHp === 0 || (await this.deps.combatResolution.isBattleEnded())) {
        console.log(`[Combat:Solo] Boss defeated. Exiting combat early.`);
        return true;
      }
      return true;
    }
    await this.deps.combatResolution.syncCurrentHonors();
    const threshold = step.targetScore || this.ctx.template.targetScore || 1480000;
    if (this.ctx.state.currentScore >= threshold) {
      console.log(`[Combat] Honor threshold met (${this.ctx.state.currentScore.toLocaleString()} >= ${threshold.toLocaleString()} pt). Exiting combat.`);
      return true;
    }
    return true;
  }

  public async handleExitIfDead(): Promise<boolean> {
    const enemy = await this.deps.combatResolution.getAndLogEnemyHp();
    const isDead = enemy?.isDefeated || enemy?.currentHp === 0 || (await this.deps.combatResolution.isBattleEnded());
    if (isDead) {
      console.log('[Combat:Enemy] 🏁 Enemy defeated. Exiting combat early.');
    }
    return isDead;
  }

  public async handleExitIfHp(step: WorkflowStep): Promise<boolean> {
    const enemy = await this.deps.combatResolution.getAndLogEnemyHp();
    const threshold = step.targetHpPct ?? step.targetHp ?? 0;
    const isBelow = !!enemy && (enemy.isDefeated || enemy.hpPct <= threshold);
    if (isBelow) {
      console.log(`[Combat:Enemy] 🎯 Enemy HP threshold met (${enemy?.hpPct.toFixed(1)}% <= ${threshold}%). Exiting combat early.`);
    }
    return isBelow;
  }

  /**
   * Waits until the combat turn counter reaches targetTurn.
   */
  public async handleWaitTurn(step: WorkflowStep): Promise<boolean> {
    const targetTurn = step.condition?.value || 2;
    const start = Date.now();
    while (Date.now() - start < (step.timeoutMs || 10000)) {
      if (this.ctx.state.stopRequested) return false;
      if (await this.deps.combatResolution.isBattleEnded()) return true;
      if (this.ctx.state.currentTurn >= targetTurn) return true;
      await new Promise(r => setTimeout(r, 200));
    }
    return false;
  }

  /**
   * Waits for a specific wave (e.g. Wave 2) to mount, clears any TAP READY overlays,
   * and verifies that all frontline characters are visible and fully loaded.
   */
  public async handleWaitWave(step: WorkflowStep): Promise<boolean> {
    const targetWave = step.wave || step.waitForWave || (step.condition?.value ? Number(step.condition.value) : 2);
    const timeoutMs = step.timeoutMs || 10000;
    console.log(`[Combat] 🌊 Waiting for Wave ${targetWave} (screen ${targetWave}/${targetWave}) & all characters to full load...`);

    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
      if (this.ctx.state.stopRequested) return false;

      // Check if battle concluded (e.g. boss defeated)
      const isDefeated = await this.page.evaluate(() => {
        const stage = (window as any).stage;
        return stage?.gGameStatus?.win || stage?.pJsnData?.is_clear || !!document.querySelector('.pop-raid-result, .prt-result-head');
      }).catch(() => false);
      if (isDefeated) return true;

      // Dismiss any "TAP READY" or ready overlay, and re-trigger footer back if waiting for wave transition
      await this.page.evaluate((elapsed: number) => {
        const readyEl = document.querySelector('.prt-ready, .cnt-ready, .prt-popup-ready, #ready, .prt-start, .btn-attack-ready, .prt-canvas-mask') as HTMLElement;
        if (readyEl && readyEl.offsetParent !== null) {
          const $ = (window as any).$ || (window as any).Zepto;
          if ($) {
            $(readyEl).trigger('touchstart');
            $(readyEl).trigger('touchend');
            $(readyEl).trigger('tap');
            $(readyEl).trigger('click');
          }
          readyEl.click();
        }

        // Re-dispatch footer back if client was locked during initial attempt
        if (elapsed > 1200 && elapsed % 1200 < 150) {
          const footerBack = document.querySelector('.btn-treasure-footer-back, .btn-footer-back') as HTMLElement;
          if (footerBack) {
            const $ = (window as any).$ || (window as any).Zepto;
            if ($) {
              $(footerBack).trigger('touchstart');
              $(footerBack).trigger('touchend');
              $(footerBack).trigger('tap');
            }
            footerBack.dispatchEvent(new CustomEvent('tap', { bubbles: true, cancelable: true }));
            footerBack.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, view: window }));
            if (typeof footerBack.click === 'function') footerBack.click();
          }
        }
      }, Date.now() - start).catch(() => null);

      const animCfg = getAnimationSpeedupSettings();
      const waveState = await this.page.evaluate((tgt: number, unlockLocks: boolean) => {
        const stage = (window as any).stage;
        const gStatus = stage?.gGameStatus;
        const pJsn = stage?.pJsnData;

        // 1. Wave counter from game state
        let currentWave = 1;
        if (pJsn?.battle) {
          if (typeof pJsn.battle === 'object') {
            currentWave = Number(pJsn.battle.count ?? pJsn.battle.current ?? 1);
          } else {
            currentWave = Number(pJsn.battle);
          }
        } else if (gStatus?.battle) {
          if (typeof gStatus.battle === 'object') {
            currentWave = Number(gStatus.battle.count ?? gStatus.battle.current ?? 1);
          } else {
            currentWave = Number(gStatus.battle);
          }
        } else if (gStatus?.wave) {
          currentWave = Number(gStatus.wave);
        }

        // 2. Wave counter from DOM
        let domWave = 0;
        const battleNumEl = document.querySelector('.prt-battle-num, .prt-turn-info .prt-battle-num');
        if (battleNumEl) {
          const m = (battleNumEl.textContent || '').match(/(\d+)\s*\/\s*(\d+)/);
          if (m) domWave = parseInt(m[1], 10);
        }

        // 3. Screen text fallback for "2/2" or "2 / 2"
        let screenWave = 0;
        const bodyText = document.body ? (document.body.innerText || '') : '';
        if (/(?:wave|battle)?\s*2\s*\/\s*2/i.test(bodyText)) {
          screenWave = 2;
        }

        const effectiveWave = Math.max(currentWave, domWave, screenWave);

        // Check frontline character button visibility (all 4 characters 0 to 3)
        // Must select the character buttons (.lis-character0..3), NOT ability drawers (.prt-command-chara)
        const charElements = [0, 1, 2, 3].map(idx => {
          const el = document.querySelector(
            `.lis-character${idx}.btn-command-character, ` +
            `.lis-character${idx}, ` +
            `[pos="${idx}"].btn-command-character`
          ) as HTMLElement;
          return !!(el && el.offsetParent !== null && !el.classList.contains('invisible'));
        });
        const allCharsVisible = charElements.filter(Boolean).length >= 4;

        // Character 4 (Threo / Sarasa) specifically
        const char4El = document.querySelector(
          `.lis-character3.btn-command-character, ` +
          `.lis-character3, ` +
          `[pos="3"].btn-command-character`
        ) as HTMLElement;
        const char4Ready = !!(char4El && char4El.offsetParent !== null && !char4El.classList.contains('invisible'));

        if (!unlockLocks) {
          // Preserve native GBF lock state unless lock unlock is explicitly enabled
        } else if (effectiveWave >= tgt && char4Ready && gStatus) {
          gStatus.lock = false;
          gStatus.btn_lock = false;
          gStatus.animation = false;
        }

        const isLocked = gStatus ? (Boolean(gStatus.lock) || Boolean(gStatus.animation)) : false;
        const hasAttackBtn = !!document.querySelector('.btn-attack-start.display-on, .btn-attack-start');

        return {
          currentWave: effectiveWave,
          allCharsVisible,
          char4Ready,
          isLocked,
          hasAttackBtn,
          ready: effectiveWave >= tgt && (char4Ready || allCharsVisible)
        };
      }, targetWave, animCfg.unlockLocks).catch(() => ({ currentWave: 1, allCharsVisible: false, char4Ready: false, isLocked: true, hasAttackBtn: false, ready: false }));

      if (waveState.ready) {
        console.log(`[Combat] 🌊 Wave ${waveState.currentWave} active and character 4 / frontline fully loaded.`);
        await new Promise(r => setTimeout(r, 200));
        return true;
      }

      await new Promise(r => setTimeout(r, 100));
    }

    console.warn(`[Combat] ⚠️ Timed out waiting for Wave ${targetWave} after ${timeoutMs}ms.`);
    return false;
  }

  // Bagian ini mengatur pemilihan target musuh, penggunaan potion battle, dan tombol heal/backup.
  /**
   * Selects an enemy target index (1, 2, or 3).
   */
  public async handleTargetEnemy(step: WorkflowStep): Promise<boolean> {
    const enemyIdx = step.enemyIndex || 1;
    const selector = `.lis-enemy[pos="${enemyIdx - 1}"], .btn-enemy-${enemyIdx}, .prt-targeting[pos="${enemyIdx - 1}"]`;

    const enemyEl = await this.page.waitForSelector(selector, { visible: true, timeout: 3000 }).catch(() => null);
    if (enemyEl) {
      await humanizedClick(this.page, enemyEl);
      await logNormalDelay(150, 0.1);
      return true;
    }
    return false;
  }

  /**
   * Executes a temporary battle potion (Green targeting a specific frontline character, Blue All-Party, or Elixir).
   * Returns 'USED', 'OUT_OF_STOCK', or 'FAILED'.
   */
  private async useBattlePotion(
    pType: 'green' | 'blue' | 'elixir',
    targetCharPos?: number
  ): Promise<'USED' | 'OUT_OF_STOCK' | 'FAILED'> {
    await this.deps.combatResolution.dismissCombatDrawersAndPopups();

    const closePotionPopup = async () => {
      await this.page.evaluate(() => {
        const isVis = (el: HTMLElement | null) =>
          Boolean(el && window.getComputedStyle(el).display !== 'none' && el.getBoundingClientRect().height > 0);
        const cancels = Array.from(
          document.querySelectorAll('.pop-temporary-item .btn-usual-cancel, .pop-temporary-item .btn-usual-close, .pop-select-member .btn-usual-cancel, .pop-usual.pop-show .btn-usual-cancel, .pop-usual.pop-show .btn-usual-close')
        ) as HTMLElement[];
        for (const c of cancels) {
          if (isVis(c)) {
            const $ = (window as any).$ || (window as any).Zepto;
            if ($) $(c).trigger('tap');
            else c.click();
          }
        }
      }).catch(() => null);
    };

    const tempTrayBtn = await this.page.$('.btn-temporary, .btn-item').catch(() => null);
    if (!tempTrayBtn) return 'FAILED';

    const openedTray = await tempTrayBtn.evaluate((el: any) => {
      const isVis = (n: HTMLElement | null) =>
        Boolean(n && window.getComputedStyle(n).display !== 'none' && n.getBoundingClientRect().height > 0);
      const pop = document.querySelector('.pop-temporary-item, .pop-usual.pop-show .lis-item') as HTMLElement | null;
      if (isVis(pop)) return true;
      const $ = (window as any).$ || (window as any).Zepto;
      if ($) $(el).trigger('tap');
      else if (typeof el.click === 'function') el.click();
      return true;
    }).catch(() => false);

    if (!openedTray) return 'FAILED';
    await humanReactionDelay(180, 0.12);

    // Wait briefly for the temporary item list to become visible (position: fixed safe)
    await this.page.waitForFunction(() => {
      const items = Array.from(document.querySelectorAll('.lis-item, .btn-temporary-small, .btn-temporary-large, .btn-item-small, .btn-item-all')) as HTMLElement[];
      return items.some(el => window.getComputedStyle(el).display !== 'none' && el.getBoundingClientRect().height > 0);
    }, { timeout: 1500 }).catch(() => null);

    const itemSelector = pType === 'green'
      ? '.lis-item.item-small, .lis-item[item-id="1"], .btn-temporary-small, .btn-item-small'
      : pType === 'blue'
      ? '.lis-item.item-large, .lis-item[item-id="2"], .btn-temporary-large, .btn-item-all'
      : '.lis-item[item-id="3"], .btn-item-elixir';

    const netPromise = this.deps.combatResolution.waitForNetworkResponse('temporary_item_result.json', 2500);

    const clickPotionRes = await this.page.evaluate((sel: string) => {
      const isVis = (el: HTMLElement | null) =>
        Boolean(el && window.getComputedStyle(el).display !== 'none' && el.getBoundingClientRect().height > 0);
      const candidates = Array.from(document.querySelectorAll(sel)) as HTMLElement[];
      const btn = candidates.find(el => isVis(el)) || null;
      if (!btn) return { status: 'OUT_OF_STOCK' as const, rect: null as any };

      const cls = String(btn.className || '');
      const numAttr = btn.getAttribute('num') ?? btn.getAttribute('data-num');
      const numEl = btn.querySelector('.txt-having-num, .num, .prt-item-num') as HTMLElement | null;
      const numText = numEl ? (numEl.textContent || '').replace(/[^\d]/g, '') : '';
      const parsedCount = numAttr !== null ? Number(numAttr) : (numText !== '' ? Number(numText) : 1);
      if (
        cls.includes('disable') ||
        cls.includes('unavailable') ||
        cls.includes('empty') ||
        (Number.isFinite(parsedCount) && parsedCount <= 0)
      ) {
        return { status: 'OUT_OF_STOCK' as const, rect: null as any };
      }

      let rect: { x: number; y: number; ox: number; vw: number; vh: number } | null = null;
      const r = btn.getBoundingClientRect();
      if (r && r.width > 0 && r.height > 0) {
        const cx = r.left + r.width / 2;
        const cy = r.top + r.height / 2;
        const root = document.querySelector('#wrapper, .contents, .cnt-raid') as HTMLElement | null;
        const gr = root && typeof root.getBoundingClientRect === 'function' ? root.getBoundingClientRect() : null;
        const useRoot = Boolean(gr && gr.width >= 240 && cx >= gr.left - 8 && cx <= gr.right + 8);
        rect = {
          x: cx,
          y: cy,
          ox: useRoot ? Math.max(0, gr!.left) : 0,
          vw: useRoot ? Math.min(gr!.width, window.innerWidth || gr!.width) : (window.innerWidth || 600),
          vh: window.innerHeight || 960,
        };
      }

      const $ = (window as any).$ || (window as any).Zepto;
      if ($) $(btn).trigger('tap');
      else if (typeof btn.click === 'function') btn.click();
      return { status: 'CLICKED' as const, rect };
    }, itemSelector).catch(() => ({ status: 'FAILED' as const, rect: null as any }));

    if (clickPotionRes.status === 'OUT_OF_STOCK') {
      await closePotionPopup();
      await this.deps.combatResolution.dismissCombatDrawersAndPopups();
      return 'OUT_OF_STOCK';
    }
    if (clickPotionRes.status !== 'CLICKED') {
      await closePotionPopup();
      await this.deps.combatResolution.dismissCombatDrawersAndPopups();
      return 'FAILED';
    }

    if (clickPotionRes.rect) {
      emitClickTelemetry({
        m: 'dom',
        x: Number(clickPotionRes.rect.x.toFixed(1)),
        y: Number(clickPotionRes.rect.y.toFixed(1)),
        ox: Number(clickPotionRes.rect.ox.toFixed(1)),
        oy: 0,
        vw: Math.round(clickPotionRes.rect.vw),
        vh: Math.round(clickPotionRes.rect.vh),
      });
    }

    await humanReactionDelay(160, 0.12);

    // Helper to locate and select target ally (pos 0..3) and confirm OK popup
    const selectGreenTarget = async (preferMouseClick: boolean) => {
      const pos = typeof targetCharPos === 'number' && targetCharPos >= 0 && targetCharPos <= 3 ? targetCharPos : 0;
      const targetRect = await this.page.evaluate((charPos: number, useDomClick: boolean) => {
        const isVis = (el: HTMLElement | null) =>
          Boolean(el && window.getComputedStyle(el).display !== 'none' && el.getBoundingClientRect().height > 0);
        const popups = Array.from(
          document.querySelectorAll('.pop-select-member, .pop-temporary-item, .pop-usual.pop-show, #pop .pop-usual, .prt-popup-body')
        ) as HTMLElement[];
        const targetSelectors = [
          `.lis-character${charPos}`,
          `.lis-character[pos="${charPos}"]`,
          `.btn-select-character[pos="${charPos}"]`,
          `.btn-command-character[pos="${charPos}"]`,
          `.btn-character[pos="${charPos}"]`,
          `.prt-member [pos="${charPos}"]`,
          `[data-character-pos="${charPos}"]`,
        ].join(', ');
        const triggerEl = (el: HTMLElement) => {
          const rect = el.getBoundingClientRect();
          if (useDomClick) {
            const $ = (window as any).$ || (window as any).Zepto;
            if ($) $(el).trigger('tap');
            else el.click();
          }
          return { found: true, cx: rect.left + rect.width / 2, cy: rect.top + rect.height / 2 };
        };

        for (const pop of popups) {
          if (!isVis(pop)) continue;
          const targetEl = pop.querySelector(targetSelectors) as HTMLElement | null;
          if (targetEl && isVis(targetEl)) return triggerEl(targetEl);
          const listChars = Array.from(
            pop.querySelectorAll('.lis-character, .btn-select-character, .btn-command-character, .btn-character, .prt-member > *')
          ) as HTMLElement[];
          const visChars = listChars.filter(el => isVis(el));
          if (visChars[charPos]) return triggerEl(visChars[charPos]);
        }

        // Fallback if GBF transitioned target selection onto main party portraits
        const hudSelectors = [
          `.prt-party-chara .lis-character${charPos}`,
          `.prt-command-top .btn-command-character[pos="${charPos}"]`,
          `.btn-command-character.target-able[pos="${charPos}"]`,
          `.lis-character${charPos}.target-able`,
        ].join(', ');
        const hudTarget = Array.from(document.querySelectorAll(hudSelectors)).find(el => isVis(el as HTMLElement)) as HTMLElement | undefined;
        if (hudTarget) return triggerEl(hudTarget);

        return { found: false, cx: 0, cy: 0 };
      }, pos, !preferMouseClick).catch(() => ({ found: false, cx: 0, cy: 0 }));

      if (targetRect.found && preferMouseClick && targetRect.cx > 0 && targetRect.cy > 0) {
        await this.page.mouse.click(targetRect.cx, targetRect.cy).catch(() => {});
      }
      return targetRect.found;
    };

    const clickPotionConfirmOk = async () => {
      await this.page.evaluate(() => {
        const isVis = (el: HTMLElement | null) =>
          Boolean(el && window.getComputedStyle(el).display !== 'none' && el.getBoundingClientRect().height > 0);
        const okSelectors = [
          '.btn-usual-ok.btn-item-use',
          '.btn-usual-ok.se-use',
          '.pop-temporary-item .btn-usual-ok',
          '.pop-select-member .btn-usual-ok',
          '.pop-usual.pop-show .btn-usual-ok',
          '#pop .btn-usual-ok',
        ].join(', ');
        const candidates = Array.from(document.querySelectorAll(okSelectors)) as HTMLElement[];
        const okBtn = candidates.find(el => isVis(el)) || null;
        if (okBtn) {
          const $ = (window as any).$ || (window as any).Zepto;
          if ($) $(okBtn).trigger('tap');
          else okBtn.click();
          return true;
        }
        return false;
      }).catch(() => false);
    };

    // For Green Potion: select the target frontline character (pos 0..3) inside the member selection modal
    if (pType === 'green') {
      let targeted = await selectGreenTarget(false);
      if (!targeted) {
        await humanReactionDelay(180, 0.12);
        targeted = await selectGreenTarget(false);
      }
      await humanReactionDelay(140, 0.12);
    }

    // Confirm OK button if Item Use Confirmation popup is visible
    await clickPotionConfirmOk();

    let netOk = await netPromise;
    if (!netOk) {
      const retryNetPromise = this.deps.combatResolution.waitForNetworkResponse('temporary_item_result.json', 2500);
      if (pType === 'green') {
        await selectGreenTarget(true);
        await humanReactionDelay(150, 0.12);
      }
      await clickPotionConfirmOk();
      netOk = await retryNetPromise;
    }

    await logNormalDelay(220, 0.12);
    await closePotionPopup();
    await this.deps.combatResolution.dismissCombatDrawersAndPopups();
    if (!netOk) {
      console.log(`[Workflow] ⚠️ Penggunaan ${pType === 'green' ? 'Green Potion' : (pType === 'blue' ? 'Blue Potion' : 'Elixir')} tidak terkonfirmasi server.`);
      return 'FAILED';
    }
    return 'USED';
  }

  private async yieldIfUserIntervening(): Promise<boolean> {
    return await waitForUserInterventionCooldown(this.page, {
      shouldAbort: () => this.ctx.state.stopRequested,
    });
  }

  // [Fixed] Bagian ini mengatur eksekusi stiker raid awal berdasarkan ID/label permanen.
  // Verifikasi: tests/unit/raid-sticker.test.ts
  /**
   * Sends a battle-start chat sticker in multi-raids (#raid_multi) to claim +2 Blue Potions.
   * Respects per-account Dashboard settings (.env) and per-template overrides (slot 1-30 or custom sticker ID).
   */
  public async sendBattleStartRaidSticker(): Promise<boolean> {
    if (this.ctx.state.raidStickerSentThisBattle || this.ctx.state.stopRequested) {
      return false;
    }
    if (await this.deps.combatResolution.isBattleEnded()) {
      return false;
    }

    const firstAction = this.ctx.template.steps[0]?.code || this.ctx.template.steps[0]?.action;
    const stickerCfg = resolveRaidStickerConfig({
      templateAutoSticker: this.ctx.template.autoRaidSticker,
      templateStickerSlot: this.ctx.template.raidStickerSlot,
      templateStickerId: this.ctx.template.raidStickerId,
      envAutoSticker: config.AUTO_RAID_STICKER,
      envStickerSlot: config.RAID_STICKER_SLOT,
      envStickerId: config.RAID_STICKER_ID,
      isSoloQuest: this.deps.combatResolution.isSoloQuest(),
      isTapReadyStart: firstAction === 'tap_ready',
    });

    if (!stickerCfg.enabled) {
      return false;
    }

    const isMultiRaid = await this.page.evaluate(() => window.location.hash.includes('raid_multi')).catch(() => false);
    if (!isMultiRaid) {
      return false;
    }

    await this.yieldIfUserIntervening();
    if (this.ctx.state.stopRequested) return false;

    await this.deps.combatResolution.dismissCombatDrawersAndPopups();

    const stickerBtnClicked = await this.page.evaluate(() => {
      const isVis = (el: HTMLElement | null) =>
        Boolean(el && el.offsetParent !== null && window.getComputedStyle(el).display !== 'none' && el.getBoundingClientRect().height > 0);
      // GBF has two buttons in .cnt-raid-chat: `.btn-chat.comment[category="-1"]` (text chat)
      // and `.btn-chat[category="9999"]` (stamp/sticker picker). Strictly target category="9999" / non-comment.
      const stickerBtn = Array.from(
        document.querySelectorAll('.cnt-raid-chat .btn-chat[category="9999"], .btn-chat[category="9999"], .cnt-raid-chat .btn-chat:not(.comment)')
      ).find(el => isVis(el as HTMLElement)) as HTMLElement | undefined;
      if (!stickerBtn) return false;
      const $ = (window as any).$ || (window as any).Zepto;
      if ($) $(stickerBtn).trigger('tap');
      stickerBtn.click();
      return true;
    }).catch(() => false);

    if (!stickerBtnClicked) {
      return false;
    }

    // Wait for GET /rest/multiraid/stamp_list -> `.pop-usual.pop-ready-stamp.pop-show` to render .lis-stamp items
    if (typeof (this.page as any).waitForFunction === 'function') {
      await this.page.waitForFunction(() => {
        const isVis = (el: HTMLElement | null) =>
          Boolean(el && el.offsetParent !== null && window.getComputedStyle(el).display !== 'none' && el.getBoundingClientRect().height > 0);
        const pop = document.querySelector('.pop-usual.pop-ready-stamp.pop-show, #pop .pop-ready-stamp.pop-show') as HTMLElement | null;
        if (!pop || !isVis(pop)) return false;
        return Array.from(pop.querySelectorAll('.lis-stamp')).some(el => isVis(el as HTMLElement));
      }, { timeout: 2500 }).catch(() => null);
    } else {
      await new Promise(r => setTimeout(r, 350));
    }

    const closeStampPopup = async () => {
      await this.page.evaluate(() => {
        const isVis = (el: HTMLElement | null) =>
          Boolean(el && el.offsetParent !== null && window.getComputedStyle(el).display !== 'none' && el.getBoundingClientRect().height > 0);
        const closeBtn = Array.from(
          document.querySelectorAll(
            '.pop-ready-stamp .btn-usual-close, .pop-ready-stamp .btn-usual-cancel, .pop-chat .btn-usual-close, .pop-chat .btn-usual-cancel, #pop .btn-usual-close, #pop .btn-usual-cancel'
          )
        ).find(el => isVis(el as HTMLElement)) as HTMLElement | undefined;
        if (closeBtn) {
          const $ = (window as any).$ || (window as any).Zepto;
          if ($) $(closeBtn).trigger('tap');
          closeBtn.click();
        }
      }).catch(() => null);
    };

    const candidates: RaidStickerCandidate[] = await this.page.evaluate(() => {
      const isVis = (el: HTMLElement | null) =>
        Boolean(el && el.offsetParent !== null && window.getComputedStyle(el).display !== 'none' && el.getBoundingClientRect().height > 0);
      const rootPop = (
        Array.from(
          document.querySelectorAll('.pop-usual.pop-ready-stamp.pop-show, #pop .pop-ready-stamp.pop-show, .pop-ready-stamp, #pop .pop-chat.pop-show')
        ).find(el => isVis(el as HTMLElement)) || document
      ) as HTMLElement;

      const seenIds = new Set<string>();
      const seenEls = new Set<HTMLElement>();
      const els: HTMLElement[] = [];

      const pushEl = (node: Element) => {
        const h = node as HTMLElement;
        if (seenEls.has(h)) return;
        const chatId = String(
          h.getAttribute('chatid') ||
          h.getAttribute('stamp-id') ||
          h.getAttribute('data-stamp-id') ||
          h.getAttribute('data-id') ||
          ''
        ).trim();
        if (chatId && seenIds.has(chatId)) return;
        seenEls.add(h);
        if (chatId) seenIds.add(chatId);
        els.push(h);
      };

      // Active visible slide first (natural 1..N visual order), then other flexslider slides so custom IDs always resolve
      rootPop.querySelectorAll('.lis-stamp-slider.flex-active-slide .lis-stamp').forEach(node => {
        if (isVis(node as HTMLElement)) pushEl(node);
      });
      rootPop.querySelectorAll('.prt-stamp-wrapper .lis-stamp, .lis-stamp').forEach(node => pushEl(node));

      return els.map((el, idx) => {
        const img = (el.tagName === 'IMG' ? el : el.querySelector('img')) as HTMLImageElement | null;
        const imgSrc = String(img?.getAttribute('src') || '');
        const stampAttr = String(
          el.getAttribute('chatid') ||
          el.getAttribute('stamp-id') ||
          el.getAttribute('data-stamp-id') ||
          el.getAttribute('data-id') ||
          ''
        ).trim();
        const mImg = imgSrc.match(/stamp(?:_)?(\d+)/i) || imgSrc.match(/\/(\d+)\.png/i);
        const stampId = stampAttr || (mImg ? mImg[1] : '');
        const label = String(el.getAttribute('title') || img?.getAttribute('alt') || '').trim();
        return { index: idx, stampId, imgSrc, label };
      });
    }).catch(() => []);

    const picked = selectRaidStickerCandidate(candidates, {
      stickerId: stickerCfg.stickerId,
      slot: stickerCfg.slot,
    });

    if (!picked) {
      await closeStampPopup();
      return false;
    }

    const netPromise = this.deps.combatResolution.waitForNetworkResponse('chat_result.json', 2500);
    const clickedOk = await this.page.evaluate(
      (targetStampId: string, targetIdx: number) => {
        const isVis = (el: HTMLElement | null) =>
          Boolean(el && el.offsetParent !== null && window.getComputedStyle(el).display !== 'none' && el.getBoundingClientRect().height > 0);
        const rootPop = (
          Array.from(
            document.querySelectorAll('.pop-usual.pop-ready-stamp.pop-show, #pop .pop-ready-stamp.pop-show, .pop-ready-stamp, #pop .pop-chat.pop-show')
          ).find(el => isVis(el as HTMLElement)) || document
        ) as HTMLElement;

        let targetEl: HTMLElement | null = null;
        if (targetStampId) {
          targetEl = rootPop.querySelector(
            `.lis-stamp[chatid="${targetStampId}"], .lis-stamp[stamp-id="${targetStampId}"], .lis-stamp[data-stamp-id="${targetStampId}"]`
          ) as HTMLElement | null;
        }
        if (!targetEl) {
          const allStamps: HTMLElement[] = [];
          const seen = new Set<HTMLElement>();
          rootPop.querySelectorAll('.lis-stamp-slider.flex-active-slide .lis-stamp').forEach(n => {
            const h = n as HTMLElement;
            if (isVis(h) && !seen.has(h)) {
              seen.add(h);
              allStamps.push(h);
            }
          });
          rootPop.querySelectorAll('.prt-stamp-wrapper .lis-stamp, .lis-stamp').forEach(n => {
            const h = n as HTMLElement;
            if (!seen.has(h)) {
              seen.add(h);
              allStamps.push(h);
            }
          });
          targetEl = allStamps[targetIdx] || null;
        }
        if (!targetEl) return false;
        const $ = (window as any).$ || (window as any).Zepto;
        if ($) $(targetEl).trigger('tap');
        targetEl.click();
        return true;
      },
      picked.stampId,
      picked.index
    ).catch(() => false);

    if (!clickedOk) {
      await closeStampPopup();
      return false;
    }

    const netConfirmed = await netPromise;
    await logNormalDelay(180, 0.12);
    await closeStampPopup();
    await this.deps.combatResolution.dismissCombatDrawersAndPopups();

    this.ctx.state.raidStickerSentThisBattle = true;
    console.log(
      `[Combat] 💬 Sticker awal battle terkirim (Slot #${picked.slot}${picked.stampId ? ` / ID ${picked.stampId}` : ''}${netConfirmed ? ', chat_result OK' : ''}) untuk bonus Blue Potion.`
    );
    return true;
  }

  /**
   * Uses temporary potion (Green, Blue, or Elixir).
   */
  public async handleHeal(step: WorkflowStep): Promise<boolean> {
    await this.yieldIfUserIntervening();
    if (this.ctx.state.stopRequested) return false;
    const pType = step.potionType || 'green';
    await this.deps.combatResolution.dismissCombatDrawersAndPopups();

    const antiHealIds = Array.from(StatusCatalogService.getStatusIdsByEffectTag('anti_heal'));
    const partyCheck = await this.page.evaluate((antiHealIdList: string[]) => {
      const stage = (window as any).stage;
      const rawPlayers = stage?.gGameStatus?.player?.param || stage?.pJsnData?.player?.param;
      const players = Array.isArray(rawPlayers) ? rawPlayers : (rawPlayers ? Object.values(rawPlayers) : []);
      const frontline = players.slice(0, 4);
      const aliveEntries: Array<{ pos: number; ratio: number; zombie: boolean; strongArmed: boolean }> = [];

      for (let i = 0; i < frontline.length; i++) {
        const p: any = frontline[i];
        if (!p || Number(p.hp) <= 0 || p.alive === 0) continue;
        const max = Number(p.hpmax) || 1;
        const ratio = Number(p.hp) / max;
        const debuffs = Array.isArray(p?.condition?.debuff) ? p.condition.debuff : [];
        const zombie = debuffs.some((d: any) => {
          const nm = String(d?.name || '').toLowerCase();
          return nm.includes('zombi') || nm.includes('ゾンビ') || nm.includes('undead') || nm.includes('アンデッド');
        });
        const strongArmed = debuffs.some((d: any) => {
          const st = String(d?.status || '').trim();
          const baseSt = st.split('_')[0];
          const nm = String(d?.name || '').toLowerCase();
          return baseSt === '1012' || antiHealIdList.includes(baseSt) || nm.includes('strong armed') || nm.includes('強圧');
        });
        aliveEntries.push({ pos: i, ratio, zombie, strongArmed });
      }

      if (aliveEntries.length === 0) return { shouldHeal: false, reason: 'no_alive_frontline', lowestPos: 0 };
      if (aliveEntries.some(e => e.zombie)) return { shouldHeal: false, reason: 'zombified', lowestPos: 0 };

      const eligible = aliveEntries.filter(e => !e.strongArmed);
      if (eligible.length === 0) return { shouldHeal: false, reason: 'strong_armed', lowestPos: 0 };

      eligible.sort((a, b) => a.ratio - b.ratio);
      if (eligible[0].ratio >= 0.90) return { shouldHeal: false, reason: 'healthy', lowestPos: eligible[0].pos };
      return { shouldHeal: true, reason: 'damaged', lowestPos: eligible[0].pos };
    }, antiHealIds).catch(() => ({ shouldHeal: true, reason: 'unknown', lowestPos: 0 }));

    if (!partyCheck.shouldHeal) {
      console.log(`[Combat] Skipping ${pType} potion (${partyCheck.reason}).`);
      return true;
    }

    const targetPos = typeof step.targetCharacter === 'number'
      ? Math.max(0, Math.min(3, step.targetCharacter - 1))
      : partyCheck.lowestPos;
    const outcome = await this.useBattlePotion(pType, targetPos);
    if (outcome === 'USED') return true;
    return step.optional ? true : false;
  }

  /**
   * Sends a backup request to everyone in multi-raids.
   */
  public async handleBackupRequest(): Promise<boolean> {
    const assistBtn = await this.page.$('.btn-assist, .btn-request');
    if (assistBtn) {
      await humanizedClick(this.page, assistBtn);
      await humanReactionDelay(150, 0.1);

      const requestAllBtn = await this.page.waitForSelector('.btn-assist-all, .btn-usual-ok', { visible: true, timeout: 2000 }).catch(() => null);
      if (requestAllBtn) {
        await humanizedClick(this.page, requestAllBtn);
        await logNormalDelay(200, 0.1);
        return true;
      }
    }
    return false;
  }

  /**
   * Triggers a character skill (Character 1-4, Skill 1-4) with state-aware tray handling.
   */
  /**
   * Executes a character skill step (C{char}S{skill}).
   * Ensures the target character's ability drawer is open, waits for ongoing animations or dynamic
   * skill unlocks (e.g. Relic Buster C1S1 -> C1S2 x3), presses the skill button cleanly, verifies
   * placement in GBF's Ability Queue (.prt-ability-rail) or active cast state, and awaits server
   * confirmation (ability_result.json) without corrupting stage.gGameStatus.lock.
   */
  // [Fixed] Bagian ini mengatur eksekusi skill manual, modal target/pilihan, dan short-circuit saat boss mati di server.
  // Verifikasi: tests/unit/skill-choices.test.ts, tests/unit/combat-outcome.test.ts
  public async handleSkill(step: WorkflowStep): Promise<boolean> {
    await this.yieldIfUserIntervening();
    if (this.ctx.state.stopRequested) return false;
    (this.ctx.state as any).lastAttackReloadedAt = 0;
    const stepStart = Date.now();
    const runNum = (this.ctx.state.totalCompletedRuns || 0) + 1;
    const stepNum = this.ctx.state.activeStepNum || 1;
    const isTurbo = this.ctx.template?.speedProfile === 'turbo' || getSpeedProfile() === 'turbo';
    const isManual = this.isManualWorkflow();
    const char = step.character || 1;
    const skill = step.skill || 1;

    if (isManual) {
      await this.deps.combatResolution.cancelFullAutoAndActionQueue();
    }

    // 0. Wave gating: if step requires a specific wave, wait until that wave mounts
    const targetWave = step.waitForWave ?? (step as any).wave;
    if (targetWave && targetWave > 1) {
      await this.deps.combatResolution.waitForWave(targetWave, isTurbo ? 6000 : 10000);
    }

    const preState = await this.stepMonitor.captureCombatSnapshot({ character: char, skill });

    if (await this.deps.combatResolution.isBattleEnded()) {
      this.stepMonitor.recordStepReceipt({
        runNumber: runNum,
        stepNumber: stepNum,
        step,
        dynamicName: preState.abilityName,
        status: 'SKIPPED_BATTLE_ENDED',
        verified: true,
        attempts: 1,
        durationMs: Date.now() - stepStart,
        preState,
        networkConfirmed: false,
        stateMutated: false,
        reason: 'Battle concluded prior to skill cast'
      });
      return true;
    }

    // 1. Unified Drawer Open & Skill Readiness Poll Loop
    // Do NOT skip skills before the drawer is open or while a previous skill animation is still unlocking/resetting the button!
    const readinessTimeoutMs = isTurbo ? 6000 : 10000;
    const readinessStart = Date.now();
    let lastBackTapAt = 0;
    let lastOpenTapAt = 0;
    let backTapCooldownMs = sampleHumanDelayMs(isTurbo ? 165 : 245, 0.25, {
      minMs: isTurbo ? 110 : 170,
      maxMs: isTurbo ? 260 : 360
    });
    let openTapCooldownMs = sampleHumanDelayMs(isTurbo ? 195 : 290, 0.25, {
      minMs: isTurbo ? 130 : 200,
      maxMs: isTurbo ? 310 : 420
    });
    let idleCooldownSince = 0;
    let skillDisplayName = preState.abilityName || '';
    let baselineRailCount = 0;
    let isSkillReadyToPress = false;
    const cooldownGraceMs = step.ensureCast ? (isTurbo ? 450 : 750) : (isTurbo ? 250 : 450);

    while (Date.now() - readinessStart < readinessTimeoutMs) {
      if (this.ctx.state.stopRequested) return false;

      const now = Date.now();
      const canTapBack = now - lastBackTapAt >= backTapCooldownMs;
      const canTapOpen = now - lastOpenTapAt >= openTapCooldownMs;

      const pollAnimCfg = getAnimationSpeedupSettings();
      const pollState = await this.page.evaluate(
        (cNum: number, sNum: number, allowBackTap: boolean, allowOpenTap: boolean, allowSpeedup: boolean, tickMs: number) => {
          if (allowSpeedup) {
            const cjs = (window as any).createjs;
            if (cjs?.Tween?.tick) {
              cjs.Tween.tick(tickMs, false);
            }
          }

          const stage = (window as any).stage;
          const gStatus = stage?.gGameStatus;
          const pJsn = stage?.pJsnData;
          const charPos = cNum - 1;

          // Check if battle ended
          const firstBoss = pJsn?.boss?.param?.[0] || gStatus?.boss?.param?.[0];
          const bossDead = firstBoss && firstBoss.hp !== undefined && Number(firstBoss.hp) <= 0;
          if (gStatus?.win || gStatus?.lose || pJsn?.is_clear || pJsn?.finish || pJsn?.is_defeat || bossDead) {
            return { status: 'battle_ended', name: '', recast: '', railCount: 0 };
          }

          // Check if frontline slot charPos is KO'd or empty
          const rawPlayers = gStatus?.player?.param || pJsn?.player?.param;
          const players = Array.isArray(rawPlayers) ? rawPlayers : (rawPlayers ? Object.values(rawPlayers) : []);
          if (players.length > 0) {
            const p = players[charPos] as any;
            if (!p || Number(p.hp) <= 0 || p.alive === 0) {
              return { status: 'ko', name: p?.name || '', recast: 'KO', railCount: 0 };
            }
          }
          const charPortraitEl = document.querySelector(`.lis-character${charPos}`) as HTMLElement | null;
          if (charPortraitEl && (charPortraitEl.classList?.contains('blank') || charPortraitEl.classList?.contains('empty'))) {
            return { status: 'ko', name: '', recast: 'empty', railCount: 0 };
          }

          const isVisible = (el: HTMLElement | null | undefined) =>
            !!(el && el.offsetParent !== null && (el.offsetWidth === undefined || el.offsetWidth > 0) && window.getComputedStyle(el).display !== 'none');

          const $ = (window as any).$ || (window as any).Zepto;
          const triggerTap = (el: HTMLElement) => {
            if ($) {
              $(el).trigger('tap');
            } else if (typeof el.click === 'function') {
              el.click();
            }
          };

          // Dismiss any stray non-target popup if open
          const strayCloseBtns = Array.from(
            document.querySelectorAll('.pop-usual .btn-usual-cancel, .pop-usual .btn-usual-close, .prt-popup-header .btn-close')
          ) as HTMLElement[];
          for (const btn of strayCloseBtns) {
            if (isVisible(btn)) {
              triggerTap(btn);
            }
          }

          // Check if Character cNum's ability drawer is currently open
          const slotIdx = sNum - 1;
          const specificBtn = (
            document.querySelector(`.ability-character-num-${cNum}-${sNum}`) ||
            document.querySelector(`.prt-command-chara.chara${cNum} .prt-ability-list .lis-ability[pos="${slotIdx}"]`) ||
            document.querySelector(`.prt-command-chara.chara${cNum} .prt-ability-list .lis-ability:nth-child(${sNum})`)
          ) as HTMLElement | null;
          const charDrawer = document.querySelector(`.prt-command-chara.chara${cNum}`) as HTMLElement | null;
          const drawerOpen = isVisible(specificBtn) || isVisible(charDrawer);

          if (!drawerOpen) {
            // Check if another character's drawer or summon tray is open (indicated by .btn-command-back.display-on)
            const backBtn = document.querySelector('.btn-command-back.display-on, .btn-command-back') as HTMLElement | null;
            const otherDrawerOpen = Array.from(document.querySelectorAll('.prt-command-chara, .prt-command-summon.summon-on')).some(
              el => !el.classList?.contains(`chara${cNum}`) && isVisible(el as HTMLElement)
            );

            if ((otherDrawerOpen || isVisible(backBtn)) && backBtn && isVisible(backBtn)) {
              if (allowBackTap) {
                triggerTap(backBtn);
                return { status: 'tapped_back', name: '', recast: '', railCount: 0 };
              }
              return { status: 'waiting_back', name: '', recast: '', railCount: 0 };
            }

            // Main command HUD: tap Character cNum's portrait to open its ability drawer
            const charBtn = document.querySelector(
              `.lis-character${charPos}.btn-command-character, .lis-character${charPos}, .prt-command-top .btn-command-character[pos="${charPos}"], .btn-command-character[pos="${charPos}"]`
            ) as HTMLElement | null;
            if (charBtn && isVisible(charBtn)) {
              if (allowOpenTap) {
                triggerTap(charBtn);
                return { status: 'tapped_open', name: '', recast: '', railCount: 0 };
              }
              return { status: 'waiting_open', name: '', recast: '', railCount: 0 };
            }

            return { status: 'waiting_hud', name: '', recast: '', railCount: 0 };
          }

          // Drawer is open! Inspect Ability Queue (.prt-ability-rail) and skill readiness
          const railDomItems = document.querySelectorAll('.prt-ability-rail .lis-ability, .prt-ability-rail .ico-ability, .prt-ability-rail [ability-id]');
          const queueArr = Array.isArray(gStatus?.ability_queue)
            ? gStatus.ability_queue
            : (Array.isArray(stage?.gAbilityQueue) ? stage.gAbilityQueue : []);
          const railCount = Math.max(railDomItems ? railDomItems.length : 0, queueArr.length);

          // GBF's Ability Queue (.prt-ability-rail) holds at most 4 queued skills at a time
          if (railCount >= 4) {
            return { status: 'rail_full', name: '', recast: '', railCount };
          }

          const abilityMap = pJsn?.ability || {};
          let charObj = abilityMap[String(cNum)] || abilityMap[String(charPos)];
          if (!charObj) {
            charObj = Object.values(abilityMap).find((o: any) => Number(o?.pos) === charPos);
          }
          const ab = charObj?.list ? charObj.list[String(sNum)] : undefined;
          const abilityData = Array.isArray(ab) ? ab[0] : ab;
          const pJsnName = abilityData?.['ability-name'] || '';
          const pJsnRecast = abilityData?.['ability-recast'] !== undefined ? String(abilityData['ability-recast']) : '';
          const pJsnReqMet = abilityData ? abilityData['requirement_result_flag'] !== false : true;

          const domEl = specificBtn;
          if (!domEl) {
            return { status: 'waiting_button', name: pJsnName, recast: pJsnRecast, railCount };
          }

          const container = ((typeof domEl.closest === 'function' ? domEl.closest('.lis-ability') : null) || domEl) as HTMLElement;
          const getAttr = (el: any, attr: string) => (el && typeof el.getAttribute === 'function' ? el.getAttribute(attr) : null);
          const querySub = (el: any, sel: string) => (el && typeof el.querySelector === 'function' ? el.querySelector(sel) : null);

          const recastAttr =
            getAttr(container, 'ability-recast') ||
            getAttr(domEl, 'ability-recast') ||
            getAttr(querySub(container, '[ability-recast]'), 'ability-recast') ||
            pJsnRecast ||
            '';
          const abilityName =
            getAttr(container, 'ability-name') ||
            getAttr(domEl, 'ability-name') ||
            getAttr(querySub(container, '[ability-name]'), 'ability-name') ||
            pJsnName;

          const hasUnavailableClass =
            Boolean(container.classList?.contains('btn-ability-unavailable')) ||
            Boolean(container.classList?.contains('btn-ability-off')) ||
            Boolean(container.classList?.contains('tmp-unusable')) ||
            Boolean(container.classList?.contains('empty')) ||
            Boolean(container.classList?.contains('disabled')) ||
            Boolean(domEl.classList?.contains('btn-ability-unavailable')) ||
            Boolean(domEl.classList?.contains('btn-ability-off')) ||
            Boolean(domEl.classList?.contains('tmp-unusable')) ||
            Boolean(querySub(container, '.btn-ability-unavailable, .btn-ability-off, .tmp-unusable'));

          const hasAvailableClass =
            Boolean(container.classList?.contains('btn-ability-available')) ||
            Boolean(domEl.classList?.contains('btn-ability-available')) ||
            Boolean(querySub(container, '.btn-ability-available'));

          const hasPositiveRecast = recastAttr !== '' && recastAttr !== '0' && Number(recastAttr) > 0;
          const isMockDom = domEl.offsetWidth === undefined;
          const isReady = !hasUnavailableClass && !hasPositiveRecast && (hasAvailableClass || isMockDom);

          if (isReady) {
            return { status: 'ready', name: abilityName, recast: '0', railCount };
          }

          const isBusyAnimating = Boolean(
            gStatus?.lock ||
            gStatus?.btn_lock ||
            gStatus?.attacking ||
            gStatus?.ability_turn ||
            railCount > 0 ||
            (pJsnRecast === '0' && pJsnReqMet && !hasPositiveRecast)
          );

          if (isBusyAnimating || !hasPositiveRecast) {
            return { status: 'waiting_unlock', name: abilityName, recast: recastAttr || '0', railCount };
          }

          return { status: 'idle_cooldown', name: abilityName, recast: recastAttr || 'unavailable', railCount };
        },
        char,
        skill,
        canTapBack,
        canTapOpen,
        pollAnimCfg.enabled,
        Math.round(1200 * pollAnimCfg.tickScale)
      ).catch(() => ({ status: 'error', name: '', recast: '', railCount: 0 }));

      if (pollState.name) {
        skillDisplayName = pollState.name;
      }

      if (pollState.status === 'battle_ended') {
        this.stepMonitor.recordStepReceipt({
          runNumber: runNum,
          stepNumber: stepNum,
          step,
          dynamicName: skillDisplayName,
          status: 'SKIPPED_BATTLE_ENDED',
          verified: true,
          attempts: 1,
          durationMs: Date.now() - stepStart,
          preState,
          networkConfirmed: false,
          stateMutated: false,
          reason: 'Battle ended while opening drawer'
        });
        return true;
      }

      if (pollState.status === 'ko') {
        console.log(`[Combat] Character C${char} is KO'd or slot empty. Skipping C${char}S${skill}.`);
        this.stepMonitor.recordStepReceipt({
          runNumber: runNum,
          stepNumber: stepNum,
          step,
          dynamicName: skillDisplayName,
          status: 'SKIPPED_KO',
          verified: true,
          attempts: 1,
          durationMs: Date.now() - stepStart,
          preState,
          networkConfirmed: false,
          stateMutated: false,
          reason: `Character C${char} KO or slot empty`
        });
        return true;
      }

      if (pollState.status === 'tapped_back') {
        lastBackTapAt = Date.now();
        backTapCooldownMs = sampleHumanDelayMs(isTurbo ? 165 : 245, 0.25, {
          minMs: isTurbo ? 110 : 170,
          maxMs: isTurbo ? 260 : 360
        });
        idleCooldownSince = 0;
        if (this.ctx.template.humanMotor !== false) {
          const backDelay = sampleHumanDelayMs(isTurbo ? 24 : 42, 0.30, {
            minMs: isTurbo ? 12 : 22,
            maxMs: isTurbo ? 55 : 85
          });
          await new Promise(r => setTimeout(r, backDelay));
        }
      } else if (pollState.status === 'tapped_open') {
        lastOpenTapAt = Date.now();
        openTapCooldownMs = sampleHumanDelayMs(isTurbo ? 195 : 290, 0.25, {
          minMs: isTurbo ? 130 : 200,
          maxMs: isTurbo ? 310 : 420
        });
        idleCooldownSince = 0;
        if (this.ctx.template.humanMotor !== false) {
          const openDelay = sampleHumanDelayMs(isTurbo ? 28 : 48, 0.30, {
            minMs: isTurbo ? 14 : 25,
            maxMs: isTurbo ? 62 : 95
          });
          await new Promise(r => setTimeout(r, openDelay));
        }
      } else if (pollState.status === 'ready') {
        baselineRailCount = pollState.railCount;
        isSkillReadyToPress = true;
        break;
      } else if (pollState.status === 'idle_cooldown') {
        if (idleCooldownSince === 0) {
          idleCooldownSince = Date.now();
        } else if (Date.now() - idleCooldownSince >= cooldownGraceMs) {
          console.log(`[Combat] Skill C${char}S${skill}${skillDisplayName ? ` ("${skillDisplayName}")` : ''} is on cooldown (${pollState.recast} turns left). Skipping.`);
          this.stepMonitor.recordStepReceipt({
            runNumber: runNum,
            stepNumber: stepNum,
            step,
            dynamicName: skillDisplayName,
            status: 'SKIPPED_COOLDOWN',
            verified: true,
            attempts: 1,
            durationMs: Date.now() - stepStart,
            preState,
            networkConfirmed: false,
            stateMutated: false,
            recastTransition: `${pollState.recast}->${pollState.recast}`,
            reason: `Skill on cooldown (${pollState.recast} turns left)`
          });
          return true;
        }
      } else {
        idleCooldownSince = 0;
      }

      await new Promise(r =>
        setTimeout(
          r,
          sampleHumanDelayMs(isTurbo ? 34 : 54, 0.24, {
            minMs: isTurbo ? 22 : 35,
            maxMs: isTurbo ? 58 : 88
          })
        )
      );
    }

    if (!isSkillReadyToPress) {
      console.warn(`[Combat] Timed out waiting for C${char}S${skill} drawer/button readiness after ${readinessTimeoutMs}ms.`);
      this.stepMonitor.recordStepReceipt({
        runNumber: runNum,
        stepNumber: stepNum,
        step,
        dynamicName: skillDisplayName,
        status: step.optional ? 'SKIPPED_OPTIONAL' : 'FAILED_TIMEOUT',
        verified: Boolean(step.optional),
        attempts: 1,
        durationMs: Date.now() - stepStart,
        preState,
        networkConfirmed: false,
        stateMutated: false,
        reason: `Timed out waiting for drawer/button readiness (${readinessTimeoutMs}ms)`
      });
      return step.optional ? true : false;
    }

    if (step.skillPhase === 'field' || step.skillPhase === 'buff') {
      const detectedForm = detectVikalaSkill2Form({ abilityName: skillDisplayName || preState.abilityName });
      if (detectedForm && detectedForm !== step.skillPhase) {
        console.log(
          `[Combat] ⏭️ Skill C${char}S${skill}${skillDisplayName ? ` ("${skillDisplayName}")` : ''} sedang di fase ${detectedForm.toUpperCase()}, preset meminta fase ${step.skillPhase.toUpperCase()}. Melewati agar tidak salah fase.`
        );
        this.stepMonitor.recordStepReceipt({
          runNumber: runNum,
          stepNumber: stepNum,
          step,
          dynamicName: skillDisplayName || preState.abilityName,
          status: 'SKIPPED_OPTIONAL',
          verified: true,
          attempts: 1,
          durationMs: Date.now() - stepStart,
          preState,
          networkConfirmed: false,
          stateMutated: false,
          reason: `Skill phase mismatch (current: ${detectedForm}, expected: ${step.skillPhase})`
        });
        return true;
      }
    }

    // 2. Closed-Loop Enforced Skill Press + Target Selection + Queue (.prt-ability-rail) & Cast (ability_result.json) Verification
    const targetNet = step.waitForNetwork || 'ability_result.json';
    let netResolved = false;
    let netJson: any = null;
    let netPopupLockout = false;
    let netRequestSent = false;
    let netRequestSentAt = 0;
    let netPromise: Promise<{ resolved: boolean; json: any | null; isPopupLockout?: boolean }>;

    const onSkillRequest = (req: any) => {
      try {
        const url = typeof req?.url === 'function' ? req.url() : '';
        if (url && url.includes(targetNet)) {
          netRequestSent = true;
          netRequestSentAt = Date.now();
        }
      } catch {
        // ignore
      }
    };
    if (typeof this.page.on === 'function') {
      this.page.on('request', onSkillRequest);
    }
    const detachRequestListener = () => {
      if (typeof this.page.off === 'function') {
        this.page.off('request', onSkillRequest);
      }
    };

    const armNetworkListener = (timeoutMs: number) => {
      netPopupLockout = false;
      netPromise = this.deps.combatResolution
        .waitForNetworkResponseAndPayload(targetNet, timeoutMs)
        .then(res => {
          if (res.isPopupLockout) {
            netPopupLockout = true;
          } else if (res.resolved) {
            netResolved = true;
            netJson = res.json;
          }
          return res;
        });
    };

    armNetworkListener(isTurbo ? 7500 : 12000);

    const maxPressAttempts = step.retries || (step.ensureCast ? 4 : 3);
    let pressConfirmedInQueueOrCast = false;
    let totalAttemptsUsed = 0;
    let lastAbilityId = preState.abilityId || '';
    let stateMutatedToCooldown = false;
    let netRes: { resolved: boolean; json: any | null };

    try {
      for (let pressAttempt = 1; pressAttempt <= maxPressAttempts; pressAttempt++) {
        if (this.ctx.state.stopRequested) return false;
        if (netResolved || (netRequestSent && !netPopupLockout)) {
          pressConfirmedInQueueOrCast = true;
          break;
        }

        totalAttemptsUsed = pressAttempt;

        // If previous attempt encountered a server lockout popup, dismiss it and re-arm network listener
        if (netPopupLockout) {
          console.log(`[Enforcer] 🔄 Server lockout popup intercepted on C${char}S${skill} (attempt ${pressAttempt}); dismissing & re-arming...`);
          netRequestSent = false;
          netRequestSentAt = 0;
          await this.deps.combatResolution.checkAndDismissProcessingTurnPopup();
          const lockoutPauseMs = sampleHumanDelayMs(isTurbo ? 115 : 210, 0.28, {
            minMs: isTurbo ? 70 : 130,
            maxMs: isTurbo ? 190 : 320
          });
          await new Promise(r => setTimeout(r, lockoutPauseMs));
          armNetworkListener(isTurbo ? 7500 : 12000);
        }

        const { preRetryGapMs, verifyWindowMs } = sampleHumanSpamCadence(pressAttempt, isTurbo);

        // Ensure C{char}'s drawer is still open before pressing on retry attempts
        if (pressAttempt > 1) {
          await this.page.evaluate((cNum: number, sNum: number) => {
            const isVisible = (el: HTMLElement | null | undefined) =>
              !!(el && el.offsetParent !== null && (el.offsetWidth === undefined || el.offsetWidth > 0) && window.getComputedStyle(el).display !== 'none');
            const specificBtn = document.querySelector(`.ability-character-num-${cNum}-${sNum}`) as HTMLElement | null;
            if (isVisible(specificBtn)) return;
            const charPos = cNum - 1;
            const charBtn = document.querySelector(`.lis-character${charPos}.btn-command-character, .lis-character${charPos}`) as HTMLElement | null;
            if (charBtn && isVisible(charBtn)) {
              const $ = (window as any).$ || (window as any).Zepto;
              if ($) $(charBtn).trigger('tap');
              else charBtn.click();
            }
          }, char, skill).catch(() => null);
          await new Promise(r => setTimeout(r, preRetryGapMs));
        }

        // Human motor reaction cadence, fatigue tracking, & 2D Gaussian/Bezier cursor movement before skill actuation
        let skillHybridTelemetry: { x: number; y: number; ox: number; vw: number; vh: number; dx: number; dy: number } | null = null;
        if (this.ctx.template.humanMotor !== false) {
          if (!(config.isProduction || config.EXECUTION_MODE === 'dom')) {
            const btnBox = await this.page.evaluate((cNum: number, sNum: number) => {
              const slotIdx = sNum - 1;
              const el = (
                document.querySelector(`.ability-character-num-${cNum}-${sNum}`) ||
                document.querySelector(`.prt-command-chara.chara${cNum} .prt-ability-list .lis-ability[pos="${slotIdx}"]`) ||
                document.querySelector(`.prt-command-chara.chara${cNum} .prt-ability-list .lis-ability:nth-child(${sNum})`)
              ) as HTMLElement | null;
              if (!el || typeof el.getBoundingClientRect !== 'function') return null;
              const r = el.getBoundingClientRect();
              if (!r || r.width <= 6 || r.height <= 6) return null;
              const root = document.querySelector('#wrapper, .contents, .cnt-raid') as HTMLElement | null;
              const gr = root && typeof root.getBoundingClientRect === 'function' ? root.getBoundingClientRect() : null;
              const cx = r.left + r.width / 2;
              const useRoot = Boolean(gr && gr.width >= 240 && cx >= gr.left - 8 && cx <= gr.right + 8);
              return {
                x: r.left,
                y: r.top,
                width: r.width,
                height: r.height,
                ox: useRoot ? Math.max(0, gr!.left) : 0,
                vw: useRoot ? Math.min(gr!.width, window.innerWidth || gr!.width) : (window.innerWidth || 600),
                vh: window.innerHeight || 960,
              };
            }, char, skill).catch(() => null);

            if (btnBox) {
              const targetPt = sampleTargetCoordinate(btnBox);
              await moveMouseSmoothly(this.page, targetPt).catch(() => null);
              skillHybridTelemetry = {
                x: targetPt.x,
                y: targetPt.y,
                ox: btnBox.ox,
                vw: btnBox.vw,
                vh: btnBox.vh,
                dx: targetPt.x - (btnBox.x + btnBox.width / 2),
                dy: targetPt.y - (btnBox.y + btnBox.height / 2),
              };
            }
          }
          if (isTurbo) {
            recordMotorAction();
            const turboReactMs = sampleHumanDelayMs(pressAttempt === 1 ? 26 : 18, 0.35, { minMs: 10, maxMs: 65 });
            await new Promise(r => setTimeout(r, turboReactMs));
          } else {
            await logNormalDelay(50, 0.16);
          }
        }

        // Dispatch a SINGLE clean tap on the skill button and snapshot pre-tap rail & class state
        const pressResult = await this.page.evaluate((cNum: number, sNum: number) => {
          const slotIdx = sNum - 1;
          const specificEl = document.querySelector(`.ability-character-num-${cNum}-${sNum}`) as HTMLElement | null;
          const listEl = (
            document.querySelector(`.prt-command-chara.chara${cNum} .prt-ability-list .lis-ability[pos="${slotIdx}"]`) ||
            document.querySelector(`.prt-command-chara.chara${cNum} .prt-ability-list .lis-ability:nth-child(${sNum})`)
          ) as HTMLElement | null;
          const rawTarget = specificEl || listEl;
          if (!rawTarget || rawTarget.offsetParent === null) {
            return { clicked: false, abilityId: '', preClassName: '|', preRailCount: 0, rect: null as any };
          }

          const container = ((typeof rawTarget.closest === 'function' ? rawTarget.closest('.lis-ability') : null) || rawTarget) as HTMLElement;
          const subAvail = typeof container.querySelector === 'function' ? (container.querySelector('.btn-ability-available') as HTMLElement | null) : null;
          const btn = subAvail || container;
          const abilityId =
            (typeof container.getAttribute === 'function' ? container.getAttribute('ability-id') : null) ||
            (typeof rawTarget.getAttribute === 'function' ? rawTarget.getAttribute('ability-id') : null) ||
            '';

          const preClassName = `${String((container as any).className || '')}|${String((btn as any).className || '')}`;
          const preRailItems = document.querySelectorAll(
            '.prt-ability-rail > *, .prt-command-rail > *, .prt-ability-rail .lis-ability, .prt-ability-rail .ico-ability, .prt-ability-rail [ability-id]'
          );
          const preRailCount = preRailItems ? preRailItems.length : 0;

          let rect: { x: number; y: number; ox: number; vw: number; vh: number } | null = null;
          if (typeof btn.getBoundingClientRect === 'function') {
            const r = btn.getBoundingClientRect();
            if (r && r.width > 0 && r.height > 0) {
              const cx = r.left + r.width / 2;
              const cy = r.top + r.height / 2;
              const root = document.querySelector('#wrapper, .contents, .cnt-raid') as HTMLElement | null;
              const gr = root && typeof root.getBoundingClientRect === 'function' ? root.getBoundingClientRect() : null;
              const useRoot = Boolean(gr && gr.width >= 240 && cx >= gr.left - 8 && cx <= gr.right + 8);
              rect = {
                x: cx,
                y: cy,
                ox: useRoot ? Math.max(0, gr!.left) : 0,
                vw: useRoot ? Math.min(gr!.width, window.innerWidth || gr!.width) : (window.innerWidth || 600),
                vh: window.innerHeight || 960,
              };
            }
          }

          const $ = (window as any).$ || (window as any).Zepto;
          if ($) {
            $(btn).trigger('tap');
          } else if (typeof btn.click === 'function') {
            btn.click();
          }
          return { clicked: true, abilityId: abilityId || '', preClassName, preRailCount, rect };
        }, char, skill).catch(() => ({ clicked: false, abilityId: '', preClassName: '|', preRailCount: 0, rect: null as any }));

        if (pressResult.clicked) {
          if (skillHybridTelemetry) {
            emitClickTelemetry({
              m: 'hybrid',
              x: Number(skillHybridTelemetry.x.toFixed(1)),
              y: Number(skillHybridTelemetry.y.toFixed(1)),
              ox: Number(skillHybridTelemetry.ox.toFixed(1)),
              oy: 0,
              vw: Math.round(skillHybridTelemetry.vw),
              vh: Math.round(skillHybridTelemetry.vh),
              dx: Number(skillHybridTelemetry.dx.toFixed(1)),
              dy: Number(skillHybridTelemetry.dy.toFixed(1)),
            });
          } else if (pressResult.rect) {
            emitClickTelemetry({
              m: 'dom',
              x: Number(pressResult.rect.x.toFixed(1)),
              y: Number(pressResult.rect.y.toFixed(1)),
              ox: Number(pressResult.rect.ox.toFixed(1)),
              oy: 0,
              vw: Math.round(pressResult.rect.vw),
              vh: Math.round(pressResult.rect.vh),
            });
          } else {
            emitClickTelemetry({ m: 'dom' });
          }
        }

        if (pressResult.abilityId) {
          lastAbilityId = pressResult.abilityId;
        }

        if (!pressResult.clicked) {
          const fallbackHandle = await this.page.$(`.ability-character-num-${char}-${skill}, .prt-command-chara.chara${char} .prt-ability-list .lis-ability[pos="${skill - 1}"]`).catch(() => null);
          if (fallbackHandle) {
            await humanizedClick(this.page, fallbackHandle).catch(() => null);
          }
        }

        // Handle ability confirmation modal if Skill Confirmation popup is enabled in GBF settings
        await this.page.evaluate(() => {
          const ok = document.querySelector('.btn-usual-ok.btn-ability-use, .btn-usual-ok.se-ability-use') as HTMLElement | null;
          if (ok && ok.offsetParent !== null && window.getComputedStyle(ok).display !== 'none') {
            const $ = (window as any).$ || (window as any).Zepto;
            if ($) $(ok).trigger('tap');
            else ok.click();
          }
        }).catch(() => null);

        // Handle single-target character selection modal (e.g. C2S1 -> C1) strictly inside the popup container
        if (step.targetCharacter) {
          if (this.ctx.template.humanMotor !== false) {
            await logNormalDelay(55, 0.16);
          }
          const targetIdx = step.targetCharacter - 1;
          const popupStart = Date.now();
          const popupDeadline = popupStart + (isTurbo ? 1800 : 2800);
          let targetSelected = false;
          let retappedSkillForPopup = false;

          while (Date.now() < popupDeadline && !netResolved) {
            const shouldRetapSkill = !retappedSkillForPopup && (Date.now() - popupStart >= (isTurbo ? 450 : 700));
            const popupAnimCfg = getAnimationSpeedupSettings();
            targetSelected = await this.page.evaluate((cNum: number, sNum: number, tIdx: number, retapSkill: boolean, allowSpeedup: boolean, tickMs: number) => {
              if (allowSpeedup) {
                const cjs = (window as any).createjs;
                if (cjs?.Tween?.tick) cjs.Tween.tick(tickMs, false);
              }

              const popups = Array.from(
                document.querySelectorAll('.pop-usual, .pop-select-member, .prt-popup-body, .pop-target, #pop')
              ) as HTMLElement[];
              for (const pop of popups) {
                if (!pop || pop.offsetParent === null || (pop.offsetWidth !== undefined && pop.offsetWidth <= 0) || window.getComputedStyle(pop).display === 'none') {
                  continue;
                }
                const targetChar = (
                  pop.querySelector(`.lis-character${tIdx}`) ||
                  pop.querySelector(`.btn-command-character[pos="${tIdx}"]`) ||
                  pop.querySelector(`[pos="${tIdx}"]`)
                ) as HTMLElement | null;
                if (targetChar && targetChar.offsetParent !== null) {
                  const $ = (window as any).$ || (window as any).Zepto;
                  if ($) {
                    $(targetChar).trigger('tap');
                  } else if (typeof targetChar.click === 'function') {
                    targetChar.click();
                  }
                  return true;
                }
              }

              if (retapSkill) {
                const specificEl = document.querySelector(`.ability-character-num-${cNum}-${sNum}`) as HTMLElement | null;
                if (specificEl && specificEl.offsetParent !== null) {
                  const $ = (window as any).$ || (window as any).Zepto;
                  if ($) $(specificEl).trigger('tap');
                  else specificEl.click();
                }
              }
              return false;
            }, char, skill, targetIdx, shouldRetapSkill, popupAnimCfg.enabled, Math.round(800 * popupAnimCfg.tickScale)).catch(() => false);

            if (shouldRetapSkill) {
              retappedSkillForPopup = true;
            }

            if (targetSelected) {
              const postTargetMs = sampleHumanDelayMs(isTurbo ? 58 : 108, 0.24, {
                minMs: isTurbo ? 35 : 70,
                maxMs: isTurbo ? 95 : 165
              });
              await new Promise(r => setTimeout(r, postTargetMs));
              break;
            }
            const popupPollMs = sampleHumanDelayMs(isTurbo ? 38 : 50, 0.24, {
              minMs: isTurbo ? 24 : 32,
              maxMs: isTurbo ? 68 : 85
            });
            await new Promise(r => setTimeout(r, popupPollMs));
          }
        }

        // Poll across jittered verifyWindowMs to confirm skill is in Ability Queue, accepted via outgoing XHR, or mutating class state
        const verifyDeadline = Date.now() + verifyWindowMs;
        while (Date.now() < verifyDeadline) {
          if (netResolved || (netRequestSent && !netPopupLockout)) {
            pressConfirmedInQueueOrCast = true;
            break;
          }
          if (netPopupLockout) {
            break;
          }

          const queueAnimCfg = getAnimationSpeedupSettings();
          const queueCheck = await this.page.evaluate(
            (cNum: number, sNum: number, prevRailCount: number, preTapRailCount: number, preTapClassName: string, abId: string, allowSpeedup: boolean, tickMs: number) => {
              if (allowSpeedup) {
                const cjs = (window as any).createjs;
                if (cjs?.Tween?.tick) cjs.Tween.tick(tickMs, false);
              }

              const stage = (window as any).stage;
              const gStatus = stage?.gGameStatus;

              // 1. Check Ability Queue (.prt-ability-rail / .prt-command-rail / stage.gGameStatus.ability_queue)
              const railDomItems = Array.from(
                document.querySelectorAll(
                  '.prt-ability-rail > *, .prt-command-rail > *, .prt-ability-rail .lis-ability, .prt-ability-rail .ico-ability, .prt-ability-rail [ability-id]'
                )
              ) as HTMLElement[];
              const queueArr = Array.isArray(gStatus?.ability_queue)
                ? gStatus.ability_queue
                : (Array.isArray(stage?.gAbilityQueue) ? stage.gAbilityQueue : []);
              const currentRailCount = Math.max(railDomItems.length, queueArr.length);
              const inRailById = Boolean(
                abId &&
                (railDomItems.some(el => typeof el.getAttribute === 'function' && el.getAttribute('ability-id') === abId) ||
                 queueArr.some((item: any) => String(item?.ability_id || item?.id || '') === abId))
              );
              const effectivePrevRail = Math.max(prevRailCount, preTapRailCount);
              const railIncreased = currentRailCount > effectivePrevRail;

              // 2. Check if the skill button transitioned to .tmp-unusable / .btn-ability-unavailable / recast > 0 / queued class
              const slotIdx = sNum - 1;
              const domEl = (
                document.querySelector(`.ability-character-num-${cNum}-${sNum}`) ||
                document.querySelector(`.prt-command-chara.chara${cNum} .prt-ability-list .lis-ability[pos="${slotIdx}"]`)
              ) as HTMLElement | null;
              let buttonMarkedUsedOrQueued = false;
              let classChangedToQueuedOrLocked = false;
              if (domEl) {
                const container = ((typeof domEl.closest === 'function' ? domEl.closest('.lis-ability') : null) || domEl) as HTMLElement;
                const subAvail = typeof container.querySelector === 'function' ? (container.querySelector('.btn-ability-available') as HTMLElement | null) : null;
                const btn = subAvail || container;
                const getAttr = (el: any, attr: string) => (el && typeof el.getAttribute === 'function' ? el.getAttribute(attr) : null);
                const querySub = (el: any, sel: string) => (el && typeof el.querySelector === 'function' ? el.querySelector(sel) : null);
                const recastAttr =
                  getAttr(container, 'ability-recast') ||
                  getAttr(domEl, 'ability-recast') ||
                  getAttr(querySub(container, '[ability-recast]'), 'ability-recast') ||
                  '';
                buttonMarkedUsedOrQueued =
                  Boolean(container.classList?.contains('tmp-unusable')) ||
                  Boolean(container.classList?.contains('btn-ability-unavailable')) ||
                  Boolean(domEl.classList?.contains('tmp-unusable')) ||
                  Boolean(domEl.classList?.contains('btn-ability-unavailable')) ||
                  Boolean(querySub(container, '.tmp-unusable, .btn-ability-unavailable')) ||
                  (recastAttr !== '' && recastAttr !== '0');

                if (preTapClassName && preTapClassName !== '|') {
                  const [prevContainerCls = '', prevBtnCls = ''] = preTapClassName.split('|');
                  const curContainerCls = String((container as any).className || '');
                  const curBtnCls = String((btn as any).className || '');
                  const prevCombined = `${prevContainerCls} ${prevBtnCls}`;
                  const curCombined = `${curContainerCls} ${curBtnCls}`;
                  const hadAvail = /\bbtn-ability-available\b/.test(prevCombined);
                  const hasAvailNow = /\bbtn-ability-available\b/.test(curCombined);
                  const gainedQueueOrLockClass =
                    /\b(tmp-unusable|btn-ability-unavailable|btn-ability-off|disable|disabled|queued|on-rail)\b/.test(curCombined) &&
                    !/\b(tmp-unusable|btn-ability-unavailable|btn-ability-off|disable|disabled|queued|on-rail)\b/.test(prevCombined);
                  const hasRailBadge = Boolean(querySub(container, '.txt-ability-rail, .ico-rail-num'));
                  classChangedToQueuedOrLocked =
                    (hadAvail && !hasAvailNow) ||
                    gainedQueueOrLockClass ||
                    hasRailBadge;
                }
              }

              return {
                confirmed: inRailById || railIncreased || buttonMarkedUsedOrQueued || classChangedToQueuedOrLocked,
                inRail: inRailById || railIncreased,
                currentRailCount
              };
            },
            char,
            skill,
            baselineRailCount,
            pressResult.preRailCount || 0,
            pressResult.preClassName || '|',
            lastAbilityId,
            queueAnimCfg.enabled,
            Math.round(800 * queueAnimCfg.tickScale)
          ).catch(() => ({ confirmed: false, inRail: false, currentRailCount: 0 }));

          if (queueCheck.confirmed) {
            pressConfirmedInQueueOrCast = true;
            break;
          }

          const pollWaitMs = sampleHumanDelayMs(isTurbo ? 38 : 50, 0.25, { minMs: 24, maxMs: 72 });
          await new Promise(r => setTimeout(r, pollWaitMs));
        }

        if ((pressConfirmedInQueueOrCast || netResolved || (netRequestSent && !netPopupLockout)) && !netPopupLockout) {
          break;
        }

        console.warn(`[Combat] Skill C${char}S${skill} press attempt ${pressAttempt}/${maxPressAttempts} not yet confirmed in queue after ${verifyWindowMs}ms; re-pressing...`);
      }

      // 3. Await this skill's ability_result.json (or authoritative in-game state mutation) while ticking CreateJS animations
      let lastReTapAt = Date.now();
      let nextReTapIntervalMs = sampleHumanDelayMs(isTurbo ? 820 : 1250, 0.30, {
        minMs: isTurbo ? 520 : 850,
        maxMs: isTurbo ? 1320 : 1850
      });
      const waitNetStart = Date.now();
      const maxNetWaitMs = isTurbo ? 7500 : 12000;
      const selectedChoiceKeys = new Set<string>();
      let modalTargetClicked = false;
      let lastModalClickAt = 0;

      while (!netResolved && Date.now() - waitNetStart < maxNetWaitMs) {
        if (this.ctx.state.stopRequested) return false;
        if (await this.deps.combatResolution.isBattleEnded()) {
          this.stepMonitor.recordStepReceipt({
            runNumber: runNum,
            stepNumber: stepNum,
            step,
            dynamicName: skillDisplayName,
            status: 'SKIPPED_BATTLE_ENDED',
            verified: true,
            attempts: Math.max(1, totalAttemptsUsed),
            durationMs: Date.now() - stepStart,
            preState,
            networkConfirmed: false,
            stateMutated: true,
            reason: 'Battle concluded during skill resolution'
          });
          return true;
        }

        // If a server lockout popup interrupted the skill cast, dismiss it, re-arm listener, and force an immediate re-tap
        if (netPopupLockout) {
          console.log(`[Enforcer] 🔄 Server lockout popup detected while awaiting C${char}S${skill}; dismissing & re-casting...`);
          netRequestSent = false;
          netRequestSentAt = 0;
          await this.deps.combatResolution.checkAndDismissProcessingTurnPopup();
          const waitLockoutMs = sampleHumanDelayMs(isTurbo ? 105 : 185, 0.26, {
            minMs: isTurbo ? 65 : 115,
            maxMs: isTurbo ? 175 : 290
          });
          await new Promise(r => setTimeout(r, waitLockoutMs));
          armNetworkListener(Math.max(2500, maxNetWaitMs - (Date.now() - waitNetStart)));
          lastReTapAt = 0;
          totalAttemptsUsed++;
        }

        const requestStalled =
          netRequestSent &&
          netRequestSentAt > 0 &&
          Date.now() - netRequestSentAt >= (isTurbo ? 3200 : 4500);
        const needsReTap = (!netRequestSent || requestStalled) && Date.now() - lastReTapAt >= nextReTapIntervalMs;
        const canClickModal = !netRequestSent && Date.now() - lastModalClickAt >= (isTurbo ? 160 : 240);
        const waitAnimCfg = getAnimationSpeedupSettings();
        const tickState = await this.page.evaluate(
          (
            cNum: number,
            sNum: number,
            tChar: number | undefined,
            sChoices: Array<number | string> | undefined,
            sChoiceLabels: string[] | undefined,
            clickedChoiceKeysList: string[],
            alreadyTargeted: boolean,
            allowModalClick: boolean,
            allowReTap: boolean,
            allowSpeedup: boolean,
            tickMs: number
          ) => {
            if (allowSpeedup) {
              const cjs = (window as any).createjs;
              if (cjs?.Tween?.tick) {
                cjs.Tween.tick(tickMs, false);
              }
            }

            const $ = (window as any).$ || (window as any).Zepto;
            const triggerTap = (el: HTMLElement) => {
              if ($) $(el).trigger('tap');
              else if (typeof el.click === 'function') el.click();
            };

            // Handle visible target selection and/or multi-choice buff modals (e.g. Orologia S3 Phase 2)
            const hasChoices = Array.isArray(sChoices) && sChoices.length > 0;
            if (allowModalClick && (tChar || hasChoices)) {
              const popups = Array.from(
                document.querySelectorAll('.pop-usual, .pop-select-member, .pop-select-ability, .prt-popup-body, .pop-target, .pop-ability, #pop')
              ) as HTMLElement[];
              for (const pop of popups) {
                if (!pop || pop.offsetParent === null || (pop.offsetWidth !== undefined && pop.offsetWidth <= 0) || window.getComputedStyle(pop).display === 'none') {
                  continue;
                }

                if (tChar && !alreadyTargeted) {
                  const tIdx = tChar - 1;
                  const targetEl = (
                    pop.querySelector(`.lis-character${tIdx}`) ||
                    pop.querySelector(`.btn-command-character[pos="${tIdx}"]`) ||
                    pop.querySelector(`.prt-member [pos="${tIdx}"]`) ||
                    pop.querySelector(`[pos="${tIdx}"]:not(.lis-ability)`)
                  ) as HTMLElement | null;
                  if (targetEl && targetEl.offsetParent !== null) {
                    const alreadyActive =
                      targetEl.classList.contains('selected') ||
                      targetEl.classList.contains('active') ||
                      targetEl.classList.contains('on');
                    if (!alreadyActive) {
                      triggerTap(targetEl);
                      return { reTapped: false, modalClicked: true, clickedTarget: true, clickedChoiceKey: '', transitionedToCooldown: false };
                    }
                  }
                }

                if (hasChoices) {
                  const rawChoiceItems = Array.from(
                    pop.querySelectorAll('.lis-ability, .lis-select, .btn-select, .btn-ability, [data-choice-id], [data-ability-id], [data-select-id], [ability-id], .prt-choice-list > *, .prt-ability-list > *, .prt-select-list > *')
                  ) as HTMLElement[];
                  const choiceItems = rawChoiceItems.filter(item => {
                    if (item.matches('.btn-usual-ok, .btn-usual-cancel, .btn-close, .btn-ok, .btn-cancel, .lis-character0, .lis-character1, .lis-character2, .lis-character3')) {
                      return false;
                    }
                    const st = window.getComputedStyle(item);
                    const r = item.getBoundingClientRect();
                    return st.display !== 'none' && st.visibility !== 'hidden' && r.width > 0 && r.height > 0;
                  });

                  for (let ci = 0; ci < sChoices!.length; ci++) {
                    const desired = sChoices![ci];
                    const cKey = `${ci}:${String(desired)}`;
                    if (clickedChoiceKeysList.includes(cKey)) continue;

                    const desiredStr = typeof desired === 'string' ? desired.toLowerCase().trim() : '';
                    const lblHint = sChoiceLabels && sChoiceLabels[ci] ? String(sChoiceLabels[ci]).toLowerCase().trim() : '';
                    let matchEl: HTMLElement | null = null;

                    if (desiredStr || lblHint) {
                      matchEl = choiceItems.find(item => {
                        const txt = String(item.getAttribute('ability-name') || item.textContent || '').toLowerCase();
                        return (desiredStr && txt.includes(desiredStr)) || (lblHint && txt.includes(lblHint));
                      }) || null;
                    }
                    if (!matchEl && typeof desired === 'number' && desired >= 1 && desired <= choiceItems.length) {
                      matchEl = choiceItems[desired - 1];
                    }

                    if (matchEl) {
                      const isSelected =
                        matchEl.classList.contains('selected') ||
                        matchEl.classList.contains('active') ||
                        matchEl.classList.contains('on');
                      if (!isSelected) {
                        triggerTap(matchEl);
                      }
                      return { reTapped: false, modalClicked: true, clickedTarget: false, clickedChoiceKey: cKey, transitionedToCooldown: false };
                    }
                  }

                  // Once all desired choices are marked/clicked, tap confirm/OK button if present
                  const okBtn = pop.querySelector('.btn-usual-ok, .btn-ok, .btn-confirm, .btn-submit') as HTMLElement | null;
                  if (
                    okBtn &&
                    okBtn.offsetParent !== null &&
                    !okBtn.classList.contains('disabled') &&
                    !okBtn.classList.contains('off')
                  ) {
                    triggerTap(okBtn);
                    return { reTapped: true, modalClicked: true, clickedTarget: false, clickedChoiceKey: '', transitionedToCooldown: false };
                  }
                }
              }
            }

            const stage = (window as any).stage;
            const gStatus = stage?.gGameStatus;
            const pJsn = stage?.pJsnData;
            const railItems = document.querySelectorAll('.prt-ability-rail .lis-ability, .prt-ability-rail .ico-ability, .prt-ability-rail [ability-id]');
            const queueArr = Array.isArray(gStatus?.ability_queue) ? gStatus.ability_queue : [];
            const railCount = Math.max(railItems ? railItems.length : 0, queueArr.length);

            // Check if the skill's recast in pJsnData or DOM has already transitioned from 0 -> >0
            const charPos = cNum - 1;
            const abilityMap = pJsn?.ability || {};
            let charObj = abilityMap[String(cNum)] || abilityMap[String(charPos)];
            if (!charObj) {
              charObj = Object.values(abilityMap).find((o: any) => Number(o?.pos) === charPos);
            }
            const ab = charObj?.list ? charObj.list[String(sNum)] : undefined;
            const abilityData = Array.isArray(ab) ? ab[0] : ab;
            const pJsnRecast = abilityData?.['ability-recast'] !== undefined ? String(abilityData['ability-recast']) : '';

            const domEl = document.querySelector(`.ability-character-num-${cNum}-${sNum}`) as HTMLElement | null;
            let domRecast = '';
            if (domEl) {
              const container = ((typeof domEl.closest === 'function' ? domEl.closest('.lis-ability') : null) || domEl) as HTMLElement;
              const getAttr = (el: any, attr: string) => (el && typeof el.getAttribute === 'function' ? el.getAttribute(attr) : null);
              const querySub = (el: any, sel: string) => (el && typeof el.querySelector === 'function' ? el.querySelector(sel) : null);
              domRecast =
                getAttr(container, 'ability-recast') ||
                getAttr(domEl, 'ability-recast') ||
                getAttr(querySub(container, '[ability-recast]'), 'ability-recast') ||
                '';
            }

            const effectiveRecast = domRecast || pJsnRecast;
            if (
              railCount === 0 &&
              !gStatus?.lock &&
              !gStatus?.btn_lock &&
              effectiveRecast !== '' &&
              effectiveRecast !== '0' &&
              Number(effectiveRecast) > 0
            ) {
              return { reTapped: false, transitionedToCooldown: true };
            }

            // If the ability queue drained completely and the skill button is still .btn-ability-available, re-tap it
            if (allowReTap && railCount === 0 && !gStatus?.lock && !gStatus?.btn_lock) {
              if (domEl && domEl.offsetParent !== null) {
                const container = ((typeof domEl.closest === 'function' ? domEl.closest('.lis-ability') : null) || domEl) as HTMLElement;
                const isAvail =
                  Boolean(container.classList?.contains('btn-ability-available')) &&
                  !container.classList?.contains('btn-ability-unavailable') &&
                  !container.classList?.contains('tmp-unusable');
                if (isAvail) {
                  const subAvail = typeof container.querySelector === 'function' ? (container.querySelector('.btn-ability-available') as HTMLElement | null) : null;
                  triggerTap(subAvail || container);
                  return { reTapped: true, modalClicked: false, clickedTarget: false, clickedChoiceKey: '', transitionedToCooldown: false };
                }
              }
            }

            return { reTapped: false, modalClicked: false, clickedTarget: false, clickedChoiceKey: '', transitionedToCooldown: false };
          },
          char,
          skill,
          step.targetCharacter,
          step.skillChoices,
          step.skillChoiceLabels,
          Array.from(selectedChoiceKeys),
          modalTargetClicked,
          canClickModal,
          needsReTap,
          waitAnimCfg.enabled,
          Math.round(1500 * waitAnimCfg.tickScale)
        ).catch(() => ({ reTapped: false, modalClicked: false, clickedTarget: false, clickedChoiceKey: '', transitionedToCooldown: false }));

        if (tickState.transitionedToCooldown) {
          stateMutatedToCooldown = true;
          break;
        }

        if (tickState.modalClicked) {
          lastModalClickAt = Date.now();
          if (tickState.clickedTarget) modalTargetClicked = true;
          if (tickState.clickedChoiceKey) selectedChoiceKeys.add(tickState.clickedChoiceKey);
        }

        if (tickState.reTapped) {
          lastReTapAt = Date.now();
          nextReTapIntervalMs = sampleHumanDelayMs(isTurbo ? 820 : 1250, 0.30, {
            minMs: isTurbo ? 520 : 850,
            maxMs: isTurbo ? 1320 : 1850
          });
          if (requestStalled) {
            netRequestSent = false;
            netRequestSentAt = 0;
          }
          totalAttemptsUsed++;
        }

        if (netResolved) break;
        await new Promise(r =>
          setTimeout(
            r,
            sampleHumanDelayMs(isTurbo ? 38 : 62, 0.24, {
              minMs: isTurbo ? 24 : 38,
              maxMs: isTurbo ? 68 : 95
            })
          )
        );
      }

      netRes = netResolved
        ? { resolved: true, json: netJson }
        : stateMutatedToCooldown
        ? { resolved: false, json: null }
        : await netPromise!;
    } finally {
      detachRequestListener();
    }

    if (netRes.resolved || stateMutatedToCooldown) {
      let skillDmg = 0;
      let skillHonors = 0;
      let skillKilledBattle = false;
      if (netRes.json) {
        skillDmg = CombatResolutionService.extractTurnDamage(netRes.json);
        if (skillDmg > 0 && !this.isSoloQuest()) {
          skillHonors = Math.floor(skillDmg / 100);
          this.ctx.state.currentScore += skillHonors;
        }
        const skillOutcome = this.deps.combatResolution.recordServerPayloadOutcome(netRes.json, `Skill C${char}S${skill}`);
        skillKilledBattle = Boolean(skillOutcome.battleEnded || this.ctx.state.serverBattleEnded);
      }

      const choicesNote = Array.isArray(step.skillChoices) && step.skillChoices.length > 0 ? ` [Choices: ${step.skillChoices.join(', ')}]` : '';
      console.log(
        `[Combat] ⚡ Cast Skill C${char}S${skill}${step.targetCharacter ? ` -> C${step.targetCharacter}` : ''}${choicesNote}${skillDisplayName ? ` ("${skillDisplayName}")` : ''}${step.ensureCast ? ' (Verified)' : ''}`
      );

      if (skillKilledBattle || this.ctx.state.serverBattleEnded) {
        this.stepMonitor.recordStepReceipt({
          runNumber: runNum,
          stepNumber: stepNum,
          step,
          dynamicName: skillDisplayName,
          status: netRes.resolved ? 'CONFIRMED_NETWORK' : 'CONFIRMED_STATE_MUTATION',
          verified: true,
          attempts: Math.max(1, totalAttemptsUsed),
          durationMs: Date.now() - stepStart,
          damageDealt: skillDmg,
          honorsGained: skillHonors,
          preState,
          networkConfirmed: netRes.resolved,
          stateMutated: true,
          reason: 'Boss defeated by skill (server confirmed)'
        });
        console.log(
          `[Combat] 🏆 Boss defeated by Skill C${char}S${skill} (server confirmed: ${this.ctx.state.serverBattleEndedReason || 'ended'}). Skipping remaining animation...`
        );
        return true;
      }

      // 4. Advance CreateJS tweens naturally (WITHOUT forcing stage.gGameStatus.lock = false)
      // so chained animations (e.g. C1S1 Engage unlocking C1S2, or C1S2 Blitz Raid attack) settle cleanly.
      const hasAttackScenario = Array.isArray(netRes.json?.scenario) && netRes.json.scenario.some((ev: any) => ev && ev.cmd === 'attack');
      const settleTimeoutMs = (hasAttackScenario || (step.delayAfterMs && step.delayAfterMs >= 1000))
        ? (isTurbo ? 2200 : 3500)
        : (isTurbo ? 600 : 1200);
      const settleStart = Date.now();

      while (Date.now() - settleStart < settleTimeoutMs) {
        const settleAnimCfg = getAnimationSpeedupSettings();
        const settled = await this.page.evaluate((allowSpeedup: boolean, tickMs: number) => {
          if (allowSpeedup) {
            const cjs = (window as any).createjs;
            if (cjs?.Tween?.tick) {
              cjs.Tween.tick(tickMs, false);
            }
          }
          const stage = (window as any).stage;
          const pJsn = stage?.pJsnData;
          const gStatus = stage?.gGameStatus;
          const isDefeated = gStatus?.win || pJsn?.is_clear || pJsn?.finish;
          const firstBoss = pJsn?.boss?.param?.[0] || gStatus?.boss?.param?.[0];
          const bossDead = firstBoss && firstBoss.hp !== undefined && Number(firstBoss.hp) <= 0;
          const inputUnlocked = !gStatus?.lock && !gStatus?.btn_lock && !gStatus?.attacking && !gStatus?.ability_turn;
          return Boolean(isDefeated || bossDead || inputUnlocked);
        }, settleAnimCfg.enabled, Math.round(1500 * settleAnimCfg.tickScale)).catch(() => true);

        if (settled) break;
        const settlePollMs = sampleHumanDelayMs(isTurbo ? 38 : 52, 0.22, { minMs: 24, maxMs: 80 });
        await new Promise(r => setTimeout(r, settlePollMs));
      }

      const postState = await this.stepMonitor.captureCombatSnapshot({ character: char, skill });
      const recastBefore = preState.recast || '0';
      const recastAfter = postState.recast || (stateMutatedToCooldown ? 'cd' : '0');

      this.stepMonitor.recordStepReceipt({
        runNumber: runNum,
        stepNumber: stepNum,
        step,
        dynamicName: skillDisplayName || postState.abilityName,
        status: netRes.resolved ? 'CONFIRMED_NETWORK' : 'CONFIRMED_STATE_MUTATION',
        verified: true,
        attempts: Math.max(1, totalAttemptsUsed),
        durationMs: Date.now() - stepStart,
        damageDealt: skillDmg,
        honorsGained: skillHonors,
        preState,
        postState,
        networkConfirmed: netRes.resolved,
        stateMutated: recastAfter !== recastBefore || stateMutatedToCooldown || skillDmg > 0,
        recastTransition: `${recastBefore}->${recastAfter}`
      });

      if (detectVikalaSkill2Form({ abilityName: skillDisplayName || postState.abilityName }) === 'field') {
        this.ctx.state.utopiaFieldCastTurn = this.ctx.state.currentTurn || 1;
      }
      if (detectSelfSkillSeal(skillDisplayName || postState.abilityName)) {
        if (!this.ctx.state.ulfhedinnCastTurnByChar) this.ctx.state.ulfhedinnCastTurnByChar = {};
        this.ctx.state.ulfhedinnCastTurnByChar[char] = this.ctx.state.currentTurn || 1;
      }

      await this.deps.combatResolution.getAndLogEnemyHp(`C${char}S${skill} Cast`);
      return true;
    }

    if (step.optional) {
      console.log(`[Combat] Optional skill C${char}S${skill} skipped.`);
      this.stepMonitor.recordStepReceipt({
        runNumber: runNum,
        stepNumber: stepNum,
        step,
        dynamicName: skillDisplayName,
        status: 'SKIPPED_OPTIONAL',
        verified: true,
        attempts: Math.max(1, totalAttemptsUsed),
        durationMs: Date.now() - stepStart,
        preState,
        networkConfirmed: false,
        stateMutated: false,
        reason: 'Optional skill unconfirmed after timeout'
      });
      return true;
    }

    console.warn(`[Combat] ❌ Skill C${char}S${skill} failed to confirm ability_result.json within timeout.`);
    this.stepMonitor.recordStepReceipt({
      runNumber: runNum,
      stepNumber: stepNum,
      step,
      dynamicName: skillDisplayName,
      status: 'FAILED_TIMEOUT',
      verified: false,
      attempts: Math.max(1, totalAttemptsUsed),
      durationMs: Date.now() - stepStart,
      preState,
      networkConfirmed: false,
      stateMutated: false,
      reason: 'Failed to confirm ability_result.json or cooldown state mutation'
    });
    return false;
  }

  // [Fixed] Bagian ini mengatur eksekusi summon manual, tracking Triple Zero, dan short-circuit animasi boss mati.
  // Verifikasi: tests/unit/combat-outcome.test.ts, tests/unit/triple-zero.test.ts
  /**
   * Uses a summon card from the summon tray.
   */
  public async handleSummon(step: WorkflowStep): Promise<boolean> {
    await this.yieldIfUserIntervening();
    if (this.ctx.state.stopRequested) return false;
    const stepStart = Date.now();
    const runNum = (this.ctx.state.totalCompletedRuns || 0) + 1;
    const stepNum = this.ctx.state.activeStepNum || 1;
    const isTurbo = this.ctx.template?.speedProfile === 'turbo' || getSpeedProfile() === 'turbo';
    let slot = (step as any).summonSlot || step.slot || 1;
    const targetName = ((step as any).summonName || '').toLowerCase().trim();

    // 1. Dismiss any open ability drawers or popups so summon controls are active
    await this.deps.combatResolution.dismissCombatDrawersAndPopups();
    await this.deps.combatResolution.waitForCombatInputReady(isTurbo ? 800 : 2500);

    // Wait briefly until summon button and summon state finish hydrating right after battle mount
    const summonHydrateStart = Date.now();
    const summonHydrateTimeout = isTurbo ? 1200 : 2800;
    while (Date.now() - summonHydrateStart < summonHydrateTimeout) {
      if (this.ctx.state.stopRequested) return false;
      if (await this.deps.combatResolution.isBattleEnded()) break;
      const summonReady = await this.page.evaluate(() => {
        const stage = (window as any).stage;
        const gStatus = stage?.gGameStatus;
        const pJsn = stage?.pJsnData;
        const isLocked = Boolean(gStatus?.lock || gStatus?.btn_lock || gStatus?.attacking);
        const summonBtn = document.querySelector('.btn-command-summon') as HTMLElement | null;
        const hasSummonBtn = Boolean(summonBtn && summonBtn.offsetWidth > 0);
        const hasSummonData = Boolean(
          gStatus?.summon ||
          pJsn?.summon ||
          gStatus?.supporter ||
          pJsn?.supporter ||
          document.querySelector('.lis-summon')
        );
        return !isLocked && hasSummonBtn && hasSummonData;
      }).catch(() => true);
      if (summonReady) break;
      await new Promise(r => setTimeout(r, 60));
    }

    const preState = await this.stepMonitor.captureCombatSnapshot({ summonSlot: slot });

    if (await this.deps.combatResolution.isBattleEnded()) {
      this.stepMonitor.recordStepReceipt({
        runNumber: runNum,
        stepNumber: stepNum,
        step,
        dynamicName: preState.abilityName,
        status: 'SKIPPED_BATTLE_ENDED',
        verified: true,
        attempts: 1,
        durationMs: Date.now() - stepStart,
        preState,
        networkConfirmed: false,
        stateMutated: false,
        reason: 'Battle ended prior to summon invocation'
      });
      return true;
    }

    // Fast O(1) JavaScript game state & DOM inspection for summon readiness
    const jsSummonCheck = await this.page.evaluate((targetSlot: number, targetNameStr: string) => {
      const stage = (window as any).stage;
      const gStatus = stage?.gGameStatus;
      if (gStatus && (gStatus.summon_enable === 0 || gStatus.summon_enable === false)) {
        return { found: true, isReady: false, recast: 'turn_limit', name: '', summonId: '', resolvedSlot: targetSlot };
      }
      const summonBtn = document.querySelector('.btn-command-summon') as HTMLElement;
      if (summonBtn && summonBtn.classList.contains('summon-off')) {
        return { found: true, isReady: false, recast: 'turn_limit', name: '', summonId: '', resolvedSlot: targetSlot };
      }
      const rawSummons = gStatus?.summon || stage?.pJsnData?.summon;
      let resolvedSlot = targetSlot;
      if (rawSummons) {
        const summonsList = Array.isArray(rawSummons) ? rawSummons : Object.values(rawSummons);
        if (targetNameStr) {
          const matchIdx = summonsList.findIndex((s: any) => {
            if (!s) return false;
            const name = String(s.name || '').toLowerCase();
            const id = String(s.id || '');
            return name.includes(targetNameStr) || id.includes(targetNameStr);
          });
          if (matchIdx !== -1) resolvedSlot = matchIdx + 1;
        }

        const sIdx = resolvedSlot - 1;
        const s: any = (resolvedSlot === 6 && (gStatus?.supporter || stage?.pJsnData?.supporter))
          ? (gStatus?.supporter || stage?.pJsnData?.supporter)
          : (summonsList.find((item: any) => Number(item?.pos) === resolvedSlot) || summonsList[sIdx]);
        const allDomSummons = Array.from(document.querySelectorAll('.prt-summon-list .lis-summon, .lis-summon')) as HTMLElement[];
        const domEl = (
          (resolvedSlot === 6
            ? document.querySelector('.lis-summon.supporter, .lis-summon[pos="6"]')
            : document.querySelector(`.lis-summon[pos="${resolvedSlot}"]`)) ||
          allDomSummons[resolvedSlot - 1]
        ) as HTMLElement | null;
        const domRecastAttr = domEl?.getAttribute('summon-recast') || domEl?.getAttribute('recast') || '';
        const domUnavailable = Boolean(
          domEl &&
          (
            domEl.classList.contains('btn-summon-unavailable') ||
            domEl.classList.contains('off') ||
            domEl.classList.contains('disabled') ||
            (domRecastAttr !== '' && domRecastAttr !== '0')
          ) &&
          !domEl.classList.contains('btn-summon-available') &&
          !domEl.classList.contains('on')
        );
        if (s) {
          const recast = String(s.recast ?? '');
          let isReady = !domUnavailable && (recast === '0' || recast === '') && s.available_flag !== 0 && s.available_flag !== false;
          let resolvedRecast = domUnavailable && (recast === '0' || recast === '') ? (domRecastAttr || 'unavailable') : recast;
          const sImg = String(s.image_id || domEl?.querySelector('img')?.getAttribute('src') || '');
          const isTz =
            String(s.id || '').includes('2040425000') ||
            sImg.includes('2040425000') ||
            /triple\s*zero|トリプルゼロ|\b000\b/i.test(String(s.name || ''));
          if (isTz && isReady) {
            const rawPl = gStatus?.player?.param || stage?.pJsnData?.player?.param;
            const pls = Array.isArray(rawPl) ? rawPl : (rawPl ? Object.values(rawPl) : []);
            const mcBuffs = pls[0]?.condition?.buff;
            const bList = Array.isArray(mcBuffs) ? mcBuffs : (mcBuffs ? Object.values(mcBuffs) : []);
            let wingStacks = 0;
            for (const b of bList) {
              const st = String((b as any)?.status || '');
              const mw = st.match(/^774[12]_(\d+)$/);
              if (mw) {
                wingStacks = Number(mw[1]);
                break;
              }
            }
            if (wingStacks < 12) {
              isReady = false;
              resolvedRecast = 'wings<12';
            }
          }
          return {
            found: true,
            isReady,
            recast: resolvedRecast,
            name: s.name || '',
            summonId: String(s.id || ''),
            resolvedSlot,
          };
        }
      }

      // Fallback O(1) DOM attribute check (GBF .lis-summon uses 1-based pos="1..6"; never use :nth-child because .prt-list-top is child #1!)
      const allDomSummons = Array.from(document.querySelectorAll('.prt-summon-list .lis-summon, .lis-summon')) as HTMLElement[];
      const domEl = (
        (resolvedSlot === 6
          ? document.querySelector('.lis-summon.supporter, .lis-summon[pos="6"]')
          : document.querySelector(`.lis-summon[pos="${resolvedSlot}"]`)) ||
        allDomSummons[resolvedSlot - 1]
      ) as HTMLElement | null;
      if (domEl) {
        const recastAttr = domEl.getAttribute('summon-recast') || domEl.getAttribute('recast') || '';
        const summonName = domEl.getAttribute('summon-name') || '';
        const isUnavailable =
          domEl.classList.contains('btn-summon-unavailable') ||
          domEl.classList.contains('off') ||
          domEl.classList.contains('disabled') ||
          (recastAttr !== '' && recastAttr !== '0');
        const isAvailable = domEl.classList.contains('btn-summon-available') || domEl.classList.contains('on');
        if (isUnavailable && !isAvailable) {
          return { found: true, isReady: false, recast: recastAttr || 'unavailable', name: summonName, summonId: '', resolvedSlot };
        }
      }

      return { found: false, isReady: null, recast: '', name: '', summonId: '', resolvedSlot: targetSlot };
    }, slot, targetName).catch(() => ({ found: false, isReady: null, recast: '', name: '', summonId: '', resolvedSlot: slot }));

    if (jsSummonCheck.resolvedSlot && jsSummonCheck.resolvedSlot !== slot) {
      slot = jsSummonCheck.resolvedSlot;
      console.log(`[Workflow] Resolved summon "${targetName}" to slot ${slot}`);
    }

    const summonDisplayName = jsSummonCheck.name || preState.abilityName || '';

    if (jsSummonCheck.found && jsSummonCheck.isReady === false) {
      console.log(`[Combat] Summon slot ${slot}${summonDisplayName ? ` ("${summonDisplayName}")` : ''} is on cooldown (${jsSummonCheck.recast} turns left). Skipping.`);
      this.stepMonitor.recordStepReceipt({
        runNumber: runNum,
        stepNumber: stepNum,
        step,
        dynamicName: summonDisplayName,
        status: 'SKIPPED_COOLDOWN',
        verified: true,
        attempts: 1,
        durationMs: Date.now() - stepStart,
        preState,
        networkConfirmed: false,
        stateMutated: false,
        recastTransition: `${jsSummonCheck.recast}->${jsSummonCheck.recast}`,
        reason: `Summon on cooldown (${jsSummonCheck.recast} turns left)`
      });
      return true;
    }

    const maxSummonAttempts = step.retries || (step.ensureCast ? 3 : 2);
    for (let summonAttempt = 1; summonAttempt <= maxSummonAttempts; summonAttempt++) {
      if (this.ctx.state.stopRequested) return false;

      if (summonAttempt > 1) {
        await this.deps.combatResolution.checkAndDismissProcessingTurnPopup();
        await this.deps.combatResolution.dismissCombatDrawersAndPopups();
      }

      // 2. Open summon tray and verify the target card (including Slot 6 supporter) finished fanning out
      const checkSummonTrayOpen = async (targetSlot: number): Promise<boolean> => {
        const geom = await this.page.evaluate((tSlot: number) => {
          const tray = document.querySelector('.prt-command-summon, .btn-command-summon') as HTMLElement | null;
          const c1 = document.querySelector('.lis-summon[pos="1"]') as HTMLElement | null;
          const c2 = document.querySelector('.lis-summon[pos="2"]') as HTMLElement | null;
          const allDom = Array.from(document.querySelectorAll('.prt-summon-list .lis-summon, .lis-summon')) as HTMLElement[];
          const tEl = (
            (tSlot === 6
              ? document.querySelector('.lis-summon.supporter, .lis-summon[pos="6"], .lis-summon[pos="supporter"]')
              : document.querySelector(`.lis-summon[pos="${tSlot}"]`)) ||
            allDom[tSlot - 1]
          ) as HTMLElement | null;
          const r1 = c1 ? c1.getBoundingClientRect() : null;
          const r2 = c2 ? c2.getBoundingClientRect() : null;
          const rt = tEl ? tEl.getBoundingClientRect() : null;
          return {
            hasSummonOnClass: Boolean(
              document.querySelector('.prt-command-summon.summon-on, .btn-command-summon.summon-on') ||
              tray?.classList?.contains('summon-on')
            ),
            slot1Left: r1 ? r1.left : 0,
            slot1Width: r1 ? r1.width : 0,
            slot2Left: r2 ? r2.left : 0,
            slot2Width: r2 ? r2.width : 0,
            targetLeft: rt ? rt.left : undefined,
            targetWidth: rt ? rt.width : undefined
          };
        }, targetSlot).catch(() => null);
        if (!geom) return false;
        return isSummonCardFannedOut({ ...geom, targetSlot });
      };

      let isSummonOpen = await checkSummonTrayOpen(slot);

      if (!isSummonOpen) {
        for (let openTry = 1; openTry <= 4 && !isSummonOpen; openTry++) {
          await this.deps.combatResolution.waitForCombatInputReady(isTurbo ? 350 : 650);

          const hadOpenDrawer = await this.page.evaluate(() => {
            const tray = document.querySelector('.prt-command-summon') as HTMLElement;
            if (tray && tray.classList.contains('summon-on') && tray.offsetParent !== null) return false;
            const back = document.querySelector('.btn-command-back.display-on, .btn-command-back') as HTMLElement;
            if (back && back.offsetParent !== null && window.getComputedStyle(back).display !== 'none') {
              const $ = (window as any).$ || (window as any).Zepto;
              if ($) $(back).trigger('tap');
              else back.click();
              return true;
            }
            return false;
          }).catch(() => false);

          if (hadOpenDrawer) {
            await new Promise(r => setTimeout(r, isTurbo ? 90 : 160));
          }

          const summonTrayBtn = await this.page.waitForSelector('.prt-list-top.btn-command-summon:not(.summon-on), .btn-command-summon', { visible: true, timeout: isTurbo ? 500 : 900 }).catch(() => null);
          if (summonTrayBtn) {
            await humanizedClick(this.page, summonTrayBtn).catch(() => null);
            await new Promise(r => setTimeout(r, isTurbo ? 120 : 200));
            await summonTrayBtn.evaluate((el: any) => {
              const tray = document.querySelector('.prt-command-summon') as HTMLElement | null;
              const c1 = document.querySelector('.lis-summon[pos="1"]') as HTMLElement | null;
              const c2 = document.querySelector('.lis-summon[pos="2"]') as HTMLElement | null;
              const spreadOpen = Boolean(
                c1 &&
                c2 &&
                c1.getBoundingClientRect().width > 0 &&
                c2.getBoundingClientRect().width > 0 &&
                c2.getBoundingClientRect().left - c1.getBoundingClientRect().left >= 35
              );
              if (spreadOpen || tray?.classList.contains('summon-on')) return;
              const $ = (window as any).$ || (window as any).Zepto;
              if ($) $(el).trigger('tap');
              else el.click();
            }).catch(() => null);
          }

          const openDeadline = Date.now() + (isTurbo ? 750 : 1400);
          while (Date.now() < openDeadline) {
            isSummonOpen = await checkSummonTrayOpen(slot);
            if (isSummonOpen) break;
            await new Promise(r => setTimeout(r, 50));
          }
        }
        // Let the summon tray slide-in transition finish and prevent horizontal viewport shift
        if (isSummonOpen) {
          await new Promise(r => setTimeout(r, isTurbo ? 180 : 320));
          await this.page.evaluate(() => {
            if (window.scrollX !== 0) window.scrollTo(0, window.scrollY);
          }).catch(() => null);
        }
      }

      if (!isSummonOpen) {
        if (summonAttempt < maxSummonAttempts) {
          console.warn(`[Enforcer] Summon tray did not open for slot ${slot} on attempt ${summonAttempt}/${maxSummonAttempts}; retrying...`);
          await new Promise(r => setTimeout(r, isTurbo ? 150 : 280));
          continue;
        }
        break;
      }

      // 3. Locate EXACT target summon slot button.
      // CRITICAL: NEVER include `.lis-summon:nth-child(N)` in a comma-separated querySelector!
      // In GBF's `.prt-summon-list`, child #1 is `.prt-list-top`, so `.lis-summon[pos="1"]` IS `:nth-child(2)`!
      // A comma selector `.lis-summon[pos="2"], .lis-summon:nth-child(2)` matches DOM-order first and ALWAYS returns pos="1"!
      const exactSummonSelector = slot === 6
        ? `.lis-summon.supporter, .lis-summon[pos="6"], .lis-summon[pos="supporter"], .btn-summon-use[pos="6"], .lis-summon.summon-6`
        : `.lis-summon[pos="${slot}"], .btn-summon-use[pos="${slot}"], .lis-summon.summon-${slot}`;

      let summonSlot: any = await this.page.waitForSelector(exactSummonSelector, { visible: true, timeout: isTurbo ? 900 : 1800 }).catch(() => null);
      if (!summonSlot) {
        const allSummonCards = await this.page.$$('.prt-summon-list .lis-summon, .lis-summon').catch(() => []);
        if (allSummonCards.length >= slot) {
          summonSlot = allSummonCards[slot - 1];
        }
      }

      if (summonSlot) {
        const isUnavailable = await summonSlot.evaluate((el: any) => {
          const recastAttr = el.getAttribute('summon-recast') || el.getAttribute('recast') || '';
          return el.classList.contains('btn-summon-unavailable') ||
                 el.classList.contains('off') ||
                 el.classList.contains('disabled') ||
                 (recastAttr !== '' && recastAttr !== '0');
        }).catch(() => false);

        if (isUnavailable) {
          console.log(`[Combat] Summon slot ${slot} is on cooldown or unavailable. Skipping.`);
          await this.deps.combatResolution.dismissCombatDrawersAndPopups();
          this.stepMonitor.recordStepReceipt({
            runNumber: runNum,
            stepNumber: stepNum,
            step,
            dynamicName: summonDisplayName,
            status: 'SKIPPED_COOLDOWN',
            verified: true,
            attempts: summonAttempt,
            durationMs: Date.now() - stepStart,
            preState,
            networkConfirmed: false,
            stateMutated: false,
            reason: `Summon slot ${slot} unavailable in tray`
          });
          return true;
        }

        const targetNet = step.waitForNetwork || 'summon_result.json';

        // Tap the exact summon card by summon-id / img src / pos attribute directly in DOM
        const tappedCardInfo = await this.page.evaluate(
          (targetSlot: number, sumId: string) => {
            const allCards = Array.from(document.querySelectorAll('.prt-summon-list .lis-summon, .lis-summon')) as HTMLElement[];
            let card: HTMLElement | null = null;
            if (targetSlot === 6) {
              card =
                (document.querySelector('.lis-summon.supporter, .lis-summon[pos="6"], .lis-summon[pos="supporter"]') as HTMLElement | null) ||
                allCards[5] ||
                null;
            } else {
              if (sumId) {
                card =
                  allCards.find(
                    el =>
                      el.getAttribute?.('summon-id') === sumId ||
                      Boolean(el.querySelector?.('img')?.getAttribute('src')?.includes(sumId))
                  ) || null;
              }
              if (!card) {
                card =
                  (document.querySelector(`.lis-summon[pos="${targetSlot}"]`) as HTMLElement | null) ||
                  allCards[targetSlot - 1] ||
                  null;
              }
            }
            if (!card) return { tapped: false, pos: '', matchedById: false };
            const $ = (window as any).$ || (window as any).Zepto;
            if ($) $(card).trigger('tap');
            else card.click();
            return {
              tapped: true,
              pos: card.getAttribute('pos') || '',
              matchedById: Boolean(sumId && (card.getAttribute('summon-id') === sumId || card.querySelector('img')?.getAttribute('src')?.includes(sumId))),
            };
          },
          slot,
          jsSummonCheck.summonId || ''
        ).catch(() => ({ tapped: false, pos: '', matchedById: false }));

        if (tappedCardInfo.tapped) {
          console.log(`[Combat] 🔮 Selected summon card pos=${tappedCardInfo.pos || slot}${tappedCardInfo.matchedById ? ' (ID matched)' : ''}${summonDisplayName ? ` -> "${summonDisplayName}"` : ''}`);
        }

        // Wait dynamically for popup render before resorting to physical click fallback (prevents double-tap collision under lag)
        const popupOpenedByTap = await this.page.waitForFunction(() => {
          const pop = (
            document.querySelector('.pop-summon-detail') ||
            document.querySelector('.pop-usual.pop-show') ||
            document.querySelector('#pop .btn-usual-ok.btn-summon-use')
          ) as HTMLElement | null;
          if (!pop) return false;
          const style = window.getComputedStyle(pop);
          const rect = pop.getBoundingClientRect();
          return style.display !== 'none' && style.visibility !== 'hidden' && rect.height > 0;
        }, { timeout: isTurbo ? 450 : 750 }).then(() => true).catch(() => false);

        if (!popupOpenedByTap && (await checkSummonTrayOpen(slot))) {
          await humanizedClick(this.page, summonSlot).catch(() => null);
          await new Promise(r => setTimeout(r, isTurbo ? 180 : 280));
        }

        // 4. Verify the opened summon detail popup matches the intended summon before clicking Call/OK
        if (summonDisplayName) {
          const popupMismatch = await this.page.evaluate((expectedName: string) => {
            const pop = (
              document.querySelector('.pop-summon-detail') ||
              document.querySelector('.pop-usual.pop-show')
            ) as HTMLElement | null;
            if (!pop) return null;
            const style = window.getComputedStyle(pop);
            if (style.display === 'none' || style.visibility === 'hidden' || pop.getBoundingClientRect().height <= 0) return null;
            const txt = (pop.textContent || '').trim();
            if (!txt) return null;
            if (txt.toLowerCase().includes(expectedName.toLowerCase())) return null;
            const titleEl = pop.querySelector('.txt-popup-header, .prt-summon-name, .txt-summon-name, .prt-popup-header');
            return (titleEl?.textContent || txt.slice(0, 60)).trim() || 'unknown';
          }, summonDisplayName).catch(() => null);

          if (popupMismatch) {
            console.warn(`[Enforcer] ⚠️ Summon popup mismatch! Expected "${summonDisplayName}" (slot ${slot}) but popup showed "${popupMismatch}". Cancelling...`);
            await this.page.evaluate(() => {
              const cancel = document.querySelector('.pop-summon-detail .btn-usual-cancel, .pop-usual.pop-show .btn-usual-cancel, #pop .btn-usual-cancel') as HTMLElement | null;
              if (cancel) {
                const $ = (window as any).$ || (window as any).Zepto;
                if ($) $(cancel).trigger('tap');
                else cancel.click();
              }
            }).catch(() => null);
            await new Promise(r => setTimeout(r, 200));
            if (summonAttempt < maxSummonAttempts) continue;
            return false;
          }
        }

        // 5. Click Call confirmation button inside the summon detail popup (never bare .btn-summon-use which matches tray cards)
        const okBtn = await this.page.waitForSelector(
          '.btn-usual-ok.btn-summon-use, .pop-summon-detail .btn-usual-ok, .pop-usual.pop-show .btn-usual-ok, #pop .btn-usual-ok, .btn-call, .se-summon-call',
          { visible: true, timeout: isTurbo ? 1200 : 2500 }
        ).catch(() => null);

        if (!okBtn) {
          await this.deps.combatResolution.dismissCombatDrawersAndPopups();
          if (summonAttempt < maxSummonAttempts) {
            console.warn(`[Enforcer] Summon slot ${slot} detail popup did not open on attempt ${summonAttempt}/${maxSummonAttempts}; retrying...`);
            continue;
          }
          if (step.optional) {
            console.log(`[Combat] Optional summon slot ${slot} popup did not open; skipping.`);
            this.stepMonitor.recordStepReceipt({
              runNumber: runNum,
              stepNumber: stepNum,
              step,
              dynamicName: summonDisplayName,
              status: 'SKIPPED_OPTIONAL',
              verified: true,
              attempts: summonAttempt,
              durationMs: Date.now() - stepStart,
              preState,
              networkConfirmed: false,
              stateMutated: false,
              reason: 'Optional summon popup did not open'
            });
            return true;
          }
          return false;
        }

        // Arm network listener right before dispatching Call so popup-open failures never leak listeners
        const netPromise = this.deps.combatResolution.waitForNetworkResponseAndPayload(targetNet, isTurbo ? 3000 : 5000);
        await humanizedClick(this.page, okBtn).catch(() => null);
        await new Promise(r => setTimeout(r, isTurbo ? 130 : 200));
        await okBtn.evaluate((el: any) => {
          const rect = typeof el.getBoundingClientRect === 'function' ? el.getBoundingClientRect() : null;
          const style = window.getComputedStyle(el);
          if (el.offsetParent === null || style.display === 'none' || style.visibility === 'hidden' || (rect && rect.height <= 0)) {
            return;
          }
          const $ = (window as any).$ || (window as any).Zepto;
          if ($) $(el).trigger('tap');
          else el.click();
        }).catch(() => null);

        console.log(`[Combat] 🔮 Invoked Summon Slot ${slot}. Awaiting resolution...`);
        const netRes = await netPromise;

        if (netRes.isPopupLockout && summonAttempt < maxSummonAttempts) {
          console.warn(`[Enforcer] 🔄 Server lockout popup on Summon Slot ${slot} (attempt ${summonAttempt}/${maxSummonAttempts}); dismissing & retrying...`);
          await this.deps.combatResolution.checkAndDismissProcessingTurnPopup();
          await new Promise(r => setTimeout(r, isTurbo ? 120 : 220));
          continue;
        }

        let summonDmg = 0;
        let summonHonors = 0;
        if (netRes.json) {
          summonDmg = CombatResolutionService.extractTurnDamage(netRes.json);
          if (summonDmg > 0) {
            summonHonors = Math.floor(summonDmg / 100);
            this.ctx.state.currentScore += summonHonors;
          }

          const summonOutcome = this.deps.combatResolution.recordServerPayloadOutcome(netRes.json, `Summon Slot ${slot}`);
          if (summonOutcome.battleEnded || this.ctx.state.serverBattleEnded) {
            this.stepMonitor.recordStepReceipt({
              runNumber: runNum,
              stepNumber: stepNum,
              step,
              dynamicName: summonDisplayName,
              status: netRes.resolved ? 'CONFIRMED_NETWORK' : 'CONFIRMED_STATE_MUTATION',
              verified: true,
              attempts: summonAttempt,
              durationMs: Date.now() - stepStart,
              damageDealt: summonDmg,
              honorsGained: summonHonors,
              preState,
              networkConfirmed: netRes.resolved,
              stateMutated: true,
              reason: 'Boss defeated by summon (server confirmed)'
            });
            if (isTripleZeroIdentity({ id: jsSummonCheck.summonId, name: summonDisplayName })) {
              this.ctx.state.tripleZeroCallsThisBattle = (this.ctx.state.tripleZeroCallsThisBattle || 0) + 1;
            }
            console.log(
              `[Combat] 🏆 Boss defeated by Summon Slot ${slot} (server confirmed: ${summonOutcome.reason || this.ctx.state.serverBattleEndedReason || 'ended'}). Skipping remaining animation...`
            );
            return true;
          }
        }

        // 5. Advance CreateJS tweens naturally (without forcing stage.gGameStatus.lock = false)
        // until the summon animation settles so subsequent summons or skills open their trays cleanly.
        const summonSettleStart = Date.now();
        const summonSettleTimeout = isTurbo ? 800 : 1800;
        while (Date.now() - summonSettleStart < summonSettleTimeout) {
          const summonAnimCfg = getAnimationSpeedupSettings();
          const summonSettled = await this.page.evaluate((allowSpeedup: boolean, tickMs: number) => {
            if (allowSpeedup) {
              const cjs = (window as any).createjs;
              if (cjs?.Tween?.tick) {
                cjs.Tween.tick(tickMs, false);
              }
            }
            const pop = document.querySelector('.pop-summon-detail, .pop-usual.pop-show, .prt-popup-header .btn-close') as HTMLElement | null;
            if (pop && pop.offsetParent !== null) {
              const close = pop.querySelector('.btn-close, .btn-usual-ok, .btn-usual-cancel') as HTMLElement | null;
              if (close && typeof close.click === 'function') close.click();
            }
            const stage = (window as any).stage;
            const gStatus = stage?.gGameStatus;
            const pJsn = stage?.pJsnData;
            const isDefeated = gStatus?.win || pJsn?.is_clear || pJsn?.finish;
            const inputUnlocked = !gStatus?.lock && !gStatus?.btn_lock && !gStatus?.attacking;
            return Boolean(isDefeated || inputUnlocked);
          }, summonAnimCfg.enabled, Math.round(1500 * summonAnimCfg.tickScale)).catch(() => true);

          if (summonSettled) break;
          await new Promise(r => setTimeout(r, 45));
        }

        await this.deps.combatResolution.waitForCombatInputReady(isTurbo ? 350 : 1500);

        if (!netRes.resolved && !this.ctx.state.serverBattleEnded && !(await this.deps.combatResolution.isBattleEnded())) {
          const summonMutated = await this.page.evaluate((targetSlot: number, prevRecast: string) => {
            const stage = (window as any).stage;
            const gStatus = stage?.gGameStatus;
            if (gStatus && (gStatus.summon_enable === 0 || gStatus.summon_enable === false)) return true;
            const sumBtn = document.querySelector('.btn-command-summon') as HTMLElement | null;
            if (sumBtn && sumBtn.classList.contains('summon-off')) return true;
            const rawSum = gStatus?.summon || stage?.pJsnData?.summon;
            const sList = rawSum ? (Array.isArray(rawSum) ? rawSum : Object.values(rawSum)) : [];
            const sObj: any = targetSlot === 6
              ? (gStatus?.supporter || stage?.pJsnData?.supporter)
              : (sList.find((x: any) => Number(x?.pos) === targetSlot) || sList[targetSlot - 1]);
            const curRecast = sObj && sObj.recast !== undefined ? String(sObj.recast) : '';
            if (curRecast !== '' && curRecast !== '0' && curRecast !== prevRecast) return true;
            return false;
          }, slot, preState.recast || '0').catch(() => false);

          if (!summonMutated && summonDmg === 0) {
            await this.deps.combatResolution.dismissCombatDrawersAndPopups();
            if (summonAttempt < maxSummonAttempts) {
              console.warn(`[Enforcer] Summon slot ${slot} cast not acknowledged by server on attempt ${summonAttempt}/${maxSummonAttempts}; retrying...`);
              await new Promise(r => setTimeout(r, isTurbo ? 150 : 280));
              continue;
            }
            if (!step.optional) {
              this.stepMonitor.recordStepReceipt({
                runNumber: runNum,
                stepNumber: stepNum,
                step,
                dynamicName: summonDisplayName,
                status: 'FAILED_TIMEOUT',
                verified: false,
                attempts: summonAttempt,
                durationMs: Date.now() - stepStart,
                preState,
                networkConfirmed: false,
                stateMutated: false,
                reason: `Summon slot ${slot} unacknowledged after Click`
              });
              return false;
            }
          }
        }

        const postState = await this.stepMonitor.captureCombatSnapshot({ summonSlot: slot });
        const recastBefore = preState.recast || '0';
        const recastAfter = postState.recast || (netRes.resolved ? 'cast' : '0');

        this.stepMonitor.recordStepReceipt({
          runNumber: runNum,
          stepNumber: stepNum,
          step,
          dynamicName: summonDisplayName || postState.abilityName,
          status: netRes.resolved ? 'CONFIRMED_NETWORK' : 'CONFIRMED_STATE_MUTATION',
          verified: true,
          attempts: summonAttempt,
          durationMs: Date.now() - stepStart,
          damageDealt: summonDmg,
          honorsGained: summonHonors,
          preState,
          postState,
          networkConfirmed: netRes.resolved,
          stateMutated: recastAfter !== recastBefore || summonDmg > 0,
          recastTransition: `${recastBefore}->${recastAfter}`
        });

        if (
          (netRes.resolved || recastAfter !== recastBefore || summonDmg > 0) &&
          isTripleZeroIdentity({ id: jsSummonCheck.summonId, name: summonDisplayName || postState.abilityName })
        ) {
          this.ctx.state.tripleZeroCallsThisBattle = (this.ctx.state.tripleZeroCallsThisBattle || 0) + 1;
        }

        await this.deps.combatResolution.getAndLogEnemyHp(`Summon Slot ${slot}`);
        return true;
      }
    }

    if (step.optional) {
      console.log(`[Combat] Optional summon slot ${slot} skipped.`);
      this.stepMonitor.recordStepReceipt({
        runNumber: runNum,
        stepNumber: stepNum,
        step,
        dynamicName: summonDisplayName,
        status: 'SKIPPED_OPTIONAL',
        verified: true,
        attempts: maxSummonAttempts,
        durationMs: Date.now() - stepStart,
        preState,
        networkConfirmed: false,
        stateMutated: false,
        reason: 'Optional summon slot skipped'
      });
      return true;
    }

    this.stepMonitor.recordStepReceipt({
      runNumber: runNum,
      stepNumber: stepNum,
      step,
      dynamicName: summonDisplayName,
      status: 'FAILED_TIMEOUT',
      verified: false,
      attempts: maxSummonAttempts,
      durationMs: Date.now() - stepStart,
      preState,
      networkConfirmed: false,
      stateMutated: false,
      reason: `Failed to locate or invoke Summon Slot ${slot}`
    });
    return false;
  }


  // Bagian ini mengatur kontrol tombol Auto, Guard, dan loop Smart Full Auto per turn.
  /**
   * Toggles native GBF Full Auto / Semi Auto.
   * When `step.timeoutMs > 10000` is provided, waits patiently until the battle concludes
   * so native Full Auto can finish multi-turn fights (e.g. GW NM150) before `confirm_result`.
   * When `step.reloadAfterAttack === true`, automatically refreshes (F5) right after each
   * `normal_attack_result.json` network confirmation and re-enables Full Auto for the next turn.
   */
  public async handleAuto(step: WorkflowStep): Promise<boolean> {
    const clickFullAutoButton = async (): Promise<boolean> => {
      await this.deps.combatResolution.dismissCombatDrawersAndPopups();
      await this.deps.combatResolution.waitForCombatInputReady(4500);

      const autoBtn = await this.page
        .waitForSelector('.btn-auto', { visible: true, timeout: 6000 })
        .catch(() => null);
      if (!autoBtn) {
        return await this.deps.combatResolution.isBattleEnded();
      }

      const alreadyOn = await this.page
        .evaluate(() => {
          const btn = document.querySelector('.btn-auto') as HTMLElement | null;
          if (!btn) return false;
          return btn.classList.contains('on') || btn.classList.contains('active');
        })
        .catch(() => false);

      if (!alreadyOn) {
        await humanizedClick(this.page, autoBtn).catch(() => null);
      }
      return true;
    };

    const reloadAfterAttack = Boolean(step.reloadAfterAttack);
    const postAttackDelayMs = step.delayAfterMs !== undefined ? Math.max(150, step.delayAfterMs) : 400;

    let attackFiredCount = 0;
    let reloadedForAttackCount = 0;
    const onResponse = (res: any) => {
      try {
        if (res && typeof res.url === 'function' && res.url().includes('normal_attack_result.json') && res.status() === 200) {
          attackFiredCount++;
        }
      } catch {}
    };

    if (reloadAfterAttack) {
      this.page.on('response', onResponse);
    }

    try {
      const clicked = await clickFullAutoButton();
      if (!clicked) return false;

      const waitMs = step.timeoutMs && step.timeoutMs > 10000 ? step.timeoutMs : (reloadAfterAttack ? 600000 : 0);
      if (waitMs > 0) {
        const start = Date.now();
        console.log(
          `[Combat] 🤖 Native Full Auto enabled${reloadAfterAttack ? ' (FA Refresh ON: F5 after each Attack)' : ''}. Waiting for battle to conclude (max ${Math.round(waitMs / 1000)}s)...`
        );

        while (Date.now() - start < waitMs) {
          if (this.ctx.state.stopRequested) return false;
          if (this.ctx.template.stopOnCaptcha !== false) {
            await this.ctx.sentinel.assertSafe();
          }

          if (await this.deps.combatResolution.isBattleEnded()) {
            console.log(`[Combat] 🏆 Native Full Auto battle concluded in ${((Date.now() - start) / 1000).toFixed(1)}s!`);
            return true;
          }

          const hash = await this.page.evaluate(() => window.location.hash).catch(() => '');
          if (hash && !/^#(raid(_multi|_semi)?|battle)\/\d+/.test(hash) && !hash.includes('replicard/battle')) {
            console.log(`[Combat] 🏆 Native Full Auto transitioned to ${hash} in ${((Date.now() - start) / 1000).toFixed(1)}s!`);
            return true;
          }

          if (reloadAfterAttack && attackFiredCount > reloadedForAttackCount) {
            reloadedForAttackCount = attackFiredCount;
            console.log(`[Combat] 🔄 [FA Refresh] Attack #${reloadedForAttackCount} confirmed by server. Reloading (F5) in ${postAttackDelayMs}ms...`);
            await new Promise(r => setTimeout(r, postAttackDelayMs));

            await Promise.all([
              this.page.waitForNavigation({ waitUntil: 'domcontentloaded', timeout: 8000 }).catch(() => null),
              this.page.evaluate(() => location.reload()).catch(() => null),
            ]);

            const mountResult = await this.deps.combatResolution.waitForBattleToMountOrResult(10000);
            await this.deps.combatResolution.checkAndDismissProcessingTurnPopup();

            if (mountResult === 'RESULT' || (await this.deps.combatResolution.isBattleEnded())) {
              console.log(`[Combat] 🏆 Native Full Auto battle concluded after Refresh #${reloadedForAttackCount} (${((Date.now() - start) / 1000).toFixed(1)}s)!`);
              return true;
            }

            const postReloadHash = await this.page.evaluate(() => window.location.hash).catch(() => '');
            if (postReloadHash && !/^#(raid(_multi|_semi)?|battle)\/\d+/.test(postReloadHash) && !postReloadHash.includes('replicard/battle')) {
              console.log(`[Combat] 🏆 Native Full Auto transitioned to ${postReloadHash} after Refresh #${reloadedForAttackCount}!`);
              return true;
            }

            // Re-enable Full Auto on the reloaded turn
            await clickFullAutoButton();
            console.log(`[Combat] 🤖 [FA Refresh] Re-enabled Native Full Auto after Refresh #${reloadedForAttackCount}.`);
            continue;
          }

          await this.deps.combatResolution.checkAndDismissProcessingTurnPopup();
          await new Promise(r => setTimeout(r, reloadAfterAttack ? 400 : 1500));
        }
        console.warn(`[Combat] ⚠️ Native Full Auto wait timed out after ${Math.round(waitMs / 1000)}s.`);
      }

      return true;
    } finally {
      if (reloadAfterAttack) {
        this.page.off('response', onResponse);
      }
    }
  }

  /**
   * Toggles guard (V2).
   */
  public async handleGuard(step: WorkflowStep): Promise<boolean> {
    const target = step.target || 'all';
    if (target === 'all') {
      const guardAllBtn = await this.page.$('.btn-guard-all');
      if (guardAllBtn) {
        await humanizedClick(this.page, guardAllBtn);
        return true;
      }
    }
    return false;
  }

  /**
   * High-speed optimized Full Auto ("The Full Auto Version of Us").
   */
  public async handleSmartFullAuto(step: WorkflowStep, runNumber: number): Promise<boolean> {
    const maxTurns = step.maxLoops || 25;
    const delayAfterAttack = step.delayAfterMs !== undefined ? step.delayAfterMs : 350;
    const targetChars = step.characters;
    const healHpThreshold = step.healHpThreshold ?? 0.75;
    const minHealHpThreshold = step.minHealHpThreshold ?? 0.60;
    const autoPotionEnabled = step.autoPotion !== false;
    const allowBluePotion = autoPotionEnabled && step.autoBluePotion !== false;
    const allowGreenPotion = autoPotionEnabled && step.autoGreenPotion !== false;
    const bluePotionThreshold = step.bluePotionHpThreshold ?? 0.50;
    const greenPotionThreshold = step.greenPotionHpThreshold ?? 0.45;
    const tacticalMode = step.tacticalSkillsMode ?? (step.skillsTurn1Only === true ? 'turn1_only' : 'smart');
    const tripleZeroSmart = step.tripleZeroSmart !== false;
    const tripleZeroBlackWingMinBuffs = Math.max(1, Number(step.tripleZeroBlackWingMinBuffs ?? DEFAULT_TRIPLE_ZERO_BLACK_WING_MIN_BUFFS) || DEFAULT_TRIPLE_ZERO_BLACK_WING_MIN_BUFFS);
    const vikalaHoldUtopiaTurns = step.vikalaHoldUtopiaTurns !== undefined ? Math.max(0, Number(step.vikalaHoldUtopiaTurns) || 0) : 2;

    let bluePotionExhausted = false;
    let greenPotionExhausted = false;

    console.log(
      `[Workflow] ⚡ [Run ${runNumber}] Initiating Methodological Tactical Auto (max turns: ${maxTurns}, mode: ${tacticalMode}, tripleZero: ${tripleZeroSmart ? `SMART (BlackWing>=${tripleZeroBlackWingMinBuffs} buff/Omen)` : 'OFF'}, autoPotion: ${autoPotionEnabled ? `ON [Blue<${Math.round(bluePotionThreshold * 100)}%, Green<${Math.round(greenPotionThreshold * 100)}%]` : 'OFF'}, post-attack wait: ${delayAfterAttack}ms)...`
    );

    for (let turn = 1; turn <= maxTurns; turn++) {
      if (this.ctx.state.stopRequested) return false;
      if (this.ctx.template.stopOnCaptcha !== false) await this.ctx.sentinel.assertSafe();

      if (await this.deps.combatResolution.isBattleEnded()) {
        console.log(`[Workflow] [Run ${runNumber}] Battle concluded at Turn ${turn}.`);
        return true;
      }

      await this.deps.combatResolution.waitForCombatInputReady(6000);
      if (await this.deps.combatResolution.isBattleEnded()) return true;

      if (turn === 1 && !this.ctx.state.raidStickerSentThisBattle) {
        await this.sendBattleStartRaidSticker();
      }

      let summonUsedThisTurn = false;

      // 1. Check Plain Damage Omen (Priority summon: Beelzebub)
      await this.yieldIfUserIntervening();
      if (this.ctx.state.stopRequested) return false;
      const omenActive = await this.isPlainDamageOmenActive();
      if (omenActive) {
        console.log(`[Workflow] ⚠️ Omen detected: [Deal 1,000,000 Plain Damage]! Checking Beelzebub summon...`);
        const bubsCalled = await this.executeBeelzebubSummonIfAvailable();
        if (bubsCalled) {
          summonUsedThisTurn = true;
          console.log(`[Workflow] 🎉 Beelzebub summon cast! Plain Damage omen canceled.`);
          await this.deps.combatResolution.waitForCombatInputReady(5000);
          if (await this.deps.combatResolution.isBattleEnded()) return true;
        }
      }

      // 2. Quick summon call on Turn 1 if available (holds if Quick Summon is Triple Zero in Black Wing phase)
      let tzPreState = tripleZeroSmart && !summonUsedThisTurn ? await this.inspectTripleZeroState() : null;
      if (turn === 1 && step.quickSummon !== false && !summonUsedThisTurn) {
        const qsReady = await this.page.evaluate(() => {
          const btn = document.querySelector('.btn-quick-summon.qs-ready') as HTMLElement;
          return !!(btn && btn.offsetParent !== null && !btn.classList.contains('disabled'));
        }).catch(() => false);
        if (qsReady) {
          const holdQuickTz = Boolean(
            tripleZeroSmart &&
            tzPreState?.isQuickSummon &&
            (tzPreState.nextWing === 'black' || !tzPreState.isReady || (tzPreState.wingStacks ?? 0) < 12)
          );
          if (holdQuickTz) {
            const holdReason = (tzPreState?.wingStacks ?? 0) < 12
              ? `stack Wing MC baru ${tzPreState?.wingStacks ?? 0}/12`
              : tzPreState?.nextWing === 'black'
                ? `Black Wing / Call #${tzPreState!.nextCallNumber} menunggu semua skill selesai`
                : 'belum siap di-summon';
            console.log(`[Workflow] [Turn ${turn}] ⏳ Quick Summon Triple Zero ditahan (${holdReason}).`);
          } else {
            console.log(`[Workflow] [Turn ${turn}] Invoking Quick Summon...`);
            const qsOk = await this.handleQuickCall({ code: 'quick_call', waitForNetwork: 'summon_result.json' });
            if (qsOk) {
              summonUsedThisTurn = true;
            }
            await logNormalDelay(150, 0.1);
            if (await this.deps.combatResolution.isBattleEnded()) return true;
          }
        }
      }

      // 2b. Triple Zero White Wing (calls 1, 3, 5...): always cast when ready and no priority summon was invoked first
      if (tripleZeroSmart && !summonUsedThisTurn) {
        if (!tzPreState) tzPreState = await this.inspectTripleZeroState();
        const preDecision = evaluateTripleZeroDecision({
          enabled: tripleZeroSmart,
          phase: 'pre_skills',
          found: tzPreState.found,
          isReady: tzPreState.isReady,
          summonUsedThisTurn,
          wingStacks: tzPreState.wingStacks,
          mcBuffsInspected: tzPreState.mcBuffsInspected,
          nextWing: tzPreState.nextWing,
          nextCallNumber: tzPreState.nextCallNumber,
          hasActiveOmen: false,
          enemyBuffCount: 0,
          minEnemyBuffs: tripleZeroBlackWingMinBuffs,
        });
        if (preDecision.shouldCall) {
          console.log(
            `[Workflow] [Turn ${turn}] 🕊️ Triple Zero White Wing (Call #${tzPreState.nextCallNumber}) dipanggil (${preDecision.reason}).`
          );
          const called = await this.invokeTripleZeroSummon(tzPreState.slot, tzPreState.isQuickSummonReady);
          if (called) {
            summonUsedThisTurn = true;
            await logNormalDelay(150, 0.1);
          }
        }
      }

      if (await this.deps.combatResolution.isBattleEnded()) return true;

      // 3. Tactical skills execution (free heal skills fire BEFORE spending limited potions)
      await this.yieldIfUserIntervening();
      if (this.ctx.state.stopRequested) return false;
      const shouldCastSkills = tacticalMode === 'smart' || (tacticalMode === 'turn1_only' && turn === 1);
      if (shouldCastSkills) {
        await this.executeTacticalReadySkills(targetChars, healHpThreshold, minHealHpThreshold, turn, vikalaHoldUtopiaTurns);
      }

      if (await this.deps.combatResolution.isBattleEnded()) return true;

      // 3b. Automatic Green/Blue Potion Emergency Heal (strictly skips Zombified / Strong Armed; never uses Full Elixir)
      await this.yieldIfUserIntervening();
      if (this.ctx.state.stopRequested) return false;
      if (autoPotionEnabled && ((!bluePotionExhausted && allowBluePotion) || (!greenPotionExhausted && allowGreenPotion))) {
        const hpSnap = await this.page.evaluate((blueT: number, antiHealIdList: string[]) => {
          const stage = (window as any).stage;
          const rawPlayers = stage?.gGameStatus?.player?.param || stage?.pJsnData?.player?.param;
          const players = Array.isArray(rawPlayers) ? rawPlayers : (rawPlayers ? Object.values(rawPlayers) : []);
          const frontline = players.slice(0, 4);
          let totalHp = 0;
          let totalMax = 0;
          let hasAnyZombie = false;
          let lowCount = 0;
          let lowestPos = -1;
          let lowestRatio = 1.0;
          let eligibleCount = 0;

          for (let i = 0; i < frontline.length; i++) {
            const p: any = frontline[i];
            if (!p || Number(p.hp) <= 0 || p.alive === 0) continue;
            const cur = Number(p.hp) || 0;
            const max = Number(p.hpmax) || 1;
            const ratio = cur / max;
            totalHp += cur;
            totalMax += max;

            const debuffs = Array.isArray(p?.condition?.debuff) ? p.condition.debuff : [];
            const isZombie = debuffs.some((d: any) => {
              const nm = String(d?.name || '').toLowerCase();
              return nm.includes('zombi') || nm.includes('ゾンビ') || nm.includes('undead') || nm.includes('アンデッド');
            });
            const isStrongArmed = debuffs.some((d: any) => {
              const st = String(d?.status || '').trim();
              const baseSt = st.split('_')[0];
              const nm = String(d?.name || '').toLowerCase();
              return baseSt === '1012' || antiHealIdList.includes(baseSt) || nm.includes('strong armed') || nm.includes('強圧');
            });
            if (isZombie) hasAnyZombie = true;
            if (!isZombie && !isStrongArmed) {
              eligibleCount++;
              if (ratio < Math.min(0.85, blueT + 0.05)) lowCount++;
              if (ratio < lowestRatio) {
                lowestRatio = ratio;
                lowestPos = i;
              }
            }
          }

          return {
            avgHpRatio: totalMax > 0 ? totalHp / totalMax : 1.0,
            hasAnyZombie,
            lowCount,
            lowestPos,
            lowestRatio,
            eligibleCount,
          };
        }, bluePotionThreshold, Array.from(StatusCatalogService.getStatusIdsByEffectTag('anti_heal'))).catch(() => null);

        if (hpSnap && hpSnap.eligibleCount > 0) {
          let healedThisTurn = false;
          if (
            allowBluePotion &&
            !bluePotionExhausted &&
            !hpSnap.hasAnyZombie &&
            (hpSnap.avgHpRatio < bluePotionThreshold || hpSnap.lowCount >= 2)
          ) {
            console.log(
              `[Combat] 🧪 [Turn ${turn}] Party HP low (avg ${Math.round(hpSnap.avgHpRatio * 100)}%, ${hpSnap.lowCount} allies damaged). Using Blue Potion...`
            );
            const res = await this.useBattlePotion('blue');
            if (res === 'USED') {
              healedThisTurn = true;
              console.log(`[Combat] 💚 [Turn ${turn}] Blue Potion consumed successfully.`);
            } else if (res === 'OUT_OF_STOCK') {
              bluePotionExhausted = true;
              console.log(`[Combat] ℹ️ [Turn ${turn}] Blue Potion exhausted for this battle.`);
            }
          }

          if (
            !healedThisTurn &&
            allowGreenPotion &&
            !greenPotionExhausted &&
            hpSnap.lowestPos !== -1 &&
            hpSnap.lowestRatio < greenPotionThreshold
          ) {
            console.log(
              `[Combat] 🧪 [Turn ${turn}] Character ${hpSnap.lowestPos + 1} HP critical (${Math.round(hpSnap.lowestRatio * 100)}%). Using Green Potion...`
            );
            const res = await this.useBattlePotion('green', hpSnap.lowestPos);
            if (res === 'USED') {
              console.log(`[Combat] 💚 [Turn ${turn}] Green Potion consumed on Character ${hpSnap.lowestPos + 1}.`);
            } else if (res === 'OUT_OF_STOCK') {
              greenPotionExhausted = true;
              console.log(`[Combat] ℹ️ [Turn ${turn}] Green Potion exhausted for this battle.`);
            }
          }

          // 3b-ii. Proactive potion using learned Boss Intel before crossing lethal HP triggers or full-diamond CT
          if (
            !healedThisTurn &&
            ((!bluePotionExhausted && allowBluePotion && !hpSnap.hasAnyZombie) || (!greenPotionExhausted && allowGreenPotion))
          ) {
            const bossSnap = await this.page.evaluate(() => {
              const stage = (window as any).stage;
              const rawBosses = stage?.gGameStatus?.boss?.param || stage?.pJsnData?.boss?.param || [];
              const bosses = Array.isArray(rawBosses) ? rawBosses : Object.values(rawBosses || {});
              const b = bosses.find((x: any) => x && Number(x.hp) > 0) || bosses[0];
              if (!b) return null;
              const nameObj = b.name;
              const name = typeof nameObj === 'object' && nameObj ? String(nameObj.en || nameObj.ja || '').trim() : String(nameObj || '').trim();
              const hpMax = Math.max(1, Number(b.hpmax) || 1);
              const hpPct = Math.round((Number(b.hp || 0) / hpMax) * 100);
              const recast = b.recast !== undefined && b.recast !== null ? Number(b.recast) : -1;
              const recastMax = b.recastmax !== undefined && b.recastmax !== null ? Number(b.recastmax) : 0;
              const flag = b.modeflag ?? b.mode_flag ?? b.mode;
              const mode = flag === 2 || flag === '2' ? 'overdrive' : flag === 3 || flag === '3' ? 'break' : 'normal';
              const rawPlayers = stage?.gGameStatus?.player?.param || stage?.pJsnData?.player?.param || [];
              const players = Array.isArray(rawPlayers) ? rawPlayers.slice(0, 4) : Object.values(rawPlayers || {}).slice(0, 4);
              let minHp = Infinity;
              let minPos = -1;
              let dangerCount = 0;
              players.forEach((p: any, i: number) => {
                if (!p || p.alive === 0) return;
                const cur = Number(p.hp || 0);
                if (cur > 0 && cur < minHp) {
                  minHp = cur;
                  minPos = p.pos !== undefined ? Number(p.pos) : i;
                }
              });
              return { name, hpPct, recast, recastMax, mode, minHp, minPos, dangerCount, players: players.map((p: any) => Number(p?.hp || 0)) };
            }).catch(() => null);

            if (bossSnap && bossSnap.name && bossSnap.minPos !== -1) {
              const intel = BossIntelService.getProfile(bossSnap.name);
              const upcoming = BossIntelService.findUpcomingLethalTrigger(
                intel,
                bossSnap.hpPct,
                bossSnap.recast,
                bossSnap.recastMax,
                bossSnap.mode as any
              );
              if (upcoming && upcoming.avgMaxCharHpDrop > 0) {
                const dangerSlots = bossSnap.players.filter((hpVal: number) => hpVal > 0 && hpVal <= upcoming.avgMaxCharHpDrop * 1.05).length;
                if (dangerSlots >= 2 && allowBluePotion && !bluePotionExhausted && !hpSnap.hasAnyZombie) {
                  console.log(
                    `[Combat] 🧠 Boss Intel [Turn ${turn}]: Mendekati "${upcoming.attackName}" (est. -${upcoming.avgMaxCharHpDrop.toLocaleString()} HP). Minum Blue Potion pencegahan...`
                  );
                  const res = await this.useBattlePotion('blue');
                  if (res === 'OUT_OF_STOCK') bluePotionExhausted = true;
                } else if (dangerSlots >= 1 && allowGreenPotion && !greenPotionExhausted && bossSnap.minHp <= upcoming.avgMaxCharHpDrop * 1.05) {
                  console.log(
                    `[Combat] 🧠 Boss Intel [Turn ${turn}]: Mendekati "${upcoming.attackName}" (est. -${upcoming.avgMaxCharHpDrop.toLocaleString()} HP). Minum Green Potion di Slot ${bossSnap.minPos + 1}...`
                  );
                  const res = await this.useBattlePotion('green', bossSnap.minPos);
                  if (res === 'OUT_OF_STOCK') greenPotionExhausted = true;
                }
              }
            }
          }
        }
      }

      if (await this.deps.combatResolution.isBattleEnded()) return true;

      // 3c. Triple Zero Black Wing (calls 2, 4, 6...): evaluated ONLY AFTER all character skills have finished
      await this.yieldIfUserIntervening();
      if (this.ctx.state.stopRequested) return false;
      if (tripleZeroSmart && !summonUsedThisTurn) {
        const tzPostState = await this.inspectTripleZeroState();
        if (tzPostState.found && tzPostState.isReady && tzPostState.nextWing === 'black') {
          const threatSnap = await this.inspectEnemyOmenAndBuffs();
          const postDecision = evaluateTripleZeroDecision({
            enabled: tripleZeroSmart,
            phase: 'post_skills',
            found: tzPostState.found,
            isReady: tzPostState.isReady,
            summonUsedThisTurn,
            wingStacks: tzPostState.wingStacks,
            mcBuffsInspected: tzPostState.mcBuffsInspected,
            nextWing: tzPostState.nextWing,
            nextCallNumber: tzPostState.nextCallNumber,
            hasActiveOmen: threatSnap.hasActiveOmen,
            enemyBuffCount: threatSnap.enemyBuffCount,
            minEnemyBuffs: tripleZeroBlackWingMinBuffs,
          });
          if (postDecision.shouldCall) {
            console.log(
              `[Workflow] [Turn ${turn}] 🖤 Triple Zero Black Wing (Call #${tzPostState.nextCallNumber}) dipanggil setelah semua skill selesai (${postDecision.reason}).`
            );
            const called = await this.invokeTripleZeroSummon(tzPostState.slot, tzPostState.isQuickSummonReady);
            if (called) {
              summonUsedThisTurn = true;
              await logNormalDelay(150, 0.1);
            }
          } else {
            console.log(
              `[Workflow] [Turn ${turn}] ⏳ Menahan Triple Zero Black Wing (Call #${tzPostState.nextCallNumber}): ${postDecision.reason}.`
            );
          }
        }
      }

      if (await this.deps.combatResolution.isBattleEnded()) return true;

      // 4. Attack dispatch
      console.log(`[Workflow] [Turn ${turn}] Dispatching Attack command...`);
      const attackDispatched = await this.handleAttack({
        code: 'attack',
        waitForNetwork: 'normal_attack_result.json'
      });

      if (!attackDispatched && !(await this.deps.combatResolution.isBattleEnded())) {
        console.warn(`[Workflow] [Turn ${turn}] Attack dispatch failed or unconfirmed.`);
      }

      // 5. Post-attack delay
      if (delayAfterAttack > 0) {
        await new Promise(r => setTimeout(r, delayAfterAttack));
      }

      // 6. Fast animation cancel via reload (F5)
      console.log(`[Workflow] [Turn ${turn}] Reloading (F5) to cancel attack animation...`);
      await this.handleReload({ code: 'reload' });

      await logNormalDelay(150, 0.1);

      if (await this.deps.combatResolution.isBattleEnded()) {
        console.log(`[Workflow] [Run ${runNumber}] Boss defeated after Turn ${turn}!`);
        return true;
      }
    }

    return true;
  }

  // [Fixed] Bagian ini mengatur prioritas skill taktis Smart Full Auto (Ulfhedinn C1 terakhir,
  // Vikala Utopia, Battleheart Lvl 5, Rat Shine Hype Lvl 4). Verifikasi: tests/unit/tactical-skill.test.ts
  /**
   * Methodological Tactical Skill Engine for Granblue Fantasy.
   */
  public async executeTacticalReadySkills(
    targetCharacters?: number[],
    healHpThreshold = 0.75,
    minHealHpThreshold = 0.60,
    turn = 1,
    vikalaHoldUtopiaTurns = 2
  ): Promise<void> {
    if (this.ctx.state.stopRequested) return;
    if (await this.deps.combatResolution.isBattleEnded()) return;

    const maxPasses = 5;
    const attemptedKeys = new Set<string>();
    const loggedLockedChars = new Set<number>();
    let activeDrawerChar = -1;

    for (let pass = 1; pass <= maxPasses; pass++) {
      if (await this.yieldIfUserIntervening()) {
        activeDrawerChar = -1;
      }
      if (this.ctx.state.stopRequested) break;
      if (await this.deps.combatResolution.isBattleEnded()) break;

      const scan = await this.page.evaluate(
        (healThresh: number, minHealThresh: number, targetChars?: number[]) => {
          const stage = (window as any).stage;
          const pJsn = stage?.pJsnData;
          const gStatus = stage?.gGameStatus;

          // Prefer live gGameStatus.player.param over initial pJsnData so mid-turn charge bar gains are visible
          const rawPlayers = gStatus?.player?.param || pJsn?.player?.param || [];
          const players: any[] = Array.isArray(rawPlayers) ? rawPlayers : (rawPlayers ? Object.values(rawPlayers) : []);
          let totalHp = 0;
          let totalMaxHp = 0;
          let minHpRatio = 1.0;
          let hasDebuffedAlly = false;

          const frontline = players.slice(0, 4);
          for (const p of frontline) {
            if (p && p.alive !== 0) {
              const cur = Number(p.hp) || 0;
              const max = Number(p.hpmax) || 1;
              const ratio = cur / max;
              totalHp += cur;
              totalMaxHp += max;
              if (ratio < minHpRatio) minHpRatio = ratio;
              if (p.condition?.debuff && Array.isArray(p.condition.debuff) && p.condition.debuff.length > 0) {
                hasDebuffedAlly = true;
              }
            }
          }
          const avgHpRatio = totalMaxHp > 0 ? (totalHp / totalMaxHp) : 1.0;
          const needsHealing = (avgHpRatio < healThresh) || (minHpRatio < minHealThresh) || hasDebuffedAlly;

          interface ScannedTacticalSkill {
            charIndex: number;
            charNum: number;
            slot: number;
            abilityId: string;
            abilityName: string;
            textData: string;
            iconType: number;
            category: 'field' | 'debuff' | 'buff' | 'damage' | 'heal';
            requiresPick: boolean;
            recast: string;
            defaultRecast: string;
            duration: string;
            reqFlag: boolean;
            domRecast: string;
            domUnavailable: boolean;
            domAvailable: boolean;
            charChargeBar: number | null;
          }

          const scanned: ScannedTacticalSkill[] = [];
          const targetSet = (targetChars && targetChars.length > 0)
            ? new Set(targetChars.map(c => Number(c)))
            : null;

          const mapCategory = (abilityNameStr: string, iconType: number): 'field' | 'debuff' | 'buff' | 'damage' | 'heal' => {
            if (/eccentric\s*parade|エキセントリック/i.test(abilityNameStr)) return 'buff';
            if (iconType === 5) return 'field';
            if (iconType === 4) return 'debuff';
            if (iconType === 3) return 'buff';
            if (iconType === 2) return 'heal';
            return 'damage';
          };

          const abilityMap = pJsn?.ability || {};
          const charKeys = Object.keys(abilityMap);

          if (charKeys.length > 0) {
            for (const charKey of charKeys) {
              const charObj = abilityMap[charKey];
              if (!charObj || charObj.alive === 0) continue;
              const charPos = charObj.pos !== undefined ? Number(charObj.pos) : (Number(charKey) - 1);
              const charNum = charPos + 1;

              if (charNum < 1 || charNum > 4) continue;
              if (targetSet && !targetSet.has(charNum)) continue;

              const rawRecastBar = players[charPos]?.recast;
              const charChargeBar = rawRecastBar !== undefined && rawRecastBar !== null && Number.isFinite(Number(rawRecastBar))
                ? Number(rawRecastBar)
                : null;

              const list = charObj.list || {};
              for (const [slotKey, abilityArray] of Object.entries(list) as [string, any][]) {
                const slotNum = Number(slotKey);
                if (slotNum < 1 || slotNum > 4) continue;
                const ab = Array.isArray(abilityArray) ? abilityArray[0] : abilityArray;
                if (!ab) continue;

                const btn = document.querySelector(`.ability-character-num-${charNum}-${slotNum}`) as HTMLElement | null;
                const parentLi = btn ? btn.closest('.lis-ability') as HTMLElement | null : null;
                const domRecast = String(
                  btn?.getAttribute('ability-recast') ||
                  parentLi?.getAttribute('ability-recast') ||
                  ''
                );
                const domUnavailable = Boolean(
                  btn?.classList.contains('btn-ability-unavailable') ||
                  btn?.classList.contains('btn-ability-off') ||
                  btn?.classList.contains('ability-disable') ||
                  btn?.classList.contains('btn-ability-disable') ||
                  btn?.classList.contains('ability-seal') ||
                  btn?.classList.contains('seal') ||
                  parentLi?.classList.contains('btn-ability-unavailable') ||
                  parentLi?.classList.contains('btn-ability-off') ||
                  parentLi?.classList.contains('ability-disable') ||
                  parentLi?.classList.contains('btn-ability-disable') ||
                  parentLi?.classList.contains('ability-seal') ||
                  parentLi?.classList.contains('seal')
                );
                const domAvailable = !domUnavailable && Boolean(
                  btn?.classList.contains('btn-ability-available') ||
                  parentLi?.classList.contains('btn-ability-available')
                );

                const recast = String(ab['ability-recast'] ?? '');
                const defaultRecast = String(ab['recaset-default'] ?? ab['recast-default'] ?? btn?.getAttribute('recaset-default') ?? '');
                const duration = String(ab['duration'] ?? btn?.getAttribute('duration') ?? '');
                const reqFlag = ab['requirement_result_flag'] !== false;
                const abilityNameStr = String(ab['ability-name'] || btn?.getAttribute('ability-name') || '');
                const textData = String(ab['text-data'] || btn?.getAttribute('text-data') || '');
                const iconType = Number(ab['icon-type'] || btn?.getAttribute('icon-type') || '1');
                const category = mapCategory(abilityNameStr, iconType);

                if (category === 'heal' && !needsHealing) continue;

                scanned.push({
                  charIndex: charPos,
                  charNum,
                  slot: slotNum,
                  abilityId: String(ab['ability-id'] || btn?.getAttribute('ability-id') || ''),
                  abilityName: abilityNameStr,
                  textData,
                  iconType,
                  category,
                  requiresPick: ab['type'] === '2' || ab['select_flag'] === 1 || ab['pick_flag'] === 1,
                  recast,
                  defaultRecast,
                  duration,
                  reqFlag,
                  domRecast,
                  domUnavailable,
                  domAvailable,
                  charChargeBar,
                });
              }
            }
          } else {
            for (let c = 1; c <= 4; c++) {
              if (targetSet && !targetSet.has(c)) continue;
              const rawRecastBar = players[c - 1]?.recast;
              const charChargeBar = rawRecastBar !== undefined && rawRecastBar !== null && Number.isFinite(Number(rawRecastBar))
                ? Number(rawRecastBar)
                : null;
              for (let s = 1; s <= 4; s++) {
                const btn = document.querySelector(`.ability-character-num-${c}-${s}`) as HTMLElement | null;
                if (!btn) continue;
                const parentLi = btn.closest('.lis-ability') as HTMLElement | null;
                const domRecast = String(btn.getAttribute('ability-recast') || parentLi?.getAttribute('ability-recast') || '');
                const domUnavailable = Boolean(
                  btn.classList.contains('btn-ability-unavailable') ||
                  btn.classList.contains('btn-ability-off') ||
                  btn.classList.contains('ability-disable') ||
                  btn.classList.contains('btn-ability-disable') ||
                  btn.classList.contains('ability-seal') ||
                  btn.classList.contains('seal') ||
                  parentLi?.classList.contains('btn-ability-unavailable') ||
                  parentLi?.classList.contains('btn-ability-off') ||
                  parentLi?.classList.contains('ability-disable') ||
                  parentLi?.classList.contains('btn-ability-disable') ||
                  parentLi?.classList.contains('ability-seal') ||
                  parentLi?.classList.contains('seal')
                );
                const domAvailable = !domUnavailable && Boolean(
                  btn.classList.contains('btn-ability-available') ||
                  parentLi?.classList.contains('btn-ability-available')
                );
                const abilityNameStr = String(btn.getAttribute('ability-name') || '');
                const textData = String(btn.getAttribute('text-data') || '');
                const iconType = Number(btn.getAttribute('icon-type') || '1');
                const category = mapCategory(abilityNameStr, iconType);

                if (category === 'heal' && !needsHealing) continue;

                scanned.push({
                  charIndex: c - 1,
                  charNum: c,
                  slot: s,
                  abilityId: btn.getAttribute('ability-id') || '',
                  abilityName: abilityNameStr,
                  textData,
                  iconType,
                  category,
                  requiresPick: false,
                  recast: domRecast,
                  defaultRecast: String(btn.getAttribute('recaset-default') || ''),
                  duration: String(btn.getAttribute('duration') || ''),
                  reqFlag: !domUnavailable,
                  domRecast,
                  domUnavailable,
                  domAvailable,
                  charChargeBar,
                });
              }
            }
          }

          const rawFields = gStatus?.field || pJsn?.field || [];
          const fieldList: any[] = Array.isArray(rawFields) ? [...rawFields] : (rawFields && typeof rawFields === 'object' ? Object.values(rawFields) : []);
          const domFieldNodes = document.querySelectorAll('.prt-field-effect, .prt-field-info, .txt-field-name');
          domFieldNodes.forEach(node => {
            const txt = String((node as HTMLElement).innerText || '').trim();
            if (txt) fieldList.push(txt);
          });

          const charConditions: Array<{ charNum: number; alive: boolean; buffs: any[]; debuffs: any[] }> = [];
          for (let ci = 0; ci < Math.min(4, players.length); ci++) {
            const p = players[ci];
            const bRaw = p?.condition?.buff;
            const dRaw = p?.condition?.debuff;
            charConditions.push({
              charNum: ci + 1,
              alive: Boolean(p && Number(p.hp) > 0 && p.alive !== 0),
              buffs: Array.isArray(bRaw) ? bRaw : (bRaw && typeof bRaw === 'object' ? Object.values(bRaw) : []),
              debuffs: Array.isArray(dRaw) ? dRaw : (dRaw && typeof dRaw === 'object' ? Object.values(dRaw) : []),
            });
          }

          return { scanned, needsHealing, avgHpRatio, minHpRatio, activeFields: fieldList, charConditions };
        },
        healHpThreshold,
        minHealHpThreshold,
        targetCharacters
      ).catch(() => ({ scanned: [], needsHealing: false, avgHpRatio: 1, minHpRatio: 1, activeFields: [] as any[], charConditions: [] as Array<{ charNum: number; alive: boolean; buffs: any[]; debuffs: any[] }> }));

      if (!scan.scanned || scan.scanned.length === 0) {
        break;
      }

      const lockedChars = new Set<number>();
      for (let c = 1; c <= 4; c++) {
        const cond = scan.charConditions?.find(x => x.charNum === c);
        const hasExplicitDomAvailableSkill = scan.scanned.some(
          s => s.charNum === c && s.domAvailable && !s.domUnavailable && (s.domRecast === '' || s.domRecast === '0') && (s.recast === '' || s.recast === '0')
        );
        const selfSealSkill = scan.scanned.find(
          s => s.charNum === c && detectSelfSkillSeal(s.abilityName, s.textData)
        );
        const rawRecastStr = selfSealSkill ? (selfSealSkill.domRecast || selfSealSkill.recast) : '';
        const selfSealSkillRecast = rawRecastStr !== '' && Number.isFinite(Number(rawRecastStr))
          ? Number(rawRecastStr)
          : null;
        const selfSealSkillDefaultRecast = selfSealSkill && selfSealSkill.defaultRecast !== '' && Number.isFinite(Number(selfSealSkill.defaultRecast))
          ? Number(selfSealSkill.defaultRecast)
          : null;
        const selfSealSkillDuration = selfSealSkill && selfSealSkill.duration !== '' && Number.isFinite(Number(selfSealSkill.duration))
          ? Number(selfSealSkill.duration)
          : null;
        const lock = isCharacterLockedByUlfhedinn({
          currentTurn: turn,
          ulfhedinnCastTurn: this.ctx.state.ulfhedinnCastTurnByChar?.[c],
          buffs: cond?.buffs,
          debuffs: cond?.debuffs,
          hasExplicitDomAvailableSkill,
          selfSealSkillRecast,
          selfSealSkillDefaultRecast,
          selfSealSkillDuration,
        });
        if (lock.locked) {
          lockedChars.add(c);
          if (!loggedLockedChars.has(c)) {
            loggedLockedChars.add(c);
            console.log(`[Combat] [Turn ${turn}] 🔒 C${c}: ${lock.reason} (melewati semua skill C${c}).`);
          }
        }
      }

      const utopiaState = extractUtopiaRemainingTurns({
        fields: scan.activeFields,
        currentTurn: turn,
        lastUtopiaCastTurn: this.ctx.state.utopiaFieldCastTurn,
      });

      const actionableCandidates = scan.scanned
        .filter(s => !attemptedKeys.has(`${s.charNum}-${s.slot}`))
        .map(s => {
          const chargeBarCost = parseChargeBarCost(s.textData, s.abilityName);
          const sealsSelfSkills = detectSelfSkillSeal(s.abilityName, s.textData);
          return {
            ...s,
            chargeBarCost,
            sealsSelfSkills,
          };
        })
        .filter(s => {
          const charCond = scan.charConditions?.find(x => x.charNum === s.charNum);
          const condCheck = checkSkillConditionRequirement({
            abilityName: s.abilityName,
            textData: s.textData,
            buffs: charCond?.buffs,
            allAllies: scan.charConditions,
          });
          const ready = isTacticalSkillReady({
            recast: s.recast,
            requirementResultFlag: s.reqFlag,
            domRecast: s.domRecast,
            domUnavailable: s.domUnavailable,
            domAvailable: s.domAvailable,
            chargeBarCost: s.chargeBarCost,
            charChargeBar: s.charChargeBar,
            charSkillSealed: lockedChars.has(s.charNum),
            conditionMet: condCheck.met,
          });
          if (!ready) return false;

          const vForm = detectVikalaSkill2Form({ abilityName: s.abilityName, iconType: s.iconType });
          if (!vForm) return true;
          const decision = evaluateVikalaSkill2Decision({
            form: vForm,
            utopiaRemainingTurns: utopiaState.remainingTurns,
            holdThresholdTurns: vikalaHoldUtopiaTurns,
          });
          s.category = decision.categoryOverride;
          if (!decision.shouldCast) {
            console.log(`[Combat] [Turn ${turn}] ⏳ ${s.abilityName || `C${s.charNum}S${s.slot}`}: ${decision.reason}`);
            return false;
          }
          return true;
        });

      if (actionableCandidates.length === 0) {
        break;
      }

      const sortedSkills = sortTacticalSkills(actionableCandidates);
      const passPlan = selectTacticalSkillsForPass(sortedSkills, pass < maxPasses);

      if (pass === 1) {
        console.log(`[Combat] [Turn ${turn}] Tactical Skill Engine: ${passPlan.executeNow.length} actionable skill(s) ready across frontline (HP: ${(scan.avgHpRatio * 100).toFixed(0)}%, Min: ${(scan.minHpRatio * 100).toFixed(0)}%). Executing...`);
      } else {
        console.log(`[Combat] [Turn ${turn}] Tactical Skill Engine (Pass ${pass}): ${passPlan.executeNow.length} skill baru terbuka / menunggu giliran akhir. Executing...`);
      }
      if (passPlan.deferredCount > 0) {
        console.log(`[Combat] [Turn ${turn}] ⏳ Menahan Ulfhedinn C1 ke pass berikutnya agar semua skill lain terpakai lebih dulu.`);
      }

      let castedThisPass = 0;

      for (const skill of passPlan.executeNow) {
        if (await this.yieldIfUserIntervening()) {
          activeDrawerChar = -1;
        }
        if (this.ctx.state.stopRequested) break;
        if (await this.deps.combatResolution.isBattleEnded()) break;

        const charNum = skill.charNum;
        if (lockedChars.has(charNum)) continue;
        const slot = skill.slot;
        const selector = `.ability-character-num-${charNum}-${slot}`;
        attemptedKeys.add(`${charNum}-${slot}`);

        if (activeDrawerChar !== charNum) {
          // Close previously opened character drawer so the 4 character portraits become visible again
          if (activeDrawerChar !== -1) {
            await this.page.evaluate(() => {
              const backBtn = document.querySelector('.btn-command-back.display-on, .btn-command-back') as HTMLElement | null;
              if (backBtn && backBtn.offsetParent !== null && window.getComputedStyle(backBtn).display !== 'none') {
                const $ = (window as any).$ || (window as any).Zepto;
                if ($) $(backBtn).trigger('tap');
                backBtn.click();
              }
            }).catch(() => null);
            const prevCharIdx = charNum - 1;
            const nextCharSelector = `.prt-command-chara[pos="${prevCharIdx}"] .btn-command-character, .lis-character${prevCharIdx}.btn-command-character, .lis-character${prevCharIdx}, div[pos="${prevCharIdx}"].btn-command-character, .btn-command-character[pos="${prevCharIdx}"]`;
            if (typeof (this.page as any).waitForFunction === 'function') {
              await this.page.waitForFunction((sel: string) => {
                const el = document.querySelector(sel) as HTMLElement | null;
                return !!(el && el.offsetParent !== null && window.getComputedStyle(el).display !== 'none');
              }, { timeout: 1200 }, nextCharSelector).catch(() => null);
            } else {
              await new Promise(r => setTimeout(r, 120));
            }
          }

          const charIdx = charNum - 1;
          const charSelector = `.prt-command-chara[pos="${charIdx}"] .btn-command-character, .lis-character${charIdx}.btn-command-character, .lis-character${charIdx}, div[pos="${charIdx}"].btn-command-character, .btn-command-character[pos="${charIdx}"]`;

          const openedInfo = await this.page.evaluate((sel: string) => {
            const el = document.querySelector(sel) as HTMLElement;
            if (el && el.offsetParent !== null) {
              let rect: { x: number; y: number; ox: number; vw: number; vh: number } | null = null;
              if (typeof el.getBoundingClientRect === 'function') {
                const r = el.getBoundingClientRect();
                if (r && r.width > 0 && r.height > 0) {
                  const cx = r.left + r.width / 2;
                  const cy = r.top + r.height / 2;
                  const root = document.querySelector('#wrapper, .contents, .cnt-raid') as HTMLElement | null;
                  const gr = root && typeof root.getBoundingClientRect === 'function' ? root.getBoundingClientRect() : null;
                  const useRoot = Boolean(gr && gr.width >= 240 && cx >= gr.left - 8 && cx <= gr.right + 8);
                  rect = {
                    x: cx,
                    y: cy,
                    ox: useRoot ? Math.max(0, gr!.left) : 0,
                    vw: useRoot ? Math.min(gr!.width, window.innerWidth || gr!.width) : (window.innerWidth || 600),
                    vh: window.innerHeight || 960,
                  };
                }
              }
              const $ = (window as any).$ || (window as any).Zepto;
              if ($) $(el).trigger('tap');
              el.click();
              return { opened: true, rect };
            }
            return { opened: false, rect: null as any };
          }, charSelector).catch(() => ({ opened: false, rect: null as any }));
          let opened = Boolean(openedInfo.opened);
          if (opened) {
            if (openedInfo.rect) {
              emitClickTelemetry({
                m: 'dom',
                x: Number(openedInfo.rect.x.toFixed(1)),
                y: Number(openedInfo.rect.y.toFixed(1)),
                ox: Number(openedInfo.rect.ox.toFixed(1)),
                oy: 0,
                vw: Math.round(openedInfo.rect.vw),
                vh: Math.round(openedInfo.rect.vh),
              });
            } else {
              emitClickTelemetry({ m: 'dom' });
            }
          }

          if (!opened) {
            const charBtn = await this.page.$(charSelector);
            if (charBtn) {
              await humanizedClick(this.page, charBtn);
              opened = true;
            }
          }

          if (opened) {
            activeDrawerChar = charNum;
            if (typeof (this.page as any).waitForFunction === 'function') {
              await this.page.waitForFunction((sel: string) => {
                const el = document.querySelector(sel) as HTMLElement;
                return !!(el && el.offsetParent !== null && window.getComputedStyle(el).display !== 'none');
              }, { timeout: 1500 }, selector).catch(() => null);
            }
          }
        }

        const netPromise = this.deps.combatResolution.waitForNetworkResponse('ability_result.json', 3500);
        const clickInfo = await this.page.evaluate((sel: string) => {
          const btn = document.querySelector(sel) as HTMLElement;
          if (!btn || btn.offsetParent === null) return { clicked: false, rect: null as any };
          const parentLi = btn.closest('.lis-ability') as HTMLElement | null;
          if (
            btn.classList.contains('btn-ability-unavailable') ||
            btn.classList.contains('btn-ability-off') ||
            btn.classList.contains('ability-disable') ||
            btn.classList.contains('btn-ability-disable') ||
            btn.classList.contains('ability-seal') ||
            btn.classList.contains('seal') ||
            parentLi?.classList.contains('btn-ability-unavailable') ||
            parentLi?.classList.contains('btn-ability-off') ||
            parentLi?.classList.contains('ability-disable') ||
            parentLi?.classList.contains('btn-ability-disable') ||
            parentLi?.classList.contains('ability-seal') ||
            parentLi?.classList.contains('seal')
          ) {
            return { clicked: false, rect: null as any };
          }

          let rect: { x: number; y: number; ox: number; vw: number; vh: number } | null = null;
          if (typeof btn.getBoundingClientRect === 'function') {
            const r = btn.getBoundingClientRect();
            if (r && r.width > 0 && r.height > 0) {
              const cx = r.left + r.width / 2;
              const cy = r.top + r.height / 2;
              const root = document.querySelector('#wrapper, .contents, .cnt-raid') as HTMLElement | null;
              const gr = root && typeof root.getBoundingClientRect === 'function' ? root.getBoundingClientRect() : null;
              const useRoot = Boolean(gr && gr.width >= 240 && cx >= gr.left - 8 && cx <= gr.right + 8);
              rect = {
                x: cx,
                y: cy,
                ox: useRoot ? Math.max(0, gr!.left) : 0,
                vw: useRoot ? Math.min(gr!.width, window.innerWidth || gr!.width) : (window.innerWidth || 600),
                vh: window.innerHeight || 960,
              };
            }
          }

          const $ = (window as any).$ || (window as any).Zepto;
          if ($) $(btn).trigger('tap');
          btn.click();
          return { clicked: true, rect };
        }, selector).catch(() => ({ clicked: false, rect: null as any }));
        const clicked = Boolean(clickInfo.clicked);

        if (clicked) {
          castedThisPass++;
          if (clickInfo.rect) {
            emitClickTelemetry({
              m: 'dom',
              x: Number(clickInfo.rect.x.toFixed(1)),
              y: Number(clickInfo.rect.y.toFixed(1)),
              ox: Number(clickInfo.rect.ox.toFixed(1)),
              oy: 0,
              vw: Math.round(clickInfo.rect.vw),
              vh: Math.round(clickInfo.rect.vh),
            });
          } else {
            emitClickTelemetry({ m: 'dom' });
          }
          console.log(`[Combat] [Turn ${turn}] Cast [${skill.category.toUpperCase()}] C${charNum}S${slot}${skill.abilityName ? ` ("${skill.abilityName}")` : ''}`);

          if (skill.requiresPick) {
            await logNormalDelay(150, 0.1);
            await this.page.evaluate(() => {
              const popups = Array.from(
                document.querySelectorAll('.pop-usual, .pop-select-member, .prt-popup-body, .pop-target, #pop')
              ) as HTMLElement[];
              for (const pop of popups) {
                if (!pop || pop.offsetParent === null) continue;
                const targetInPop = pop.querySelector('.lis-character0, .btn-command-character[pos="0"], [pos="0"]') as HTMLElement | null;
                if (targetInPop) {
                  const $ = (window as any).$ || (window as any).Zepto;
                  if ($) $(targetInPop).trigger('tap');
                  targetInPop.click();
                  return;
                }
              }
              const targetChar = document.querySelector('.lis-character0, .btn-command-character[pos="0"]') as HTMLElement;
              if (targetChar) {
                const $ = (window as any).$ || (window as any).Zepto;
                if ($) $(targetChar).trigger('tap');
                targetChar.click();
              }
            }).catch(() => null);
            await logNormalDelay(120, 0.1);
          }

          // Confirm "Use Skill" popup (required for Purple Field skills & when Skill Check SKIP is OFF),
          // or cleanly dismiss informational "This skill can't be used now." popups with only Close button.
          await new Promise(r => setTimeout(r, 150));
          await this.page.evaluate(() => {
            const ok = document.querySelector(
              '.btn-usual-ok.btn-ability-use, .btn-usual-ok.se-ability-use, .pop-use-ability .btn-usual-ok, .pop-usual.pop-show .btn-usual-ok, #pop .pop-usual .btn-usual-ok, #pop .btn-usual-ok'
            ) as HTMLElement | null;
            if (ok && ok.offsetParent !== null && window.getComputedStyle(ok).display !== 'none') {
              const $ = (window as any).$ || (window as any).Zepto;
              if ($) $(ok).trigger('tap');
              ok.click();
              return;
            }
            const closeBtn = document.querySelector(
              '.pop-use-ability .btn-usual-close, .pop-usual.pop-show .btn-usual-close, #pop .pop-usual .btn-usual-close'
            ) as HTMLElement | null;
            if (closeBtn && closeBtn.offsetParent !== null && window.getComputedStyle(closeBtn).display !== 'none') {
              const $ = (window as any).$ || (window as any).Zepto;
              if ($) $(closeBtn).trigger('tap');
              closeBtn.click();
            }
          }).catch(() => null);

          await netPromise;
          if (detectVikalaSkill2Form({ abilityName: skill.abilityName, iconType: skill.iconType }) === 'field') {
            this.ctx.state.utopiaFieldCastTurn = turn;
          }
          if (skill.sealsSelfSkills) {
            if (!this.ctx.state.ulfhedinnCastTurnByChar) this.ctx.state.ulfhedinnCastTurnByChar = {};
            this.ctx.state.ulfhedinnCastTurnByChar[charNum] = turn;
            lockedChars.add(charNum);
            console.log(`[Combat] [Turn ${turn}] 🔒 C${charNum} mengaktifkan "${skill.abilityName || 'Ulfhedinn'}": skill C${charNum} dikunci selama 5 turn / selama buff aktif.`);
          }
          await this.deps.combatResolution.waitForCombatInputReady(1200);
        }
      }

      if (castedThisPass === 0 && passPlan.deferredCount === 0) {
        break;
      }

      if (pass < maxPasses) {
        await logNormalDelay(180, 0.1);
      }
    }

    if (activeDrawerChar !== -1) {
      await this.deps.combatResolution.dismissCombatDrawersAndPopups();
    }
  }

  public async executeOptimalReadySkills(targetCharacters?: number[]): Promise<void> {
    await this.executeTacticalReadySkills(targetCharacters, 0.75, 0.60, 1);
  }

  // [Fixed] Bagian ini mengatur inspeksi stack wing Triple Zero, omen aktif, dan Beelzebub plain-damage omen.
  // Verifikasi: tests/unit/triple-zero.test.ts
  /**
   * Inspects live battle state + DOM to locate Triple Zero (2040425000), readiness,
   * whether Quick Summon points to it, and whether the next call is White Wing or Black Wing.
   */
  public async inspectTripleZeroState(): Promise<{
    found: boolean;
    slot: number;
    isReady: boolean;
    isQuickSummon: boolean;
    isQuickSummonReady: boolean;
    nextWing: TripleZeroWing;
    nextCallNumber: number;
    wingStacks: number | null;
    mcBuffsInspected: boolean;
  }> {
    const fallbackCalls = this.ctx.state.tripleZeroCallsThisBattle || 0;
    const fallbackWing = resolveTripleZeroNextWing({ callCountThisBattle: fallbackCalls });

    try {
      const snap = await this.page.evaluate(() => {
        const stage = (window as any).stage;
        const gStatus = stage?.gGameStatus;
        const pJsn = stage?.pJsnData;

        const summonBtn = document.querySelector('.btn-command-summon') as HTMLElement | null;
        const summonEnabled =
          !(gStatus && (gStatus.summon_enable === 0 || gStatus.summon_enable === false)) &&
          !(summonBtn && summonBtn.classList.contains('summon-off'));

        const matchesTz = (id: unknown, name: unknown, imgSrc?: unknown) => {
          const sId = String(id || '');
          const sImg = String(imgSrc || '');
          const sName = String(name || '');
          return sId.includes('2040425000') || sImg.includes('2040425000') || /triple\s*zero|トリプルゼロ|\b000\b/i.test(sName);
        };

        let found = false;
        let slot = -1;
        let isReady = false;
        let dataBlocked = false;
        let summonCallName = '';
        let explicitCallCount: number | null = null;
        let quickFlagFromData = false;

        const rawSummons = gStatus?.summon || pJsn?.summon;
        const summonsList: any[] = Array.isArray(rawSummons) ? [...rawSummons] : (rawSummons ? Object.values(rawSummons) : []);
        const supporter = gStatus?.supporter || pJsn?.supporter;

        summonsList.forEach((s: any, idx: number) => {
          if (found || !s) return;
          if (matchesTz(s.id || s.summon_id, s.name, s.image_id)) {
            found = true;
            slot = Number(s.pos) || (idx + 1);
            const recast = String(s.recast ?? '');
            const blocked = (recast !== '0' && recast !== '') || s.available_flag === 0 || s.available_flag === false;
            dataBlocked = blocked;
            isReady = summonEnabled && !blocked;
            quickFlagFromData = Boolean(s.is_quick_summon);
            // Use s.skill / special_name / call_name (never s.comment, which mentions BOTH wing names in GBF data)
            summonCallName = String(s.skill || s.special_name || s.call_name || s.name || '');
            const rawCount = s.call_count ?? s.use_count ?? s.special_count;
            if (rawCount !== undefined && rawCount !== null && Number.isFinite(Number(rawCount))) {
              explicitCallCount = Number(rawCount);
            }
          }
        });

        if (!found && supporter && matchesTz(supporter.id || supporter.summon_id, supporter.name, supporter.image_id)) {
          found = true;
          slot = 6;
          const recast = String(supporter.recast ?? '');
          const blocked = (recast !== '0' && recast !== '') || supporter.available_flag === 0 || supporter.available_flag === false;
          dataBlocked = blocked;
          isReady = summonEnabled && !blocked;
          summonCallName = String(supporter.skill || supporter.special_name || supporter.call_name || supporter.name || '');
        }

        const domCards = Array.from(document.querySelectorAll('.prt-summon-list .lis-summon, .lis-summon')) as HTMLElement[];
        domCards.forEach((el, idx) => {
          const img = el.querySelector('img')?.getAttribute('src') || '';
          const sName = el.getAttribute('summon-name') || '';
          const sId = el.getAttribute('summon-id') || '';
          if (matchesTz(sId, sName, img)) {
            const justFound = !found;
            if (justFound) {
              found = true;
              slot = Number(el.getAttribute('pos')) || (idx + 1);
            }
            const recastAttr = el.getAttribute('summon-recast') || el.getAttribute('recast') || '';
            const isDomUnavailable =
              el.classList.contains('btn-summon-unavailable') ||
              el.classList.contains('off') ||
              el.classList.contains('disabled') ||
              (recastAttr !== '' && recastAttr !== '0');
            const isDomAvailable = el.classList.contains('btn-summon-available') || el.classList.contains('on');
            if (isDomUnavailable || !isDomAvailable) {
              // Require explicit available state on DOM card when visible (MC < 12 wings has btn-summon-unavailable / off)
              isReady = false;
            } else if (justFound && summonEnabled && !dataBlocked) {
              isReady = true;
            }
          }
        });

        // Quick Summon inspection
        const qBtn = document.querySelector('.btn-quick-summon, #js-btn-quick-summon') as HTMLElement | null;
        const qImgs = qBtn ? Array.from(qBtn.querySelectorAll('img')).map(el => el.getAttribute('src') || '') : [];
        const qAttrId = qBtn?.getAttribute('summon-id') || qBtn?.getAttribute('data-summon-id') || '';
        const qObj = gStatus?.quick_summon || pJsn?.quick_summon;
        const isQuickSummon = Boolean(
          quickFlagFromData ||
          matchesTz(qObj?.id || qObj?.summon_id || qAttrId, qObj?.name) ||
          qImgs.some(src => src.includes('2040425000'))
        );
        const isQuickSummonReady = Boolean(
          isQuickSummon &&
          summonEnabled &&
          qBtn &&
          qBtn.offsetParent !== null &&
          qBtn.classList.contains('qs-ready') &&
          !qBtn.classList.contains('disabled') &&
          !qBtn.classList.contains('btn-summon-unavailable')
        );

        // Scan MC condition buffs for active Triple Zero Wing stacks (7743_N White / 7742_N Black / 7758 Cancel Omen)
        const rawPlayers = gStatus?.player?.param || pJsn?.player?.param;
        const players = Array.isArray(rawPlayers) ? rawPlayers : (rawPlayers ? Object.values(rawPlayers) : []);
        const mcBuffRaw = players[0]?.condition?.buff;
        const mcBuffList = Array.isArray(mcBuffRaw) ? mcBuffRaw : (mcBuffRaw ? Object.values(mcBuffRaw) : []);
        const mcBuffNames = mcBuffList.map((b: any) => String(b?.name || b?.status || b?.comment || '')).filter(Boolean);

        return {
          found,
          slot,
          isReady,
          isQuickSummon,
          isQuickSummonReady,
          summonCallName,
          explicitCallCount,
          mcBuffNames,
          mcBuffList,
          mcBuffsInspected: Boolean(players[0]),
        };
      });

      const wingInfo = extractTripleZeroWingStacks(snap.mcBuffList);
      const effectiveWingStacks = wingInfo.stacks !== null ? wingInfo.stacks : (snap.mcBuffsInspected ? 0 : null);
      const wingReady = effectiveWingStacks !== null && effectiveWingStacks >= 12;
      const finalIsReady = snap.isReady && wingReady;

      const resolved = resolveTripleZeroNextWing({
        callCountThisBattle: fallbackCalls,
        summonCallName: snap.summonCallName,
        mcBuffNames: snap.mcBuffNames,
        mcWingFromBuff: wingInfo.wing,
        hasCancelOmenBuff: Boolean(wingInfo.canCancelOmen),
        explicitCallCount: snap.explicitCallCount,
      });

      return {
        found: snap.found,
        slot: snap.slot,
        isReady: finalIsReady,
        isQuickSummon: snap.isQuickSummon,
        isQuickSummonReady: snap.isQuickSummonReady && wingReady,
        nextWing: resolved.wing,
        nextCallNumber: resolved.nextCallNumber,
        wingStacks: effectiveWingStacks,
        mcBuffsInspected: Boolean(snap.mcBuffsInspected),
      };
    } catch {
      return {
        found: false,
        slot: -1,
        isReady: false,
        isQuickSummon: false,
        isQuickSummonReady: false,
        nextWing: fallbackWing.wing,
        nextCallNumber: fallbackWing.nextCallNumber,
        wingStacks: null,
        mcBuffsInspected: false,
      };
    }
  }

  /**
   * Inspects alive enemies for any active Omen / interrupt condition and counts removable enemy buffs.
   */
  public async inspectEnemyOmenAndBuffs(): Promise<{ hasActiveOmen: boolean; enemyBuffCount: number }> {
    try {
      return await this.page.evaluate(() => {
        const omenSelectors = '.prt-special-skill, .prt-omen, .prt-cancel-condition, .prt-interrupt-condition';
        const omenDomActive = Array.from(document.querySelectorAll(omenSelectors)).some(el => {
          const h = el as HTMLElement;
          const st = window.getComputedStyle(h);
          if (st.display === 'none' || st.visibility === 'hidden' || h.getBoundingClientRect().height <= 0) return false;
          if (h.classList.contains('cancel') || h.classList.contains('canceled')) return false;
          return String(h.innerText || '').trim().length > 0;
        });

        const stage = (window as any).stage;
        const rawBosses = stage?.gGameStatus?.boss?.param || stage?.pJsnData?.boss?.param || [];
        const bosses = Array.isArray(rawBosses) ? rawBosses : Object.values(rawBosses || {});
        let jsOmenActive = false;
        let maxBuffCount = 0;

        for (const boss of bosses) {
          if (!boss) continue;
          if (boss.hp !== undefined && Number(boss.hp) <= 0) continue;

          const special = boss.special_skill || boss.omen || boss.cancel_condition || boss.interrupt_condition;
          if (special && typeof special === 'object' && Object.keys(special).length > 0) {
            const isCanceled = special.cancel_flag === 1 || special.cancel_flag === true || special.is_canceled === true;
            const sText = String(special.name || special.text || special.comment || '').trim();
            if (!isCanceled && (sText.length > 0 || special.id || special.remain !== undefined)) {
              jsOmenActive = true;
            }
          } else if (typeof special === 'string' && special.trim().length > 0) {
            jsOmenActive = true;
          }

          const rawBuffs = boss.condition?.buff;
          const buffList = Array.isArray(rawBuffs) ? rawBuffs : (rawBuffs ? Object.values(rawBuffs) : []);
          const removableCount = buffList.filter((b: any) => {
            if (!b) return false;
            if (b.no_remove === 1 || b.no_remove === true) return false;
            if (b.erase_flag === 0 || b.erase_flag === false) return false;
            return true;
          }).length;
          if (removableCount > maxBuffCount) {
            maxBuffCount = removableCount;
          }
        }

        if (maxBuffCount === 0) {
          const visibleDomBuffs = Array.from(
            document.querySelectorAll('.prt-enemy-status .ico-buff, .prt-enemy-condition .ico-buff, .prt-target-status .img-ico-buff')
          ).filter(el => {
            const h = el as HTMLElement;
            return window.getComputedStyle(h).display !== 'none' && h.getBoundingClientRect().width > 0;
          }).length;
          if (visibleDomBuffs > 0) {
            maxBuffCount = visibleDomBuffs;
          }
        }

        return {
          hasActiveOmen: omenDomActive || jsOmenActive,
          enemyBuffCount: maxBuffCount,
        };
      });
    } catch {
      return { hasActiveOmen: false, enemyBuffCount: 0 };
    }
  }

  /**
   * Calls Triple Zero via Quick Summon if set and ready, otherwise via its summon tray slot.
   * Returns true only if Triple Zero was genuinely invoked during this call.
   */
  public async invokeTripleZeroSummon(slot: number, useQuickSummon: boolean): Promise<boolean> {
    const beforeCount = this.ctx.state.tripleZeroCallsThisBattle || 0;
    if (useQuickSummon) {
      await this.handleQuickCall({
        code: 'quick_call',
        optional: true,
        waitForNetwork: 'summon_result.json',
      });
      if ((this.ctx.state.tripleZeroCallsThisBattle || 0) > beforeCount) {
        return true;
      }
    }

    if (slot >= 1 && slot <= 6) {
      await this.handleSummon({
        code: 'summon',
        slot,
        target: 'Triple Zero',
        optional: true,
        waitForNetwork: 'summon_result.json',
      });
      return (this.ctx.state.tripleZeroCallsThisBattle || 0) > beforeCount;
    }

    return false;
  }

  /**
   * Evaluates if a Plain Damage Omen ("Deal 1,000,000 plain damage") is currently active on the enemy.
   */
  public async isPlainDamageOmenActive(): Promise<boolean> {
    try {
      return await this.page.evaluate(() => {
        const specialSkill = document.querySelector('.prt-special-skill, .prt-omen, .prt-cancel-condition');
        if (specialSkill) {
          const text = (specialSkill as HTMLElement).innerText || '';
          if (
            (text.includes('1,000,000') || text.includes('1000000')) &&
            (text.toLowerCase().includes('plain') || text.includes('無属性'))
          ) {
            return true;
          }
        }

        const stage = (window as any).stage;
        const gStatus = stage?.gGameStatus;
        const bosses = gStatus?.boss?.param || stage?.pJsnData?.boss?.param || [];
        for (const boss of bosses) {
          if (boss?.special_skill) {
            const sText = JSON.stringify(boss.special_skill);
            if (
              (sText.includes('1,000,000') || sText.includes('1000000')) &&
              (sText.toLowerCase().includes('plain') || sText.includes('無属性'))
            ) {
              return true;
            }
          }
        }
        return false;
      });
    } catch {
      return false;
    }
  }

  /**
   * Checks if Beelzebub summon is available and invokes it.
   */
  public async executeBeelzebubSummonIfAvailable(): Promise<boolean> {
    try {
      const bubsInfo = await this.page.evaluate(() => {
        const stage = (window as any).stage;
        const rawSummons = stage?.pJsnData?.summon || stage?.gGameStatus?.summon || {};
        const summonsList = Array.isArray(rawSummons) ? rawSummons : Object.values(rawSummons);

        let bubsIndex = -1;
        let isAvailable = false;

        summonsList.forEach((s: any, idx: number) => {
          const idStr = String(s?.id || '');
          const nameStr = String(s?.name || '');
          if (idStr === '2040408000' || nameStr.toLowerCase().includes('beelzebub') || nameStr.includes('ベルゼバブ')) {
            bubsIndex = idx;
            isAvailable = s?.available_flag === 1 || s?.available_flag === true || s?.recast === '0' || s?.recast === 0;
          }
        });

        const summonEls = document.querySelectorAll('.lis-summon');
        summonEls.forEach((el, idx) => {
          const img = el.querySelector('img')?.getAttribute('src') || '';
          if (img.includes('2040408000')) {
            bubsIndex = idx;
            if (el.classList.contains('btn-summon-available') || el.classList.contains('on')) {
              isAvailable = true;
            }
          }
        });

        return { bubsIndex, isAvailable };
      });

      if (bubsInfo.bubsIndex === -1 || !bubsInfo.isAvailable) {
        return false;
      }

      console.log(`[Workflow] Calling Beelzebub (Summon Slot ${bubsInfo.bubsIndex})...`);
      const summonTab = await this.page.$('.prt-list-top.btn-command-summon:not(.summon-on)');
      if (summonTab) {
        await humanizedClick(this.page, summonTab);
        await randomDelay(250, 400);
      }

      const summonCards = await this.page.$$('.lis-summon');
      const bubsCard = summonCards[bubsInfo.bubsIndex];
      if (!bubsCard) return false;

      await humanReactionDelay(220, 0.15);
      await humanizedClick(this.page, bubsCard);
      await randomDelay(450, 700);

      const callBtn = await this.page.$('.pop-usual .btn-usual-ok, .btn-call, .btn-summon-start, #pop .btn-usual-ok');
      if (callBtn) {
        await humanReactionDelay(220, 0.15);
        await humanizedClick(this.page, callBtn);
        await randomDelay(600, 900);
      }

      await this.page.evaluate(() => location.reload()).catch(() => null);
      await randomDelay(600, 900);
      return true;
    } catch {
      return false;
    }
  }

  // Bagian ini mengatur aksi burst cepat: tap_ready, quick_call (short-circuit server), attack, reload sinkronisasi, dan click.
  /**
   * Taps the READY screen overlay / Auto button to trigger Full Auto, Turn action, or Attack.
   * Confirms whether the action (normal_attack_result.json or summon_result.json) fired from the READY tap;
   * if not, waits for the combat screen to finish loading and manually clicks the Attack / Quick Call button.
   */
  public async handleTapReady(step: WorkflowStep): Promise<boolean> {
    (this.ctx.state as any).lastTapReadyAttackConfirmedAt = 0;
    (this.ctx.state as any).lastAttackReloadedAt = 0;
    const isTurbo = this.ctx.template?.speedProfile === 'turbo' || getSpeedProfile() === 'turbo';
    const targetNet = step.waitForNetwork || 'normal_attack_result.json';
    const isQuickSummonTarget = targetNet.includes('summon_result.json');
    const initialTurn = this.ctx.state.currentTurn;
    const initialHonors = this.ctx.state.currentScore;
    const maxRetries = 3;

    for (let attempt = 1; attempt <= maxRetries; attempt++) {
      if (this.ctx.state.stopRequested) return false;

      await this.deps.combatResolution.waitForBattleToMount(8000);
      if (await this.deps.combatResolution.isBattleEnded()) return true;

      await this.deps.combatResolution.checkAndDismissProcessingTurnPopup();
      await this.deps.combatResolution.dismissCombatDrawersAndPopups();

      if (this.ctx.state.currentTurn > initialTurn || (this.ctx.state.currentScore > initialHonors && initialHonors > 0)) {
        await this.deps.combatResolution.syncCurrentHonors();
        if (!isQuickSummonTarget) {
          (this.ctx.state as any).lastTapReadyAttackConfirmedAt = Date.now();
        }
        console.log(`[Combat] [tap_ready] Turn already resolved (${this.ctx.state.currentScore.toLocaleString()} pt).`);
        return true;
      }

      // 1. Arm network/turn resolution listener BEFORE tapping the READY screen so fast responses are never missed
      let turnResolved = false;
      const combatPromise = this.deps.combatResolution
        .waitForCombatTurnResolution(targetNet, isTurbo ? 6000 : 12000)
        .then(ok => {
          if (ok) turnResolved = true;
          return ok;
        });

      // 2. Tap READY screen ("TAP TO THE SCREEN") once with full Human Motor kinematics
      //    (Log-Normal reaction latency -> 2D Gaussian coordinate -> Cubic Bézier trajectory -> Microswitch hold & tap)
      const useHumanMotor = this.ctx.template?.humanMotor !== false;
      const vp = this.page.viewport() || { width: 480, height: 960 };
      const readyTapX = Math.max(
        24,
        Math.min(vp.width - 24, Math.round(vp.width * 0.5 + (useHumanMotor ? sampleGaussian(0, 14) : 0)))
      );
      const readyTapY = Math.max(
        48,
        Math.min(vp.height - 48, Math.round(vp.height * 0.385 + (useHumanMotor ? sampleGaussian(0, 16) : 0)))
      );

      // Inspect READY overlay & combat button state before physical actuation
      const readyAnimCfg = getAnimationSpeedupSettings();
      const preTapCheck = await this.page.evaluate((targetFps: number, allowSpeedup: boolean, tickMs: number) => {
        if (allowSpeedup) {
          const cjs = (window as any).createjs;
          if (cjs?.Ticker) {
            cjs.Ticker.framerate = targetFps;
            if (typeof cjs.Ticker.setInterval === 'function') cjs.Ticker.setInterval(1000 / targetFps);
          }
          if (cjs?.Tween?.tick) {
            cjs.Tween.tick(tickMs, false);
          }
        }
        const readyEl = document.querySelector('.prt-ready, .cnt-ready, .prt-popup-ready, #ready, .prt-start') as HTMLElement | null;
        const hasVisibleReady = !!(readyEl && readyEl.offsetParent !== null && window.getComputedStyle(readyEl).display !== 'none');
        const atkEl = document.querySelector('.btn-attack-start') as HTMLElement | null;
        const atkAlreadyReady = !!(
          atkEl &&
          atkEl.offsetWidth > 0 &&
          window.getComputedStyle(atkEl).display !== 'none' &&
          !atkEl.classList.contains('display-off') &&
          !atkEl.classList.contains('lock')
        );
        return { hasVisibleReady, atkAlreadyReady };
      }, readyAnimCfg.tickerFps, readyAnimCfg.enabled, Math.round(1500 * readyAnimCfg.tickScale)).catch(() => ({ hasVisibleReady: false, atkAlreadyReady: false }));

      if (useHumanMotor && !config.isProduction) {
        await humanReactionDelay(isTurbo ? 25 : 70, 0.18);
        await moveMouseSmoothly(this.page, { x: readyTapX, y: readyTapY }).catch(() => null);
      }

      if (preTapCheck.hasVisibleReady) {
        console.log(`[Combat] [tap_ready] Tapping READY screen ("TAP TO THE SCREEN") with human motor at (${readyTapX}, ${readyTapY})...`);
        await this.page.touchscreen.tap(readyTapX, readyTapY).catch(() => null);
        if (useHumanMotor && typeof this.page.mouse?.down === 'function' && typeof this.page.mouse?.up === 'function') {
          await this.page.mouse.down().catch(() => null);
          await logNormalDelay(isTurbo ? 18 : 42, 0.18);
          await this.page.mouse.up().catch(() => null);
        } else {
          await this.page.mouse.click(readyTapX, readyTapY).catch(() => null);
        }
      }

      const readyState = await this.page.evaluate((x: number, y: number) => {
        const readyEl = document.querySelector('.prt-ready, .cnt-ready, .prt-popup-ready, #ready, .prt-start') as HTMLElement | null;
        const hasVisibleReady = !!(readyEl && readyEl.offsetParent !== null && window.getComputedStyle(readyEl).display !== 'none');
        const targetEl =
          readyEl ||
          (typeof document.elementFromPoint === 'function' ? (document.elementFromPoint(x, y) as HTMLElement | null) : null) ||
          (document.querySelector('canvas, .cnt-raid') as HTMLElement | null);
        if (targetEl) {
          const $ = (window as any).$ || (window as any).Zepto;
          if ($) $(targetEl).trigger('tap');
          if (typeof targetEl.click === 'function') targetEl.click();
        }
        const atkEl = document.querySelector('.btn-attack-start') as HTMLElement | null;
        const atkAlreadyReady = !!(
          atkEl &&
          atkEl.offsetWidth > 0 &&
          window.getComputedStyle(atkEl).display !== 'none' &&
          !atkEl.classList.contains('display-off') &&
          !atkEl.classList.contains('lock')
        );
        return { hasVisibleReady: hasVisibleReady || Boolean(readyEl), atkAlreadyReady };
      }, readyTapX, readyTapY).catch(() => preTapCheck);

      // 3. Grace window: check if tapping READY automatically triggered the attack / quick summon
      const autoGraceMs = (preTapCheck.hasVisibleReady || readyState.hasVisibleReady) ? (isTurbo ? 350 : 450) : 40;
      const graceStart = Date.now();
      while (!turnResolved && Date.now() - graceStart < autoGraceMs) {
        if (this.ctx.state.stopRequested) return false;
        await new Promise(r => setTimeout(r, 25));
      }

      // 4. Confirm the attack (if not triggered by READY tap, click Attack / Quick Summon button manually after fully loaded screen)
      let manualActionDispatched = false;
      if (!turnResolved) {
        if (isQuickSummonTarget) {
          const qsBtn = await this.page
            .waitForSelector('.btn-quick-summon.qs-ready, .btn-quick-summon, #js-btn-quick-summon', {
              visible: true,
              timeout: isTurbo ? 800 : 2000
            })
            .catch(() => null);
          if (qsBtn && !turnResolved) {
            await humanizedClick(this.page, qsBtn).catch(() => null);
            await qsBtn.evaluate((el: any) => {
              const win = typeof window !== 'undefined' ? (window as any) : (globalThis as any);
              const $ = win?.$ || win?.Zepto;
              if ($) $(el).trigger('tap');
              if (typeof el.click === 'function') el.click();
            }).catch(() => null);
            manualActionDispatched = true;
          }
        } else {
          // Wait for screen to be fully loaded (.prt-ready dismissed and .btn-attack-start interactable) unless auto-attack already started
          const loadWaitStart = Date.now();
          const loadTimeoutMs = isTurbo ? 1200 : 3000;
          let atkReady = readyState.atkAlreadyReady;

          while (!turnResolved && !atkReady && Date.now() - loadWaitStart < loadTimeoutMs) {
            if (this.ctx.state.stopRequested) return false;
            const loadAnimCfg = getAnimationSpeedupSettings();
            const loadCheck = await this.page.evaluate((allowSpeedup: boolean, tickMs: number) => {
              if (allowSpeedup) {
                const cjs = (window as any).createjs;
                if (cjs?.Tween?.tick) cjs.Tween.tick(tickMs, false);
              }

              const back = document.querySelector('.btn-command-back.display-on') as HTMLElement | null;
              if (back && back.offsetWidth > 0 && window.getComputedStyle(back).display !== 'none') {
                const $ = (window as any).$ || (window as any).Zepto;
                if ($) $(back).trigger('tap');
                back.click();
                return { atkReady: false, autoAttacking: false };
              }

              const stage = (window as any).stage;
              const gStatus = stage?.gGameStatus;
              const autoAttacking = Boolean(gStatus?.attacking === 1 || gStatus?.attacking === true || gStatus?.turn_ing === 1);

              const activeReady = document.querySelector('.prt-ready, .cnt-ready, .prt-popup-ready, #ready, .prt-start') as HTMLElement | null;
              const readyStillVisible = !!(activeReady && activeReady.offsetParent !== null && window.getComputedStyle(activeReady).display !== 'none');

              const el = document.querySelector('.btn-attack-start') as HTMLElement | null;
              if (!el || el.offsetWidth === 0 || window.getComputedStyle(el).display === 'none') {
                return { atkReady: false, autoAttacking };
              }
              const isLocked = el.classList.contains('display-off') || el.classList.contains('lock');
              return { atkReady: !isLocked && !readyStillVisible, autoAttacking };
            }, loadAnimCfg.enabled, Math.round(1500 * loadAnimCfg.tickScale)).catch(() => ({ atkReady: false, autoAttacking: false }));

            if (loadCheck.autoAttacking) {
              break;
            }
            if (loadCheck.atkReady) {
              atkReady = true;
              break;
            }
            await new Promise(r => setTimeout(r, 35));
          }

          if (!turnResolved && atkReady) {
            const atkBtn = await this.page.$('.btn-attack-start.display-on, .btn-attack-start').catch(() => null);
            if (atkBtn && !turnResolved) {
              console.log('[Combat] [tap_ready] Auto-attack not active after full screen load; clicking Attack button manually...');
              await humanizedClick(this.page, atkBtn);
              await atkBtn.evaluate((el: any) => {
                const win = typeof window !== 'undefined' ? (window as any) : (globalThis as any);
                const $ = win?.$ || win?.Zepto;
                if ($) {
                  $(el).trigger('tap');
                  $(el).trigger('click');
                }
                if (typeof el.click === 'function') el.click();
              }).catch(() => null);
              manualActionDispatched = true;
            }
          } else if (!turnResolved) {
            const autoBtn = await this.page.waitForSelector('.btn-auto, .btn-ability-auto, #btn-auto', { visible: true, timeout: 800 }).catch(() => null);
            if (autoBtn && !turnResolved) {
              console.log('[Combat] [tap_ready] Attack button in cooldown; engaging Auto...');
              await humanizedClick(this.page, autoBtn);
              manualActionDispatched = true;
            }
          }
        }
      }

      if (!turnResolved && !manualActionDispatched) {
        const atkX = Math.round(vp.width * 0.75 + (useHumanMotor ? sampleGaussian(0, 8) : 0));
        const atkY = Math.round(vp.height * 0.46 + (useHumanMotor ? sampleGaussian(0, 8) : 0));
        if (useHumanMotor && !config.isProduction) {
          await moveMouseSmoothly(this.page, { x: atkX, y: atkY }).catch(() => null);
          await logNormalDelay(isTurbo ? 15 : 35, 0.18);
        }
        await this.page.touchscreen.tap(atkX, atkY).catch(() => null);
        await this.page.mouse.click(atkX, atkY).catch(() => null);
      }

      const turnOutcome = await combatPromise;

      const clientTurnState = await this.page.evaluate((prevTurn) => {
        const stage = (window as any).stage;
        const currentTurn = Number(stage?.pJsnData?.turn || stage?.gGameStatus?.turn || 0);
        return { turnAdvanced: currentTurn > prevTurn };
      }, this.ctx.state.currentTurn).catch(() => ({ turnAdvanced: false }));

      const serverTurnAdvanced = clientTurnState.turnAdvanced || this.ctx.state.currentTurn > initialTurn;
      const honorsGained = this.ctx.state.currentScore > initialHonors;

      if (turnOutcome || serverTurnAdvanced || honorsGained) {
        if (!isQuickSummonTarget) {
          (this.ctx.state as any).lastTapReadyAttackConfirmedAt = Date.now();
        }
        await this.deps.combatResolution.syncCurrentHonors();
        console.log(`[Combat] [tap_ready] Turn resolved successfully on attempt ${attempt}. Honors: ${this.ctx.state.currentScore.toLocaleString()} pt.`);
        return true;
      }

      if (await this.deps.combatResolution.isBattleEnded()) {
        if (!isQuickSummonTarget) {
          (this.ctx.state as any).lastTapReadyAttackConfirmedAt = Date.now();
        }
        await this.deps.combatResolution.syncCurrentHonors();
        return true;
      }

      console.warn(`[Combat] [tap_ready] Turn resolution unacknowledged on attempt ${attempt}/${maxRetries}. Retrying...`);
      if (!isTurbo) await logNormalDelay(250, 0.15);
    }

    return false;
  }

  /**
   * Dispatches Quick Summon call.
   */
  public async handleQuickCall(step: WorkflowStep): Promise<boolean> {
    await this.yieldIfUserIntervening();
    if (this.ctx.state.stopRequested) return false;
    (this.ctx.state as any).lastAttackReloadedAt = 0;
    const stepStart = Date.now();
    const runNum = (this.ctx.state.totalCompletedRuns || 0) + 1;
    const stepNum = this.ctx.state.activeStepNum || 1;
    const isTurbo = this.ctx.template?.speedProfile === 'turbo' || getSpeedProfile() === 'turbo';
    await this.deps.combatResolution.dismissCombatDrawersAndPopups();
    await this.deps.combatResolution.waitForCombatInputReady(isTurbo ? 600 : 3000);
    const preState = await this.stepMonitor.captureCombatSnapshot();

    if (await this.deps.combatResolution.isBattleEnded()) {
      this.stepMonitor.recordStepReceipt({
        runNumber: runNum,
        stepNumber: stepNum,
        step,
        status: 'SKIPPED_BATTLE_ENDED',
        verified: true,
        attempts: 1,
        durationMs: Date.now() - stepStart,
        preState,
        networkConfirmed: false,
        stateMutated: false,
        reason: 'Battle ended prior to Quick Summon'
      });
      return true;
    }

    const maxAttempts = step.retries || (step.ensureCast ? 3 : 2);
    let quickIsTripleZero = false;
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      if (this.ctx.state.stopRequested) return false;
      const qBtn = await this.page.waitForSelector('.btn-quick-summon, #js-btn-quick-summon', { visible: true, timeout: 2500 }).catch(() => null);
      if (!qBtn) break;

      if (!quickIsTripleZero) {
        quickIsTripleZero = await this.page.evaluate(() => {
          const btn = document.querySelector('.btn-quick-summon, #js-btn-quick-summon') as HTMLElement | null;
          const imgs = btn ? Array.from(btn.querySelectorAll('img')).map(el => el.getAttribute('src') || '') : [];
          const attrId = btn?.getAttribute('summon-id') || btn?.getAttribute('data-summon-id') || '';
          const stage = (window as any).stage;
          const gStatus = stage?.gGameStatus;
          const pJsn = stage?.pJsnData;
          const qs = gStatus?.quick_summon || pJsn?.quick_summon;
          const qsId = String(qs?.id || qs?.summon_id || attrId || '');
          const qsName = String(qs?.name || '');
          return (
            qsId.includes('2040425000') ||
            imgs.some(src => src.includes('2040425000')) ||
            /triple\s*zero|トリプルゼロ|\b000\b/i.test(qsName)
          );
        }).catch(() => false);
      }

      const isUnavailable = await qBtn.evaluate((el: any) => {
        return el.classList.contains('btn-summon-unavailable') ||
               el.classList.contains('off') ||
               el.classList.contains('disabled') ||
               el.getAttribute('aria-disabled') === 'true' ||
               el.style.opacity === '0.5';
      }).catch(() => false);

      if (isUnavailable) {
        console.log('[Workflow] Quick Summon button disabled or already invoked this turn. Continuing...');
        if (attempt > 1 && quickIsTripleZero) {
          this.ctx.state.tripleZeroCallsThisBattle = (this.ctx.state.tripleZeroCallsThisBattle || 0) + 1;
        }
        this.stepMonitor.recordStepReceipt({
          runNumber: runNum,
          stepNumber: stepNum,
          step,
          status: attempt > 1 ? 'CONFIRMED_STATE_MUTATION' : 'SKIPPED_COOLDOWN',
          verified: true,
          attempts: attempt,
          durationMs: Date.now() - stepStart,
          preState,
          networkConfirmed: false,
          stateMutated: attempt > 1,
          reason: attempt > 1 ? 'Quick Summon button transitioned to used state' : 'Quick Summon already on cooldown'
        });
        return true;
      }

      const netPromise = this.deps.combatResolution.waitForNetworkResponseAndPayload(step.waitForNetwork || 'summon_result.json', 4000);
      await humanizedClick(this.page, qBtn).catch(() => null);
      await new Promise(r => setTimeout(r, isTurbo ? 100 : 150));
      await qBtn.evaluate((el: any) => {
        const gStatus = (window as any).stage?.gGameStatus;
        if (gStatus && (gStatus.lock || gStatus.btn_lock || gStatus.attacking)) return;
        const unavailable =
          el.classList.contains('btn-summon-unavailable') ||
          el.classList.contains('off') ||
          el.classList.contains('disabled') ||
          el.getAttribute('aria-disabled') === 'true' ||
          el.style.opacity === '0.5';
        if (unavailable) return;
        if (window.scrollX !== 0) window.scrollTo(0, window.scrollY);
        const $ = (window as any).$ || (window as any).Zepto;
        if ($) $(el).trigger('tap');
        else el.click();
      }).catch(() => null);
      const netRes = await netPromise;

      if (netRes.isPopupLockout && attempt < maxAttempts) {
        console.warn(`[Enforcer] 🔄 Server lockout popup on Quick Summon (attempt ${attempt}/${maxAttempts}); dismissing & retrying...`);
        await this.deps.combatResolution.checkAndDismissProcessingTurnPopup();
        await new Promise(r => setTimeout(r, isTurbo ? 150 : 300));
        continue;
      }

      if (!netRes.resolved && attempt < maxAttempts) {
        console.warn(`[Enforcer] ⏳ Quick Summon did not return summon_result.json (attempt ${attempt}/${maxAttempts}); waiting for previous summon animation & retrying...`);
        await this.deps.combatResolution.waitForCombatInputReady(isTurbo ? 800 : 2500);
        await new Promise(r => setTimeout(r, isTurbo ? 200 : 450));
        continue;
      }

      let qDmg = 0;
      let qHonors = 0;
      if (netRes.json) {
        qDmg = CombatResolutionService.extractTurnDamage(netRes.json);
        if (qDmg > 0) {
          qHonors = Math.floor(qDmg / 100);
          this.ctx.state.currentScore += qHonors;
        }
        const quickOutcome = this.deps.combatResolution.recordServerPayloadOutcome(netRes.json, 'Quick Summon');
        if (quickOutcome.battleEnded || this.ctx.state.serverBattleEnded) {
          this.stepMonitor.recordStepReceipt({
            runNumber: runNum,
            stepNumber: stepNum,
            step,
            status: netRes.resolved ? 'CONFIRMED_NETWORK' : 'CONFIRMED_STATE_MUTATION',
            verified: true,
            attempts: attempt,
            durationMs: Date.now() - stepStart,
            damageDealt: qDmg,
            honorsGained: qHonors,
            preState,
            networkConfirmed: netRes.resolved,
            stateMutated: true,
            reason: 'Boss defeated by quick summon (server confirmed)'
          });
          if (quickIsTripleZero) {
            this.ctx.state.tripleZeroCallsThisBattle = (this.ctx.state.tripleZeroCallsThisBattle || 0) + 1;
          }
          console.log(
            `[Combat] 🏆 Boss defeated by Quick Summon (server confirmed: ${quickOutcome.reason || this.ctx.state.serverBattleEndedReason || 'ended'}). Skipping remaining animation...`
          );
          return true;
        }
      }

      const qcAnimCfg = getAnimationSpeedupSettings();
      if (qcAnimCfg.enabled) {
        await this.page.evaluate((tickMs: number) => {
          const cjs = (window as any).createjs;
          if (cjs?.Tween?.tick) {
            cjs.Tween.tick(tickMs, false);
          }
        }, Math.round(2000 * qcAnimCfg.tickScale)).catch(() => null);
      }

      await this.deps.combatResolution.waitForCombatInputReady(isTurbo ? 400 : 2500);
      const postState = await this.stepMonitor.captureCombatSnapshot();

      this.stepMonitor.recordStepReceipt({
        runNumber: runNum,
        stepNumber: stepNum,
        step,
        status: netRes.resolved ? 'CONFIRMED_NETWORK' : 'CONFIRMED_STATE_MUTATION',
        verified: true,
        attempts: attempt,
        durationMs: Date.now() - stepStart,
        damageDealt: qDmg,
        honorsGained: qHonors,
        preState,
        postState,
        networkConfirmed: netRes.resolved,
        stateMutated: qDmg > 0 || postState.bossHp < preState.bossHp
      });

      if (quickIsTripleZero && (netRes.resolved || qDmg > 0 || postState.bossHp < preState.bossHp)) {
        this.ctx.state.tripleZeroCallsThisBattle = (this.ctx.state.tripleZeroCallsThisBattle || 0) + 1;
      }

      await this.deps.combatResolution.getAndLogEnemyHp('Quick Call');
      return true;
    }

    this.stepMonitor.recordStepReceipt({
      runNumber: runNum,
      stepNumber: stepNum,
      step,
      status: step.optional ? 'SKIPPED_OPTIONAL' : 'FAILED_TIMEOUT',
      verified: Boolean(step.optional),
      attempts: maxAttempts,
      durationMs: Date.now() - stepStart,
      preState,
      networkConfirmed: false,
      stateMutated: false,
      reason: 'Quick Summon button not found or unconfirmed'
    });
    return step.optional ? true : false;
  }

  /**
   * Executes Attack action with ability drawer dismissal, dynamic coordinate targeting,
   * network confirmation (normal_attack_result.json), and an automated retry loop.
   */
  public async handleAttack(step: WorkflowStep): Promise<boolean> {
    await this.yieldIfUserIntervening();
    if (this.ctx.state.stopRequested) return false;
    (this.ctx.state as any).lastAttackReloadedAt = 0;
    const isTurbo = this.ctx.template?.speedProfile === 'turbo' || getSpeedProfile() === 'turbo';

    // If the immediately preceding tap_ready step already confirmed the attack for this turn,
    // verify and proceed immediately without dispatching a duplicate second attack.
    const lastTapReadyConfirmedAt = Number((this.ctx.state as any).lastTapReadyAttackConfirmedAt || 0);
    (this.ctx.state as any).lastTapReadyAttackConfirmedAt = 0;
    if (lastTapReadyConfirmedAt > 0 && Date.now() - lastTapReadyConfirmedAt < 5000) {
      console.log(`[Combat] ✅ Attack already confirmed by READY screen step. Proceeding immediately to next step...`);
      this.stepMonitor.recordStepReceipt({
        runNumber: (this.ctx.state.totalCompletedRuns || 0) + 1,
        stepNumber: this.ctx.state.activeStepNum || 1,
        step,
        status: 'CONFIRMED_NETWORK',
        verified: true,
        attempts: 1,
        durationMs: 0,
        honorsGained: this.ctx.state.currentScore,
        networkConfirmed: true,
        stateMutated: true,
        reason: 'Attack confirmed during READY tap sequence'
      });
      return true;
    }

    // HonorGuard: Suppress attack immediately if targetScore has already been met
    if (this.ctx.template.honorGuard !== false && this.ctx.template.targetScore && this.ctx.state.currentScore >= this.ctx.template.targetScore) {
      console.log(`[Combat] Target score already satisfied (${this.ctx.state.currentScore.toLocaleString()} >= ${this.ctx.template.targetScore.toLocaleString()} pt). Suppressing attack.`);
      return true;
    }

    // HP Cutoff Guard: Suppress attack immediately if boss HP <= exitHpPct (e.g. Siete 10% trigger threshold)
    const exitHpCutoff = this.ctx.template?.exitIfHpPct ?? (
      (!this.isSoloQuest() && (this.ctx.template?.targetEnemy === 'Seofon' || String(this.ctx.template?.targetRaidQuestId) === '305411')) ? 12 : undefined
    );
    if (exitHpCutoff !== undefined) {
      const enemy = await this.deps.combatResolution.getAndLogEnemyHp();
      if (enemy && (enemy.isDefeated || enemy.hpPct <= exitHpCutoff)) {
        console.log(`[Combat] Boss HP is at or below cutoff (${enemy.hpPct.toFixed(1)}% <= ${exitHpCutoff}%). Honors will not count past 10% with current setup. Suppressing attack.`);
        return true;
      }
    }

    // Wait for any queued skills in .prt-ability-rail or active attack-ability animations (e.g. C1S2 Blitz Raid) to finish draining before attacking
    const queueDrainStart = Date.now();
    const queueDrainTimeout = isTurbo ? 2500 : 6000;
    while (Date.now() - queueDrainStart < queueDrainTimeout) {
      if (this.ctx.state.stopRequested) return false;
      const drainAnimCfg = getAnimationSpeedupSettings();
      const queueDrained = await this.page.evaluate((allowSpeedup: boolean, tickMs: number) => {
        if (allowSpeedup) {
          const cjs = (window as any).createjs;
          if (cjs?.Tween?.tick) {
            cjs.Tween.tick(tickMs, false);
          }
        }
        const stage = (window as any).stage;
        const gStatus = stage?.gGameStatus;
        const pJsn = stage?.pJsnData;
        const isDefeated = gStatus?.win || gStatus?.lose || pJsn?.is_clear || pJsn?.finish;
        if (isDefeated) return true;
        const railItems = document.querySelectorAll('.prt-ability-rail .lis-ability, .prt-ability-rail .ico-ability, .prt-ability-rail [ability-id]');
        const queueArr = Array.isArray(gStatus?.ability_queue)
          ? gStatus.ability_queue
          : (Array.isArray(stage?.gAbilityQueue) ? stage.gAbilityQueue : []);
        const railCount = Math.max(railItems ? railItems.length : 0, queueArr.length);
        const isBusy = Boolean(gStatus?.lock || gStatus?.btn_lock || gStatus?.attacking || gStatus?.ability_turn || railCount > 0);
        return !isBusy;
      }, drainAnimCfg.enabled, Math.round(1500 * drainAnimCfg.tickScale)).catch(() => true);

      if (queueDrained) break;
      await new Promise(r => setTimeout(r, 50));
    }

    const targetNet = step.waitForNetwork || 'normal_attack_result.json';
    const maxAttempts = 5;
    const initialTurn = this.ctx.state.currentTurn;
    const initialHonors = this.ctx.state.currentScore;

    const preAttackState = await this.page.evaluate(() => {
      const stage = (window as any).stage;
      const gStatus = stage?.gGameStatus;
      const pJsn = stage?.pJsnData;
      const turn = Number(pJsn?.turn || gStatus?.turn || 0);
      const rawBoss = gStatus?.boss?.param || pJsn?.boss?.param || [];
      const firstBoss = Array.isArray(rawBoss) ? rawBoss[0] : Object.values(rawBoss || {})[0];
      const bossHp = firstBoss && (firstBoss as any).hp !== undefined ? Number((firstBoss as any).hp) : -1;
      return { turn, bossHp };
    }).catch(() => ({ turn: 0, bossHp: -1 }));

    const baselineTurn = preAttackState.turn > 0 ? preAttackState.turn : initialTurn;
    const baselineBossHp = preAttackState.bossHp;

    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      if (this.ctx.state.stopRequested) return false;
      if (await this.deps.combatResolution.isBattleEnded()) {
        await this.deps.combatResolution.syncCurrentHonors();
        console.log(`[Combat] Battle concluded before attack attempt ${attempt}. Final Honors: ${this.ctx.state.currentScore.toLocaleString()} pt`);
        return true;
      }

      if (attempt > 1) {
        await this.deps.combatResolution.checkAndDismissProcessingTurnPopup();
      }
      await this.deps.combatResolution.dismissCombatDrawersAndPopups();

      await this.deps.combatResolution.waitForCombatInputReady(isTurbo ? 450 : 2000);
      if (await this.deps.combatResolution.isBattleEnded()) {
        await this.deps.combatResolution.syncCurrentHonors();
        console.log(`[Combat] Battle concluded before attack dispatch. Final Honors: ${this.ctx.state.currentScore.toLocaleString()} pt`);
        return true;
      }

      let atkBtn = await this.page.waitForFunction((caOff: boolean) => {
        const back = document.querySelector('.btn-command-back.display-on, .btn-command-back') as HTMLElement;
        if (back && back.offsetParent !== null && window.getComputedStyle(back).display !== 'none') {
          const $ = (window as any).$ || (window as any).Zepto;
          if ($) $(back).trigger('tap');
          else back.click();
        }
        if (caOff) {
          const caOnBtn = document.querySelector('.btn-lock.lock0') as HTMLElement | null;
          if (caOnBtn && caOnBtn.offsetParent !== null && window.getComputedStyle(caOnBtn).display !== 'none') {
            const $ = (window as any).$ || (window as any).Zepto;
            if ($) $(caOnBtn).trigger('tap');
            else caOnBtn.click();
          }
        }
        const el = document.querySelector('.btn-attack-start') as HTMLElement;
        if (!el || el.offsetWidth === 0 || window.getComputedStyle(el).display === 'none') return false;
        const isReady = el.classList.contains('display-on') && !el.classList.contains('lock') && !el.classList.contains('display-off');
        return isReady;
      }, { timeout: isTurbo ? 1000 : 2200 }, this.ctx.template.chargeAttack === false || this.ctx.template.chargeAttack === 'off' || this.ctx.template.chargeAttack === 'hold').then(() => this.page.$('.btn-attack-start.display-on, .btn-attack-start')).catch(() => null);

      if (!atkBtn) {
        if (await this.deps.combatResolution.isBattleEnded()) {
          await this.deps.combatResolution.syncCurrentHonors();
          console.log(`[Combat] Battle concluded before attack dispatch. Final Honors: ${this.ctx.state.currentScore.toLocaleString()} pt`);
          return true;
        }
        await this.deps.combatResolution.dismissCombatDrawersAndPopups().catch(() => false);
        if (await this.deps.combatResolution.isBattleEnded()) {
          await this.deps.combatResolution.syncCurrentHonors();
          console.log(`[Combat] Battle concluded after dismissing drawers. Final Honors: ${this.ctx.state.currentScore.toLocaleString()} pt`);
          return true;
        }
        atkBtn = await this.page.$('.btn-attack-start.display-on, .btn-attack-start').catch(() => null);
      }

      let atkHybridTelemetry: { x: number; y: number; dx: number; dy: number } | null = null;
      if (this.ctx.template.humanMotor !== false) {
        if (
          atkBtn &&
          typeof atkBtn.boundingBox === 'function' &&
          !(config.isProduction || config.EXECUTION_MODE === 'dom')
        ) {
          const atkBox = await atkBtn.boundingBox().catch(() => null);
          if (atkBox && atkBox.width > 6 && atkBox.height > 6) {
            const atkPt = sampleTargetCoordinate(atkBox);
            await moveMouseSmoothly(this.page, atkPt).catch(() => null);
            atkHybridTelemetry = {
              x: atkPt.x,
              y: atkPt.y,
              dx: atkPt.x - (atkBox.x + atkBox.width / 2),
              dy: atkPt.y - (atkBox.y + atkBox.height / 2),
            };
          }
        }
        if (isTurbo) {
          recordMotorAction();
          await new Promise(r => setTimeout(r, sampleHumanDelayMs(28, 0.32, { minMs: 12, maxMs: 68 })));
        } else {
          // Minimal ocular-motor reaction latency before striking attack
          await logNormalDelay(80, 0.12);
        }
      }

      const netPromise = this.deps.combatResolution.waitForNetworkResponseAndPayload(targetNet, isTurbo ? 1800 : 2400);

      let tapped = false;
      if (atkBtn) {
        const atkEval = await atkBtn.evaluate((el: any) => {
          if (!el || el.classList.contains('display-off')) return { ok: false, rect: null as any };
          let rect: { x: number; y: number; ox: number; vw: number; vh: number } | null = null;
          if (typeof el.getBoundingClientRect === 'function') {
            const r = el.getBoundingClientRect();
            if (r && r.width > 0 && r.height > 0) {
              const cx = r.left + r.width / 2;
              const cy = r.top + r.height / 2;
              const root = document.querySelector('#wrapper, .contents, .cnt-raid') as HTMLElement | null;
              const gr = root && typeof root.getBoundingClientRect === 'function' ? root.getBoundingClientRect() : null;
              const useRoot = Boolean(gr && gr.width >= 240 && cx >= gr.left - 8 && cx <= gr.right + 8);
              rect = {
                x: cx,
                y: cy,
                ox: useRoot ? Math.max(0, gr!.left) : 0,
                vw: useRoot ? Math.min(gr!.width, window.innerWidth || gr!.width) : (window.innerWidth || 600),
                vh: window.innerHeight || 960,
              };
            }
          }
          const $ = (window as any).$ || (window as any).Zepto;
          if ($) {
            $(el).trigger('tap');
          } else {
            el.click();
          }
          return { ok: true, rect };
        }).catch(() => ({ ok: false, rect: null as any }));
        tapped = Boolean(atkEval.ok);

        if (tapped) {
          if (atkHybridTelemetry && atkEval.rect) {
            emitClickTelemetry({
              m: 'hybrid',
              x: Number(atkHybridTelemetry.x.toFixed(1)),
              y: Number(atkHybridTelemetry.y.toFixed(1)),
              ox: Number(atkEval.rect.ox.toFixed(1)),
              oy: 0,
              vw: Math.round(atkEval.rect.vw),
              vh: Math.round(atkEval.rect.vh),
              dx: Number(atkHybridTelemetry.dx.toFixed(1)),
              dy: Number(atkHybridTelemetry.dy.toFixed(1)),
            });
          } else if (atkEval.rect) {
            emitClickTelemetry({
              m: 'dom',
              x: Number(atkEval.rect.x.toFixed(1)),
              y: Number(atkEval.rect.y.toFixed(1)),
              ox: Number(atkEval.rect.ox.toFixed(1)),
              oy: 0,
              vw: Math.round(atkEval.rect.vw),
              vh: Math.round(atkEval.rect.vh),
            });
          } else {
            emitClickTelemetry({ m: 'dom' });
          }
        }

        if (!tapped) {
          const box = await atkBtn.boundingBox().catch(() => null);
          if (box && box.width > 0 && box.height > 0) {
            const useHumanJitter = this.ctx.template.humanMotor !== false;
            const tapX = Math.round(box.x + box.width / 2 + (useHumanJitter ? sampleGaussian(0, 3) : 0));
            const tapY = Math.round(box.y + box.height / 2 + (useHumanJitter ? sampleGaussian(0, 2) : 0));
            await this.page.touchscreen.tap(tapX, tapY).catch(() => null);
            tapped = true;
          }
        }
      }

      if (!tapped) {
        if (await this.deps.combatResolution.isBattleEnded()) {
          await this.deps.combatResolution.syncCurrentHonors();
          console.log(`[Combat] Battle concluded before fallback tap. Final Honors: ${this.ctx.state.currentScore.toLocaleString()} pt`);
          return true;
        }
        const vp = this.page.viewport() || { width: 480, height: 960 };
        const atkX = Math.round(vp.width * 0.75);
        const atkY = Math.round(vp.height * 0.46);
        await this.page.touchscreen.tap(atkX, atkY).catch(() => null);
        await this.page.mouse.click(atkX, atkY).catch(() => null);
      }

      const netResult = await netPromise;
      const resolved = netResult.resolved;
      const json = netResult.json;

      if (json) {
        this.deps.observeBossTurnPayload?.(json, 'attack');
        this.deps.combatResolution.recordServerPayloadOutcome(json, 'Attack');
        if (json.user_id && !this.ctx.state.myUserId) this.ctx.state.myUserId = String(json.user_id);
        let directPoint: number | null = null;

        if (Array.isArray(json.multi_raid_member_info)) {
          const myId = String(this.ctx.state.myUserId || json.user_id || '');
          const myName = this.ctx.state.playerName || '';
          const me = json.multi_raid_member_info.find((m: any) => 
            (myId && String(m.user_id) === myId) || 
            (myName && (m.nickname === myName || m.name === myName)) ||
            (m.is_host && json.is_host)
          );
          if (me) {
            if (me.user_id && !this.ctx.state.myUserId) this.ctx.state.myUserId = String(me.user_id);
            if (me.point !== undefined) {
              const pt = parseInt(String(me.point).replace(/,/g, ''), 10);
              if (!isNaN(pt) && pt > 0) directPoint = pt;
            }
          }
        }

        if (directPoint === null) {
          directPoint =
            (typeof json.status?.user_point === 'number' && json.status.user_point > 0 ? json.status.user_point : null) ??
            (typeof json.user_point === 'number' && json.user_point > 0 ? json.user_point : null) ??
            (typeof json.point_info?.user_point === 'number' && json.point_info.user_point > 0 ? json.point_info.user_point : null) ??
            (typeof json.player?.point === 'number' && json.player.point > 0 ? json.player.point : null);
        }

        const payloadKey = `${json.raid_id || 'battle'}_t${json.status?.turn || json.turn || ''}_hp${json.status?.boss?.param?.[0]?.hp ?? ''}`;

        if (directPoint !== null) {
          this.ctx.state.currentScore = Math.max(this.ctx.state.currentScore, directPoint);
          this.ctx.state.lastProcessedAttackKey = payloadKey;
        } else if (this.ctx.state.lastProcessedAttackKey !== payloadKey) {
          this.ctx.state.lastProcessedAttackKey = payloadKey;
          const turnDmg = CombatResolutionService.extractTurnDamage(json);
          if (turnDmg > 0) {
            const turnHonors = Math.floor(turnDmg / 100);
            this.ctx.state.currentScore += turnHonors;
          }
        }

        if (json.status?.turn !== undefined) this.ctx.state.currentTurn = Number(json.status.turn);
        else if (json.turn !== undefined) this.ctx.state.currentTurn = Number(json.turn);

        let caCount = 0;
        if (Array.isArray(json.scenario)) {
          caCount = json.scenario.filter((ev: any) => ev && (ev.cmd === 'special' || ev.cmd === 'special_npc')).length;
        }
        const lockoutMs = caCount >= 5 ? 11500 : caCount === 4 ? 10000 : caCount === 3 ? 7800 : caCount === 2 ? 5500 : caCount === 1 ? 3400 : 1400;
        this.ctx.state.lastAttackLockoutExpires = Date.now() + lockoutMs;
      }

      const clientState = await this.page.evaluate((prevTurn: number, prevBossHp: number) => {
        const stage = (window as any).stage;
        const gStatus = stage?.gGameStatus;
        const pJsn = stage?.pJsnData;
        const currentTurn = Number(pJsn?.turn || gStatus?.turn || 0);
        const rawBoss = gStatus?.boss?.param || pJsn?.boss?.param || [];
        const firstBoss = Array.isArray(rawBoss) ? rawBoss[0] : Object.values(rawBoss || {})[0];
        const currentBossHp = firstBoss && (firstBoss as any).hp !== undefined ? Number((firstBoss as any).hp) : -1;

        const atkEl = document.querySelector('.btn-attack-start') as HTMLElement | null;
        const backEl = document.querySelector('.btn-command-back.display-on') as HTMLElement | null;
        const drawerOpen = Boolean(backEl && backEl.offsetParent !== null && window.getComputedStyle(backEl).display !== 'none');
        const atkHiddenAfterTap = Boolean(
          atkEl &&
          (atkEl.classList.contains('display-off') || atkEl.classList.contains('lock') || window.getComputedStyle(atkEl).display === 'none') &&
          !drawerOpen
        );
        const attackInProgress = Boolean(
          gStatus?.attacking === 1 ||
          gStatus?.attacking === true ||
          gStatus?.turn_ing === 1 ||
          atkHiddenAfterTap
        );

        return {
          currentTurn,
          turnAdvanced: prevTurn > 0 && currentTurn > prevTurn,
          bossHpDropped: prevBossHp > 0 && currentBossHp >= 0 && currentBossHp < prevBossHp,
          attackInProgress
        };
      }, baselineTurn, baselineBossHp).catch(() => ({
        currentTurn: 0,
        turnAdvanced: false,
        bossHpDropped: false,
        attackInProgress: false
      }));

      const serverTurnAdvanced = clientState.turnAdvanced || this.ctx.state.currentTurn > baselineTurn;
      const serverHonorsIncreased = this.ctx.state.currentScore > initialHonors;

      if (resolved || serverTurnAdvanced || serverHonorsIncreased || clientState.bossHpDropped) {
        if (clientState.currentTurn > this.ctx.state.currentTurn) {
          this.ctx.state.currentTurn = clientState.currentTurn;
        }
        await this.deps.combatResolution.syncCurrentHonors();
        console.log(`[Combat] Attack registered successfully (attempt ${attempt}). Honors: ${this.ctx.state.currentScore.toLocaleString()} pt`);
        this.stepMonitor.recordStepReceipt({
          runNumber: (this.ctx.state.totalCompletedRuns || 0) + 1,
          stepNumber: this.ctx.state.activeStepNum || 1,
          step,
          status: resolved ? 'CONFIRMED_NETWORK' : 'CONFIRMED_STATE_MUTATION',
          verified: true,
          attempts: attempt,
          durationMs: 0,
          honorsGained: Math.max(0, this.ctx.state.currentScore - initialHonors),
          networkConfirmed: resolved,
          stateMutated: serverTurnAdvanced || serverHonorsIncreased || clientState.bossHpDropped,
          recastTransition: `T${baselineTurn}->T${this.ctx.state.currentTurn}`
        });
        await this.deps.combatResolution.getAndLogEnemyHp(`Turn ${this.ctx.state.currentTurn} Attack`);
        return true;
      }

      if (await this.deps.combatResolution.isBattleEnded()) {
        await this.deps.combatResolution.syncCurrentHonors();
        console.log(`[Combat] Battle concluded during attack attempt. Final Honors: ${this.ctx.state.currentScore.toLocaleString()} pt`);
        this.stepMonitor.recordStepReceipt({
          runNumber: (this.ctx.state.totalCompletedRuns || 0) + 1,
          stepNumber: this.ctx.state.activeStepNum || 1,
          step,
          status: 'SKIPPED_BATTLE_ENDED',
          verified: true,
          attempts: attempt,
          durationMs: 0,
          honorsGained: Math.max(0, this.ctx.state.currentScore - initialHonors),
          networkConfirmed: false,
          stateMutated: true,
          reason: 'Battle concluded during attack attempt'
        });
        return true;
      }

      if (clientState.attackInProgress) {
        console.log(`[Combat] Attack already in progress on attempt ${attempt}/${maxAttempts}. Reloading (F5) to skip animation & sync turn...`);
        await this.executeFastAttackSyncReload(isTurbo);
        (this.ctx.state as any).lastAttackReloadedAt = Date.now();
        console.log(`[Combat] Attack synced via reload (attempt ${attempt}). Honors: ${this.ctx.state.currentScore.toLocaleString()} pt`);
        this.stepMonitor.recordStepReceipt({
          runNumber: (this.ctx.state.totalCompletedRuns || 0) + 1,
          stepNumber: this.ctx.state.activeStepNum || 1,
          step,
          status: 'CONFIRMED_STATE_MUTATION',
          verified: true,
          attempts: attempt,
          durationMs: 0,
          honorsGained: Math.max(0, this.ctx.state.currentScore - initialHonors),
          networkConfirmed: false,
          stateMutated: true,
          recastTransition: `T${baselineTurn}->T${this.ctx.state.currentTurn}`
        });
        return true;
      }

      console.warn(`[Combat] Attack unacknowledged on attempt ${attempt}/${maxAttempts}. Checking if attack already executed & reloading (F5)...`);
      await this.deps.combatResolution.checkAndDismissProcessingTurnPopup();
      await this.executeFastAttackSyncReload(isTurbo);

      if (await this.deps.combatResolution.isBattleEnded()) {
        await this.deps.combatResolution.syncCurrentHonors();
        (this.ctx.state as any).lastAttackReloadedAt = Date.now();
        console.log(`[Combat] Battle concluded upon post-attack reload check. Final Honors: ${this.ctx.state.currentScore.toLocaleString()} pt`);
        this.stepMonitor.recordStepReceipt({
          runNumber: (this.ctx.state.totalCompletedRuns || 0) + 1,
          stepNumber: this.ctx.state.activeStepNum || 1,
          step,
          status: 'CONFIRMED_STATE_MUTATION',
          verified: true,
          attempts: attempt,
          durationMs: 0,
          honorsGained: Math.max(0, this.ctx.state.currentScore - initialHonors),
          networkConfirmed: false,
          stateMutated: true,
          reason: 'Battle concluded upon post-attack reload check'
        });
        return true;
      }

      const postReloadState = await this.page.evaluate((prevTurn: number, prevBossHp: number) => {
        const stage = (window as any).stage;
        const gStatus = stage?.gGameStatus;
        const pJsn = stage?.pJsnData;
        const currentTurn = Number(pJsn?.turn || gStatus?.turn || 0);
        const rawBoss = gStatus?.boss?.param || pJsn?.boss?.param || [];
        const firstBoss = Array.isArray(rawBoss) ? rawBoss[0] : Object.values(rawBoss || {})[0];
        const currentBossHp = firstBoss && (firstBoss as any).hp !== undefined ? Number((firstBoss as any).hp) : -1;
        return {
          currentTurn,
          turnAdvanced: prevTurn > 0 && currentTurn > prevTurn,
          bossHpDropped: prevBossHp > 0 && currentBossHp >= 0 && currentBossHp < prevBossHp
        };
      }, baselineTurn, baselineBossHp).catch(() => ({
        currentTurn: 0,
        turnAdvanced: false,
        bossHpDropped: false
      }));

      if (postReloadState.currentTurn > this.ctx.state.currentTurn) {
        this.ctx.state.currentTurn = postReloadState.currentTurn;
      }

      const confirmedAfterReload =
        postReloadState.turnAdvanced ||
        postReloadState.bossHpDropped ||
        this.ctx.state.currentTurn > baselineTurn ||
        this.ctx.state.currentScore > initialHonors;

      if (confirmedAfterReload) {
        (this.ctx.state as any).lastAttackReloadedAt = Date.now();
        console.log(`[Combat] Post-reload verification confirmed attack already executed (Turn ${baselineTurn} -> ${this.ctx.state.currentTurn}). Honors: ${this.ctx.state.currentScore.toLocaleString()} pt`);
        this.stepMonitor.recordStepReceipt({
          runNumber: (this.ctx.state.totalCompletedRuns || 0) + 1,
          stepNumber: this.ctx.state.activeStepNum || 1,
          step,
          status: 'CONFIRMED_STATE_MUTATION',
          verified: true,
          attempts: attempt,
          durationMs: 0,
          honorsGained: Math.max(0, this.ctx.state.currentScore - initialHonors),
          networkConfirmed: false,
          stateMutated: true,
          recastTransition: `T${baselineTurn}->T${this.ctx.state.currentTurn}`
        });
        return true;
      }

      console.log(`[Combat] Post-reload check: attack not yet executed (Turn ${this.ctx.state.currentTurn || baselineTurn}). Retrying immediately on refreshed state...`);
    }

    this.stepMonitor.recordStepReceipt({
      runNumber: (this.ctx.state.totalCompletedRuns || 0) + 1,
      stepNumber: this.ctx.state.activeStepNum || 1,
      step,
      status: 'FAILED_TIMEOUT',
      verified: false,
      attempts: maxAttempts,
      durationMs: 0,
      networkConfirmed: false,
      stateMutated: false,
      reason: 'All 5 attack dispatch & reload verification attempts failed'
    });
    return false;
  }

  /**
   * Performs a fast in-combat reload to resync turn/honors state when an attack is already in progress or unacknowledged.
   */
  private async executeFastAttackSyncReload(isTurbo: boolean): Promise<void> {
    await Promise.all([
      this.page.waitForNavigation({ waitUntil: 'domcontentloaded', timeout: 8000 }).catch(() => null),
      this.page.evaluate(() => location.reload()).catch(() => null)
    ]);
    await this.deps.combatResolution.checkAndDismissProcessingTurnPopup();
    await this.deps.combatResolution.waitForBattleToMount(isTurbo ? 4000 : 6000);
    await this.deps.combatResolution.checkAndDismissProcessingTurnPopup();
    await this.deps.combatResolution.syncCurrentHonors();
    const updatedTurn = await this.page.evaluate(() => {
      const stage = (window as any).stage;
      return Number(stage?.pJsnData?.turn || stage?.gGameStatus?.turn || 0);
    }).catch(() => 0);
    if (updatedTurn > 0) {
      this.ctx.state.currentTurn = updatedTurn;
    }
  }

  /**
   * Instant reload (F5) to skip animation frames.
   */
  public async handleReload(step: WorkflowStep): Promise<boolean> {
    await this.yieldIfUserIntervening();
    if (this.ctx.state.stopRequested) return false;
    const isTurbo = this.ctx.template?.speedProfile === 'turbo' || getSpeedProfile() === 'turbo';
    const lastAttackReloadedAt = Number((this.ctx.state as any).lastAttackReloadedAt || 0);
    const alreadyReloadedByAttack = lastAttackReloadedAt > 0 && (Date.now() - lastAttackReloadedAt < 2000);
    (this.ctx.state as any).lastAttackReloadedAt = 0;

    if (alreadyReloadedByAttack) {
      console.log('[Combat] ⏩ Skipping redundant F5 reload (already reloaded during attack verification).');
    } else {
      if (this.ctx.state.serverBattleEnded) {
        const { stillInCombat } = await this.deps.combatResolution.waitForPostKillSettlementBeforeReload();
        if (!stillInCombat) {
          console.log('[Combat] Skipping post-kill F5 reload (battle already transitioned to result screen).');
          return true;
        }
      }
      await Promise.all([
        this.page.waitForNavigation({ waitUntil: 'domcontentloaded', timeout: 10000 }).catch(() => null),
        this.page.evaluate(() => location.reload()).catch(() => null)
      ]);
      if (!isTurbo) await logNormalDelay(60, 0.1);
      await this.deps.combatResolution.checkAndDismissProcessingTurnPopup();
      await this.deps.combatResolution.waitForBattleToMount(isTurbo ? 5000 : 8000);
      await this.deps.combatResolution.checkAndDismissProcessingTurnPopup();
    }

    const isManual = this.isManualWorkflow();
    const reloadAnimCfg = getAnimationSpeedupSettings();
    const shouldRestoreCaOn =
      !step.preserveCaState &&
      this.ctx.template.chargeAttack !== false &&
      this.ctx.template.chargeAttack !== 'off' &&
      this.ctx.template.chargeAttack !== 'hold';
    await this.page.evaluate((manual: boolean, targetFps: number, allowSpeedup: boolean, tickMs: number, restoreCaOn: boolean) => {
      if (allowSpeedup) {
        const cjs = (window as any).createjs;
        if (cjs?.Ticker) {
          cjs.Ticker.framerate = targetFps;
          if (typeof cjs.Ticker.setInterval === 'function') {
            cjs.Ticker.setInterval(1000 / targetFps);
          }
        }
        if (cjs?.Tween?.tick) {
          cjs.Tween.tick(tickMs, false);
        }
      }
      const stage = (window as any).stage;
      const gStatus = stage?.gGameStatus;
      if (manual) {
        const auto = document.querySelector('.btn-auto, .btn-ability-auto, #btn-auto') as HTMLElement;
        const isAutoActive = gStatus?.auto_attack === 1 || gStatus?.auto_attack === true ||
          (auto && (auto.classList.contains('active') || auto.classList.contains('btn-auto-active')));
        if (auto && isAutoActive) {
          const $ = (window as any).$ || (window as any).Zepto;
          if ($) $(auto).trigger('tap');
          else auto.click();
        }
      } else {
        const ready = document.querySelector('.prt-ready, .cnt-ready, .prt-popup-ready') as HTMLElement;
        if (ready) {
          const $ = (window as any).$ || (window as any).Zepto;
          if ($) $(ready).trigger('tap');
          ready.click();
        }
      }
      if (restoreCaOn) {
        const lockBtn = document.querySelector('.btn-lock.lock1') as HTMLElement;
        if (lockBtn && lockBtn.offsetParent !== null) {
          const $ = (window as any).$ || (window as any).Zepto;
          if ($) $(lockBtn).trigger('tap');
          else lockBtn.click();
        }
      }
    }, isManual, reloadAnimCfg.tickerFps, reloadAnimCfg.enabled, Math.round(2000 * reloadAnimCfg.tickScale), shouldRestoreCaOn).catch(() => null);

    if (!isTurbo) await logNormalDelay(100, 0.1);

    // Wait out server-side Charge Attack (Ougi) lockout window before executing next turn's skills/summons
    // Only wait if there are subsequent combat actions in the pipeline (skip wait if reload is followed only by confirm_result)
    const remainingSteps = (this.ctx.template?.steps || []).slice(this.ctx.state.activeStepNum || 0);
    const hasSubsequentCombatSteps = remainingSteps.some(s =>
      ['skill', 'summon', 'quick_call', 'attack', 'tap_ready', 'repeat', 'smart_full_auto'].includes((s.code || s.action) as string)
    );
    if (hasSubsequentCombatSteps && this.ctx.state.lastAttackLockoutExpires > Date.now()) {
      const waitRemainingMs = this.ctx.state.lastAttackLockoutExpires - Date.now();
      if (waitRemainingMs > 400) {
        console.log(`[Combat] ⏳ Awaiting post-Ougi server lockout (${(waitRemainingMs / 1000).toFixed(1)}s remaining)...`);
        while (Date.now() < this.ctx.state.lastAttackLockoutExpires) {
          if (this.ctx.state.stopRequested) break;
          await this.deps.combatResolution.checkAndDismissProcessingTurnPopup();
          if (await this.deps.combatResolution.isBattleEnded()) break;
          await new Promise(r => setTimeout(r, 250));
        }
        await this.deps.combatResolution.checkAndDismissProcessingTurnPopup();
      }
    }

    await this.deps.combatResolution.syncCurrentHonors();
    const updatedTurn = await this.page.evaluate(() => {
      const stage = (window as any).stage;
      return Number(stage?.pJsnData?.turn || stage?.gGameStatus?.turn || 0);
    }).catch(() => 0);
    if (updatedTurn > 0) {
      this.ctx.state.currentTurn = updatedTurn;
    }

    if (hasSubsequentCombatSteps) {
      await this.deps.combatResolution.waitForCombatInputReady(isTurbo ? 1200 : 2500);
    }
    await this.deps.combatResolution.getAndLogEnemyHp('Post-Reload');
    return true;
  }

  /**
   * Clicks an arbitrary selector with intelligent child-element unwrapping and dual-dispatch.
   */
  public async handleClick(step: WorkflowStep): Promise<boolean> {
    if (!step.target) return false;
    if (step.target === 'back' || step.target === 'back button') {
      const clickedDrawerBack = await this.page.evaluate(() => {
        const drawerBack = document.querySelector('.btn-command-back.display-on') as HTMLElement;
        if (drawerBack && drawerBack.offsetParent !== null) {
          const $ = (window as any).$ || (window as any).Zepto;
          if ($) $(drawerBack).trigger('tap');
          drawerBack.click();
          return true;
        }
        return false;
      }).catch(() => false);

      if (!clickedDrawerBack) {
        await this.page.evaluate(() => {
          window.history.back();
        }).catch(() => null);
      }
      return true;
    }
    const el = await this.page.waitForSelector(step.target, { visible: true, timeout: step.timeoutMs || 3000 }).catch(() => null);
    if (el) {
      const clicked = await this.page.evaluate((sel: string) => {
        const target = document.querySelector(sel) as HTMLElement;
        if (!target) return false;
        const clickable = target.matches('button, a, input, select, [role="button"]')
          ? target
          : (target.querySelector('button, a, input, [role="button"]') as HTMLElement) || target;
        const $ = (window as any).$ || (window as any).Zepto;
        if ($) $(clickable).trigger('tap');
        clickable.click();
        return true;
      }, step.target).catch(() => false);

      if (!clicked) {
        await humanizedClick(this.page, el);
      }
      return true;
    }
    return step.optional ? true : false;
  }

  // [Fixed] Bagian ini mengatur penjaga target honors minimum dan penutup akhir battle termasuk safety-net reload.
  // Verifikasi: tests/unit/combat-outcome.test.ts
  /**
   * Honors Guard: continues combat attack loop until minimum required honors are attained.
   */
  public async ensureMinimumHonors(minHonors = 1500000, maxExtraTurns = 25): Promise<void> {
    if (this.ctx.template.honorGuard === false || this.isSoloQuest()) return;

    const exitHpCutoff = this.ctx.template?.exitIfHpPct ?? (
      (!this.isSoloQuest() && (this.ctx.template?.targetEnemy === 'Seofon' || String(this.ctx.template?.targetRaidQuestId) === '305411')) ? 12 : undefined
    );
    if (exitHpCutoff !== undefined) {
      const enemy = await this.deps.combatResolution.getAndLogEnemyHp();
      if (enemy && (enemy.isDefeated || enemy.hpPct <= exitHpCutoff)) {
        console.log(`[Honors Guard] Boss HP (${enemy.hpPct.toFixed(1)}%) already at or below cutoff threshold (${exitHpCutoff}%). Honors will not count past 10%; skipping extra attack turns.`);
        return;
      }
    }

    await this.deps.combatResolution.syncCurrentHonors();
    if (this.ctx.state.currentScore >= minHonors) {
      console.log(`[Honors Guard] Minimum honor met (${this.ctx.state.currentScore.toLocaleString()} >= ${minHonors.toLocaleString()} pt).`);
      return;
    }

    if (await this.deps.combatResolution.isBattleEnded()) {
      console.log(`[Honors Guard] Battle concluded with ${this.ctx.state.currentScore.toLocaleString()} pt.`);
      return;
    }

    console.log(`[Honors Guard] Current honors (${this.ctx.state.currentScore.toLocaleString()} pt) below minimum threshold (${minHonors.toLocaleString()} pt). Continuing attack loop...`);

    const usesTapReady = this.ctx.template.steps.some(s => s.code === 'tap_ready' || s.action === 'tap_ready');
    let consecutiveUnchangedTurns = 0;
    let lastObservedHonors = this.ctx.state.currentScore;

    for (let extra = 1; extra <= maxExtraTurns; extra++) {
      if (this.ctx.state.stopRequested) break;
      if (await this.deps.combatResolution.isBattleEnded()) {
        console.log('[Honors Guard] Battle concluded during extra turns.');
        break;
      }

      if (exitHpCutoff !== undefined) {
        const enemy = await this.deps.combatResolution.getAndLogEnemyHp();
        if (enemy && (enemy.isDefeated || enemy.hpPct <= exitHpCutoff)) {
          console.log(`[Honors Guard] 🏁 Boss HP (${enemy.hpPct.toFixed(1)}%) reached cutoff threshold (${exitHpCutoff}%). Honors will not count past 10%; exiting guard loop to check another raid.`);
          break;
        }
      }

      await this.deps.combatResolution.syncCurrentHonors();
      if (this.ctx.state.currentScore >= minHonors) {
        console.log(`[Honors Guard] Target honors reached on extra turn ${extra} (${this.ctx.state.currentScore.toLocaleString()} >= ${minHonors.toLocaleString()} pt).`);
        break;
      }

      if (extra > 1 && this.ctx.state.currentScore === lastObservedHonors) {
        consecutiveUnchangedTurns++;
        if (consecutiveUnchangedTurns >= 3) {
          console.log('[Honors Guard] Honors unchanged for 3 consecutive turns. Battle concluded or stalled; exiting guard loop.');
          break;
        }
      } else {
        consecutiveUnchangedTurns = 0;
      }
      lastObservedHonors = this.ctx.state.currentScore;

      const pct = ((this.ctx.state.currentScore / minHonors) * 100).toFixed(1);
      console.log(`[Honors Guard] Extra attack turn ${extra}/${maxExtraTurns} (Honors: ${this.ctx.state.currentScore.toLocaleString()} / ${minHonors.toLocaleString()} pt - ${pct}%)...`);

      if (usesTapReady) {
        const ok = await this.handleTapReady({ code: 'tap_ready' });
        if (ok) {
          await this.handleReload({ code: 'reload' });
        } else {
          await this.handleAttack({ code: 'attack', waitForNetwork: 'normal_attack_result.json' });
          await this.handleReload({ code: 'reload' });
        }
      } else {
        await this.handleAttack({ code: 'attack', waitForNetwork: 'normal_attack_result.json' });
        await this.handleReload({ code: 'reload' });
      }

      await this.deps.combatResolution.syncCurrentHonors();
    }
  }

  /**
   * Concludes combat if the burst rotation completed but the enemy is still alive.
   * Dispatches attack + reload iterations until isBattleEnded() is true or maxExtraTurns reached.
   */
  public async ensureBattleConcluded(maxExtraTurns = 10): Promise<boolean> {
    let isEnded = await this.deps.combatResolution.isBattleEnded();
    if (isEnded) return true;

    if (await this.deps.combatResolution.isCombatUiLockedOrAnimating()) {
      console.log('[Combat] Burst steps completed while UI is still animating/locked. Reloading once to verify server battle conclusion...');
      await this.handleReload({ code: 'reload' });
      await logNormalDelay(300, 0.1);
      isEnded = await this.deps.combatResolution.isBattleEnded();
      if (isEnded) {
        console.log('[Combat] Battle already concluded on server after animation sync reload.');
        return true;
      }
    }

    console.log('[Combat] Burst steps completed, verifying battle conclusion...');
    let extraTurn = 0;
    while (!isEnded && extraTurn < maxExtraTurns) {
      if (this.ctx.state.stopRequested) return false;
      extraTurn++;
      console.log(`[Combat] Battle active after burst. Dispatching finisher turn ${extraTurn}/${maxExtraTurns}...`);

      await this.handleAttack({ code: 'attack', waitForNetwork: 'normal_attack_result.json' });
      await logNormalDelay(300, 0.1);

      await this.handleReload({ code: 'reload' });
      await logNormalDelay(300, 0.1);

      isEnded = await this.deps.combatResolution.isBattleEnded();
      if (isEnded) {
        console.log(`[Combat] Battle successfully concluded after ${extraTurn} finisher turn(s).`);
        return true;
      }
    }

    return isEnded;
  }
}

