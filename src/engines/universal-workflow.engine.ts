// src/engines/universal-workflow.engine.ts
// Peta file:
// - Kelas UniversalWorkflowEngine & inisialisasi state: manajemen state run dan sub-service
// - saveLiveBattleCheckpoint & prepareStartupMidBattleResume: checkpoint & pemulihan battle terputus
// - ensureViewportAndMobile: kalibrasi viewport & touch Chromium windowed/headless
// - runLoop: loop utama run, reset state per-run, fase start -> pipeline -> settlement hasil
// - executeStepPipeline & executeSingleStepInternal: eksekusi step berurutan dan dispatcher aksi
// - Bagian bawah kelas: delegasi facade ke sub-service demi kompatibilitas pemanggil lama
import { Page, HTTPResponse } from 'puppeteer-core';
import fs from 'fs';
import path from 'path';
import { SentinelWatchdog } from '../sentinel-watchdog.js';
import { config } from '../config.js';
import { AlertRelay } from '../alert-relay.js';
import { DropLogger } from './drop-logger.js';
import { goldBarTracker } from '../services/telemetry/gold-bar-tracker.service.js';
import { discordPresence } from '../relay/discord-presence.js';
import { discordDmRelay } from '../relay/discord-dm-relay.js';
import {
  setSpeedProfile,
  getSpeedProfile,
  humanizedClick,
  logNormalDelay,
  interRunHumanDelay,
  SpeedProfile
} from '../human-motor.js';
import {
  WorkflowTemplate,
  WorkflowStep,
  WorkflowRunResult,
  WorkflowSummary,
  isGuildWarWorkflowTemplate
} from '../types/workflow.types.js';
import { AccountRegistry } from '../auth/account-registry.js';
import { FinderSlotConfiguratorService } from '../services/navigation/index.js';

// Modular Universal Sub-Services
import {
  UniversalWorkflowState,
  UniversalContext,
  ScreenDiagnosticService,
  CombatResolutionService,
  CombatExecutionService,
  MilestoneSweeperService,
  QuestNavigationService,
  RoutineExecutionService,
  UniversalTelemetryService,
  StepExecutionMonitorService,
  BattleCheckpointService,
  BossIntelService,
  installUserInterventionMonitor,
  waitForUserInterventionCooldown
} from './universal/index.js';

export interface WorkflowLoopOptions {
  runs?: number;
  autoReplenishAp?: boolean;
  autoReplenishEp?: boolean;
  logPath?: string;
  onProgress?: (result: WorkflowRunResult) => void;
}

export class UniversalWorkflowEngine {
  public ctx: UniversalContext;
  public screenDiagnostic: ScreenDiagnosticService;
  public combatResolution: CombatResolutionService;
  public combatExecution: CombatExecutionService;
  public milestoneSweeper: MilestoneSweeperService;
  public questNavigation: QuestNavigationService;
  public routineExecution: RoutineExecutionService;
  public telemetry: UniversalTelemetryService;
  public stepMonitor: StepExecutionMonitorService;
  public finderSlotConfigurator: FinderSlotConfiguratorService;
  private checkpointService = new BattleCheckpointService();
  private templateId: string;
  private pendingResumeStepIndex: number | null = null;
  private reconnectDetected = false;
  private recentCheckpointActions: string[] = [];

  constructor(
    private _page: Page,
    private sentinel: SentinelWatchdog,
    private template: WorkflowTemplate,
    private accountId: string
  ) {
    this.templateId =
      String(process.env.GBF_TEMPLATE_ID || '').trim() ||
      template.name.toLowerCase().replace(/[^a-z0-9]+/g, '-');
    const accConfig = AccountRegistry.getAccountById(this.accountId);
    const playerName = accConfig?.name || this.accountId;

    const state: UniversalWorkflowState = {
      stopRequested: false,
      totalGoldBarsAccumulated: 0,
      totalEternitySandsAccumulated: 0,
      totalBlueChestsAccumulated: 0,
      totalHonorsAccumulated: 0,
      totalLootItemsAccumulated: 0,
      currentRaidId: 'N/A',
      myUserId: '',
      currentScore: 0,
      currentTurn: 1,
      joinedInCurrentBatch: 0,
      currentBatchThreshold: 3,
      latestRewardData: null,
      currentLogPath: 'logs/workflow.md',
      currentWorkflowLogPath: 'logs/workflow.md',
      currentBattleHadGoldBar: false,
      currentBattleHadEternitySand: false,
      currentBattleHadBlueChest: false,
      totalCompletedRuns: 0,
      dailyCatalogCache: null,
      totalJoinedAndClearedBattles: 0,
      lastStartFailureWasRaidLimit: false,
      lastStartFailureWasRaidWait: false,
      lastStartFailureWasMaintenance: false,
      consecutiveEmptyRaidSearches: 0,
      deadRaidIds: new Map<string, number>(),
      playerName,
      lastAttackLockoutExpires: 0,
      tripleZeroCallsThisBattle: 0,
      utopiaFieldCastTurn: null,
      raidStickerSentThisBattle: false,
      ulfhedinnCastTurnByChar: {},
      serverBattleEnded: false,
      serverBattleEndedReason: undefined,
      serverBattleEndedAt: 0,
      serverBossHp: null,
      serverBossMaxHp: null,
      currentBattleWave: 1,
      totalBattleWaves: template.waves || 1,
      currentWaveBossCount: 1,
      lastWaveAdvanceAt: 0
    };

    this.ctx = {
      page: this._page,
      sentinel: this.sentinel,
      template: this.template,
      accountId: this.accountId,
      state,
      alertRelay: new AlertRelay(),
      updatePage: (newPage: Page) => {
        this.ctx.page = newPage;
        this._page = newPage;
      }
    };

    // Initialize modular domain services
    this.screenDiagnostic = new ScreenDiagnosticService(this.ctx);
    this.combatResolution = new CombatResolutionService(this.ctx);
    this.screenDiagnostic.setCallbacks({
      resolveLingeringRaidLimit: (logPath, currentRuns) => this.resolveLingeringRaidLimit(logPath, currentRuns),
      claimPendingBattles: (logPath, currentRuns, returnUrl) => this.claimPendingBattles(logPath, currentRuns, returnUrl),
      waitForBattleToMount: (timeoutMs) => this.combatResolution.waitForBattleToMount(timeoutMs),
      resolveLingeringState: () => this.combatResolution.resolveLingeringState(),
      getReplicardStageHash: () => this.combatResolution.getReplicardStageHash(),
      waitForAndDismissReplicardStagePopups: (timeoutMs) => this.combatResolution.waitForAndDismissReplicardStagePopups(timeoutMs)
    });
    this.milestoneSweeper = new MilestoneSweeperService(this.ctx, this.combatResolution, undefined, {
      claimPendingBattles: (logPath, currentRuns, returnUrl) => this.claimPendingBattles(logPath, currentRuns, returnUrl),
      resolveLingeringRaidLimit: (logPath, currentRuns) => this.resolveLingeringRaidLimit(logPath, currentRuns)
    });

    this.finderSlotConfigurator = new FinderSlotConfiguratorService();
    this.questNavigation = new QuestNavigationService(this.ctx, {
      milestoneSweeper: this.milestoneSweeper,
      combatResolution: this.combatResolution,
      screenDiagnostic: this.screenDiagnostic,
      handleAapRecoveryModal: (autoReplenish) => this.routineExecution.handleAapRecoveryModal(autoReplenish),
      finderSlotConfigurator: this.finderSlotConfigurator
    });

    this.routineExecution = new RoutineExecutionService(this.ctx, {
      executeSingleStep: (s, num, runNum) => this.executeSingleStep(s, num, runNum)
    });

    this.stepMonitor = new StepExecutionMonitorService(this.ctx);

    this.combatExecution = new CombatExecutionService(this.ctx, {
      combatResolution: this.combatResolution,
      stepMonitor: this.stepMonitor,
      executeSingleStep: (s, num, runNum) => this.executeSingleStep(s, num, runNum),
      isManualWorkflow: () => this.isManualWorkflow(),
      observeBossTurnPayload: (payload, kind) => {
        const qId = this.template.questId ? String(this.template.questId) : null;
        this.telemetry.getBossIntel().observeTurnResponse(payload, kind, qId);
      },
    });

    this.telemetry = new UniversalTelemetryService(this.ctx, {
      isSoloQuest: () => this.isSoloQuest()
    });

    setSpeedProfile(template.speedProfile || 'fast');
    this.ctx.state.currentBatchThreshold = this.calculateNextBatchThreshold();

    this.sentinel?.setSessionContext?.({
      accountId: this.accountId,
      playerName: this.ctx.state.playerName,
      questName: this.template.name
    });

    this.telemetry.setupResponseListener();
    void installUserInterventionMonitor(this.ctx.page).catch(() => null);
  }

  // --- Dynamic property delegates for backward compatibility ---
  public get page(): Page { return this.ctx.page; }
  public set page(p: Page) { this.updatePage(p); }

  public get currentScore(): number { return this.ctx.state.currentScore; }
  public set currentScore(v: number) { this.ctx.state.currentScore = v; }

  public get currentTurn(): number { return this.ctx.state.currentTurn; }
  public set currentTurn(v: number) { this.ctx.state.currentTurn = v; }

  public get currentRaidId(): string { return this.ctx.state.currentRaidId; }
  public set currentRaidId(v: string) { this.ctx.state.currentRaidId = v; }

  public get totalGoldBarsAccumulated(): number { return this.ctx.state.totalGoldBarsAccumulated; }
  public set totalGoldBarsAccumulated(v: number) { this.ctx.state.totalGoldBarsAccumulated = v; }

  public get totalEternitySandsAccumulated(): number { return this.ctx.state.totalEternitySandsAccumulated || 0; }
  public set totalEternitySandsAccumulated(v: number) { this.ctx.state.totalEternitySandsAccumulated = v; }

  public get totalBlueChestsAccumulated(): number { return this.ctx.state.totalBlueChestsAccumulated; }
  public set totalBlueChestsAccumulated(v: number) { this.ctx.state.totalBlueChestsAccumulated = v; }

