import { describe, expect, it } from 'bun:test';
import fs from 'fs';
import path from 'path';

function loadFocusAwareToastController(): {
  html: string;
  createFocusAwareToastController: (options: {
    isFocused: () => boolean;
    onDismiss: (id: string, payload: unknown) => void;
    setTimer: (fn: () => void, ms: number) => number;
    clearTimer: (id: number) => void;
    now: () => number;
    maxItems?: number;
  }) => {
    add: (id: string, durationMs: number, payload: unknown) => unknown;
    dismiss: (id: string) => boolean;
    syncFocus: () => void;
    setHovered: (id: string, hovered: boolean) => void;
    size: () => number;
    getEntry: (id: string) => any;
  };
} {
  const htmlPath = path.resolve(process.cwd(), 'public', 'dashboard.html');
  const html = fs.readFileSync(htmlPath, 'utf-8');
  const startMarker = 'function createFocusAwareToastController(options)';
  const endMarker = 'let toastWindowFocused =';
  const startIdx = html.indexOf(startMarker);
  const endIdx = html.indexOf(endMarker);
  if (startIdx === -1 || endIdx === -1 || endIdx <= startIdx) {
    throw new Error('Could not locate createFocusAwareToastController inside public/dashboard.html');
  }
  const snippet = html.slice(startIdx, endIdx);
  const factory = new Function(`${snippet}\nreturn { createFocusAwareToastController };`);
  return { html, ...factory() };
}

function createFakeClock() {
  let nowMs = 1000;
  let nextTimerId = 1;
  const timers = new Map<number, { fireAt: number; fn: () => void }>();

  return {
    now: () => nowMs,
    setTimer: (fn: () => void, ms: number) => {
      const id = nextTimerId++;
      timers.set(id, { fireAt: nowMs + Math.max(0, ms), fn });
      return id;
    },
    clearTimer: (id: number) => {
      timers.delete(id);
    },
    advanceBy: (ms: number) => {
      const target = nowMs + ms;
      while (true) {
        let earliestId: number | null = null;
        let earliestFireAt = Infinity;
        for (const [id, t] of timers.entries()) {
          if (t.fireAt <= target && t.fireAt < earliestFireAt) {
            earliestFireAt = t.fireAt;
            earliestId = id;
          }
        }
        if (earliestId === null) break;
        const entry = timers.get(earliestId)!;
        timers.delete(earliestId);
        nowMs = entry.fireAt;
        entry.fn();
      }
      nowMs = target;
    },
    activeTimerCount: () => timers.size,
  };
}

