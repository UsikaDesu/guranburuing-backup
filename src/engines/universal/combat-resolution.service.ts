// src/engines/universal/combat-resolution.service.ts
// Peta file:
// - syncCurrentHonors: sinkronisasi poin honors dari stage.pJsnData / gGameStatus dan DOM
// - recordServerPayloadOutcome, isCombatUiLockedOrAnimating, isBattleEnded, getAndLogEnemyHp: status selesai & HP
// - ensureInitialCombatReady, waitForCombatInputReady, waitForWave, waitForBattleToMount: sinkronisasi kesiapan UI
// - inspectDomForGoldBar, inspectDomForEternitySand, broadcast*: deteksi rare drop DOM dan notifikasi alert
// - checkAndDismissProcessingTurnPopup, handleConfirmResult, resolveLingeringState: settlement hasil & recovery
// - waitForCombatTurnResolution & waitForNetworkResponseAndPayload: penunggu respon jaringan per aksi
// - inspectBattlePayloadOutcome, applyServerPayloadOutcome, extractTurnDamage: parser outcome server & damage
import { HTTPResponse, Page } from 'puppeteer-core';
import { humanizedClick, logNormalDelay, sampleGaussian, sampleHumanDelayMs, getSpeedProfile } from '../../human-motor.js';
import { UniversalContext, isQuietTelemetryContext } from './types.js';
import { config, getAnimationSpeedupSettings } from '../../config.js';
import { isSoloWorkflowTemplate } from '../../types/workflow.types.js';
import { LootTrackerService } from '../../services/telemetry/loot-tracker.service.js';
import { goldBarTracker } from '../../services/telemetry/gold-bar-tracker.service.js';
import { eternitySandTracker } from '../../services/telemetry/eternity-sand-tracker.service.js';
import { discordDmRelay } from '../../relay/discord-dm-relay.js';
import { waitForUserInterventionCooldown } from './user-intervention.service.js';

/**
 * Server-authoritative outcome extracted from combat JSON payloads (start/summon/ability/attack).
 */
export interface BattlePayloadOutcome {
  battleEnded: boolean;
  waveEnded: boolean;
  reason?: string;
  bossHp: number | null;
  bossMaxHp: number | null;
  hasAliveBoss: boolean;
  bossCount: number | null;
  currentWave: number | null;
  totalWaves: number | null;
}

export function computePostKillReloadDelayMs(params: {
  serverBattleEndedAt?: number | null;
  serverBattleEndedReason?: string;
  nowMs?: number;
  isTurbo?: boolean;
}): number {
  const endedAt = params.serverBattleEndedAt;
  if (!endedAt || endedAt <= 0) return 0;

  const reason = params.serverBattleEndedReason || '';
  const isSummonKill = /summon/i.test(reason);
  const minSettleMs = isSummonKill
    ? 2000
    : (params.isTurbo ? 900 : 1200);

  const elapsed = Math.max(0, (params.nowMs ?? Date.now()) - endedAt);
  return Math.max(0, minSettleMs - elapsed);
}

/**
 * Service orchestrating combat readiness, turn polling, honors synchronization,
 * loot inspection, and result screen confirmation.
 * Adheres to SRP: Exclusively handles combat lifecycle state & battle outcome resolution.
 */
export class CombatResolutionService {
  constructor(private ctx: UniversalContext) {}

  public get page(): Page {
    return this.ctx.page;
  }

  public isSoloQuest(): boolean {
    return isSoloWorkflowTemplate(this.ctx?.template);
  }

  // Bagian ini mengatur sinkronisasi poin honors pemain dari stage game dan elemen DOM.
  public async syncCurrentHonors(): Promise<number> {
    // Solo quests (Arcarum, Replicard, Fate Story, etc.) have no multi-raid honors or blue chests
    if (this.isSoloQuest()) {
      return 0;
    }

    try {
      const result = await this.page.evaluate((cachedId, accountName) => {
        const stage = (window as any).stage;
        const pJsn = stage?.pJsnData;
        let detectedUserId = cachedId || '';

        // 1. Authoritative: multi_raid_member_info from stage.pJsnData
        if (pJsn?.multi_raid_member_info && Array.isArray(pJsn.multi_raid_member_info)) {
          const myId = String(cachedId || pJsn.user_id || (window as any).Game?.userId || '');
          const me = pJsn.multi_raid_member_info.find((m: any) => 
            (myId && String(m.user_id) === myId) || 
            (accountName && (m.nickname === accountName || m.name === accountName)) ||
            (m.is_host && pJsn.is_host)
          );
          if (me) {
            if (me.user_id) detectedUserId = String(me.user_id);
            if (me.point !== undefined) {
              const pt = parseInt(String(me.point).replace(/,/g, ''), 10);
              if (!isNaN(pt) && pt > 0) return { score: pt, userId: detectedUserId };
            }
          }
        }

        if (pJsn?.user_id) detectedUserId = String(pJsn.user_id);

        // 2. Direct server user_point from stage.pJsnData
        if (pJsn?.user_point !== undefined) {
          const pt = parseInt(String(pJsn.user_point).replace(/,/g, ''), 10);
          if (!isNaN(pt) && pt > 0) return { score: pt, userId: detectedUserId };
        }

        // 3. Direct server point_info from stage.pJsnData
        if (pJsn?.point_info?.user_point !== undefined) {
          const pt = parseInt(String(pJsn.point_info.user_point).replace(/,/g, ''), 10);
          if (!isNaN(pt) && pt > 0) return { score: pt, userId: detectedUserId };
        }

        // 4. stage.gGameStatus.player.point
        if (stage?.gGameStatus?.player?.point !== undefined) {
          const pt = parseInt(String(stage.gGameStatus.player.point).replace(/,/g, ''), 10);
          if (!isNaN(pt) && pt > 0) return { score: pt, userId: detectedUserId };
        }

        // 5. In raid & result DOM elements
        const pointEls = Array.from(document.querySelectorAll('.txt-user-point, .prt-user-point, .txt-point, .prt-point, .prt-point-info .txt-point, .lis-user.user-me .txt-point'));
        for (const el of pointEls) {
          const text = (el as HTMLElement).innerText || '';
          const match = text.match(/(?:honors|貢献度|point)?\s*[:：]?\s*([0-9,]+)\s*(?:pt)?/i);
          if (match && match[1]) {
            const num = parseInt(match[1].replace(/,/g, ''), 10);
            if (!isNaN(num) && num > 0) return { score: num, userId: detectedUserId };
          }
        }

        // 6. Look for raid info displaying honors / points (e.g. "... pt")
        const isResultPage = window.location.hash.includes('result');
        const selector = isResultPage
          ? '.prt-raid-info *, .cnt-raid-info *, .prt-result-cnt *'
          : '.prt-raid-info *, .cnt-raid-info *, .cnt-raid *';
        const ptElements = Array.from(document.querySelectorAll(selector));
        for (const el of ptElements) {
          if ((el as HTMLElement).offsetParent === null) continue;
          const text = (el as HTMLElement).innerText?.trim() || '';
          if (text.includes('pt') && text.length < 25) {
            const num = parseInt(text.replace(/[^0-9]/g, ''), 10);
            if (!isNaN(num) && num > 0) return { score: num, userId: detectedUserId };
          }
        }

        return { score: 0, userId: detectedUserId };
      }, this.ctx.state.myUserId, this.ctx.state.playerName || '').catch(() => ({ score: 0, userId: '' }));

      if (result.userId && !this.ctx.state.myUserId) {
        this.ctx.state.myUserId = result.userId;
      }

      if (result.score > this.ctx.state.currentScore) {
        this.ctx.state.currentScore = result.score;
        if (this.ctx.template.targetScore) {
          const target = this.ctx.template.targetScore;
          const pct = ((this.ctx.state.currentScore / target) * 100).toFixed(1);
          console.log(`[Honors] Synced: ${this.ctx.state.currentScore.toLocaleString()} / ${target.toLocaleString()} pt (${pct}%)`);
        } else {
          console.log(`[Honors] Synced: ${this.ctx.state.currentScore.toLocaleString()} pt`);
        }
      }
      return this.ctx.state.currentScore;
    } catch {
      return this.ctx.state.currentScore;
    }
  }

  // [Fixed] Bagian ini mengatur deteksi selesai battle berbasis payload server, lock UI, dan status defeated.
  // Verifikasi: tests/unit/combat-outcome.test.ts
  public recordServerPayloadOutcome(payload: any, sourceLabel: string): BattlePayloadOutcome {
    return CombatResolutionService.applyServerPayloadOutcome(this.ctx, payload, sourceLabel);
  }

  public async isCombatUiLockedOrAnimating(): Promise<boolean> {
    try {
      return await this.page.evaluate(() => {
        const stage = (window as any).stage;
        const gStatus = stage?.gGameStatus;
        if (gStatus?.lock || gStatus?.btn_lock || gStatus?.attacking || gStatus?.ability_turn) {
          return true;
        }
        if (typeof document === 'undefined') {
          return false;
        }
        const atk = document.querySelector('.btn-attack-start') as HTMLElement | null;
        if (!atk) return true;
        const style = typeof window.getComputedStyle === 'function' ? window.getComputedStyle(atk) : null;
        if (
          (atk.offsetWidth !== undefined && atk.offsetWidth <= 0) ||
          (style && style.display === 'none') ||
          atk.classList?.contains('display-off') ||
          atk.classList?.contains('lock') ||
          !atk.classList?.contains('display-on')
        ) {
          return true;
        }
        return false;
      }).catch(() => false);
    } catch {
      return false;
    }
  }

  public async isBattleEnded(): Promise<boolean> {
    if (this.ctx.state.serverBattleEnded) {
      return true;
    }

    try {
      const hash = await this.page.evaluate(() => window.location.hash).catch(() => '');
      if (
        hash.includes('result') ||
        hash.includes('supporter') ||
        hash.includes('mypage') ||
        hash.includes('quest/index') ||
        hash.includes('quest/assist') ||
        hash.includes('quest/extra')
      ) {
        return true;
      }

      const templateWaves = this.ctx.template?.waves;

      return await this.page.evaluate((tmplWaves?: number) => {
        const hasVisibleResult = Array.from(document.querySelectorAll('.pop-raid-result, .prt-result-head, .btn-result, .prt-command-end')).some(
          el => (el as HTMLElement).offsetParent !== null && window.getComputedStyle(el).display !== 'none'
        );
        if (hasVisibleResult) {
          return true;
        }

        const stage = (window as any).stage;
        const gStatus = stage?.gGameStatus;
        const pJsn = stage?.pJsnData;

        // 1. Explicit victory/defeat flags
        if (gStatus?.win || gStatus?.lose || pJsn?.is_clear || pJsn?.finish || pJsn?.is_defeat) {
          return true;
        }

        // 1b. Defeat / revival popup check when party is wiped
        const hasDefeatPopup = Array.from(document.querySelectorAll('.pop-revival, .btn-revival, .btn-retire')).some(
          el => (el as HTMLElement).offsetParent !== null && window.getComputedStyle(el).display !== 'none'
        );
        if (hasDefeatPopup) {
          return true;
        }

        // 2. Multi-wave awareness:
        // In multi-wave quests (e.g. Slime Search: 2 battles, Angel Halo: 3 battles),
        // battle 1 boss dying does NOT conclude the overall quest!
        let currentWave = 1;
        let totalWaves = tmplWaves ?? 1;

        if (pJsn?.battle && typeof pJsn.battle === 'object') {
          currentWave = Number(pJsn.battle.count ?? pJsn.battle.current ?? 1);
          totalWaves = Number(pJsn.battle.total ?? pJsn.battle.total_battle ?? tmplWaves ?? 1);
        } else if (gStatus?.battle && typeof gStatus.battle === 'object') {
          currentWave = Number(gStatus.battle.count ?? gStatus.battle.current ?? 1);
          totalWaves = Number(gStatus.battle.total ?? gStatus.battle.total_battle ?? tmplWaves ?? 1);
        } else {
          currentWave = Number(gStatus?.battle ?? pJsn?.battle ?? 1);
          totalWaves = Number(
            gStatus?.total_battle ?? 
            gStatus?.battle_total ?? 
            pJsn?.total_battle ?? 
            pJsn?.battle_total ?? 
            tmplWaves ??
            1
          );
        }

        if (isNaN(currentWave) || currentWave < 1) currentWave = 1;
        if (isNaN(totalWaves) || totalWaves < 1) totalWaves = tmplWaves ?? 1;

        let domWave = 0;
        let domTotalWaves = 0;
        const battleNumEl = document.querySelector('.prt-battle-num, .prt-turn-info .prt-battle-num');
        if (battleNumEl) {
          const m = (battleNumEl.textContent || '').match(/(\d+)\s*\/\s*(\d+)/);
          if (m) {
            domWave = parseInt(m[1], 10);
            domTotalWaves = parseInt(m[2], 10);
          }
        }

        const effectiveWave = Math.max(currentWave, domWave);
        const effectiveTotalWaves = Math.max(totalWaves, domTotalWaves, tmplWaves ?? 1);

        // Check if ANY boss is still alive across all active boss params
        const rawBoss = gStatus?.boss?.param || pJsn?.boss?.param || stage?.gEnemyStatus;
        const bosses = Array.isArray(rawBoss) ? rawBoss : (rawBoss?.param && Array.isArray(rawBoss.param) ? rawBoss.param : Object.values(rawBoss || {}));
        const hasAliveBoss = bosses.some((b: any) => b && b.hp !== undefined && Number(b.hp) > 0);

        // If at least one enemy on current wave is alive, battle is definitely NOT ended
        if (hasAliveBoss) {
          return false;
        }

        // If there are more waves remaining, the battle is definitely NOT ended!
        if (effectiveTotalWaves > 1 && effectiveWave < effectiveTotalWaves) {
          return false;
        }

        // 3. If all enemies on current wave are defeated AND we are on the final wave (or single-wave raid)
        const firstBoss = bosses[0];
        const bossHp = firstBoss?.hp !== undefined ? Number(firstBoss.hp) : null;
        if (bossHp !== null && bossHp <= 0 && effectiveWave >= effectiveTotalWaves) {
          return true;
        }

        return false;
      }, templateWaves).catch(() => false);
    } catch {
      return false;
    }
  }

