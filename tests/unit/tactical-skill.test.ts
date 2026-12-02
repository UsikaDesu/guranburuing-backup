import { describe, expect, it } from 'bun:test';
import {
  parseChargeBarCost,
  detectSelfSkillSeal,
  isTacticalSkillReady,
  sortTacticalSkills,
  selectTacticalSkillsForPass,
  detectCharacterSkillSealed,
  isCharacterLockedByUlfhedinn,
  extractBattleheartLevel,
  extractHypeLevel,
  checkSkillConditionRequirement,
} from '../../src/engines/universal/tactical-skill.service.js';

describe('Tactical Skill Charge Bar & Self-Seal Service', () => {
  it('parses charge bar cost from EN, JA descriptions and Ulfhedinn fallback', () => {
    expect(
      parseChargeBarCost(
        "Boost to ATK and DEF / Deal triple attacks / Bonus Elemental DMG effect / Debuff resistance is sharply boosted / Can't use skills <span class=text-blue>(Consumes 100% of charge bar)</span>",
        'Ulfhedinn'
      )
    ).toBe(100);
    expect(parseChargeBarCost('奥義ゲージを100%消費', 'ウルヴヘジン')).toBe(100);
    expect(parseChargeBarCost('Uses 30% of charge bar', 'Some Skill')).toBe(30);
    expect(parseChargeBarCost('', 'Ulfhedinn')).toBe(100);
    expect(parseChargeBarCost('Instant C.A. standby to MC / Boost to ATK', 'Full Arsenal IV +')).toBe(0);
    expect(parseChargeBarCost('Elemental DMG to a foe / Hit to ATK and DEF', 'Beast Fang')).toBe(0);
  });

  it('detects self-skill-seal skills accurately', () => {
    expect(
      detectSelfSkillSeal(
        'Ulfhedinn',
        "Boost to ATK and DEF / Can't use skills (Consumes 100% of charge bar)"
      )
    ).toBe(true);
    expect(detectSelfSkillSeal('ウルヴヘジン', 'アビリティ使用不可')).toBe(true);
    expect(detectSelfSkillSeal('Full Arsenal IV +', 'Instant C.A. standby to MC')).toBe(false);
    expect(detectSelfSkillSeal('Beast Fang', 'Elemental DMG to a foe')).toBe(false);
  });

  it('evaluates readiness for 100% charge bar skills with stale requirementResultFlag and DOM checks', () => {
    // Charge bar < 100 blocks Ulfhedinn even if reqFlag hasn't refreshed
    expect(
      isTacticalSkillReady({
        recast: '0',
        requirementResultFlag: true,
        chargeBarCost: 100,
        charChargeBar: 60,
      })
    ).toBe(false);

    // Charge bar === 100 allows Ulfhedinn even when pJsnData requirement_result_flag is stale false
    expect(
      isTacticalSkillReady({
        recast: '0',
        requirementResultFlag: false,
        domUnavailable: false,
        domAvailable: false,
        chargeBarCost: 100,
        charChargeBar: 100,
      })
    ).toBe(true);

    // Cooldown recast blocks even at 100% charge bar
    expect(
      isTacticalSkillReady({
        recast: '3',
        requirementResultFlag: true,
        chargeBarCost: 100,
        charChargeBar: 100,
      })
    ).toBe(false);

    // DOM unavailable blocks at 100% charge bar
    expect(
      isTacticalSkillReady({
        recast: '0',
        requirementResultFlag: true,
        domUnavailable: true,
        domAvailable: false,
        chargeBarCost: 100,
        charChargeBar: 100,
      })
    ).toBe(false);

    // Non-charge-bar skill unlocked via DOM available overrides stale requirementResultFlag
    expect(
      isTacticalSkillReady({
        recast: '0',
        requirementResultFlag: false,
        domAvailable: true,
        chargeBarCost: 0,
        charChargeBar: 100,
      })
    ).toBe(true);
  });

  it('sorts Full Arsenal IV + and Beast Fang before C1 self-sealing Ulfhedinn and defers Ulfhedinn across passes', () => {
    const ordered = sortTacticalSkills([
      { name: 'Ulfhedinn', category: 'buff', charNum: 1, slot: 3, sealsSelfSkills: true },
      { name: 'OtherSelfSealC2', category: 'buff', charNum: 2, slot: 1, sealsSelfSkills: true },
      { name: 'Beast Fang', category: 'damage', charNum: 1, slot: 4, sealsSelfSkills: false },
      { name: 'Full Arsenal IV +', category: 'buff', charNum: 1, slot: 1, sealsSelfSkills: false },
      { name: 'Cure', category: 'heal', charNum: 2, slot: 2, sealsSelfSkills: false },
    ]);
    expect(ordered.map(s => s.name)).toEqual([
      'Full Arsenal IV +',
      'OtherSelfSealC2',
      'Beast Fang',
      'Cure',
      'Ulfhedinn',
    ]);

    // Pass 1 holds C1 Ulfhedinn so Pass 2 can detect & cast newly unlocked C1 skills (e.g. Unlimited Boost) first
    const pass1 = selectTacticalSkillsForPass(ordered, true);
    expect(pass1.deferredCount).toBe(1);
    expect(pass1.executeNow.map(s => s.name)).toEqual([
      'Full Arsenal IV +',
      'OtherSelfSealC2',
      'Beast Fang',
      'Cure',
    ]);

    // When only Ulfhedinn remains ready in the final scan, execute it now
    const finalOnlyUlf = selectTacticalSkillsForPass(
      [{ name: 'Ulfhedinn', category: 'buff', charNum: 1, slot: 3, sealsSelfSkills: true }],
      true
    );
    expect(finalOnlyUlf.deferredCount).toBe(0);
    expect(finalOnlyUlf.executeNow.map(s => s.name)).toEqual(['Ulfhedinn']);

    // On the last pass (canRunNextPass = false), never leave Ulfhedinn uncast
    const forcedFinalPass = selectTacticalSkillsForPass(ordered, false);
    expect(forcedFinalPass.deferredCount).toBe(0);
    expect(forcedFinalPass.executeNow[forcedFinalPass.executeNow.length - 1].name).toBe('Ulfhedinn');
  });

  it('locks character skills for 5 turns or while Ulfhedinn / Skill Seal buff remains active', () => {
    // Active Ulfhedinn buff in character condition immediately seals skills (live ID 3097 even without name)
    expect(
      detectCharacterSkillSealed({
        buffs: [{ status: '3097' }],
      }).sealed
    ).toBe(true);

    expect(
      detectCharacterSkillSealed({
        buffs: [{ status: '3097', name: 'Ulfhedinn' }],
      }).sealed
    ).toBe(true);

    expect(
      detectCharacterSkillSealed({
        debuffs: [{ status: '1111', name: 'Skill Sealed' }],
      }).sealed
    ).toBe(true);

    // Same-turn cast -> locked immediately
    expect(
      isCharacterLockedByUlfhedinn({
        currentTurn: 1,
        ulfhedinnCastTurn: 1,
        buffs: [],
      }).locked
    ).toBe(true);

    // Turns 2..5 (elapsed 1..4) -> locked during 5-turn Ulfhedinn duration
    expect(
      isCharacterLockedByUlfhedinn({
        currentTurn: 5,
        ulfhedinnCastTurn: 1,
        buffs: [],
      }).locked
    ).toBe(true);

    // Turn 6 (elapsed === 5) with buff expired -> unlocked!
    expect(
      isCharacterLockedByUlfhedinn({
        currentTurn: 6,
        ulfhedinnCastTurn: 1,
        buffs: [],
      }).locked
    ).toBe(false);

    // Turn 7 if Ulfhedinn buff is STILL active (extended/recast) -> stays locked!
    expect(
      isCharacterLockedByUlfhedinn({
        currentTurn: 7,
        ulfhedinnCastTurn: 1,
        buffs: [{ status: '3097', name: 'Ulfhedinn' }],
      }).locked
    ).toBe(true);

    // Explicitly sealed character never reports any skill ready
    expect(
      isTacticalSkillReady({
        recast: '0',
        requirementResultFlag: true,
        domAvailable: true,
        charSkillSealed: true,
      })
    ).toBe(false);

    // Cold-resume / mid-battle attach infers active Ulfhedinn from Ulfhedinn cooldown >= (defaultRecast - duration + 1 = 2)
    expect(
      isCharacterLockedByUlfhedinn({
        currentTurn: 8,
        ulfhedinnCastTurn: null,
        buffs: [{ status: '1383' }],
        hasExplicitDomAvailableSkill: false,
        selfSealSkillRecast: 2,
        selfSealSkillDefaultRecast: 5,
        selfSealSkillDuration: 4,
      }).locked
    ).toBe(true);

    // Once Ulfhedinn recast drops to 1 (4-turn duration finished), lock releases
    expect(
      isCharacterLockedByUlfhedinn({
        currentTurn: 9,
        ulfhedinnCastTurn: null,
        buffs: [],
        hasExplicitDomAvailableSkill: false,
        selfSealSkillRecast: 1,
        selfSealSkillDefaultRecast: 5,
        selfSealSkillDuration: 4,
      }).locked
    ).toBe(false);

    // If DOM explicitly confirms non-disabled available skill, lock releases
    expect(
      isCharacterLockedByUlfhedinn({
        currentTurn: 8,
        ulfhedinnCastTurn: null,
        buffs: [],
        hasExplicitDomAvailableSkill: true,
        selfSealSkillRecast: 2,
        selfSealSkillDefaultRecast: 5,
        selfSealSkillDuration: 4,
      }).locked
    ).toBe(false);
  });

  it('blocks Unlimited Boost when Battleheart lvl < 5 and allows at lvl 5', () => {
    expect(extractBattleheartLevel([{ status: '6483_3' }])).toBe(3);
    expect(extractBattleheartLevel([{ status: '6483_5' }])).toBe(5);
    expect(extractBattleheartLevel([])).toBe(0);

    const low0 = checkSkillConditionRequirement({
      abilityName: 'Unlimited Boost',
      textData: 'Unlimited Boost effect to MC (Can only be used when Battleheart lvl is 5 / Can\'t recast)',
      buffs: [],
    });
    expect(low0.met).toBe(false);
    expect(low0.reason).toContain('0/5');

    const low4 = checkSkillConditionRequirement({
      abilityName: 'Unlimited Boost',
      buffs: [{ status: '6483_4' }],
    });
    expect(low4.met).toBe(false);
    expect(low4.reason).toContain('4/5');

    const ready5 = checkSkillConditionRequirement({
      abilityName: 'Unlimited Boost',
      buffs: [{ status: '6483_5' }],
    });
    expect(ready5.met).toBe(true);

    expect(
      isTacticalSkillReady({
        recast: '0',
        requirementResultFlag: true,
        domAvailable: true,
        conditionMet: low4.met,
      })
    ).toBe(false);
  });

  it('blocks Rat Shine/Shrine and Rainbows unless all alive frontline allies have Hype lvl 4 (status 15024)', () => {
    expect(extractHypeLevel([{ status: '1502' }])).toBe(0);
    expect(extractHypeLevel([{ status: '15021' }])).toBe(1);
    expect(extractHypeLevel([{ status: '15023' }])).toBe(3);
    expect(extractHypeLevel([{ status: '15024' }])).toBe(4);

    const partialHype = checkSkillConditionRequirement({
      abilityName: 'Rat Shine and Rainbows',
      textData: "All Dark allies gain Dodge All (1 time) and Double Strike. (Can only be used when all allies' Hype is 4.)",
      allAllies: [
        { charNum: 1, alive: true, buffs: [{ status: '15024' }] },
        { charNum: 2, alive: true, buffs: [{ status: '15024' }] },
        { charNum: 3, alive: true, buffs: [{ status: '15023' }] },
        { charNum: 4, alive: true, buffs: [{ status: '15024' }] },
      ],
    });
    expect(partialHype.met).toBe(false);
    expect(partialHype.reason).toContain('C3:3/4');

    const allHype4WithDeadAlly = checkSkillConditionRequirement({
      abilityName: 'Rat Shrine and Rainbows',
      allAllies: [
        { charNum: 1, alive: true, buffs: [{ status: '15024' }] },
        { charNum: 2, alive: true, buffs: [{ status: '15024' }] },
        { charNum: 3, alive: true, buffs: [{ status: '15024' }] },
        { charNum: 4, alive: false, buffs: [] },
      ],
    });
    expect(allHype4WithDeadAlly.met).toBe(true);
  });
});
