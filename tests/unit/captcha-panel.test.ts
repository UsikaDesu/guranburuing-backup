import { describe, expect, it } from 'bun:test';
import fs from 'fs';
import path from 'path';
import {
  isCaptchaInspectableTargetUrl,
  isCaptchaDetectedLogLine,
  isCaptchaResolvedLogLine,
  collectUniqueCaptchaEventTimestamps,
  CAPTCHA_INSPECT_EXPRESSION,
  buildCaptchaSubmitExpression,
} from '../../src/dashboard/captcha-panel.helper.js';
import { SentinelWatchdog } from '../../src/sentinel-watchdog.js';

interface MockElOptions {
  tagName?: string;
  classes?: string[];
  id?: string;
  innerText?: string;
  src?: string;
  complete?: boolean;
  naturalWidth?: number;
  naturalHeight?: number;
  rect?: { left: number; top: number; width: number; height: number };
  visible?: boolean;
}

function createMockDom(options: {
  scrollX?: number;
  scrollY?: number;
  nodes?: Array<{ selectors: string[]; el: any }>;
}) {
  const scrollX = options.scrollX ?? 0;
  const scrollY = options.scrollY ?? 0;
  const nodes = options.nodes ?? [];

  const matchesSelectorList = (selectorText: string, registeredSelectors: string[]): boolean => {
    const parts = selectorText.split(',').map(s => s.trim()).filter(Boolean);
    return parts.some(part => registeredSelectors.includes(part));
  };

  const makeEl = (opts: MockElOptions = {}) => {
    const events: string[] = [];
    let clicked = 0;
    let focused = false;
    const el: any = {
      tagName: (opts.tagName || 'DIV').toUpperCase(),
      id: opts.id || '',
      className: (opts.classes || []).join(' '),
      innerText: opts.innerText || '',
      textContent: opts.innerText || '',
      src: opts.src || '',
      complete: opts.complete ?? true,
      naturalWidth: opts.naturalWidth ?? 0,
      naturalHeight: opts.naturalHeight ?? 0,
      value: '',
      __visible: opts.visible ?? true,
      getClicked: () => clicked,
      isFocused: () => focused,
      getEvents: () => events,
      focus: () => {
        focused = true;
      },
      click: () => {
        clicked++;
      },
      dispatchEvent: (ev: any) => {
        if (ev?.type) events.push(String(ev.type));
        return true;
      },
      getBoundingClientRect: () => opts.rect || { left: 10, top: 20, width: 120, height: 48 },
      closest: () => null,
      querySelector: () => null,
    };
    return el;
  };

  const mockDocument: any = {
    body: makeEl({ tagName: 'BODY' }),
    querySelectorAll: (selectorText: string) => {
      const matched: any[] = [];
      for (const entry of nodes) {
        if (matchesSelectorList(selectorText, entry.selectors) && !matched.includes(entry.el)) {
          matched.push(entry.el);
        }
      }
      return matched;
    },
    createElement: (tag: string) => {
      if (tag.toLowerCase() === 'canvas') {
        return {
          width: 0,
          height: 0,
          getContext: () => ({
            drawImage: () => {},
          }),
          toDataURL: () => 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAAB',
        };
      }
      return makeEl({ tagName: tag });
    },
  };

  const mockWindow: any = {
    scrollX,
    scrollY,
    getComputedStyle: (el: any) => ({
      display: el?.__visible === false ? 'none' : 'block',
      visibility: 'visible',
      opacity: '1',
    }),
  };

  return { makeEl, mockDocument, mockWindow };
}

function evalInMockDom(expression: string, mockWindow: any, mockDocument: any): any {
  const prevWindow = (globalThis as any).window;
  const prevDocument = (globalThis as any).document;
  try {
    (globalThis as any).window = mockWindow;
    (globalThis as any).document = mockDocument;
    return new Function(`return (${expression})`)();
  } finally {
    if (prevWindow === undefined) delete (globalThis as any).window;
    else (globalThis as any).window = prevWindow;
    if (prevDocument === undefined) delete (globalThis as any).document;
    else (globalThis as any).document = prevDocument;
  }
}

