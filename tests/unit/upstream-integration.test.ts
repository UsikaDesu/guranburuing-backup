// Peta file:
// - Verifikasi CdpConnectionManager.buildPageDietScript (HEADLESS_RAF_FPS)
// - Verifikasi RaidEvaluator (skipHostAbandoned, minRemainingSec, parser timer)
// - Verifikasi QuestNavigationService (strictSupporter, decodeDeckPriority, verifyActiveDeckSlide)
// - Verifikasi CombatResolutionService.tryCheerIfWiped (multi-raid wipe +100 honors, aman untuk solo)
// - Verifikasi schema template, preserveCaState, ID GW 980701, dan katalog raid apex terbaru

import { describe, expect, it } from 'bun:test';
import { CdpConnectionManager } from '../../src/cdp-connection.js';
import {
  RaidEvaluator,
  RaidDisqualificationReason,
  isHostAbandonedJobIcon,
  parseRemainingTimeSec,
} from '../../src/engines/raid-evaluator.js';
import {
  chooseBestSupporter,
  decodeDeckPriority,
  verifyActiveDeckSlide,
} from '../../src/engines/universal/quest-navigation.service.js';
import { CombatResolutionService } from '../../src/engines/universal/combat-resolution.service.js';
import { validateWorkflowTemplate } from '../../src/templates/template-schema.js';
import { isGuildWarWorkflowTemplate } from '../../src/types/workflow.types.js';
import { resolveSearchRaid } from '../../src/domain/assist/search-raid.catalog.js';

