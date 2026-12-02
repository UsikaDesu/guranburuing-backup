import { describe, expect, it } from 'bun:test';
import { UniversalWorkflowEngine } from '../../src/engines/universal-workflow.engine.js';
import { config } from '../../src/config.js';
import type { WorkflowTemplate } from '../../src/types/workflow.types.js';

function createMockViewportPage() {
  const cdpCalls: Array<{ method: string; params?: any }> = [];
  const setViewportCalls: Array<any> = [];

  const mockClient = {
    send: async (method: string, params?: any) => {
      cdpCalls.push({ method, params });
      return {};
    }
  };

  const page: any = {
    url: () => 'https://game.granbluefantasy.jp/#mypage',
    on: () => {},
    off: () => {},
    removeListener: () => {},
    evaluate: async () => undefined,
    setViewport: async (opts: any) => {
      setViewportCalls.push(opts);
    },
    _client: () => mockClient
  };

  return {
    page,
    cdpCalls,
    setViewportCalls
  };
}

function createMinimalTemplate(): WorkflowTemplate {
  return {
    name: 'Viewport Calibration Test',
    questUrl: 'https://game.granbluefantasy.jp/#quest/supporter/980521/1',
    steps: [{ code: 'attack' }],
    isSolo: true,
    mode: 'combat',
    speedProfile: 'fast'
  };
}

const mockSentinel: any = {
  setSessionContext: () => {}
};

describe('Viewport Calibration & Headless Zoom Guard', () => {
  it('1. clears device metrics override and enables touch on local headless (no double-zoom setViewport)', async () => {
    const origHeadless = config.HEADLESS;
    const origAppEnv = config.APP_ENV;
    try {
      (config as any).HEADLESS = true;
      (config as any).APP_ENV = 'local';

      const mock = createMockViewportPage();
      const engine = new UniversalWorkflowEngine(mock.page, mockSentinel, createMinimalTemplate(), 'acc1');
      await engine.ensureViewportAndMobile();

      expect(mock.setViewportCalls.length).toBe(0);
      expect(mock.cdpCalls).toEqual([
        { method: 'Emulation.clearDeviceMetricsOverride', params: undefined },
        { method: 'Emulation.setTouchEmulationEnabled', params: { enabled: true } }
      ]);
    } finally {
      (config as any).HEADLESS = origHeadless;
      (config as any).APP_ENV = origAppEnv;
    }
  });

  it('2. applies explicit 400x640 dsf 1.5 viewport in production VPS mode', async () => {
    const origHeadless = config.HEADLESS;
    const origAppEnv = config.APP_ENV;
    try {
      (config as any).HEADLESS = true;
      (config as any).APP_ENV = 'production';

      const mock = createMockViewportPage();
      const engine = new UniversalWorkflowEngine(mock.page, mockSentinel, createMinimalTemplate(), 'acc1');
      await engine.ensureViewportAndMobile();

      expect(mock.setViewportCalls).toEqual([
        {
          width: 400,
          height: 640,
          isMobile: false,
          hasTouch: true,
          deviceScaleFactor: 1.5
        }
      ]);
      expect(mock.cdpCalls.length).toBe(0);
    } finally {
      (config as any).HEADLESS = origHeadless;
      (config as any).APP_ENV = origAppEnv;
    }
  });

  it('3. updatePage() re-applies ensureViewportAndMobile on recycled/recovered tabs', async () => {
    const origHeadless = config.HEADLESS;
    const origAppEnv = config.APP_ENV;
    try {
      (config as any).HEADLESS = true;
      (config as any).APP_ENV = 'local';

      const initialMock = createMockViewportPage();
      const recycledMock = createMockViewportPage();
      const engine = new UniversalWorkflowEngine(initialMock.page, mockSentinel, createMinimalTemplate(), 'acc1');

      engine.updatePage(recycledMock.page);
      await new Promise(r => setTimeout(r, 20));

      expect(recycledMock.setViewportCalls.length).toBe(0);
      expect(recycledMock.cdpCalls).toEqual([
        { method: 'Emulation.clearDeviceMetricsOverride', params: undefined },
        { method: 'Emulation.setTouchEmulationEnabled', params: { enabled: true } }
      ]);
    } finally {
      (config as any).HEADLESS = origHeadless;
      (config as any).APP_ENV = origAppEnv;
    }
  });
});
