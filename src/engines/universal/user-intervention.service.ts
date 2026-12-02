// src/engines/universal/user-intervention.service.ts
// [Fixed] Bagian ini mengatur pemantauan interaksi fisik user (hanya ev.isTrusted === true, mengabaikan event
// sintetik bot) untuk menjaga jeda aman 5 detik saat user mengoperasikan browser. Verifikasi: tests/unit/user-intervention.test.ts
import { Page } from 'puppeteer-core';

export const USER_INTERVENTION_COOLDOWN_MS = 5000;
export const BOT_INPUT_GRACE_MS = 240;

/**
 * Injected observer script listening only to trusted physical user interactions
 * (click, touch, wheel scroll, keydown) and never mousemove/pointermove or synthetic bot events.
 */
export const USER_INTERVENTION_OBSERVER_SCRIPT = `(() => {
  if (window.__gbfUserInterventionInstalled) return;
  window.__gbfUserInterventionInstalled = true;
  var lastEmit = 0;
  var onInput = function (ev) {
    try {
      if (!ev || !ev.isTrusted) return;
      var now = Date.now();
      if (now - lastEmit < 120) return;
      lastEmit = now;
      if (typeof window.__gbfNotifyUserIntervention === 'function') {
        window.__gbfNotifyUserIntervention(String(ev.type || 'input'), false);
      }
    } catch (e) {}
  };
  var events = ['pointerdown', 'mousedown', 'touchstart', 'wheel', 'keydown'];
  for (var i = 0; i < events.length; i++) {
    window.addEventListener(events[i], onInput, { capture: true, passive: true });
  }
})();`;

export class UserInterventionTracker {
  public readonly cooldownMs: number;
  private lastUserInterventionAt = 0;
  private lastEventType = '';
  private botInputDepth = 0;
  private botInputGraceUntil = 0;

  constructor(cooldownMs = USER_INTERVENTION_COOLDOWN_MS) {
    this.cooldownMs = Math.max(0, Number(cooldownMs) || 0);
  }

  public beginBotInput(): void {
    this.botInputDepth++;
  }

  public endBotInput(nowMs = Date.now(), graceMs = BOT_INPUT_GRACE_MS): void {
    this.botInputDepth = Math.max(0, this.botInputDepth - 1);
    this.botInputGraceUntil = Math.max(this.botInputGraceUntil, nowMs + Math.max(0, graceMs));
  }

  /**
   * Records a user interaction event. Ignores non-forced events dispatched while
   * Puppeteer's own synthetic mouse/touch/keyboard methods are active or within their grace window.
   */
  public recordEvent(eventType: string, options?: { force?: boolean; nowMs?: number }): boolean {
    const now = options?.nowMs ?? Date.now();
    if (!options?.force && (this.botInputDepth > 0 || now < this.botInputGraceUntil)) {
      return false;
    }
    this.lastUserInterventionAt = now;
    this.lastEventType = String(eventType || 'input');
    return true;
  }

  public getRemainingCooldownMs(nowMs = Date.now()): number {
    if (this.lastUserInterventionAt <= 0 || this.cooldownMs <= 0) return 0;
    return Math.max(0, this.lastUserInterventionAt + this.cooldownMs - nowMs);
  }

  public isCoolingDown(nowMs = Date.now()): boolean {
    return this.getRemainingCooldownMs(nowMs) > 0;
  }

  public getLastEventType(): string {
    return this.lastEventType;
  }
}

const pageTrackers = new WeakMap<Page, UserInterventionTracker>();
const installedPages = new WeakSet<Page>();

export function getUserInterventionTracker(page?: Page | null): UserInterventionTracker | null {
  if (!page) return null;
  return pageTrackers.get(page) || null;
}

function wrapInputMethods(target: any, methods: string[], tracker: UserInterventionTracker): void {
  if (!target || typeof target !== 'object') return;
  for (const method of methods) {
    const orig = target[method];
    if (typeof orig !== 'function') continue;
    target[method] = async function (this: any, ...args: any[]) {
      tracker.beginBotInput();
      try {
        return await orig.apply(this, args);
      } finally {
        tracker.endBotInput();
      }
    };
  }
}

/**
 * Installs user intervention monitoring on a Puppeteer Page (once per Page instance),
 * wrapping Puppeteer input methods so bot clicks/taps/keys do not cause false positives,
 * and exposing __gbfNotifyUserIntervention across page reloads.
 */
export async function installUserInterventionMonitor(
  page: Page,
  cooldownMs = USER_INTERVENTION_COOLDOWN_MS
): Promise<UserInterventionTracker> {
  const existing = pageTrackers.get(page);
  if (installedPages.has(page) && existing) {
    return existing;
  }

  installedPages.add(page);
  const tracker = existing || new UserInterventionTracker(cooldownMs);
  pageTrackers.set(page, tracker);

  wrapInputMethods((page as any).mouse, ['click', 'down', 'up', 'wheel'], tracker);
  wrapInputMethods((page as any).touchscreen, ['tap', 'touchStart', 'touchMove', 'touchEnd'], tracker);
  wrapInputMethods((page as any).keyboard, ['down', 'up', 'press', 'type', 'sendCharacter'], tracker);

  if (typeof (page as any).exposeFunction === 'function') {
    await page.exposeFunction('__gbfNotifyUserIntervention', (evType?: string, force?: boolean) => {
      tracker.recordEvent(String(evType || 'input'), { force: Boolean(force) });
    }).catch(() => null);
  }

  if (typeof (page as any).evaluateOnNewDocument === 'function') {
    await page.evaluateOnNewDocument(USER_INTERVENTION_OBSERVER_SCRIPT).catch(() => null);
  }

  if (typeof (page as any).evaluate === 'function') {
    await page.evaluate(USER_INTERVENTION_OBSERVER_SCRIPT).catch(() => null);
  }

  return tracker;
}

/**
 * Pauses bot execution until at least `cooldownMs` (~5s) has elapsed after the user's
 * most recent manual interaction (sliding window). Returns true if waited or aborted.
 */
export async function waitForUserInterventionCooldown(
  page?: Page | null,
  options?: { shouldAbort?: () => boolean; pollMs?: number; silent?: boolean }
): Promise<boolean> {
  const tracker = getUserInterventionTracker(page);
  if (!tracker) return false;

  const initialRemaining = tracker.getRemainingCooldownMs();
  if (initialRemaining <= 0) return false;

  const pollMs = Math.max(20, options?.pollMs ?? 150);
  if (!options?.silent) {
    console.log(
      `[Intervention] ✋ Intervensi user terdeteksi (${tracker.getLastEventType() || 'input'}). Bot diam sejenak ~${(tracker.cooldownMs / 1000).toFixed(0)} detik sejak interaksi terakhir...`
    );
  }

  while (true) {
    if (options?.shouldAbort?.()) {
      return true;
    }
    const remaining = tracker.getRemainingCooldownMs();
    if (remaining <= 0) {
      break;
    }
    await new Promise(resolve => setTimeout(resolve, Math.min(pollMs, remaining)));
  }

  if (!options?.silent) {
    console.log(
      `[Intervention] ▶️ Tidak ada intervensi user selama ${(tracker.cooldownMs / 1000).toFixed(1)} detik. Bot melanjutkan operasi...`
    );
  }
  return true;
}