describe('Dashboard Floating Toast & Focus-Aware Auto-Dismiss', () => {
  const { html, createFocusAwareToastController } = loadFocusAwareToastController();

  it('1. auto-dismisses after durationMs when dashboard tab is focused', () => {
    const clock = createFakeClock();
    const dismissed: string[] = [];
    const controller = createFocusAwareToastController({
      isFocused: () => true,
      onDismiss: id => dismissed.push(id),
      setTimer: clock.setTimer,
      clearTimer: clock.clearTimer,
      now: clock.now,
    });

    controller.add('t1', 4500, { label: 'stop' });
    expect(controller.size()).toBe(1);
    expect(clock.activeTimerCount()).toBe(1);

    clock.advanceBy(4499);
    expect(dismissed).toEqual([]);
    expect(controller.size()).toBe(1);

    clock.advanceBy(1);
    expect(dismissed).toEqual(['t1']);
    expect(controller.size()).toBe(0);
    expect(clock.activeTimerCount()).toBe(0);
  });

  it('2. keeps toast visible indefinitely while tab is unfocused and starts countdown once focused', () => {
    const clock = createFakeClock();
    let focused = false;
    const dismissed: string[] = [];
    const controller = createFocusAwareToastController({
      isFocused: () => focused,
      onDismiss: id => dismissed.push(id),
      setTimer: clock.setTimer,
      clearTimer: clock.clearTimer,
      now: clock.now,
    });

    controller.add('t1', 4500, {});
    expect(controller.size()).toBe(1);
    expect(clock.activeTimerCount()).toBe(0);

    clock.advanceBy(60000);
    expect(dismissed).toEqual([]);
    expect(controller.size()).toBe(1);

    focused = true;
    controller.syncFocus();
    expect(clock.activeTimerCount()).toBe(1);

    clock.advanceBy(4499);
    expect(dismissed).toEqual([]);

    clock.advanceBy(1);
    expect(dismissed).toEqual(['t1']);
    expect(controller.size()).toBe(0);
  });

  it('3. pauses remaining countdown on blur and resumes only remaining duration on focus', () => {
    const clock = createFakeClock();
    let focused = true;
    const dismissed: string[] = [];
    const controller = createFocusAwareToastController({
      isFocused: () => focused,
      onDismiss: id => dismissed.push(id),
      setTimer: clock.setTimer,
      clearTimer: clock.clearTimer,
      now: clock.now,
    });

    controller.add('t1', 5000, {});
    clock.advanceBy(2000);
    expect(dismissed).toEqual([]);

    focused = false;
    controller.syncFocus();
    expect(clock.activeTimerCount()).toBe(0);
    expect(controller.getEntry('t1').remainingMs).toBe(3000);

    clock.advanceBy(30000);
    expect(dismissed).toEqual([]);

    focused = true;
    controller.syncFocus();
    clock.advanceBy(2999);
    expect(dismissed).toEqual([]);

    clock.advanceBy(1);
    expect(dismissed).toEqual(['t1']);
  });

  it('4. pauses on hover and resumes on leave only while tab is focused', () => {
    const clock = createFakeClock();
    let focused = true;
    const dismissed: string[] = [];
    const controller = createFocusAwareToastController({
      isFocused: () => focused,
      onDismiss: id => dismissed.push(id),
      setTimer: clock.setTimer,
      clearTimer: clock.clearTimer,
      now: clock.now,
    });

    controller.add('t1', 4000, {});
    clock.advanceBy(1500);

    controller.setHovered('t1', true);
    expect(clock.activeTimerCount()).toBe(0);
    clock.advanceBy(10000);
    expect(dismissed).toEqual([]);

    focused = false;
    controller.syncFocus();
    controller.setHovered('t1', false);
    expect(clock.activeTimerCount()).toBe(0);

    focused = true;
    controller.syncFocus();
    expect(clock.activeTimerCount()).toBe(1);
    clock.advanceBy(2499);
    expect(dismissed).toEqual([]);

    clock.advanceBy(1);
    expect(dismissed).toEqual(['t1']);
  });

  it('5. supports manual dismiss and evicts oldest toast when exceeding maxItems', () => {
    const clock = createFakeClock();
    const dismissed: string[] = [];
    const controller = createFocusAwareToastController({
      isFocused: () => true,
      onDismiss: id => dismissed.push(id),
      setTimer: clock.setTimer,
      clearTimer: clock.clearTimer,
      now: clock.now,
      maxItems: 3,
    });

    controller.add('t1', 4000, {});
    controller.add('t2', 4000, {});
    controller.add('t3', 4000, {});
    expect(controller.size()).toBe(3);

    controller.add('t4', 4000, {});
    expect(controller.size()).toBe(3);
    expect(dismissed).toEqual(['t1']);

    expect(controller.dismiss('t3')).toBe(true);
    expect(controller.dismiss('t3')).toBe(false);
    expect(dismissed).toEqual(['t1', 't3']);
    expect(controller.size()).toBe(2);
  });

  it('6. routes showNotice to floating toasts without unhiding inline notice boxes and syncs focus events', () => {
    const toastCssStart = html.indexOf('.toast-stack {');
    const toastCssEnd = html.indexOf('.toast {', toastCssStart);
    expect(toastCssStart).toBeGreaterThan(-1);
    expect(html.slice(toastCssStart, toastCssEnd)).toContain('z-index: 980;');

    const showNoticeStart = html.indexOf('function showNotice(el, type, message)');
    const hideNoticeStart = html.indexOf('function hideNotice(el)', showNoticeStart);
    expect(showNoticeStart).toBeGreaterThan(-1);
    const showNoticeBody = html.slice(showNoticeStart, hideNoticeStart);
    expect(showNoticeBody).toContain("el.classList.add('hidden')");
    expect(showNoticeBody).not.toContain("el.classList.remove('hidden')");
    expect(showNoticeBody).toContain('showToast(');

    const stopFnStart = html.indexOf('async function handleStopActiveWorkflow()');
    const stopFnEnd = html.indexOf("elStopBtn.addEventListener('click', handleStopActiveWorkflow);", stopFnStart);
    expect(stopFnStart).toBeGreaterThan(-1);
    const stopFnBody = html.slice(stopFnStart, stopFnEnd);
    expect(stopFnBody).toContain("showToast('warn', 'Menghentikan Bot', stopMsg, 5500)");
    expect(stopFnBody).not.toContain('showNotice(elPreviewNotice');

    expect(html).toContain("window.addEventListener('focus'");
    expect(html).toContain("window.addEventListener('blur'");
    expect(html).toContain("document.addEventListener('visibilitychange'");
    expect(html).toContain('toastController.syncFocus()');
  });
});
