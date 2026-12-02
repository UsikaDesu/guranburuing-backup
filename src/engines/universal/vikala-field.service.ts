// src/engines/universal/vikala-field.service.ts
// [Fixed] Bagian ini mengatur deteksi dua mode Skill 2 Vikala (Field Utopia vs Buff Eccentric Parade)
// dan penahanan cast Eccentric Parade ketika sisa turn Utopia masih di bawah ambang. Verifikasi: tests/unit/vikala-field.test.ts

export type VikalaSkill2Form = 'field' | 'buff';

export interface VikalaSkillDetectInput {
  abilityName?: string | null;
  iconType?: number | null;
}

export interface UtopiaRemainingInput {
  fields?: any[] | null;
  currentTurn: number;
  lastUtopiaCastTurn?: number | null;
  defaultDurationTurns?: number;
}

export interface UtopiaRemainingResult {
  active: boolean;
  remainingTurns: number | null;
  source: 'state' | 'counter' | 'none';
}

export interface VikalaDecisionInput {
  form: VikalaSkill2Form;
  utopiaRemainingTurns: number | null;
  holdThresholdTurns: number;
}

export interface VikalaDecisionResult {
  shouldCast: boolean;
  categoryOverride: 'field' | 'buff';
  reason: string;
}

const VIKALA_BUFF_FORM_RX = /eccentric\s*parade|エキセントリック/i;
const VIKALA_FIELD_FORM_RX = /dazzling\s*dreams|dreamy\s*parade|ドリーミー|幻想のパレード/i;
const UTOPIA_FIELD_NAME_RX = /utopia|ユートピア/i;

/**
 * Detects whether a skill ability name represents Vikala's Skill 2 in Field mode (deploy Utopia)
 * or Buff mode (Eccentric Parade while Utopia is active).
 */
export function detectVikalaSkill2Form(input: VikalaSkillDetectInput): VikalaSkill2Form | null {
  const name = String(input.abilityName || '').trim();
  if (!name) return null;
  if (VIKALA_BUFF_FORM_RX.test(name)) return 'buff';
  if (VIKALA_FIELD_FORM_RX.test(name)) return 'field';
  return null;
}

/**
 * Reads active battlefield fields and turn-counter fallback to estimate remaining turns on Vikala's Utopia field.
 */
export function extractUtopiaRemainingTurns(input: UtopiaRemainingInput): UtopiaRemainingResult {
  const fields = Array.isArray(input.fields) ? input.fields : [];
  for (const f of fields) {
    if (!f) continue;
    const textLabel =
      typeof f === 'string'
        ? f
        : String(f.name || f.title || f.comment || f.text || f.field_name || '');
    if (!UTOPIA_FIELD_NAME_RX.test(textLabel)) continue;

    if (typeof f === 'object') {
      const rawRem = f.remain_turn ?? f.left_turn ?? f.remain ?? f.turn ?? f.duration;
      const parsed = Number(rawRem);
      if (Number.isFinite(parsed) && parsed > 0) {
        return {
          active: true,
          remainingTurns: Math.max(1, Math.floor(parsed)),
          source: 'state',
        };
      }
    }

    const matchTurns = textLabel.match(/(\d+)\s*(?:turn|ターン|t\b)/i);
    if (matchTurns) {
      return {
        active: true,
        remainingTurns: Math.max(1, Math.floor(Number(matchTurns[1]))),
        source: 'state',
      };
    }

    return { active: true, remainingTurns: null, source: 'state' };
  }

  const lastTurn = input.lastUtopiaCastTurn;
  if (typeof lastTurn === 'number' && Number.isFinite(lastTurn) && lastTurn > 0 && input.currentTurn >= lastTurn) {
    const duration = Math.max(1, Math.floor(Number(input.defaultDurationTurns) || 5));
    const rem = lastTurn + duration - input.currentTurn;
    if (rem > 0) {
      return {
        active: true,
        remainingTurns: rem,
        source: 'counter',
      };
    }
  }

  return { active: false, remainingTurns: null, source: 'none' };
}

/**
 * Decides whether Vikala Skill 2 should be cast now:
 * - Field form (Utopia inactive): always cast at field priority.
 * - Buff form (Utopia active -> Eccentric Parade): hold if remaining Utopia turns <= holdThresholdTurns,
 *   otherwise cast at buff priority so all allies receive the Eccentric Parade buffs.
 */
export function evaluateVikalaSkill2Decision(input: VikalaDecisionInput): VikalaDecisionResult {
  if (input.form === 'field') {
    return {
      shouldCast: true,
      categoryOverride: 'field',
      reason: 'Field Utopia belum aktif, mengaktifkan Utopia terlebih dahulu',
    };
  }

  const rawThresh = Number(input.holdThresholdTurns);
  const threshold = Number.isFinite(rawThresh) && rawThresh >= 0 ? Math.floor(rawThresh) : 2;
  if (input.utopiaRemainingTurns !== null && input.utopiaRemainingTurns <= threshold) {
    return {
      shouldCast: false,
      categoryOverride: 'buff',
      reason: `Sisa durasi field Utopia tinggal ${input.utopiaRemainingTurns} turn (<= ${threshold}), menahan S2 agar Utopia bisa langsung dinyalakan lagi`,
    };
  }

  return {
    shouldCast: true,
    categoryOverride: 'buff',
    reason: `Durasi field Utopia masih aman (${input.utopiaRemainingTurns ?? '?'} turn > ${threshold}), mengaktifkan Eccentric Parade untuk buff allies`,
  };
}