  /**
   * Authoritative Enemy HP & Remaining HP extractor and telemetry logger.
   * Extracts real-time boss data from JS state (pJsnData / gGameStatus) or DOM gauges,
   * calculates percentage, tracks delta damage since previous check, and logs to console.
   */
  public async getAndLogEnemyHp(contextNote?: string): Promise<{ name: string; currentHp: number; maxHp: number; hpPct: number; isDefeated: boolean } | null> {
    try {
      const info = await this.page.evaluate(() => {
        const stage = (window as any).stage;
        const pJsn = stage?.pJsnData;
        const gStatus = stage?.gGameStatus;
        const rawBoss = gStatus?.boss?.param || gStatus?.boss || stage?.gEnemyStatus || pJsn?.boss?.param || pJsn?.boss;
        const bosses = Array.isArray(rawBoss) ? rawBoss : (rawBoss?.param && Array.isArray(rawBoss.param) ? rawBoss.param : Object.values(rawBoss || {}));

        if (bosses.length > 0) {
          const b = bosses.find((item: any) => item && item.hp !== undefined && Number(item.hp) > 0) || bosses[0];
          if (b) {
            const rawName = typeof b.name === 'object' && b.name ? (b.name.en || b.name.ja || '') : b.name;
            const name = String(rawName || b.monster || b.cjs || 'Enemy');
            const maxHp = parseInt(String(b.hpmax || 0), 10);
            const curHp = parseInt(String(b.hp || 0), 10);
            const gauge = document.querySelector('.prt-boss-gauge .prt-hp-gauge-inner, .prt-gauge-hp-inner') as HTMLElement;
            const gaugePct = gauge ? parseFloat(gauge.style.width || '100') : 100;

            let hpPct = 100;
            if (!isNaN(maxHp) && maxHp > 0 && !isNaN(curHp)) {
              hpPct = (Math.max(curHp, 0) / maxHp) * 100;
            } else if (!isNaN(gaugePct)) {
              hpPct = gaugePct;
            }

            const allDefeated = bosses.every((item: any) => !item || item.hp === undefined || Number(item.hp) <= 0 || item.alive === 0);

            return {
              name,
              currentHp: !isNaN(curHp) ? Math.max(curHp, 0) : 0,
              maxHp: !isNaN(maxHp) ? maxHp : 0,
              hpPct,
              isDefeated: allDefeated || hpPct <= 0 || b.alive === 0
            };
          }
        }

        // DOM Fallback
        const gauge = document.querySelector('.prt-boss-gauge .prt-hp-gauge-inner, .prt-gauge-hp-inner') as HTMLElement;
        if (gauge) {
          const widthStr = gauge.style.width || '100%';
          const hpPct = parseFloat(widthStr) || 100;
          const nameEl = document.querySelector('.prt-enemy-name, .txt-enemy-name, .txt-boss-name');
          const name = nameEl?.textContent?.trim() || 'Enemy';
          return {
            name,
            currentHp: Math.round(hpPct),
            maxHp: 100,
            hpPct,
            isDefeated: hpPct <= 0
          };
        }

        return null;
      }).catch(() => null);

      const serverDefeatedByPayload =
        Boolean(this.ctx.state.serverBattleEnded) &&
        !String(this.ctx.state.serverBattleEndedReason || '').includes('server_lose');

      if (serverDefeatedByPayload) {
        const prevHp = (this.ctx.state as any).lastLoggedEnemyHp ?? this.ctx.state.serverBossHp ?? info?.currentHp ?? 0;
        const knownMaxHp =
          info?.maxHp && info.maxHp > 0
            ? info.maxHp
            : (this.ctx.state.serverBossMaxHp || 0);
        const deltaDmg = prevHp > 0 ? prevHp : 0;
        (this.ctx.state as any).lastLoggedEnemyHp = 0;

        const defeatedInfo = {
          name: info?.name || 'Enemy',
          currentHp: 0,
          maxHp: knownMaxHp,
          hpPct: 0,
          isDefeated: true
        };
        const hpStr = knownMaxHp > 0 ? `0 / ${knownMaxHp.toLocaleString()}` : '0.0%';
        const deltaStr = deltaDmg > 0 ? ` [-${deltaDmg.toLocaleString()} DMG]` : '';
        const noteStr = contextNote ? ` [${contextNote}]` : '';
        console.log(`[Combat:Enemy] 👾 Enemy: ${defeatedInfo.name} | Remaining HP: ${hpStr} (0.0%)${deltaStr} [DEFEATED] [Server Confirmed]${noteStr}`);
        return defeatedInfo;
      }

      if (info) {
        const lastHp = (this.ctx.state as any).lastLoggedEnemyHp ?? info.currentHp;
        const deltaDmg = lastHp > info.currentHp ? lastHp - info.currentHp : 0;
        (this.ctx.state as any).lastLoggedEnemyHp = info.currentHp;

        const hpStr = info.maxHp > 0 ? `${info.currentHp.toLocaleString()} / ${info.maxHp.toLocaleString()}` : `${info.hpPct.toFixed(1)}%`;
        const pctStr = `${info.hpPct.toFixed(1)}%`;
        const deltaStr = deltaDmg > 0 ? ` [-${deltaDmg.toLocaleString()} DMG]` : '';
        const noteStr = contextNote ? ` [${contextNote}]` : '';
        const statusStr = info.isDefeated ? ' [DEFEATED]' : '';

        console.log(`[Combat:Enemy] 👾 Enemy: ${info.name} | Remaining HP: ${hpStr} (${pctStr})${deltaStr}${statusStr}${noteStr}`);
        return info;
      }
      return null;
    } catch {
      return null;
    }
  }

  // Bagian ini mengatur sinkronisasi kesiapan UI combat, input terbuka, transisi wave, dan mount battle.
  public async ensureInitialCombatReady(timeoutMs = 8000): Promise<void> {
    const isCombatHash = await this.page.evaluate(() => {
      const hash = window.location.hash;
      return /^#(raid(_multi|_semi)?|battle)\/\d+/.test(hash) || hash.includes('replicard/battle');
    }).catch(() => false);

    if (!isCombatHash) return;

    const isTurbo = this.ctx.template?.speedProfile === 'turbo' || getSpeedProfile() === 'turbo';
    const effectiveTimeout = isTurbo ? Math.min(timeoutMs, 6000) : timeoutMs;
    const pollInterval = isTurbo ? (config.isProduction ? 35 : 20) : 100;
    const isManual = this.isManualWorkflow();
    const isSolo = this.isSoloQuest();
    const caPref = this.ctx.template?.chargeAttack;
    const caMode: 'off' | 'on' | 'preserve' =
      caPref === false || caPref === 'off' || caPref === 'hold'
        ? 'off'
        : caPref === true || caPref === 'on' || caPref === 'auto'
        ? 'on'
        : 'preserve';
    const start = Date.now();

    while (Date.now() - start < effectiveTimeout) {
      if (this.ctx.state.stopRequested) return;
      if (await this.isBattleEnded()) return;

      if (isManual) {
        await this.cancelFullAutoAndActionQueue();
      }

      const animCfg = getAnimationSpeedupSettings();
      const isReady = await this.page.evaluate((manual: boolean, solo: boolean, targetFps: number, chargeAttackMode: 'off' | 'on' | 'preserve', allowSpeedup: boolean, tickMs: number) => {
        if (allowSpeedup) {
          const cjs = (window as any).createjs;
          if (cjs?.Ticker) {
            cjs.Ticker.framerate = targetFps;
            if (typeof cjs.Ticker.setInterval === 'function') cjs.Ticker.setInterval(1000 / targetFps);
          }
          if (cjs?.Tween?.tick) cjs.Tween.tick(tickMs, false);
        }

        const stage = (window as any).stage;
        const pJsn = stage?.pJsnData;
        const gStatus = stage?.gGameStatus;

        if (manual) {
          const autoBtn = document.querySelector('.btn-auto, .btn-ability-auto, #btn-auto') as HTMLElement;
          const isAutoActive = gStatus?.auto_attack === 1 || gStatus?.auto_attack === true ||
            (autoBtn && (autoBtn.classList.contains('active') || autoBtn.classList.contains('btn-auto-active')));
          if (autoBtn && isAutoActive) {
            const $ = (window as any).$ || (window as any).Zepto;
            if ($) $(autoBtn).trigger('tap');
            else autoBtn.click();
          }
        } else {
          const readyEl = document.querySelector('.prt-ready, .cnt-ready, .prt-popup-ready, #ready, .prt-start');
          if (readyEl && (readyEl as HTMLElement).offsetParent !== null) {
            const $ = (window as any).$ || (window as any).Zepto;
            if ($) $(readyEl).trigger('tap');
            (readyEl as HTMLElement).click();
          }
        }

        // Configure Charge Attack (Ougi) toggle according to template preference:
        // .btn-lock.lock0 = C.A. Auto (Ougi ON), .btn-lock.lock1 = C.A. Hold (Ougi OFF)
        if (chargeAttackMode === 'off') {
          const caOnBtn = document.querySelector('.btn-lock.lock0') as HTMLElement | null;
          if (caOnBtn && caOnBtn.offsetParent !== null) {
            const $ = (window as any).$ || (window as any).Zepto;
            if ($) $(caOnBtn).trigger('tap');
            else caOnBtn.click();
          }
        } else if (chargeAttackMode === 'on') {
          const caOffBtn = document.querySelector('.btn-lock.lock1') as HTMLElement | null;
          if (caOffBtn && caOffBtn.offsetParent !== null) {
            const $ = (window as any).$ || (window as any).Zepto;
            if ($) $(caOffBtn).trigger('tap');
            else caOffBtn.click();
          }
        }

        // 1. Verify stage data has populated real boss information
        const firstBoss = pJsn?.boss?.param?.[0];
        const bossName = firstBoss?.monster || firstBoss?.name || '';
        const hasRealBoss = bossName.length > 0 && bossName !== 'Enemy';
        const hasPlayerParam = Array.isArray(pJsn?.player?.param) && pJsn.player.param.length > 0;

        if (solo) {
          if (!hasRealBoss && !hasPlayerParam) return false;
        } else {
          if (!firstBoss && !hasPlayerParam) return false;
        }

        // 2. Ready overlay must be dismissed
        const activeReady = document.querySelector('.prt-ready, .cnt-ready, .prt-popup-ready, #ready, .prt-start') as HTMLElement;
        if (activeReady && activeReady.offsetParent !== null && window.getComputedStyle(activeReady).display !== 'none') {
          return false;
        }

        // 3. Frontline character portraits mounted in DOM
        const char0 = document.querySelector('.lis-character0.btn-command-character, .lis-character0, [pos="0"].btn-command-character') as HTMLElement;
        const hasChar0 = !!(char0 && char0.offsetParent !== null);

        // 4. Combat buttons readiness
        const atkBtn = document.querySelector('.btn-attack-start') as HTMLElement;
        const hasAtk = atkBtn && atkBtn.offsetWidth > 0 && (atkBtn.classList.contains('display-on') || !atkBtn.classList.contains('display-off'));

        const qsBtn = document.querySelector('.btn-quick-summon, .btn-quick-call') as HTMLElement;
        const hasQs = qsBtn && qsBtn.offsetWidth > 0;

        const isLocked = gStatus ? (Boolean(gStatus.lock) || Boolean(gStatus.btn_lock) || Boolean(gStatus.attacking)) : false;

        return (hasAtk || hasQs) && hasChar0 && !isLocked;
      }, isManual, isSolo, animCfg.tickerFps, caMode, animCfg.enabled, Math.round(2000 * animCfg.tickScale)).catch(() => false);

      if (isReady) {
        if (!isTurbo) {
          await logNormalDelay(250, 0.12);
        }
        await this.getAndLogEnemyHp('Battle Start');
        return;
      }

      await new Promise(r => setTimeout(r, pollInterval));
    }
  }

