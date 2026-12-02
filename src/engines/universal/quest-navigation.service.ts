// src/engines/universal/quest-navigation.service.ts
// Peta file:
// - selectSupporterAndStartQuest: alur utama memilih supporter dan memulai quest solo/event/replicard
// - joinAssistRaidAndStartQuest: pencarian dan join multi-raid backup dari #quest/assist
// - waitForSupporterOrModal: menunggu layar supporter sekaligus mendeteksi popup penuh, limit 3 raid, atau pending
// - selectSupporterCard & confirmPartyAndStartRaid: memilih kartu supporter prioritas dan konfirmasi party/EP
import { Page } from 'puppeteer-core';
import { UniversalContext } from './types.js';
import { MilestoneSweeperService } from './milestone-sweeper.service.js';
import { CombatResolutionService } from './combat-resolution.service.js';
import { ScreenDiagnosticService, tryReplenishHalfElixirOnPage } from './screen-diagnostic.service.js';
import { humanizedClick, emitClickTelemetry, logNormalDelay } from '../../human-motor.js';
import { RaidEvaluator, RaidVelocityTracker, RaidCandidate, RaidEvaluationOptions, RaidEvaluatorStrategy } from '../raid-evaluator.js';
import { discordPresence } from '../../relay/discord-presence.js';

import { FinderSlotConfiguratorService } from '../../services/navigation/finder-slot-configurator.service.js';
import { resolveSearchRaid, buildRaidCardFilterSpec } from '../../domain/assist/search-raid.catalog.js';
import { RaidCardFilterSpec } from '../../domain/assist/search-raid.types.js';

export interface QuestNavigationDependencies {
  milestoneSweeper: MilestoneSweeperService;
  combatResolution: CombatResolutionService;
  screenDiagnostic: ScreenDiagnosticService;
  handleAapRecoveryModal?: (autoReplenish: boolean) => Promise<boolean>;
  finderSlotConfigurator?: FinderSlotConfiguratorService;
}

export class QuestNavigationService {
  private finderSlotConfigurator: FinderSlotConfiguratorService;

  constructor(
    private ctx: UniversalContext,
    private deps: QuestNavigationDependencies
  ) {
    this.finderSlotConfigurator = deps.finderSlotConfigurator || new FinderSlotConfiguratorService();
  }

  public get page(): Page {
    return this.ctx.page;
  }

