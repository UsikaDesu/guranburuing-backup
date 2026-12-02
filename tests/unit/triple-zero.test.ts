import { describe, expect, it } from 'bun:test';
import {
  isTripleZeroIdentity,
  resolveTripleZeroNextWing,
  evaluateTripleZeroDecision,
  extractTripleZeroWingStacks,
} from '../../src/engines/universal/triple-zero.service.js';
import { WorkflowTemplateSchema } from '../../src/templates/template-schema.js';

describe('Triple Zero Tactical Summon Service', () => {
  it('identifies Triple Zero by summon ID, image src, or name', () => {
    expect(isTripleZeroIdentity({ id: '2040425000' })).toBe(true);
    expect(isTripleZeroIdentity({ imgSrc: 'https://prd-game-a-granbluefantasy.akamaized.net/assets/img/sp/assets/summon/s/2040425000_02.jpg' })).toBe(true);
    expect(isTripleZeroIdentity({ name: 'Triple Zero' })).toBe(true);
    expect(isTripleZeroIdentity({ name: 'トリプルゼロ' })).toBe(true);
    expect(isTripleZeroIdentity({ name: '000' })).toBe(true);
    expect(isTripleZeroIdentity({ id: '2040408000', name: 'Beelzebub' })).toBe(false);
    expect(isTripleZeroIdentity({ id: '2040417000', name: 'Yatima' })).toBe(false);
  });

  it('alternates odd calls as White Wing and even calls as Black Wing', () => {
    expect(resolveTripleZeroNextWing({ callCountThisBattle: 0 })).toEqual({ wing: 'white', nextCallNumber: 1, source: 'counter' });
    expect(resolveTripleZeroNextWing({ callCountThisBattle: 1 })).toEqual({ wing: 'black', nextCallNumber: 2, source: 'counter' });
    expect(resolveTripleZeroNextWing({ callCountThisBattle: 2 })).toEqual({ wing: 'white', nextCallNumber: 3, source: 'counter' });
    expect(resolveTripleZeroNextWing({ callCountThisBattle: 3 })).toEqual({ wing: 'black', nextCallNumber: 4, source: 'counter' });
    expect(resolveTripleZeroNextWing({ callCountThisBattle: 4 })).toEqual({ wing: 'white', nextCallNumber: 5, source: 'counter' });
    expect(resolveTripleZeroNextWing({ callCountThisBattle: 5 })).toEqual({ wing: 'black', nextCallNumber: 6, source: 'counter' });
  });

  it('prefers live GBF state signals for White Wing / Black Wing when available', () => {
    const blackFromBuff = resolveTripleZeroNextWing({
      callCountThisBattle: 0,
      mcBuffNames: ['Wings of Apocalypse'],
    });
    expect(blackFromBuff.wing).toBe('black');
    expect(blackFromBuff.source).toBe('state');

    const blackFromCall = resolveTripleZeroNextWing({
      callCountThisBattle: 0,
      summonCallName: 'Paradise Lost',
    });
    expect(blackFromCall.wing).toBe('black');

    const whiteFromJa = resolveTripleZeroNextWing({
      callCountThisBattle: 1,
      mcBuffNames: ['約束の羽'],
    });
    expect(whiteFromJa.wing).toBe('white');
    expect(whiteFromJa.source).toBe('state');
  });

  it('calls White Wing pre-skills when no other summon was invoked first, and holds Black Wing pre-skills', () => {
    const whiteNoOther = evaluateTripleZeroDecision({
      enabled: true,
      phase: 'pre_skills',
      found: true,
      isReady: true,
      summonUsedThisTurn: false,
      nextWing: 'white',
      nextCallNumber: 1,
      hasActiveOmen: false,
      enemyBuffCount: 0,
      minEnemyBuffs: 2,
    });
    expect(whiteNoOther.shouldCall).toBe(true);

    const whiteOtherFirst = evaluateTripleZeroDecision({
      enabled: true,
      phase: 'pre_skills',
      found: true,
      isReady: true,
      summonUsedThisTurn: true,
      nextWing: 'white',
      nextCallNumber: 1,
      hasActiveOmen: false,
      enemyBuffCount: 0,
      minEnemyBuffs: 2,
    });
    expect(whiteOtherFirst.shouldCall).toBe(false);

    const blackPreSkills = evaluateTripleZeroDecision({
      enabled: true,
      phase: 'pre_skills',
      found: true,
      isReady: true,
      summonUsedThisTurn: false,
      nextWing: 'black',
      nextCallNumber: 2,
      hasActiveOmen: true,
      enemyBuffCount: 5,
      minEnemyBuffs: 2,
    });
    expect(blackPreSkills.shouldCall).toBe(false);
  });

  it('calls Black Wing post-skills when Omen is active OR removable enemy buffs meet threshold (default 4)', () => {
    const omenCall = evaluateTripleZeroDecision({
      enabled: true,
      phase: 'post_skills',
      found: true,
      isReady: true,
      summonUsedThisTurn: false,
      nextWing: 'black',
      nextCallNumber: 2,
      hasActiveOmen: true,
      enemyBuffCount: 0,
      minEnemyBuffs: 4,
    });
    expect(omenCall.shouldCall).toBe(true);

    const fourBuffsMin4 = evaluateTripleZeroDecision({
      enabled: true,
      phase: 'post_skills',
      found: true,
      isReady: true,
      summonUsedThisTurn: false,
      nextWing: 'black',
      nextCallNumber: 4,
      hasActiveOmen: false,
      enemyBuffCount: 4,
      minEnemyBuffs: 4,
    });
    expect(fourBuffsMin4.shouldCall).toBe(true);

    const threeBuffsMin4Hold = evaluateTripleZeroDecision({
      enabled: true,
      phase: 'post_skills',
      found: true,
      isReady: true,
      summonUsedThisTurn: false,
      nextWing: 'black',
      nextCallNumber: 6,
      hasActiveOmen: false,
      enemyBuffCount: 3,
      minEnemyBuffs: 4,
    });
    expect(threeBuffsMin4Hold.shouldCall).toBe(false);

    const defaultFallbackHold = evaluateTripleZeroDecision({
      enabled: true,
      phase: 'post_skills',
      found: true,
      isReady: true,
      summonUsedThisTurn: false,
      nextWing: 'black',
      nextCallNumber: 2,
      hasActiveOmen: false,
      enemyBuffCount: 3,
      minEnemyBuffs: 0,
    });
    expect(defaultFallbackHold.shouldCall).toBe(false);
  });

  it('extracts MC Wing stacks (7743 White / 7742 Black / 7758 Cancel Omen) and ignores 7741 & Lucifer 7548', () => {
    const lowWhite = extractTripleZeroWingStacks([
      { status: '7743_8', name: 'Wings of Apocalypse' },
    ]);
    expect(lowWhite.wing).toBe('white');
    expect(lowWhite.stacks).toBe(8);

    const maxApocalypse = extractTripleZeroWingStacks([
      { status: '7742_12', name: 'Wings of Apocalypse' },
      { status: '7758', name: 'Paradise Lost: Cancel Omen' },
    ]);
    expect(maxApocalypse.wing).toBe('black');
    expect(maxApocalypse.stacks).toBe(12);
    expect(maxApocalypse.canCancelOmen).toBe(true);

    // 7741 is NOT a Triple Zero Wing stack, and 7548 is Lucifer's Wings of Promise
    expect(extractTripleZeroWingStacks([{ status: '7741_1' }]).wing).toBeNull();
    expect(extractTripleZeroWingStacks([{ status: '7548', name: 'Wings of Promise' }]).wing).toBeNull();

    // Live Turn 1+ combo: 7743_12 (White Wing) alongside 7758 (Cancel Omen) must still resolve to White Wing
    const liveWhiteWithCancelOmen = extractTripleZeroWingStacks([
      { status: '7743_12' },
      { status: '7758' },
    ]);
    expect(liveWhiteWithCancelOmen.wing).toBe('white');
    expect(liveWhiteWithCancelOmen.stacks).toBe(12);
    expect(liveWhiteWithCancelOmen.canCancelOmen).toBe(true);
    expect(
      resolveTripleZeroNextWing({
        callCountThisBattle: 0,
        mcBuffNames: ['7743_12', '7758'],
        mcWingFromBuff: liveWhiteWithCancelOmen.wing,
        hasCancelOmenBuff: Boolean(liveWhiteWithCancelOmen.canCancelOmen),
      }).wing
    ).toBe('white');

    // After 1st summon call: 7742_12 (Black Wing) + 7758 resolves to Black Wing
    expect(
      resolveTripleZeroNextWing({
        callCountThisBattle: 0,
        mcBuffNames: ['7742_12', '7758'],
        mcWingFromBuff: maxApocalypse.wing,
        hasCancelOmenBuff: Boolean(maxApocalypse.canCancelOmen),
      }).wing
    ).toBe('black');

    const blockedPre = evaluateTripleZeroDecision({
      enabled: true,
      phase: 'pre_skills',
      found: true,
      isReady: true,
      summonUsedThisTurn: false,
      wingStacks: lowWhite.stacks,
      nextWing: 'white',
      nextCallNumber: 1,
      hasActiveOmen: false,
      enemyBuffCount: 0,
      minEnemyBuffs: 2,
    });
    expect(blockedPre.shouldCall).toBe(false);
    expect(blockedPre.reason).toContain('8/12');

    const blockedPost = evaluateTripleZeroDecision({
      enabled: true,
      phase: 'post_skills',
      found: true,
      isReady: true,
      summonUsedThisTurn: false,
      wingStacks: 11,
      nextWing: 'black',
      nextCallNumber: 2,
      hasActiveOmen: true,
      enemyBuffCount: 5,
      minEnemyBuffs: 2,
    });
    expect(blockedPost.shouldCall).toBe(false);

    const blockedAt0Inspected = evaluateTripleZeroDecision({
      enabled: true,
      phase: 'pre_skills',
      found: true,
      isReady: true,
      summonUsedThisTurn: false,
      wingStacks: null,
      mcBuffsInspected: true,
      nextWing: 'white',
      nextCallNumber: 1,
      hasActiveOmen: false,
      enemyBuffCount: 0,
      minEnemyBuffs: 2,
    });
    expect(blockedAt0Inspected.shouldCall).toBe(false);
    expect(blockedAt0Inspected.reason).toContain('0/12');

    const allowedAt12 = evaluateTripleZeroDecision({
      enabled: true,
      phase: 'post_skills',
      found: true,
      isReady: true,
      summonUsedThisTurn: false,
      wingStacks: maxApocalypse.stacks,
      nextWing: 'black',
      nextCallNumber: 2,
      hasActiveOmen: true,
      enemyBuffCount: 0,
      minEnemyBuffs: 2,
    });
    expect(allowedAt12.shouldCall).toBe(true);
  });

  it('validates tripleZeroSmart and tripleZeroBlackWingMinBuffs in template schema', () => {
    const parsed = WorkflowTemplateSchema.safeParse({
      name: 'Test Triple Zero Smart FA',
      questUrl: 'https://game.granbluefantasy.jp/#quest/supporter/819111/1',
      steps: [
        {
          code: 'smart_full_auto',
          tripleZeroSmart: true,
          tripleZeroBlackWingMinBuffs: 4,
        },
        { code: 'confirm_result' },
      ],
    });
    expect(parsed.success).toBe(true);
  });
});
