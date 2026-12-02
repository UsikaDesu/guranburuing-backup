import { describe, expect, it } from 'bun:test';
import { isSummonCardFannedOut } from '../../src/engines/universal/combat-execution.service.js';
import { CombatResolutionService } from '../../src/engines/universal/combat-resolution.service.js';
import { selectHalfElixirCandidate } from '../../src/engines/universal/screen-diagnostic.service.js';
import type { UniversalContext, UniversalWorkflowState } from '../../src/engines/universal/types.js';

function createBaseContext(page: any, templateWaves?: number): UniversalContext {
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
    serverBattleEnded: false,
    currentBattleWave: 1,
    totalBattleWaves: templateWaves ?? 1,
    currentWaveBossCount: 1,
    lastWaveAdvanceAt: 0
  };

  return {
    page,
    sentinel: {} as any,
    template: {
      name: 'Summon Reliability Test',
      questUrl: 'https://game.granbluefantasy.jp/#quest/supporter/980521/1',
      supporter: { element: 'dark', summons: ['Hades'] },
      steps: [{ code: 'summon', slot: 6 }],
      isSolo: true,
      mode: 'single',
      waves: templateWaves
    } as any,
    accountId: 'acc1',
    state,
    alertRelay: {} as any,
    updatePage: () => {}
  };
}

