// src/engines/universal/quest-navigation.service.ts
// Peta file:
// - parseSupporterPriority, chooseBestSupporter, decodeDeckPriority, verifyActiveDeckSlide: seleksi supporter & verifikasi deck
// - selectSupporterAndStartQuest: alur utama memilih supporter dan memulai quest solo/event/replicard + AP recovery
// - joinAssistRaidAndStartQuest: pencarian dan join multi-raid backup dari #quest/assist (termasuk filter host kabur & timer)
// - waitForSupporterOrModal: menunggu layar supporter sekaligus mendeteksi popup penuh, limit 3 raid, atau pending
// - selectSupporterCard & confirmPartyAndStartRaid: memilih kartu supporter prioritas, verifikasi deck, dan konfirmasi party/EP
import { Page } from 'puppeteer-core';
import { UniversalContext, isQuietTelemetryContext } from './types.js';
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

export interface SupporterCardInfo {
  index: number;
  text: string;
  level: number;
}

export interface ParsedSupporterPriority {
  raw: string;
  nameKey: string;
  minLevel: number;
  attr?: string;
  terms: string[];
}

export interface SupporterPickResult {
  attr: string;
  index: number;
  label: string;
  level: number;
  matchedPriority?: string;
  isFallback: boolean;
}

const ELEMENT_TO_SUPPORTER_ATTR: Record<string, string> = {
  misc: '0',
  free: '0',
  fire: '1',
  water: '2',
  earth: '3',
  wind: '4',
  light: '5',
  dark: '6'
};

const SUPPORTER_SUMMON_ATTR_MAP: Record<string, string> = {
  kaguya: '0',
  huanglong: '0',
  qilin: '0',
  nobiyo: '0',
  agni: '1',
  colossus: '1',
  shiva: '1',
  varuna: '2',
  leviathan: '2',
  titan: '3',
  yggdrasil: '3',
  zephyrus: '4',
  tiamat: '4',
  zeus: '5',
  luminiera: '5',
  lucifer: '5',
  'grand order': '5',
  hades: '6',
  celeste: '6',
  bahamut: '6',
  beelzebub: '6',
  versusia: '1'
};

const SUPPORTER_SUMMON_ALIASES: Record<string, string[]> = {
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
  zephyrus: ['zephyrus', 'ゼピュロス'],
  huanglong: ['huanglong', '黄龍'],
  qilin: ['qilin', '黒麒麟'],
  'grand order': ['grand order', 'グランデ'],
  beelzebub: ['beelzebub', 'ベルゼバブ'],
  versusia: ['versusia', 'ヴェルサシア']
};

/**
 * Extracts summon level from supporter card text without confusing player Rank with summon level.
 */
export function extractSupporterLevel(text: string): number {
  const src = text || '';
  const explicitLv = src.match(/(?:lvl?|lv|level)\.?\s*(\d{1,3})/i);
  if (explicitLv) {
    return parseInt(explicitLv[1], 10);
  }
  const stripped = src
    .replace(/\brank\s*\d+\b/gi, ' ')
    .replace(/\+\d+/g, ' ');
  const fallback = stripped.match(/\b(2[0-5]\d|1\d\d)\b/);
  return fallback ? parseInt(fallback[1], 10) : 0;
}

/**
 * Parses a supporter priority string (e.g. "Lucifer 250", "Lucifer Lv230", "Zephyrus") into summon key, min level, attr tab, and EN/JP aliases.
 */
export function parseSupporterPriority(raw: string, defaultAttr?: string): ParsedSupporterPriority {
  const trimmed = (raw || '').trim();
  const normalizedDefaultAttr = defaultAttr ? (ELEMENT_TO_SUPPORTER_ATTR[defaultAttr.toLowerCase()] ?? defaultAttr) : undefined;
  const lvMatch = trimmed.match(/^(.*?)\s+(?:lv\.?|lvl\.?)?(\d{2,3})\+?$/i);
  const nameRaw = (lvMatch ? lvMatch[1] : trimmed).trim();
  const nameKey = nameRaw.toLowerCase();
  const minLevel = lvMatch ? parseInt(lvMatch[2], 10) : 0;
  const attr = SUPPORTER_SUMMON_ATTR_MAP[nameKey] ?? normalizedDefaultAttr;
  const terms = SUPPORTER_SUMMON_ALIASES[nameKey] || (nameKey ? [nameKey] : []);

  return {
    raw: trimmed,
    nameKey,
    minLevel,
    attr,
    terms
  };
}

function compactCardLabel(text: string): string {
  const clean = (text || '').replace(/\s+/g, ' ').trim();
  const summonMatch = clean.match(/(?:lvl?|lv|level)\.?\s*\d+\s*([^\d\n]{2,32})/i);
  if (summonMatch) {
    return summonMatch[1].trim() || clean.slice(0, 48);
  }
  return clean.slice(0, 48);
}

/**
 * Deterministically picks the best matching supporter card across element buckets, honoring minimum levels, strictSupporter, and Kaguya-safe fallbacks.
 */