  public get totalHonorsAccumulated(): number { return this.ctx.state.totalHonorsAccumulated; }
  public set totalHonorsAccumulated(v: number) { this.ctx.state.totalHonorsAccumulated = v; }

  public get totalCompletedRuns(): number { return this.ctx.state.totalCompletedRuns; }
  public set totalCompletedRuns(v: number) { this.ctx.state.totalCompletedRuns = v; }

  public get totalJoinedAndClearedBattles(): number { return this.ctx.state.totalJoinedAndClearedBattles; }
  public set totalJoinedAndClearedBattles(v: number) { this.ctx.state.totalJoinedAndClearedBattles = v; }

  public get lastStartFailureWasRaidLimit(): boolean { return this.ctx.state.lastStartFailureWasRaidLimit; }
  public set lastStartFailureWasRaidLimit(v: boolean) { this.ctx.state.lastStartFailureWasRaidLimit = v; }

  public get lastStartFailureWasRaidWait(): boolean { return this.ctx.state.lastStartFailureWasRaidWait; }
  public set lastStartFailureWasRaidWait(v: boolean) { this.ctx.state.lastStartFailureWasRaidWait = v; }

  public get lastStartFailureWasMaintenance(): boolean { return this.ctx.state.lastStartFailureWasMaintenance; }
  public set lastStartFailureWasMaintenance(v: boolean) { this.ctx.state.lastStartFailureWasMaintenance = v; }

  public get stopRequested(): boolean { return this.ctx.state.stopRequested; }
  public set stopRequested(v: boolean) { this.ctx.state.stopRequested = v; }

  public get currentLogPath(): string { return this.ctx.state.currentLogPath; }
  public set currentLogPath(v: string) { this.ctx.state.currentLogPath = v; }

  public get currentWorkflowLogPath(): string { return this.ctx.state.currentWorkflowLogPath; }
  public set currentWorkflowLogPath(v: string) { this.ctx.state.currentWorkflowLogPath = v; }

  public get currentDropLogPath(): string | undefined { return this.ctx.state.currentDropLogPath; }
  public set currentDropLogPath(v: string | undefined) { this.ctx.state.currentDropLogPath = v; }

  public get dailyCatalogCache(): any[] | null { return this.ctx.state.dailyCatalogCache; }
  public set dailyCatalogCache(v: any[] | null) { this.ctx.state.dailyCatalogCache = v; }

  public get alertRelay(): AlertRelay { return this.ctx.alertRelay; }
  public get dropLogger(): DropLogger | undefined { return this.ctx.dropLogger; }
  public set dropLogger(dl: DropLogger | undefined) { this.ctx.dropLogger = dl; }

  public async syncInGamePlayerName(): Promise<string> {
    return await this.telemetry.syncInGamePlayerName();
  }

  public updatePage(newPage: Page): void {
    this.telemetry.detachResponseListener();
    this.ctx.updatePage(newPage);
    this.screenDiagnostic.updatePage(newPage);
    this.telemetry.setupResponseListener();
    void installUserInterventionMonitor(newPage).catch(() => null);
    void this.ensureViewportAndMobile().catch(() => null);
    this.reconnectDetected = true;
    console.log(`[Workflow] [${this.accountId}] 🔄 Koneksi browser pulih setelah sleep/disconnect. Menyiapkan pemulihan titik terakhir...`);
  }

  // [Fixed] Bagian ini mengatur penyimpanan checkpoint battle dan pemulihan saat resume/disconnect.
  // Verifikasi: tests/unit/battle-checkpoint.test.ts
  private async saveLiveBattleCheckpoint(
    runNumber: number,
    activeStepIndex: number,
    lastCompletedStepIndex: number
  ): Promise<void> {
    try {
      const live = await this.checkpointService.inspectLiveBattle(this.page);
      const step = this.template.steps[activeStepIndex];
      const stepCode = step ? String(step.code || step.action || '') : null;
      BattleCheckpointService.saveCheckpoint({
        accountId: this.accountId,
        templateId: this.templateId,
        templateName: this.template.name,
        questUrl: this.template.questUrl || '',
        questId:
          live.questId ||
          (this.template.questId ? String(this.template.questId) : null) ||
          BattleCheckpointService.extractQuestIdFromUrl(this.template.questUrl),
        status: 'IN_BATTLE',
        raidId: live.raidId || (this.ctx.state.currentRaidId && this.ctx.state.currentRaidId !== 'N/A' ? this.ctx.state.currentRaidId : null),
        battleHash: live.hash || null,
        bossName: live.bossName || this.template.targetEnemy || null,
        runNumber,
        currentTurn: live.turn || this.ctx.state.currentTurn || 1,
        currentWave: live.wave || 1,
        lastCompletedStepIndex,
        activeStepIndex,
        totalSteps: this.template.steps.length,
        lastStepCode: stepCode,
        recentActions: this.recentCheckpointActions.slice(-8),
        updatedAt: Date.now(),
      });
    } catch {}
  }

  private async prepareStartupMidBattleResume(): Promise<void> {
    try {
      if (await this.sentinel.inspectForVerification()) {
        console.warn('[Workflow] 🛑 CAPTCHA detected on startup. Pausing mid-battle resume until user solves CAPTCHA...');
        await this.sentinel.assertSafe();
        if (this.ctx.state.stopRequested) return;
      }

      const clickedRestartModal = await this.page.evaluate(() => {
        const pop = document.querySelector('.popRestartQuest, .pop-usual.pop-show, .pop-usual');
        if (pop && (pop as HTMLElement).offsetParent !== null) {
          const txt = String(pop.textContent || '').toLowerCase();
          if (txt.includes('in progress') || txt.includes('再開') || txt.includes('続ける') || pop.classList.contains('popRestartQuest')) {
            const ok = pop.querySelector('.btn-usual-ok, .btn-ok, .btn-settle') as HTMLElement | null;
            if (ok && ok.offsetParent !== null) {
              ok.click();
              return true;
            }
          }
        }
        return false;
      }).catch(() => false);

      if (clickedRestartModal) {
        await this.combatResolution.waitForBattleToMount(10000);
      }

      let liveBattle = await this.checkpointService.inspectLiveBattle(this.page);
      if (liveBattle.hasNetworkError) {
        console.log(`[Workflow] [${this.accountId}] 🔄 Network error popup detected on startup. Reloading page...`);
        await this.checkpointService.dismissNetworkErrorAndReload(this.page);
        await this.combatResolution.waitForBattleToMount(8000);
        liveBattle = await this.checkpointService.inspectLiveBattle(this.page);
      }

      if (liveBattle.isCombat && !liveBattle.isDead) {
        const checkpoint = BattleCheckpointService.readCheckpoint(this.accountId);
        const recentLogPreset = BattleCheckpointService.readRecentWorkflowLogPreset(this.accountId);
        const decision = BattleCheckpointService.evaluateResumeMatch({
          checkpoint,
          recentLogPreset,
          liveBattle,
          template: this.template,
          templateId: this.templateId,
        });

        if (decision.canResume) {
          console.log(
            `[Workflow] [Resume] ✅ ${decision.reason}. Melanjutkan battle aktif (Turn ${liveBattle.turn || 1}, Boss: ${liveBattle.bossName || 'Unknown'}) dari Step ${decision.startStepIndex + 1}/${this.template.steps.length}.`
          );
          this.pendingResumeStepIndex = decision.startStepIndex;
          this.recentCheckpointActions = checkpoint?.recentActions ? [...checkpoint.recentActions] : [];
          return;
        }

        console.log(
          `[Workflow] [Resume] ⚠️ ${decision.reason}. Membersihkan battle lama sebelum memulai preset "${this.template.name}"...`
        );
        await this.combatResolution.resolveLingeringState();
        BattleCheckpointService.markCompleted(this.accountId);
        return;
      }

      await this.combatResolution.resolveLingeringState();
    } catch {
      await this.combatResolution.resolveLingeringState();
    }
  }

  public async ensureViewportAndMobile(): Promise<void> {
    try {
      if (config.isProduction) {
        await this.page.setViewport({
          width: 400,
          height: 640,
          isMobile: false,
          hasTouch: true,
          deviceScaleFactor: 1.5
        });
        return;
      }

      // Mode lokal (Windowed maupun Headless) sudah membuka window 600x960 dengan zoom host 150%,
      // sehingga override viewport dibersihkan agar tidak terjadi zoom ganda saat awal start maupun recycle tab.
      const rawClient = (this.page as any)._client;
      const client = typeof rawClient === 'function' ? rawClient.call(this.page) : rawClient;
      if (client && typeof client.send === 'function') {
        await client.send('Emulation.clearDeviceMetricsOverride').catch(() => null);
        await client.send('Emulation.setTouchEmulationEnabled', { enabled: true }).catch(() => null);
      }
    } catch {
      // In mock tests or disconnected pages
    }
  }

  public requestStop(): void {
    this.ctx.state.stopRequested = true;
    console.log(`[Workflow] 🛑 Stop requested for engine (${this.template.name}).`);
  }

  private setupResponseListener(): void {
    this.telemetry.setupResponseListener();
    void installUserInterventionMonitor(this.ctx.page).catch(() => null);
  }

  public extractTurnDamage(data: any): number {
    return CombatResolutionService.extractTurnDamage(data);
  }

  public static extractTurnDamage(data: any): number {
    return CombatResolutionService.extractTurnDamage(data);
  }

  public checkForGoldBarDrop(payload: any): boolean {
    return this.telemetry.checkForGoldBarDrop(payload);
  }

  public checkForEternitySandDrop(payload: any): boolean {
    return this.telemetry.checkForEternitySandDrop(payload);
  }

  public checkForBlueChestDrop(payload: any): boolean {
    return this.telemetry.checkForBlueChestDrop(payload);
  }

  public async captureCleanLootProof(
    raidId?: string,
    itemType: 'gold-bar' | 'eternity-sand' = 'gold-bar'
  ): Promise<{ buffer?: Buffer; path: string }> {
    return await this.telemetry.captureCleanLootProof(raidId, itemType);
  }

  public async broadcastGoldBarFound(overrideRaidId?: string): Promise<void> {
    return await this.telemetry.broadcastGoldBarFound(overrideRaidId);
  }

