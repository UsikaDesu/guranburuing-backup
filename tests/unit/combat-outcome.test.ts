import { describe, expect, it } from 'bun:test';
import {
  CombatResolutionService,
  computePostKillReloadDelayMs
} from '../../src/engines/universal/combat-resolution.service.js';
import { CombatExecutionService } from '../../src/engines/universal/combat-execution.service.js';
import type { UniversalContext, UniversalWorkflowState } from '../../src/engines/universal/types.js';

function createTestContext(overrides?: {
  templateWaves?: number;
  serverBattleEnded?: boolean;
  serverBattleEndedReason?: string;
  serverBattleEndedAt?: number;
  page?: any;
}): UniversalContext {
  const state: UniversalWorkflowState = {
    stopRequested: false,
    totalGoldBarsAccumulated: 0,
    totalBlueChestsAccumulated: 0,
    totalHonorsAccumulated: 0,
    totalLootItemsAccumulated: 0,
    currentRaidId: '980521001',
    myUserId: '10001',
    currentScore: 0,
    currentTurn: 1,
    joinedInCurrentBatch: 0,
    currentBatchThreshold: 3,
    latestRewardData: null,
    currentLogPath: 'logs/test.md',
    currentWorkflowLogPath: 'logs/test.md',
    currentBattleHadGoldBar: false,
    currentBattleHadBlueChest: false,
    totalCompletedRuns: 0,
    dailyCatalogCache: null,
    totalJoinedAndClearedBattles: 0,
    lastStartFailureWasRaidLimit: false,
    lastStartFailureWasRaidWait: false,
    lastStartFailureWasMaintenance: false,
    consecutiveEmptyRaidSearches: 0,
    deadRaidIds: new Map<string, number>(),
    lastAttackLockoutExpires: 0,
    serverBattleEnded: overrides?.serverBattleEnded ?? false,
    serverBattleEndedReason: overrides?.serverBattleEndedReason,
    serverBattleEndedAt: overrides?.serverBattleEndedAt ?? 0,
    serverBossHp: null,
    serverBossMaxHp: null,
    currentBattleWave: 1,
    totalBattleWaves: overrides?.templateWaves ?? 1,
    currentWaveBossCount: 1,
    lastWaveAdvanceAt: 0
  };

  return {
    page: overrides?.page ?? ({} as any),
    sentinel: {} as any,
    template: {
      name: 'Test Summon Burst Quest',
      questUrl: 'https://game.granbluefantasy.jp/#quest/supporter/980521/1',
      supporter: { element: 'dark', summons: ['Hades'] },
      steps: [{ code: 'summon', slot: 6 }],
      isSolo: true,
      mode: 'single',
      waves: overrides?.templateWaves
    } as any,
    accountId: 'acc1',
    state,
    alertRelay: {} as any,
    updatePage: () => {}
  };
}

