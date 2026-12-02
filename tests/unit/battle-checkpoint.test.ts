import { describe, expect, it } from 'bun:test';
import {
  BattleCheckpointService,
  BattleCheckpointRecord,
  LiveBattleSnapshot,
} from '../../src/engines/universal/battle-checkpoint.service.js';
import { UniversalWorkflowEngine } from '../../src/engines/universal-workflow.engine.js';
import { WorkflowTemplate } from '../../src/types/workflow.types.js';

const nm150Template: WorkflowTemplate = {
  name: 'GW NM150 - C4S1 + Death + FA Refresh',
  questUrl: 'https://game.granbluefantasy.jp/#quest/supporter/819111/1',
  questId: '819111',
  steps: [
    { code: 'skill', character: 4, skill: 1 },
    { code: 'summon', slot: 1 },
    { code: 'auto', mode: 'full', maxSeconds: 180 },
    { code: 'confirm_result' },
  ],
};

describe('BattleCheckpointService - Sleep & Crash Mid-Battle Recovery', () => {
  it('resumes at exact next step when same preset checkpoint is IN_BATTLE', () => {
    const checkpoint: BattleCheckpointRecord = {
      accountId: 'acc2',
      templateId: 'gw-nm150-fa',
      templateName: nm150Template.name,
      questUrl: nm150Template.questUrl,
      questId: '819111',
      status: 'IN_BATTLE',
      raidId: '99887766',
      battleHash: '#raid/99887766',
      bossName: 'Lvl 150 Boss',
      runNumber: 42,
      currentTurn: 1,
      currentWave: 1,
      lastCompletedStepIndex: 1, // Step 2 (summon) completed
      activeStepIndex: 1,
      totalSteps: 4,
      lastStepCode: 'summon',
      recentActions: ['Step 1 (T1): skill -> OK', 'Step 2 (T1): summon -> OK'],
      updatedAt: Date.now() - 60_000,
    };

    const liveBattle: LiveBattleSnapshot = {
      isCombat: true,
      hash: '#raid/99887766',
      raidId: '99887766',
      questId: '819111',
      bossName: 'Lvl 150 Boss',
      turn: 1,
      wave: 1,
      isDead: false,
      hasNetworkError: false,
    };

    const decision = BattleCheckpointService.evaluateResumeMatch({
      checkpoint,
      recentLogPreset: null,
      liveBattle,
      template: nm150Template,
      templateId: 'gw-nm150-fa',
    });

    expect(decision.canResume).toBe(true);
    expect(decision.mismatch).toBe(false);
    expect(decision.startStepIndex).toBe(2); // Resumes directly at Step 3 (auto)
  });

  it('advances to continuous step if turn incremented during sleep/disconnect', () => {
    const checkpoint: BattleCheckpointRecord = {
      accountId: 'acc2',
      templateId: 'gw-nm150-fa',
      templateName: nm150Template.name,
      questUrl: nm150Template.questUrl,
      questId: '819111',
      status: 'IN_BATTLE',
      raidId: '99887766',
      battleHash: '#raid/99887766',
      bossName: 'Lvl 150 Boss',
      runNumber: 42,
      currentTurn: 1,
      currentWave: 1,
      lastCompletedStepIndex: 0,
      activeStepIndex: 1,
      totalSteps: 4,
      lastStepCode: 'summon',
      recentActions: [],
      updatedAt: Date.now() - 30_000,
    };

    const idx = BattleCheckpointService.computeResumeStepIndex(nm150Template, checkpoint, 3);
    expect(idx).toBe(2); // Jumps straight to 'auto'
  });

  it('detects preset mismatch after PC reboot when active battle belongs to a different preset', () => {
    const nm90Template: WorkflowTemplate = {
      name: 'GW NM90 - Smart Full Auto',
      questUrl: 'https://game.granbluefantasy.jp/#quest/supporter/819101/1',
      questId: '819101',
      steps: [{ code: 'smart_full_auto' }, { code: 'confirm_result' }],
    };

    const checkpointFromNm150: BattleCheckpointRecord = {
      accountId: 'acc2',
      templateId: 'gw-nm150-fa',
      templateName: nm150Template.name,
      questUrl: nm150Template.questUrl,
      questId: '819111',
      status: 'IN_BATTLE',
      raidId: '99887766',
      battleHash: '#raid/99887766',
      bossName: 'Lvl 150 Boss',
      runNumber: 42,
      currentTurn: 2,
      currentWave: 1,
      lastCompletedStepIndex: 2,
      activeStepIndex: 2,
      totalSteps: 4,
      lastStepCode: 'auto',
      recentActions: [],
      updatedAt: Date.now() - 120_000,
    };

    const liveBattle: LiveBattleSnapshot = {
      isCombat: true,
      hash: '#raid/99887766',
      raidId: '99887766',
      questId: '819111',
      bossName: 'Lvl 150 Boss',
      turn: 2,
      wave: 1,
      isDead: false,
      hasNetworkError: false,
    };

    const decision = BattleCheckpointService.evaluateResumeMatch({
      checkpoint: checkpointFromNm150,
      recentLogPreset: null,
      liveBattle,
      template: nm90Template,
      templateId: 'gw-nm90-smart',
    });

    expect(decision.canResume).toBe(false);
    expect(decision.mismatch).toBe(true);
  });

  it('matches cold-start mid-battle via questId when no checkpoint exists', () => {
    const liveBattle: LiveBattleSnapshot = {
      isCombat: true,
      hash: '#raid/55443322',
      raidId: '55443322',
      questId: '819111',
      bossName: 'Lvl 150 Boss',
      turn: 4,
      wave: 1,
      isDead: false,
      hasNetworkError: false,
    };

    const decision = BattleCheckpointService.evaluateResumeMatch({
      checkpoint: null,
      recentLogPreset: null,
      liveBattle,
      template: nm150Template,
      templateId: 'gw-nm150-fa',
    });

    expect(decision.canResume).toBe(true);
    expect(decision.startStepIndex).toBe(2);
  });

  it('recognizes connection lost errors after laptop sleep', () => {
    expect(BattleCheckpointService.isConnectionLostError(new Error('Protocol error (Runtime.evaluate): Target closed'))).toBe(true);
    expect(BattleCheckpointService.isConnectionLostError(new Error('Execution context was destroyed'))).toBe(true);
    expect(BattleCheckpointService.isConnectionLostError(new Error('Element not clickable'))).toBe(false);
  });

  it('delegates non-combat startup cleanup to combatResolution.resolveLingeringState without self-recursion', async () => {
    const fakePage: any = {
      on: () => {},
      off: () => {},
      evaluate: async () => false,
      url: () => 'https://game.granbluefantasy.jp/#mypage',
    };
    const fakeSentinel: any = {
      inspectForVerification: async () => false,
    };
    const engine = new UniversalWorkflowEngine(fakePage, fakeSentinel, nm150Template, 'acc_test');
    let lingeringCalls = 0;
    (engine as any).checkpointService = {
      inspectLiveBattle: async () => ({
        isCombat: false,
        hash: '#mypage',
        raidId: null,
        questId: null,
        bossName: null,
        turn: 1,
        wave: 1,
        isDead: false,
        hasNetworkError: false,
      }),
    };
    engine.combatResolution.resolveLingeringState = async () => {
      lingeringCalls++;
    };

    await (engine as any).prepareStartupMidBattleResume();
    expect(lingeringCalls).toBe(1);
  });
});