  public async broadcastEternitySandFound(overrideRaidId?: string): Promise<void> {
    return await this.telemetry.broadcastEternitySandFound(overrideRaidId);
  }

  private calculateNextBatchThreshold(): number {
    if (this.template.batchClaimSize && this.template.batchClaimSize > 0) {
      return Math.min(3, Math.max(1, this.template.batchClaimSize));
    }
    const min = Math.max(1, Math.min(this.template.minBatchClaim || 2, 3));
    const max = Math.max(min, Math.min(this.template.maxBatchClaim || 3, 3));
    return Math.floor(Math.random() * (max - min + 1)) + min;
  }

  // Bagian ini mengatur loop run utama, reset state per-run, dan fase start -> pipeline -> settlement hasil.
  public async runLoop(options: WorkflowLoopOptions = {}): Promise<WorkflowSummary> {
    const {
      runs = this.template.defaultRuns || 100,
      autoReplenishAp = this.template.autoElixir !== false,
      autoReplenishEp = this.template.autoBerry !== false,
      logPath = this.template.logPath,
      onProgress
    } = options;

    const startTime = Date.now();
    let totalCompleted = 0;
    this.ctx.state.stopRequested = false;
    this.ctx.state.totalGoldBarsAccumulated = 0;
    this.ctx.state.totalEternitySandsAccumulated = 0;
    this.ctx.state.totalHonorsAccumulated = 0;
    this.ctx.state.totalLootItemsAccumulated = 0;
    this.ctx.state.joinedInCurrentBatch = 0;
    this.ctx.state.totalJoinedAndClearedBattles = 0;
    this.ctx.state.lastStartFailureWasRaidLimit = false;
    this.ctx.state.lastStartFailureWasRaidWait = false;
    this.ctx.state.lastStartFailureWasMaintenance = false;
    this.ctx.state.consecutiveEmptyRaidSearches = 0;

    await this.syncInGamePlayerName();

    const isAssistRaid = this.template.questUrl.includes('assist');

    let dropLogPath: string | undefined = logPath || this.template.logPath;
    if (!dropLogPath) {
      const lowerName = this.template.name.toLowerCase();
      if (lowerName.includes('akasha') || this.template.raidSlot === 3) {
        dropLogPath = 'logs/gb-akasha.md';
      } else if (lowerName.includes('pbhl') || this.template.raidSlot === 4) {
        dropLogPath = 'logs/gb-pbhl.md';
      } else if (lowerName.includes('go') || lowerName.includes('grand order') || this.template.raidSlot === 2) {
        dropLogPath = 'logs/gb-go.md';
      } else if (isAssistRaid) {
        dropLogPath = 'logs/gb-farm.md';
      }
    }

    const workflowSlug = this.template.name.toLowerCase().replace(/[^a-z0-9]/g, '-');
    const workflowLogPath = `logs/workflow-${this.accountId}-${workflowSlug}.md`;
    this.ctx.state.currentWorkflowLogPath = workflowLogPath;
    this.ctx.state.currentDropLogPath = dropLogPath;
    const activeLogPath = dropLogPath || workflowLogPath;
    this.ctx.state.currentLogPath = activeLogPath;

    if (dropLogPath) {
      this.ensureLogDirExists(dropLogPath);
      this.ctx.dropLogger = new DropLogger(path.resolve(process.cwd(), dropLogPath), this.template.name);
      const initialStats = this.ctx.dropLogger.getStats();
      console.log(`[Workflow] Drop Logger active: ${dropLogPath} (${initialStats.totalBattles} historical battles, ${initialStats.blueChests} Blue Chests, ${initialStats.goldBars} Gold Bars, dry streak: ${initialStats.currentDryStreak} ${initialStats.dryStreakMode === 'blue_chest' ? 'blue chests' : 'battles'})`);

      discordPresence.updateStatus({
        raidName: this.template.name,
        runNumber: initialStats.totalBattles + 1,
        totalRuns: runs === Infinity ? undefined : runs,
        goldBars: initialStats.goldBars,
        goldBarsToday: initialStats.goldBarsToday,
        goldBarsSession: 0,
        blueChests: initialStats.blueChests,
        dryStreak: initialStats.currentDryStreak,
        dryStreakMode: initialStats.dryStreakMode,
        status: 'Searching',
        accountId: this.accountId
      }, true);
    }

    this.ensureLogDirExists(workflowLogPath);

    console.log(`\n========================================================================`);
    console.log(`     Universal Workflow Engine: ${this.template.name}`);
    console.log(`     Account:                   [${this.accountId}]`);
    console.log(`========================================================================`);
    console.log(`Target Runs:          ${runs === Infinity ? 'Continuous / Loop (Ctrl+C to stop)' : runs}`);
    console.log(`Quest URL:            ${this.template.questUrl}`);
    console.log(`Mode:                 ${isAssistRaid ? 'Multi-Raid Assist / Backup Farmer' : 'Single Quest / Supporter Runner'}`);
    console.log(`Total Steps:          ${this.template.steps.length}`);
    console.log(`Speed Profile:        ${(this.template.speedProfile || 'fast').toUpperCase()}`);
    console.log(`Human Motor:          ${this.template.humanMotor !== false ? 'Enabled (Gaussian Jitter & Log-Normal Delays)' : 'Disabled'}`);
    console.log(`Stop on CAPTCHA:      ${this.template.stopOnCaptcha !== false ? 'Enabled (Hard-Freeze & Alert)' : 'Disabled'}`);
    console.log(`Auto Half-Elixir:     ${autoReplenishAp ? 'Enabled' : 'Disabled'}`);
    console.log(`Auto Soul-Berry:      ${autoReplenishEp ? 'Enabled' : 'Disabled'}`);
    if (isAssistRaid) {
      console.log(`Batch Claim Window:   Randomized ${this.template.minBatchClaim || 3} - ${this.template.maxBatchClaim || 5} raids (First batch: ${this.ctx.state.currentBatchThreshold})`);
    }
    if (dropLogPath) {
      console.log(`Drop Log (Gold Bars): ${dropLogPath}`);
    }
    console.log(`Workflow Log:         ${workflowLogPath}`);
    console.log(`========================================================================\n`);

    await this.prepareStartupMidBattleResume();

    const shouldCheckPendingBattles = isAssistRaid && !this.isSoloQuest() && !this.isGuildWarQuest();
    if (shouldCheckPendingBattles) {
      console.log('[Workflow] 🛡️ Verifying zero pending/unclaimed battles exist before starting runs...');
      await this.milestoneSweeper.claimPendingBattles(activeLogPath, 0, this.template.questUrl);
    }

    let consecutiveStartFailures = 0;
    const MAX_START_FAILURES = 5;
    const rawStopAtMs = Number(process.env.GBF_STOP_AT_MS || 0);
    const stopAtMs = Number.isFinite(rawStopAtMs) && rawStopAtMs > 0 ? rawStopAtMs : 0;
    const stopSignalFile = String(process.env.GBF_STOP_SIGNAL_FILE || '').trim();
    const isGracefulStopSignaled = (): boolean => Boolean(stopSignalFile && fs.existsSync(stopSignalFile));
    this.sentinel?.setStopChecker?.(() => this.ctx.state.stopRequested || isGracefulStopSignaled());

    try {
      while (totalCompleted < runs && !this.ctx.state.stopRequested) {
      if (isGracefulStopSignaled()) {
        console.log(`[Workflow] 🛑 Graceful stop requested before starting Run ${totalCompleted + 1}. Stopping cleanly.`);
        break;
      }
      if (stopAtMs > 0 && Date.now() >= stopAtMs) {
        console.log(`[Workflow] ⏱️ Duration limit reached before starting Run ${totalCompleted + 1}. Stopping gracefully.`);
        break;
      }
      const runNumber = totalCompleted + 1;
      const runStart = Date.now();
      if (shouldCheckPendingBattles && this.ctx.state.joinedInCurrentBatch >= this.ctx.state.currentBatchThreshold) {
        console.log(`\n[Workflow] Batch claim threshold (${this.ctx.state.currentBatchThreshold}) reached. Claiming pending battles...`);
        await this.milestoneSweeper.claimPendingBattles(activeLogPath, totalCompleted);
        this.ctx.state.joinedInCurrentBatch = 0;
        this.ctx.state.currentBatchThreshold = this.calculateNextBatchThreshold();
        console.log(`[Workflow] Next pending claim scheduled in ${this.ctx.state.currentBatchThreshold} raids.\n`);
      }

      // Ensure per-run state is clean even if claimPendingBattles ran above
      this.ctx.state.currentScore = 0;
      this.ctx.state.currentTurn = 1;
      this.ctx.state.currentBattleHadGoldBar = false;
      this.ctx.state.currentBattleHadEternitySand = false;
      this.ctx.state.currentBattleHadBlueChest = false;
      this.ctx.state.totalCompletedRuns = totalCompleted;
      this.ctx.state.tripleZeroCallsThisBattle = 0;
      this.ctx.state.utopiaFieldCastTurn = null;
      this.ctx.state.serverBattleEnded = false;
      this.ctx.state.serverBattleEndedReason = undefined;
      this.ctx.state.serverBattleEndedAt = 0;
      this.ctx.state.serverBossHp = null;
      this.ctx.state.serverBossMaxHp = null;
      this.ctx.state.currentBattleWave = 1;
      this.ctx.state.totalBattleWaves = this.template.waves || 1;
      this.ctx.state.currentWaveBossCount = 1;
      this.ctx.state.lastWaveAdvanceAt = 0;

      if (this.ctx.state.stopRequested) break;

      console.log(`------------------------------------------------------------------------`);
      console.log(`[${this.accountId}] [Run ${runNumber}] Initiating Workflow Run...`);
      console.log(`------------------------------------------------------------------------`);

      this.sentinel?.setSessionContext?.({
        accountId: this.accountId,
        questName: this.template.name,
        runNumber: runNumber,
      });

      discordPresence.updateStatus({
        raidName: this.template.name,
        runNumber,
        totalRuns: runs === Infinity ? undefined : runs,
        goldBars: this.ctx.state.totalGoldBarsAccumulated,
        blueChests: this.ctx.state.totalBlueChestsAccumulated,
        status: isAssistRaid ? 'Searching' : 'Starting',
        accountId: this.accountId
      }, true);

      // Phase 1: Navigation / Supporter selection (or direct mid-battle checkpoint resume)
      let started = false;
      let resumeStartStep = 0;
      if (this.pendingResumeStepIndex !== null) {
        const live = await this.checkpointService.inspectLiveBattle(this.page);
        if (live.isCombat && !live.isDead) {
          started = true;
          resumeStartStep = this.pendingResumeStepIndex;
        }
        this.pendingResumeStepIndex = null;
      }

      if (!started) {
        if (this.template.mode === 'routine') {
          started = true;
          if (this.template.questUrl) {
            await this.routineExecution.navigateIfNeeded(this.template.questUrl);
          }
        } else {
          try {
            started = await this.questNavigation.selectSupporterAndStartQuest(autoReplenishAp, autoReplenishEp, activeLogPath, totalCompleted);
          } catch (startErr: any) {
            console.warn(`[Workflow] Error during quest navigation: ${startErr.message}`);
            if (String(startErr?.message || '').includes('timed out') && typeof (this.page as any)?.__recycleTab === 'function') {
              console.warn('[Workflow] ♻️ Protocol timeout during quest navigation. Recycling browser tab to clear wedged renderer...');
              await (this.page as any).__recycleTab(this.template.questUrl).catch(() => null);
            }
            started = false;
          }
        }
      }

      if (!started) {
        if (this.ctx.state.lastStartFailureWasRaidLimit) {
          console.log(`[Workflow] Recovered from 3-raid backup limit via passive wait cycle. Resuming runs immediately...`);
          consecutiveStartFailures = 0;
          this.ctx.state.lastStartFailureWasRaidLimit = false;
          continue;
        }

        if (this.ctx.state.lastStartFailureWasRaidWait || this.ctx.state.lastStartFailureWasMaintenance) {
          consecutiveStartFailures = 0;
          this.ctx.state.lastStartFailureWasRaidWait = false;
          this.ctx.state.lastStartFailureWasMaintenance = false;
          continue;
        }

        consecutiveStartFailures++;
        console.warn(`[Workflow] Quest launch failed on Run ${runNumber} (Failure ${consecutiveStartFailures}/${MAX_START_FAILURES}).`);

        const recovery = await this.screenDiagnostic.diagnoseAndRecoverQuestStart(
          runNumber,
          autoReplenishAp,
          autoReplenishEp,
          activeLogPath,
          totalCompleted
        );

        if (recovery.recovered) {
          console.log(`[Workflow] Self-healing diagnostic successfully recovered obstruction (${recovery.condition}). Retrying run immediately...`);
          consecutiveStartFailures = 0;
          await logNormalDelay(600, 0.15);
          continue;
        }

        if (recovery.isFatal) {
          console.error(`[Workflow] ❌ Unrecoverable screen condition encountered (${recovery.condition}): ${recovery.reason}. Aborting loop.`);
          break;
        }

        if (consecutiveStartFailures >= MAX_START_FAILURES) {
          console.error(`[Workflow] Aborting: Quest failed to launch ${MAX_START_FAILURES} consecutive times.`);
          break;
        }

        await logNormalDelay(1500, 0.2);
        continue;
      }

      consecutiveStartFailures = 0;
      this.ctx.state.joinedInCurrentBatch++;
      this.ctx.state.totalJoinedAndClearedBattles++;

      discordPresence.updateStatus({
        raidName: this.template.name,
        runNumber,
        totalRuns: runs === Infinity ? undefined : runs,
        goldBars: this.ctx.state.totalGoldBarsAccumulated,
        blueChests: this.ctx.state.totalBlueChestsAccumulated,
        status: this.template.mode === 'routine' ? 'Routine Running' : 'In Combat',
        accountId: this.accountId
      }, true);

      // Phase 2: Execute step pipeline
      const pipelineSuccess = await this.executeStepPipeline(runNumber, resumeStartStep);

      // Phase 3: Result settlement & rewards processing (combat mode only)
      if (this.template.mode !== 'routine') {
        const hasConfirmResultStep = this.template.steps.some(s => (s.code || s.action) === 'confirm_result');
        const isEnded = await this.combatResolution.isBattleEnded();
        if (!isEnded) {
          const isAssist = this.template.questUrl?.includes('assist') || (this.template.raidSlots && this.template.raidSlots.length > 0);
          if (!isAssist) {
            await this.combatExecution.ensureBattleConcluded(10);
          }
        }
        if (!hasConfirmResultStep || !(this.ctx.state as any).confirmResultExecuted) {
          await this.combatResolution.handleConfirmResult();
        }
        await this.combatResolution.syncCurrentHonors();
        this.ctx.state.totalHonorsAccumulated += this.ctx.state.currentScore;
      }

      totalCompleted++;
      this.ctx.state.totalCompletedRuns = totalCompleted;
      BattleCheckpointService.markCompleted(this.accountId);
      this.recentCheckpointActions = [];

      if (this.ctx.state.stopRequested) {
        console.log(`[Workflow] 🏁 Stop requested (completed ${totalCompleted} run(s)). Concluding workflow.`);
        break;
      }

      const runDuration = Date.now() - runStart;
      const runAudit = this.ctx.state.lastRunAuditReport || undefined;

      const result: WorkflowRunResult = {
        runNumber,
        durationMs: runDuration,
        status: pipelineSuccess ? 'SUCCESS' : 'FAILED',
        supporterName: 'N/A',
        honors: this.ctx.state.currentScore,
        message: `Cleared in ${(runDuration / 1000).toFixed(1)}s. Honors: ${this.ctx.state.currentScore.toLocaleString()} pt`,
        perfectExecution: runAudit ? runAudit.perfectExecution : pipelineSuccess,
        stepAudit: runAudit
      };

      if (this.ctx.dropLogger) {
        this.ctx.dropLogger.logBattle({
          raidId: this.ctx.state.currentRaidId || 'N/A',
          turns: this.ctx.state.currentTurn,
          honors: this.ctx.state.currentScore,
          targetMet: (!this.template.targetScore || this.ctx.state.currentScore >= this.template.targetScore),
          hasGoldBar: this.ctx.state.currentBattleHadGoldBar,
          hasEternitySand: this.ctx.state.currentBattleHadEternitySand,
          hasBlueChest: this.ctx.state.currentBattleHadBlueChest
        });
      }

      this.appendRunLog(workflowLogPath, result);
      if (onProgress) onProgress(result);

      // Phase 4: 5-Battle Milestone Unclaimed Sweep (strictly disabled for Guild War / Unite & Fight and Solo quests)
      if (shouldCheckPendingBattles && this.template.mode !== 'routine') {
        await this.milestoneSweeper.checkFiveBattleMilestone(activeLogPath, totalCompleted);
      }

      if (this.ctx.dropLogger) {
        const stats = this.ctx.dropLogger.getStats();
        discordPresence.updateStatus({
          raidName: this.template.name,
          runNumber: stats.totalBattles,
          totalRuns: runs === Infinity ? undefined : runs,
          goldBars: stats.goldBars,
          goldBarsToday: stats.goldBarsToday,
          goldBarsSession: this.ctx.state.totalGoldBarsAccumulated,
          blueChests: stats.blueChests,
          dryStreak: stats.currentDryStreak,
          dryStreakMode: stats.dryStreakMode,
          status: 'Searching',
          accountId: this.accountId
        }, true);
      } else {
        discordPresence.updateStatus({
          raidName: this.template.name,
          runNumber: totalCompleted,
          totalRuns: runs === Infinity ? undefined : runs,
          goldBars: this.ctx.state.totalGoldBarsAccumulated,
          blueChests: this.ctx.state.totalBlueChestsAccumulated,
          status: 'Searching',
          accountId: this.accountId
        }, true);
      }

      console.log(`[Run ${runNumber}] Completed in ${(runDuration / 1000).toFixed(1)}s | Honors: ${this.ctx.state.currentScore.toLocaleString()} pt | Overall: ${totalCompleted}/${runs === Infinity ? '∞' : runs} runs`);

      if (isGracefulStopSignaled()) {
        console.log(`[Workflow] 🛑 Graceful stop requested: Run ${runNumber} and result screen completed. Stopping cleanly without starting a new loop.`);
        break;
      }

      if (stopAtMs > 0 && Date.now() >= stopAtMs) {
        console.log(`[Workflow] ⏱️ Duration limit reached after completing Run ${runNumber}. Stopping gracefully without starting a new battle.`);
        break;
      }

      // Proactive Renderer Memory Hygiene: Recycle tab every 50 runs to flush V8 heap & SwiftShader WebGL buffers
      if (
        totalCompleted > 0 &&
        totalCompleted % 50 === 0 &&
        totalCompleted < runs &&
        !this.ctx.state.stopRequested &&
        typeof (this.page as any)?.__recycleTab === 'function'
      ) {
        console.log(`[Workflow] ♻️ Proactive memory hygiene at Run ${totalCompleted}: Recycling GBF tab to flush renderer heap...`);
        await (this.page as any).__recycleTab(this.template.questUrl).catch(() => null);
      }

      // Human motor inter-run randomize delay across all workflows
      const customInterRun = this.template.interRunDelayMs ?? this.template.delayBetweenRunsMs;
      await interRunHumanDelay({
        speedProfile: (this.template.speedProfile || getSpeedProfile() || 'fast') as SpeedProfile,
        customDelayMs: customInterRun,
        humanMotor: this.template.humanMotor !== false
      });
      }
    } finally {
      this.sentinel?.setStopChecker?.(null);
    }

    const totalDurationMs = Date.now() - startTime;
    return {
      templateName: this.template.name,
      accountId: this.accountId,
      totalRunsCompleted: totalCompleted,
      totalDurationMs,
      averageDurationSec: totalCompleted > 0 ? (totalDurationMs / totalCompleted) / 1000 : 0,
      logPath: this.ctx.state.currentLogPath,
      totalPerfectRuns: this.ctx.state.totalPerfectRuns || 0,
      totalStepRetries: this.ctx.state.totalStepRetries || 0,
      totalFailedSteps: this.ctx.state.totalFailedSteps || 0
    };
  }

