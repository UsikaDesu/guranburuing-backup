import { describe, expect, it } from 'bun:test';
import fs from 'fs';
import path from 'path';
import { validateWorkflowTemplate } from '../../src/templates/template-schema.js';
import { SEARCH_RAID_CATALOG, getCategorizedRaidCatalog } from '../../src/domain/assist/search-raid.catalog.js';

function loadPresetTurnHelpers(): {
  normalizeVisualStepCode: (step: any) => string;
  summarizeVisualStep: (step: any) => string;
  groupVisualStepsByTurn: (steps: any[]) => Array<{
    kind: 'turn' | 'result';
    turn: number;
    label: string;
    hasAuto: boolean;
    attackIndex: number;
    items: Array<{ step: any; index: number; normCode: string }>;
  }>;
  parseRaidSlotsInput: (raw: string) => number[];
  isAssistTemplateObject: (tmpl: any) => boolean;
  FALLBACK_RAID_CATALOG: any[];
  formatRaidOptionLabel: (entry: any) => string;
  groupRaidCatalogEntries: (raids: any[]) => Array<{
    category: string;
    label: string;
    starTier: number;
    order: number;
    items: any[];
  }>;
  findRaidCatalogEntry: (tmpl: any, catalog: any[]) => any;
} {
  const htmlPath = path.resolve(process.cwd(), 'public', 'dashboard.html');
  const html = fs.readFileSync(htmlPath, 'utf-8');
  const startMarker = 'function normalizeVisualStepCode(step)';
  const endMarker = 'function renderVisualSteps()';
  const startIdx = html.indexOf(startMarker);
  const endIdx = html.indexOf(endMarker);
  if (startIdx === -1 || endIdx === -1 || endIdx <= startIdx) {
    throw new Error('Could not locate Visual Preset Editor turn-grouping helpers inside public/dashboard.html');
  }
  const snippet = html.slice(startIdx, endIdx);

  const assistStartMarker = 'function parseRaidSlotsInput(raw)';
  const assistEndMarker = 'async function ensureRaidCatalogLoaded()';
  const assistStartIdx = html.indexOf(assistStartMarker);
  const assistEndIdx = html.indexOf(assistEndMarker);
  if (assistStartIdx === -1 || assistEndIdx === -1 || assistEndIdx <= assistStartIdx) {
    throw new Error('Could not locate Visual Preset Editor Join Raid helpers inside public/dashboard.html');
  }
  const assistSnippet = html.slice(assistStartIdx, assistEndIdx);

  const factory = new Function(
    `${snippet}\n${assistSnippet}\nreturn { normalizeVisualStepCode, summarizeVisualStep, groupVisualStepsByTurn, parseRaidSlotsInput, isAssistTemplateObject, FALLBACK_RAID_CATALOG, formatRaidOptionLabel, groupRaidCatalogEntries, findRaidCatalogEntry };`
  );
  return factory();
}

function readTemplateObject(fileName: string): any {
  const tmplPath = path.resolve(process.cwd(), 'templates', fileName);
  return JSON.parse(fs.readFileSync(tmplPath, 'utf-8'));
}

function readTemplateSteps(fileName: string): any[] {
  const raw = readTemplateObject(fileName);
  return Array.isArray(raw.steps) ? raw.steps : [];
}

