import { describe, expect, it } from 'bun:test';
import fs from 'fs';
import os from 'os';
import path from 'path';
import {
  BUILTIN_KNOWN_STATUSES,
  StatusCatalogService,
  normalizeStatusId,
  sanitizeStatusEnemyContext,
  sortStatusVariants,
  buildGbfStatusIconCandidateIds,
  buildGbfStatusIconFallbackUrls,
  buildGbfStatusIconUrl,
} from '../../src/engines/universal/status-catalog.service.js';
import {
  parseGbfWikiStatusListLua,
  lookupGbfWikiStatus,
  inferEffectTagFromWiki,
  cleanWikiStatusDisplayName,
} from '../../src/engines/universal/gbf-wiki-status.service.js';
import { detectCharacterSkillSealed } from '../../src/engines/universal/tactical-skill.service.js';

describe('Status Catalog (Kamus Buff & Debuff Auto-Collector)', () => {
  it('normalizes plain and stacked GBF status IDs while rejecting traversal paths', () => {
    expect(normalizeStatusId('7742_12')).toEqual({ baseId: '7742', fullStatus: '7742_12', stack: 12 });
    expect(normalizeStatusId('1383')).toEqual({ baseId: '1383', fullStatus: '1383', stack: null });
    expect(normalizeStatusId('../etc/passwd')).toBeNull();
    expect(normalizeStatusId('abc_12')).toBeNull();
    expect(buildGbfStatusIconUrl('7742_12')).toContain('/status/x64/status_7742_12.png');
    expect(buildGbfStatusIconCandidateIds('7741_12')).toEqual(['7741_12', '7741', '7741_1']);
    const urls = buildGbfStatusIconFallbackUrls('7741_12').map(u => u.url);
    expect(urls.some(u => u.includes('/assets_en/') && u.endsWith('/status_7741_1.png'))).toBe(true);
    expect(urls.some(u => u.includes('/assets/') && u.endsWith('/status_7741_1.png'))).toBe(true);
    expect(sortStatusVariants(['7743_12', '7743_2', '7743_10', '7743_6', '7743_2'])).toEqual([
      '7743_2',
      '7743_6',
      '7743_10',
      '7743_12',
    ]);
  });

  it('sorts catalog entries strictly by numeric ID ascending and collects all observed stack variants without jump on save', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gbf-status-order-'));
    const catalogPath = path.join(tmpDir, 'status-catalog.json');

    try {
      StatusCatalogService.observeBattlePayload(
        {
          player: {
            param: [
              {
                condition: {
                  buff: [{ status: '7743_12' }, { status: '7742_12' }, { status: '67612' }],
                },
              },
            ],
          },
        },
        'GW NM250',
        catalogPath
      );
      StatusCatalogService.observeBattlePayload(
        {
          player: {
            param: [
              {
                condition: {
                  buff: [{ status: '7743_2' }, { status: '7743_6' }],
                },
              },
            ],
          },
        },
        'GW NM250',
        catalogPath
      );

      // Saving an annotation on 67612 must keep strict numeric ascending order & preserve observedVariants
      const before = StatusCatalogService.listEntries({ filter: 'all' }, catalogPath).entries.find(e => e.baseId === '7743');
      expect(before?.observedVariants).toEqual(['7743_2', '7743_6', '7743_12']);
      const black = StatusCatalogService.listEntries({ filter: 'all' }, catalogPath).entries.find(e => e.baseId === '7742');
      expect(black?.observedVariants).toEqual(['7742_12']);

      StatusCatalogService.annotateStatus(
        '67612',
        { name: 'Vikala Stack 2', effectTag: 'normal', kind: 'buff' },
        catalogPath
      );
      const after = StatusCatalogService.listEntries({ filter: 'all' }, catalogPath).entries;
      const numericIds = after.map(e => Number(e.baseId));
      const sortedNumeric = [...numericIds].sort((a, b) => a - b);
      expect(numericIds).toEqual(sortedNumeric);
      expect(after[after.length - 1].baseId).toBe('67612');
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('uses verified builtin seeds and safely prunes stale un-observed builtins while preserving user/observed entries', () => {
    expect(BUILTIN_KNOWN_STATUSES['7741']).toBeUndefined();
    expect(BUILTIN_KNOWN_STATUSES['7743'].sampleStatus).toBe('7743_12');
    expect(BUILTIN_KNOWN_STATUSES['7743'].effectTag).toBe('wing_stack');
    expect(BUILTIN_KNOWN_STATUSES['7742'].effectTag).toBe('wing_stack');
    expect(BUILTIN_KNOWN_STATUSES['3097'].effectTag).toBe('skill_seal');
    expect(BUILTIN_KNOWN_STATUSES['1012'].effectTag).toBe('anti_heal');
    expect(BUILTIN_KNOWN_STATUSES['1263'].name).toBe('Asleep');
    expect(BUILTIN_KNOWN_STATUSES['1097']).toBeUndefined();
    expect(BUILTIN_KNOWN_STATUSES['1397']).toBeUndefined();
    expect(BUILTIN_KNOWN_STATUSES['1949']).toBeUndefined();

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gbf-status-sync-'));
    const catalogPath = path.join(tmpDir, 'status-catalog.json');
    const iconDir = path.join(tmpDir, 'icons');

    try {
      fs.mkdirSync(iconDir, { recursive: true });
      fs.writeFileSync(
        catalogPath,
        JSON.stringify({
          version: 1,
          updatedAt: Date.now(),
          entries: {
            '7741': {
              baseId: '7741',
              sampleStatus: '7741_1',
              kind: 'buff',
              owner: 'player',
              known: true,
              name: 'Wings of Promise',
              description: 'old wrong seed',
              effectTag: 'wing_stack',
              maxObservedStack: 1,
              firstSeenAt: 1,
              lastSeenAt: 0,
              seenCount: 0,
              contexts: [],
              source: 'builtin',
            },
            '1949': {
              baseId: '1949',
              sampleStatus: '1949',
              kind: 'buff',
              owner: 'player',
              known: true,
              name: 'User Custom Note',
              description: 'kept',
              effectTag: 'skill_seal',
              maxObservedStack: null,
              firstSeenAt: 1,
              lastSeenAt: 100,
              seenCount: 2,
              contexts: ['GW'],
              source: 'user',
            },
          },
        }),
        'utf-8'
      );

      StatusCatalogService.invalidateCache(catalogPath);
      const store = StatusCatalogService.loadStore(catalogPath);
      expect(store.entries['7741']).toBeUndefined();
      expect(store.entries['1949']?.name).toBe('User Custom Note');
      expect(store.entries['7743']?.effectTag).toBe('wing_stack');
      expect(store.entries['3097']?.effectTag).toBe('skill_seal');
      expect(store.entries['1012']?.effectTag).toBe('anti_heal');
      expect(store.entries['1263']?.name).toBe('Asleep');
      expect(store.entries['1003']?.name).toBe('Debuff Resistance Boosted');
      expect(store.entries['1019']?.name).toBe('DEF Boosted');
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('ignores non-stack GBF suffix codes (>12) like 1383_255 and 1001_45 for stack counts', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gbf-status-suffix-'));
    const catalogPath = path.join(tmpDir, 'status-catalog.json');

    try {
      StatusCatalogService.observeBattlePayload(
        {
          player: {
            param: [
              {
                condition: {
                  buff: [{ status: '1001_45' }, { status: '1383_255' }, { status: '7294_8' }],
                },
              },
            ],
          },
        },
        'GW NM250',
        catalogPath
      );
      const store = StatusCatalogService.loadStore(catalogPath);
      expect(store.entries['1383']?.maxObservedStack).toBeNull();
      expect(store.entries['1383']?.sampleStatus).toBe('1383_255');
      expect(store.entries['7294']?.maxObservedStack).toBe(8);
      expect(StatusCatalogService.getStatusDisplayName('1001_45', catalogPath)).toBe('ATK Boosted');
      expect(StatusCatalogService.getStatusDisplayName('7743_8', catalogPath)).toBe('Wings of Promise (Lv.8)');
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('resolves stacked icon via local _1 fallback without deleting cached PNG files', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gbf-status-icon-'));
    const catalogPath = path.join(tmpDir, 'status-catalog.json');
    const iconDir = path.join(tmpDir, 'icons');

    try {
      fs.mkdirSync(iconDir, { recursive: true });
      const iconPath = path.join(iconDir, 'status_7741_1.png');
      fs.writeFileSync(iconPath, Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));

      const cached = await StatusCatalogService.ensureStatusIconCached('7741_12', iconDir);
      expect(cached).not.toBeNull();
      expect(cached?.filePath).toBe(iconPath);

      StatusCatalogService.annotateStatus('7741', { name: 'Wings of Promise', effectTag: 'wing_stack', kind: 'buff' }, catalogPath);
      expect(StatusCatalogService.deleteEntry('7741', catalogPath)).toBe(true);
      expect(fs.existsSync(iconPath)).toBe(true);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('auto-discovers unknown player, boss, and ability_detail status IDs and preserves user annotations', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gbf-status-cat-'));
    const catalogPath = path.join(tmpDir, 'status-catalog.json');

    try {
      const payload = {
        boss: {
          param: [
            {
              name: { en: 'Lvl 250 Demeter' },
              condition: {
                buff: [{ status: '15024' }, { status: '1003' }],
                debuff: [{ status: '8881' }],
              },
            },
          ],
        },
        player: {
          param: [
            {
              pos: 0,
              condition: {
                buff: [{ status: '7294_3' }, { status: '7742_8' }],
                debuff: [{ status: '9912' }],
              },
            },
          ],
        },
        ability: {
          '1': {
            list: {
              '1': [
                {
                  'ability-name': 'Full Arsenal IV +',
                  ability_detail: {
                    buff: [{ status: '6483_1', detail: 'Gains Battleheart effects', effect: 'Persistent' }],
                  },
                },
              ],
            },
          },
        },
      };

      const first = StatusCatalogService.observeBattlePayload(payload, 'GW NM250', catalogPath);
      expect(first.newlyDiscovered).toContain('15024');
      expect(first.newlyDiscovered).toContain('7294_3');
      expect(first.newlyDiscovered).toContain('8881');
      expect(first.newlyDiscovered).toContain('9912');

      const unknownList = StatusCatalogService.listEntries({ filter: 'unknown' }, catalogPath);
      expect(unknownList.entries.some(e => e.baseId === '15024' && e.kind === 'buff' && e.owner === 'boss')).toBe(true);
      expect(unknownList.entries.some(e => e.baseId === '7294' && e.maxObservedStack === 3)).toBe(true);
      expect(unknownList.entries.some(e => e.baseId === '9912' && e.kind === 'debuff')).toBe(true);

      // User annotates 15024 with name & special tag
      const saved = StatusCatalogService.annotateStatus(
        '15024',
        {
          name: 'Shield of Harvest',
          description: 'Mengurangi damage masuk selama stack aktif',
          effectTag: 'boss_dispel_priority',
          kind: 'buff',
        },
        catalogPath
      );
      expect(saved?.known).toBe(true);
      expect(saved?.source).toBe('user');
      expect(StatusCatalogService.getStatusDisplayName('15024', catalogPath)).toBe('Shield of Harvest');
      expect(StatusCatalogService.getStatusDisplayName('7294_3', catalogPath)).toBe('7294_3');

      // Re-observing must NOT overwrite user annotation, and should update higher stack if observed
      StatusCatalogService.observeBattlePayload(
        { player: { param: [{ condition: { buff: [{ status: '7294_5' }] } }] }, boss: { param: [{ condition: { buff: [{ status: '15024' }] } }] } },
        'GW NM250',
        catalogPath
      );
      const knownList = StatusCatalogService.listEntries({ filter: 'known', search: 'Harvest' }, catalogPath);
      expect(knownList.entries.length).toBe(1);
      expect(knownList.entries[0].name).toBe('Shield of Harvest');
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('teaches skill_seal status IDs dynamically to tactical-skill seal detection', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gbf-status-seal-'));
    const catalogPath = path.join(tmpDir, 'status-catalog.json');

    try {
      // Teach a synthetic custom status ID 99988 as skill_seal
      StatusCatalogService.annotateStatus(
        '99988',
        { name: 'Custom Ulfhedinn Buff', effectTag: 'skill_seal', kind: 'buff' },
        catalogPath
      );
      const sealIds = StatusCatalogService.getStatusIdsByEffectTag('skill_seal', catalogPath);
      expect(sealIds.has('99988')).toBe(true);
      expect(sealIds.has('1111')).toBe(true);

      // Default catalog + tactical-skill seal fallback checks (live Ulfhedinn ID 3097)
      expect(detectCharacterSkillSealed({ buffs: [{ status: '3097' }] }).sealed).toBe(true);
      expect(detectCharacterSkillSealed({ buffs: [{ status: '1001' }] }).sealed).toBe(false);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('parses gbf.wiki Module:StatusList Lua offline and enriches unknown entries without overwriting user labels', () => {
    const sampleLua = `
local buffs = {
\t['Poison Needle'] = {
\t\tname = 'Poison Needle',
\t\tdetail = 'Chance to poison with every one-ally attack',
\t\tstatus = '1008_1',
\t},
\t['DMG Fixed (After 10 hits) 5'] = {
\t\tlink = 'DMG Fixed Base',
\t\tstatus = '3000_1005',
\t},
\t['DMG Fixed Base'] = {
\t\tname = 'DMG Fixed',
\t\tdetail = 'Elemental DMG taken is reduced from the 10th hit of each turn',
\t},
}
local debuffs = {
\t['Poisoned'] = {
\t\tname = 'Poisoned',
\t\tdetail = 'HP is lowered on every turn',
\t\tstatus = '1008',
\t},
\t['Heavy'] = {
\t\tname = 'Heavy',
\t\tdetail = 'Can\\'t deal multiattacks',
\t\tstatus = '3270',
\t},
\t['Strong Armed'] = {
\t\tname = 'Strong Armed',
\t\tdetail = 'HP can\\'t be restored by healing effects',
\t\tstatus = '1012_1',
\t},
}
local effects = {}
`;
    const index = parseGbfWikiStatusListLua(sampleLua);
    expect(index.totalParsed).toBe(5);
    expect(lookupGbfWikiStatus(index, '1008', 'debuff')?.name).toBe('Poisoned');
    expect(lookupGbfWikiStatus(index, '1008_1', 'buff')?.name).toBe('Poison Needle');
    expect(lookupGbfWikiStatus(index, '3000_1005', 'buff')?.detail).toContain('10th hit');
    expect(lookupGbfWikiStatus(index, '3270', 'debuff')?.detail).toBe("Can't deal multiattacks");
    expect(inferEffectTagFromWiki('Strong Armed', "HP can't be restored", '1012')).toBe('anti_heal');

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gbf-wiki-enrich-'));
    const catalogPath = path.join(tmpDir, 'status-catalog.json');
    try {
      StatusCatalogService.observeBattlePayload(
        {
          boss: { param: [{ condition: { buff: [{ status: '3000_1005' }] } }] },
          player: { param: [{ condition: { debuff: [{ status: '1008' }, { status: '3270' }] } }] },
        },
        'GW NM250',
        catalogPath
      );
      StatusCatalogService.annotateStatus(
        '3270',
        { name: 'User Custom Heavy', description: 'Catatan pribadi', effectTag: 'normal', kind: 'debuff' },
        catalogPath
      );

      const res = StatusCatalogService.enrichFromWikiIndex(index, catalogPath);
      expect(res.enrichedCount).toBe(2);

      const list = StatusCatalogService.listEntries({ filter: 'all' }, catalogPath).entries;
      const poison = list.find(e => e.baseId === '1008');
      const dmgFixed = list.find(e => e.baseId === '3000');
      const customHeavy = list.find(e => e.baseId === '3270');

      expect(poison?.name).toBe('Poisoned');
      expect(poison?.source).toBe('wiki');
      expect(dmgFixed?.name).toBe('DMG Fixed (After 10 hits) 5');
      expect(dmgFixed?.description).toContain('10th hit');
      expect(customHeavy?.name).toBe('User Custom Heavy');
      expect(customHeavy?.source).toBe('user');

      // cleanWikiStatusDisplayName trims stack suffixes on _N IDs while keeping per-level 5-digit names
      expect(cleanWikiStatusDisplayName('Wings of Promise 12', '7743_12')).toBe('Wings of Promise');
      expect(cleanWikiStatusDisplayName('Fantasy Festival 2', '67612')).toBe('Fantasy Festival 2');
      expect(cleanWikiStatusDisplayName('Repel 3', '1045_13')).toBe('Repel 3');

      // Explicit overwriteNames normalizes messy user names while keeping user descriptions & tags intact
      const normalized = StatusCatalogService.enrichFromWikiIndex(index, catalogPath, { overwriteNames: true });
      expect(normalized.enrichedCount).toBe(1);
      const reloaded = StatusCatalogService.listEntries({ filter: 'all' }, catalogPath).entries.find(e => e.baseId === '3270');
      expect(reloaded?.name).toBe('Heavy');
      expect(reloaded?.description).toBe('Catatan pribadi');
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('records only enemy names in contexts and strips legacy account, template, and skill names on load', () => {
    expect(sanitizeStatusEnemyContext('Lvl 250 Demeter')).toBe('Lvl 250 Demeter');
    expect(sanitizeStatusEnemyContext('Lvl 30 Controlled Beast')).toBe('Lvl 30 Controlled Beast');
    expect(sanitizeStatusEnemyContext('Live Scan (SampleUser)')).toBe('');
    expect(sanitizeStatusEnemyContext('Rekaman Rotasi (SampleUser)')).toBe('');
    expect(sanitizeStatusEnemyContext('GW NM250 - Smart Full Auto')).toBe('');
    expect(sanitizeStatusEnemyContext('Event extreme')).toBe('');
    expect(sanitizeStatusEnemyContext('Full Arsenal IV +')).toBe('');
    expect(sanitizeStatusEnemyContext('Dazzling Dreams ++')).toBe('');

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gbf-status-enemy-ctx-'));
    const catalogPath = path.join(tmpDir, 'status-catalog.json');
    try {
      // Seed a legacy catalog containing polluted contexts alongside a real enemy name
      fs.writeFileSync(
        catalogPath,
        JSON.stringify({
          version: 1,
          updatedAt: Date.now(),
          entries: {
            '1008': {
              baseId: '1008',
              sampleStatus: '1008_2',
              kind: 'debuff',
              owner: 'player',
              known: true,
              name: 'Poisoned',
              description: 'User note kept',
              effectTag: 'normal',
              maxObservedStack: 2,
              firstSeenAt: 1,
              lastSeenAt: 1,
              seenCount: 10,
              contexts: [
                'GW NM250 - Smart Full Auto',
                'Live Scan (SampleUser)',
                'Rekaman Rotasi (SampleUser)',
                'Full Arsenal IV +',
                'Lvl 250 Demeter',
              ],
              source: 'user',
            },
          },
        }),
        'utf-8'
      );

      StatusCatalogService.invalidateCache(catalogPath);
      const loaded = StatusCatalogService.loadStore(catalogPath);
      expect(loaded.entries['1008'].contexts).toEqual(['Lvl 250 Demeter']);
      expect(loaded.entries['1008'].description).toBe('User note kept');

      // Live observation with boss name + noisy template/ability metadata should store enemy name only
      StatusCatalogService.observeBattlePayload(
        {
          boss: { param: [{ name: { en: 'Lvl 50 Undying Icon of Heroism' }, condition: { buff: [{ status: '8123' }] } }] },
          player: { param: [{ condition: { buff: [{ status: '8124' }] } }] },
          ability: {
            '1': {
              list: {
                '1': [
                  {
                    'ability-name': 'Servin\u0027 the Look +',
                    ability_detail: {
                      buff: [{ status: '8125', detail: 'Boosts triple attack rate' }],
                    },
                  },
                ],
              },
            },
          },
        },
        'Live Scan (SampleUser)',
        catalogPath
      );

      const afterObs = StatusCatalogService.loadStore(catalogPath);
      expect(afterObs.entries['8123'].contexts).toEqual(['Lvl 50 Undying Icon of Heroism']);
      expect(afterObs.entries['8124'].contexts).toEqual(['Lvl 50 Undying Icon of Heroism']);
      expect(afterObs.entries['8125'].contexts).toEqual(['Lvl 50 Undying Icon of Heroism']);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