  // Bagian ini mengatur eksekusi step berurutan, reset state awal pipeline, dan guard early-exit saat boss mati.
  private async executeStepPipeline(runNumber: number, startStepIndex = 0): Promise<boolean> {
    this.ctx.state.currentScore = 0;
    this.ctx.state.currentTurn = 1;
    (this.ctx.state as any).confirmResultExecuted = false;
    (this.ctx.state as any).lastTapReadyAttackConfirmedAt = 0;
    this.stepMonitor.beginRun(runNumber);
    if (startStepIndex === 0) {
      this.recentCheckpointActions = [];
      this.ctx.state.tripleZeroCallsThisBattle = 0;
      this.ctx.state.utopiaFieldCastTurn = null;
      this.ctx.state.raidStickerSentThisBattle = false;
      this.ctx.state.ulfhedinnCastTurnByChar = {};
    }
    await this.saveLiveBattleCheckpoint(runNumber, startStepIndex, startStepIndex - 1);
    let recoveryAttempts = 0;
    const MAX_RECOVERIES = 3;

    try {
      const firstStepAction = this.template.steps[0]?.code || this.template.steps[0]?.action;
      if (this.template.mode !== 'routine' && firstStepAction !== 'tap_ready') {
        await this.combatResolution.ensureInitialCombatReady();
        const domMarkers = await BossIntelService.inspectDomHpBarMarkers(this.page);
        if (domMarkers.length > 0) {
          this.telemetry.getBossIntel().mergeDomMarkers(domMarkers);
        }
        if (startStepIndex === 0) {
          await this.combatExecution.sendBattleStartRaidSticker();
        }
      }

      for (let i = startStepIndex; i < this.template.steps.length; i++) {
        const step = this.template.steps[i];
        this.ctx.state.activeStepNum = i + 1;
        if (this.ctx.state.stopRequested) return false;

        await this.saveLiveBattleCheckpoint(runNumber, i, i - 1);

        if (this.template.stopOnCaptcha !== false) {
          await this.sentinel.assertSafe();
        }

        if (!this.isManualWorkflow() && !this.isSoloQuest() && this.template.honorGuard !== false && this.template.targetScore && this.ctx.state.currentScore >= this.template.targetScore) {
          console.log(`[Run ${runNumber}] Target score reached (${this.ctx.state.currentScore.toLocaleString()} >= ${this.template.targetScore.toLocaleString()} pt). Terminating combat pipeline early.`);
          return true;
        }

        if (step.code === 'exit_if_score' || step.action === 'exit_if_score') {
          if (this.isSoloQuest()) {
            const enemy = await this.combatResolution.getAndLogEnemyHp();
            if (enemy?.isDefeated || enemy?.currentHp === 0 || (await this.combatResolution.isBattleEnded())) {
              console.log(`[Run ${runNumber}] 🏁 Solo Boss Defeated (evaluated at exit_if_score). Exiting combat pipeline early.`);
              return true;
            }
            console.log(`[Run ${runNumber}] Solo Boss still active (${enemy ? `${enemy.hpPct}% HP` : 'unknown'}). Continuing pipeline...`);
            continue;
          }
          await this.combatResolution.syncCurrentHonors();
          const threshold = step.targetScore || this.template.targetScore || 1500000;
          if (this.ctx.state.currentScore >= threshold) {
            console.log(`[Run ${runNumber}] Honor threshold met (${this.ctx.state.currentScore.toLocaleString()} >= ${threshold.toLocaleString()} pt). Exiting combat pipeline early.`);
            return true;
          }
          console.log(`[Run ${runNumber}] Current honors (${this.ctx.state.currentScore.toLocaleString()} pt) below threshold (${threshold.toLocaleString()} pt). Continuing pipeline...`);
          continue;
        }

        if (step.code === 'exit_if_dead' || step.action === 'exit_if_dead') {
          const enemy = await this.combatResolution.getAndLogEnemyHp();
          if (enemy?.isDefeated || enemy?.currentHp === 0 || (await this.combatResolution.isBattleEnded())) {
            console.log(`[Run ${runNumber}] 🏁 Enemy defeated. Exiting combat pipeline early.`);
            return true;
          }
          console.log(`[Run ${runNumber}] Enemy still active (${enemy ? `${enemy.hpPct}% HP` : 'unknown'}). Continuing pipeline...`);
          continue;
        }

        if (step.code === 'exit_if_hp' || step.action === 'exit_if_hp') {
          const enemy = await this.combatResolution.getAndLogEnemyHp();
          const threshold = step.targetHpPct ?? step.targetHp ?? 0;
          if (enemy && (enemy.isDefeated || enemy.hpPct <= threshold)) {
            console.log(`[Run ${runNumber}] 🏁 Enemy HP threshold met (${enemy.hpPct}% <= ${threshold}%). Exiting combat pipeline early.`);
            return true;
          }
          console.log(`[Run ${runNumber}] Enemy HP (${enemy ? `${enemy.hpPct}%` : 'unknown'}) above threshold (${threshold}%). Continuing pipeline...`);
          continue;
        }

        const stepAction = step.code || step.action;
        const prevStep = i > 0 ? this.template.steps[i - 1] : null;
        const prevAction = prevStep ? (prevStep.code || prevStep.action) : null;
        const isWait = stepAction === 'wait' || stepAction === 'wait_random' || stepAction === 'wait_randomize';
        const isWaitWave = stepAction === 'wait_wave' || stepAction === 'wait_for_wave' || stepAction === 'wait_full_load';
        const isBack = stepAction === 'back';
        const isPostBattleCleanup = stepAction === 'reload' || stepAction === 'f5' || stepAction === 'confirm_result' || stepAction === 'dismiss_popups';
        const hasWaveGating = (step.waitForWave && step.waitForWave > 1) || ((step as any).wave && (step as any).wave > 1);
        const isConfirmedTapReadyAttack =
          stepAction === 'attack' &&
          prevAction === 'tap_ready' &&
          Number((this.ctx.state as any).lastTapReadyAttackConfirmedAt || 0) > 0;

        // Do NOT prematurely abort combat pipeline if:
        // 1. Current step is a wait step (waiting for animation or stage transition)
        // 2. Current step is 'back' or previous step was 'back' (client is actively transitioning stage 1 -> stage 2)
        // 3. Current step explicitly targets a future wave (e.g. Wave 2)
        // 4. Current step is a post-tap_ready attack confirmation step where tap_ready already confirmed the attack
        const skipEarlyExitCheck = isWait || isWaitWave || isBack || (prevAction === 'back') || hasWaveGating || isConfirmedTapReadyAttack;

        if (this.template.mode !== 'routine' && i > 0 && !skipEarlyExitCheck) {
          if (await this.combatResolution.isBattleEnded()) {
            if (!isPostBattleCleanup) {
              await this.combatResolution.syncCurrentHonors();
              console.log(`[Run ${runNumber}] Battle concluded before Step ${i + 1} (${stepAction}). Exiting combat pipeline early. Final Honors: ${this.ctx.state.currentScore.toLocaleString()} pt.`);
              return true;
            }
          }
        }

        if (this.isSoloQuest() && i > 0 && !skipEarlyExitCheck) {
          if (!isPostBattleCleanup && (await this.combatResolution.isBattleEnded())) {
            console.log(`[Run ${runNumber}] 🏁 Solo Boss Defeated before Step ${i + 1} (${stepAction}). Exiting combat pipeline early.`);
            return true;
          }
        }

        if (this.template.mode !== 'routine' && i > 0 && this.template.honorGuard !== false && this.template.targetScore && this.ctx.state.currentScore >= this.template.targetScore) {
          const stepAction = step.code || step.action;
          const isDamagingOrCombatAction = stepAction === 'attack' || stepAction === 'tap_ready' || stepAction === 'skill' || stepAction === 'summon' || stepAction === 'quick_call' || stepAction === 'smart_full_auto' || stepAction === 'repeat';
          if (isDamagingOrCombatAction) {
            console.log(`[Run ${runNumber}] Target score satisfied (${this.ctx.state.currentScore.toLocaleString()} >= ${this.template.targetScore.toLocaleString()} pt). Skipping combat Step ${i + 1} (${stepAction}).`);
            continue;
          }
        }

        // Pre-Combat Action HP Cutoff Guard (e.g. Siete HL 10% trigger threshold where HP <= 12% means attacks yield no honors)
        const raidExitHpThreshold = this.template.exitIfHpPct ?? (
          (!this.isSoloQuest() && (this.template.targetEnemy === 'Seofon' || String(this.template.targetRaidQuestId) === '305411')) ? 12 : undefined
        );

        if (raidExitHpThreshold !== undefined && i > 0 && !skipEarlyExitCheck) {
          const isCombatAction = stepAction === 'attack' || stepAction === 'tap_ready' || stepAction === 'repeat' || stepAction === 'smart_full_auto';
          if (isCombatAction) {
            const enemy = await this.combatResolution.getAndLogEnemyHp();
            if (enemy && (enemy.isDefeated || enemy.hpPct <= raidExitHpThreshold)) {
              console.log(`[Run ${runNumber}] 🏁 Raid HP cutoff reached (${enemy.hpPct.toFixed(1)}% <= ${raidExitHpThreshold}%). Ineffective to attack further; exiting combat pipeline early to check another raid.`);
              return true;
            }
          }
        }

        if (stepAction === 'confirm_result') {
          let hpCutoffReached = false;
          if (raidExitHpThreshold !== undefined) {
            const enemy = await this.combatResolution.getAndLogEnemyHp();
            if (enemy && (enemy.isDefeated || enemy.hpPct <= raidExitHpThreshold)) {
              hpCutoffReached = true;
            }
          }
          if (!this.isSoloQuest() && !hpCutoffReached && this.template.honorGuard !== false && this.template.targetScore && this.ctx.state.currentScore < this.template.targetScore) {
            await this.combatExecution.ensureMinimumHonors(this.template.targetScore);
          }
        }

        console.log(`[Run ${runNumber}] Step ${i + 1}/${this.template.steps.length}: ${step.code || step.action}${step.waitForNetwork ? ` (awaiting ${step.waitForNetwork})` : ''}`);

        let success = false;
        let caughtStepError: any = null;
        try {
          success = await this.executeSingleStep(step, i + 1, runNumber);
        } catch (stepErr: any) {
          caughtStepError = stepErr;
          success = false;
        }

        if ((this.reconnectDetected || (caughtStepError && BattleCheckpointService.isConnectionLostError(caughtStepError))) && !this.ctx.state.stopRequested) {
          if (recoveryAttempts < MAX_RECOVERIES) {
            recoveryAttempts++;
            this.reconnectDetected = false;
            console.warn(`[Workflow] [Recovery ${recoveryAttempts}/${MAX_RECOVERIES}] 🔄 Koneksi terputus di tengah battle. Menunggu halaman siap dan memeriksa posisi terakhir...`);
            for (let w = 0; w < 12; w++) {
              const ready = await this.page.evaluate(() => document.readyState === 'complete' || document.readyState === 'interactive').catch(() => false);
              if (ready) break;
              await new Promise(r => setTimeout(r, 1000));
            }
            if (await this.sentinel.inspectForVerification()) {
              console.warn('[Workflow] [Recovery] 🛑 CAPTCHA terdeteksi saat pemulihan. Menunggu user menyelesaikan CAPTCHA...');
              await this.sentinel.assertSafe();
              if (this.ctx.state.stopRequested) return false;
            }
            let liveBattle = await this.checkpointService.inspectLiveBattle(this.page);
            if (liveBattle.hasNetworkError) {
              await this.checkpointService.dismissNetworkErrorAndReload(this.page);
              await this.combatResolution.waitForBattleToMount(8000);
              liveBattle = await this.checkpointService.inspectLiveBattle(this.page);
            }
            if (!liveBattle.isCombat || liveBattle.isDead) {
              console.log(`[Workflow] [Recovery] Battle sudah selesai saat koneksi pulih. Melanjutkan ke Result screen.`);
              return true;
            }
            const cp = BattleCheckpointService.readCheckpoint(this.accountId);
            const nextIdx = BattleCheckpointService.computeResumeStepIndex(this.template, cp, liveBattle.turn);
            console.log(`[Workflow] [Recovery ${recoveryAttempts}/${MAX_RECOVERIES}] ✅ Koneksi pulih (Turn ${liveBattle.turn}). Melanjutkan dari Step ${nextIdx + 1}/${this.template.steps.length}...`);
            i = nextIdx - 1;
            continue;
          }
        }
        if (caughtStepError && !success) {
          console.warn(`[Run ${runNumber}] Step ${i + 1} error: ${caughtStepError?.message || caughtStepError}`);
        }

        // Pipeline-Level Enforcer: If a step with ensureCast or retries failed while battle is active,
        // perform an outer self-healing popup/lockout clearance and re-execute the step.
        if (!success && !step.optional && !this.ctx.state.stopRequested && (step.ensureCast || (step.retries && step.retries > 1))) {
          if (!(await this.combatResolution.isBattleEnded())) {
            console.log(`[Enforcer] 🛡️ Step ${i + 1} (${stepAction}) requires enforced recovery; clearing popups/locks and re-executing...`);
            await this.combatResolution.checkAndDismissProcessingTurnPopup();
            await this.combatResolution.dismissCombatDrawersAndPopups();
            await this.combatResolution.waitForCombatInputReady(800);
            if (this.ctx.state.currentRunStepReceipts && this.ctx.state.currentRunStepReceipts.length > 0) {
              const lastR = this.ctx.state.currentRunStepReceipts[this.ctx.state.currentRunStepReceipts.length - 1];
              if (lastR.stepNumber === i + 1 && !lastR.verified) {
                this.ctx.state.currentRunStepReceipts.pop();
              }
            }
            success = await this.executeSingleStep(step, i + 1, runNumber);
          }
        }

        if (!success && !step.optional) {
          console.warn(`[Run ${runNumber}] Step ${i + 1} (${step.code || step.action}) failed all attempts.`);
          if (await this.combatResolution.isBattleEnded()) {
            console.log(`[Run ${runNumber}] Battle already concluded. Proceeding to result resolution.`);
            return true;
          }

          const isCombatSkillOrSummon = step.code === 'skill' || step.action === 'skill' ||
                                        step.code === 'summon' || step.action === 'summon' ||
                                        step.code === 'quick_call' || step.action === 'quick_call';
          const isWaitWaveStep = step.code === 'wait_wave' || step.action === 'wait_wave' || step.code === 'wait_for_wave';
          const hasSubsequentSkill = this.template.steps.slice(i + 1).some(s => s.code === 'skill' || s.action === 'skill');
          const hasSubsequentBurst = this.template.steps.slice(i + 1).some(s =>
            s.code === 'attack' || s.action === 'attack' ||
            s.code === 'tap_ready' || s.action === 'tap_ready' ||
            s.code === 'repeat' || s.action === 'repeat' ||
            s.code === 'smart_full_auto' || s.action === 'smart_full_auto'
          );

          if ((isCombatSkillOrSummon && hasSubsequentBurst) && (this.template.mode === 'assist' || this.template.mode === 'combat' || !this.template.mode)) {
            if (this.ctx.state.lastStepReceipt && this.ctx.state.lastStepReceipt.stepNumber === i + 1) {
              this.ctx.state.lastStepReceipt.status = 'UNACKNOWLEDGED_CONTINUED';
              this.ctx.state.lastStepReceipt.verified = false;
            }
            console.warn(`[Run ${runNumber}] ⚠️ Non-fatal combat action failure: Step ${i + 1} (${step.code || step.action}) unacknowledged, but subsequent attack/burst steps exist. Continuing combat pipeline to secure honors.`);
            continue;
          }

          if (isWaitWaveStep && hasSubsequentSkill) {
            console.warn(`[Run ${runNumber}] ⚠️ Step ${i + 1} (${step.code || step.action}) timed out, but subsequent skill step exists. Continuing combat pipeline to attempt casting.`);
            continue;
          }

          return false;
        }

        if (success) {
          this.recentCheckpointActions.push(`Step ${i + 1} (T${this.ctx.state.currentTurn}): ${stepAction} -> OK`);
          if (this.recentCheckpointActions.length > 8) {
            this.recentCheckpointActions = this.recentCheckpointActions.slice(-8);
          }
          await this.saveLiveBattleCheckpoint(runNumber, i, i);
        }

        if (step.delayAfterMs) {
          await new Promise(r => setTimeout(r, step.delayAfterMs));
        }
      }

      const finalRaidExitHp = this.template.exitIfHpPct ?? (
        (!this.isSoloQuest() && (this.template.targetEnemy === 'Seofon' || String(this.template.targetRaidQuestId) === '305411')) ? 12 : undefined
      );
      let finalHpCutoffReached = false;
      if (finalRaidExitHp !== undefined) {
        const enemy = await this.combatResolution.getAndLogEnemyHp();
        if (enemy && (enemy.isDefeated || enemy.hpPct <= finalRaidExitHp)) {
          finalHpCutoffReached = true;
        }
      }

      if (!this.isSoloQuest() && !finalHpCutoffReached && this.template.honorGuard !== false && this.template.targetScore) {
        await this.combatExecution.ensureMinimumHonors(this.template.targetScore);
      }

      return true;
    } finally {
      this.stepMonitor.finalizeRun(runNumber, this.template.steps.length);
    }
  }

