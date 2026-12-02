import { describe, expect, it } from 'bun:test';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { BossIntelService } from '../../src/engines/universal/boss-intel.service.js';

describe('BossIntelService - GW & Raid Gimmick Auto-Learner', () => {
  it('extracts and sorts HP trigger percentages from boss param fields', () => {
    const markers = BossIntelService.extractHpTriggerMarkersFromBossParam({
      hp_trigger: [25, 75, 50, 85, 100, 0],
      special_gauge: [{ rate: 10 }, { hp_pct: 50 }],
    });
    expect(markers).toEqual([85, 75, 50, 25, 10]);
  });

  it('distinguishes HP Trigger from Normal Charge Diamond and Overdrive Charge Diamond attacks using countdown diamonds', () => {
    const fired = new Set<number>();

    // 1. Boss crosses 75% marker (priority HP Trigger even if diamonds happen to be full at recast 1)
    const hpTrigger = BossIntelService.classifyBossAction({
      hasSpecialAction: true,
      hasScenario: true,
      hpPctBefore: 78,
      hpPctAfter: 72,
      knownMarkers: [85, 75, 50, 25],
      officialMarkers: [85, 75, 50, 25],
      firedMarkers: fired,
      recastBefore: 1,
      recastAfter: 1,
      recastMax: 3,
      recastResetToZero: false,
      recastResetToMax: false,
      mode: 'overdrive',
    });
    expect(hpTrigger.kind).toBe('HP_TRIGGER');
    expect(hpTrigger.hpTriggerPct).toBe(75);
    expect(hpTrigger.isConfirmedMarker).toBe(true);
    fired.add(75);

    // 2. Full diamond Charge Attack in Normal mode (recast counts down to 1, resets to recastMax=3)
    const ctNormal = BossIntelService.classifyBossAction({
      hasSpecialAction: true,
      hasScenario: true,
      hpPctBefore: 70,
      hpPctAfter: 65,
      knownMarkers: [85, 75, 50, 25],
      officialMarkers: [85, 75, 50, 25],
      firedMarkers: fired,
      recastBefore: 1,
      recastAfter: 3,
      recastMax: 3,
      recastResetToZero: false,
      recastResetToMax: true,
      mode: 'normal',
    });
    expect(ctNormal.kind).toBe('CHARGE_DIAMOND_NORMAL');
    expect(ctNormal.hpTriggerPct).toBeNull();

    // 3. Full diamond Charge Attack in Overdrive mode (1 -> 3)
    const ctOd = BossIntelService.classifyBossAction({
      hasSpecialAction: true,
      hasScenario: true,
      hpPctBefore: 64,
      hpPctAfter: 58,
      knownMarkers: [85, 75, 50, 25],
      officialMarkers: [85, 75, 50, 25],
      firedMarkers: fired,
      recastBefore: 1,
      recastAfter: 3,
      recastMax: 3,
      recastResetToZero: false,
      recastResetToMax: true,
      mode: 'overdrive',
    });
    expect(ctOd.kind).toBe('CHARGE_DIAMOND_OVERDRIVE');

    // 4. Unlisted special attack without full diamonds (recast 2 -> 2) -> canonical 90% HP Trigger
    const dynamicTrigger = BossIntelService.classifyBossAction({
      hasSpecialAction: true,
      hasScenario: true,
      hpPctBefore: 92,
      hpPctAfter: 89.6,
      knownMarkers: [75, 50, 25],
      officialMarkers: [75, 50, 25],
      firedMarkers: fired,
      recastBefore: 2,
      recastAfter: 2,
      recastMax: 3,
      recastResetToZero: false,
      recastResetToMax: false,
      mode: 'normal',
    });
    expect(dynamicTrigger.kind).toBe('HP_TRIGGER');
    expect(dynamicTrigger.hpTriggerPct).toBe(90);

    // 5. Normal attack inside explicit scenario without special action must stay NORMAL_ATTACK even if crossing polluted marker
    const normalAtk = BossIntelService.classifyBossAction({
      hasSpecialAction: false,
      hasScenario: true,
      hpPctBefore: 52,
      hpPctAfter: 48,
      knownMarkers: [75, 50, 25],
      officialMarkers: [75, 50, 25],
      firedMarkers: fired,
      recastBefore: 3,
      recastAfter: 2,
      recastMax: 3,
      recastResetToZero: false,
      recastResetToMax: false,
      mode: 'normal',
    });
    expect(normalAtk.kind).toBe('NORMAL_ATTACK');
  });

  it('records enemy damage, character HP drops, deaths, boss buffs, and party debuffs across a battle and persists safely', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gbf-boss-intel-'));
    const storePath = path.join(tmpDir, 'boss-intel.json');

    try {
      const service = new BossIntelService(storePath);

      const startPayload = {
        quest_id: '980671',
        turn: 1,
        boss: {
          param: [
            {
              enemy_id: '4200101',
              name: { en: 'Lvl 150 Gw Boss' },
              lv: 150,
              hp: 83000000,
              hpmax: 100000000,
              recast: 2,
              recastmax: 2,
              modeflag: 1,
              hp_trigger: [75, 50, 25],
              condition: { buff: [] },
            },
          ],
        },
        player: {
          param: [
            { pos: 0, hp: 60000, hpmax: 60000, condition: { debuff: [] } },
            { pos: 1, hp: 50000, hpmax: 50000, condition: { debuff: [] } },
            { pos: 2, hp: 45000, hpmax: 45000, condition: { debuff: [] } },
            { pos: 3, hp: 20000, hpmax: 40000, condition: { debuff: [] } },
          ],
        },
      };

      const started = service.beginBattle(startPayload, [85], '980671');
      expect(started).not.toBeNull();
      expect(started!.hpTriggerMarkers).toEqual([85, 75, 50, 25]);
      expect(started!.battlesObserved).toBe(1);

      // Turn 1 ability/burst brings boss to 80%, then Turn 1 attack crosses 75% marker and deals lethal damage to slot 4 + applies buffs/debuffs
      const skillHitPayload = {
        quest_id: '980671',
        status: {
          turn: 1,
          boss: {
            param: [
              {
                enemy_id: '4200101',
                name: { en: 'Lvl 150 Gw Boss' },
                lv: 150,
                hp: 80000000,
                hpmax: 100000000,
                recast: 2,
                recastmax: 2,
                modeflag: 1,
                condition: { buff: [] },
              },
            ],
          },
          player: startPayload.player,
        },
        scenario: [{ cmd: 'damage', to: 'boss', list: [{ value: 20000000 }] }],
      };
      service.observeTurnResponse(skillHitPayload, 'ability', '980671');

      const turn1AttackPayload = {
        quest_id: '980671',
        status: {
          turn: 2,
          boss: {
            param: [
              {
                enemy_id: '4200101',
                name: { en: 'Lvl 150 Gw Boss' },
                lv: 150,
                hp: 73000000,
                hpmax: 100000000,
                recast: 2,
                recastmax: 2,
                modeflag: 2,
                condition: {
                  buff: [{ name: 'ATK Up' }, { name: 'Repel' }],
                },
              },
            ],
          },
          player: {
            param: [
              { pos: 0, hp: 42000, hpmax: 60000, condition: { debuff: [{ name: 'Burn' }] } },
              { pos: 1, hp: 31000, hpmax: 50000, condition: { debuff: [] } },
              { pos: 2, hp: 25000, hpmax: 45000, condition: { debuff: [] } },
              { pos: 3, hp: 0, hpmax: 40000, condition: { debuff: [] } },
            ],
          },
        },
        scenario: [
          {
            cmd: 'super',
            from: 'boss',
            name: 'Skyfall Calamity',
            list: [
              { pos: 0, damage: 18000 },
              { pos: 1, damage: 19000 },
              { pos: 2, damage: 20000 },
              { pos: 3, damage: 22000 },
            ],
          },
          {
            cmd: 'condition',
            to: 'boss',
            buff: [{ name: 'ATK Up' }, { name: 'Repel' }],
          },
          {
            cmd: 'condition',
            to: 'player',
            debuff: [{ name: 'Burn' }],
          },
        ],
      };

      const rec = service.observeTurnResponse(turn1AttackPayload, 'attack', '980671');
      expect(rec).not.toBeNull();
      expect(rec!.kind).toBe('HP_TRIGGER');
      expect(rec!.hpTriggerPct).toBe(75);
      expect(rec!.attackName).toBe('Skyfall Calamity');
      expect(rec!.totalEnemyDamage).toBe(79000);
      expect(rec!.charHpDrops).toEqual([18000, 19000, 20000, 20000]);
      expect(rec!.charDeaths).toBe(1);
      expect(rec!.bossBuffsAdded).toEqual(['ATK Up', 'Repel']);
      expect(rec!.partyDebuffsAdded).toEqual(['Burn']);

      const profiles = BossIntelService.listProfiles(storePath);
      expect(profiles.length).toBe(1);
      expect(profiles[0].triggers[0].maxCharHpDrop).toBe(20000);

      // Should warn when boss HP is approaching 75% when at 82%
      const upcoming = BossIntelService.findUpcomingLethalTrigger(profiles[0], 82, 2, 2, 'normal');
      expect(upcoming?.hpTriggerPct).toBe(75);
      expect(upcoming?.avgMaxCharHpDrop).toBe(20000);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('captures partial normal_attack_result.json (node.value + scenario boss_gauge) and F5 reload start.json resyncs without losing turns', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gbf-boss-intel-f5-'));
    const storePath = path.join(tmpDir, 'boss-intel.json');

    try {
      const service = new BossIntelService(storePath);

      // 1. Battle start (Turn 1) with full diamonds at countdown recast=1 (recastmax=3)
      service.beginBattle(
        {
          raid_id: '47523775860',
          quest_id: '980721',
          turn: 1,
          boss: {
            param: [
              {
                enemy_id: '6109206',
                name: { en: 'Lvl 250 Demeter' },
                lv: 250,
                hp: 2326170000,
                hpmax: 2326170000,
                recast: 1,
                recastmax: 3,
                modeflag: 1,
                condition: { buff: [] },
              },
            ],
          },
          player: {
            param: [
              { pos: 0, hp: 80000, hpmax: 80000, condition: { debuff: [] } },
              { pos: 1, hp: 75000, hpmax: 75000, condition: { debuff: [] } },
              { pos: 2, hp: 70000, hpmax: 70000, condition: { debuff: [] } },
              { pos: 3, hp: 65000, hpmax: 65000, condition: { debuff: [] } },
            ],
          },
        },
        [],
        '980721'
      );

      // 2. Partial normal_attack_result.json (omits boss name, enemy_id, hpmax, player hpmax; diamonds reset 1 -> 3)
      const partialAttackPayload = {
        raid_id: '47523775860',
        status: {
          turn: 2,
          boss: {
            param: [
              {
                hp: 2210000000,
                recast: 3,
              },
            ],
          },
          player: {
            param: [
              { pos: 0, hp: 62000 },
              { pos: 1, hp: 59000 },
              { pos: 2, hp: 54000 },
              { pos: 3, hp: 48000 },
            ],
          },
        },
        scenario: [
          {
            cmd: 'super',
            from: 'boss',
            name: 'Harvest Judgment',
            damage: {
              '0': [
                { pos: 0, value: 18000 },
                { pos: 1, value: 16000 },
                { pos: 2, value: 16000 },
                { pos: 3, value: 17000 },
              ],
            },
          },
          { cmd: 'boss_gauge', hp: 2210000000, recast: 3, recastmax: 3 },
        ],
      };

      const atkRecord = service.observeTurnResponse(partialAttackPayload, 'attack', '980721');
      expect(atkRecord).not.toBeNull();
      expect(atkRecord!.kind).toBe('CHARGE_DIAMOND_NORMAL');
      expect(atkRecord!.attackName).toBe('Harvest Judgment');
      expect(atkRecord!.totalEnemyDamage).toBe(67000);
      expect(atkRecord!.charHpDrops).toEqual([18000, 16000, 16000, 17000]);

      // Check proactive CT warning strictly obeys countdown semantics (recast <= 1 = full)
      const ctProfile = BossIntelService.listProfiles(storePath)[0];
      expect(BossIntelService.findUpcomingLethalTrigger(ctProfile, 95, 1, 3, 'normal')?.kind).toBe('CHARGE_DIAMOND_NORMAL');
      expect(BossIntelService.findUpcomingLethalTrigger(ctProfile, 95, 3, 3, 'normal')).toBeNull();
      expect(BossIntelService.findUpcomingLethalTrigger(ctProfile, 95, -1, 3, 'normal')).toBeNull();

      // 3. F5 reload fetches start.json for Turn 2 -> must NOT double-count battle or double-record Turn 1
      service.beginBattle(
        {
          raid_id: '47523775860',
          quest_id: '980721',
          turn: 2,
          boss: {
            param: [
              {
                enemy_id: '6109206',
                name: { en: 'Lvl 250 Demeter' },
                lv: 250,
                hp: 2210000000,
                hpmax: 2326170000,
                recast: 3,
                recastmax: 3,
                modeflag: 1,
                condition: { buff: [] },
              },
            ],
          },
          player: {
            param: [
              { pos: 0, hp: 62000, hpmax: 80000, condition: { debuff: [] } },
              { pos: 1, hp: 59000, hpmax: 75000, condition: { debuff: [] } },
              { pos: 2, hp: 54000, hpmax: 70000, condition: { debuff: [] } },
              { pos: 3, hp: 48000, hpmax: 65000, condition: { debuff: [] } },
            ],
          },
        },
        [],
        '980721'
      );

      // 4. Turn 2 attack missed by F5 timing -> Turn 3 start.json reconstructs Turn 2 -> Turn 3 diff cleanly!
      service.beginBattle(
        {
          raid_id: '47523775860',
          quest_id: '980721',
          turn: 3,
          boss: {
            param: [
              {
                enemy_id: '6109206',
                name: { en: 'Lvl 250 Demeter' },
                lv: 250,
                hp: 2100000000,
                hpmax: 2326170000,
                recast: 2,
                recastmax: 3,
                modeflag: 1,
                condition: { buff: [{ name: 'DEF Up' }] },
              },
            ],
          },
          player: {
            param: [
              { pos: 0, hp: 55000, hpmax: 80000, condition: { debuff: [{ name: 'DA Down' }] } },
              { pos: 1, hp: 52000, hpmax: 75000, condition: { debuff: [] } },
              { pos: 2, hp: 47000, hpmax: 70000, condition: { debuff: [] } },
              { pos: 3, hp: 41000, hpmax: 65000, condition: { debuff: [] } },
            ],
          },
        },
        [],
        '980721'
      );

      const profiles = BossIntelService.listProfiles(storePath);
      expect(profiles.length).toBe(1);
      expect(profiles[0].battlesObserved).toBe(1);
      expect(profiles[0].recentTurns.length).toBe(2);
      expect(profiles[0].recentTurns[0].attackName).toBe('Harvest Judgment');
      expect(profiles[0].recentTurns[1].bossBuffsAdded).toEqual(['DEF Up']);
      expect(profiles[0].recentTurns[1].partyDebuffsAdded).toEqual(['DA Down']);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('converges Case 1 and Case 2 fixed 95% HP Trigger into a single row and rejects 13ms duplicate attacks and skill Repel', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gbf-boss-intel-case2-'));
    const storePath = path.join(tmpDir, 'boss-intel.json');

    const makeStart = (raidId: string, hpPct: number) => ({
      raid_id: raidId,
      quest_id: '980721',
      turn: 1,
      boss: {
        param: [
          {
            enemy_id: '6109206',
            name: { en: 'Lvl 250 Demeter' },
            lv: 250,
            hp: Math.round(hpPct * 1000000),
            hpmax: 100000000,
            recast: 3,
            recastmax: 3,
            modeflag: 1,
            condition: { buff: [] },
          },
        ],
      },
      player: {
        param: [
          { pos: 0, hp: 60000, hpmax: 60000, condition: { debuff: [] } },
          { pos: 1, hp: 60000, hpmax: 60000, condition: { debuff: [] } },
          { pos: 2, hp: 60000, hpmax: 60000, condition: { debuff: [] } },
          { pos: 3, hp: 60000, hpmax: 60000, condition: { debuff: [] } },
        ],
      },
    });

    try {
      const service = new BossIntelService(storePath);

      // Run 1 (Case 2): Turn starts at 96%, Repel reflect hits during skills while skills drop boss to 92.8%, then attack triggers Cracking Bloom at 89.7%
      service.beginBattle(makeStart('raid-1', 96.0), [], '980721');

      const repelAbility = service.observeTurnResponse(
        {
          raid_id: 'raid-1',
          status: {
            turn: 1,
            boss: { param: [{ hp: 92800000, recast: 3 }] },
            player: { param: [{ pos: 0, hp: 50000 }, { pos: 1, hp: 60000 }, { pos: 2, hp: 60000 }, { pos: 3, hp: 60000 }] },
          },
          scenario: [{ cmd: 'damage', to: 'player', list: [{ pos: 0, value: 10000 }] }],
        },
        'ability',
        '980721'
      );
      expect(repelAbility).toBeNull();

      const run1Attack = {
        raid_id: 'raid-1',
        status: {
          turn: 2,
          boss: { param: [{ hp: 89700000, recast: 2 }] },
          player: { param: [{ pos: 0, hp: 38000 }, { pos: 1, hp: 48000 }, { pos: 2, hp: 48000 }, { pos: 3, hp: 48000 }] },
        },
        scenario: [
          {
            cmd: 'super',
            from: 'boss',
            name: 'Cracking Bloom',
            list: [{ pos: 0, damage: 12000 }, { pos: 1, damage: 12000 }, { pos: 2, damage: 12000 }, { pos: 3, damage: 12000 }],
          },
        ],
      };

      const rec1 = service.observeTurnResponse(run1Attack, 'attack', '980721');
      expect(rec1?.kind).toBe('HP_TRIGGER');
      expect(rec1?.hpTriggerPct).toBe(95);

      // Simulate 13ms duplicate delivery from second listener
      const dupRec = service.observeTurnResponse(run1Attack, 'attack', '980721');
      expect(dupRec).toBeNull();

      let profile = BossIntelService.listProfiles(storePath)[0];
      expect(profile.triggers.filter(t => t.kind === 'HP_TRIGGER').length).toBe(1);
      expect(profile.triggers[0].occurrences).toBe(1);
      expect(profile.triggers[0].triggerBoundMinPct).toBe(89.7);
      expect(profile.triggers[0].triggerBoundMaxPct).toBe(96);

      // Run 2 (Case 1): Turn starts at 96.0%, autos cross to 94.1% -> narrows same HP_95 bounds cleanly
      service.beginBattle(makeStart('raid-2', 96.0), [], '980721');
      const rec2 = service.observeTurnResponse(
        {
          raid_id: 'raid-2',
          status: {
            turn: 2,
            boss: { param: [{ hp: 94100000, recast: 2 }] },
            player: { param: [{ pos: 0, hp: 49000 }, { pos: 1, hp: 49000 }, { pos: 2, hp: 49000 }, { pos: 3, hp: 49000 }] },
          },
          scenario: [
            {
              cmd: 'super',
              from: 'boss',
              name: 'Cracking Bloom',
              list: [{ pos: 0, damage: 11000 }, { pos: 1, damage: 11000 }, { pos: 2, damage: 11000 }, { pos: 3, damage: 11000 }],
            },
          ],
        },
        'attack',
        '980721'
      );
      expect(rec2?.hpTriggerPct).toBe(95);

      profile = BossIntelService.listProfiles(storePath)[0];
      const hpTriggers = profile.triggers.filter(t => t.kind === 'HP_TRIGGER');
      expect(hpTriggers.length).toBe(1);
      expect(hpTriggers[0].key).toBe('HP_95');
      expect(hpTriggers[0].occurrences).toBe(2);
      expect(hpTriggers[0].triggerBoundMinPct).toBe(94.1);
      expect(hpTriggers[0].triggerBoundMaxPct).toBe(96);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('refines dynamic triggers in-place (90->85, non-5% 89->88), keeps multi-threshold same-name triggers separate, and reads scenario player HP', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gbf-boss-intel-refine-'));
    const storePath = path.join(tmpDir, 'boss-intel.json');

    try {
      const service = new BossIntelService(storePath);

      // Run 1: Burst 94% -> 84% creates provisional HP_90 for Cracking Bloom, plus a second Cracking Bloom trigger at 20%
      service.beginBattle(
        {
          raid_id: 'r1',
          quest_id: '980721',
          turn: 1,
          boss: { param: [{ enemy_id: '6109206', name: 'Lvl 250 Demeter', lv: 250, hp: 94000000, hpmax: 100000000, recast: 3, recastmax: 3, modeflag: 1 }] },
          player: { param: [{ pos: 0, hp: 60000, hpmax: 60000 }, { pos: 1, hp: 60000, hpmax: 60000 }, { pos: 2, hp: 60000, hpmax: 60000 }, { pos: 3, hp: 60000, hpmax: 60000 }] },
        },
        [],
        '980721'
      );

      service.observeTurnResponse(
        {
          raid_id: 'r1',
          status: {
            turn: 2,
            boss: { param: [{ hp: 84000000, recast: 2 }] },
            // Deliberately omit status.player while status.boss is present -> must fall back to scenario cmd: 'hp'
          },
          scenario: [
            { cmd: 'super', from: 'boss', name: 'Cracking Bloom', list: [{ pos: 0, damage: 28000 }] },
            { cmd: 'hp', to: 'player', pos: 0, hp: 32000 },
          ],
        },
        'attack',
        '980721'
      );

      let profile = BossIntelService.listProfiles(storePath)[0];
      expect(profile.triggers[0].hpTriggerPct).toBe(90);
      expect(profile.triggers[0].maxCharHpDrop).toBe(28000);

      // Same battle reaches 22% -> 19% and sees another Cracking Bloom trigger -> stays separate!
      service.observeTurnResponse(
        {
          raid_id: 'r1',
          status: {
            turn: 3,
            boss: { param: [{ hp: 22000000, recast: 3 }] },
            player: { param: [{ pos: 0, hp: 50000 }] },
          },
          scenario: [],
        },
        'attack',
        '980721'
      );
      service.observeTurnResponse(
        {
          raid_id: 'r1',
          status: {
            turn: 4,
            boss: { param: [{ hp: 19000000, recast: 2 }] },
            player: { param: [{ pos: 0, hp: 40000 }] },
          },
          scenario: [{ cmd: 'super', from: 'boss', name: 'Cracking Bloom', list: [{ pos: 0, damage: 10000 }] }],
        },
        'attack',
        '980721'
      );

      // Run 2: Narrow pass 87% -> 84% refines provisional HP_90 in-place to HP_85
      service.beginBattle(
        {
          raid_id: 'r2',
          quest_id: '980721',
          turn: 1,
          boss: { param: [{ enemy_id: '6109206', name: 'Lvl 250 Demeter', lv: 250, hp: 87000000, hpmax: 100000000, recast: 3, recastmax: 3, modeflag: 1 }] },
          player: { param: [{ pos: 0, hp: 60000, hpmax: 60000 }] },
        },
        [],
        '980721'
      );
      const refined = service.observeTurnResponse(
        {
          raid_id: 'r2',
          status: {
            turn: 2,
            boss: { param: [{ hp: 84000000, recast: 2 }] },
            player: { param: [{ pos: 0, hp: 50000 }] },
          },
          scenario: [{ cmd: 'super', from: 'boss', name: 'Cracking Bloom', list: [{ pos: 0, damage: 10000 }] }],
        },
        'attack',
        '980721'
      );
      expect(refined?.hpTriggerPct).toBe(85);

      profile = BossIntelService.listProfiles(storePath)[0];
      const hpTrigs = profile.triggers.filter(t => t.kind === 'HP_TRIGGER');
      expect(hpTrigs.map(t => t.hpTriggerPct)).toEqual([85, 20]);
      expect(hpTrigs[0].occurrences).toBe(2);
      expect(profile.hpTriggerMarkers).toEqual([85, 20]);

      // Non-5% trigger convergence: 89.2 -> 87.4 then 88.5 -> 87.1 -> locks to 88%
      service.beginBattle(
        {
          raid_id: 'r3',
          quest_id: '980722',
          turn: 1,
          boss: { param: [{ enemy_id: '6109299', name: 'Lvl 200 Custom Boss', lv: 200, hp: 89200000, hpmax: 100000000, recast: 3, recastmax: 3, modeflag: 1 }] },
          player: { param: [{ pos: 0, hp: 60000, hpmax: 60000 }] },
        },
        [],
        '980722'
      );
      service.observeTurnResponse(
        {
          raid_id: 'r3',
          status: { turn: 2, boss: { param: [{ hp: 87400000, recast: 2 }] }, player: { param: [{ pos: 0, hp: 50000 }] } },
          scenario: [{ cmd: 'super', from: 'boss', name: 'Odd Slash', list: [{ pos: 0, damage: 10000 }] }],
        },
        'attack',
        '980722'
      );
      service.beginBattle(
        {
          raid_id: 'r4',
          quest_id: '980722',
          turn: 1,
          boss: { param: [{ enemy_id: '6109299', name: 'Lvl 200 Custom Boss', lv: 200, hp: 88500000, hpmax: 100000000, recast: 3, recastmax: 3, modeflag: 1 }] },
          player: { param: [{ pos: 0, hp: 60000, hpmax: 60000 }] },
        },
        [],
        '980722'
      );
      const non5 = service.observeTurnResponse(
        {
          raid_id: 'r4',
          status: { turn: 2, boss: { param: [{ hp: 87100000, recast: 2 }] }, player: { param: [{ pos: 0, hp: 50000 }] } },
          scenario: [{ cmd: 'super', from: 'boss', name: 'Odd Slash', list: [{ pos: 0, damage: 10000 }] }],
        },
        'attack',
        '980722'
      );
      expect(non5?.hpTriggerPct).toBe(88);
      const customProfile = BossIntelService.getProfile('Lvl 200 Custom Boss', storePath);
      expect(customProfile?.triggers[0].key).toBe('HP_88');
      expect(customProfile?.triggers[0].occurrences).toBe(2);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