  public async cancelFullAutoAndActionQueue(): Promise<void> {
    try {
      await this.page.evaluate(() => {
        const stage = (window as any).stage;
        const gStatus = stage?.gGameStatus;
        const auto = document.querySelector('.btn-auto, .btn-ability-auto, #btn-auto') as HTMLElement;
        const isAutoActive = gStatus?.auto_attack === 1 || gStatus?.auto_attack === true ||
          (auto && (auto.classList.contains('active') || auto.classList.contains('btn-auto-active')));
        if (auto && isAutoActive) {
          const $ = (window as any).$ || (window as any).Zepto;
          if ($) $(auto).trigger('tap');
          else auto.click();
        }
      });
    } catch {}
  }

  public async waitForCombatInputReady(timeoutMs = 5000): Promise<boolean> {
    const isTurbo = this.ctx.template?.speedProfile === 'turbo' || getSpeedProfile() === 'turbo';
    const effectiveTimeout = isTurbo ? Math.min(timeoutMs, 1000) : timeoutMs;
    const pollInterval = isTurbo ? (config.isProduction ? 35 : 15) : 50;
    const start = Date.now();

    while (Date.now() - start < effectiveTimeout) {
      if (this.ctx.state.stopRequested) return false;
      if (await this.isBattleEnded()) return true;

      const animCfg = getAnimationSpeedupSettings();
      const isReady = await this.page.evaluate((targetFps: number, allowSpeedup: boolean, tickMs: number) => {
        if (allowSpeedup) {
          const cjs = (window as any).createjs;
          if (cjs?.Ticker) {
            cjs.Ticker.framerate = targetFps;
            if (typeof cjs.Ticker.setInterval === 'function') cjs.Ticker.setInterval(1000 / targetFps);
          }
          if (cjs?.Tween?.tick) cjs.Tween.tick(tickMs, false);
        }

        const atk = document.querySelector('.btn-attack-start') as HTMLElement;
        if (atk && atk.classList.contains('display-on') && !atk.classList.contains('lock') && !atk.classList.contains('display-off') && atk.offsetWidth > 0) {
          return true;
        }

        const back = document.querySelector('.btn-command-back.display-on, .btn-command-back') as HTMLElement;
        if (back && back.offsetWidth > 0 && window.getComputedStyle(back).display !== 'none') {
          return true;
        }

        const qs = document.querySelector('.btn-quick-summon.qs-ready') as HTMLElement;
        if (qs && qs.offsetWidth > 0) return true;

        const stage = (window as any).stage;
        const gStatus = stage?.gGameStatus;
        if (gStatus && !gStatus.lock && !gStatus.btn_lock && !gStatus.attacking) return true;

        return false;
      }, animCfg.tickerFps, animCfg.enabled, Math.round(2000 * animCfg.tickScale)).catch(() => false);

      if (isReady) {
        await waitForUserInterventionCooldown(this.page, {
          shouldAbort: () => this.ctx.state.stopRequested,
        });
        if (this.ctx.state.stopRequested) return false;
        return true;
      }
      await new Promise(r => setTimeout(r, pollInterval));
    }
    return false;
  }

  /**
   * Waits until the battle advances to the specified wave (e.g. Wave 2 in multi-stage battles)
   * and ensures the combat HUD/stage are ready for input.
   */
  public async waitForWave(targetWave: number, timeoutMs = 8000): Promise<boolean> {
    const isTurbo = this.ctx.template?.speedProfile === 'turbo' || getSpeedProfile() === 'turbo';
    const pollInterval = isTurbo ? 40 : 100;
    const start = Date.now();

    while (Date.now() - start < timeoutMs) {
      if (this.ctx.state.stopRequested) return false;
      const isDefeated = await this.page.evaluate(() => {
        const stage = (window as any).stage;
        return stage?.gGameStatus?.win || stage?.pJsnData?.is_clear || !!document.querySelector('.pop-raid-result, .prt-result-head');
      }).catch(() => false);
      if (isDefeated) return true;

      const waveState = await this.page.evaluate((tgt: number) => {
        const stage = (window as any).stage;
        const gStatus = stage?.gGameStatus;
        const pJsn = stage?.pJsnData;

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
        if (isNaN(currentWave) || currentWave < 1) currentWave = 1;

        let domWave = 0;
        const battleNumEl = document.querySelector('.prt-battle-num, .prt-turn-info .prt-battle-num');
        if (battleNumEl) {
          const m = (battleNumEl.textContent || '').match(/(\d+)\s*\/\s*(\d+)/);
          if (m) domWave = parseInt(m[1], 10);
        }

        const effectiveWave = Math.max(currentWave, domWave);
        const isLocked = gStatus ? (Boolean(gStatus.lock) || Boolean(gStatus.animation)) : false;
        
        const char0 = document.querySelector('.lis-character0.btn-command-character, .lis-character0, [pos="0"].btn-command-character') as HTMLElement;
        const char3 = document.querySelector('.lis-character3.btn-command-character, .lis-character3, [pos="3"].btn-command-character') as HTMLElement;
        const hasCharPortraits = !!((char0 && char0.offsetParent !== null) || (char3 && char3.offsetParent !== null) || document.querySelector('.btn-attack-start'));

        return {
          currentWave: effectiveWave,
          ready: effectiveWave >= tgt && !isLocked && hasCharPortraits
        };
      }, targetWave).catch(() => ({ currentWave: 1, ready: false }));

      if (waveState.ready) {
        console.log(`[Combat] 🌊 Wave ${waveState.currentWave}/${targetWave} active and ready for input.`);
        return true;
      }

      await new Promise(r => setTimeout(r, pollInterval));
    }

    console.warn(`[Combat] ⚠️ Timed out waiting for Wave ${targetWave} after ${timeoutMs}ms.`);
    return false;
  }

  public async waitForBattleToMount(timeoutMs = 15000): Promise<boolean> {
    const start = Date.now();
    const isTurbo = this.ctx.template?.speedProfile === 'turbo' || getSpeedProfile() === 'turbo';
    while (Date.now() - start < timeoutMs) {
      if (this.ctx.state.stopRequested) return false;

      try {
        const check = await this.page.evaluate(() => {
          const hash = window.location.hash;
          const isCombat = /^#(raid(_multi|_semi)?|battle)\/\d+/.test(hash) || hash.includes('replicard/battle');
          const isResult = hash.includes('result');
          const stage = (window as any).stage;
          const gStatus = stage?.gGameStatus;
          const pJsn = stage?.pJsnData;

          const rawBoss = gStatus?.boss?.param || pJsn?.boss?.param || stage?.gEnemyStatus?.param || stage?.gEnemyStatus;
          const bosses = Array.isArray(rawBoss)
            ? rawBoss
            : (rawBoss && typeof rawBoss === 'object' ? Object.values(rawBoss) : []);
          const hasHydratedBoss = bosses.some((b: any) => b && (b.hp !== undefined || b.hpmax !== undefined));

          const rawPlayers = pJsn?.player?.param || gStatus?.player?.param;
          const players = Array.isArray(rawPlayers)
            ? rawPlayers
            : (rawPlayers && typeof rawPlayers === 'object' ? Object.values(rawPlayers) : []);
          const hasHydratedPlayers = players.length > 0;

          const isEndedState = Boolean(gStatus?.win || gStatus?.lose || pJsn?.is_clear || pJsn?.finish || pJsn?.is_defeat);
          const hasHydratedStage = Boolean(stage && (hasHydratedBoss || hasHydratedPlayers || isEndedState));

          const atkEl = document.querySelector('.btn-attack-start') as HTMLElement | null;
          const hasVisibleAtk = Boolean(
            atkEl &&
            (atkEl.offsetWidth === undefined || atkEl.offsetWidth > 0) &&
            atkEl.classList?.contains('display-on') &&
            !atkEl.classList?.contains('display-off')
          );

          if (isCombat && (hasHydratedStage || hasVisibleAtk)) return 'MOUNTED';
          if (isResult) return 'MOUNTED';

          const staminaBtn = document.querySelector(
            '.pop-stamina .btn-use-full, .pop-stamina .btn-use-item, .btn-use-item.btn-usual-use, .btn-usual-ok.se-use, .pop-stamina .btn-usual-ok'
          ) as HTMLElement | null;
          if (staminaBtn && staminaBtn.offsetParent !== null && window.getComputedStyle(staminaBtn).display !== 'none') {
            return 'STAMINA_MODAL';
          }

          const modal = document.querySelector('.pop-usual, #pop, .prt-popup-body');
          if (modal && (modal as HTMLElement).offsetParent !== null) {
            const text = ((modal as HTMLElement).innerText || '').toLowerCase();
            const rawText = (modal as HTMLElement).innerText || '';
            if (
              text.includes('three raid') ||
              text.includes('up to three') ||
              text.includes('provide backup in up to') ||
              text.includes('only provide backup') ||
              text.includes('pending') ||
              text.includes('unclaimed') ||
              rawText.includes('未確認') ||
              rawText.includes('参戦中') ||
              rawText.includes('同時に参戦できる') ||
              rawText.includes('3件') ||
              text.includes('3 battles')
            ) {
              return 'PENDING_MODAL';
            }
          }
          return null;
        });

        if (check === 'MOUNTED') {
          const animCfg = getAnimationSpeedupSettings();
          if (animCfg.enabled) {
            await this.page.evaluate((targetFps: number) => {
              const cjs = (window as any).createjs;
              if (cjs?.Ticker) {
                cjs.Ticker.framerate = targetFps;
                if (typeof cjs.Ticker.setInterval === 'function') cjs.Ticker.setInterval(1000 / targetFps);
              }
            }, animCfg.tickerFps).catch(() => null);
          }
          if (!isTurbo) await logNormalDelay(150, 0.1);
          return true;
        }
        if (check === 'PENDING_MODAL' || check === 'STAMINA_MODAL') return false;
      } catch {}
      const pollMs = sampleHumanDelayMs(isTurbo ? 65 : 110, 0.22, {
        minMs: isTurbo ? 40 : 75,
        maxMs: isTurbo ? 110 : 165
      });
      await new Promise(r => setTimeout(r, pollMs));
    }
    return false;
  }