describe('Dashboard CAPTCHA Panel Helpers', () => {
  it('1. isCaptchaInspectableTargetUrl skips blank, devtools, and third-party login URLs while allowing GBF and sec_challenge', () => {
    expect(isCaptchaInspectableTargetUrl('')).toBe(false);
    expect(isCaptchaInspectableTargetUrl('about:blank')).toBe(false);
    expect(isCaptchaInspectableTargetUrl('chrome://newtab/')).toBe(false);
    expect(isCaptchaInspectableTargetUrl('devtools://devtools/bundled/inspector.html')).toBe(false);
    expect(isCaptchaInspectableTargetUrl('https://connect.mobage.jp/login')).toBe(false);
    expect(isCaptchaInspectableTargetUrl('https://sp.mbga.jp/_auth')).toBe(false);
    expect(isCaptchaInspectableTargetUrl('https://accounts.dmm.com/service/login')).toBe(false);

    expect(isCaptchaInspectableTargetUrl('https://game.granbluefantasy.jp/#quest/supporter/980521/1')).toBe(true);
    expect(isCaptchaInspectableTargetUrl('https://connect.mobage.jp/sec_challenge')).toBe(true);
  });

  it('2. CAPTCHA_INSPECT_EXPRESSION returns inactive on clean page, extracts text CAPTCHA image & scroll-adjusted rect, and detects tile CAPTCHA', () => {
    // Clean DOM -> inactive
    const emptyDom = createMockDom({});
    expect(evalInMockDom(CAPTCHA_INSPECT_EXPRESSION, emptyDom.mockWindow, emptyDom.mockDocument)).toEqual({
      active: false,
    });

    // Visible text CAPTCHA DOM
    const textDom = createMockDom({ scrollX: 12, scrollY: 40 });
    const container = textDom.makeEl({
      classes: ['pop-usual', 'verification'],
      rect: { left: 20, top: 80, width: 300, height: 220 },
    });
    const img = textDom.makeEl({
      tagName: 'IMG',
      classes: ['img-verification'],
      src: 'https://game.granbluefantasy.jp/c/i?123',
      naturalWidth: 200,
      naturalHeight: 70,
      rect: { left: 45, top: 110, width: 200, height: 70 },
    });
    const textarea = textDom.makeEl({
      tagName: 'TEXTAREA',
      classes: ['frm-message'],
      rect: { left: 45, top: 190, width: 200, height: 34 },
    });

    const textInspected = evalInMockDom(
      CAPTCHA_INSPECT_EXPRESSION,
      textDom.mockWindow,
      createMockDom({
        scrollX: 12,
        scrollY: 40,
        nodes: [
          { selectors: ['.pop-usual.verification', '.pop-usual'], el: container },
          { selectors: ['img.img-verification', 'img[src*="c/i?"]'], el: img },
          { selectors: ['textarea.frm-message'], el: textarea },
        ],
      }).mockDocument
    );
    expect(textInspected.active).toBe(true);
    expect(textInspected.kind).toBe('text');
    expect(textInspected.hasInput).toBe(true);
    expect(textInspected.tileCount).toBe(0);
    expect(textInspected.dataUrl).toBe('data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAAB');
    expect(textInspected.rect).toEqual({ x: 57, y: 150, width: 200, height: 70 });

    // Visible tile CAPTCHA DOM (no text input)
    const tileDom = createMockDom({});
    const tileModal = tileDom.makeEl({
      classes: ['cnt-verification'],
      rect: { left: 10, top: 20, width: 320, height: 340 },
    });
    const tiles = [1, 2, 3, 4].map(idx =>
      tileDom.makeEl({
        tagName: 'LI',
        classes: ['c-a-i-image'],
        rect: { left: idx * 50, top: 80, width: 48, height: 48 },
      })
    );
    const tileInspected = evalInMockDom(
      CAPTCHA_INSPECT_EXPRESSION,
      tileDom.mockWindow,
      createMockDom({
        nodes: [
          { selectors: ['.cnt-verification'], el: tileModal },
          ...tiles.map(t => ({ selectors: ['li.c-a-i-image'], el: t })),
        ],
      }).mockDocument
    );
    expect(tileInspected.active).toBe(true);
    expect(tileInspected.kind).toBe('tiles');
    expect(tileInspected.tileCount).toBe(4);
    expect(tileInspected.hasInput).toBe(false);
  });

  it('3. buildCaptchaSubmitExpression safely submits text answers, clicks tile indices, and reports missing fields cleanly', () => {
    // Missing DOM elements -> ok: false
    const missingDom = createMockDom({});
    const missingRes = evalInMockDom(
      buildCaptchaSubmitExpression('ab"c\'12'),
      missingDom.mockWindow,
      missingDom.mockDocument
    );
    expect(missingRes.ok).toBe(false);

    // Text CAPTCHA submit with special quotes
    const textDom = createMockDom({});
    const modal = textDom.makeEl({ classes: ['pop-usual', 'verification'] });
    const textarea = textDom.makeEl({ tagName: 'TEXTAREA', classes: ['frm-message'] });
    const sendBtn = textDom.makeEl({ tagName: 'BUTTON', innerText: 'Send' });
    modal.querySelectorAll = () => [sendBtn];
    textarea.closest = () => modal;

    const textSubmitRes = evalInMockDom(
      buildCaptchaSubmitExpression('k9"x\'7'),
      textDom.mockWindow,
      createMockDom({
        nodes: [
          { selectors: ['textarea.frm-message'], el: textarea },
          { selectors: ['.btn-talk-message'], el: sendBtn },
        ],
      }).mockDocument
    );
    expect(textSubmitRes).toEqual({ ok: true });
    expect(textarea.isFocused()).toBe(true);
    expect(textarea.value).toBe('k9"x\'7');
    expect(textarea.getEvents()).toContain('input');
    expect(textarea.getEvents()).toContain('change');
    expect(sendBtn.getClicked()).toBe(1);

    // Tile CAPTCHA submit
    const tileDom = createMockDom({});
    const tileContainer = tileDom.makeEl({ classes: ['cnt-verification'] });
    const submitBtn = tileDom.makeEl({ tagName: 'BUTTON', innerText: 'Send' });
    tileContainer.querySelectorAll = () => [submitBtn];
    const tileEls = [1, 2, 3, 4].map(() => tileDom.makeEl({ tagName: 'LI', classes: ['c-a-i-image'] }));
    tileEls[0].closest = () => tileContainer;

    const tileSubmitRes = evalInMockDom(
      buildCaptchaSubmitExpression('1 3'),
      tileDom.mockWindow,
      createMockDom({
        nodes: tileEls.map(t => ({ selectors: ['li.c-a-i-image'], el: t })),
      }).mockDocument
    );
    expect(tileSubmitRes).toEqual({ ok: true });
    expect(tileEls[0].getClicked()).toBe(1);
    expect(tileEls[1].getClicked()).toBe(0);
    expect(tileEls[2].getClicked()).toBe(1);
    expect(tileEls[3].getClicked()).toBe(0);
    expect(submitBtn.getClicked()).toBe(1);
  });

  it('4. isCaptchaDetectedLogLine matches all Sentinel, diagnostic, and workflow CAPTCHA logs without false positives', () => {
    const positiveLogs = [
      ' 🚨 CRITICAL: GBF CAPTCHA / VERIFICATION CHALLENGE DETECTED! ',
      '[Sentinel] Capturing CAPTCHA artifacts...',
      '[Sentinel] ⏱️ Waiting for operator to solve CAPTCHA in browser window...',
      '[Sentinel] ⏱️ Waiting for operator to solve CAPTCHA in browser (up to 10 minutes)...',
      '[Deep Analysis] 🛑 Access Verification challenge encountered!',
      '[Workflow] 🛑 CAPTCHA detected on startup. Skipping mid-battle resume to preserve puzzle for operator.',
      '[Workflow] [Recovery] 🛑 CAPTCHA terdeteksi saat pemulihan. Menghentikan pemulihan agar user dapat menyelesaikan CAPTCHA.',
      ' 🚨 AUTOMATION PAUSED: GBF CAPTCHA / VERIFICATION DETECTED! ',
      '[Auth] 🚨 Verification Challenge / CAPTCHA detected on screen!',
      'Error: SENTINEL_HALT: Captcha detected and not resolved.',
      'Error: SENTINEL_LOCKED: Automation frozen awaiting human manual resolution.',
    ];
    for (const line of positiveLogs) {
      expect(isCaptchaDetectedLogLine(line)).toBe(true);
    }

    const negativeLogs = [
      'Stop on CAPTCHA:      Enabled (Hard-Freeze & Alert)',
      '[Run 15] Completed in 8.6s | Honors: 0 pt | Overall: 15/∞ runs',
      '[Sentinel] ✅ CAPTCHA is no longer present. Resuming...',
      '[Sentinel] ✅ CAPTCHA solved directly in browser window!',
      '[Sentinel] ✅ CAPTCHA verified and dismissed successfully!',
      '✅ [Sentinel] CAPTCHA resolved in browser! Resuming automation safely.',
      'CAPTCHA Cleared! Resuming automation.',
    ];
    for (const line of negativeLogs) {
      expect(isCaptchaDetectedLogLine(line)).toBe(false);
    }
  });

  it('5. isCaptchaResolvedLogLine matches all Sentinel CAPTCHA clearance log messages', () => {
    expect(isCaptchaResolvedLogLine('[Sentinel] ✅ CAPTCHA is no longer present. Resuming...')).toBe(true);
    expect(isCaptchaResolvedLogLine('[Sentinel] ✅ CAPTCHA solved directly in browser window!')).toBe(true);
    expect(isCaptchaResolvedLogLine('[Sentinel] ✅ CAPTCHA verified and dismissed successfully!')).toBe(true);
    expect(isCaptchaResolvedLogLine('✅ [Sentinel] CAPTCHA resolved in browser! Resuming automation safely.')).toBe(true);
    expect(isCaptchaResolvedLogLine('✅ CAPTCHA Cleared! Player: acc1')).toBe(true);
    expect(isCaptchaResolvedLogLine('🚨 CRITICAL: GBF CAPTCHA / VERIFICATION CHALLENGE DETECTED!')).toBe(false);
  });

  it('6. collectUniqueCaptchaEventTimestamps merges stat captchaEvents with JSONL CAPTCHA timestamps without 60s duplicates', () => {
    const t0 = 1_796_000_000_000;
    const jsonlTs = [t0];
    const statEvents = [
      t0 + 15_000, // within 60s of JSONL record -> deduplicated
      t0 + 120_000, // distinct CAPTCHA event -> kept
      t0 + 145_000, // within 60s of t0+120s -> deduplicated
      t0 + 300_000, // another distinct CAPTCHA event -> kept
      0,
      -5,
    ];

    expect(collectUniqueCaptchaEventTimestamps(jsonlTs, statEvents)).toEqual([
      t0 + 120_000,
      t0 + 300_000,
    ]);
  });

  it('7. SentinelWatchdog.waitForUserToSolveCaptcha waits until CAPTCHA clears and unlocks for auto-resume', async () => {
    const mockPage: any = {
      url: () => 'https://game.granbluefantasy.jp/#quest/supporter/980521/1',
      frames: () => [],
      evaluate: async () => false,
    };
    const stubRelay: any = { sendEmergencyAlert: async () => {} };
    const sentinel = new SentinelWatchdog(mockPage, stubRelay, { enableTwoWayDiscord: false });

    let inspectCalls = 0;
    sentinel.inspectForVerification = async () => {
      inspectCalls++;
      // Keep CAPTCHA active for first 3 polls, then clear for both initial + confirmation checks
      return inspectCalls <= 3;
    };

    (sentinel as any).isLocked = true;
    const resumed = await sentinel.waitForUserToSolveCaptcha(Infinity, 10);

    expect(resumed).toBe(true);
    expect(inspectCalls).toBe(5);
    expect(sentinel.isArmed).toBe(true);
  });

  it('8. SentinelWatchdog.assertSafe exits cleanly without throwing SENTINEL_HALT or leaving page when stop checker triggers', async () => {
    let gotoCount = 0;
    const mockPage: any = {
      url: () => 'https://game.granbluefantasy.jp/#raid/980521001',
      frames: () => [],
      evaluate: async () => true,
      goto: async () => {
        gotoCount++;
        return null;
      },
    };
    const stubRelay: any = { sendEmergencyAlert: async () => {} };
    const sentinel = new SentinelWatchdog(mockPage, stubRelay, {
      enableTwoWayDiscord: false,
      browserWaitTimeoutMs: 50,
    });

    let stopped = false;
    sentinel.setStopChecker(() => stopped);
    setTimeout(() => {
      stopped = true;
    }, 15);

    await sentinel.assertSafe();
    expect(stopped).toBe(true);
    expect(gotoCount).toBe(0);
  });

  it('9. dashboard.html uses Modern Light/Dark theme with pixel themes completely removed', () => {
    const htmlPath = path.resolve(process.cwd(), 'public', 'dashboard.html');
    const html = fs.readFileSync(htmlPath, 'utf-8');

    expect(html).not.toMatch(/pixel-jrpg|pixel-arcade|pixel-win95|ui-style-select|gbf_ui_style|Pixelify Sans|Silkscreen/i);
    expect(html).toContain('data-theme="light"');
    expect(html).toContain('html[data-theme="dark"]');
    expect(html).toContain('btn-theme-toggle');
  });

  it('10. simplifies Live Preview layout (URL + FPS toolbar above canvas, CAPTCHA & input below) and removes KPI trend sparkline', () => {
    const htmlPath = path.resolve(process.cwd(), 'public', 'dashboard.html');
    const html = fs.readFileSync(htmlPath, 'utf-8');

    expect(html).not.toContain('kpi-sparkline-bar');
    expect(html).not.toContain('kpi-sparkline-canvas');

    const previewStart = html.indexOf('<section id="preview-section"');
    const previewEnd = html.indexOf('</section>', previewStart);
    expect(previewStart).toBeGreaterThan(-1);
    expect(previewEnd).toBeGreaterThan(previewStart);
    const previewHtml = html.slice(previewStart, previewEnd);

    const urlIdx = previewHtml.indexOf('id="preview-url-text"');
    const fpsIdx = previewHtml.indexOf('id="preview-fps-select"');
    const stageIdx = previewHtml.indexOf('id="preview-stage"');
    const captchaIdx = previewHtml.indexOf('id="captcha-panel"');
    const typeFormIdx = previewHtml.indexOf('id="preview-type-form"');

    expect(urlIdx).toBeGreaterThan(-1);
    expect(fpsIdx).toBeGreaterThan(urlIdx);
    expect(stageIdx).toBeGreaterThan(fpsIdx);
    expect(captchaIdx).toBeGreaterThan(stageIdx);
    expect(typeFormIdx).toBeGreaterThan(captchaIdx);

    for (const val of ['value="realtime"', 'value="smooth"', 'value="balanced"', 'value="light"']) {
      expect(previewHtml).toContain(val);
    }
  });

  it('11. organizes State 1 setup workspace and State 2 multi-pane Live Preview + slide-in right panel', () => {
    const htmlPath = path.resolve(process.cwd(), 'public', 'dashboard.html');
    const html = fs.readFileSync(htmlPath, 'utf-8');

    expect(html).toContain('<main id="main-content" class="shell is-setup-mode">');
    const setupIdx = html.indexOf('id="ops-setup-workspace"');
    const runningIdx = html.indexOf('id="ops-running-workspace"');
    expect(setupIdx).toBeGreaterThan(-1);
    expect(runningIdx).toBeGreaterThan(setupIdx);
    expect(html).not.toContain('btn-preview-open-windowed');
    expect(html).not.toContain('btn-preview-open');

    const runningHtml = html.slice(runningIdx, html.indexOf('</main>', runningIdx));
    const previewIdx = runningHtml.indexOf('id="preview-section"');
    const rightPanelIdx = runningHtml.indexOf('class="running-right-panel"');
    expect(previewIdx).toBeGreaterThan(-1);
    expect(rightPanelIdx).toBeGreaterThan(previewIdx);

    const centerHtml = runningHtml.slice(0, rightPanelIdx);
    for (const id of [
      'preview-breadcrumb',
      'btn-preview-toggle',
      'preview-fps-select',
      'btn-preview-edit-preset',
      'btn-preview-toggle-type',
      'btn-preview-stop',
      'btn-preview-close-workspace',
    ]) {
      expect(centerHtml).toContain(`id="${id}"`);
    }
    expect(centerHtml).toContain('class="preview-floating-bar"');
    expect(centerHtml).toContain('Tutup Preview');

    const rightHtml = runningHtml.slice(rightPanelIdx);
    for (const id of [
      'running-info-panel',
      'preview-completed-runs',
      'preview-elapsed-time',
      'metric-run',
      'metric-enemy',
      'metric-honors',
      'metric-timer',
      'sse-status',
      'monitor-section',
      'monitor-account-badge',
      'log-container',
      'btn-running-daily',
    ]) {
      expect(rightHtml).toContain(`id="${id}"`);
    }

    const startMarker = 'function resolveOpsWorkspaceMode(job, recorder, monitorOpenFlag)';
    const endMarker = 'function updateRunningBreadcrumb(job)';
    const startIdx = html.indexOf(startMarker);
    const endIdx = html.indexOf(endMarker);
    expect(startIdx).toBeGreaterThan(-1);
    expect(endIdx).toBeGreaterThan(startIdx);
    const snippet = html.slice(startIdx, endIdx);
    const { resolveOpsWorkspaceMode, shouldShowOpsMonitorPanel } = new Function(
      `${snippet}\nreturn { resolveOpsWorkspaceMode, shouldShowOpsMonitorPanel };`
    )();

    expect(resolveOpsWorkspaceMode(null, null, false)).toBe('setup');
    expect(resolveOpsWorkspaceMode({ running: false }, { active: false }, false)).toBe('setup');
    expect(resolveOpsWorkspaceMode({ running: true }, null, false)).toBe('running');
    expect(resolveOpsWorkspaceMode({ running: false }, null, true)).toBe('running');
    expect(resolveOpsWorkspaceMode({ running: false }, { active: true }, false)).toBe('recording');

    expect(shouldShowOpsMonitorPanel(null, null, false)).toBe(false);
    expect(shouldShowOpsMonitorPanel({ running: true }, { active: false }, false)).toBe(true);
    expect(shouldShowOpsMonitorPanel({ running: false }, { active: true }, false)).toBe(true);
    expect(shouldShowOpsMonitorPanel({ running: false }, { active: false }, true)).toBe(true);
  });
});