export function chooseBestSupporter(
  priorities: string[],
  cardsByAttr: Record<string, SupporterCardInfo[]>,
  options: { defaultAttr?: string; strictSupporter?: boolean } = {}
): SupporterPickResult | null {
  const rawDefaultAttr = (options.defaultAttr || '').trim().toLowerCase();
  const defaultAttr = rawDefaultAttr ? (ELEMENT_TO_SUPPORTER_ATTR[rawDefaultAttr] ?? rawDefaultAttr) : undefined;

  for (const rawPriority of priorities) {
    const parsed = parseSupporterPriority(rawPriority, defaultAttr);
    if (parsed.terms.length === 0) continue;

    const targetAttr = parsed.attr ?? '';
    const buckets: Array<[string, SupporterCardInfo[]]> = targetAttr
      ? [[targetAttr, cardsByAttr[targetAttr] || []]]
      : Object.entries(cardsByAttr);

    const matches: Array<{ attr: string; card: SupporterCardInfo }> = [];
    for (const [attr, cards] of buckets) {
      for (const card of cards) {
        const lower = (card.text || '').toLowerCase();
        if (card.level >= parsed.minLevel && parsed.terms.some(t => lower.includes(t))) {
          matches.push({ attr, card });
        }
      }
    }

    if (matches.length > 0) {
      matches.sort((a, b) => b.card.level - a.card.level);
      const best = matches[0];
      return {
        attr: best.attr,
        index: best.card.index,
        label: compactCardLabel(best.card.text),
        level: best.card.level,
        matchedPriority: parsed.raw,
        isFallback: false
      };
    }
  }

  if (options.strictSupporter === true) {
    return null;
  }

  const fallbackBucket =
    defaultAttr && (cardsByAttr[defaultAttr]?.length || 0) > 0
      ? ([defaultAttr, cardsByAttr[defaultAttr]] as [string, SupporterCardInfo[]])
      : Object.entries(cardsByAttr).find(([, cards]) => cards.length > 0);

  if (!fallbackBucket || fallbackBucket[1].length === 0) {
    return null;
  }

  const [fallbackAttr, fallbackCards] = fallbackBucket;
  const kaguyaAllowed = priorities.some(p => /kaguya|カグヤ/i.test(p));
  const nonKaguya = fallbackCards.filter(c => !/kaguya|カグヤ/i.test(c.text || ''));
  const pool = (!kaguyaAllowed && nonKaguya.length > 0) ? nonKaguya : [...fallbackCards];
  pool.sort((a, b) => b.level - a.level);

  const chosen = pool[0];
  return {
    attr: fallbackAttr,
    index: chosen.index,
    label: compactCardLabel(chosen.text),
    level: chosen.level,
    isFallback: true
  };
}

export type DeckSetCode = 'setA' | 'setB' | 'extraA' | 'extraB';

export interface DecodedDeckPriority {
  priority: number;
  dataSet: DeckSetCode;
  groupPriority: number;
  slotNumber: number;
  slideIndex: number;
}

export interface ActiveDeckSlideInfo {
  setSel: string | null;
  grpSel: string | null;
  deckId: string | null;
  index: number | null;
  deckName: string;
  leaderAttribute: string | null;
  leaderAlt: string | null;
  summonAlt: string | null;
  weaponAlt: string | null;
  npcs: string[];
}

export interface DeckVerificationResult {
  ok: boolean;
  mismatches: string[];
  summary: string;
}

/**
 * Decodes a GBF deck priority integer (11..286) into Set, Group priority (1..28), and slot (1..6 / 0-based slideIndex).
 */
export function decodeDeckPriority(priority: number): DecodedDeckPriority | null {
  if (!Number.isInteger(priority)) return null;
  const groupPriority = Math.floor(priority / 10);
  const slotNumber = priority % 10;
  if (groupPriority < 1 || groupPriority > 28 || slotNumber < 1 || slotNumber > 6) {
    return null;
  }

  let dataSet: DeckSetCode;
  if (groupPriority <= 7) dataSet = 'setA';
  else if (groupPriority <= 14) dataSet = 'setB';
  else if (groupPriority <= 21) dataSet = 'extraA';
  else dataSet = 'extraB';

  return {
    priority,
    dataSet,
    groupPriority,
    slotNumber,
    slideIndex: slotNumber - 1
  };
}

/**
 * Verifies the active party slide on #quest/supporter against expected deckPriority, element, and non-empty checks.
 */
export function verifyActiveDeckSlide(
  slide: ActiveDeckSlideInfo | null,
  expectations: { expectedDeckPriority?: number; expectedElement?: string; requireNonEmpty?: boolean } = {}
): DeckVerificationResult {
  if (!slide || !slide.deckId) {
    return {
      ok: false,
      mismatches: ['Active party deck slide not mounted on #quest/supporter'],
      summary: 'none'
    };
  }

  const mismatches: string[] = [];
  if (expectations.expectedDeckPriority !== undefined) {
    const decoded = decodeDeckPriority(expectations.expectedDeckPriority);
    if (!decoded) {
      mismatches.push(`Invalid expected deckPriority: ${expectations.expectedDeckPriority}`);
    } else {
      if (slide.deckId !== String(expectations.expectedDeckPriority)) {
        mismatches.push(`Deck ID mismatch: expected ${expectations.expectedDeckPriority}, got ${slide.deckId}`);
      }
      if (slide.grpSel && slide.grpSel !== String(decoded.groupPriority)) {
        mismatches.push(`Group mismatch: expected ${decoded.groupPriority}, got ${slide.grpSel}`);
      }
      if (slide.setSel && slide.setSel !== decoded.dataSet) {
        mismatches.push(`Set mismatch: expected ${decoded.dataSet}, got ${slide.setSel}`);
      }
    }
  }

  const elemRaw = (expectations.expectedElement || '').trim().toLowerCase();
  const expectedAttr = elemRaw ? ELEMENT_TO_SUPPORTER_ATTR[elemRaw] : undefined;
  if (expectedAttr && ['1', '2', '3', '4', '5', '6'].includes(expectedAttr)) {
    if (slide.leaderAttribute !== expectedAttr) {
      mismatches.push(
        `Element mismatch: expected ${expectations.expectedElement} (attr=${expectedAttr}), got attr=${slide.leaderAttribute ?? 'unknown'}`
      );
    }
  }

  const populatedNpcCount = (slide.npcs || []).filter(id => Boolean(id) && !id.startsWith('3999999999')).length;
  if (expectations.requireNonEmpty !== false) {
    if (populatedNpcCount === 0) {
      mismatches.push('Party has 0 equipped NPC allies');
    }
    if (slide.weaponAlt === 'base_empty_weapon_sub') {
      mismatches.push('Mainhand weapon slot is empty');
    }
  }

  const summary = `Deck ${slide.deckId} [${slide.setSel || '?'} | Group ${slide.grpSel || '?'} | "${slide.deckName}" | attr=${slide.leaderAttribute || '?'} | leader=${slide.leaderAlt || '?'} | summon=${slide.summonAlt || '?'} | mh=${slide.weaponAlt || '?'} | npcs=${populatedNpcCount}]`;
  return {
    ok: mismatches.length === 0,
    mismatches,
    summary
  };
}