describe('Selective Upstream Integration Regression Suite', () => {
  // Bagian ini menguji skrip diet rAF dinamis pada CdpConnectionManager.
  it('1. builds page diet script honoring HEADLESS_RAF_FPS (60Hz native vs 15 FPS throttled)', () => {
    const script60 = CdpConnectionManager.buildPageDietScript(60);
    expect(script60).toContain('window.__gbfRafTargetFps = 60;');
    expect(script60).not.toContain('window.__gbfRafThrottled15Fps = true;');

    const script15 = CdpConnectionManager.buildPageDietScript(15);
    expect(script15).toContain('window.__gbfRafTargetFps = 15;');
    expect(script15).toContain('window.__gbfRafThrottled15Fps = true;');
  });

  // Bagian ini menguji filter host kabur dan sisa timer raid pada RaidEvaluator.
  it('2. disqualifies host-abandoned raids and short-timer raids cleanly', () => {
    expect(isHostAbandonedJobIcon('0', null)).toBe(true);
    expect(isHostAbandonedJobIcon('', 'https://prd-game-a-granbluefantasy.akamaized.net/assets/img/sp/assets/leader/job/0.png')).toBe(true);
    expect(isHostAbandonedJobIcon('100401', '/assets/job/100401.png')).toBe(false);

    expect(parseRemainingTimeSec('01:29:23')).toBe(5363);
    expect(parseRemainingTimeSec('05:10')).toBe(310);
    expect(parseRemainingTimeSec('')).toBeUndefined();

    const abandonedRes = RaidEvaluator.evaluateCandidate(85, 3, 18, {
      strategy: 'honor',
      hostAbandoned: true,
    });
    expect(abandonedRes.viable).toBe(false);
    expect(abandonedRes.details.flags & RaidDisqualificationReason.HOST_ABANDONED).toBeTruthy();

    const allowedWhenOptOut = RaidEvaluator.evaluateCandidate(85, 3, 18, {
      strategy: 'honor',
      hostAbandoned: true,
      skipHostAbandoned: false,
    });
    expect(allowedWhenOptOut.viable).toBe(true);

    const expiredRes = RaidEvaluator.evaluateCandidate(85, 3, 18, {
      strategy: 'honor',
      remainingTimeSec: 90,
      minRemainingSec: 300,
    });
    expect(expiredRes.viable).toBe(false);
    expect(expiredRes.details.flags & RaidDisqualificationReason.TIME_EXPIRED).toBeTruthy();
  });

  // Bagian ini menguji strictSupporter serta decode dan verifikasi party deck.
  it('3. enforces strictSupporter and verifies decoded deck priority slides', () => {
    const cardsByAttr = {
      '6': [{ index: 0, text: 'Celeste Omega Lv 200', level: 200 }],
    };

    const strictMiss = chooseBestSupporter(['Hades 250'], cardsByAttr, {
      defaultAttr: '6',
      strictSupporter: true,
    });
    expect(strictMiss).toBeNull();

    const relaxedFallback = chooseBestSupporter(['Hades 250'], cardsByAttr, {
      defaultAttr: '6',
      strictSupporter: false,
    });
    expect(relaxedFallback).not.toBeNull();
    expect(relaxedFallback?.isFallback).toBe(true);

    const decoded = decodeDeckPriority(251);
    expect(decoded).not.toBeNull();
    expect(decoded?.dataSet).toBe('extraB');
    expect(decoded?.groupPriority).toBe(25);
    expect(decoded?.slotNumber).toBe(1);

    const validDeck = verifyActiveDeckSlide(
      {
        setSel: 'extraB',
        grpSel: '25',
        deckId: '251',
        index: 0,
        deckName: 'Dark Burst',
        leaderAttribute: '6',
        leaderAlt: 'Manadiver',
        summonAlt: 'Hades',
        weaponAlt: 'Ereshkigal',
        npcs: ['Bowman', 'Seox', 'Ilza'],
      },
      { expectedDeckPriority: 251, expectedElement: 'Dark', requireNonEmpty: true }
    );
    expect(validDeck.ok).toBe(true);

    const wrongElementDeck = verifyActiveDeckSlide(
      {
        setSel: 'extraB',
        grpSel: '25',
        deckId: '251',
        index: 0,
        deckName: 'Fire Burst',
        leaderAttribute: '1',
        leaderAlt: 'Manadiver',
        summonAlt: 'Agni',
        weaponAlt: 'Higurashi',
        npcs: ['Percival', 'Zeta', 'Alanaan'],
      },
      { expectedDeckPriority: 251, expectedElement: 'Dark', requireNonEmpty: true }
    );
    expect(wrongElementDeck.ok).toBe(false);
  });

  // Bagian ini menguji tryCheerIfWiped untuk multi-raid wipe (+100 honors) sambil tetap aman bagi quest solo.
  it('4. clicks Cheer on wiped multi-raid to secure +100 honors and skips solo quests', async () => {
    const createMockCtx = (isSolo: boolean, hash: string) => {
      let cheerClicked = false;
      const page: any = {
        evaluate: async (fn: Function) => {
          const src = fn.toString();
          if (src.includes('window.location.hash')) return hash;
          if (src.includes('cheer_compleate')) {
            return {
              shouldCheer: true,
              alreadyCheered: false,
              hasModalBtn: true,
              hasTipsBtn: false,
            };
          }
          if (src.includes('.pop-cheer .btn-cheer')) {
            cheerClicked = true;
            return true;
          }
          return null;
        },
      };
      const ctx: any = {
        page,
        accountId: 'acc1',
        template: {
          name: isSolo ? 'Solo Event' : 'Gold Bar PBHL',
          questUrl: isSolo ? 'https://game.granbluefantasy.jp/#quest/supporter/980531/1' : 'https://game.granbluefantasy.jp/#quest/assist',
          isSolo,
          steps: [{ code: 'attack' }, { code: 'confirm_result' }],
        },
        state: {
          stopRequested: false,
          currentScore: 0,
          currentTurn: 1,
          totalCompletedRuns: 0,
          deadRaidIds: new Map(),
          lastAttackLockoutExpires: 0,
          currentBattleHadGoldBar: false,
          currentBattleHadBlueChest: false,
          totalGoldBarsAccumulated: 0,
          totalBlueChestsAccumulated: 0,
          totalHonorsAccumulated: 0,
          totalLootItemsAccumulated: 0,
          currentRaidId: '12345',
          myUserId: '1',
          joinedInCurrentBatch: 0,
          currentBatchThreshold: 3,
          latestRewardData: null,
          currentLogPath: '',
          currentWorkflowLogPath: '',
          dailyCatalogCache: null,
          totalJoinedAndClearedBattles: 0,
          lastStartFailureWasRaidLimit: false,
          lastStartFailureWasRaidWait: false,
          lastStartFailureWasMaintenance: false,
          consecutiveEmptyRaidSearches: 0,
        },
      };
      return { ctx, wasCheerClicked: () => cheerClicked };
    };

    const soloMock = createMockCtx(true, '#raid_multi/12345');
    const soloSvc = new CombatResolutionService(soloMock.ctx);
    expect(await soloSvc.tryCheerIfWiped()).toBe(false);
    expect(soloMock.wasCheerClicked()).toBe(false);

    const raidMock = createMockCtx(false, '#raid_multi/12345');
    const raidSvc = new CombatResolutionService(raidMock.ctx);
    expect(await raidSvc.tryCheerIfWiped()).toBe(true);
    expect(raidMock.wasCheerClicked()).toBe(true);
    expect(raidMock.ctx.state.currentScore).toBeGreaterThanOrEqual(100);
    expect(raidMock.ctx.state.currentBattleOutcome).toBe('WIPED_CHEERED');
  });

  // Bagian ini menguji validasi field template baru, kompatibilitas field lokal, ID GW 980701, dan katalog apex.
  it('5. validates combined upstream & local template fields, GW 980701, and updated apex raid catalog', () => {
    const res = validateWorkflowTemplate({
      name: 'Combined Feature Template',
      questUrl: 'https://game.granbluefantasy.jp/#quest/assist',
      raidSlot: 1,
      strictSupporter: true,
      deckPriority: 251,
      strictDeck: true,
      skipHostAbandoned: true,
      minRemainingSec: 180,
      honorGuard: false,
      telemetryMode: 'summary',
      autoRaidSticker: true,
      raidStickerId: '102',
      steps: [
        { code: 'smart_full_auto', tripleZeroSmart: true },
        { code: 'reload', preserveCaState: true },
        { code: 'confirm_result' },
      ],
    });
    expect(res.valid).toBe(true);
    expect(res.template?.strictSupporter).toBe(true);
    expect(res.template?.deckPriority).toBe(251);
    expect(res.template?.skipHostAbandoned).toBe(true);
    expect(res.template?.minRemainingSec).toBe(180);
    expect(res.template?.steps[1].preserveCaState).toBe(true);
    expect(res.template?.autoRaidSticker).toBe(true);

    expect(
      isGuildWarWorkflowTemplate({
        name: 'Event 980701',
        questUrl: 'https://game.granbluefantasy.jp/#quest/supporter/980701/1',
        steps: [{ code: 'attack' }],
      })
    ).toBe(true);

    const hexa = resolveSearchRaid('hexa');
    expect(hexa?.questId).toBe('305491');
    expect(hexa?.stageId).toBe('12091');

    const subhl = resolveSearchRaid('subhl');
    expect(subhl?.questId).toBe('305311');
  });
});