  public isSoloQuest(): boolean {
    return this.combatExecution.isSoloQuest();
  }

  public isGuildWarQuest(): boolean {
    return isGuildWarWorkflowTemplate(this.template);
  }

  public isManualWorkflow(): boolean {
    const mode = this.template.mode as string | undefined;
    if (mode === 'auto' || mode === 'smart_auto') return false;

    const hasAuto = this.template.steps?.some(s =>
      s.code === 'auto' || s.action === 'auto' ||
      s.code === 'smart_full_auto' || s.action === 'smart_full_auto' ||
      s.code === 'tap_ready' || s.action === 'tap_ready'
    );
    if (hasAuto) return false;

    const hasManualSteps = this.template.steps?.some(s =>
      s.code === 'skill' || s.action === 'skill' ||
      s.code === 'attack' || s.action === 'attack' ||
      s.code === 'summon' || s.action === 'summon' ||
      s.code === 'quick_call' || s.action === 'quick_call' ||
      s.code === 'wait_element' || s.action === 'wait_element'
    );
    if (hasManualSteps) return true;

    if (mode === 'single' || mode === 'multi' || mode === 'routine' || mode === 'combat' || mode === 'manual') return true;
    if (mode === 'assist') return false;

    return this.template.isSolo === true;
  }

  public async executeSingleStep(step: WorkflowStep, stepNum: number, runNumber: number): Promise<boolean> {
    await waitForUserInterventionCooldown(this.ctx.page, {
      shouldAbort: () => this.ctx.state.stopRequested,
    });
    if (this.ctx.state.stopRequested) return false;

    this.ctx.state.activeStepNum = stepNum;
    const stepStart = Date.now();
    const beforeCount = this.ctx.state.currentRunStepReceipts?.length || 0;
    const actionCode = step.code || step.action;
    const isContainerStep =
      actionCode === 'repeat' ||
      actionCode === 'loop_while' ||
      actionCode === 'loop_until' ||
      actionCode === 'do_until_finish';

    const ok = await this.executeSingleStepInternal(step, stepNum, runNumber);

    const afterCount = this.ctx.state.currentRunStepReceipts?.length || 0;
    if (!isContainerStep && afterCount === beforeCount) {
      const isUtilityStep =
        actionCode === 'wait' ||
        actionCode === 'wait_random' ||
        actionCode === 'wait_randomize' ||
        actionCode === 'reload' ||
        actionCode === 'f5' ||
        actionCode === 'log_enemy_hp';
      this.stepMonitor.recordStepReceipt({
        runNumber,
        stepNumber: stepNum,
        step,
        status: ok
          ? 'CONFIRMED_DIRECT'
          : step.optional
          ? 'SKIPPED_OPTIONAL'
          : 'FAILED_TIMEOUT',
        verified: ok || Boolean(step.optional),
        attempts: 1,
        durationMs: Date.now() - stepStart,
        networkConfirmed: false,
        stateMutated: ok,
        silent: isUtilityStep && ok
      });
    }

    return ok;
  }