export class QuestNavigationService {
  private finderSlotConfigurator: FinderSlotConfiguratorService;
  private lastActivatedDeckPriority?: number;
  private verifiedDeckScopes = new Set<string>();
  private lastSelectedAssistSlot?: number;

  constructor(
    private ctx: UniversalContext,
    private deps: QuestNavigationDependencies
  ) {
    this.finderSlotConfigurator = deps.finderSlotConfigurator || new FinderSlotConfiguratorService();
  }

  public get page(): Page {
    return this.ctx.page;
  }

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

    const quiet = isQuietTelemetryContext(this.ctx);

    if (initHash.includes('result')) {
      if (!quiet) {
        console.log(`[${this.ctx.accountId}] Lingering result screen detected (${initHash}). Settling rewards and proceeding...`);
      }
      await this.deps.combatResolution.handleConfirmResult();
      const targetHash = targetUrl.includes('#') ? '#' + targetUrl.split('#')[1] : targetUrl;
      await this.page.evaluate((h: string) => { window.location.hash = h; }, targetHash).catch(() => null);
      await logNormalDelay(600, 0.15);
    }

    const isCombatHash = /^#(raid(_multi|_semi)?|battle)\/\d+/.test(initHash) || initHash.includes('replicard/battle');
    if (!quiet) {
      console.log(`[${this.ctx.accountId}] [Nav] initHash="${initHash}", isCombat=${isCombatHash}`);
    }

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
        if (!quiet) {
          console.log(`[${this.ctx.accountId}] Concluded battle detected (${initHash}). Clearing dead combat state and navigating to quest start...`);
        }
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

        if (!quiet) {
          console.log(`[${this.ctx.accountId}] [Nav] combatStatus: turn=${combatStatus.turn}, wave=${combatStatus.wave}, isDead=${combatStatus.isDead}, hasAliveBoss=${combatStatus.hasAliveBoss}`, JSON.stringify((combatStatus as any).debug));
        }

        if (combatStatus.isDead) {
          if (!quiet) {
            console.log(`[${this.ctx.accountId}] Enemy already defeated in battle (${initHash}). Concluding result...`);
          }
          await this.deps.combatResolution.handleConfirmResult();
          const targetHash = targetUrl.includes('#') ? '#' + targetUrl.split('#')[1] : targetUrl;
          await this.page.evaluate((h: string) => { window.location.hash = h; }, targetHash).catch(() => null);
          await logNormalDelay(600, 0.15);
        } else if ((combatStatus.turn === 0 || combatStatus.turn === 1) && combatStatus.wave === 1 && combatStatus.hasAliveBoss) {
          if (!quiet) {
            console.log(`[${this.ctx.accountId}] Fresh active combat detected at Turn ${combatStatus.turn} Wave 1 (${initHash}). Starting combat pipeline directly...`);
          }
          return true;
        } else {
          if (!quiet) {
            console.log(`[${this.ctx.accountId}] Lingering in-progress battle detected (${initHash} | Turn ${combatStatus.turn}). Auto-finishing to clear state for fresh workflow runs...`);
          }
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
        if (!quiet) {
          console.log(`[${this.ctx.accountId}] Event hub view detected while targeting supporter selection. Reloading to mount supporter cards...`);
        }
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
        if (!quiet) {
          console.log(`[${this.ctx.accountId}] [Resume] Suspended quest in progress modal detected (.popRestartQuest). Resuming battle...`);
        }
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
          if (!quiet) {
            console.log(`[${this.ctx.accountId}] [Resume] Resumed battle is already concluded. Settling results...`);
          }
          await this.deps.combatResolution.handleConfirmResult();
          continue;
        }

        if (combatStatus.turn === 0 || combatStatus.turn === 1) {
          if (!quiet) {
            console.log(`[${this.ctx.accountId}] [Resume] Resumed battle is at Turn ${combatStatus.turn}. Starting combat pipeline directly.`);
          }
          return true;
        }

        if (!quiet) {
          console.log(`[${this.ctx.accountId}] [Resume] Resumed battle is on Turn ${combatStatus.turn}. Resolving lingering battle to start fresh...`);
        }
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
      const hasDeckStartBtn = await this.page.evaluate(() => {
        const ok = document.querySelector('.btn-usual-ok.se-quest-start, .se-quest-start, .btn-usual-ok.btn-settle, .pop-deck .btn-usual-ok, .prt-deck .btn-usual-ok') as HTMLElement | null;
        return Boolean(ok && ok.offsetParent !== null);
      }).catch(() => false);

      let autoOk = false;
      let deckVerifiedNow = false;
      if (hasDeckStartBtn) {
        if (this.requiresDeckVerification()) {
          const deckOk = await this.ensureTargetDeckSelectedAndVerified();
          if (!deckOk) return false;
          deckVerifiedNow = true;
        }
        autoOk = await this.page.evaluate(() => {
          const ok = document.querySelector('.btn-usual-ok.se-quest-start, .se-quest-start, .btn-usual-ok.btn-settle, .pop-deck .btn-usual-ok, .prt-deck .btn-usual-ok') as HTMLElement | null;
          if (ok && ok.offsetParent !== null) {
            const $ = (window as any).$ || (window as any).Zepto;
            if ($) $(ok).trigger('tap');
            else ok.click();
            return true;
          }
          return false;
        }).catch(() => false);
      }

