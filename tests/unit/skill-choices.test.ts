import { describe, expect, it } from 'bun:test';
import fs from 'node:fs';
import { WorkflowTemplateSchema } from '../../src/templates/template-schema.js';

describe('Multi-Phase & Multi-Choice Skill Support (e.g. Orologia S3)', () => {
  it('validates both standard Phase 1 skills and Phase 2 target + 3-choice skills in templates', () => {
    const parsed = WorkflowTemplateSchema.safeParse({
      name: 'Orologia S3 Phase 1 & Phase 2',
      questUrl: 'https://game.granbluefantasy.jp/#quest/supporter/980721/1/0/10551',
      steps: [
        // Phase 1 (Casa Tractus): all allies, no popup choices
        {
          code: 'skill',
          character: 3,
          skill: 3,
          ensureCast: true,
        },
        // Phase 2 (Vincere Calculus): choose target ally + 3 buff selections
        {
          code: 'skill',
          character: 3,
          skill: 3,
          targetCharacter: 1,
          skillChoices: [1, 2, 3],
          skillChoiceLabels: ['Sapiens Motus', 'Fortis Motus', 'Certus Motus'],
          ensureCast: true,
        },
        { code: 'attack' },
        { code: 'confirm_result' },
      ],
    });

    expect(parsed.success).toBe(true);
    if (parsed.success) {
      expect(parsed.data.steps[1].targetCharacter).toBe(1);
      expect(parsed.data.steps[1].skillChoices).toEqual([1, 2, 3]);
    }
  });

  it('rejects empty choice strings or >10 choices in template schema', () => {
    const parsed = WorkflowTemplateSchema.safeParse({
      name: 'Invalid Too Many Choices',
      questUrl: 'https://game.granbluefantasy.jp/#quest/supporter/980721/1/0/10551',
      steps: [
        {
          code: 'skill',
          character: 3,
          skill: 3,
          skillChoices: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11],
        },
      ],
    });
    expect(parsed.success).toBe(false);
  });

  it('compiles MACRO_RECORDER_OBSERVER_SCRIPT cleanly with popup choice handlers', () => {
    const src = fs.readFileSync('src/dashboard/server.ts', 'utf-8');
    const m = src.match(/const MACRO_RECORDER_OBSERVER_SCRIPT = `([\s\S]*?)`;/);
    expect(m).not.toBeNull();
    const runtimeScript = new Function('return `' + m![1] + '`')();
    expect(typeof runtimeScript).toBe('string');
    expect(runtimeScript).toContain('popup_choice_hint');
    expect(runtimeScript).toContain('popup_target_hint');
    expect(runtimeScript).toContain('potion_hint');
    expect(runtimeScript).toContain('skill_unqueue');
    expect(runtimeScript).toContain('btn-ability-wait');
    expect(() => new Function(runtimeScript)).not.toThrow();
  });
});