  // Bagian ini mengatur dispatcher eksekusi tiap kode aksi step (skill, summon, attack, auto, routine).
  private async executeSingleStepInternal(step: WorkflowStep, stepNum: number, runNumber: number): Promise<boolean> {
    const actionCode = step.code || step.action;

    switch (actionCode) {
      case 'tap_ready':
        return await this.combatExecution.handleTapReady(step);

      case 'quick_call':
        return await this.combatExecution.handleQuickCall(step);

      case 'attack':
        return await this.combatExecution.handleAttack(step);

      case 'reload':
      case 'f5':
        return await this.combatExecution.handleReload(step);

      case 'skill':
        return await this.combatExecution.handleSkill(step);

      case 'summon':
        return await this.combatExecution.handleSummon(step);

      case 'target_enemy':
        return await this.combatExecution.handleTargetEnemy(step);

      case 'heal':
        return await this.combatExecution.handleHeal(step);

      case 'backup_request':
        return await this.combatExecution.handleBackupRequest();

      case 'exit_if_score':
        return await this.combatExecution.handleExitIfScore(step);

      case 'exit_if_dead':
        return await this.combatExecution.handleExitIfDead();

      case 'exit_if_hp':
        return await this.combatExecution.handleExitIfHp(step);

      case 'wait_turn':
        return await this.combatExecution.handleWaitTurn(step);

      case 'repeat':
        return await this.combatExecution.handleRepeat(step, runNumber);

      case 'auto':
        return await this.combatExecution.handleAuto(step);

      case 'guard':
        return await this.combatExecution.handleGuard(step);

      case 'navigate':
        if (step.target) {
          await this.routineExecution.navigateIfNeeded(step.target);
        }
        return true;

      case 'click':
        return await this.combatExecution.handleClick(step);

      case 'wait_wave':
      case 'wait_for_wave':
        return await this.combatExecution.handleWaitWave(step);

      case 'wait_full_load':
        await this.combatResolution.ensureInitialCombatReady(step.timeoutMs || 8000);
        return true;

      case 'back':
        {
          console.log('[Combat] 🔙 Executing Back Button navigation...');
          const clicked = await this.page.evaluate(() => {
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

              const locHref = footerBack.getAttribute('data-location-href');
              if (locHref) {
                location.hash = locHref.startsWith('#') ? locHref : `#${locHref}`;
              }
              return 'footer_back (.btn-treasure-footer-back)';
            }

            const drawerBack = document.querySelector('.btn-command-back.display-on') as HTMLElement;
            if (drawerBack && drawerBack.offsetParent !== null) {
              const $ = (window as any).$ || (window as any).Zepto;
              if ($) $(drawerBack).trigger('tap');
              drawerBack.click();
              return 'drawer_back (.btn-command-back)';
            }

            const generalBack = document.querySelector('.btn-back, .prt-navigation .btn-back') as HTMLElement;
            if (generalBack && generalBack.offsetParent !== null) {
              const $ = (window as any).$ || (window as any).Zepto;
              if ($) $(generalBack).trigger('tap');
              generalBack.click();
              return 'general_back';
            }

            window.history.back();
            return 'history_back';
          }).catch(() => null);

          console.log(`[Combat] 🔙 Back action executed via: ${clicked || 'history_back'}`);
        }
        return true;

      case 'log_enemy_hp':
        await this.combatResolution.getAndLogEnemyHp(step.name || 'Manual Log');
        return true;

      case 'touch_tap':
        if (step.x !== undefined && step.y !== undefined) {
          await this.page.touchscreen.tap(step.x, step.y).catch(() => null);
          await this.page.mouse.click(step.x, step.y).catch(() => null);
        }
        return true;

      case 'wait':
        {
          const waitMs = step.ms || step.delayAfterMs || 500;
          await new Promise(r => setTimeout(r, waitMs));
        }
        return true;

      case 'wait_random':
      case 'wait_randomize':
        {
          const min = step.minMs || 500;
          const max = step.maxMs || 1500;
          const delay = Math.floor(Math.random() * (max - min + 1)) + min;
          console.log(`[Combat] ⏳ Random delay: ${delay}ms`);
          await new Promise(r => setTimeout(r, delay));
        }
        return true;

      case 'wait_network':
        if (step.waitForNetwork) {
          await this.combatResolution.waitForNetworkResponse(step.waitForNetwork, step.timeoutMs || 5000);
        }
        return true;

      case 'wait_element':
        if (step.target) {
          await this.page.waitForSelector(step.target, { visible: true, timeout: step.timeoutMs || 5000 }).catch(() => null);
        }
        return true;

      case 'eval':
        if (step.script) {
          await this.page.evaluate((js: string) => {
            try { return (window as any).eval(js); } catch { return null; }
          }, step.script).catch(() => null);
        }
        return true;

      case 'confirm_result':
        (this.ctx.state as any).confirmResultExecuted = true;
        return await this.combatResolution.handleConfirmResult();

      case 'loop_while':
        return await this.handleLoopWhile(step, runNumber);

      case 'loop_until':
        return await this.handleLoopUntil(step, runNumber);

      case 'skip_story_scene':
        return await this.routineExecution.handleSkipStoryScene(step);

      case 'auto_fate_episode':
      case 'skip_fate_episode':
        return await this.routineExecution.handleFateEpisode(step);

      case 'pro_skip_favorites':
        return await this.routineExecution.handleProSkipFavorites(step);

      case 'dismiss_popups':
        return await this.routineExecution.handleDismissPopups(step);

      case 'smart_full_auto':
        return await this.combatExecution.handleSmartFullAuto(step, runNumber);

      case 'do_until_finish':
      case 'run_daily_target':
        return await this.routineExecution.handleDoUntilFinish(step, runNumber);

      default:
        return true;
    }
  }

  public async handleLoopWhile(step: WorkflowStep, runNumber: number): Promise<boolean> {
    return await this.routineExecution.handleLoopWhile(step, runNumber);
  }

  public async handleLoopUntil(step: WorkflowStep, runNumber: number): Promise<boolean> {
    return await this.routineExecution.handleLoopUntil(step, runNumber);
  }

  // --- Delegated Sub-Service Methods for 100% Backward Compatibility ---

  public async syncCurrentHonors(): Promise<number> {
    return await this.combatResolution.syncCurrentHonors();
  }

  public async isBattleEnded(): Promise<boolean> {
    return await this.combatResolution.isBattleEnded();
  }

  public async ensureInitialCombatReady(timeoutMs = 8000): Promise<void> {
    return await this.combatResolution.ensureInitialCombatReady(timeoutMs);
  }

  public async cancelFullAutoAndActionQueue(): Promise<void> {
    return await this.combatResolution.cancelFullAutoAndActionQueue();
  }

  public async waitForCombatInputReady(timeoutMs = 5000): Promise<boolean> {
    return await this.combatResolution.waitForCombatInputReady(timeoutMs);
  }

  public async waitForBattleToMount(timeoutMs = 15000): Promise<boolean> {
    return await this.combatResolution.waitForBattleToMount(timeoutMs);
  }

  public async waitForBattleToMountOrResult(timeoutMs = 12000): Promise<'MOUNTED' | 'RESULT' | 'TIMEOUT'> {
    return await this.combatResolution.waitForBattleToMountOrResult(timeoutMs);
  }

  public async inspectDomForGoldBar(): Promise<{ hasGoldBar: boolean; raidId?: string }> {
    return await this.combatResolution.inspectDomForGoldBar();
  }

  public async inspectDomForBlueChest(): Promise<boolean> {
    return await this.combatResolution.inspectDomForBlueChest();
  }

  public async checkAndDismissProcessingTurnPopup(): Promise<boolean> {
    return await this.combatResolution.checkAndDismissProcessingTurnPopup();
  }

  public async dismissCombatDrawersAndPopups(): Promise<boolean> {
    return await this.combatResolution.dismissCombatDrawersAndPopups();
  }

  public async handleConfirmResult(): Promise<boolean> {
    return await this.combatResolution.handleConfirmResult();
  }

  public async resolveLingeringState(): Promise<void> {
    return await this.combatResolution.resolveLingeringState();
  }

  public async waitForCombatTurnResolution(targetNet: string | null, totalTimeoutMs = 15000): Promise<boolean> {
    return await this.combatResolution.waitForCombatTurnResolution(targetNet, totalTimeoutMs);
  }

  public async waitForNetworkResponse(targetSubstring: string, timeoutMs: number): Promise<boolean> {
    return await this.combatResolution.waitForNetworkResponse(targetSubstring, timeoutMs);
  }

  public async waitForCombatActionResponse(targetNet: string | null, timeoutMs: number): Promise<boolean> {
    return await this.combatResolution.waitForCombatActionResponse(targetNet, timeoutMs);
  }

  public async checkFiveBattleMilestone(logPath: string, currentRuns: number): Promise<void> {
    if (this.ctx.state.totalJoinedAndClearedBattles > 0 && this.ctx.state.totalJoinedAndClearedBattles % 5 === 0) {
      console.log(`\n========================================================================`);
      console.log(`[Workflow] 🛡️ 5-Battle Milestone Reached (${this.ctx.state.totalJoinedAndClearedBattles} battles joined & cleared)`);
      console.log(`[Workflow] Checking and sweeping pending battles to avoid GBF 5-battle hard lock...`);
      console.log(`========================================================================\n`);
      await this.claimPendingBattles(logPath, currentRuns);
      return;
    }
    return await this.milestoneSweeper.checkFiveBattleMilestone(logPath, currentRuns);
  }

  public async claimPendingBattles(logPath: string, currentRuns: number, returnUrl?: string): Promise<number> {
    return await this.milestoneSweeper.claimPendingBattles(logPath, currentRuns, returnUrl);
  }

  public async detectAndHandlePendingBattleModal(logPath: string, currentRuns: number): Promise<boolean> {
    return await this.milestoneSweeper.detectAndHandlePendingBattleModal(logPath, currentRuns, {
      onRaidLimit: () => this.resolveLingeringRaidLimit(logPath, currentRuns),
      onPendingLimit: (returnUrl) => this.claimPendingBattles(logPath, currentRuns, returnUrl)
    });
  }

  public async resolveLingeringRaidLimit(logPath = this.ctx.state.currentLogPath, currentRuns = this.ctx.state.totalCompletedRuns): Promise<boolean> {
    return await this.milestoneSweeper.resolveLingeringRaidLimit(logPath, currentRuns);
  }

  public async getLingeringJoinedRaidCount(): Promise<number> {
    return await this.milestoneSweeper.getLingeringJoinedRaidCount();
  }

  public async performActiveAssistCycle(logPath: string, currentRuns: number): Promise<boolean> {
    return await this.milestoneSweeper.performActiveAssistCycle(logPath, currentRuns);
  }

  public async performPassiveWaitCycle(logPath: string, currentRuns: number): Promise<boolean> {
    return await this.milestoneSweeper.performPassiveWaitCycle(logPath, currentRuns);
  }

  public async checkAndClearPendingBattles(logPath = this.ctx.state.currentLogPath, currentRuns = this.ctx.state.totalCompletedRuns): Promise<void> {
    return await this.milestoneSweeper.checkAndClearPendingBattles(logPath, currentRuns);
  }

  public async deepAnalyzeScreenState() {
    return await this.screenDiagnostic.deepAnalyzeScreenState();
  }

  public async diagnoseQuestStartFailure(runNumber: number) {
    return await this.screenDiagnostic.diagnoseQuestStartFailure(runNumber);
  }

  public async diagnoseAndRecoverQuestStart(runNumber: number, autoReplenishAp = true, autoReplenishEp = true, logPath = this.ctx.state.currentLogPath, currentRuns = this.ctx.state.totalCompletedRuns) {
    return await this.screenDiagnostic.diagnoseAndRecoverQuestStart(runNumber, autoReplenishAp, autoReplenishEp, logPath, currentRuns);
  }

  public async dismissPopupModal(): Promise<boolean> {
    return await this.screenDiagnostic.dismissPopupModal();
  }

  public async dismissFullOrEndedRaidPopup(): Promise<boolean> {
    return await this.screenDiagnostic.dismissFullOrEndedRaidPopup();
  }

  public async selectSupporterAndStartQuest(autoReplenishAp: boolean, autoReplenishEp: boolean, logPath = this.ctx.state.currentLogPath, currentRuns = this.ctx.state.totalCompletedRuns): Promise<boolean> {
    return await this.questNavigation.selectSupporterAndStartQuest(autoReplenishAp, autoReplenishEp, logPath, currentRuns);
  }

  public async joinAssistRaidAndStartQuest(slots: number | number[], autoReplenishEp: boolean, logPath = this.ctx.state.currentLogPath, currentRuns = this.ctx.state.totalCompletedRuns): Promise<boolean> {
    return await this.questNavigation.joinAssistRaidAndStartQuest(slots, autoReplenishEp, logPath, currentRuns);
  }

  public async waitForSupporterOrModal(timeoutMs = 10000) {
    return await this.questNavigation.waitForSupporterOrModal(timeoutMs);
  }

  public async selectSupporterCard(priorities: string[]): Promise<boolean> {
    return await this.questNavigation.selectSupporterCard(priorities);
  }

  public async confirmPartyAndStartRaid(autoReplenishEp: boolean, logPath = this.ctx.state.currentLogPath, currentRuns = this.ctx.state.totalCompletedRuns): Promise<boolean> {
    return await this.questNavigation.confirmPartyAndStartRaid(autoReplenishEp, logPath, currentRuns);
  }

  public async waitForActiveRaidSlot(maxWaitSec = 90): Promise<boolean> {
    return await this.questNavigation.waitForActiveRaidSlot(maxWaitSec);
  }

  public async handleProSkipFavorites(step?: WorkflowStep): Promise<boolean> {
    return await this.routineExecution.handleProSkipFavorites(step);
  }

  public async handleDismissPopups(step?: WorkflowStep): Promise<boolean> {
    return await this.routineExecution.handleDismissPopups(step);
  }

  public getDailyCatalogTask(tagOrId: string): any | null {
    return this.routineExecution.getDailyCatalogTask(tagOrId);
  }

  public async navigateIfNeeded(targetUrl: string): Promise<void> {
    return await this.routineExecution.navigateIfNeeded(targetUrl);
  }

  public async evaluateTargetFinished(selector: string): Promise<boolean> {
    return await this.routineExecution.evaluateTargetFinished(selector);
  }

  public async handleApRecoveryModal(): Promise<boolean> {
    return await this.routineExecution.handleApRecoveryModal();
  }

  public async handleAapRecoveryModal(autoReplenishAap = true): Promise<boolean> {
    return await this.routineExecution.handleAapRecoveryModal(autoReplenishAap);
  }

  public async ensureProListModalOpen(): Promise<boolean> {
    return await this.routineExecution.ensureProListModalOpen();
  }

  public async closeProListModalIfOpen(): Promise<void> {
    return await this.routineExecution.closeProListModalIfOpen();
  }

  public async executeAutomatedProSkip(task: any, selector?: string): Promise<boolean> {
    return await this.routineExecution.executeAutomatedProSkip(task, selector);
  }

  public async executeAutomatedRupieGacha(task: any, selector?: string): Promise<boolean> {
    return await this.routineExecution.executeAutomatedRupieGacha(task, selector);
  }

  public async executeAutomatedSkyscopeMission(task: any, selector?: string): Promise<boolean> {
    return await this.routineExecution.executeAutomatedSkyscopeMission(task, selector);
  }

  public async executeAutomatedCasinoExchange(task: any, selector?: string): Promise<boolean> {
    return await this.routineExecution.executeAutomatedCasinoExchange(task, selector);
  }

  public async executeGenericClickUntilFinish(selector?: string): Promise<boolean> {
    return await this.routineExecution.executeGenericClickUntilFinish(selector);
  }

  public async handleDoUntilFinish(step: WorkflowStep, runNumber: number): Promise<boolean> {
    return await this.routineExecution.handleDoUntilFinish(step, runNumber);
  }

  public async handleSkipStoryScene(step: WorkflowStep): Promise<boolean> {
    return await this.routineExecution.handleSkipStoryScene(step);
  }

  public async handleFateEpisode(step?: WorkflowStep): Promise<boolean> {
    return await this.routineExecution.handleFateEpisode(step);
  }

  public async handleRepeat(step: WorkflowStep, runNumber: number): Promise<boolean> {
    return await this.combatExecution.handleRepeat(step, runNumber);
  }

  public async handleExitIfScore(step: WorkflowStep): Promise<boolean> {
    return await this.combatExecution.handleExitIfScore(step);
  }

  public async handleWaitTurn(step: WorkflowStep): Promise<boolean> {
    return await this.combatExecution.handleWaitTurn(step);
  }

  public async handleTargetEnemy(step: WorkflowStep): Promise<boolean> {
    return await this.combatExecution.handleTargetEnemy(step);
  }

  public async handleHeal(step: WorkflowStep): Promise<boolean> {
    return await this.combatExecution.handleHeal(step);
  }

  public async handleBackupRequest(): Promise<boolean> {
    return await this.combatExecution.handleBackupRequest();
  }

  public async handleSkill(step: WorkflowStep): Promise<boolean> {
    return await this.combatExecution.handleSkill(step);
  }

  public async handleSummon(step: WorkflowStep): Promise<boolean> {
    return await this.combatExecution.handleSummon(step);
  }

  public async handleAuto(step: WorkflowStep): Promise<boolean> {
    return await this.combatExecution.handleAuto(step);
  }

  public async handleGuard(step: WorkflowStep): Promise<boolean> {
    return await this.combatExecution.handleGuard(step);
  }

  public async handleSmartFullAuto(step: WorkflowStep, runNumber: number): Promise<boolean> {
    return await this.combatExecution.handleSmartFullAuto(step, runNumber);
  }

  public async executeTacticalReadySkills(targetCharacters?: number[], healHpThreshold = 0.75, minHealHpThreshold = 0.60, turn = 1): Promise<void> {
    return await this.combatExecution.executeTacticalReadySkills(targetCharacters, healHpThreshold, minHealHpThreshold, turn);
  }

  public async executeOptimalReadySkills(targetCharacters?: number[]): Promise<void> {
    return await this.combatExecution.executeOptimalReadySkills(targetCharacters);
  }

  public async isPlainDamageOmenActive(): Promise<boolean> {
    return await this.combatExecution.isPlainDamageOmenActive();
  }

  public async executeBeelzebubSummonIfAvailable(): Promise<boolean> {
    return await this.combatExecution.executeBeelzebubSummonIfAvailable();
  }

  public async handleTapReady(step: WorkflowStep): Promise<boolean> {
    return await this.combatExecution.handleTapReady(step);
  }

  public async handleQuickCall(step: WorkflowStep): Promise<boolean> {
    return await this.combatExecution.handleQuickCall(step);
  }

  public async handleAttack(step: WorkflowStep): Promise<boolean> {
    return await this.combatExecution.handleAttack(step);
  }

  public async handleReload(step: WorkflowStep): Promise<boolean> {
    return await this.combatExecution.handleReload(step);
  }

  public async logEnemyHp(contextNote?: string) {
    return await this.combatResolution.getAndLogEnemyHp(contextNote);
  }

  public async handleClick(step: WorkflowStep): Promise<boolean> {
    return await this.combatExecution.handleClick(step);
  }

  public async ensureMinimumHonors(minHonors = 1500000, maxExtraTurns = 25): Promise<void> {
    return await this.combatExecution.ensureMinimumHonors(minHonors, maxExtraTurns);
  }

  private ensureLogDirExists(logPath: string): void {
    this.telemetry.ensureLogDirExists(logPath);
  }

  private appendRunLog(logPath: string, result: WorkflowRunResult): void {
    this.telemetry.appendRunLog(logPath, result);
  }
}