describe('Summon Tray Fan-Out, Popup Safety & Start Metadata Preservation', () => {
  it('1. isSummonCardFannedOut rejects closed/stacked trays and partial fan-outs where Slot 6 has not slid out yet', () => {
    // Closed stacked tray: cards overlap near left edge (~5px apart) even though width > 0
    expect(
      isSummonCardFannedOut({
        hasSummonOnClass: false,
        slot1Left: 10,
        slot1Width: 48,
        slot2Left: 15,
        slot2Width: 48,
        targetSlot: 6,
        targetLeft: 30,
        targetWidth: 48
      })
    ).toBe(false);

    // Partial slide-out: slot 2 has separated, but slot 6 (supporter) is still near slot 1
    expect(
      isSummonCardFannedOut({
        hasSummonOnClass: true,
        slot1Left: 10,
        slot1Width: 48,
        slot2Left: 65,
        slot2Width: 48,
        targetSlot: 6,
        targetLeft: 32,
        targetWidth: 48
      })
    ).toBe(false);

    // Fully opened tray with slot 6 fanned out to the right
    expect(
      isSummonCardFannedOut({
        hasSummonOnClass: true,
        slot1Left: 10,
        slot1Width: 48,
        slot2Left: 65,
        slot2Width: 48,
        targetSlot: 6,
        targetLeft: 280,
        targetWidth: 48
      })
    ).toBe(true);

    // Sparse summon grid (only slot 1 + supporter slot 6, no slot 2)
    expect(
      isSummonCardFannedOut({
        hasSummonOnClass: true,
        slot1Left: 10,
        slot1Width: 48,
        slot2Left: 0,
        slot2Width: 0,
        targetSlot: 6,
        targetLeft: 70,
        targetWidth: 48
      })
    ).toBe(true);

    // Slot 1 on opened tray
    expect(
      isSummonCardFannedOut({
        hasSummonOnClass: true,
        slot1Left: 10,
        slot1Width: 48,
        slot2Left: 65,
        slot2Width: 48,
        targetSlot: 1,
        targetLeft: 10,
        targetWidth: 48
      })
    ).toBe(true);
  });

  it('2. dismissCombatDrawersAndPopups clicks Cancel on .pop-summon-detail and never accidentally clicks Call OK', async () => {
    const clickedSelectors: string[] = [];
    const mockPage = {
      evaluate: async (fn: Function) => {
        const src = fn.toString();
        if (src.includes('querySelectorAll')) {
          // Verify selector excludes .pop-summon-detail from .btn-usual-ok matching
          expect(src).toContain(':not(.pop-summon-detail)');
          expect(src.indexOf('.btn-usual-cancel')).toBeLessThan(src.indexOf(':not(.pop-summon-detail)'));

          const fakeCancel = { className: 'btn-usual-cancel', offsetParent: {}, click: () => clickedSelectors.push('cancel') };
          const fakeOk = { className: 'btn-usual-ok', offsetParent: {}, click: () => clickedSelectors.push('ok') };

          const origDoc = (globalThis as any).document;
          const origWin = (globalThis as any).window;
          (globalThis as any).document = {
            querySelectorAll: (sel: string) => {
              if (sel.includes(':not(.pop-summon-detail)')) {
                // Only Cancel is matched on .pop-summon-detail because OK is excluded by :not(.pop-summon-detail)
                return [fakeCancel];
              }
              if (sel.includes('.pop-pro-quest-list')) return [];
              return [fakeCancel, fakeOk];
            },
            querySelector: () => null
          };
          (globalThis as any).window = { getComputedStyle: () => ({ display: 'block' }) };
          try {
            return fn(false, 0);
          } finally {
            (globalThis as any).document = origDoc;
            (globalThis as any).window = origWin;
          }
        }
        return false;
      }
    };

    const service = new CombatResolutionService(createBaseContext(mockPage));
    const acted = await service.dismissCombatDrawersAndPopups();
    expect(acted).toBe(true);
    expect(clickedSelectors).toEqual(['cancel']);
  });

  it('3. waitForBattleToMount returns false immediately on visible AP stamina modal without hanging 12s', async () => {
    const mockPage = {
      evaluate: async (fn: Function) => {
        const src = fn.toString();
        if (src.includes('STAMINA_MODAL')) {
          return 'STAMINA_MODAL';
        }
        return null;
      }
    };

    const service = new CombatResolutionService(createBaseContext(mockPage));
    const t0 = Date.now();
    const mounted = await service.waitForBattleToMount(5000);
    const elapsed = Date.now() - t0;

    expect(mounted).toBe(false);
    expect(elapsed).toBeLessThan(500);
  });

  it('4. applyServerPayloadOutcome on start.json preserves multi-wave and multi-enemy metadata', () => {
    const ctx = createBaseContext({});
    const startJson = {
      raid_id: '980521002',
      battle: { count: 1, total: 2 },
      boss: {
        param: [
          { hp: '500000', hpmax: '500000', alive: 1 },
          { hp: '300000', hpmax: '300000', alive: 1 },
          { hp: '200000', hpmax: '200000', alive: 1 }
        ]
      }
    };

    const outcome = CombatResolutionService.applyServerPayloadOutcome(ctx, startJson, 'battle_start', {
      isBattleStart: true,
      raidIdChanged: true
    });

    expect(outcome.battleEnded).toBe(false);
    expect(ctx.state.totalBattleWaves).toBe(2);
    expect(ctx.state.currentWaveBossCount).toBe(3);
    expect(ctx.state.serverBossMaxHp).toBe(500000);
    expect(ctx.state.serverBattleEnded).toBe(false);
  });

  it('5. selectHalfElixirCandidate returns NO_MODAL immediately when no stamina modal is visible', () => {
    const res = selectHalfElixirCandidate(false, [
      { index: 0, itemId: '2', text: 'Half Elixir In Stock: 100' }
    ]);
    expect(res.action).toBe('NO_MODAL');
    expect(res.selectedIndex).toBeNull();
  });

  it('6. selectHalfElixirCandidate picks ONLY Half Elixir (itemId=2) even if Full Elixir appears first', () => {
    const res = selectHalfElixirCandidate(true, [
      { index: 0, itemId: '1', imgSrc: '/item/normal/s/1.jpg', text: 'Full Elixir In Stock: 25' },
      { index: 1, itemId: '2', imgSrc: '/item/normal/s/2.jpg', text: 'Half Elixir In Stock: 320' }
    ]);
    expect(res.action).toBe('USE_HALF_ELIXIR');
    expect(res.selectedIndex).toBe(1);
  });

  it('7. selectHalfElixirCandidate returns HALF_ELIXIR_DEPLETED and refuses Full Elixir or Crystal when Half Elixir is 0', () => {
    const res = selectHalfElixirCandidate(true, [
      { index: 0, itemId: '2', imgSrc: '/item/normal/s/2.jpg', text: 'Half Elixir In Stock: 0', disabled: true },
      { index: 1, itemId: '1', imgSrc: '/item/normal/s/1.jpg', text: 'Full Elixir In Stock: 40' },
      { index: 2, itemId: '', imgSrc: '/item/stone.jpg', text: 'Restore with 100 Crystals' }
    ]);
    expect(res.action).toBe('HALF_ELIXIR_DEPLETED');
    expect(res.selectedIndex).toBeNull();

    // Also test stock=0 text even if button omitted disabled attribute
    const zeroStock = selectHalfElixirCandidate(true, [
      { index: 0, itemId: '2', text: 'Half Elixir In Stock: 0' },
      { index: 1, itemId: '1', text: 'Full Elixir In Stock: 12' }
    ]);
    expect(zeroStock.action).toBe('HALF_ELIXIR_DEPLETED');
    expect(zeroStock.selectedIndex).toBeNull();
  });

  it('8. selectHalfElixirCandidate supports Japanese Half Elixir and rejects generic Crystal/Shop buttons', () => {
    const jp = selectHalfElixirCandidate(true, [
      { index: 0, itemId: '', imgSrc: '/assets/img/sp/assets/item/normal/s/1.jpg', text: 'エリクシール 所持数: 10' },
      { index: 1, itemId: '', imgSrc: '/assets/img/sp/assets/item/normal/s/2.jpg', text: 'エリクシールハーフ 所持数: 42' }
    ]);
    expect(jp.action).toBe('USE_HALF_ELIXIR');
    expect(jp.selectedIndex).toBe(1);

    const shopOnly = selectHalfElixirCandidate(true, [
      { index: 0, className: 'btn-use-full index-1', text: '宝晶石で購入 Shop' }
    ]);
    expect(shopOnly.action).toBe('HALF_ELIXIR_DEPLETED');
    expect(shopOnly.selectedIndex).toBeNull();
  });
});