  public async waitForBattleToMountOrResult(timeoutMs = 12000): Promise<'MOUNTED' | 'RESULT' | 'TIMEOUT'> {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
      if (this.ctx.state.stopRequested) return 'TIMEOUT';

      const state = await this.page.evaluate(() => {
        const hash = window.location.hash;
        if (hash.includes('result') || !!document.querySelector('.pop-raid-result, .prt-result-head')) {
          return 'RESULT';
        }
        const isCombat = /^#(raid(_multi|_semi)?|battle)\/\d+/.test(hash);
        const hasHud = !!document.querySelector('.btn-attack-start, .cnt-raid, #canvas');
        if (isCombat && hasHud) return 'MOUNTED';
        return null;
      }).catch(() => null);

      if (state === 'RESULT') return 'RESULT';
      if (state === 'MOUNTED') return 'MOUNTED';

      await new Promise(r => setTimeout(r, 150));
    }
    return 'TIMEOUT';
  }

  // Bagian ini mengatur inspeksi DOM layar hasil untuk rare drop (Gold Bar, Eternity Sand, Blue Chest) serta broadcast alert.
  public async inspectDomForGoldBar(): Promise<{ hasGoldBar: boolean; raidId?: string }> {
    if (this.isSoloQuest()) {
      return { hasGoldBar: false };
    }
    try {
      return await this.page.evaluate(() => {
        const candidates = Array.from(document.querySelectorAll([
          '[data-key="17_20004"]',
          'img[src*="/item/evolution/"][src*="20004."]',
          '.lis-treasure.btn-treasure-item[data-item-id="20004"]',
          '.prt-reward-item [data-item-id="20004"]',
          '.prt-item-list [data-item-id="20004"]',
          '#cnt-result [data-item-id="20004"]:not(.prt-treasure-wrapper)',
          '.cnt-result [data-item-id="20004"]:not(.prt-treasure-wrapper)',
          'img[title*="ヒヒイロカネ"]',
          'img[alt*="ヒヒイロカネ"]',
          'img[title*="Gold Bar"]',
          'img[alt*="Gold Bar"]',
          'img[title*="Gold Brick"]',
          'img[alt*="Gold Brick"]'
        ].join(', ')));

        const hasBar = candidates.some(el => {
          const htmlEl = el as HTMLElement;
          if (htmlEl.closest('#submenu, .cnt-treasure-footer, .prt-treasure-wrapper')) return false;
          return htmlEl.offsetParent !== null;
        });

        const hashMatch = window.location.hash.match(/(?:result|result_multi|raid|raid_multi)\/(?:detail\/)?(\d+)/);
        const raidId = hashMatch ? hashMatch[1] : undefined;
        return { hasGoldBar: hasBar, raidId };
      });
    } catch {
      return { hasGoldBar: false };
    }
  }

  public async inspectDomForEternitySand(): Promise<{ hasEternitySand: boolean; raidId?: string }> {
    if (this.isSoloQuest()) {
      return { hasEternitySand: false };
    }
    try {
      return await this.page.evaluate(() => {
        const candidates = Array.from(
          document.querySelectorAll(
            [
              '[data-key="10_215"]',
              'img[src*="/item/article/"][src*="/215."]',
              '.lis-treasure.btn-treasure-item[data-item-id="215"]',
              '.prt-reward-item [data-item-id="215"]',
              '.prt-item-list [data-item-id="215"]',
              '#cnt-result [data-item-id="215"]:not(.prt-treasure-wrapper)',
              '.cnt-result [data-item-id="215"]:not(.prt-treasure-wrapper)',
              'img[title*="刻の流砂"]',
              'img[alt*="刻の流砂"]',
              'img[title*="Eternity Sand"]',
              'img[alt*="Eternity Sand"]'
            ].join(', ')
          )
        );

        const hasSand = candidates.some(el => {
          const htmlEl = el as HTMLElement;
          if (htmlEl.closest('#submenu, .cnt-treasure-footer, .prt-treasure-wrapper')) return false;
          const itemKind = htmlEl.getAttribute('data-item-kind');
          if (itemKind && itemKind !== '10' && itemKind.toLowerCase() !== 'article') return false;
          return htmlEl.offsetParent !== null;
        });

        const hashMatch = window.location.hash.match(
          /(?:result|result_multi|raid|raid_multi)\/(?:detail\/)?(\d+)/
        );
        const raidId = hashMatch ? hashMatch[1] : undefined;
        return { hasEternitySand: hasSand, raidId };
      });
    } catch {
      return { hasEternitySand: false };
    }
  }

  public async inspectDomForBlueChest(): Promise<boolean> {
    try {
      return await this.page.evaluate(() => {
        const blueChest = document.querySelector(
          '.prt-special-reward, .ico-special-reward, [data-box-type="11"], img[src*="special_reward"], .prt-box-type-11, .pop-raid-result .ico-special-reward'
        );
        return !!(blueChest && (blueChest as HTMLElement).offsetParent !== null);
      });
    } catch {
      return false;
    }
  }

  public async broadcastGoldBarFound(raidId = this.ctx.state.currentRaidId): Promise<void> {
    const accConfig = this.ctx.state.playerName || this.ctx.accountId;
    console.log(`\n========================================================================`);
    console.log(`🏆 [GOLD BAR FOUND] Congratulations! Account [${accConfig}] looted a GOLD BAR!`);
    console.log(`Raid ID: ${raidId} | Total Session Gold Bars: ${this.ctx.state.totalGoldBarsAccumulated}`);
    console.log(`========================================================================\n`);

    try {
      const lootTracker = new LootTrackerService(this.page);
      const proof = await lootTracker.captureCleanLootProof(this.page, raidId);
      const shotBuffer = proof.buffer;
      const proofPath = proof.path;

      const honorsStr = this.ctx.state.currentScore > 0 ? this.ctx.state.currentScore.toLocaleString() + ' pt' : '-';
      const turnsStr = this.ctx.state.currentTurn ? String(this.ctx.state.currentTurn) : '-';

      await goldBarTracker.recordDrop({
        raidId: raidId || 'Raid',
        questName: this.ctx.template.name,
        honors: honorsStr,
        turns: turnsStr,
        screenshotPath: proofPath,
        screenshotBuffer: shotBuffer,
        source: 'live_combat',
        accountId: this.ctx.accountId,
        skipAlert: true
      }).catch(() => null);

      if (this.ctx.dropLogger) {
        await this.ctx.dropLogger.notifyGoldBarDrop({
          raidId: raidId || 'Raid',
          honors: honorsStr,
          turns: turnsStr,
          screenshotBuffer: shotBuffer,
          screenshotPath: proofPath,
          accountId: this.ctx.accountId,
        });
      } else {
        const battleUrl = raidId
          ? `https://game.granbluefantasy.jp/#result_multi/detail/${raidId}/1/0/0`
          : (this.page.url().includes('result') ? this.page.url() : 'https://game.granbluefantasy.jp/#quest/assist');

        await this.ctx.alertRelay.sendEmergencyAlert(
          `🏆 [GOLD BAR FOUND] Account [${accConfig}] looted a GOLD BAR! Raid: ${this.ctx.template.name} | Raid ID: ${raidId}\n• Battle Log: ${battleUrl}\n• Honors: ${honorsStr}`,
          shotBuffer
        );

        if (discordDmRelay.isConfigured()) {
          try {
            await discordDmRelay.sendMessage(
              `🌟 **Gold Brick Drop Confirmed** 🌟\n• **Raid**: ${this.ctx.template.name}\n• **Raid ID**: \`${raidId || 'N/A'}\`\n• **Battle Log**: ${battleUrl}\n• **Account**: ${accConfig}\n• **Honors**: ${honorsStr}\n• **Total GB**: ${this.ctx.state.totalGoldBarsAccumulated}`,
              shotBuffer,
              `gold-bar-${raidId || 'drop'}.png`,
              undefined,
              true
            );
          } catch (err: any) {
            console.warn(`[DiscordDM] Failed to dispatch Gold Bar DM: ${err.message}`);
          }
        }
      }
    } catch (err: any) {
      console.warn(`[GoldBarBroadcast] Failed to capture/dispatch Gold Bar alert: ${err.message}`);
    }
  }

  public async broadcastEternitySandFound(raidId = this.ctx.state.currentRaidId): Promise<void> {
    const accConfig = this.ctx.state.playerName || this.ctx.accountId;
    console.log(`\n========================================================================`);
    console.log(
      `⏳ [ETERNITY SAND FOUND] Congratulations! Account [${accConfig}] looted an ETERNITY SAND (刻の流砂)!`
    );
    console.log(
      `Raid ID: ${raidId} | Total Session Eternity Sands: ${this.ctx.state.totalEternitySandsAccumulated || 1}`
    );
    console.log(`========================================================================\n`);

    try {
      const lootTracker = new LootTrackerService(this.page);
      const proof = await lootTracker.captureCleanLootProof(this.page, raidId, 'eternity-sand');
      const shotBuffer = proof.buffer;
      const proofPath = proof.path;

      const honorsStr =
        this.ctx.state.currentScore > 0
          ? this.ctx.state.currentScore.toLocaleString() + ' pt'
          : '-';
      const turnsStr = this.ctx.state.currentTurn ? String(this.ctx.state.currentTurn) : '-';

      await eternitySandTracker
        .recordDrop({
          raidId: raidId || 'Raid',
          questName: this.ctx.template.name,
          honors: honorsStr,
          turns: turnsStr,
          screenshotPath: proofPath,
          screenshotBuffer: shotBuffer,
          source: 'live_combat',
          accountId: this.ctx.accountId,
          skipAlert: true
        })
        .catch(() => null);

      if (this.ctx.dropLogger) {
        await this.ctx.dropLogger.notifyEternitySandDrop({
          raidId: raidId || 'Raid',
          honors: honorsStr,
          turns: turnsStr,
          screenshotBuffer: shotBuffer,
          screenshotPath: proofPath,
          accountId: this.ctx.accountId
        });
      } else {
        const battleUrl = raidId
          ? `https://game.granbluefantasy.jp/#result_multi/detail/${raidId}/1/0/0`
          : this.page.url().includes('result')
            ? this.page.url()
            : 'https://game.granbluefantasy.jp/#quest/assist';

        await this.ctx.alertRelay.sendEmergencyAlert(
          `⏳ [ETERNITY SAND FOUND] Account [${accConfig}] looted an ETERNITY SAND! Raid: ${this.ctx.template.name} | Raid ID: ${raidId}\n• Battle Log: ${battleUrl}\n• Honors: ${honorsStr}`,
          shotBuffer
        );

        if (discordDmRelay.isConfigured()) {
          try {
            await discordDmRelay.sendMessage(
              `⏳ **Eternity Sand (刻の流砂) Drop Confirmed** ⏳\n• **Raid**: ${this.ctx.template.name}\n• **Raid ID**: \`${raidId || 'N/A'}\`\n• **Battle Log**: ${battleUrl}\n• **Account**: ${accConfig}\n• **Honors**: ${honorsStr}\n• **Total Sands**: ${this.ctx.state.totalEternitySandsAccumulated || 1}`,
              shotBuffer,
              `eternity-sand-${raidId || 'drop'}.png`,
              undefined,
              true
            );
          } catch (err: any) {
            console.warn(`[DiscordDM] Failed to dispatch Eternity Sand DM: ${err.message}`);
          }
        }
      }
    } catch (err: any) {
      console.warn(
        `[EternitySandBroadcast] Failed to capture/dispatch Eternity Sand alert: ${err.message}`
      );
    }
  }

  public async checkAndDismissProcessingTurnPopup(): Promise<boolean> {
    try {
      return await this.page.evaluate(() => {
        const pop = document.querySelector(
          '.pop-processing, .prt-popup-processing, .pop-usual:not(.pop-pro-quest-list):not(.pop-bulk-pro-confirm):not(.pop-pro-quest-skip):not(.pop-treasure-raid):not(.pop-start-assist):not(.pop-stamina)'
        ) as HTMLElement;
        if (pop && pop.offsetParent !== null) {
          const ok = pop.querySelector('.btn-usual-ok, .btn-usual-close') as HTMLElement;
          if (ok && ok.offsetParent !== null) {
            const $ = (window as any).$ || (window as any).Zepto;
            if ($) $(ok).trigger('tap');
            else ok.click();
            return true;
          }
        }
        return false;
      });
    } catch {
      return false;
    }
  }

  public async dismissCombatDrawersAndPopups(): Promise<boolean> {
    try {
      const animCfg = getAnimationSpeedupSettings();
      return await this.page.evaluate((allowSpeedup: boolean, tickMs: number) => {
        let acted = false;
        if (allowSpeedup) {
          const cjs = (window as any).createjs;
          if (cjs?.Tween?.tick) cjs.Tween.tick(tickMs, false);
        }

        // Close quest-launch confirmation modals strictly via Close/Cancel
        const closeOnlyBtns = Array.from(document.querySelectorAll(
          '.pop-pro-quest-list .btn-usual-close, .pop-bulk-pro-confirm .btn-usual-close, .pop-pro-quest-skip .btn-usual-close, .pop-pro-quest-skip .btn-usual-cancel, .pop-treasure-raid .btn-usual-close, .pop-treasure-raid .btn-usual-cancel, .pop-stamina .btn-usual-cancel'
        )) as HTMLElement[];
        for (const btn of closeOnlyBtns) {
          if (btn.offsetParent !== null && window.getComputedStyle(btn).display !== 'none') {
            const $ = (window as any).$ || (window as any).Zepto;
            if ($) $(btn).trigger('tap');
            btn.click();
            acted = true;
          }
        }

        const popBtns = Array.from(document.querySelectorAll(
          '.pop-usual .btn-close, .prt-popup-header .btn-close, .pop-usual .btn-usual-cancel, .btn-usual-close, .pop-usual:not(.pop-pro-quest-list):not(.pop-bulk-pro-confirm):not(.pop-pro-quest-skip):not(.pop-treasure-raid):not(.pop-start-assist):not(.pop-stamina):not(.pop-summon-detail):not(.pop-ability-detail):not(.pop-revival):not(.pop-use-item):not(.pop-select-member):not(.pop-target) .btn-usual-ok'
        )) as HTMLElement[];
        for (const btn of popBtns) {
          if (btn.offsetParent !== null && window.getComputedStyle(btn).display !== 'none') {
            const $ = (window as any).$ || (window as any).Zepto;
            if ($) $(btn).trigger('tap');
            else btn.click();
            acted = true;
          }
        }

        const back = document.querySelector('.btn-command-back.display-on, .btn-command-back') as HTMLElement;
        if (back && back.offsetParent !== null && window.getComputedStyle(back).display !== 'none') {
          const $ = (window as any).$ || (window as any).Zepto;
          if ($) $(back).trigger('tap');
          back.click();
          acted = true;
        }
        return acted;
      }, animCfg.enabled, Math.round(1500 * animCfg.tickScale));
    } catch {
      return false;
    }
  }

  // Bagian ini menunggu jeda settlement server pasca-kill sebelum reload halaman combat.
  public async waitForPostKillSettlementBeforeReload(): Promise<{ stillInCombat: boolean; waitedMs: number }> {
    const isCombatHash = (h: string) => /^#(raid(_multi|_semi)?|battle)\/\d+/.test(h) || h.includes('replicard/battle');
    let lastHash = await this.page.evaluate(() => window.location.hash).catch(() => '');
    if (!isCombatHash(lastHash)) {
      return { stillInCombat: false, waitedMs: 0 };
    }

    const isTurbo = this.ctx.template?.speedProfile === 'turbo' || getSpeedProfile() === 'turbo';
    const settleWaitMs = computePostKillReloadDelayMs({
      serverBattleEndedAt: this.ctx.state.serverBattleEndedAt,
      serverBattleEndedReason: this.ctx.state.serverBattleEndedReason,
      isTurbo
    });

    const startMs = Date.now();
    if (settleWaitMs > 0) {
      console.log(`[Workflow] Waiting ${settleWaitMs}ms for server battle settlement before reload...`);
      const settleDeadline = startMs + settleWaitMs;
      while (Date.now() < settleDeadline) {
        lastHash = await this.page.evaluate(() => window.location.hash).catch(() => lastHash);
        if (!isCombatHash(lastHash)) break;
        await new Promise(r => setTimeout(r, Math.min(100, Math.max(15, settleDeadline - Date.now()))));
      }
    }

    return {
      stillInCombat: isCombatHash(lastHash),
      waitedMs: Date.now() - startMs
    };
  }

  // Bagian ini menangani tombol Cheer otomatis saat party wipe di multi-raid agar tetap mendapat +100 honors sebelum reload.
  public async tryCheerIfWiped(): Promise<boolean> {
    if (this.isSoloQuest()) return false;

    const hash = await this.page.evaluate(() => window.location.hash || '').catch(() => '');
    if (!/^#raid_(?:multi|semi)\/\d+/.test(hash)) return false;

    const readCheerState = async () =>
      await this.page
        .evaluate(() => {
          const isVisible = (sel: string): boolean => {
            const el = document.querySelector(sel) as HTMLElement | null;
            return Boolean(el && el.offsetParent !== null && window.getComputedStyle(el).display !== 'none');
          };
          const isTruthyFlag = (v: any): boolean => v === true || v === 1 || v === '1' || v === 'true';
          const stage = (window as any).stage;
          const gStatus = stage?.gGameStatus;
          const pJsn = stage?.pJsnData;
          if (isTruthyFlag(gStatus?.cheer_compleate) || isTruthyFlag(gStatus?.win)) {
            return { shouldCheer: false, alreadyCheered: isTruthyFlag(gStatus?.cheer_compleate), hasModalBtn: false, hasTipsBtn: false };
          }
          const hasModalBtn = isVisible('.pop-cheer .btn-cheer');
          const hasTipsBtn = isVisible('.prt-tips[cheer="1"]');
          const hasRevival = isVisible('.pop-revival') || isVisible('.btn-revival');
          const shouldCheer = Boolean(isTruthyFlag(pJsn?.cheer_status) || isTruthyFlag(gStatus?.player?.all_dead) || hasModalBtn || hasTipsBtn || hasRevival);
          return { shouldCheer, alreadyCheered: false, hasModalBtn, hasTipsBtn };
        })
        .catch(() => ({ shouldCheer: false, alreadyCheered: false, hasModalBtn: false, hasTipsBtn: false }));

    let cheerState = await readCheerState();
    if (!cheerState.shouldCheer) return false;

    if (!cheerState.hasModalBtn) {
      if (cheerState.hasTipsBtn) {
        await this.page
          .evaluate(() => {
            const tips = document.querySelector('.prt-tips[cheer="1"]') as HTMLElement | null;
            if (tips && tips.offsetParent !== null) {
              const $ = (window as any).$ || (window as any).Zepto;
              if ($) $(tips).trigger('tap');
              else tips.click();
            }
          })
          .catch(() => null);
      }
      const waitDeadline = Date.now() + 2000;
      while (Date.now() < waitDeadline) {
        await new Promise(r => setTimeout(r, 150));
        cheerState = await readCheerState();
        if (cheerState.hasModalBtn || cheerState.alreadyCheered || !cheerState.shouldCheer) break;
      }
    }

    if (cheerState.alreadyCheered) {
      this.ctx.state.currentScore = Math.max(this.ctx.state.currentScore, 100);
      this.ctx.state.currentBattleOutcome = 'WIPED_CHEERED';
      return true;
    }
    if (!cheerState.hasModalBtn) return false;

    const netPromise =
      typeof (this.page as any).on === 'function'
        ? this.waitForNetworkResponse('/cheer', 4000).catch(() => false)
        : Promise.resolve(false);

    const tappedCheer = await this.page
      .evaluate(() => {
        const btn = document.querySelector('.pop-cheer .btn-cheer') as HTMLElement | null;
        if (!btn || btn.offsetParent === null) return false;
        const $ = (window as any).$ || (window as any).Zepto;
        if ($) $(btn).trigger('tap');
        else btn.click();
        return true;
      })
      .catch(() => false);

    if (!tappedCheer) return false;

    await netPromise;
    await new Promise(r => setTimeout(r, 250));

    await this.page
      .evaluate(() => {
        const okBtn = document.querySelector('.pop-cheer .btn-usual-ok, .pop-usual .btn-usual-ok') as HTMLElement | null;
        if (okBtn && okBtn.offsetParent !== null) {
          const $ = (window as any).$ || (window as any).Zepto;
          if ($) $(okBtn).trigger('tap');
          else okBtn.click();
        }
      })
      .catch(() => null);

    this.ctx.state.currentScore = Math.max(this.ctx.state.currentScore, 100);
    this.ctx.state.currentBattleOutcome = 'WIPED_CHEERED';
    if (!isQuietTelemetryContext(this.ctx)) {
      console.log('[Combat] Party wiped, clicked Cheer (+100 honors) to secure raid victory loot.');
    }
    return true;
  }

  // [Fixed] Bagian ini mengatur pembersihan popup, settlement hasil battle, dan safety-net reload saat UI terkunci.
  // Verifikasi: tests/unit/combat-outcome.test.ts
  public async handleConfirmResult(): Promise<boolean> {
    await this.checkAndDismissProcessingTurnPopup();
    await this.syncCurrentHonors();

    const initialHash = await this.page.evaluate(() => window.location.hash).catch(() => '');
    const isCombatHash = (h: string) => /^#(raid(_multi|_semi)?|battle)\/\d+/.test(h) || h.includes('replicard/battle');
    const isLingerCombat = isCombatHash(initialHash);
    const cheeredNow = isLingerCombat && !this.isSoloQuest() ? await this.tryCheerIfWiped() : false;
    if (this.isSoloQuest() && isLingerCombat && !this.ctx.state.serverBattleEnded) {
      // Allow victory status to mount if page just reloaded
      await this.page.waitForFunction(() => {
        const stage = (window as any).stage;
        const gStatus = stage?.gGameStatus;
        const pJsn = stage?.pJsnData;
        const isEnded = gStatus?.win || gStatus?.lose || pJsn?.is_clear || pJsn?.finish || !!document.querySelector('.pop-raid-result, .prt-result-head');
        const hasRealBoss = pJsn?.boss?.param && pJsn.boss.param.length > 0;
        return isEnded || hasRealBoss;
      }, { timeout: 1500 }).catch(() => null);
    }

    if (this.isSoloQuest() && isLingerCombat && !(await this.isBattleEnded())) {
      // Secondary safety net: if combat UI is locked/mid-animation, DOM/stage HP may still show stale pre-hit values.
      // Reload once to sync authoritative server boss state before logging survived or running cleanup attack.
      if (await this.isCombatUiLockedOrAnimating()) {
        console.log('[Combat:Solo] Combat UI still animating/locked before result check. Reloading once to sync server boss state...');
        await Promise.all([
          this.page.waitForNavigation({ waitUntil: 'domcontentloaded', timeout: 8000 }).catch(() => null),
          this.page.evaluate(() => location.reload()).catch(() => null)
        ]);
        await logNormalDelay(350, 0.1);
        await this.checkAndDismissProcessingTurnPopup();
        await this.page.waitForFunction(() => {
          const hash = window.location.hash || '';
          const nonCombat =
            hash.includes('result') ||
            hash.includes('supporter') ||
            hash.includes('mypage') ||
            hash.includes('quest/index');
          const stage = (window as any).stage;
          const gStatus = stage?.gGameStatus;
          const pJsn = stage?.pJsnData;
          const isEnded = gStatus?.win || gStatus?.lose || pJsn?.is_clear || pJsn?.finish || !!document.querySelector('.pop-raid-result, .prt-result-head');
          const hasRealBoss = pJsn?.boss?.param && pJsn.boss.param.length > 0;
          return nonCombat || isEnded || hasRealBoss;
        }, { timeout: 2000 }).catch(() => null);
      }

      const postSyncHash = await this.page.evaluate(() => window.location.hash).catch(() => initialHash);
      if (isCombatHash(postSyncHash) && !(await this.isBattleEnded())) {
        const enemy = await this.getAndLogEnemyHp('Pre-Result Verification');
        if (enemy && !enemy.isDefeated && enemy.currentHp > 0 && !this.ctx.state.serverBattleEnded) {
          console.warn(`[Combat:Solo] ⚠️ Boss survived burst rotation with ${enemy.currentHp.toLocaleString()} HP (${enemy.hpPct.toFixed(1)}%). Executing cleanup attack...`);
          for (let cleanupTurn = 1; cleanupTurn <= 3; cleanupTurn++) {
            if (await this.isBattleEnded()) break;

            await this.waitForCombatInputReady(3000);
            const atkBtn = await this.page.waitForSelector('.btn-attack-start.display-on, .btn-attack-start:not(.display-off)', { visible: true, timeout: 3000 }).catch(() => null);
            if (atkBtn) {
              await humanizedClick(this.page, atkBtn);
              const atkNet = await this.waitForNetworkResponseAndPayload('normal_attack_result.json', 8000);
              if (atkNet?.json) {
                this.recordServerPayloadOutcome(atkNet.json, 'Cleanup Attack');
              }
              await logNormalDelay(350, 0.1);
              await Promise.all([
                this.page.waitForNavigation({ waitUntil: 'domcontentloaded', timeout: 8000 }).catch(() => null),
                this.page.evaluate(() => location.reload()).catch(() => null)
              ]);
              await logNormalDelay(350, 0.1);
              await this.checkAndDismissProcessingTurnPopup();
            }
            if (await this.isBattleEnded()) {
              console.log(`[Combat:Solo] 🏆 Boss defeated on cleanup turn ${cleanupTurn}!`);
              break;
            }
          }
        }
      }
    }

    const latestHash = await this.page.evaluate(() => window.location.hash).catch(() => initialHash);
    if (!cheeredNow && isCombatHash(latestHash) && await this.isBattleEnded()) {
      const isTurbo = this.ctx.template?.speedProfile === 'turbo' || getSpeedProfile() === 'turbo';
      const { stillInCombat } = await this.waitForPostKillSettlementBeforeReload();
      if (stillInCombat) {
        const maxReloadAttempts = 3;
        for (let reloadAttempt = 1; reloadAttempt <= maxReloadAttempts; reloadAttempt++) {
          const preReloadHash = await this.page.evaluate(() => window.location.hash).catch(() => latestHash);
          if (!isCombatHash(preReloadHash)) break;

          console.log(
            reloadAttempt === 1
              ? '[Workflow] Battle ended but still on combat hash. Reloading to transition to result screen...'
              : '[Workflow] Retrying reload after "Processing. Please wait." settlement...'
          );
          await Promise.all([
            this.page.waitForNavigation({ waitUntil: 'domcontentloaded', timeout: 8000 }).catch(() => null),
            this.page.evaluate(() => location.reload()).catch(() => null)
          ]);
          await logNormalDelay(350, 0.1);

          let sawProcessingPopup = false;
          let settledToResult = false;
          const pollStart = Date.now();
          while (Date.now() - pollStart < 3500) {
            const postState = await this.page.evaluate(() => {
              const h = window.location.hash || '';
              const processingModal = Array.from(
                document.querySelectorAll('.pop-processing, .prt-popup-processing, .pop-usual, #pop')
              ).find(el => {
                const html = el as HTMLElement;
                if (!html || html.offsetParent === null || window.getComputedStyle(html).display === 'none') return false;
                const txt = (html.innerText || html.textContent || '').toLowerCase();
                return (
                  el.classList.contains('pop-processing') ||
                  el.classList.contains('prt-popup-processing') ||
                  txt.includes('processing') ||
                  txt.includes('please wait') ||
                  txt.includes('処理中') ||
                  txt.includes('しばらくお待ち')
                );
              });
              const hasProcessingPopup = Boolean(processingModal);
              const hasResultBanner = Boolean(document.querySelector('.pop-raid-result, .prt-result-head'));
              const nonCombat = !(/^#(raid(_multi|_semi)?|battle)\/\d+/.test(h) || h.includes('replicard/battle'));
              const hasResultBtn = nonCombat && Boolean(document.querySelector('.btn-usual-ok, .btn-settle, .btn-usual-close'));
              return {
                hash: h,
                hasProcessingPopup,
                hasRealResult: !hasProcessingPopup && (hasResultBanner || hasResultBtn)
              };
            }).catch(() => ({ hash: '', hasProcessingPopup: false, hasRealResult: false }));

            const curHash = typeof (postState as any)?.hash === 'string' ? (postState as any).hash : '';
            const hasProcessingPopup = Boolean((postState as any)?.hasProcessingPopup);
            const hasRealResult = Boolean(
              typeof postState === 'boolean' ? postState : (postState as any)?.hasRealResult
            );

            if (hasProcessingPopup) {
              sawProcessingPopup = true;
              break;
            }
            if (hasRealResult || (curHash && !isCombatHash(curHash))) {
              settledToResult = true;
              break;
            }
            await new Promise(r => setTimeout(r, 150));
          }

          if (sawProcessingPopup) {
            console.log('[Workflow] Server "Processing. Please wait." dialog detected after reload; dismissing and waiting for settlement...');
            await this.checkAndDismissProcessingTurnPopup();
            await new Promise(r => setTimeout(r, isTurbo ? 1000 : 1400));
            const postDismissHash = await this.page.evaluate(() => window.location.hash).catch(() => preReloadHash);
            if (!isCombatHash(postDismissHash)) break;
            continue;
          }

          await this.checkAndDismissProcessingTurnPopup();
          if (settledToResult) break;
        }
      }
    }

    const tStart = Date.now();
    while (Date.now() - tStart < 3500) {
      const h = await this.page.evaluate(() => window.location.hash).catch(() => '');
      const hasResultElement = await this.page.evaluate(() => {
        const processing = document.querySelector('.pop-processing, .prt-popup-processing') as HTMLElement | null;
        if (processing && processing.offsetParent !== null && window.getComputedStyle(processing).display !== 'none') {
          return false;
        }
        return !!document.querySelector('.pop-raid-result, .prt-result-head, #cnt-result .btn-usual-ok, #cnt-result .btn-settle, .prt-result .btn-usual-ok, .prt-result .btn-usual-close');
      }).catch(() => false);
      if (hasResultElement || !(/^#(raid(_multi|_semi)?|battle)\/\d+/.test(h) || h.includes('replicard/battle'))) {
        break;
      }
      await new Promise(r => setTimeout(r, 150));
    }

    const domCheck = await this.inspectDomForGoldBar();
    if (domCheck.hasGoldBar && !this.ctx.state.currentBattleHadGoldBar) {
      this.ctx.state.currentBattleHadGoldBar = true;
      this.ctx.state.currentBattleHadBlueChest = true;
      this.ctx.state.totalGoldBarsAccumulated++;
      this.ctx.state.totalBlueChestsAccumulated++;
      await this.broadcastGoldBarFound(domCheck.raidId || this.ctx.state.currentRaidId);
    }

    const sandDomCheck = await this.inspectDomForEternitySand();
    if (sandDomCheck.hasEternitySand && !this.ctx.state.currentBattleHadEternitySand) {
      this.ctx.state.currentBattleHadEternitySand = true;
      this.ctx.state.currentBattleHadBlueChest = true;
      this.ctx.state.totalEternitySandsAccumulated =
        (this.ctx.state.totalEternitySandsAccumulated || 0) + 1;
      this.ctx.state.totalBlueChestsAccumulated++;
      await this.broadcastEternitySandFound(sandDomCheck.raidId || this.ctx.state.currentRaidId);
    }

    if (!this.ctx.state.currentBattleHadBlueChest) {
      const blueChestDom = await this.inspectDomForBlueChest();
      if (blueChestDom) {
        this.ctx.state.currentBattleHadBlueChest = true;
        this.ctx.state.totalBlueChestsAccumulated++;
      }
    }

    await this.page.evaluate(() => {
      const okBtns = Array.from(document.querySelectorAll('.btn-usual-ok, .btn-settle, .btn-usual-close, .pop-raid-result .btn-usual-ok, .btn-result-close, .btn-control.location-href, .prt-popup-body .btn-usual-ok')) as HTMLElement[];
      for (const btn of okBtns) {
        if (btn.offsetParent !== null) {
          const $ = (window as any).$ || (window as any).Zepto;
          if ($) $(btn).trigger('tap');
          btn.click();
        }
      }
    }).catch(() => null);

    await this.syncCurrentHonors();

    const targetUrl = this.ctx.template.questUrl || '';
    const isAssistRaid = targetUrl.includes('assist') || (this.ctx.template.raidSlots && this.ctx.template.raidSlots.length > 0);
    const isReplicard = this.isReplicardWorkflow();
    const curHash = await this.page.evaluate(() => window.location.hash).catch(() => '');
    const isStillCombatHash = /^#(raid(_multi|_semi)?|battle)\/\d+/.test(curHash) || curHash.includes('replicard/battle');

    if (isAssistRaid) {
      if (isStillCombatHash) {
        console.log('[Workflow] Multi-raid rotation burst completed. Returning to #quest/assist for next raid...');
        await this.page.evaluate(() => { window.location.hash = '#quest/assist'; }).catch(() => null);
        await logNormalDelay(800, 0.15);
      }
    } else if (isReplicard) {
      const stageHash = this.getReplicardStageHash();
      if (isStillCombatHash || curHash.includes('result') || !curHash.includes('replicard/stage')) {
        console.log(`[Workflow] Replicard battle concluded. Heading to stage map (${stageHash}) for reward settlement...`);
        await this.page.evaluate((hash: string) => {
          if (window.location.hash === hash) {
            window.location.reload();
          } else {
            window.location.hash = hash;
          }
        }, stageHash).catch(() => null);
        await logNormalDelay(600, 0.15);
      }
      // Await and dismiss stage completion rewards, Sephira box modals, and AAP bonus
      await this.waitForAndDismissReplicardStagePopups(6000);
    } else if (isStillCombatHash || curHash.includes('result')) {
      const destHash = targetUrl.includes('#') ? '#' + targetUrl.split('#')[1] : '#quest/index';
      console.log(`[Workflow] Quest concluded. Returning to quest URL (${destHash})...`);
      await this.page.evaluate((hash: string) => { window.location.hash = hash; }, destHash).catch(() => null);
      await logNormalDelay(600, 0.15);
    }

    return true;
  }

  /**
   * Identifies whether the active workflow is an Arcarum / Replicard Sandbox activity.
   */
  public isReplicardWorkflow(): boolean {
    const targetUrl = (this.ctx.template.questUrl || '').toLowerCase();
    const stageUrl = (this.ctx.template.stageUrl || '').toLowerCase();
    const name = (this.ctx.template.name || '').toLowerCase();
    return (
      targetUrl.includes('replicard') ||
      targetUrl.includes('arcarum') ||
      stageUrl.includes('replicard') ||
      name.includes('replicard') ||
      name.includes('arcarum') ||
      name.includes('cocytus') ||
      name.includes('fortress') ||
      name.includes('paragon') ||
      Boolean(this.ctx.template.divisionId) ||
      Boolean(this.ctx.template.sector) ||
      targetUrl.includes('816131') || // Xeno Cocytus Militis
      targetUrl.includes('819131') || // Prometheus Militis
      targetUrl.includes('815091') ||
      targetUrl.includes('816091') ||
      targetUrl.includes('819141') ||
      targetUrl.includes('819151') ||
      targetUrl.includes('819161') ||
      targetUrl.includes('819171') ||
      targetUrl.includes('812111') ||
      targetUrl.includes('812051') || // Faymian Fortress
      targetUrl.includes('816071') ||
      targetUrl.includes('816031')
    );
  }

  /**
   * Resolves the canonical Replicard stage map hash (e.g. #replicard/stage/7).
   */
  public getReplicardStageHash(): string {
    if (this.ctx.template.stageUrl) {
      return this.ctx.template.stageUrl.includes('#')
        ? '#' + this.ctx.template.stageUrl.split('#')[1]
        : this.ctx.template.stageUrl;
    }
    const questUrl = this.ctx.template.questUrl || '';
    const match = questUrl.match(/replicard\/(?:supporter|stage)\/(\d+)/i);
    if (match && match[1]) {
      return `#replicard/stage/${match[1]}`;
    }
    return '#replicard/stage/7';
  }

  /**
   * Navigates to or waits on the Replicard stage map, waiting for and dismissing any
   * post-combat reward popups, Sephira box modals, AAP bonus notifications, or drop screens.
   */
  public async waitForAndDismissReplicardStagePopups(maxWaitMs = 6000): Promise<boolean> {
    const startTime = Date.now();
    let anyDismissed = false;
    let cleanCycles = 0;

    console.log('[Replicard] Awaiting stage settlement & reward popups...');
    await logNormalDelay(600, 0.1);

    while (Date.now() - startTime < maxWaitMs) {
      if (this.ctx.state.stopRequested) return anyDismissed;

      const dismissed = await this.page.evaluate(() => {
        const popups = Array.from(document.querySelectorAll<HTMLElement>(
          '.pop-usual, #pop, .prt-popup-body, .pop-stage-result, .pop-sephira-box, .pop-treasure-box, .pop-gauge-box, .pop-show'
        )).filter(el => {
          if (!el) return false;
          const style = window.getComputedStyle(el);
          return style.display !== 'none' && style.visibility !== 'hidden' && (el.offsetWidth > 0 || el.offsetHeight > 0);
        });

        if (popups.length === 0) return false;

        for (const pop of popups) {
          const btn = pop.querySelector<HTMLElement>(
            '.btn-usual-ok, .btn-usual-close, .btn-close, .btn-settle, .btn-ok, .btn-result-close, .btn-sephira-close, .se-quest-start'
          );
          if (btn && btn.offsetParent !== null) {
            const $ = (window as any).$ || (window as any).Zepto;
            if ($) $(btn).trigger('tap');
            btn.click();
            return true;
          }
        }

        const globalOk = document.querySelector<HTMLElement>('#pop .btn-usual-ok, .pop-usual .btn-usual-ok, .btn-usual-ok.pop-close');
        if (globalOk && globalOk.offsetParent !== null) {
          const $ = (window as any).$ || (window as any).Zepto;
          if ($) $(globalOk).trigger('tap');
          globalOk.click();
          return true;
        }

        return false;
      }).catch(() => false);

      if (dismissed) {
        anyDismissed = true;
        cleanCycles = 0;
        console.log('[Replicard] Dismissed stage reward / Sephira popup modal.');
        await logNormalDelay(700, 0.15);
      } else {
        cleanCycles++;
        // If clean for at least 2 consecutive checks and at least 1.5s passed on stage, proceed
        if (cleanCycles >= 2 && (Date.now() - startTime >= 1500)) {
          break;
        }
        await logNormalDelay(400, 0.1);
      }
    }

    return anyDismissed;
  }

  public async resolveLingeringState(): Promise<void> {
    try {
      if (await this.ctx.sentinel.inspectForVerification()) {
        console.warn('[Workflow] 🛑 CAPTCHA detected. Waiting for operator to solve CAPTCHA before continuing...');
        if (typeof this.ctx.sentinel.assertSafe === 'function') {
          await this.ctx.sentinel.assertSafe();
        } else {
          return;
        }
        if (this.ctx.state.stopRequested) return;
      }

      const hasRestartPop = await this.page.evaluate(() => {
        const pop = document.querySelector('.popRestartQuest, .pop-usual');
        if (pop && pop.textContent?.includes('in progress')) {
          const ok = pop.querySelector('.btn-usual-ok') as HTMLElement;
          if (ok && ok.offsetParent !== null) {
            const $ = (window as any).$ || (window as any).Zepto;
            if ($) $(ok).trigger('tap');
            else ok.click();
            return true;
          }
        }
        return false;
      }).catch(() => false);

      if (hasRestartPop) {
        await this.waitForBattleToMount(10000);
      } else {
        await this.dismissCombatDrawersAndPopups();
      }

      let attempts = 0;
      while (attempts < 6) {
        if (await this.isBattleEnded()) break;
        const hash = await this.page.evaluate(() => window.location.hash).catch(() => '');
        const isCombat = /^#(raid(_multi|_semi)?|battle)\/\d+/.test(hash);
        if (!isCombat) break;

        const isFreshTurn1 = await this.page.evaluate(() => {
          const stage = (window as any).stage;
          if (!stage || (!stage.gGameStatus && !stage.pJsnData)) return false;
          const turn = Number(stage?.pJsnData?.turn || stage?.gGameStatus?.turn || 0);
          const wave = Number(stage?.pJsnData?.battle?.count || stage?.gGameStatus?.battle?.count || stage?.gGameStatus?.wave || 1);
          return (turn === 0 || turn === 1) && wave === 1;
        }).catch(() => false);

        if (isFreshTurn1) {
          console.log(`[Workflow] Active combat at Turn 1 detected (${hash}). Preserving for workflow pipeline execution.`);
          return;
        }

        const isAssistRaid = this.ctx.template.questUrl.includes('assist') || (this.ctx.template.raidSlots && this.ctx.template.raidSlots.length > 0);
        if (isAssistRaid) {
          console.log(`[Workflow] In multi-raid assist mode. Exiting lingering raid (${hash}) to #quest/assist...`);
          await this.syncCurrentHonors();
          await this.page.evaluate(() => { window.location.hash = '#quest/assist'; }).catch(() => null);
          await logNormalDelay(800, 0.15);
          break;
        }

        console.log(`[Workflow] Lingering raid detected (${hash}). Resolving battle turn...`);
        await new Promise(r => setTimeout(r, 200));
        await this.dismissCombatDrawersAndPopups();

        const atkBtn = await this.page.waitForSelector('.btn-attack-start.display-on, .btn-attack-start', { visible: true, timeout: 5000 }).catch(() => null);
        if (atkBtn) {
          await humanizedClick(this.page, atkBtn);
          await this.waitForNetworkResponse('normal_attack_result.json', 3500);
          await logNormalDelay(400, 0.1);
        } else {
          await this.page.touchscreen.tap(260, 380).catch(() => null);
          await new Promise(r => setTimeout(r, 1000));
        }

        if (await this.isBattleEnded()) break;

        await Promise.all([
          this.page.waitForNavigation({ waitUntil: 'domcontentloaded', timeout: 10000 }).catch(() => null),
          this.page.evaluate(() => location.reload()).catch(() => null)
        ]);

        await this.waitForBattleToMount(6000);
        await this.dismissCombatDrawersAndPopups();
        attempts++;
      }

      const endHash = await this.page.evaluate(() => window.location.hash).catch(() => '');
      const isStillCombat = /^#(raid(_multi|_semi)?|battle)\/\d+/.test(endHash);
      if (endHash.includes('result') || isStillCombat) {
        await this.page.evaluate(() => {
          const ok = document.querySelector('.btn-usual-ok, .btn-settle') as HTMLElement;
          if (ok && ok.offsetParent !== null) ok.click();
          window.location.href = 'https://game.granbluefantasy.jp/#quest/index';
        }).catch(() => null);
        await new Promise(r => setTimeout(r, 1500));
      }
    } catch {}
  }

  // Bagian ini mengatur listener respon jaringan per turn dan pembacaan payload hasil aksi.
  public async waitForCombatTurnResolution(targetNet: string | null, totalTimeoutMs = 15000): Promise<boolean> {
    const prevTurn = this.ctx.state.currentTurn;
    return new Promise<boolean>(resolve => {
      let resolved = false;
      let lastActionTime = Date.now();
      let hasSeenSkill = false;

      const finish = (result: boolean) => {
        if (!resolved) {
          resolved = true;
          clearTimeout(hardTimeout);
          clearInterval(pollInterval);
          this.page.off('response', responseHandler);
          resolve(result);
        }
      };

      const hardTimeout = setTimeout(() => {
        finish(hasSeenSkill);
      }, totalTimeoutMs);

      const responseHandler = (res: HTTPResponse) => {
        const url = res.url();
        if (targetNet && url.includes(targetNet)) {
          finish(true);
          return;
        }
        if (url.includes('normal_attack_result.json')) {
          console.log('[Combat] Normal attack registered by server.');
          finish(true);
          return;
        }
        if (url.includes('summon_result.json')) {
          console.log('[Combat] Summon action registered by server.');
          finish(true);
          return;
        }
        if (url.includes('ability_result.json')) {
          hasSeenSkill = true;
          lastActionTime = Date.now();
          console.log('[Combat] Full Auto skill cast registered. Awaiting next skill or normal attack...');
        }
      };

      this.page.on('response', responseHandler);

      let isPolling = false;
      const pollInterval = setInterval(async () => {
        if (resolved || isPolling) return;
        if (hasSeenSkill && (Date.now() - lastActionTime > 2500)) {
          console.log('[Combat] Full Auto skill sequence completed and settled.');
          finish(true);
          return;
        }

        isPolling = true;
        try {
          const state = await this.page.evaluate((prev) => {
            const stage = (window as any).stage;
            const gStatus = stage?.gGameStatus;
            const pJsn = stage?.pJsnData;
            const currTurn = Number(pJsn?.turn || gStatus?.turn || 0);
            const turnAdvanced = currTurn > prev;
            const isEnded = gStatus?.finish === true || gStatus?.win === true || gStatus?.lose === true || pJsn?.finish === true || pJsn?.is_clear === true;
            return { turnAdvanced, isEnded };
          }, prevTurn).catch(() => null);

          if (state?.turnAdvanced) finish(true);
          else if (state?.isEnded) finish(true);
        } catch {} finally {
          isPolling = false;
        }
      }, 80);
    });
  }

  public async waitForNetworkResponse(targetSubstring: string, timeoutMs: number): Promise<boolean> {
    return new Promise<boolean>(resolve => {
      let resolved = false;
      const timer = setTimeout(() => {
        if (!resolved) {
          resolved = true;
          this.page.off('response', responseHandler);
          resolve(false);
        }
      }, timeoutMs);

      const responseHandler = (res: HTTPResponse) => {
        try {
          if (res.url().includes(targetSubstring)) {
            if (!resolved) {
              resolved = true;
              clearTimeout(timer);
              this.page.off('response', responseHandler);
              resolve(true);
            }
          }
        } catch {}
      };
      this.page.on('response', responseHandler);
    });
  }

  public async waitForNetworkResponseAndPayload(
    targetSubstring: string,
    timeoutMs: number
  ): Promise<{ resolved: boolean; json: any | null; isPopupLockout?: boolean }> {
    return new Promise(resolve => {
      let resolved = false;
      const timer = setTimeout(() => {
        if (!resolved) {
          resolved = true;
          this.page.off('response', responseHandler);
          resolve({ resolved: false, json: null });
        }
      }, timeoutMs);

      const responseHandler = async (res: HTTPResponse) => {
        let matchedUrl = false;
        try {
          matchedUrl = Boolean(res && typeof res.url === 'function' && res.url().includes(targetSubstring));
        } catch {
          return;
        }
        if (!matchedUrl || resolved) return;

        try {
          const json = await res.json().catch(() => null);
          if (resolved) return;

          if (json && ((json.popup && !Array.isArray(json.scenario)) || json.result === 'ng' || json.error)) {
            resolved = true;
            clearTimeout(timer);
            this.page.off('response', responseHandler);
            resolve({ resolved: false, json, isPopupLockout: true });
            return;
          }

          this.ctx.state.networkSequenceId = (this.ctx.state.networkSequenceId || 0) + 1;
          resolved = true;
          clearTimeout(timer);
          this.page.off('response', responseHandler);
          resolve({ resolved: true, json });
        } catch {
          if (!resolved) {
            this.ctx.state.networkSequenceId = (this.ctx.state.networkSequenceId || 0) + 1;
            resolved = true;
            clearTimeout(timer);
            this.page.off('response', responseHandler);
            resolve({ resolved: true, json: null });
          }
        }
      };
      this.page.on('response', responseHandler);
    });
  }


  public async waitForCombatActionResponse(targetNet: string | null, timeoutMs: number): Promise<boolean> {
    return await this.waitForCombatTurnResolution(targetNet, timeoutMs);
  }

  public extractTurnDamage(data: any): number {
    return CombatResolutionService.extractTurnDamage(data);
  }

  // [Fixed] Bagian ini mengatur analisis murni payload JSON server (menang/kalah/multi-wave/multi-enemy).
  // Verifikasi: tests/unit/combat-outcome.test.ts
  /**
   * Inspects a battle HTTP payload (`start.json`, `summon_result.json`, `ability_result.json`, `normal_attack_result.json`)
   * for server-authoritative wave clear or full battle completion signals while respecting multi-wave quests.
   */
  public static inspectBattlePayloadOutcome(
    payload: any,
    context?: {
      templateWaves?: number;
      knownWave?: number;
      knownTotalWaves?: number;
      knownBossCount?: number;
    }
  ): BattlePayloadOutcome {
    const empty: BattlePayloadOutcome = {
      battleEnded: false,
      waveEnded: false,
      bossHp: null,
      bossMaxHp: null,
      hasAliveBoss: false,
      bossCount: null,
      currentWave: null,
      totalWaves: null
    };
    if (!payload || typeof payload !== 'object') return empty;

    const isTruthyFlag = (v: any): boolean => v === true || v === 1 || v === '1' || v === 'true';
    const isZeroFalseFlag = (v: any): boolean => v === false || v === 0 || v === '0' || v === 'false';

    const battleObj =
      payload.status?.battle && typeof payload.status.battle === 'object'
        ? payload.status.battle
        : payload.battle && typeof payload.battle === 'object'
        ? payload.battle
        : null;
    const rawCurrentWave = battleObj
      ? Number(battleObj.count ?? battleObj.current ?? NaN)
      : Number(payload.status?.battle ?? payload.battle ?? NaN);
    const payloadWave = Number.isFinite(rawCurrentWave) && rawCurrentWave >= 1 ? rawCurrentWave : null;

    const rawTotalWaves = battleObj
      ? Number(battleObj.total ?? battleObj.total_battle ?? NaN)
      : Number(
          payload.status?.total_battle ??
            payload.status?.battle_total ??
            payload.total_battle ??
            payload.battle_total ??
            NaN
        );
    const payloadTotalWaves = Number.isFinite(rawTotalWaves) && rawTotalWaves >= 1 ? rawTotalWaves : null;

    const effectiveWave = payloadWave ?? context?.knownWave ?? 1;
    const effectiveTotalWaves = Math.max(
      payloadTotalWaves ?? 1,
      context?.knownTotalWaves ?? 1,
      context?.templateWaves ?? 1
    );

    const rawBoss = payload.status?.boss?.param ?? payload.boss?.param ?? payload.status?.boss ?? payload.boss;
    const rawList = Array.isArray(rawBoss)
      ? rawBoss
      : rawBoss && typeof rawBoss === 'object' && Array.isArray(rawBoss.param)
      ? rawBoss.param
      : rawBoss && typeof rawBoss === 'object'
      ? Object.values(rawBoss)
      : [];
    const bosses = rawList.filter(
      (b: any) => b && typeof b === 'object' && (b.hp !== undefined || b.alive !== undefined || b.hpmax !== undefined)
    );

    const isBossAlive = (b: any): boolean => {
      if (isZeroFalseFlag(b.alive)) return false;
      if (b.hp !== undefined && b.hp !== null && b.hp !== '') {
        const hpNum = Number(b.hp);
        if (Number.isFinite(hpNum)) return hpNum > 0;
      }
      return isTruthyFlag(b.alive);
    };

    const statusBossCount = bosses.length > 0 ? bosses.length : null;
    const hasAliveBoss = bosses.some(isBossAlive);
    const allBossesDeadInStatus = bosses.length > 0 && bosses.every((b: any) => !isBossAlive(b));
    const refBoss = bosses.find(isBossAlive) || bosses[0];

    let statusBossHp: number | null = null;
    if (refBoss) {
      if (refBoss.hp !== undefined && refBoss.hp !== null && refBoss.hp !== '' && Number.isFinite(Number(refBoss.hp))) {
        statusBossHp = Math.max(0, Number(refBoss.hp));
      } else if (isZeroFalseFlag(refBoss.alive)) {
        statusBossHp = 0;
      }
    }
    const statusBossMaxHp =
      refBoss && refBoss.hpmax !== undefined && refBoss.hpmax !== null && Number(refBoss.hpmax) > 0
        ? Number(refBoss.hpmax)
        : null;

    const explicitWin =
      isTruthyFlag(payload.win) ||
      isTruthyFlag(payload.is_clear) ||
      isTruthyFlag(payload.finish) ||
      isTruthyFlag(payload.status?.win) ||
      isTruthyFlag(payload.status?.is_clear) ||
      isTruthyFlag(payload.status?.finish);
    const explicitLose =
      isTruthyFlag(payload.lose) ||
      isTruthyFlag(payload.is_defeat) ||
      isTruthyFlag(payload.status?.lose) ||
      isTruthyFlag(payload.status?.is_defeat);
    const explicitNotLast =
      isZeroFalseFlag(payload.is_last_raid) ||
      isZeroFalseFlag(payload.is_last_battle) ||
      isZeroFalseFlag(payload.status?.is_last_raid) ||
      isZeroFalseFlag(payload.status?.is_last_battle) ||
      isTruthyFlag(payload.next_battle_flag) ||
      isTruthyFlag(payload.status?.next_battle_flag);

    let hasNextWave = explicitNotLast;
    let hasTerminalWin = false;
    let hasNonFinalWin = false;
    let hasTerminalLose = false;
    const bossDiePositions = new Set<string>();
    const scenarioBossHpByPos = new Map<string, number>();
    let scenarioMaxHp: number | null = null;

    const recordScenarioHp = (posKey: string, hpNum: number, maxHpNum?: number) => {
      const clamped = Math.max(0, hpNum);
      scenarioBossHpByPos.set(posKey, clamped);
      if (clamped > 0) {
        bossDiePositions.delete(posKey);
      }
      if (maxHpNum !== undefined && Number.isFinite(maxHpNum) && maxHpNum > 0) {
        scenarioMaxHp = maxHpNum;
      }
    };

    const inspectDamageNode = (node: any, fallbackPos: string, depth = 0) => {
      if (!node || depth > 2) return;
      if (Array.isArray(node)) {
        for (const item of node) {
          inspectDamageNode(item, fallbackPos, depth + 1);
        }
        return;
      }
      if (typeof node === 'object') {
        if (node.hp !== undefined && node.hp !== null && node.hp !== '' && Number.isFinite(Number(node.hp))) {
          const itemPos = String(node.pos ?? node.index ?? fallbackPos);
          recordScenarioHp(itemPos, Number(node.hp), node.hpmax !== undefined ? Number(node.hpmax) : undefined);
          return;
        }
        if (depth < 2) {
          for (const val of Object.values(node)) {
            if (val && typeof val === 'object') {
              inspectDamageNode(val, fallbackPos, depth + 1);
            }
          }
        }
      }
    };

    if (Array.isArray(payload.scenario)) {
      for (const ev of payload.scenario) {
        if (!ev || typeof ev !== 'object') continue;
        const cmd = String(ev.cmd || '').toLowerCase();
        const target = String(ev.to ?? ev.target ?? '').toLowerCase();
        const isBossTarget = target === 'boss' || target === 'enemy';
        const posKey = String(ev.pos ?? ev.index ?? '0');

        if (
          cmd === 'next' ||
          cmd === 'next_battle' ||
          cmd === 'next_stage' ||
          cmd === 'stage_next' ||
          cmd === 'battle_next'
        ) {
          hasNextWave = true;
          continue;
        }

        if (cmd === 'win') {
          const isNonFinal =
            isZeroFalseFlag(ev.is_last_raid) ||
            isZeroFalseFlag(ev.is_last_battle) ||
            isTruthyFlag(ev.next_battle_flag);
          if (isNonFinal) {
            hasNextWave = true;
            hasNonFinalWin = true;
          } else {
            hasTerminalWin = true;
          }
          continue;
        }

        if (cmd === 'finished' || cmd === 'result') {
          hasTerminalWin = true;
          continue;
        }

        if (cmd === 'lose' || cmd === 'wipeout') {
          hasTerminalLose = true;
          continue;
        }

        if (cmd === 'die' && isBossTarget) {
          bossDiePositions.add(posKey);
          scenarioBossHpByPos.set(posKey, 0);
          continue;
        }

        if (
          (cmd === 'revive' || cmd === 'reborn' || cmd === 'form_change' || cmd === 'boss_appear') &&
          (isBossTarget || cmd === 'boss_appear')
        ) {
          bossDiePositions.delete(posKey);
          if (ev.hp !== undefined && ev.hp !== null && ev.hp !== '' && Number.isFinite(Number(ev.hp)) && Number(ev.hp) > 0) {
            recordScenarioHp(posKey, Number(ev.hp), ev.hpmax !== undefined ? Number(ev.hpmax) : undefined);
          } else {
            scenarioBossHpByPos.delete(posKey);
          }
          continue;
        }

        if (cmd === 'boss_gauge' || ((cmd === 'hp' || cmd === 'heal') && isBossTarget)) {
          if (ev.hp !== undefined && ev.hp !== null && ev.hp !== '' && Number.isFinite(Number(ev.hp))) {
            recordScenarioHp(posKey, Number(ev.hp), ev.hpmax !== undefined ? Number(ev.hpmax) : undefined);
          }
          continue;
        }

        if (cmd === 'damage' && isBossTarget && ev.list !== undefined) {
          inspectDamageNode(ev.list, posKey, 0);
        }
      }
    }

    const effectiveBossCount = statusBossCount ?? context?.knownBossCount ?? 1;
    const scenarioAllBossesDead =
      !hasAliveBoss &&
      (effectiveBossCount <= 1
        ? bossDiePositions.size > 0 ||
          (scenarioBossHpByPos.size > 0 && Array.from(scenarioBossHpByPos.values()).every(hp => hp <= 0))
        : bossDiePositions.size >= effectiveBossCount ||
          (scenarioBossHpByPos.size >= effectiveBossCount && Array.from(scenarioBossHpByPos.values()).every(hp => hp <= 0)));

    let scenarioSummaryHp: number | null = null;
    if (scenarioBossHpByPos.size > 0) {
      const vals = Array.from(scenarioBossHpByPos.values());
      const aliveVal = vals.find(v => v > 0);
      scenarioSummaryHp = aliveVal !== undefined ? aliveVal : 0;
    }

    const baseBossHp = statusBossHp ?? scenarioSummaryHp;
    const resolvedMaxHp = statusBossMaxHp ?? scenarioMaxHp;
    const waveClearedSignal = Boolean(
      explicitWin || hasTerminalWin || hasNonFinalWin || allBossesDeadInStatus || scenarioAllBossesDead
    );

    if (explicitLose || hasTerminalLose) {
      return {
        battleEnded: true,
        waveEnded: false,
        reason: 'server_lose',
        bossHp: baseBossHp,
        bossMaxHp: resolvedMaxHp,
        hasAliveBoss,
        bossCount: statusBossCount,
        currentWave: payloadWave,
        totalWaves: payloadTotalWaves
      };
    }

    const moreWavesRemain = hasNextWave || (effectiveTotalWaves > 1 && effectiveWave < effectiveTotalWaves);
    if (moreWavesRemain) {
      const waveEnded = waveClearedSignal || hasNextWave;
      return {
        battleEnded: false,
        waveEnded,
        reason: waveEnded ? 'wave_cleared_more_waves_remain' : undefined,
        bossHp: baseBossHp,
        bossMaxHp: resolvedMaxHp,
        hasAliveBoss,
        bossCount: statusBossCount,
        currentWave: payloadWave,
        totalWaves: payloadTotalWaves
      };
    }

    let endedReason: string | undefined;
    if (explicitWin) endedReason = 'server_win_flag';
    else if (hasTerminalWin) endedReason = 'scenario_win';
    else if (allBossesDeadInStatus) endedReason = 'status_boss_hp_zero';
    else if (scenarioAllBossesDead) endedReason = bossDiePositions.size > 0 ? 'scenario_boss_die' : 'scenario_boss_hp_zero';

    const battleEnded = Boolean(endedReason);
    return {
      battleEnded,
      waveEnded: battleEnded,
      reason: endedReason,
      bossHp: battleEnded ? 0 : baseBossHp,
      bossMaxHp: resolvedMaxHp,
      hasAliveBoss,
      bossCount: statusBossCount,
      currentWave: payloadWave,
      totalWaves: payloadTotalWaves
    };
  }

  /**
   * Records inspected server battle outcome into workflow state safely (idempotent across duplicate listeners).
   */
  public static applyServerPayloadOutcome(
    ctx: UniversalContext,
    payload: any,
    sourceLabel: string,
    options?: { isBattleStart?: boolean; raidIdChanged?: boolean }
  ): BattlePayloadOutcome {
    if (options?.isBattleStart) {
      const outcome = CombatResolutionService.inspectBattlePayloadOutcome(payload, {
        templateWaves: ctx.template?.waves
      });
      ctx.state.currentBattleWave = outcome.currentWave ?? 1;
      ctx.state.totalBattleWaves = Math.max(outcome.totalWaves ?? 1, ctx.template?.waves ?? 1);
      if (outcome.bossCount !== null) {
        ctx.state.currentWaveBossCount = outcome.bossCount;
      }
      if (outcome.bossHp !== null) {
        ctx.state.serverBossHp = outcome.bossHp;
      }
      if (outcome.bossMaxHp !== null) {
        ctx.state.serverBossMaxHp = outcome.bossMaxHp;
      }
      if (outcome.battleEnded) {
        ctx.state.serverBattleEnded = true;
        ctx.state.serverBattleEndedReason = `${sourceLabel}:${outcome.reason || 'ended'}`;
        if (!ctx.state.serverBattleEndedAt) {
          ctx.state.serverBattleEndedAt = Date.now();
        }
      } else if (outcome.hasAliveBoss || options.raidIdChanged) {
        ctx.state.serverBattleEnded = false;
        ctx.state.serverBattleEndedReason = undefined;
        ctx.state.serverBattleEndedAt = 0;
      }
      return outcome;
    }

    const outcome = CombatResolutionService.inspectBattlePayloadOutcome(payload, {
      templateWaves: ctx.template?.waves,
      knownWave: ctx.state.currentBattleWave,
      knownTotalWaves: ctx.state.totalBattleWaves,
      knownBossCount: ctx.state.currentWaveBossCount
    });

    if (outcome.totalWaves !== null) {
      ctx.state.totalBattleWaves = Math.max(ctx.state.totalBattleWaves || 1, outcome.totalWaves, ctx.template?.waves ?? 1);
    }
    if (outcome.bossCount !== null) {
      ctx.state.currentWaveBossCount = outcome.bossCount;
    }
    if (outcome.bossMaxHp !== null) {
      ctx.state.serverBossMaxHp = outcome.bossMaxHp;
    }
    if (outcome.bossHp !== null) {
      ctx.state.serverBossHp = outcome.bossHp;
    }

    if (outcome.battleEnded) {
      ctx.state.serverBattleEnded = true;
      ctx.state.serverBattleEndedReason = `${sourceLabel}:${outcome.reason || 'ended'}`;
      if (!ctx.state.serverBattleEndedAt) {
        ctx.state.serverBattleEndedAt = Date.now();
      }
      if (outcome.reason !== 'server_lose') {
        ctx.state.serverBossHp = 0;
      }
    } else if (outcome.waveEnded) {
      const now = Date.now();
      const explicitKnownTotal =
        outcome.totalWaves ??
        (ctx.template?.waves && ctx.template.waves > 1 ? ctx.template.waves : null);

      if (outcome.currentWave !== null) {
        const nextWave = outcome.currentWave + 1;
        if (explicitKnownTotal === null) {
          ctx.state.totalBattleWaves = Math.max(ctx.state.totalBattleWaves || 1, nextWave);
        } else {
          ctx.state.totalBattleWaves = Math.max(ctx.state.totalBattleWaves || 1, explicitKnownTotal);
        }
        ctx.state.currentBattleWave = Math.min(ctx.state.totalBattleWaves || nextWave, nextWave);
        ctx.state.lastWaveAdvanceAt = now;
      } else if (!ctx.state.lastWaveAdvanceAt || now - ctx.state.lastWaveAdvanceAt >= 1500) {
        const nextWave = (ctx.state.currentBattleWave || 1) + 1;
        if (explicitKnownTotal === null) {
          ctx.state.totalBattleWaves = Math.max(ctx.state.totalBattleWaves || 1, nextWave);
        } else {
          ctx.state.totalBattleWaves = Math.max(ctx.state.totalBattleWaves || 1, explicitKnownTotal);
        }
        ctx.state.currentBattleWave = Math.min(ctx.state.totalBattleWaves || nextWave, nextWave);
        ctx.state.lastWaveAdvanceAt = now;
      }
    } else if (outcome.currentWave !== null) {
      ctx.state.currentBattleWave = Math.max(ctx.state.currentBattleWave || 1, outcome.currentWave);
    }

    return outcome;
  }

  public static extractTurnDamage(data: any): number {
    if (!data) return 0;
    let totalDmg = 0;

    const traverse = (node: any) => {
      if (!node) return;

      if (Array.isArray(node)) {
        for (const item of node) {
          if (item && (item.from === 'boss' || item.from === 'enemy')) continue;
          if (item && item.cmd === 'heal') continue;
          traverse(item);
        }
        return;
      }

      if (typeof node === 'object') {
        if (node.from === 'boss' || node.from === 'enemy') return;
        if (node.cmd === 'heal') return;

        if (typeof node.damage === 'number' && node.damage > 0) {
          totalDmg += node.damage;
        }

        if (typeof node.hp_damage === 'number' && node.hp_damage > 0) {
          totalDmg += node.hp_damage;
        }

        if (Array.isArray(node.damage)) {
          for (const d of node.damage) {
            if (typeof d === 'number' && d > 0) totalDmg += d;
            else if (d && typeof d.damage === 'number' && d.damage > 0) totalDmg += d.damage;
            else if (d && typeof d.hp_damage === 'number' && d.hp_damage > 0) totalDmg += d.hp_damage;
            else traverse(d);
          }
        }

        if (Array.isArray(node.list)) {
          for (const item of node.list) {
            if (item && typeof item.damage === 'number' && item.damage > 0) totalDmg += item.damage;
            else if (item && typeof item.hp_damage === 'number' && item.hp_damage > 0) totalDmg += item.hp_damage;
            else traverse(item);
          }
        }

        if (Array.isArray(node.scenario)) {
          traverse(node.scenario);
        }
      }
    };

    traverse(data);

    // Direct damage payload fallback
    if (totalDmg === 0) {
      if (typeof data.status?.damage === 'number' && data.status.damage > 0) {
        totalDmg = data.status.damage;
      } else if (typeof data.damage === 'number' && data.damage > 0) {
        totalDmg = data.damage;
      }
    }

    // Boss HP delta fallback if available in payload
    if (totalDmg === 0) {
      const rawBoss = data.status?.boss?.param || data.boss?.param || data.status?.boss || data.boss;
      const bosses = Array.isArray(rawBoss) ? rawBoss : (rawBoss?.param && Array.isArray(rawBoss.param) ? rawBoss.param : Object.values(rawBoss || {}));
      if (bosses.length > 0) {
        let bMax = 0;
        let bCur = 0;
        for (const b of bosses) {
          if (b) {
            const maxVal = parseInt(String(b.hpmax || 0), 10);
            const curVal = parseInt(String(b.hp || 0), 10);
            if (!isNaN(maxVal) && maxVal > 0) {
              bMax += maxVal;
              bCur += !isNaN(curVal) ? Math.min(Math.max(curVal, 0), maxVal) : 0;
            }
          }
        }
        if (bMax > bCur) {
          totalDmg = bMax - bCur;
        }
      }
    }

    return totalDmg;
  }

  public isManualWorkflow(): boolean {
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
}
