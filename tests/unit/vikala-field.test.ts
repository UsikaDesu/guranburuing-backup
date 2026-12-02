import { describe, expect, it } from 'bun:test';
import {
  detectVikalaSkill2Form,
  extractUtopiaRemainingTurns,
  evaluateVikalaSkill2Decision,
} from '../../src/engines/universal/vikala-field.service.js';
import { WorkflowTemplateSchema } from '../../src/templates/template-schema.js';

describe('Vikala Skill 2 Dual-Form (Field: Utopia vs Buff: Eccentric Parade)', () => {
  it('detects Field form (Dazzling Dreams) vs Buff form (Eccentric Parade) in EN and JA', () => {
    expect(detectVikalaSkill2Form({ abilityName: 'Dazzling Dreams' })).toBe('field');
    expect(detectVikalaSkill2Form({ abilityName: 'Eccentric Parade' })).toBe('buff');
    expect(detectVikalaSkill2Form({ abilityName: 'ドリーミー・パレード' })).toBe('field');
    expect(detectVikalaSkill2Form({ abilityName: 'エキセントリック・パレード' })).toBe('buff');
    expect(detectVikalaSkill2Form({ abilityName: 'Ring the Dormouse +' })).toBeNull();
  });

  it('extracts remaining turns of Utopia from live battlefield state and falls back to cast-turn counter', () => {
    const fromState = extractUtopiaRemainingTurns({
      fields: [{ name: 'Utopia', remain_turn: 3 }],
      currentTurn: 4,
      lastUtopiaCastTurn: 1,
    });
    expect(fromState).toEqual({ active: true, remainingTurns: 3, source: 'state' });

    const fromCounter = extractUtopiaRemainingTurns({
      fields: [],
      currentTurn: 3,
      lastUtopiaCastTurn: 1,
      defaultDurationTurns: 5,
    });
    expect(fromCounter).toEqual({ active: true, remainingTurns: 3, source: 'counter' });

    const expired = extractUtopiaRemainingTurns({
      fields: [],
      currentTurn: 6,
      lastUtopiaCastTurn: 1,
      defaultDurationTurns: 5,
    });
    expect(expired).toEqual({ active: false, remainingTurns: null, source: 'none' });
  });

  it('holds Eccentric Parade when Utopia remaining turns <= threshold (2), and casts when > 2 or deploying Field', () => {
    const deployField = evaluateVikalaSkill2Decision({
      form: 'field',
      utopiaRemainingTurns: null,
      holdThresholdTurns: 2,
    });
    expect(deployField.shouldCast).toBe(true);
    expect(deployField.categoryOverride).toBe('field');

    const castBuffEarly = evaluateVikalaSkill2Decision({
      form: 'buff',
      utopiaRemainingTurns: 4,
      holdThresholdTurns: 2,
    });
    expect(castBuffEarly.shouldCast).toBe(true);
    expect(castBuffEarly.categoryOverride).toBe('buff');

    const holdAtTwo = evaluateVikalaSkill2Decision({
      form: 'buff',
      utopiaRemainingTurns: 2,
      holdThresholdTurns: 2,
    });
    expect(holdAtTwo.shouldCast).toBe(false);

    const holdAtOne = evaluateVikalaSkill2Decision({
      form: 'buff',
      utopiaRemainingTurns: 1,
      holdThresholdTurns: 2,
    });
    expect(holdAtOne.shouldCast).toBe(false);
  });

  it('validates skillPhase and vikalaHoldUtopiaTurns in template schema', () => {
    const parsed = WorkflowTemplateSchema.safeParse({
      name: 'Vikala Smart & Phase Guard Test',
      questUrl: 'https://game.granbluefantasy.jp/#quest/supporter/980721/1',
      steps: [
        { code: 'skill', character: 4, skill: 2, skillPhase: 'field' },
        { code: 'skill', character: 4, skill: 2, skillPhase: 'buff' },
        { code: 'smart_full_auto', vikalaHoldUtopiaTurns: 2 },
        { code: 'confirm_result' },
      ],
    });
    expect(parsed.success).toBe(true);
  });
});