      if (autoOk) {
        if (isReplicard && autoReplenishAp && this.deps.handleAapRecoveryModal) {
          await this.deps.handleAapRecoveryModal(true);
        }
        const mounted = await this.deps.combatResolution.waitForBattleToMount(12000);
        if (mounted) {
          if (deckVerifiedNow) this.markCurrentDeckVerified();
          return true;
        }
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
          let buttonToClick = okEl;
          let deckVerifiedNow = false;
          if (this.requiresDeckVerification()) {
            const deckOk = await this.ensureTargetDeckSelectedAndVerified();
            if (!deckOk) return false;
            deckVerifiedNow = true;
            const refreshedOk = await this.page.waitForSelector(
              '.pop-deck .btn-usual-ok, .prt-deck .btn-usual-ok, .btn-usual-ok.se-quest-start, .se-quest-start, .btn-usual-ok.btn-settle',
              { visible: true, timeout: 3000 }
            ).catch(() => null);
            if (!refreshedOk) return false;
            buttonToClick = refreshedOk;
          }
          await humanizedClick(this.page, buttonToClick);
          const mounted = await this.deps.combatResolution.waitForBattleToMount(12000);
          if (mounted) {
            if (deckVerifiedNow) this.markCurrentDeckVerified();
            return true;
          }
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

    // Activate dedicated Party Set Extra / deck priority if specified on the template
    const desiredDeck = this.ctx.template.deckPriority;
    if (desiredDeck !== undefined && this.lastActivatedDeckPriority !== desiredDeck) {
      const deckActivated = await this.page.evaluate(async (deckNum: number) => {
        const $ = (window as any).$;
        const g = (window as any).Game;
        const baseUri = g?.baseUri || 'https://game.granbluefantasy.jp/';
        if ($) {
          return await new Promise<boolean>(resolve => {
            $.ajax({
              type: 'POST',
              url: `${baseUri}party/update_last_used_deck?_=${Date.now()}`,
              dataType: 'json',
              contentType: 'application/json',
              processData: false,
              data: JSON.stringify({ special_token: null, deck_num: deckNum }),
              success: (data: any) => resolve(data?.result !== false && data?.success !== false),
              error: () => resolve(false)
            });
          });
        }
        const headers: Record<string, string> = {
          Accept: 'application/json, text/javascript, */*; q=0.01',
          'Content-Type': 'application/json',
          'X-Requested-With': 'XMLHttpRequest'
        };
        if (g?.version) headers['X-Version'] = String(g.version);
        const r = await fetch(`${baseUri}party/update_last_used_deck?_=${Date.now()}`, {
          method: 'POST',
          credentials: 'include',
          headers,
          body: JSON.stringify({ special_token: null, deck_num: deckNum })
        });
        return r.ok;
      }, desiredDeck).catch(() => false);

      if (deckActivated) {
        this.lastActivatedDeckPriority = desiredDeck;
        console.log(`[Workflow] 🛡️ Activated Deck Priority ${desiredDeck} via /party/update_last_used_deck.`);
      } else {
        console.warn(`[Workflow] ⚠️ Failed to activate Deck Priority ${desiredDeck}; continuing with currently active deck.`);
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
        let isSlotActive = await this.page.evaluate((el: any) => el.classList.contains('active'), slotBtn).catch(() => false);
        if (!isSlotActive) {
          // Wait for Finder post-navigation/post-refresh .disable cooldown (~800ms) to clear before tapping
          await this.page.waitForFunction((s: number) => {
            const btn = document.querySelector(`.btn-search-switch.slot${s}, [data-slot="${s}"].btn-search-switch`);
            if (!btn) return false;
            if (btn.classList.contains('active')) return true;
            const ajaxIdle = (window as any).$ ? (window as any).$.active === 0 : true;
            return !btn.classList.contains('disable') && !btn.classList.contains('disabled') && ajaxIdle;
          }, { timeout: 3000 }, currentSlot).catch(() => null);

          isSlotActive = await this.page.evaluate((el: any) => el.classList.contains('active'), slotBtn).catch(() => false);
          if (!isSlotActive) {
            console.log(`[Workflow] Switching to Slot ${currentSlot}...`);
            await humanizedClick(this.page, slotBtn);
            await logNormalDelay(450, 0.15);
            await this.page.waitForFunction((s: number) => {
              const btn = document.querySelector(`.btn-search-switch.slot${s}, [data-slot="${s}"].btn-search-switch`);
              const ajaxIdle = (window as any).$ ? (window as any).$.active === 0 : true;
              return btn?.classList.contains('active') && ajaxIdle;
            }, { timeout: 2200 }, currentSlot).catch(() => null);

            isSlotActive = await this.page.evaluate((el: any) => el.classList.contains('active'), slotBtn).catch(() => false);
            if (!isSlotActive) {
              await this.page.waitForFunction((s: number) => {
                const btn = document.querySelector(`.btn-search-switch.slot${s}, [data-slot="${s}"].btn-search-switch`);
                if (!btn) return false;
                const ajaxIdle = (window as any).$ ? (window as any).$.active === 0 : true;
                return (btn.classList.contains('active') || (!btn.classList.contains('disable') && !btn.classList.contains('disabled'))) && ajaxIdle;
              }, { timeout: 1500 }, currentSlot).catch(() => null);

              await this.page.evaluate((s: number) => {
                const btn = document.querySelector(`.btn-search-switch.slot${s}, [data-slot="${s}"].btn-search-switch`) as HTMLElement | null;
                if (btn && !btn.classList.contains('active')) {
                  const $ = (window as any).$ || (window as any).Zepto;
                  if ($) $(btn).trigger('tap');
                  else btn.click();
                }
              }, currentSlot).catch(() => null);

              await this.page.waitForFunction((s: number) => {
                const btn = document.querySelector(`.btn-search-switch.slot${s}, [data-slot="${s}"].btn-search-switch`);
                const ajaxIdle = (window as any).$ ? (window as any).$.active === 0 : true;
                return btn?.classList.contains('active') && ajaxIdle;
              }, { timeout: 2200 }, currentSlot).catch(() => null);

              isSlotActive = await this.page.evaluate((el: any) => el.classList.contains('active'), slotBtn).catch(() => false);
            }
          }

          if (!isSlotActive) {
            await new Promise(r => setTimeout(r, 350));
            continue;
          }
          await logNormalDelay(250, 0.1);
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

          const jobImg = el.querySelector('.img-job-icon') as HTMLImageElement | null;
          const jobAlt = (jobImg?.getAttribute('alt') || '').trim();
          const jobSrc = (jobImg?.src || '').trim();
          const hostAbandoned = jobAlt === '0' || (jobSrc !== '' && /\/job\/0(?:\.png)?(?:[?#]|$)/i.test(jobSrc));
          const ownerJobId = jobAlt || (jobSrc.match(/\/job\/(\d+)/i)?.[1] ?? '');
          const hostName = ((el.querySelector('.txt-request-name') as HTMLElement | null)?.innerText || '').trim();

          const remText = ((el.querySelector('.prt-remaining-time') as HTMLElement | null)?.innerText || '').trim();
          const hmsMatch = remText.match(/(\d+):(\d{2}):(\d{2})/);
          const msMatch = !hmsMatch ? remText.match(/(\d+):(\d{2})/) : null;
          const remainingTimeSec = hmsMatch
            ? Number(hmsMatch[1]) * 3600 + Number(hmsMatch[2]) * 60 + Number(hmsMatch[3])
            : (msMatch ? Number(msMatch[1]) * 60 + Number(msMatch[2]) : undefined);

          const raidId = el.getAttribute('data-raid-id') || el.dataset?.raidId || '';
          const rect = el.getBoundingClientRect();

          return {
            index: i,
            raidId,
            hpPct,
            players,
            maxPlayers,
            ownerJobId,
            hostAbandoned,
            hostName,
            remainingTimeSec,
            x: rect.left + rect.width / 2,
            y: rect.top + rect.height / 2
          };
        }).filter(Boolean) as any[];
      }, cardFilterSpec).catch(() => []);

      const skipHostAbandoned = this.ctx.template.skipHostAbandoned !== false;
      if (skipHostAbandoned) {
        const abandoned = rawCandidates.filter(c => c.hostAbandoned);
        if (abandoned.length > 0) {
          console.log(
            `[Workflow] 🚫 Skipped ${abandoned.length} host-abandoned raid(s) in Slot ${currentSlot} (owner_job_id=0: ${abandoned.map(a => a.raidId || a.hostName || 'unknown').join(', ')})`
          );
        }
      }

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
        adaptive: enableAdaptive,
        skipHostAbandoned,
        minRemainingSec: this.ctx.template.minRemainingSec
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

        this.lastSelectedAssistSlot = currentSlot;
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

        // If all slots checked in this pass, click search refresh if available (aligned with GBF's ~800ms refresh cooldown)
        if (slotCycleIndex % slotList.length === 0) {
          await this.page.waitForFunction(() => {
            const btn = document.querySelector('.btn-search-refresh, .btn-post-key, .btn-refresh-list');
            return !btn || (!btn.classList.contains('disable') && !btn.classList.contains('disabled'));
          }, { timeout: 1200 }).catch(() => null);

          const refreshBtn = await this.page.$(
            '.btn-search-refresh:not(.disable):not(.disabled), .btn-post-key:not(.disable), .btn-refresh-list:not(.disable)'
          );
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

          const hasCards = await this.page.evaluate(
            (spec: RaidCardFilterSpec, skipAbandoned: boolean, minRemSec: number) => {
              const cards = document.querySelectorAll('#prt-search-list .btn-multi-raid.lis-raid.search, #prt-search-list .btn-multi-raid, .lis-raid.search');
              return Array.from(cards).some(c => {
                const el = c as HTMLElement;
                if (el.offsetParent === null) return false;

                const jobImg = el.querySelector('.img-job-icon') as HTMLImageElement | null;
                const jobAlt = (jobImg?.getAttribute('alt') || '').trim();
                const jobSrc = (jobImg?.src || '').trim();
                const hostAbandoned = jobAlt === '0' || (jobSrc !== '' && /\/job\/0(?:\.png)?(?:[?#]|$)/i.test(jobSrc));
                if (skipAbandoned && hostAbandoned) return false;

                if (minRemSec > 0) {
                  const remText = ((el.querySelector('.prt-remaining-time') as HTMLElement | null)?.innerText || '').trim();
                  const hms = remText.match(/(\d+):(\d{2}):(\d{2})/);
                  const ms = !hms ? remText.match(/(\d+):(\d{2})/) : null;
                  const remSec = hms
                    ? Number(hms[1]) * 3600 + Number(hms[2]) * 60 + Number(hms[3])
                    : (ms ? Number(ms[1]) * 60 + Number(ms[2]) : undefined);
                  if (remSec !== undefined && remSec < minRemSec) return false;
                }

                const dataQuestId = (el.getAttribute('data-quest-id') || '').trim();
                const imgEl = el.querySelector('img') as HTMLImageElement;
                const imgSrc = (imgEl?.src || '').trim();
                if (spec && spec.targetQuestId) {
                  if (dataQuestId) return dataQuestId === spec.targetQuestId;
                  if (imgSrc) return imgSrc.includes(spec.targetQuestId);
                }
                return true;
              });
            },
            cardFilterSpec,
            this.ctx.template.skipHostAbandoned !== false,
            this.ctx.template.minRemainingSec ?? 0
          ).catch(() => false);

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

  /**
   * Scans and selects supporter summon card on #quest/supporter_raid by priority,
   * supporting cross-element tabs (e.g. Lucifer Lv250 on Light tab 5 for Wind decks),
   * level thresholds ("Lucifer 250"), and strict mode (no fallback picks).
   */
  public async selectSupporterCard(priorities: string[]): Promise<boolean> {
    const elementName = (this.ctx.template.element || '').trim().toLowerCase();
    const defaultAttr = ELEMENT_TO_SUPPORTER_ATTR[elementName];
    const strictSupporter = this.ctx.template.strictSupporter === true;

    const attrsSet = new Set<string>();
    for (const p of priorities) {
      const parsed = parseSupporterPriority(p, defaultAttr);
      if (parsed.attr) attrsSet.add(parsed.attr);
    }
    if (defaultAttr) attrsSet.add(defaultAttr);
    const attrsToScan = Array.from(attrsSet);

    const cardsByAttr = await this.page.evaluate((attrs: string[]) => {
      const extractLv = (text: string): number => {
        const src = text || '';
        const explicitLv = src.match(/(?:lvl?|lv|level)\.?\s*(\d{1,3})/i);
        if (explicitLv) return parseInt(explicitLv[1], 10);
        const stripped = src.replace(/\brank\s*\d+\b/gi, ' ').replace(/\+\d+/g, ' ');
        const fallback = stripped.match(/\b(2[0-5]\d|1\d\d)\b/);
        return fallback ? parseInt(fallback[1], 10) : 0;
      };

      const switchToAttr = (attr?: string) => {
        if (!attr || attr === 'current') return;
        const typeCls = attr === '0' ? '7' : attr;
        const tab = document.querySelector(
          `.btn-type[data-type="${attr}"], .btn-attribute[data-attribute="${attr}"], .icon-supporter-type-${typeCls}`
        ) as HTMLElement | null;
        if (tab && !tab.classList.contains('selected') && !tab.classList.contains('active')) {
          const $ = (window as any).$ || (window as any).Zepto;
          if ($) $(tab).trigger('tap');
          tab.click();
        }
      };

      const getVisibleCards = (): HTMLElement[] => {
        const selectedCards = Array.from(
          document.querySelectorAll('.prt-supporter-attribute.selected .lis-supporter')
        ) as HTMLElement[];
        const cards = selectedCards.length > 0
          ? selectedCards
          : (Array.from(
              document.querySelectorAll('.prt-supporter-attribute .lis-supporter, .btn-supporter, .lis-supporter, .prt-supporter-detail')
            ) as HTMLElement[]);
        return cards.filter(c => c.offsetParent !== null && c.getBoundingClientRect().height > 0);
      };

      const mapVisible = () =>
        getVisibleCards().map((el, index) => {
          const text = el.innerText || el.textContent || '';
          return { index, text, level: extractLv(text) };
        });

      const out: Record<string, Array<{ index: number; text: string; level: number }>> = {};
      if (attrs.length === 0) {
        out.current = mapVisible();
        return out;
      }

      for (const attr of attrs) {
        switchToAttr(attr);
        out[attr] = mapVisible();
      }
      return out;
    }, attrsToScan).catch(() => ({} as Record<string, SupporterCardInfo[]>));

    const effectiveDefaultAttr = defaultAttr ?? (cardsByAttr.current ? 'current' : undefined);
    const pick = chooseBestSupporter(priorities, cardsByAttr, {
      defaultAttr: effectiveDefaultAttr,
      strictSupporter
    });

    if (!pick) {
      console.warn(
        `[Supporter] ${strictSupporter ? `Strict mode: none of [${priorities.join(', ')}] matched available supporters; refusing fallback pick.` : 'No supporter cards available.'}`
      );
      return false;
    }

    const cardClicked = await this.page.evaluate((targetAttr: string, cardIdx: number) => {
      if (targetAttr && targetAttr !== 'current') {
        const typeCls = targetAttr === '0' ? '7' : targetAttr;
        const tab = document.querySelector(
          `.btn-type[data-type="${targetAttr}"], .btn-attribute[data-attribute="${targetAttr}"], .icon-supporter-type-${typeCls}`
        ) as HTMLElement | null;
        if (tab && !tab.classList.contains('selected') && !tab.classList.contains('active')) {
          const $ = (window as any).$ || (window as any).Zepto;
          if ($) $(tab).trigger('tap');
          tab.click();
        }
      }

      const selectedCards = Array.from(
        document.querySelectorAll('.prt-supporter-attribute.selected .lis-supporter')
      ) as HTMLElement[];
      const cards = (selectedCards.length > 0
        ? selectedCards
        : (Array.from(
            document.querySelectorAll('.prt-supporter-attribute .lis-supporter, .btn-supporter, .lis-supporter, .prt-supporter-detail')
          ) as HTMLElement[])
      ).filter(c => c.offsetParent !== null && c.getBoundingClientRect().height > 0);

      const card = cards[cardIdx];
      if (!card) return false;
      const $ = (window as any).$ || (window as any).Zepto;
      if ($) $(card).trigger('tap');
      card.click();
      return true;
    }, pick.attr, pick.index).catch(() => false);

    if (cardClicked) {
      console.log(
        `[Supporter] Selected: Lv${pick.level} ${pick.label} (${pick.isFallback ? 'fallback' : `priority: "${pick.matchedPriority}"`})`
      );
      await logNormalDelay(400, 0.12);
      return true;
    }
    return false;
  }

  private getDeckVerificationScopeKey(): string {
    const isAssist = Boolean(
      this.ctx.template.questUrl?.includes('assist') ||
      this.ctx.template.raidSlot !== undefined ||
      (this.ctx.template.raidSlots && this.ctx.template.raidSlots.length > 0)
    );
    const scope = isAssist
      ? `slot:${this.lastSelectedAssistSlot ?? this.ctx.template.raidSlot ?? 'assist'}`
      : `quest:${this.ctx.template.questId ?? this.ctx.template.questUrl ?? 'default'}`;
    return `${this.ctx.template.deckPriority ?? 'strict'}|${(this.ctx.template.element || '').toLowerCase()}|${scope}`;
  }

  public markCurrentDeckVerified(): void {
    this.verifiedDeckScopes.add(this.getDeckVerificationScopeKey());
  }

  public resetVerifiedDecks(): void {
    this.verifiedDeckScopes.clear();
  }

  private requiresDeckVerification(): boolean {
    if (this.ctx.template.deckPriority === undefined && this.ctx.template.strictDeck !== true) {
      return false;
    }
    return !this.verifiedDeckScopes.has(this.getDeckVerificationScopeKey());
  }

  /**
   * Reads the currently active party deck slide on #quest/supporter confirmation DOM.
   */
  public async readActiveDeckSlide(): Promise<ActiveDeckSlideInfo | null> {
    return await this.page.evaluate(() => {
      const setSel =
        document.querySelector('#js-deck-group-select .btn-select-set.selected')?.getAttribute('data-set') || null;
      const grpSel =
        document.querySelector('.prt-select-group .btn-select-group.selected')?.getAttribute('data-id') || null;
      const slide = (
        document.querySelector('.prt-deck-slider .lis-deck.flex-active-slide') ||
        document.querySelector('.prt-deck-slider .lis-deck')
      ) as HTMLElement | null;
      if (!slide) return null;

      const idxRaw = slide.getAttribute('data-index');
      const idxParsed = idxRaw !== null && idxRaw !== '' ? parseInt(idxRaw, 10) : NaN;
      const attrCls = slide.querySelector('[class*="ico-attribute-"]')?.className || '';
      const attrMatch = attrCls.match(/ico-attribute-(\d+)/);

      return {
        setSel,
        grpSel,
        deckId: slide.getAttribute('data-deck-id'),
        index: Number.isFinite(idxParsed) ? idxParsed : null,
        deckName: slide.getAttribute('data-deck-name') || '',
        leaderAttribute: attrMatch ? attrMatch[1] : null,
        leaderAlt: slide.querySelector('.img-leader')?.getAttribute('alt') || null,
        summonAlt: slide.querySelector('.img-my-summon')?.getAttribute('alt') || null,
        weaponAlt: slide.querySelector('.img-my-weapon')?.getAttribute('alt') || null,
        npcs: Array.from(slide.querySelectorAll('.lis-party img.img-party')).map(
          img => img.getAttribute('alt') || ''
        )
      };
    }).catch(() => null);
  }

  private async cancelPartyConfirmationDrawer(): Promise<void> {
    await this.page.evaluate(() => {
      const cancelBtn = document.querySelector('.prt-btn-deck .btn-usual-cancel') as HTMLElement | null;
      if (cancelBtn && cancelBtn.offsetParent !== null) {
        const $ = (window as any).$ || (window as any).Zepto;
        if ($) $(cancelBtn).trigger('tap');
        cancelBtn.click();
      }
    }).catch(() => null);
  }

  /**
   * Switches Party Confirmation UI to `template.deckPriority` (Set -> Group -> Slide)
   * and verifies deck ID, element attribute, and non-empty party before allowing Quest Start.
   */
  public async ensureTargetDeckSelectedAndVerified(): Promise<boolean> {
    const desiredDeck = this.ctx.template.deckPriority;
    const expectedElement = this.ctx.template.element;
    const strictDeck = this.ctx.template.strictDeck === true || desiredDeck !== undefined;
    if (!strictDeck) return true;

    await this.page
      .waitForSelector('.prt-deck-select .lis-deck.flex-active-slide, .prt-deck-select .lis-deck', {
        visible: true,
        timeout: 4500
      })
      .catch(() => null);

    let slide = await this.readActiveDeckSlide();
    let switchedDeck = false;

    if (desiredDeck !== undefined) {
      const decoded = decodeDeckPriority(desiredDeck);
      if (!decoded) {
        console.error(`[DeckVerify] ❌ Invalid deckPriority=${desiredDeck} in template; refusing to start.`);
        await this.cancelPartyConfirmationDrawer();
        return false;
      }

      if (slide?.deckId !== String(desiredDeck)) {
        switchedDeck = true;
        // 1. Set toggle (setA / setB / extraA / extraB)
        if (slide?.setSel !== decoded.dataSet) {
          const setClick = await this.page.evaluate((targetSet: string) => {
            const btn = document.querySelector(
              `#js-deck-group-select .btn-select-set[data-set="${targetSet}"], .btn-select-set[data-set="${targetSet}"]`
            ) as HTMLElement | null;
            if (!btn) return 'MISSING';
            if (btn.classList.contains('disabled')) return 'DISABLED';
            if (!btn.classList.contains('selected')) {
              const $ = (window as any).$ || (window as any).Zepto;
              if ($) $(btn).trigger('tap');
              btn.click();
            }
            return 'OK';
          }, decoded.dataSet).catch(() => 'ERROR');

          if (setClick !== 'OK') {
            console.error(
              `[DeckVerify] ❌ Cannot switch Party Set to "${decoded.dataSet}" (${setClick}) for Deck ${desiredDeck}; refusing to start.`
            );
            await this.cancelPartyConfirmationDrawer();
            return false;
          }

          await this.page
            .waitForFunction(
              (grpId: string) => Boolean(document.querySelector(`.prt-select-group .btn-select-group[data-id="${grpId}"]`)),
              { timeout: 3500 },
              String(decoded.groupPriority)
            )
            .catch(() => null);
          await new Promise(r => setTimeout(r, 250));
        }

        // 2. Group select (.btn-select-group[data-id="25"])
        const groupRes = await this.page.evaluate(
          (grpId: string, deckIdStr: string) => {
            const grpBtn = document.querySelector(`.prt-select-group .btn-select-group[data-id="${grpId}"]`) as HTMLElement | null;
            if (!grpBtn) return 'MISSING';
            const slideInDom = Boolean(document.querySelector(`.prt-deck-slider .lis-deck[data-deck-id="${deckIdStr}"]`));
            if (!grpBtn.classList.contains('selected') || !slideInDom) {
              const $ = (window as any).$ || (window as any).Zepto;
              if ($) $(grpBtn).trigger('tap');
              grpBtn.click();
            }
            return 'OK';
          },
          String(decoded.groupPriority),
          String(desiredDeck)
        ).catch(() => 'ERROR');

        if (groupRes !== 'OK') {
          console.error(
            `[DeckVerify] ❌ Cannot select Party Group ${decoded.groupPriority} (${groupRes}) for Deck ${desiredDeck}; refusing to start.`
          );
          await this.cancelPartyConfirmationDrawer();
          return false;
        }

        await this.page
          .waitForFunction(
            (deckIdStr: string) => {
              const slideEl = document.querySelector(`.prt-deck-slider .lis-deck[data-deck-id="${deckIdStr}"]`);
              const jq = (window as any).$;
              const idle = !jq || jq.active === 0;
              return Boolean(slideEl) && idle;
            },
            { timeout: 4500 },
            String(desiredDeck)
          )
          .catch(() => null);
        await new Promise(r => setTimeout(r, 300));

        // 3. Slide select (slot 1..6 via FlexSlider pager dot)
        const currentSlideAfterGroup = await this.readActiveDeckSlide();
        if (currentSlideAfterGroup?.deckId !== String(desiredDeck)) {
          await this.page.evaluate(
            (deckIdStr: string, fallbackIdx: number) => {
              const targetEl = document.querySelector(`.prt-deck-slider .lis-deck[data-deck-id="${deckIdStr}"]`) as HTMLElement | null;
              const rawIdx = targetEl?.getAttribute('data-index');
              const parsedIdx = rawIdx !== null && rawIdx !== undefined && rawIdx !== '' ? parseInt(rawIdx, 10) : NaN;
              const idx = Number.isFinite(parsedIdx) ? parsedIdx : fallbackIdx;
              const dots = Array.from(document.querySelectorAll('.prt-deck-slider .flex-control-nav li a')) as HTMLElement[];
              const dot = dots[idx];
              if (dot) {
                const $ = (window as any).$ || (window as any).Zepto;
                if ($) $(dot).trigger('tap');
                dot.click();
              }
            },
            String(desiredDeck),
            decoded.slideIndex
          ).catch(() => null);

          await this.page
            .waitForFunction(
              (deckIdStr: string) =>
                Boolean(document.querySelector(`.prt-deck-slider .lis-deck.flex-active-slide[data-deck-id="${deckIdStr}"]`)),
              { timeout: 2500 },
              String(desiredDeck)
            )
            .catch(() => null);
          await new Promise(r => setTimeout(r, 250));
        }
      }
    }

    const finalSlide = switchedDeck ? await this.readActiveDeckSlide() : slide;
    const check = verifyActiveDeckSlide(finalSlide, {
      expectedDeckPriority: desiredDeck,
      expectedElement,
      requireNonEmpty: true
    });

    if (check.ok) {
      console.log(`[DeckVerify] ✅ Verified party before start: ${check.summary}`);
      return true;
    }

    console.error(
      `[DeckVerify] ❌ REFUSING TO START: Wrong party detected! ${check.mismatches.join('; ')} | Active: ${check.summary}`
    );
    await this.cancelPartyConfirmationDrawer();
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
    const maxWaitMs = this.requiresDeckVerification() ? 15000 : 10000;
    while (Date.now() - start < maxWaitMs) {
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

      // 3. Click Quest Start OK button (.btn-usual-ok.se-quest-start) after switching & verifying target deck
      const startBtn = await this.page.waitForSelector(
        '.btn-usual-ok.se-quest-start, .se-quest-start, .btn-usual-ok.btn-settle',
        { visible: true, timeout: 1500 }
      ).catch(() => null);

      if (startBtn) {
        let buttonToClick = startBtn;
        let deckVerifiedNow = false;
        if (this.requiresDeckVerification()) {
          const deckOk = await this.ensureTargetDeckSelectedAndVerified();
          if (!deckOk) {
            return false;
          }
          deckVerifiedNow = true;
          const refreshedBtn = await this.page.waitForSelector(
            '.btn-usual-ok.se-quest-start, .se-quest-start, .btn-usual-ok.btn-settle',
            { visible: true, timeout: 3000 }
          ).catch(() => null);
          if (!refreshedBtn) {
            return false;
          }
          buttonToClick = refreshedBtn;
        }

        await humanizedClick(this.page, buttonToClick);
        await buttonToClick.evaluate((el: any) => {
          const $ = (window as any).$ || (window as any).Zepto;
          if ($) $(el).trigger('tap');
          el.click();
        }).catch(() => null);

        const mounted = await this.deps.combatResolution.waitForBattleToMount(12000);
        if (mounted) {
          if (deckVerifiedNow) this.markCurrentDeckVerified();
          return true;
        }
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