  // Bagian ini mengatur seleksi supporter dan alur masuk quest (solo, event, dan Replicard).
  /**
   * Selects supporter and starts quest for standard, Replicard, or assist quests.
   */
  public async selectSupporterAndStartQuest(
    autoReplenishAp: boolean,
    autoReplenishEp: boolean,
    logPath = this.ctx.state.currentLogPath,
    currentRuns = this.ctx.state.totalCompletedRuns
  ): Promise<boolean> {
    const targetUrl = this.ctx.template.questUrl;

    if (this.ctx.template.stopOnCaptcha !== false) {
      await this.ctx.sentinel.assertSafe();
    }

    // Check if lingering in an actual unfinished battle or result screen
    const initHash = await this.page.evaluate(() => window.location.hash).catch(() => '');
    const isReplicard = this.deps.combatResolution.isReplicardWorkflow
      ? this.deps.combatResolution.isReplicardWorkflow()
      : (targetUrl.includes('replicard') ||
        targetUrl.includes('819131') || targetUrl.includes('815091') ||
        targetUrl.includes('816091') || targetUrl.includes('819141') ||
        targetUrl.includes('819151') || targetUrl.includes('819161') ||
        targetUrl.includes('819171') || targetUrl.includes('812111') ||
        targetUrl.includes('816071') || targetUrl.includes('816031') ||
        targetUrl.includes('816131') || targetUrl.includes('812051'));

    if (isReplicard && this.deps.combatResolution.waitForAndDismissReplicardStagePopups) {
      await this.deps.combatResolution.waitForAndDismissReplicardStagePopups(2500);
    }

    if (initHash.includes('result')) {
      console.log(`[${this.ctx.accountId}] Lingering result screen detected (${initHash}). Settling rewards and proceeding...`);
      await this.deps.combatResolution.handleConfirmResult();
      const targetHash = targetUrl.includes('#') ? '#' + targetUrl.split('#')[1] : targetUrl;
      await this.page.evaluate((h: string) => { window.location.hash = h; }, targetHash).catch(() => null);
      await logNormalDelay(600, 0.15);
    }

    const isCombatHash = /^#(raid(_multi|_semi)?|battle)\/\d+/.test(initHash) || initHash.includes('replicard/battle');
    console.log(`[${this.ctx.accountId}] [Nav] initHash="${initHash}", isCombat=${isCombatHash}`);

    if (isCombatHash) {
      await this.page.waitForFunction(() => {
        const stage = (window as any).stage;
        const hasStage = !!(stage && (stage.gGameStatus || stage.pJsnData || stage.gEnemyStatus));
        const hasVisibleResult = Array.from(document.querySelectorAll('.pop-raid-result, .prt-result-head, .btn-result, .prt-command-end')).some(
          el => (el as HTMLElement).offsetParent !== null && window.getComputedStyle(el).display !== 'none'
        );
        return hasStage || hasVisibleResult;
      }, { timeout: 8000 }).catch(() => null);

      const battleEnded = await this.deps.combatResolution.isBattleEnded();
      if (battleEnded) {
        console.log(`[${this.ctx.accountId}] Concluded battle detected (${initHash}). Clearing dead combat state and navigating to quest start...`);
        await this.deps.combatResolution.handleConfirmResult();
        const targetHash = targetUrl.includes('#') ? '#' + targetUrl.split('#')[1] : targetUrl;
        await this.page.evaluate((h: string) => { window.location.hash = h; }, targetHash).catch(() => null);
        await logNormalDelay(600, 0.15);
      } else {
        const readStatus = () => this.page.evaluate(() => {
          const stage = (window as any).stage;
          const gStatus = stage?.gGameStatus;
          const pJsn = stage?.pJsnData;
          const turn = Number(pJsn?.turn || gStatus?.turn || 0);
          const wave = Number(pJsn?.battle?.count || gStatus?.battle?.count || gStatus?.wave || 1);
          const rawBosses = gStatus?.boss?.param || pJsn?.boss?.param || [];
          const bosses = Array.isArray(rawBosses) ? rawBosses : Object.values(rawBosses);
          const hasAliveBoss = bosses.some((b: any) => b && b.hp !== undefined && Number(b.hp) > 0);
          const hasVisibleResult = Array.from(document.querySelectorAll('.pop-raid-result, .prt-result-head, .btn-result, .prt-command-end')).some(
            el => (el as HTMLElement).offsetParent !== null && window.getComputedStyle(el).display !== 'none'
          );
          const isDead = (bosses.length > 0 && !hasAliveBoss) || !!(gStatus?.win || pJsn?.is_clear || hasVisibleResult);
          return {
            turn,
            wave,
            isDead,
            hasAliveBoss,
            bossCount: bosses.length,
            debug: {
              hasStage: !!stage,
              hasGStatus: !!gStatus,
              hasPJsn: !!pJsn,
              rawBossesLen: Array.isArray(rawBosses) ? rawBosses.length : typeof rawBosses,
              bossHps: bosses.map((b: any) => b?.hp)
            }
          };
        }).catch((err: any) => {
          console.error('[readStatus Error]:', err?.message || err);
          return { turn: 0, wave: 1, isDead: false, hasAliveBoss: false, bossCount: 0, debug: err?.message };
        });

        let combatStatus = await readStatus();
        if (combatStatus.bossCount === 0 && !combatStatus.isDead) {
          await logNormalDelay(1200, 0.1);
          combatStatus = await readStatus();
        }

        console.log(`[${this.ctx.accountId}] [Nav] combatStatus: turn=${combatStatus.turn}, wave=${combatStatus.wave}, isDead=${combatStatus.isDead}, hasAliveBoss=${combatStatus.hasAliveBoss}`, JSON.stringify((combatStatus as any).debug));

        if (combatStatus.isDead) {
          console.log(`[${this.ctx.accountId}] Enemy already defeated in battle (${initHash}). Concluding result...`);
          await this.deps.combatResolution.handleConfirmResult();
          const targetHash = targetUrl.includes('#') ? '#' + targetUrl.split('#')[1] : targetUrl;
          await this.page.evaluate((h: string) => { window.location.hash = h; }, targetHash).catch(() => null);
          await logNormalDelay(600, 0.15);
        } else if ((combatStatus.turn === 0 || combatStatus.turn === 1) && combatStatus.wave === 1 && combatStatus.hasAliveBoss) {
          console.log(`[${this.ctx.accountId}] Fresh active combat detected at Turn ${combatStatus.turn} Wave 1 (${initHash}). Starting combat pipeline directly...`);
          return true;
        } else {
          console.log(`[${this.ctx.accountId}] Lingering in-progress battle detected (${initHash} | Turn ${combatStatus.turn}). Auto-finishing to clear state for fresh workflow runs...`);
          await this.deps.combatResolution.resolveLingeringState();
        }
      }
    }

    // If targetUrl is an assist / raid finder URL
    if (targetUrl.includes('assist')) {
      const targetSlots = this.ctx.template.raidSlots || (this.ctx.template.raidSlot ? [this.ctx.template.raidSlot] : [4, 3, 2]);
      return await this.joinAssistRaidAndStartQuest(targetSlots, autoReplenishEp, logPath, currentRuns);
    }

    // Standard quest navigation
    const targetHash = targetUrl.split('#')[1] || '';
    const currentUrl = this.page.url();
    if (!currentUrl.includes(targetHash)) {
      await this.page.evaluate((url: string) => { window.location.href = url; }, targetUrl).catch(() => null);
      await Promise.race([
        this.page.waitForNavigation({ waitUntil: 'domcontentloaded', timeout: 5000 }).catch(() => null),
        new Promise(r => setTimeout(r, 1500))
      ]);
      await logNormalDelay(350, 0.1);
    }

    // Guard against desynchronized Backbone router state (e.g. hash updated to #quest/supporter/... but DOM stuck on event landing page)
    if (!isReplicard && targetHash.includes('supporter')) {
      const targetQuestId = this.ctx.template.questId || targetHash.match(/supporter\/(\d+)/)?.[1];
      const viewStatus = await this.page.evaluate((qid?: string) => {
        const hasSupporterCards = !!document.querySelector('.lis-supporter, .btn-supporter, .prt-supporter-attribute');
        const hasDeckConfirmation = !!document.querySelector('.btn-usual-ok.se-quest-start, .se-quest-start, .btn-usual-ok.btn-settle');
        const hasModal = !!document.querySelector('.popRestartQuest, .pop-usual, #pop.popup-view-root, .cnt-error');
        const isEventHub = !!document.querySelector('.cnt-event, .prt-event-top, .btn-quest-fv, .btn-start-quest');

        let clickedEventBtn = false;
        if (isEventHub && qid) {
          const btn = document.querySelector(`.btn-start-quest[data-quest-id="${qid}"], .btn-quest-fv[data-quest-id="${qid}"]`) as HTMLElement;
          if (btn && btn.offsetParent !== null) {
            const $ = (window as any).$ || (window as any).Zepto;
            if ($) $(btn).trigger('tap');
            btn.click();
            clickedEventBtn = true;
          }
        }

        return { hasSupporterCards, hasDeckConfirmation, hasModal, isEventHub, clickedEventBtn };
      }, targetQuestId ? String(targetQuestId) : undefined).catch(() => ({ hasSupporterCards: false, hasDeckConfirmation: false, hasModal: false, isEventHub: false, clickedEventBtn: false }));

      if (viewStatus.clickedEventBtn) {
        await logNormalDelay(600, 0.15);
      } else if (!viewStatus.hasSupporterCards && !viewStatus.hasDeckConfirmation && !viewStatus.hasModal && viewStatus.isEventHub) {
        // We are on an event page without the supporter cards mounted: force a page reload to mount the supporter route
        console.log(`[${this.ctx.accountId}] Event hub view detected while targeting supporter selection. Reloading to mount supporter cards...`);
        await this.page.evaluate(() => window.location.reload()).catch(() => null);
        await logNormalDelay(800, 0.15);
      }
    }

    const tryReplenishApModal = async (): Promise<'NO_MODAL' | 'USED' | 'DEPLETED'> => {
      return await tryReplenishHalfElixirOnPage(this.page, { autoReplenishAp });
    };

    let start = Date.now();
    let apRecoveryExtended = false;
    while (Date.now() - start < 12000) {
      if (this.ctx.state.stopRequested) return false;

      if (this.ctx.template.stopOnCaptcha !== false) {
        await this.ctx.sentinel.assertSafe();
      }

      // Check if suspended quest in progress modal is open (.popRestartQuest)
      const hasRestartModal = await this.page.evaluate(() => {
        const pop = document.querySelector('.popRestartQuest, .pop-usual.pop-show, .pop-usual, #pop.popup-view-root');
        if (pop && (pop as HTMLElement).offsetParent !== null) {
          const txt = (pop.textContent || '').toLowerCase();
          if (
            txt.includes('in progress') ||
            txt.includes('progress') ||
            txt.includes('再開') ||
            txt.includes('続ける') ||
            txt.includes('中断') ||
            pop.classList.contains('popRestartQuest')
          ) {
            const okBtn = pop.querySelector('.btn-usual-ok, .btn-ok, .btn-settle') as HTMLElement;
            if (okBtn && okBtn.offsetParent !== null) {
              const $ = (window as any).$ || (window as any).Zepto;
              if ($) $(okBtn).trigger('tap');
              okBtn.click();
              return true;
            }
          }
        }
        return false;
      }).catch(() => false);

      if (hasRestartModal) {
        console.log(`[${this.ctx.accountId}] [Resume] Suspended quest in progress modal detected (.popRestartQuest). Resuming battle...`);
        await this.deps.combatResolution.waitForBattleToMount(10000);
        const combatStatus = await this.page.evaluate(() => {
          const stage = (window as any).stage;
          const gStatus = stage?.gGameStatus;
          const pJsn = stage?.pJsnData;
          const turn = Number(pJsn?.turn || gStatus?.turn || 1);
          const rawBosses = gStatus?.boss?.param || pJsn?.boss?.param || [];
          const bosses = Array.isArray(rawBosses) ? rawBosses : Object.values(rawBosses);
          const hasAliveBoss = bosses.some((b: any) => b && b.hp !== undefined && Number(b.hp) > 0);
          const isDead = bosses.length > 0 && !hasAliveBoss;
          return { turn, isDead };
        }).catch(() => ({ turn: 1, isDead: false }));

        if (combatStatus.isDead || (await this.deps.combatResolution.isBattleEnded())) {
          console.log(`[${this.ctx.accountId}] [Resume] Resumed battle is already concluded. Settling results...`);
          await this.deps.combatResolution.handleConfirmResult();
          continue;
        }

        if (combatStatus.turn === 0 || combatStatus.turn === 1) {
          console.log(`[${this.ctx.accountId}] [Resume] Resumed battle is at Turn ${combatStatus.turn}. Starting combat pipeline directly.`);
          return true;
        }

        console.log(`[${this.ctx.accountId}] [Resume] Resumed battle is on Turn ${combatStatus.turn}. Resolving lingering battle to start fresh...`);
        await this.deps.combatResolution.resolveLingeringState();
        continue;
      }

      // Check if pending battle popup modal is currently displayed
      if (await this.deps.milestoneSweeper.detectAndHandlePendingBattleModal(logPath, currentRuns)) {
        continue;
      }

      // Check Replicard AAP recovery modal before clicking start
      if (isReplicard && autoReplenishAp && this.deps.handleAapRecoveryModal) {
        const aapHandled = await this.deps.handleAapRecoveryModal(true);
        if (aapHandled) {
          await logNormalDelay(400, 0.1);
          continue;
        }
      }

      // 0. If on a Replicard stage map (e.g. #replicard/stage/10), find and click the target quest/defender!
      if (isReplicard) {
        const curHash = await this.page.evaluate(() => window.location.hash).catch(() => '');
        if (curHash.includes('replicard/stage')) {
          const clickedQuest = await this.page.evaluate((targetQuestId?: string | number) => {
            // Priority 1: Exact questId match
            if (targetQuestId) {
              const btn = document.querySelector(`.btn-quest-list[data-quest-id="${targetQuestId}"], .prt-quest-list[data-quest-id="${targetQuestId}"]`) as HTMLElement;
              if (btn && btn.offsetParent !== null) {
                const $ = (window as any).$ || (window as any).Zepto;
                if ($) $(btn).trigger('tap');
                btn.click();
                return true;
              }
            }

            // Priority 2: Defender quest (data-is-hell="1" or text containing Militis)
            const defenderBtn = document.querySelector('.btn-quest-list[data-is-hell="1"], .prt-quest-list[data-is-hell="1"]') as HTMLElement;
            if (defenderBtn && defenderBtn.offsetParent !== null) {
              const $ = (window as any).$ || (window as any).Zepto;
              if ($) $(defenderBtn).trigger('tap');
              defenderBtn.click();
              return true;
            }

            // Priority 3: First available quest in division frame
            const anyQuest = document.querySelector('.prt-division-frame .btn-quest-list, .prt-division-frame .prt-quest-list') as HTMLElement;
            if (anyQuest && anyQuest.offsetParent !== null) {
              const $ = (window as any).$ || (window as any).Zepto;
              if ($) $(anyQuest).trigger('tap');
              anyQuest.click();
              return true;
            }

            return false;
          }, this.ctx.template.questId).catch(() => false);

          if (clickedQuest) {
            console.log(`[${this.ctx.accountId}] [Replicard] Clicked quest on stage map (target: ${this.ctx.template.questId || 'Defender'}). Transitioning to deck supporter...`);
            await logNormalDelay(600, 0.15);
            continue;
          }
        }
      }

      // 1. Deck confirmation / Quest Start OK button (.btn-usual-ok.se-quest-start)
      const autoOk = await this.page.evaluate(() => {
        const ok = document.querySelector('.btn-usual-ok.se-quest-start, .se-quest-start, .btn-usual-ok.btn-settle, .pop-deck .btn-usual-ok, .prt-deck .btn-usual-ok') as HTMLElement;
        if (ok && ok.offsetParent !== null) {
          const $ = (window as any).$ || (window as any).Zepto;
          if ($) $(ok).trigger('tap');
          else ok.click();
          return true;
        }
        return false;
      }).catch(() => false);

      if (autoOk) {
        if (isReplicard && autoReplenishAp && this.deps.handleAapRecoveryModal) {
          await this.deps.handleAapRecoveryModal(true);
        }
        const mounted = await this.deps.combatResolution.waitForBattleToMount(12000);
        if (mounted) return true;
        const apAfterOk = await tryReplenishApModal();
        if (apAfterOk === 'DEPLETED') return false;
        if (apAfterOk === 'USED') {
          if (!apRecoveryExtended) {
            start = Date.now();
            apRecoveryExtended = true;
          }
          continue;
        }
        if (await this.deps.milestoneSweeper.detectAndHandlePendingBattleModal(logPath, currentRuns)) {
          continue;
        }
        if (isReplicard && autoReplenishAp && this.deps.handleAapRecoveryModal) {
          const aapAfter = await this.deps.handleAapRecoveryModal(true);
          if (aapAfter) continue;
        }
        return false;
      }

      // 2. AP replenishment popup
      const apStep2 = await tryReplenishApModal();
      if (apStep2 === 'DEPLETED') return false;
      if (apStep2 === 'USED') {
        if (!apRecoveryExtended) {
          start = Date.now();
          apRecoveryExtended = true;
        }
        continue;
      }

      // 3. Supporter card selection
      const cardClicked = await this.page.evaluate((priorities: string[]) => {
        const summonAliases: Record<string, string[]> = {
          zeus: ['zeus', 'ゼウス'],
          hades: ['hades', 'ハデス'],
          bahamut: ['bahamut', 'バハムート'],
          lucifer: ['lucifer', 'ルシフェル'],
          kaguya: ['kaguya', 'カグヤ'],
          celeste: ['celeste', 'セレスト'],
          luminiera: ['luminiera', 'シュヴァリエ'],
          colossus: ['colossus', 'コロッサス'],
          leviathan: ['leviathan', 'リヴァイアサン'],
          tiamat: ['tiamat', 'ティアマト'],
          yggdrasil: ['yggdrasil', 'ユグドラシル'],
          agni: ['agni', 'アグニ'],
          varuna: ['varuna', 'ヴァルナ'],
          titan: ['titan', 'ティターン'],
          zephyrus: ['zephyrus', 'ゼピュロス']
        };

        const getVisibleCards = () => {
          const cards = Array.from(document.querySelectorAll(
            '.prt-supporter-attribute.selected .lis-supporter, .prt-supporter-attribute .lis-supporter, .lis-supporter, .btn-supporter, .prt-supporter-detail'
          )) as HTMLElement[];
          return cards.filter(c => c.offsetParent !== null && c.getBoundingClientRect().height > 0);
        };

        let visibleCards = getVisibleCards();

        const findPriorityMatch = (cardList: HTMLElement[]) => {
          const extractLevel = (el: HTMLElement): number => {
            const text = el.innerText || el.textContent || '';
            const lvMatch = text.match(/(?:lvl?|lv|level)\s*(\d+)/i) || text.match(/\b(2[0-5]\d|1\d\d)\b/);
            return lvMatch ? parseInt(lvMatch[1], 10) : 0;
          };

          for (const p of priorities) {
            const key = p.toLowerCase().trim();
            const terms = summonAliases[key] || [key];
            const matches = cardList.filter(c => {
              const text = (c.innerText || c.textContent || '').toLowerCase();
              return terms.some(t => text.includes(t));
            });
            if (matches.length > 0) {
              matches.sort((a, b) => extractLevel(b) - extractLevel(a));
              return matches[0];
            }
          }
          return null;
        };

        let matchedCard = findPriorityMatch(visibleCards);

        // If priority summon is not found in current tab, switch to the corresponding element attribute tab
        if (!matchedCard) {
          const lowerPriorities = priorities.map(p => p.toLowerCase().trim());
          let targetAttr: string | null = null;
          if (lowerPriorities.some(p => ['hades', 'celeste', 'bahamut'].includes(p))) targetAttr = '6';
          else if (lowerPriorities.some(p => ['zeus', 'luminiera', 'lucifer'].includes(p))) targetAttr = '5';
          else if (lowerPriorities.some(p => ['zephyrus', 'tiamat'].includes(p))) targetAttr = '4';
          else if (lowerPriorities.some(p => ['titan', 'yggdrasil'].includes(p))) targetAttr = '3';
          else if (lowerPriorities.some(p => ['varuna', 'leviathan'].includes(p))) targetAttr = '2';
          else if (lowerPriorities.some(p => ['agni', 'colossus'].includes(p))) targetAttr = '1';
          else if (lowerPriorities.some(p => ['kaguya', 'huanglong', 'qilin', 'nobiyo'].includes(p))) targetAttr = '0';

          if (targetAttr) {
            const attrTab = document.querySelector(
              `.btn-attribute[data-attribute="${targetAttr}"]:not(.selected), .btn-type[data-type="${targetAttr}"]:not(.selected), .icon-supporter-type-${targetAttr}:not(.selected)`
            ) as HTMLElement;
            if (attrTab && attrTab.offsetParent !== null) {
              const $ = (window as any).$ || (window as any).Zepto;
              if ($) $(attrTab).trigger('tap');
              attrTab.click();
              visibleCards = getVisibleCards();
              matchedCard = findPriorityMatch(visibleCards);
            }
          }
        }

        const pickCard = (card: HTMLElement) => {
          let rect: { x: number; y: number; ox: number; vw: number; vh: number } | null = null;
          if (typeof card.getBoundingClientRect === 'function') {
            const r = card.getBoundingClientRect();
            if (r && r.width > 0 && r.height > 0) {
              const cx = r.left + r.width / 2;
              const cy = r.top + r.height / 2;
              const root = document.querySelector('#wrapper, .contents') as HTMLElement | null;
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
          if ($) $(card).trigger('tap');
          else card.click();
          return { clicked: true, rect };
        };

        if (matchedCard) {
          return pickCard(matchedCard);
        }

        if (visibleCards.length > 0) {
          return pickCard(visibleCards[0]);
        }
        return { clicked: false, rect: null as any };
      }, this.ctx.template.supporterPriority || ['Hades', 'Bahamut', 'Zeus', 'Lucifer', 'Kaguya']).catch(() => ({ clicked: false, rect: null as any }));

      if (cardClicked && (cardClicked as any).clicked) {
        const cRect = (cardClicked as any).rect;
        if (cRect) {
          emitClickTelemetry({
            m: 'dom',
            x: Number(cRect.x.toFixed(1)),
            y: Number(cRect.y.toFixed(1)),
            ox: Number(cRect.ox.toFixed(1)),
            oy: 0,
            vw: Math.round(cRect.vw),
            vh: Math.round(cRect.vh),
          });
        } else {
          emitClickTelemetry({ m: 'dom' });
        }
        // Wait up to 3500ms for deck confirmation modal (.pop-deck or .btn-usual-ok.se-quest-start) to appear
        const okEl = await this.page.waitForSelector(
          '.pop-deck .btn-usual-ok, .prt-deck .btn-usual-ok, .btn-usual-ok.se-quest-start, .se-quest-start, .btn-usual-ok.btn-settle',
          { visible: true, timeout: 3500 }
        ).catch(() => null);

        if (okEl) {
          await humanizedClick(this.page, okEl);
          const mounted = await this.deps.combatResolution.waitForBattleToMount(12000);
          if (mounted) return true;
          const apAfterSelect = await tryReplenishApModal();
          if (apAfterSelect === 'DEPLETED') return false;
          if (apAfterSelect === 'USED') {
            if (!apRecoveryExtended) {
              start = Date.now();
              apRecoveryExtended = true;
            }
            continue;
          }
        }

        if (await this.deps.milestoneSweeper.detectAndHandlePendingBattleModal(logPath, currentRuns)) {
          continue;
        }
        continue;
      }

      await new Promise(r => setTimeout(r, 150));
    }

    return false;
  }

  // Bagian ini mengatur pencarian raid backup dan join otomatis dari daftar #quest/assist.
  /**
   * Finds, joins, and starts a Backup Request raid from #quest/assist with multi-slot rotation.
   */
  public async joinAssistRaidAndStartQuest(
    slots: number | number[],
    autoReplenishEp: boolean,
    logPath = this.ctx.state.currentLogPath,
    currentRuns = this.ctx.state.totalCompletedRuns
  ): Promise<boolean> {
    const slotList = Array.isArray(slots) ? slots : [slots];

    // Check if pending battles limit modal is shown
    await this.deps.milestoneSweeper.detectAndHandlePendingBattleModal(logPath, currentRuns);

    // Navigate to #quest/assist if not already there
    const currentHash = await this.page.evaluate(() => window.location.hash).catch(() => '');
    const isOnAssistFinder = (currentHash === '#quest/assist' || currentHash === '#quest/assist/index') && !currentHash.includes('unclaimed');
    if (!isOnAssistFinder) {
      console.log('[Workflow] Navigating to Backup Requests (#quest/assist)...');
      await Promise.all([
        this.page.waitForNavigation({ waitUntil: 'domcontentloaded', timeout: 12000 }).catch(() => null),
        this.page.evaluate(() => {
          window.location.href = 'https://game.granbluefantasy.jp/#quest/assist';
          window.location.reload();
        }).catch(() => null)
      ]);
      await logNormalDelay(1000, 0.15);
    }

    // Check lingering active raids badge prior to searching
    const lingeringCount = await this.deps.milestoneSweeper.getLingeringJoinedRaidCount();
    if (lingeringCount >= 3) {
      console.warn(`[Workflow] ⚠️ Active backup limit detected prior to search (${lingeringCount}/3 raids in progress).`);
      this.ctx.state.lastStartFailureWasRaidLimit = true;
      await this.deps.milestoneSweeper.resolveLingeringRaidLimit(logPath, currentRuns);
      return false;
    }

    // Switch to Finder tab (#tab-search)
    const finderTab = await this.page.waitForSelector('#tab-search, .btn-tabs#tab-search', { visible: true, timeout: 5000 }).catch(() => null);
    if (finderTab) {
      const isActive = await this.page.evaluate((el: any) => el.classList.contains('active'), finderTab);
      if (!isActive) {
        await humanizedClick(this.page, finderTab);
        await logNormalDelay(600, 0.15);
      }
    }

    // Resolve authoritative target raid definition once for slot configuration & universal cross-slot card verification
    const targetRaid = resolveSearchRaid({
      questId: this.ctx.template.targetRaidQuestId || this.ctx.template.questId,
      targetEnemy: this.ctx.template.targetEnemy,
      name: this.ctx.template.name,
      description: this.ctx.template.description
    });
    const cardFilterSpec = buildRaidCardFilterSpec(targetRaid || this.ctx.template.name);

    // Auto-configure Finder slot (defaults to Slot 1 / tab 1) if autoSetRaid is enabled in workflow template
    // or if the workflow targets Finder Tab 1 (slot 1) and autoSetRaid is not explicitly disabled
    const isTab1Assist = (this.ctx.template.raidSlot === 1 || (!this.ctx.template.raidSlot && !this.ctx.template.raidSlots));
    const shouldAutoSet = this.ctx.template.autoSetRaid === true || (this.ctx.template.autoSetRaid !== false && isTab1Assist);

    if (shouldAutoSet) {
      if (targetRaid) {
        const targetSlot = this.ctx.template.autoSetRaidSlot || this.ctx.template.raidSlot || 1;
        await this.finderSlotConfigurator.ensureSlotConfigured(this.page, {
          slot: targetSlot,
          targetRaid
        });
      } else if (this.ctx.template.autoSetRaid === true) {
        console.warn(`[Workflow] ⚠️ autoSetRaid enabled, but could not resolve target raid definition for "${this.ctx.template.name}".`);
      }
    }

    // Scan slots for eligible candidate
    const t0 = Date.now();
    const maxSearchMs = 45000;
    let raidClicked = false;
    let slotCycleIndex = 0;

    while (Date.now() - t0 < maxSearchMs && !raidClicked && !this.ctx.state.stopRequested) {
      const currentSlot = slotList[slotCycleIndex % slotList.length];
      slotCycleIndex++;

      // 1. Activate the slot button (.btn-search-switch.slot${currentSlot})
      const slotBtn = await this.page.waitForSelector(`.btn-search-switch.slot${currentSlot}, [data-slot="${currentSlot}"].btn-search-switch`, { visible: true, timeout: 2500 }).catch(() => null);
      if (slotBtn) {
        const isSlotActive = await this.page.evaluate((el: any) => el.classList.contains('active'), slotBtn).catch(() => false);
        if (!isSlotActive) {
          console.log(`[Workflow] Switching to Slot ${currentSlot}...`);
          await humanizedClick(this.page, slotBtn);
          await logNormalDelay(600, 0.15);
          await this.page.waitForFunction((s: number) => {
            const btn = document.querySelector(`.btn-search-switch.slot${s}, [data-slot="${s}"].btn-search-switch`);
            const ajaxIdle = (window as any).$ ? (window as any).$.active === 0 : true;
            return btn?.classList.contains('active') && ajaxIdle;
          }, { timeout: 3500 }, currentSlot).catch(() => null);
          await logNormalDelay(300, 0.1);
        }
      }

      // Check full/ended raid popup
      await this.dismissFullOrEndedRaidPopup();

      // 2. Scan cards in #prt-search-list using universal catalog-driven filterSpec
      const rawCandidates: RaidCandidate[] = await this.page.evaluate((spec: RaidCardFilterSpec) => {
        const cards = Array.from(document.querySelectorAll('#prt-search-list .btn-multi-raid.lis-raid.search, #prt-search-list .btn-multi-raid, .lis-raid.search'));

        return cards.map((c, i) => {
          const el = c as HTMLElement;
          if (el.offsetParent === null) return null;

          const titleEl = el.querySelector('.prt-raid-name, .txt-raid-name, .name, [class*="raid-name"]') as HTMLElement;
          const title = ((titleEl ? titleEl.innerText : el.innerText) || '').toLowerCase().trim();
          const imgEl = el.querySelector('img') as HTMLImageElement;
          const imgSrc = (imgEl?.src || '').trim();

          // Universal cross-slot contamination verification across all raids in SEARCH_RAID_CATALOG
          if (spec && (spec.targetQuestId || (spec.positiveTokens && spec.positiveTokens.length > 0))) {
            if (spec.targetQuestId && imgSrc.includes(spec.targetQuestId)) {
              // Exact questId match in thumbnail URL
            } else if (imgSrc && spec.foreignQuestIds.some((fid: string) => imgSrc.includes(fid))) {
              return null;
            } else if (title) {
              const matchedForeign = spec.foreignTokens.filter((ft: string) => title.includes(ft));
              if (matchedForeign.length > 0) {
                const maxForeignLen = Math.max(...matchedForeign.map((ft: string) => ft.length));
                const hasMoreSpecificPositive = spec.positiveTokens.some(
                  (pt: string) => title.includes(pt) && pt.length > maxForeignLen
                );
                if (!hasMoreSpecificPositive) {
                  return null;
                }
              }
            }
          }

          const gauge = el.querySelector('.prt-raid-gauge-inner') as HTMLElement;
          const hpWidth = gauge?.style?.width || '0%';
          const hpPct = parseFloat(hpWidth) || 0;

          const playerEl = el.querySelector('.prt-flees-in') as HTMLElement;
          const playerText = playerEl ? (playerEl.innerText || '') : '';
          const match = playerText.match(/(\d+)\s*\/\s*(\d+)/);
          const players = match ? parseInt(match[1], 10) : 0;
          const maxPlayers = match ? parseInt(match[2], 10) : 30;

          const raidId = el.getAttribute('data-raid-id') || el.dataset?.raidId || '';
          const rect = el.getBoundingClientRect();

          return {
            index: i,
            raidId,
            hpPct,
            players,
            maxPlayers,
            x: rect.left + rect.width / 2,
            y: rect.top + rect.height / 2
          };
        }).filter(Boolean) as any[];
      }, cardFilterSpec).catch(() => []);

      // Prune dead raid IDs older than 2 minutes
      const now = Date.now();
      for (const [id, ts] of this.ctx.state.deadRaidIds.entries()) {
        if (now - ts > 120000) this.ctx.state.deadRaidIds.delete(id);
      }

      // Enrich scanned candidates with real-time multi-scan velocity & stalled-room telemetry
      const enrichedCandidates = RaidVelocityTracker.recordBatch(rawCandidates, now);

      const isOtk = this.ctx.template.evaluatorStrategy === 'otk_burst' || this.ctx.template.evaluatorStrategy === 'leech';
      const isFarm = this.ctx.template.evaluatorStrategy === 'farm';
      const hasCustomHp = this.ctx.template.minHpPct !== undefined || this.ctx.template.maxHpPct !== undefined;
      const strategy: RaidEvaluatorStrategy = this.ctx.template.evaluatorStrategy
        || (isFarm ? 'farm' : (hasCustomHp && (this.ctx.template.maxHpPct ?? 100) <= 50 ? 'leech' : 'honor'));

      // If in farm mode or after initial search passes, enable adaptive degradation to pick best active raid
      const enableAdaptive = isFarm || this.ctx.template.adaptive === true || (this.ctx.template.adaptive !== false && Date.now() - t0 > 8000);

      const evalOptions: RaidEvaluationOptions = {
        strategy,
        minScore: this.ctx.template.minRaidScore ?? (isFarm ? RaidEvaluator.DEFAULT_FARM_MIN_SCORE : (hasCustomHp ? 0 : RaidEvaluator.DEFAULT_MIN_SCORE)),
        minHpPct: this.ctx.template.minHpPct ?? (isFarm ? 1 : (isOtk ? 1 : RaidEvaluator.DEFAULT_MIN_HP)),
        maxHpPct: this.ctx.template.maxHpPct ?? (isFarm ? RaidEvaluator.DEFAULT_FARM_MAX_HP : (isOtk ? RaidEvaluator.DEFAULT_OTK_MAX_HP : undefined)),
        minPlayers: this.ctx.template.minPlayers ?? (isFarm ? RaidEvaluator.DEFAULT_FARM_MIN_PLAYERS : (isOtk ? RaidEvaluator.DEFAULT_OTK_MIN_PLAYERS : 1)),
        maxPlayers: this.ctx.template.maxPlayers ?? (isFarm ? 29 : (isOtk ? 29 : RaidEvaluator.DEFAULT_MAX_PLAYERS)),
        deadRaidIds: this.ctx.state.deadRaidIds,
        useCache: true,
        adaptive: enableAdaptive
      };

      const selection = RaidEvaluator.selectBestCandidate(enrichedCandidates, evalOptions);
      const candidate = selection.best;

      if (candidate) {
        this.ctx.state.consecutiveEmptyRaidSearches = 0;
        this.ctx.state.currentRaidId = candidate.raidId || 'pending';
        this.ctx.sentinel?.setSessionContext?.({
          raidId: candidate.raidId,
          hpPct: candidate.hpPct,
          players: `${candidate.players}/${candidate.maxPlayers || 30}`
        });

        const adaptiveTag = candidate.reason?.includes('Adaptively') ? ' [ADAPTIVE SELECTION]' : '';
        const velocityTag = candidate.velocity && candidate.velocity.observations >= 2 && candidate.velocity.hpBurnPerSec > 0
          ? `, Burn: ${candidate.velocity.hpBurnPerSec}%/s`
          : '';
        console.log(`[Workflow] Selected Slot ${currentSlot} raid (ID: ${candidate.raidId || 'pending'}, Score: ${candidate.score} pt [Grade ${candidate.grade}], HP: ${candidate.hpPct}%, Players: ${candidate.players}/${candidate.maxPlayers || 30}${velocityTag})${adaptiveTag}. Joining...`);

        const cardElements = await this.page.$$('#prt-search-list .btn-multi-raid.lis-raid.search, #prt-search-list .btn-multi-raid, .lis-raid.search');
        const targetCard = cardElements[candidate.index];
        if (targetCard) {
          await humanizedClick(this.page, targetCard);
        } else if (candidate.x && candidate.y) {
          await this.page.touchscreen.tap(candidate.x, candidate.y).catch(() => null);
        }

        // Await transition: either #quest/supporter_raid mounts OR a popup modal appears
        const transitionState = await this.waitForSupporterOrModal(10000);

        if (transitionState === 'FULL_OR_ENDED') {
          console.warn(`[Workflow] Raid ${candidate.raidId || ''} was already full or ended. Blacklisting and continuing search...`);
          if (candidate.raidId) {
            this.ctx.state.deadRaidIds.set(candidate.raidId, Date.now());
          }
          await this.dismissFullOrEndedRaidPopup();
          const refreshBtn = await this.page.$('.btn-search-refresh, .btn-post-key, .btn-refresh-list');
          if (refreshBtn) {
            await humanizedClick(this.page, refreshBtn);
            await logNormalDelay(600, 0.12);
          }
          if (Date.now() - t0 < maxSearchMs) {
            continue;
          }
          this.ctx.state.lastStartFailureWasRaidWait = true;
          return false;
        }

        if (transitionState === 'ACTIVE_RAID_LIMIT_3') {
          console.warn('[Workflow] ⚠️ Active raid limit reached (3 simultaneous battles in progress).');
          this.ctx.state.lastStartFailureWasRaidLimit = true;
          const resolved = await this.deps.milestoneSweeper.resolveLingeringRaidLimit(logPath, currentRuns);
          if (resolved && Date.now() - t0 < maxSearchMs && !this.ctx.state.stopRequested) {
            console.log('[Workflow] Returning directly to raid search after resolving lingering raids...');
            continue;
          }
          return false;
        }

        if (transitionState === 'PENDING_LIMIT') {
          console.warn('[Workflow] Pending battle limit reached. Clearing all unclaimed battles...');
          this.ctx.state.lastStartFailureWasMaintenance = true;
          await this.deps.milestoneSweeper.claimPendingBattles(logPath, currentRuns, 'https://game.granbluefantasy.jp/#quest/assist');
          if (Date.now() - t0 < maxSearchMs && !this.ctx.state.stopRequested) {
            console.log('[Workflow] Returning directly to raid search after clearing pending battles...');
            continue;
          }
          return false;
        }

        if (transitionState === 'DIRECT_COMBAT') {
          return await this.deps.combatResolution.waitForBattleToMount(12000);
        }

        if (transitionState === 'TIMEOUT') {
          console.warn('[Workflow] Supporter screen navigation timed out.');
          this.ctx.state.lastStartFailureWasRaidWait = true;
          return false;
        }

        raidClicked = true;
        break;
      } else {
        if (selection.nonViableCandidates.length > 0) {
          const top = selection.nonViableCandidates[0];
          console.log(`[Workflow] Slot ${currentSlot}: ${rawCandidates.length} raid(s) scanned, none meet viability score (Top: ${top.score || 0} pt [Grade ${top.grade || 'F'}, HP ${top.hpPct}%, ${top.players}/${top.maxPlayers} players] - ${top.reason}). Skipping...`);
        }

        // If all slots checked in this pass, click search refresh if available (aligned with GBF's 500ms refresh cooldown)
        if (slotCycleIndex % slotList.length === 0) {
          const refreshBtn = await this.page.$('.btn-search-refresh, .btn-post-key, .btn-refresh-list');
          if (refreshBtn) {
            await humanizedClick(this.page, refreshBtn);
            await logNormalDelay(650, 0.12);
          } else {
            await new Promise(r => setTimeout(r, 650));
          }
        } else {
          await logNormalDelay(350, 0.1);
        }
      }
    }

    if (!raidClicked) {
      this.ctx.state.consecutiveEmptyRaidSearches++;
      this.ctx.state.lastStartFailureWasRaidWait = true;

      const isFarm = this.ctx.template.evaluatorStrategy === 'farm';
      const waitSeconds = isFarm
        ? (this.ctx.state.consecutiveEmptyRaidSearches === 1 ? 15 : 30)
        : (this.ctx.state.consecutiveEmptyRaidSearches === 1
            ? 60
            : this.ctx.state.consecutiveEmptyRaidSearches === 2
              ? 180
              : 300);

      console.log(`\n========================================================================`);
      console.log(`  ⏳ PATIENCE STANDBY MODE (Round #${this.ctx.state.consecutiveEmptyRaidSearches})`);
      console.log(`  No eligible raids found across slot(s) [${slotList.join(', ')}]`);
      console.log(`  Standby duration: ${waitSeconds}s (${Math.round(waitSeconds / 60)} min)`);
      console.log(`  Checking periodically every ${isFarm ? '5 seconds' : '5 minutes'} (will resume immediately if raids appear)`);
      console.log(`========================================================================\n`);

      const tStandbyStart = Date.now();
      const waitMs = waitSeconds * 1000;
      let lastCheckSec = 0;
      const checkIntervalSec = isFarm ? 5 : 20;

      while (Date.now() - tStandbyStart < waitMs && !this.ctx.state.stopRequested) {
        const elapsedSec = Math.floor((Date.now() - tStandbyStart) / 1000);
        const remainingSec = Math.max(0, waitSeconds - elapsedSec);

        // Update Discord Rich Presence
        discordPresence.updateStatus({
          raidName: this.ctx.template.name,
          goldBars: this.ctx.state.totalGoldBarsAccumulated,
          blueChests: this.ctx.state.totalBlueChestsAccumulated,
          status: `Standby (${remainingSec}s)`
        }, true);

        // Check for early raid arrival or pending battle completion periodically
        if (elapsedSec > 0 && elapsedSec % checkIntervalSec === 0 && elapsedSec !== lastCheckSec) {
          lastCheckSec = elapsedSec;
          console.log(`[Patience Standby] Standby active (${remainingSec}s remaining). Checking finder...`);
          const refreshBtn = await this.page.$('.btn-search-refresh, .btn-post-key, .btn-refresh-list');
          if (refreshBtn) {
            await humanizedClick(this.page, refreshBtn);
            await logNormalDelay(600, 0.1);
          }

          const hasCards = await this.page.evaluate((spec: RaidCardFilterSpec) => {
            const cards = document.querySelectorAll('#prt-search-list .btn-multi-raid.lis-raid.search, #prt-search-list .btn-multi-raid, .lis-raid.search');
            return Array.from(cards).some(c => {
              const el = c as HTMLElement;
              if (el.offsetParent === null) return false;
              const imgEl = el.querySelector('img') as HTMLImageElement;
              const imgSrc = (imgEl?.src || '').trim();
              if (spec && spec.targetQuestId && imgSrc) {
                return imgSrc.includes(spec.targetQuestId);
              }
              return true;
            });
          }, cardFilterSpec).catch(() => false);

          if (hasCards) {
            console.log('[Patience Standby] 🌟 Fresh raids detected! Ending standby early and entering search...');
            break;
          }

          // Check if lingering raids cleared
          const lingering = await this.deps.milestoneSweeper.getLingeringJoinedRaidCount();
          if (lingering === 0) {
            const hasPending = await this.page.evaluate(() => {
              const badge = document.querySelector('.btn-unclaimed .prt-badge, .btn-unclaimed .ico-badge, .tab-unclaimed .ico-badge, [data-href*="unclaimed"] .ico-badge');
              return badge !== null && (badge as HTMLElement).offsetParent !== null;
            }).catch(() => false);
            if (hasPending) {
              console.log('[Patience Standby] Unclaimed battle results detected during standby. Claiming...');
              await this.deps.milestoneSweeper.claimPendingBattles(logPath, currentRuns, 'https://game.granbluefantasy.jp/#quest/assist');
            }
          }
        }

        await new Promise(r => setTimeout(r, 2000));
      }

      return false;
    }

    // 2. Select Supporter Summon by priority
    const suppSelected = await this.selectSupporterCard(this.ctx.template.supporterPriority || ['Hades', 'Bahamut', 'Zeus', 'Lucifer', 'Kaguya']);
    if (!suppSelected) {
      console.warn('[Workflow] Could not select supporter summon.');
      return false;
    }

    // 3. Confirm Party & Start Quest (handling Soul Berry EP replenishment if needed)
    return await this.confirmPartyAndStartRaid(autoReplenishEp, logPath, currentRuns);
  }

  // Bagian ini mengatur pemantauan layar supporter serta deteksi modal penuh, limit 3 raid, atau pending.
  /**
   * Waits for supporter screen to mount or detects blocking modal.
   */
  public async waitForSupporterOrModal(
    timeoutMs = 10000
  ): Promise<'SUPPORTER_READY' | 'FULL_OR_ENDED' | 'PENDING_LIMIT' | 'ACTIVE_RAID_LIMIT_3' | 'DIRECT_COMBAT' | 'TIMEOUT'> {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
      if (this.ctx.state.stopRequested) return 'TIMEOUT';

      const state = await this.page.evaluate(() => {
        const hash = window.location.hash;

        // 1. Direct combat hash
        if (/^#(raid(_multi|_semi)?|battle)\/\d+/.test(hash)) {
          return 'DIRECT_COMBAT';
        }

        // 2. Check for popups/modals (strictly inspect genuinely visible popups)
        const modal = document.querySelector('.pop-usual.pop-show, .pop-show, .pop-usual, .prt-popup-body') as HTMLElement;
        const isModalVisible = modal && modal.offsetParent !== null && (typeof window === 'undefined' || typeof window.getComputedStyle !== 'function' || (() => {
          const style = window.getComputedStyle(modal);
          return style && style.display !== 'none' && style.visibility !== 'hidden' && parseFloat(style.opacity || '1') > 0;
        })());

        if (isModalVisible && modal) {
          const rawText = modal.innerText || modal.textContent || '';
          const lowerText = rawText.toLowerCase();

          // A. Full or Ended Raid
          const isFullOrEnded = (
            lowerText.includes('already full') ||
            lowerText.includes('already ended') ||
            lowerText.includes('battle has ended') ||
            lowerText.includes('maximum number of participants') ||
            lowerText.includes('capacity') ||
            rawText.includes('定員に達している') ||
            rawText.includes('定員') ||
            rawText.includes('参戦人数') ||
            rawText.includes('参加人数') ||
            rawText.includes('終了') ||
            rawText.includes('解散') ||
            rawText.includes('すでに終了') ||
            rawText.includes('既に終了') ||
            rawText.includes('すでにバトルが終了')
          );
          if (isFullOrEnded) {
            const ok = modal.querySelector('.btn-usual-ok, .btn-usual-close, .btn-close') as HTMLElement;
            if (ok) {
              const $ = (window as any).$ || (window as any).Zepto;
              if ($) $(ok).trigger('tap');
              ok.click();
            }
            return 'FULL_OR_ENDED';
          }

          // B. Already Joined this battle
          const isAlreadyJoined = (
            lowerText.includes('already participating') ||
            rawText.includes('既に参戦中') ||
            rawText.includes('すでに参戦中')
          );
          if (isAlreadyJoined) {
            const ok = modal.querySelector('.btn-usual-ok, .btn-usual-close, .btn-close') as HTMLElement;
            if (ok) {
              const $ = (window as any).$ || (window as any).Zepto;
              if ($) $(ok).trigger('tap');
              ok.click();
            }
            return 'FULL_OR_ENDED';
          }

          // C. True 3-Raid Limit (strict multi-phrase matching)
          const isThreeRaidLimit = (
            lowerText.includes('three raid') ||
            lowerText.includes('up to three') ||
            lowerText.includes('provide backup in up to') ||
            lowerText.includes('only provide backup') ||
            lowerText.includes('3 battles') ||
            lowerText.includes('3 raid') ||
            lowerText.includes('participating in 3') ||
            lowerText.includes('more than 3') ||
            lowerText.includes('up to 3') ||
            rawText.includes('3件まで') ||
            rawText.includes('同時に参戦できる') ||
            (rawText.includes('3件') && (rawText.includes('マルチバトル') || rawText.includes('救援')))
          );
          if (isThreeRaidLimit) {
            const ok = modal.querySelector('.btn-usual-ok, .btn-usual-close') as HTMLElement;
            if (ok) {
              const $ = (window as any).$ || (window as any).Zepto;
              if ($) $(ok).trigger('tap');
              ok.click();
            }
            return 'ACTIVE_RAID_LIMIT_3';
          }

          // D. Unclaimed / Pending Battles Limit (5+ battles)
          const isPending = (
            lowerText.includes('pending') ||
            lowerText.includes('unclaimed') ||
            rawText.includes('未確認') ||
            lowerText.includes('five or more') ||
            rawText.includes('5件')
          );
          if (isPending) {
            const ok = modal.querySelector('.btn-usual-ok, .btn-usual-close') as HTMLElement;
            if (ok) {
              const $ = (window as any).$ || (window as any).Zepto;
              if ($) $(ok).trigger('tap');
              ok.click();
            }
            return 'PENDING_LIMIT';
          }
        }

        // 3. Supporter raid screen with cards mounted
        if (hash.includes('supporter_raid') || hash.includes('supporter')) {
          const suppCards = document.querySelectorAll('.btn-supporter, .lis-supporter, .prt-supporter-attribute .lis-supporter, .prt-supporter-detail');
          const hasVisibleCards = Array.from(suppCards).some(c => (c as HTMLElement).offsetParent !== null);
          if (hasVisibleCards) {
            return 'SUPPORTER_READY';
          }
        }

        return null;
      }).catch(() => null);

      if (state) return state as any;
      await new Promise(r => setTimeout(r, 150));
    }
    return 'TIMEOUT';
  }

  // Bagian ini mengatur pemindaian kartu supporter prioritas, konfirmasi party, dan pengisian AP/EP.
  /**
   * Scans and selects supporter summon card on #quest/supporter_raid by priority.
   */
  public async selectSupporterCard(priorities: string[]): Promise<boolean> {
    const elementName = (this.ctx.template.element || '').trim().toLowerCase();
    const cardSelected = await this.page.evaluate((priors: string[], elem: string) => {
      const elemMap: Record<string, string> = {
        fire: '1',
        water: '2',
        earth: '3',
        wind: '4',
        light: '5',
        dark: '6'
      };
      const attrType = elemMap[elem];
      if (attrType) {
        const attrTab = document.querySelector(`.btn-type[data-type="${attrType}"], .icon-supporter-type-${attrType}`) as HTMLElement;
        if (attrTab && !attrTab.classList.contains('selected')) {
          const $ = (window as any).$ || (window as any).Zepto;
          if ($) $(attrTab).trigger('tap');
          attrTab.click();
        }
      }

      const cards = Array.from(document.querySelectorAll(
        '.btn-supporter, .lis-supporter, .prt-supporter-attribute .lis-supporter, .prt-supporter-detail'
      )) as HTMLElement[];

      const visibleCards = cards.filter(c => c.offsetParent !== null && c.getBoundingClientRect().height > 0);
      if (visibleCards.length === 0) return false;

      // 1. Match priorities
      for (const p of priors) {
        const match = visibleCards.find(c => (c.innerText || c.textContent || '').toLowerCase().includes(p.toLowerCase()));
        if (match) {
          const $ = (window as any).$ || (window as any).Zepto;
          if ($) $(match).trigger('tap');
          match.click();
          return true;
        }
      }

      // 2. Fallback to first available supporter
      const first = visibleCards[0];
      const $ = (window as any).$ || (window as any).Zepto;
      if ($) $(first).trigger('tap');
      first.click();
      return true;
    }, priorities, elementName).catch(() => false);

    if (cardSelected) {
      await logNormalDelay(400, 0.12);
      return true;
    }
    return false;
  }

  /**
   * Confirms party and clicks Quest Start OK button, handling Soul Berry EP replenishment if needed.
   */
  public async confirmPartyAndStartRaid(
    autoReplenishEp: boolean,
    logPath = this.ctx.state.currentLogPath,
    currentRuns = this.ctx.state.totalCompletedRuns
  ): Promise<boolean> {
    const start = Date.now();
    while (Date.now() - start < 10000) {
      if (this.ctx.state.stopRequested) return false;

      // Check if pending battle popup modal appeared during party confirmation
      if (await this.deps.milestoneSweeper.detectAndHandlePendingBattleModal(logPath, currentRuns)) {
        this.ctx.state.lastStartFailureWasMaintenance = true;
        return false;
      }

      // 1. Check if direct combat already mounted
      const hash = await this.page.evaluate(() => window.location.hash).catch(() => '');
      if (/^#(raid(_multi|_semi)?|battle)\/\d+/.test(hash)) {
        return await this.deps.combatResolution.waitForBattleToMount(12000);
      }

      // 2. Handle EP replenishment (Soul Berry) if modal appears
      const berryModal = await this.page.evaluate((replenish: boolean) => {
        const berryBtn = document.querySelector('.btn-use-item.btn-usual-use, .btn-usual-ok.se-use') as HTMLElement;
        if (berryBtn && berryBtn.offsetParent !== null) {
          if (!replenish) return 'EP_DENIED';
          berryBtn.click();
          return 'BERRY_CLICKED';
        }
        return null;
      }, autoReplenishEp).catch(() => null);

      if (berryModal === 'EP_DENIED') {
        console.warn('[Workflow] EP depleted and autoReplenishEp is disabled.');
        return false;
      }
      if (berryModal === 'BERRY_CLICKED') {
        await logNormalDelay(350, 0.1);
        // Confirm Soul Berry usage in confirmation popup
        const confirmBerry = await this.page.waitForSelector('.pop-usual .btn-usual-ok', { visible: true, timeout: 3000 }).catch(() => null);
        if (confirmBerry) {
          await humanizedClick(this.page, confirmBerry);
          await logNormalDelay(400, 0.1);
        }
        continue;
      }

      // 3. Click Quest Start OK button (.btn-usual-ok.se-quest-start)
      const startBtn = await this.page.waitForSelector(
        '.btn-usual-ok.se-quest-start, .se-quest-start, .btn-usual-ok.btn-settle',
        { visible: true, timeout: 1500 }
      ).catch(() => null);

      if (startBtn) {
        await humanizedClick(this.page, startBtn);
        await startBtn.evaluate((el: any) => {
          const $ = (window as any).$ || (window as any).Zepto;
          if ($) $(el).trigger('tap');
          el.click();
        }).catch(() => null);

        const mounted = await this.deps.combatResolution.waitForBattleToMount(12000);
        if (mounted) return true;
        if (await this.deps.milestoneSweeper.detectAndHandlePendingBattleModal(logPath, currentRuns)) {
          this.ctx.state.lastStartFailureWasMaintenance = true;
          return false;
        }
        return false;
      }

      // Check full/ended raid modal
      if (await this.dismissFullOrEndedRaidPopup()) {
        console.warn('[Workflow] Raid was full or ended during party confirmation.');
        this.ctx.state.lastStartFailureWasMaintenance = true;
        return false;
      }

      await new Promise(r => setTimeout(r, 200));
    }

    return false;
  }

  /**
   * Closes the "Raid was full or already ended" pop-usual dialog.
   */
  public async dismissFullOrEndedRaidPopup(): Promise<boolean> {
    return await this.deps.screenDiagnostic.dismissFullOrEndedRaidPopup();
  }

  /**
   * Intelligently waits for at least one active raid slot to free up when the 3-raid limit is hit.
   */
  public async waitForActiveRaidSlot(maxWaitSec = 90): Promise<boolean> {
    return await this.deps.milestoneSweeper.performPassiveWaitCycle(
      this.ctx.template.logPath || 'logs/workflow.md',
      0
    );
  }
}
