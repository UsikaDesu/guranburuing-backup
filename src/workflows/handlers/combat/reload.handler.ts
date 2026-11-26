// src/workflows/handlers/combat/reload.handler.ts
import { WorkflowActionType, WorkflowStep } from '../../../types/workflow.types.js';
import {
  IStepHandler,
  StepExecutionResult,
  WorkflowExecutionContext
} from '../../context/workflow-context.types.js';
import { logNormalDelay } from '../../../human-motor.js';
import { config, getAnimationSpeedupSettings } from '../../../config.js';

export class ReloadStepHandler implements IStepHandler {
  public readonly supportedActions: WorkflowActionType[] = ['reload', 'f5'];

  public async execute(step: WorkflowStep, context: WorkflowExecutionContext): Promise<StepExecutionResult> {
    const { page, template } = context;
    const isTurbo = template.speedProfile === 'turbo';

    await Promise.all([
      page.waitForNavigation({ waitUntil: 'domcontentloaded', timeout: 10000 }).catch(() => null),
      page.evaluate(() => location.reload()).catch(() => null)
    ]);

    if (!isTurbo) await logNormalDelay(100, 0.1);

    // Fast-forward CreateJS (only if speedup enabled) and dismiss dialogs
    const animCfg = getAnimationSpeedupSettings();
    await page.evaluate((targetFps: number, allowSpeedup: boolean, tickMs: number, unlockLocks: boolean) => {
      if (allowSpeedup) {
        const cjs = (window as any).createjs;
        if (cjs?.Ticker) {
          cjs.Ticker.framerate = targetFps;
          if (typeof cjs.Ticker.setInterval === 'function') cjs.Ticker.setInterval(1000 / targetFps);
        }
        if (cjs?.Tween?.tick) {
          cjs.Tween.tick(tickMs, false);
        }
        if (unlockLocks) {
          const stage = (window as any).stage;
          if (stage?.gGameStatus) {
            stage.gGameStatus.lock = false;
            stage.gGameStatus.btn_lock = false;
            stage.gGameStatus.animation = false;
          }
        }
      }
      // Clear processing turn modal if present
      const ok = document.querySelector('.pop-usual .btn-usual-ok, #pop .btn-usual-ok') as HTMLElement;
      if (ok) ok.click();
    }, animCfg.tickerFps, animCfg.enabled, Math.round(3000 * animCfg.tickScale), animCfg.unlockLocks).catch(() => null);

    await context.services.combat.dismissCombatDrawersAndPopups();
    return { success: true, actionCode: step.code || 'reload', durationMs: 0 };
  }
}