describe('Dashboard Visual Preset Editor - Per-Turn Grouping', () => {
  const {
    normalizeVisualStepCode,
    summarizeVisualStep,
    groupVisualStepsByTurn,
    parseRaidSlotsInput,
    isAssistTemplateObject,
    FALLBACK_RAID_CATALOG,
    formatRaidOptionLabel,
    groupRaidCatalogEntries,
    findRaidCatalogEntry,
  } = loadPresetTurnHelpers();

  it('1. returns empty array when steps list is empty', () => {
    expect(groupVisualStepsByTurn([])).toEqual([]);
  });

  it('2. groups single-turn summon kill template into Turn 1', () => {
    const steps = readTemplateSteps('rekaman-acc1-1846.json');
    const groups = groupVisualStepsByTurn(steps);

    expect(groups.length).toBe(1);
    expect(groups[0].kind).toBe('turn');
    expect(groups[0].turn).toBe(1);
    expect(groups[0].label).toBe('Turn 1');
    expect(groups[0].items.map(it => summarizeVisualStep(it.step))).toEqual(['Summon 6']);
  });

  it('3. keeps mid-turn summon reload + post-attack reload inside Turn 1 and separates confirm_result (gw-nm95-dark.json)', () => {
    const steps = readTemplateSteps('gw-nm95-dark.json');
    const groups = groupVisualStepsByTurn(steps);

    expect(groups.length).toBe(2);
    expect(groups[0].kind).toBe('turn');
    expect(groups[0].turn).toBe(1);
    expect(groups[0].label).toBe('Turn 1');
    expect(groups[0].attackIndex).toBe(8);
    expect(groups[0].items.length).toBe(10);
    expect(groups[0].items.map(it => it.normCode)).toEqual([
      'skill',
      'quick_call',
      'reload',
      'skill',
      'skill',
      'skill',
      'skill',
      'skill',
      'attack',
      'reload',
    ]);

    expect(groups[1].kind).toBe('result');
    expect(groups[1].label).toBe('Penutup / Result');
    expect(groups[1].items.length).toBe(1);
    expect(summarizeVisualStep(groups[1].items[0].step)).toBe('Confirm Result');
  });

  it('4. splits multi-turn PBHL rotation into Turn 1, Turn 2, Turn 3, and Penutup / Result (gb-pbhl-reload-skills.json)', () => {
    const steps = readTemplateSteps('gb-pbhl-reload-skills.json');
    const groups = groupVisualStepsByTurn(steps);

    expect(groups.length).toBe(4);
    expect(groups.map(g => g.label)).toEqual(['Turn 1', 'Turn 2', 'Turn 3', 'Penutup / Result']);
    expect(groups[0].items.length).toBe(13);
    expect(groups[0].attackIndex).toBe(10);
    expect(groups[1].items.length).toBe(3);
    expect(groups[1].attackIndex).toBe(13);
    expect(groups[2].items.length).toBe(2);
    expect(groups[2].attackIndex).toBe(16);
    expect(groups[3].items.length).toBe(1);
  });

  it('5. marks Full Auto hybrid rotations clearly as Turn N+ (Auto) (gw-nm150-fa.json)', () => {
    const steps = readTemplateSteps('gw-nm150-fa.json');
    const groups = groupVisualStepsByTurn(steps);

    expect(groups.length).toBe(2);
    expect(groups[0].kind).toBe('turn');
    expect(groups[0].hasAuto).toBe(true);
    expect(groups[0].label).toBe('Turn 1+ (Auto)');
    expect(groups[0].items.map(it => summarizeVisualStep(it.step))).toEqual([
      'C4S1',
      'Summon 2',
      'Full Auto + F5',
    ]);
    expect(groups[1].label).toBe('Penutup / Result');
  });

  it('6. handles explicit wait_turn jumps, step normalization, and targeted/potion/wait summaries', () => {
    const groups = groupVisualStepsByTurn([
      { code: 'skill', character: 1, skill: 4, targetCharacter: 1 },
      { code: 'attack' },
      { code: 'wait_turn', turn: 3 },
      { code: 'heal', potionType: 'green' },
      { code: 'wait', ms: 500 },
      { action: 'full_auto', mode: 'semi', reloadAfterAttack: false },
      { code: 'f5' },
      { code: 'confirm_result' },
    ]);

    expect(groups.map(g => g.label)).toEqual(['Turn 1', 'Turn 3+ (Auto)', 'Penutup / Result']);
    expect(groups[0].items.map(it => summarizeVisualStep(it.step))).toEqual(['C1S4->C1', 'Attack']);
    expect(groups[1].items.map(it => summarizeVisualStep(it.step))).toEqual([
      'wait_turn',
      'Green Pot',
      'Wait 500ms',
      'Semi Auto',
      'F5',
    ]);
    expect(groups[2].items.map(it => summarizeVisualStep(it.step))).toEqual(['Confirm Result']);
    expect(normalizeVisualStepCode({ code: 'f5' })).toBe('reload');
    expect(normalizeVisualStepCode({ action: 'full_auto' })).toBe('auto');
  });

  it('7. parses comma-separated Raid Finder slots strictly within 1..4 without duplicates', () => {
    expect(parseRaidSlotsInput('')).toEqual([]);
    expect(parseRaidSlotsInput('1')).toEqual([1]);
    expect(parseRaidSlotsInput('1, 2, 9, 0, -1, 2, abc, 4')).toEqual([1, 2, 4]);
    expect(parseRaidSlotsInput('3,4,1')).toEqual([3, 4, 1]);
  });

  it('8. detects Join Raid / Assist presets from real templates and URL/slot heuristics', () => {
    const pbhl = readTemplateObject('gb-pbhl.json');
    const seofon = readTemplateObject('raid-seofon.json');
    const leech = readTemplateObject('leech-celeste-ater.json');

    expect(isAssistTemplateObject(pbhl)).toBe(true);
    expect(isAssistTemplateObject(seofon)).toBe(true);
    expect(isAssistTemplateObject(leech)).toBe(true);
    expect(isAssistTemplateObject({ mode: 'combat', questUrl: 'https://game.granbluefantasy.jp/#quest/supporter/305161/1' })).toBe(false);
    expect(isAssistTemplateObject({ questUrl: 'https://game.granbluefantasy.jp/#quest/assist' })).toBe(true);
  });

  it('9. validates Join Raid preset payloads generated by Visual Editor against WorkflowTemplateSchema', () => {
    const assistTemplate = {
      name: 'Join PBHL Blue Chest',
      mode: 'assist',
      questUrl: 'https://game.granbluefantasy.jp/#quest/assist',
      speedProfile: 'fast',
      supporterPriority: ['Kaguya', 'Nobiyo'],
      autoElixir: false,
      autoBerry: true,
      targetEnemy: 'Proto Bahamut HL',
      raidSlot: 1,
      autoSetRaid: true,
      evaluatorStrategy: 'honor',
      targetScore: 1500000,
      exitIfHpPct: 20,
      minHpPct: 25,
      maxHpPct: 100,
      minPlayers: 1,
      maxPlayers: 18,
      minBatchClaim: 2,
      maxBatchClaim: 4,
      humanMotor: true,
      stopOnCaptcha: true,
      steps: [
        { code: 'quick_call' },
        { code: 'attack', reloadAfterAttack: true },
        { code: 'confirm_result' },
      ],
    };

    const result = validateWorkflowTemplate(assistTemplate);
    expect(result.valid).toBe(true);
    expect(result.errors).toEqual([]);
    expect(result.warnings).toEqual([]);
  });

  it('10. keeps FALLBACK_RAID_CATALOG 100% synced with SEARCH_RAID_CATALOG and sorts groups ascending from ★5 to ★9', () => {
    const serverEntries = getCategorizedRaidCatalog();
    expect(FALLBACK_RAID_CATALOG.length).toBe(SEARCH_RAID_CATALOG.length);
    expect(serverEntries.length).toBe(SEARCH_RAID_CATALOG.length);

    const serverMap = new Map(SEARCH_RAID_CATALOG.map(r => [r.questId, r.category]));
    const fallbackMap = new Map(FALLBACK_RAID_CATALOG.map(r => [String(r.questId), r.category]));
    expect(fallbackMap).toEqual(serverMap);

    const groups = groupRaidCatalogEntries(serverEntries);
    expect(groups.map(g => g.category)).toEqual([
      'regalia_m2',
      'ennead',
      'malice_menace',
      'primarch_and_qilin',
      'magna3',
      'dragons',
      'hl_gold_bar',
      'endgame',
      'revans',
      'apex',
    ]);
    for (let i = 1; i < groups.length; i++) {
      expect(groups[i].starTier).toBeGreaterThanOrEqual(groups[i - 1].starTier);
      expect(groups[i].order).toBeGreaterThan(groups[i - 1].order);
    }

    const byCat = new Map(groups.map(g => [g.category, g]));
    expect(byCat.get('hl_gold_bar')!.starTier).toBe(7);
    expect(byCat.get('hl_gold_bar')!.items.map(r => r.bossName)).toEqual([
      'Proto Bahamut',
      'Akasha',
      'Grand Order',
      'Lindwurm',
      'Ultimate Bahamut',
    ]);
    expect(byCat.get('magna3')!.starTier).toBe(6);
    expect(byCat.get('magna3')!.items.map(r => r.bossName)).toContain('Tiamat Aura Omega');
    expect(byCat.get('magna3')!.items.map(r => r.bossName)).toContain('Leviathan Mare Omega');
    expect(byCat.get('ennead')!.starTier).toBe(5);
    expect(byCat.get('ennead')!.items.map(r => r.bossName)).toEqual(
      expect.arrayContaining(['Ra', 'Osiris', 'Horus'])
    );
  });

  it('11. formats dropdown option labels cleanly without duplicating boss prefixes', () => {
    const byId = new Map(FALLBACK_RAID_CATALOG.map(r => [String(r.questId), r]));
    expect(formatRaidOptionLabel(byId.get('305601'))).toBe('Tiamat Aura Omega (Impossible)');
    expect(formatRaidOptionLabel(byId.get('305351'))).toBe('Ra (Impossible)');
    expect(formatRaidOptionLabel(byId.get('301061'))).toBe('Proto Bahamut - Wings of Terror (Impossible)');
    expect(formatRaidOptionLabel(byId.get('303251'))).toBe('Akasha - Omen of the Broken Skies');
    expect(formatRaidOptionLabel(byId.get('305161'))).toBe("Grand Order - The Peacemaker's Wings (Impossible)");
  });

  it('12. matches real templates cleanly with findRaidCatalogEntry and validates string targetRaidQuestId', () => {
    const celeste = readTemplateObject('farm-celeste-ater.json');
    const seofon = readTemplateObject('raid-seofon.json');
    const darkRapture = readTemplateObject('raid-dark-rapture-hard.json');
    const pbhl = readTemplateObject('gb-pbhl.json');

    expect(findRaidCatalogEntry(celeste, FALLBACK_RAID_CATALOG)?.questId).toBe('305621');
    expect(findRaidCatalogEntry(seofon, FALLBACK_RAID_CATALOG)?.questId).toBe('305411');
    expect(findRaidCatalogEntry(darkRapture, FALLBACK_RAID_CATALOG)?.questId).toBe('303281');
    expect(findRaidCatalogEntry(pbhl, FALLBACK_RAID_CATALOG)).toBeNull();
    expect(findRaidCatalogEntry({ targetEnemy: 'Event Boss Kustom' }, FALLBACK_RAID_CATALOG)).toBeNull();

    const validation = validateWorkflowTemplate({
      name: 'PBHL Dropdown Test',
      mode: 'assist',
      questUrl: 'https://game.granbluefantasy.jp/#quest/assist',
      targetRaidQuestId: '301061',
      targetEnemy: 'Proto Bahamut',
      raidSlot: 1,
      autoSetRaid: true,
      evaluatorStrategy: 'honor',
      steps: [{ code: 'attack', reloadAfterAttack: true }],
    });
    expect(validation.valid).toBe(true);
    expect(validation.errors).toEqual([]);
  });
});
