// Peta file:
// - Token tema ganda, animasi halus, kompilasi script, dan keunikan ID DOM
// - Struktur Dual-Layer Left Navigation (Icon Rail + Drawer Sekunder)
// - State 1 Setup Workspace (Top Bar, Preset Cepat, Form Runner, Gauge & Aktivitas)
// - Helper klasifikasi badge kategori template (getCategoryBadgeMeta)

import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'bun:test';

const DASHBOARD_HTML_PATH = path.resolve(process.cwd(), 'public', 'dashboard.html');
const dashboardHtml = fs.readFileSync(DASHBOARD_HTML_PATH, 'utf-8');

describe('SaaS Dashboard Workspace Layout', () => {
  // Bagian ini memeriksa token tema ganda, aturan motion, keunikan ID DOM, kompilasi skrip, dan larangan em-dash.
  it('1. defines Light & Dark SaaS tokens, fluid motion, valid scripts, unique DOM IDs, and zero em-dashes', () => {
    expect(dashboardHtml).toContain('--bg-canvas: #f8fafc;');
    expect(dashboardHtml).toContain('--bg-surface: #ffffff;');
    expect(dashboardHtml).toContain('--border-subtle: #e2e8f0;');
    expect(dashboardHtml).toContain('--accent: #4f46e5;');
    expect(dashboardHtml).toContain('html[data-theme="dark"]');
    expect(dashboardHtml).toContain('cubic-bezier(0.22, 1, 0.36, 1)');
    expect(dashboardHtml).toContain('@media (prefers-reduced-motion: reduce)');
    expect(dashboardHtml).toContain('<meta name="theme-color" content="#f8fafc">');

    for (const cls of ['.cat-badge', '.cat-event', '.cat-raid', '.cat-daily', '.cat-gw', '.cat-custom']) {
      expect(dashboardHtml).toContain(cls);
    }

    expect(dashboardHtml.includes('\u2014')).toBe(false);

    const htmlNoComments = dashboardHtml.replace(/<!--[\s\S]*?-->/g, '');
    const scriptRe = /<script\b([^>]*)>([\s\S]*?)<\/script>/gi;
    let match: RegExpExecArray | null;
    let compiledCount = 0;
    while ((match = scriptRe.exec(htmlNoComments)) !== null) {
      const attrs = match[1] || '';
      const body = match[2] || '';
      if (/application\/(ld\+)?json/i.test(attrs)) {
        JSON.parse(body);
      } else {
        new Function(body);
      }
      compiledCount++;
    }
    expect(compiledCount).toBeGreaterThanOrEqual(2);

    const htmlWithoutScripts = htmlNoComments.replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, '');
    const idRe = /\bid="([^"]+)"/g;
    const idCounts = new Map<string, number>();
    let idMatch: RegExpExecArray | null;
    while ((idMatch = idRe.exec(htmlWithoutScripts)) !== null) {
      const id = idMatch[1];
      idCounts.set(id, (idCounts.get(id) || 0) + 1);
    }
    const duplicateIds = [...idCounts.entries()].filter(([, count]) => count > 1);
    expect(duplicateIds).toEqual([]);
  });

  // Bagian ini memverifikasi Floating Centered Icon Rail Pill beserta 7 tujuan rail, tanpa drawer template sekunder, dan modal Disclaimer awal.
  it('2. provides Floating Icon Rail Pill with Mass Monitor, no template drawer, Disclaimer modal, and top-right account switcher', () => {
    expect(dashboardHtml).toContain('id="app-sidebar"');
    expect(dashboardHtml).toContain('class="icon-rail"');
    expect(dashboardHtml).toContain('class="icon-rail-pill"');
    expect(dashboardHtml).toContain('border-radius: var(--radius-lg);');
    expect(dashboardHtml).toContain('border-radius: 10px;');
    expect(dashboardHtml).toContain('width: 64px;');
    expect(dashboardHtml).toContain('position: fixed;\n      left: 0;\n      top: 50%;');
    expect(dashboardHtml).not.toContain('id="btn-drawer-toggle"');
    expect(dashboardHtml).not.toContain('class="rail-brand-mark"');
    expect(dashboardHtml).toContain('id="disclaimer-modal"');
    expect(dashboardHtml).toContain('id="disclaimer-dont-show"');
    expect(dashboardHtml).toContain('id="btn-disclaimer-accept"');
    expect(dashboardHtml).toContain('gbf_disclaimer_hide_v1');

    for (const dest of ['workflow', 'settings', 'monitor', 'calendar', 'analytics', 'accounts', 'system']) {
      expect(dashboardHtml).toContain(`data-dest="${dest}"`);
    }
    expect(dashboardHtml).not.toContain('id="rail-nav-stats"');
    expect(dashboardHtml).not.toContain('id="tab-panel-stats"');
    expect(dashboardHtml).toContain('id="rail-nav-monitor"');
    expect(dashboardHtml).toContain('data-tooltip="Monitoring Massal"');

    expect(dashboardHtml).not.toContain('id="secondary-drawer"');
    expect(dashboardHtml).not.toContain('id="drawer-account-select"');
    expect(dashboardHtml).not.toContain('elDrawerAccountSelect');
    expect(dashboardHtml).not.toContain('id="accounts-list"');
    expect(dashboardHtml).not.toContain('id="btn-drawer-add-account"');
    expect(dashboardHtml).not.toContain('id="drawer-category-accordion"');
    expect(dashboardHtml).not.toContain('renderDrawerCategoryAccordion');
    expect(dashboardHtml).toContain('.acc-dot');

    expect(dashboardHtml).toContain('id="monitor-view"');
    expect(dashboardHtml).toContain('id="mass-monitor-grid"');
    expect(dashboardHtml).not.toContain('id="btn-mass-preview-toggle"');
    expect(dashboardHtml).not.toContain('id="mass-monitor-heading"');
    expect(dashboardHtml).not.toContain('id="btn-mass-add-account"');
    expect(dashboardHtml).not.toContain('id="btn-mass-back-ops"');
    expect(dashboardHtml).toContain('id="mass-add-modal"');
    expect(dashboardHtml).toContain('id="mass-control-modal"');
    expect(dashboardHtml).toContain('id="mass-ctrl-form"');

    expect(dashboardHtml).not.toContain('data-mass-filter="running"');
    expect(dashboardHtml).not.toContain('data-mass-filter="attention"');
    expect(dashboardHtml).not.toContain('data-mass-filter="idle"');
    expect(dashboardHtml).not.toContain('massFilterButtons');
    expect(dashboardHtml).toContain("if (elTopbarMonitorActions) elTopbarMonitorActions.classList.toggle('hidden', next !== 'monitor');");

    const topbarStartForMass = dashboardHtml.indexOf('<header class="topbar">');
    const topbarEndForMass = dashboardHtml.indexOf('</header>', topbarStartForMass);
    const topbarMassSlice = dashboardHtml.slice(topbarStartForMass, topbarEndForMass);
    expect(topbarMassSlice).toContain('GBF Control Panel');
    expect(topbarMassSlice).toContain('id="topbar-monitor-actions"');
    expect(topbarMassSlice).toContain('id="btn-mass-stop-all"');
    expect(topbarMassSlice).toContain('id="btn-mass-density-detail"');
    expect(topbarMassSlice).toContain('id="btn-mass-density-compact"');

    expect(dashboardHtml).toContain('massPreviewPausedByAccount');
    expect(dashboardHtml).toContain("'Stop Preview'");
    expect(dashboardHtml).toContain("'Mulai Preview'");
    expect(dashboardHtml).toContain("'Hentikan Bot'");
    expect(dashboardHtml).toContain('mass-acc-tooltip');
    expect(dashboardHtml).toContain('mass-card-title-trigger');
    expect(dashboardHtml).toContain('mass-fps-select');
    expect(dashboardHtml).toContain('data-mass-fps');
    expect(dashboardHtml).toContain('MASS_FPS_OPTIONS');
    expect(dashboardHtml).toContain('headRight.appendChild(badge);\n          headRight.appendChild(fpsSelect);');
    expect(dashboardHtml).toContain('id="btn-mass-density-detail"');
    expect(dashboardHtml).toContain('id="btn-mass-density-compact"');
    expect(dashboardHtml).toContain('mass-monitor-grid.is-compact');
    expect(dashboardHtml).toContain('id="mass-spotlight-modal"');
    expect(dashboardHtml).toContain('id="mass-spotlight-img"');
    expect(dashboardHtml).toContain('id="mass-spotlight-fps"');
    expect(dashboardHtml).toContain('mass-mini-sub-pill');
    expect(dashboardHtml).toContain('mass-live-pill');
    expect(dashboardHtml).toContain('modalDialogPopIn');
    expect(dashboardHtml).toContain('statusDotPulse');
    expect(dashboardHtml).toContain('id="footer-conn-dot"');
    expect(dashboardHtml).not.toContain('id="mass-monitor-hint"');
  });

  // Bagian ini memastikan topbar memiliki searchable combobox sesuai kategori, switch account pojok kanan atas, dan State 2 proporsional.
  it('3. provides searchable topbar combobox, top-right account switcher, and tuned State 2 proportions', () => {
    const setupStart = dashboardHtml.indexOf('id="ops-setup-workspace"');
    const runningStart = dashboardHtml.indexOf('id="ops-running-workspace"');
    expect(setupStart).toBeGreaterThan(-1);
    expect(runningStart).toBeGreaterThan(setupStart);

    const topbarStart = dashboardHtml.indexOf('<header class="topbar">');
    const topbarEnd = dashboardHtml.indexOf('</header>', topbarStart);
    expect(topbarStart).toBeGreaterThan(-1);
    expect(topbarEnd).toBeGreaterThan(topbarStart);
    const topbarHtml = dashboardHtml.slice(topbarStart, topbarEnd);

    expect(topbarHtml).toContain('id="topbar-command"');
    expect(topbarHtml).toContain('id="topbar-template-search"');
    expect(topbarHtml).toContain('role="combobox"');
    expect(topbarHtml).toContain('id="topbar-template-dropdown"');
    expect(topbarHtml).toContain('id="btn-topbar-combo-toggle"');
    expect(topbarHtml).toContain('id="topbar-category-filter"');
    expect(topbarHtml).toContain('id="btn-topbar-start"');
    expect(topbarHtml).toContain('id="topbar-account-box"');
    expect(topbarHtml).toContain('id="topbar-account-select"');
    expect(topbarHtml).toContain('id="topbar-account-dot"');
    expect(topbarHtml).not.toContain('id="btn-test-sound"');
    for (const id of ['btn-sound-toggle', 'btn-notif-toggle', 'btn-theme-toggle', 'btn-disclaimer-open']) {
      expect(topbarHtml).toContain(`id="${id}"`);
    }
    expect(topbarHtml).toContain('class="topbar-brand-mark"');
    expect(topbarHtml).toContain('/dashboard-icon.svg');
    expect(topbarHtml).toContain('topbar-icon-btn');
    expect(dashboardHtml).toContain("if (elTopbarCommand) elTopbarCommand.classList.toggle('hidden', next !== 'ops');");

    const setupHtml = dashboardHtml.slice(setupStart, runningStart);
    expect(setupHtml).not.toContain('id="category-filter"');
    expect(setupHtml).not.toContain('id="template-search"');
    expect(dashboardHtml).not.toContain('elCategoryFilter');
    expect(dashboardHtml).not.toContain('elTemplateSearch');
    expect(setupHtml).toContain('id="btn-test-sound"');

    for (const id of [
      'recent-presets-grid',
      'runner-form',
      'setup-cpu-diet-check',
      'btn-edit-template',
      'btn-new-template',
      'btn-record-macro',
      'gauge-winrate-arc',
      'kpi-win-rate',
      'kpi-today-runs',
      'kpi-avg-clear',
      'kpi-safe-streak',
      'setup-recent-activity',
      'btn-run-daily',
      'btn-standby',
    ]) {
      expect(setupHtml).toContain(`id="${id}"`);
    }

    expect(dashboardHtml).toContain('grid-template-columns: minmax(400px, 460px) minmax(0, 1fr);');
    expect(dashboardHtml).toContain('height: clamp(340px, 48vh, 520px);');
    expect(dashboardHtml).toContain('id="btn-preview-toggle-type"');
    expect(dashboardHtml).toContain('id="preview-type-form" class="field hidden"');

    const filterStart = dashboardHtml.indexOf('function getFilteredTemplatesForAccount(accountId, category, query)');
    const filterEnd = dashboardHtml.indexOf('function setTopbarComboOpen(open)', filterStart);
    expect(filterStart).toBeGreaterThan(-1);
    expect(filterEnd).toBeGreaterThan(filterStart);
    const filterSnippet = dashboardHtml.slice(filterStart, filterEnd);
    const mockTemplates = [
      { id: 'event_meat', name: 'Event Meat', category: 'Event', accountId: 'acc1' },
      { id: 'event_ex', name: 'Event Extreme', category: 'Event', accountId: '' },
      { id: 'raid_pbhl', name: 'Proto Bahamut HL', category: 'Raid', accountId: '' },
    ];
    const { getFilteredTemplatesForAccount } = new Function(
      'getTemplatesForAccount',
      `${filterSnippet}\nreturn { getFilteredTemplatesForAccount };`
    )(() => mockTemplates);

    expect(getFilteredTemplatesForAccount('acc1', 'Event', '').map((t: any) => t.id)).toEqual(['event_meat', 'event_ex']);
    expect(getFilteredTemplatesForAccount('acc1', 'Event', 'extreme').map((t: any) => t.id)).toEqual(['event_ex']);
    expect(getFilteredTemplatesForAccount('acc1', 'Raid', 'event')).toEqual([]);
    expect(getFilteredTemplatesForAccount('acc1', 'ACCOUNT_ONLY', '').map((t: any) => t.id)).toEqual(['event_meat']);
  });

  // Bagian ini menguji fungsi getCategoryBadgeMeta untuk pemetaan kategori preset ke badge warna semantik.
  it('4. classifies template categories via getCategoryBadgeMeta', () => {
    const startMarker = 'function getCategoryBadgeMeta(category)';
    const endMarker = 'function syncRailActiveIndicator()';
    const startIdx = dashboardHtml.indexOf(startMarker);
    const endIdx = dashboardHtml.indexOf(endMarker);
    expect(startIdx).toBeGreaterThan(-1);
    expect(endIdx).toBeGreaterThan(startIdx);

    const snippet = dashboardHtml.slice(startIdx, endIdx);
    const { getCategoryBadgeMeta } = new Function(
      `${snippet}\nreturn { getCategoryBadgeMeta };`
    )();

    expect(getCategoryBadgeMeta('Event')).toEqual({ cls: 'cat-badge cat-event', label: 'Event' });
    expect(getCategoryBadgeMeta('Raid Gold')).toEqual({ cls: 'cat-badge cat-raid', label: 'Raid Gold' });
    expect(getCategoryBadgeMeta('Daily Pro Skip')).toEqual({ cls: 'cat-badge cat-daily', label: 'Daily Pro Skip' });
    expect(getCategoryBadgeMeta('GW Meat')).toEqual({ cls: 'cat-badge cat-gw', label: 'GW Meat' });
    expect(getCategoryBadgeMeta('Khusus')).toEqual({ cls: 'cat-badge cat-custom', label: 'Khusus' });
  });

  // Bagian ini menguji tombol Ketik Manual pada State 2 dan null-safety filter topbar saat kontrol tidak tersedia.
  it('5. toggles preview manual typing form cleanly and guards null topbar filters', () => {
    const toggleStart = dashboardHtml.indexOf('if (elBtnPreviewToggleType && elPreviewTypeForm)');
    const toggleEnd = dashboardHtml.indexOf("document.addEventListener('keydown'", toggleStart);
    expect(toggleStart).toBeGreaterThan(-1);
    expect(toggleEnd).toBeGreaterThan(toggleStart);
    const toggleSnippet = dashboardHtml.slice(toggleStart, toggleEnd);

    const formClasses = new Set<string>(['field', 'hidden']);
    const btnClasses = new Set<string>(['btn']);
    const attrs: Record<string, string> = { 'aria-expanded': 'false' };
    let clickHandler: (() => void) | null = null;
    let focusCount = 0;

    const elPreviewTypeForm = {
      classList: {
        contains: (c: string) => formClasses.has(c),
        toggle: (c: string, force?: boolean) => {
          const next = force === undefined ? !formClasses.has(c) : Boolean(force);
          if (next) formClasses.add(c);
          else formClasses.delete(c);
        },
      },
    };
    const elBtnPreviewToggleType = {
      addEventListener: (_ev: string, fn: () => void) => {
        clickHandler = fn;
      },
      setAttribute: (k: string, v: string) => {
        attrs[k] = v;
      },
      classList: {
        toggle: (c: string, force?: boolean) => {
          const next = force === undefined ? !btnClasses.has(c) : Boolean(force);
          if (next) btnClasses.add(c);
          else btnClasses.delete(c);
        },
      },
    };
    const elPreviewTextInput = {
      focus: () => {
        focusCount++;
      },
    };

    new Function('elBtnPreviewToggleType', 'elPreviewTypeForm', 'elPreviewTextInput', toggleSnippet)(
      elBtnPreviewToggleType,
      elPreviewTypeForm,
      elPreviewTextInput
    );

    expect(clickHandler).not.toBeNull();
    clickHandler!();
    expect(formClasses.has('hidden')).toBe(false);
    expect(attrs['aria-expanded']).toBe('true');
    expect(btnClasses.has('is-active')).toBe(true);
    expect(focusCount).toBe(1);

    clickHandler!();
    expect(formClasses.has('hidden')).toBe(true);
    expect(attrs['aria-expanded']).toBe('false');
    expect(btnClasses.has('is-active')).toBe(false);
    expect(focusCount).toBe(1);

    const catStart = dashboardHtml.indexOf('function renderCategoryFilterForAccount(accountId)');
    const catEnd = dashboardHtml.indexOf('function renderTemplateMeta()', catStart);
    expect(catStart).toBeGreaterThan(-1);
    expect(catEnd).toBeGreaterThan(catStart);
    const catSnippet = dashboardHtml.slice(catStart, catEnd);
    const { renderCategoryFilterForAccount } = new Function(
      'elTopbarCategoryFilter',
      'getTemplatesForAccount',
      'getAccountDisplayName',
      `${catSnippet}\nreturn { renderCategoryFilterForAccount };`
    )(null, () => [], () => 'acc1');
    expect(() => renderCategoryFilterForAccount('acc1')).not.toThrow();
  });

  // Bagian ini memastikan warna tema Light/Dark bebas hardcoded gelap, variabel CSS lengkap, gauge stabil, tooltip rail aktif, dan CSS usang bersih.
  it('6. uses theme tokens without undefined vars, refines control borders, stabilizes gauge, adds rail tooltips, and removes dead CSS', () => {
    expect(dashboardHtml).toContain('--border-control: #cbd5e1;');
    expect(dashboardHtml).toContain('--border-control: rgba(148, 163, 184, 0.28);');
    expect(dashboardHtml).toContain('border: 1px solid var(--border-control);');

    const styleOnly = dashboardHtml.slice(dashboardHtml.indexOf('<style>'), dashboardHtml.indexOf('</style>'));
    const definedVars = new Set<string>();
    const defRe = /(--[a-zA-Z0-9_-]+)\s*:/g;
    let m: RegExpExecArray | null;
    while ((m = defRe.exec(styleOnly)) !== null) {
      definedVars.add(m[1]);
    }
    const usedVars = new Set<string>();
    const useRe = /var\(\s*(--[a-zA-Z0-9_-]+)/g;
    while ((m = useRe.exec(dashboardHtml)) !== null) {
      usedVars.add(m[1]);
    }
    const undefinedVars = [...usedVars].filter(v => v !== '--stagger' && !definedVars.has(v));
    expect(undefinedVars).toEqual([]);

    expect(styleOnly).not.toContain('rgba(15, 23, 42, 0.55)');
    expect(styleOnly).not.toContain('rgba(15, 23, 42, 0.65)');
    expect(styleOnly).not.toContain('rgba(15, 23, 42, 0.7)');
    expect(styleOnly).not.toContain('rgba(0, 0, 0, 0.35)');
    expect(styleOnly).not.toContain('rgba(255, 255, 255, 0.08)');

    expect(dashboardHtml).toContain('class="gauge-stage"');
    expect(styleOnly).toContain('.gauge-stage');
    expect(styleOnly).not.toContain('margin-top: -38px;');
    expect(styleOnly).toContain('grid-template-columns: repeat(auto-fit, minmax(115px, 1fr));');

    expect(styleOnly).toContain('.icon-rail [data-tooltip]::after');
    expect(dashboardHtml).toContain('id="rail-nav-workflow"');
    expect(dashboardHtml).toContain('data-tooltip="Workflow &amp; Runner"');
    expect(dashboardHtml).toContain('data-tooltip="Monitoring Massal"');

    for (const dead of [
      '.control-tabs',
      '.tab-btn',
      '.view-switcher',
      '.view-tab-btn',
      '.kpi-strip-panel',
      '.kpi-strip',
      '.kpi-card',
      '.preview-header',
      '.preview-header-bar',
      '.preview-run-stats',
    ]) {
      expect(styleOnly).not.toContain(dead);
    }

    for (const active of ['.kpi-label', '.preview-stat-chip', '.preview-stat-label', '.preview-stat-val']) {
      expect(styleOnly).toContain(active);
    }
  });
});