function createMockCombatPage(initialConfig: {
  hash: string;
  locked: boolean;
  hp: number;
  hpmax: number;
  processingPopup?: boolean;
  onReload: (state: { hash: string; locked: boolean; hp: number; hpmax: number; processingPopup?: boolean }) => void;
  onHashPoll?: (state: { hash: string; locked: boolean; hp: number; hpmax: number; processingPopup?: boolean }, pollIndex: number) => void;
}) {
  const simState = { ...initialConfig, processingPopup: initialConfig.processingPopup ?? false };
  let reloadCount = 0;
  let attackWaitCalls = 0;
  let processingDismissCount = 0;
  let hashPollCount = 0;

  const page = {
    url: () => `https://game.granbluefantasy.jp/${simState.hash}`,
    waitForNavigation: async () => null,
    waitForSelector: async (selector: string) => {
      if (selector.includes('.btn-attack-start')) {
        attackWaitCalls++;
      }
      return null;
    },
    waitForFunction: async () => null,
    evaluate: async (fn: Function) => {
      const src = fn.toString();
      if (src.includes('location.reload()')) {
        reloadCount++;
        simState.onReload(simState);
        return undefined;
      }
      if (src.includes('window.location.hash =')) {
        simState.hash = '#quest/supporter/980521/1';
        return undefined;
      }
      if (src.includes('return window.location.hash') || src.trim().endsWith('window.location.hash')) {
        hashPollCount++;
        simState.onHashPoll?.(simState, hashPollCount);
        return simState.hash;
      }
      if (src.includes('btn-attack-start') && src.includes('btn_lock')) {
        return simState.locked;
      }
      if (src.includes('prt-raid-info') || src.includes('multi_raid_member_info')) {
        return { score: 0, userId: '10001' };
      }
      if (src.includes('hasProcessingPopup')) {
        return {
          hash: simState.hash,
          hasProcessingPopup: simState.processingPopup,
          hasRealResult: !simState.processingPopup && simState.hash.includes('result')
        };
      }
      if (src.includes('pop-raid-result')) {
        return !simState.processingPopup && simState.hash.includes('result');
      }
      if (src.includes('prt-boss-gauge') && src.includes('hpPct')) {
        return {
          name: 'Event Boss',
          currentHp: simState.hp,
          maxHp: simState.hpmax,
          hpPct: simState.hpmax > 0 ? (simState.hp / simState.hpmax) * 100 : 100,
          isDefeated: simState.hp <= 0
        };
      }
      if (src.includes('pop-processing') && src.includes('pop-pro-quest-list')) {
        if (simState.processingPopup) {
          processingDismissCount++;
          simState.processingPopup = false;
          return true;
        }
        return false;
      }
      if (src.includes('pop-usual') || src.includes('txt-popup-body')) {
        return false;
      }
      return false;
    }
  };

  return {
    page,
    getReloadCount: () => reloadCount,
    getAttackWaitCalls: () => attackWaitCalls,
    getProcessingDismissCount: () => processingDismissCount,
    simState
  };
}

