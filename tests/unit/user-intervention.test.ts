import { describe, expect, it } from 'bun:test';
import {
  USER_INTERVENTION_COOLDOWN_MS,
  USER_INTERVENTION_OBSERVER_SCRIPT,
  UserInterventionTracker,
  installUserInterventionMonitor,
  waitForUserInterventionCooldown,
} from '../../src/engines/universal/user-intervention.service.js';

describe('User Intervention Cooldown Service', () => {
  it('maintains a sliding 5-second cooldown from the latest user interaction', () => {
    const tracker = new UserInterventionTracker();
    expect(tracker.cooldownMs).toBe(USER_INTERVENTION_COOLDOWN_MS);
    expect(tracker.isCoolingDown(10_000)).toBe(false);

    // First user click at t = 10_000
    expect(tracker.recordEvent('pointerdown', { nowMs: 10_000 })).toBe(true);
    expect(tracker.getRemainingCooldownMs(10_000)).toBe(5000);
    expect(tracker.getRemainingCooldownMs(13_000)).toBe(2000);
    expect(tracker.isCoolingDown(13_000)).toBe(true);

    // Second user click at t = 13_000 slides the cooldown window forward by another 5000ms
    expect(tracker.recordEvent('wheel', { nowMs: 13_000 })).toBe(true);
    expect(tracker.getLastEventType()).toBe('wheel');
    expect(tracker.getRemainingCooldownMs(15_000)).toBe(3000);
    expect(tracker.getRemainingCooldownMs(18_000)).toBe(0);
    expect(tracker.isCoolingDown(18_000)).toBe(false);
  });

  it('ignores bot synthetic input and grace window while allowing forced preview inputs', () => {
    const tracker = new UserInterventionTracker(5000);

    // During active Puppeteer input + 240ms grace window
    tracker.beginBotInput();
    expect(tracker.recordEvent('pointerdown', { nowMs: 20_000 })).toBe(false);
    tracker.endBotInput(20_010, 240);
    expect(tracker.recordEvent('mousedown', { nowMs: 20_100 })).toBe(false);
    expect(tracker.isCoolingDown(20_100)).toBe(false);

    // Forced Live Preview dashboard event bypasses grace window
    expect(tracker.recordEvent('preview_click', { force: true, nowMs: 20_120 })).toBe(true);
    expect(tracker.isCoolingDown(20_120)).toBe(true);
    expect(tracker.getRemainingCooldownMs(20_120)).toBe(5000);

    // After grace window expires, normal browser input registers again
    expect(tracker.recordEvent('keydown', { nowMs: 20_300 })).toBe(true);
    expect(tracker.getLastEventType()).toBe('keydown');
  });

  it('wraps Page mouse/touchscreen/keyboard and waits only on genuine user events', async () => {
    let notifyFn: ((evType?: string, force?: boolean) => void) | null = null;
    const mockPage: any = {
      mouse: {
        click: async () => {
          // Simulated trusted click triggered by Puppeteer itself -> must be ignored
          notifyFn?.('pointerdown', false);
        },
        down: async () => {},
        up: async () => {},
        wheel: async () => {},
      },
      touchscreen: {
        tap: async () => {
          notifyFn?.('touchstart', false);
        },
      },
      keyboard: {
        press: async () => {
          notifyFn?.('keydown', false);
        },
      },
      exposeFunction: async (name: string, fn: any) => {
        if (name === '__gbfNotifyUserIntervention') notifyFn = fn;
      },
      evaluateOnNewDocument: async () => {},
      evaluate: async () => {},
    };

    const tracker = await installUserInterventionMonitor(mockPage, 120);

    // Bot actions must NOT start cooldown
    await mockPage.mouse.click(100, 100);
    await mockPage.touchscreen.tap(100, 100);
    await mockPage.keyboard.press('Enter');
    expect(tracker.isCoolingDown()).toBe(false);
    const waitedBot = await waitForUserInterventionCooldown(mockPage, { pollMs: 20, silent: true });
    expect(waitedBot).toBe(false);

    // Real user event (outside bot grace window) -> use explicit recordEvent after grace or wait > 240ms
    await new Promise(r => setTimeout(r, 260));
    notifyFn?.('pointerdown', false);
    expect(tracker.isCoolingDown()).toBe(true);
    const waitedUser = await waitForUserInterventionCooldown(mockPage, { pollMs: 20, silent: true });
    expect(waitedUser).toBe(true);
    expect(tracker.isCoolingDown()).toBe(false);

    // Stop flag aborts waiting immediately
    let aborted = false;
    notifyFn?.('wheel', true);
    expect(tracker.isCoolingDown()).toBe(true);
    aborted = true;
    const waitedAborted = await waitForUserInterventionCooldown(mockPage, {
      shouldAbort: () => aborted,
      pollMs: 20,
      silent: true,
    });
    expect(waitedAborted).toBe(true);
  });

  it('compiles USER_INTERVENTION_OBSERVER_SCRIPT cleanly and checks isTrusted', () => {
    expect(USER_INTERVENTION_OBSERVER_SCRIPT).toContain('ev.isTrusted');
    expect(USER_INTERVENTION_OBSERVER_SCRIPT).toContain('pointerdown');
    expect(USER_INTERVENTION_OBSERVER_SCRIPT).toContain('touchstart');
    expect(USER_INTERVENTION_OBSERVER_SCRIPT).toContain('wheel');
    expect(USER_INTERVENTION_OBSERVER_SCRIPT).toContain('keydown');
    expect(() => new Function(USER_INTERVENTION_OBSERVER_SCRIPT)).not.toThrow();
  });
});