describe('CombatResolutionService - Server-Authoritative Outcome Detection', () => {
  it('1. detects single-wave summon kill from scenario die + win even when status.boss is omitted', () => {
    const payload = {
      scenario: [
        { cmd: 'summon', pos: 5 },
        { cmd: 'damage', to: 'boss', list: [{ value: 6000000 }] },
        { cmd: 'die', to: 'boss', pos: 0 },
        { cmd: 'win', is_last_raid: 1 }
      ]
    };

    const outcome = CombatResolutionService.inspectBattlePayloadOutcome(payload);
    expect(outcome.battleEnded).toBe(true);
    expect(outcome.waveEnded).toBe(true);
    expect(outcome.reason).toBe('scenario_win');
    expect(outcome.bossHp).toBe(0);
  });

  it('2. detects single-wave summon kill when status.boss.param[0].hp is 0', () => {
    const payload = {
      status: {
        boss: {
          param: [{ hp: '0', hpmax: '6000000', alive: 0 }]
        }
      },
      scenario: [{ cmd: 'damage', to: 'boss', list: [{ value: 6000000 }] }]
    };

    const outcome = CombatResolutionService.inspectBattlePayloadOutcome(payload);
    expect(outcome.battleEnded).toBe(true);
    expect(outcome.reason).toBe('status_boss_hp_zero');
    expect(outcome.bossHp).toBe(0);
    expect(outcome.bossMaxHp).toBe(6000000);
  });

  it('3. keeps battleEnded false on non-lethal summon hit', () => {
    const payload = {
      status: {
        boss: {
          param: [{ hp: '2500000', hpmax: '6000000', alive: 1 }]
        }
      },
      scenario: [{ cmd: 'damage', to: 'boss', list: [{ value: 3500000, hp: 2500000 }] }]
    };

    const outcome = CombatResolutionService.inspectBattlePayloadOutcome(payload);
    expect(outcome.battleEnded).toBe(false);
    expect(outcome.waveEnded).toBe(false);
    expect(outcome.hasAliveBoss).toBe(true);
    expect(outcome.bossHp).toBe(2500000);
  });

  it('4. does NOT mark battle ended when an ally dies (to: player)', () => {
    const payload = {
      scenario: [
        { cmd: 'die', to: 'player', index: '0' },
        { cmd: 'boss_gauge', hp: 4200000, hpmax: 6000000 }
      ]
    };

    const outcome = CombatResolutionService.inspectBattlePayloadOutcome(payload);
    expect(outcome.battleEnded).toBe(false);
    expect(outcome.bossHp).toBe(4200000);
  });

  it('5. clears death flag if boss revives or changes form with positive HP in same scenario', () => {
    const payload = {
      scenario: [
        { cmd: 'die', to: 'boss', pos: 0 },
        { cmd: 'form_change', to: 'boss', pos: 0, hp: 5000000, hpmax: 10000000 },
        { cmd: 'boss_gauge', pos: 0, hp: 5000000, hpmax: 10000000 }
      ]
    };

    const outcome = CombatResolutionService.inspectBattlePayloadOutcome(payload);
    expect(outcome.battleEnded).toBe(false);
    expect(outcome.bossHp).toBe(5000000);
  });

  it('6. respects multi-wave quests: Wave 1 of 2 kill sets waveEnded=true and battleEnded=false', () => {
    const wave1Kill = {
      status: {
        battle: { count: 1, total: 2 },
        boss: { param: [{ hp: 0, hpmax: 500000, alive: 0 }] }
      },
      scenario: [
        { cmd: 'die', to: 'boss', pos: 0 },
        { cmd: 'win', is_last_raid: 0 },
        { cmd: 'next' }
      ]
    };

    const outcome = CombatResolutionService.inspectBattlePayloadOutcome(wave1Kill, {
      templateWaves: 2,
      knownWave: 1,
      knownTotalWaves: 2
    });
    expect(outcome.battleEnded).toBe(false);
    expect(outcome.waveEnded).toBe(true);
    expect(outcome.reason).toBe('wave_cleared_more_waves_remain');
  });

  it('7. advances wave idempotently across duplicate listeners and marks battleEnded on final wave kill', () => {
    const ctx = createTestContext({ templateWaves: 2 });

    const wave1NoBattleBlock = {
      scenario: [
        { cmd: 'die', to: 'boss', pos: 0 },
        { cmd: 'win', is_last_raid: 0 }
      ]
    };

    // Simulate both telemetry.service and combat-execution.service recording the same wave 1 kill
    const o1 = CombatResolutionService.applyServerPayloadOutcome(ctx, wave1NoBattleBlock, 'summon_result.json');
    const o2 = CombatResolutionService.applyServerPayloadOutcome(ctx, wave1NoBattleBlock, 'Summon Slot 6');
    expect(o1.battleEnded).toBe(false);
    expect(o2.battleEnded).toBe(false);
    expect(ctx.state.currentBattleWave).toBe(2);
    expect(ctx.state.serverBattleEnded).toBe(false);

    // Wave 2 final kill
    const wave2Kill = {
      status: { battle: { count: 2, total: 2 } },
      scenario: [
        { cmd: 'die', to: 'boss', pos: 0 },
        { cmd: 'win', is_last_raid: 1 }
      ]
    };
    const finalOutcome = CombatResolutionService.applyServerPayloadOutcome(ctx, wave2Kill, 'Summon Slot 6');
    expect(finalOutcome.battleEnded).toBe(true);
    expect(ctx.state.serverBattleEnded).toBe(true);
    expect(ctx.state.serverBossHp).toBe(0);
  });

  it('8. requires all enemies dead in multi-enemy single waves before ending battle', () => {
    const partialKill = {
      status: {
        boss: {
          param: [
            { hp: 0, hpmax: 100000, alive: 0 },
            { hp: 85000, hpmax: 100000, alive: 1 }
          ]
        }
      },
      scenario: [{ cmd: 'die', to: 'boss', pos: 0 }]
    };
    const partialOutcome = CombatResolutionService.inspectBattlePayloadOutcome(partialKill);
    expect(partialOutcome.battleEnded).toBe(false);
    expect(partialOutcome.hasAliveBoss).toBe(true);
    expect(partialOutcome.bossHp).toBe(85000);

    const allDeadByScenario = {
      scenario: [
        { cmd: 'die', to: 'boss', pos: 0 },
        { cmd: 'die', to: 'boss', pos: 1 }
      ]
    };
    const allDeadOutcome = CombatResolutionService.inspectBattlePayloadOutcome(allDeadByScenario, {
      knownBossCount: 2
    });
    expect(allDeadOutcome.battleEnded).toBe(true);
    expect(allDeadOutcome.reason).toBe('scenario_boss_die');
  });

  it('9. isBattleEnded() immediately returns true when serverBattleEnded is set despite stale 6M client HP', async () => {
    const mock = createMockCombatPage({
      hash: '#raid/980521001',
      locked: true,
      hp: 6000000,
      hpmax: 6000000,
      onReload: () => {}
    });
    const ctx = createTestContext({
      serverBattleEnded: true,
      serverBattleEndedReason: 'Summon Slot 6:scenario_win',
      page: mock.page
    });

    const service = new CombatResolutionService(ctx);
    expect(await service.isBattleEnded()).toBe(true);
  });

  it('10. handleConfirmResult skips "Boss survived burst rotation" & cleanup attack when serverBattleEnded=true', async () => {
    const mock = createMockCombatPage({
      hash: '#raid/980521001',
      locked: true,
      hp: 6000000,
      hpmax: 6000000,
      onReload: state => {
        state.hash = '#result/980521001';
        state.locked = false;
        state.hp = 0;
      }
    });
    const ctx = createTestContext({
      serverBattleEnded: true,
      serverBattleEndedReason: 'Summon Slot 6:scenario_win',
      page: mock.page
    });

    const warnings: string[] = [];
    const origWarn = console.warn;
    console.warn = (...args: any[]) => warnings.push(args.map(String).join(' '));
    try {
      const service = new CombatResolutionService(ctx);
      const ok = await service.handleConfirmResult();
      expect(ok).toBe(true);
    } finally {
      console.warn = origWarn;
    }

    expect(mock.getAttackWaitCalls()).toBe(0);
    expect(mock.getReloadCount()).toBe(1);
    expect(warnings.some(w => w.includes('Boss survived burst rotation'))).toBe(false);
  });

  it('11. handleConfirmResult safety net reloads once to sync when UI is animating/locked with stale 6M HP', async () => {
    const mock = createMockCombatPage({
      hash: '#raid/980521001',
      locked: true,
      hp: 6000000,
      hpmax: 6000000,
      onReload: state => {
        // Server confirms battle actually ended upon reload
        state.hash = '#result/980521001';
        state.locked = false;
        state.hp = 0;
      }
    });
    const ctx = createTestContext({
      serverBattleEnded: false,
      page: mock.page
    });

    const warnings: string[] = [];
    const origWarn = console.warn;
    console.warn = (...args: any[]) => warnings.push(args.map(String).join(' '));
    try {
      const service = new CombatResolutionService(ctx);
      const ok = await service.handleConfirmResult();
      expect(ok).toBe(true);
    } finally {
      console.warn = origWarn;
    }

    expect(mock.getReloadCount()).toBe(1);
    expect(mock.getAttackWaitCalls()).toBe(0);
    expect(warnings.some(w => w.includes('Boss survived burst rotation'))).toBe(false);
  });

  it('12. computePostKillReloadDelayMs calculates settlement window by kill source and elapsed time', () => {
    expect(
      computePostKillReloadDelayMs({
        serverBattleEndedAt: 10000,
        serverBattleEndedReason: 'Summon Slot 6:scenario_win',
        nowMs: 10000,
        isTurbo: false
      })
    ).toBe(2000);

    expect(
      computePostKillReloadDelayMs({
        serverBattleEndedAt: 10000,
        serverBattleEndedReason: 'Summon Slot 6:scenario_win',
        nowMs: 10200,
        isTurbo: true
      })
    ).toBe(1800);

    expect(
      computePostKillReloadDelayMs({
        serverBattleEndedAt: 10000,
        serverBattleEndedReason: 'Summon Slot 6:scenario_win',
        nowMs: 12100,
        isTurbo: false
      })
    ).toBe(0);

    expect(
      computePostKillReloadDelayMs({
        serverBattleEndedAt: 10000,
        serverBattleEndedReason: 'Skill C1S1:scenario_win',
        nowMs: 10000,
        isTurbo: false
      })
    ).toBe(1200);

    expect(
      computePostKillReloadDelayMs({
        serverBattleEndedAt: 10000,
        serverBattleEndedReason: 'Skill C1S1:scenario_win',
        nowMs: 10000,
        isTurbo: true
      })
    ).toBe(900);

    expect(
      computePostKillReloadDelayMs({
        serverBattleEndedAt: 0,
        serverBattleEndedReason: 'Summon Slot 6:scenario_win',
        nowMs: 10000
      })
    ).toBe(0);
  });

  it('13. handleConfirmResult settles before reload, dismisses "Processing" popup, and retries to #result', async () => {
    let reloadAttempt = 0;
    const mock = createMockCombatPage({
      hash: '#raid/980521001',
      locked: false,
      hp: 0,
      hpmax: 6000000,
      processingPopup: false,
      onReload: state => {
        reloadAttempt++;
        if (reloadAttempt === 1) {
          // Simulate premature reload returning Processing popup on combat hash
          state.hash = '#raid/980521001';
          state.processingPopup = true;
        } else {
          // Second reload transitions cleanly to result screen
          state.hash = '#result/980521001';
          state.processingPopup = false;
        }
      }
    });

    const ctx = createTestContext({
      serverBattleEnded: true,
      serverBattleEndedReason: 'Summon Slot 6:scenario_win',
      serverBattleEndedAt: Date.now() - 1850,
      page: mock.page
    });

    const service = new CombatResolutionService(ctx);
    const t0 = Date.now();
    const ok = await service.handleConfirmResult();
    const elapsed = Date.now() - t0;

    expect(ok).toBe(true);
    expect(elapsed).toBeGreaterThanOrEqual(100);
    expect(mock.getProcessingDismissCount()).toBe(1);
    expect(mock.getReloadCount()).toBe(2);
    expect(mock.getAttackWaitCalls()).toBe(0);
  });

  it('14. handleConfirmResult skips reload entirely when GBF auto-transitions to #result during settle wait', async () => {
    const mock = createMockCombatPage({
      hash: '#raid/980521001',
      locked: true,
      hp: 0,
      hpmax: 6000000,
      onReload: () => {},
      onHashPoll: (state, pollIndex) => {
        if (pollIndex >= 2) {
          state.hash = '#result/980521001';
          state.locked = false;
        }
      }
    });

    const ctx = createTestContext({
      serverBattleEnded: true,
      serverBattleEndedReason: 'Summon Slot 6:scenario_win',
      serverBattleEndedAt: Date.now() - 1700,
      page: mock.page
    });

    const service = new CombatResolutionService(ctx);
    const ok = await service.handleConfirmResult();

    expect(ok).toBe(true);
    expect(mock.getReloadCount()).toBe(0);
    expect(mock.getAttackWaitCalls()).toBe(0);
  });

  it('15. CombatExecutionService.handleReload settles post-kill and skips reload on auto-redirect, while mid-battle reload runs immediately', async () => {
    // Case A: Post-kill serverBattleEnded=true transitions during settlement -> reload skipped
    const postKillMock = createMockCombatPage({
      hash: '#raid/980521001',
      locked: true,
      hp: 0,
      hpmax: 6000000,
      onReload: () => {},
      onHashPoll: (state, pollIndex) => {
        if (pollIndex >= 2) {
          state.hash = '#result/980521001';
          state.locked = false;
        }
      }
    });
    const postKillCtx = createTestContext({
      serverBattleEnded: true,
      serverBattleEndedReason: 'Summon Slot 6:scenario_win',
      serverBattleEndedAt: Date.now() - 1750,
      page: postKillMock.page
    });
    const postKillResolution = new CombatResolutionService(postKillCtx);
    const postKillExec = new CombatExecutionService(postKillCtx, {
      combatResolution: postKillResolution
    });

    const postKillOk = await postKillExec.handleReload({ code: 'reload' });
    expect(postKillOk).toBe(true);
    expect(postKillMock.getReloadCount()).toBe(0);

    // Case B: Mid-battle serverBattleEnded=false -> reloads immediately without settle wait
    const midBattleMock = createMockCombatPage({
      hash: '#raid/980521001',
      locked: false,
      hp: 3000000,
      hpmax: 6000000,
      onReload: () => {}
    });
    const midBattleCtx = createTestContext({
      serverBattleEnded: false,
      page: midBattleMock.page
    });
    midBattleCtx.template.speedProfile = 'turbo';
    const midResolution = new CombatResolutionService(midBattleCtx);
    midResolution.waitForBattleToMount = async () => true;
    const midExec = new CombatExecutionService(midBattleCtx, {
      combatResolution: midResolution
    });

    const t0 = Date.now();
    const midOk = await midExec.handleReload({ code: 'reload' });
    const midElapsed = Date.now() - t0;

    expect(midOk).toBe(true);
    expect(midBattleMock.getReloadCount()).toBe(1);
    expect(midElapsed).toBeLessThan(1500);
  });
});
