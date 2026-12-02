// src/engines/universal/tactical-skill.service.ts
// [Fixed] Bagian ini mengatur aturan kesiapan skill Smart Full Auto: biaya charge bar, urutan prioritas,
// penguncian Ulfhedinn (skill terakhir pada karakter pertama saja, lock 5 turn), Battleheart Lvl 5 untuk
// Unlimited Boost, dan syarat Hype Lvl 4 (status 15024) untuk Rat Shine. Verifikasi: tests/unit/tactical-skill.test.ts
import { StatusCatalogService, normalizeStatusId } from './status-catalog.service.js';

export type TacticalSkillCategory = 'field' | 'debuff' | 'buff' | 'damage' | 'heal';

export interface TacticalSkillReadinessInput {
  recast?: string | number | null;
  requirementResultFlag?: boolean | null;
  domRecast?: string | null;
  domUnavailable?: boolean;
  domAvailable?: boolean;
  chargeBarCost?: number;
  charChargeBar?: number | null;
  charSkillSealed?: boolean;
  conditionMet?: boolean;
}

export const ULFHEDINN_LOCK_TURNS = 5;

const ULFHEDINN_STATUS_RX = /^3097(?:_\d+)?$/;
const BATTLEHEART_STATUS_RX = /^6483_(\d+)$/;
const BATTLEHEART_TEXT_RX = /battleheart\s*(?:lvl|lv)?\s*(?:is)?\s*(\d+)|バトルハート.*?(\d+)/i;
const UNLIMITED_BOOST_REQ_RX = /battleheart\s+lvl\s+is\s+5|unlimited\s+boost|バトルハート(?:Lv|レベル)が?5|アンリミテッド・ブースト/i;
const HYPE_4_REQ_RX = /rat\s+sh(?:r)?ine\s+and\s+rainbows|when\s+all\s+allies['’]?\s+hype\s+is\s+4|all\s+allies['’]?\s+hype\s+(?:lvl\s+)?(?:is\s+)?4|味方全体のテンションが?4|ラット・シャイン/i;
const HYPE_TEXT_RX = /\bhype(?:d)?\s*(?:lvl|lv|level)?\s*[:=]?\s*(\d+)|テンション(?:Lv|レベル)?\s*(\d+)/i;
const SKILL_SEAL_STATUS_RX = /^1111(?:_\d+)?$/;
const SKILL_SEAL_TEXT_RX = /skill\s*seal|can['’]?t\s+use\s+skills|アビリティ封印|アビリティ(?:が)?使用不可/i;

export interface CharacterSkillLockInput {
  currentTurn: number;
  ulfhedinnCastTurn?: number | null;
  buffs?: unknown;
  debuffs?: unknown;
  hasExplicitDomAvailableSkill?: boolean;
  selfSealSkillRecast?: number | null;
  selfSealSkillDefaultRecast?: number | null;
  selfSealSkillDuration?: number | null;
}

export interface TacticalSkillSortable {
  category: TacticalSkillCategory;
  charNum: number;
  slot: number;
  sealsSelfSkills?: boolean;
}

const EN_CONSUME_BAR_RX = /(?:consumes?|uses?)\s+(\d+)%\s+of\s+charge\s+bar/i;
const JA_CONSUME_BAR_RX = /奥義ゲージを\s*(\d+)%\s*消費/;
const ULFHEDINN_RX = /ulfhedinn|ウルヴヘジン/i;
const SELF_SKILL_SEAL_RX = /can['’]?t\s+use\s+skills|アビリティ(?:が)?使用不可/i;

const CATEGORY_ORDER: Record<TacticalSkillCategory, number> = {
  field: 1,
  debuff: 2,
  buff: 3,
  damage: 4,
  heal: 5,
};

/**
 * Parses the charge bar percentage cost (0..100) from GBF ability description text or known ability names.
 */
export function parseChargeBarCost(textData?: string | null, abilityName?: string | null): number {
  const txt = String(textData || '').trim();
  if (txt) {
    const mEn = txt.match(EN_CONSUME_BAR_RX);
    if (mEn) {
      const pct = Number(mEn[1]);
      if (Number.isFinite(pct) && pct > 0) return pct;
    }
    const mJa = txt.match(JA_CONSUME_BAR_RX);
    if (mJa) {
      const pct = Number(mJa[1]);
      if (Number.isFinite(pct) && pct > 0) return pct;
    }
  }
  const name = String(abilityName || '').trim();
  if (name && ULFHEDINN_RX.test(name)) {
    return 100;
  }
  return 0;
}

/**
 * Detects whether casting this skill applies a self skill-seal debuff ("Can't use skills"),
 * such as MC's Ulfhedinn, so it should execute after other ready skills on that turn.
 */
export function detectSelfSkillSeal(abilityName?: string | null, textData?: string | null): boolean {
  const txt = String(textData || '').trim();
  const name = String(abilityName || '').trim();
  return Boolean((txt && SELF_SKILL_SEAL_RX.test(txt)) || (name && ULFHEDINN_RX.test(name)));
}

/**
 * Evaluates tactical skill readiness using live DOM flags, recast cooldown, and character charge bar.
 * Ensures skills consuming 100% charge bar (like Ulfhedinn) still register as ready when live charge bar reaches cost
 * even if pJsnData's stale requirement_result_flag is false.
 */
export function isTacticalSkillReady(input: TacticalSkillReadinessInput): boolean {
  if (input.charSkillSealed || input.conditionMet === false) {
    return false;
  }

  const domRecastStr = String(input.domRecast ?? '').trim();
  const dataRecastStr = String(input.recast ?? '').trim();
  const effectiveRecast = domRecastStr !== '' ? domRecastStr : dataRecastStr;

  if (effectiveRecast !== '' && effectiveRecast !== '0') {
    return false;
  }

  if (input.domUnavailable && !input.domAvailable) {
    return false;
  }

  const cost = Math.max(0, Number(input.chargeBarCost || 0));
  if (cost > 0) {
    if (typeof input.charChargeBar === 'number' && Number.isFinite(input.charChargeBar)) {
      if (input.charChargeBar < cost) {
        return false;
      }
      return true;
    }
    return input.requirementResultFlag !== false;
  }

  if (input.domAvailable) {
    return true;
  }

  return input.requirementResultFlag !== false;
}

/**
 * Sorts actionable tactical skills by category priority, deferring Character 1's self-skill-sealing skills (e.g. Ulfhedinn, priority 6)
 * until after all non-sealing ready skills have finished casting.
 */
export function sortTacticalSkills<T extends TacticalSkillSortable>(skills: T[]): T[] {
  return [...skills].sort((a, b) => {
    const prioA = a.charNum === 1 && a.sealsSelfSkills ? 6 : (CATEGORY_ORDER[a.category] ?? 99);
    const prioB = b.charNum === 1 && b.sealsSelfSkills ? 6 : (CATEGORY_ORDER[b.category] ?? 99);
    if (prioA !== prioB) return prioA - prioB;
    if (a.charNum !== b.charNum) return a.charNum - b.charNum;
    return a.slot - b.slot;
  });
}

/**
 * Selects which skills to execute in the current pass, holding Character 1's self-sealing skill (e.g. Ulfhedinn)
 * out of earlier passes whenever other ready skills exist so newly unlocked C1 skills can be re-scanned and cast first.
 */
export function selectTacticalSkillsForPass<T extends TacticalSkillSortable>(
  sortedSkills: T[],
  canRunNextPass: boolean
): { executeNow: T[]; deferredCount: number } {
  const c1SelfSeal: T[] = [];
  const others: T[] = [];
  for (const s of sortedSkills) {
    if (s.charNum === 1 && s.sealsSelfSkills) {
      c1SelfSeal.push(s);
    } else {
      others.push(s);
    }
  }
  if (canRunNextPass && c1SelfSeal.length > 0 && others.length > 0) {
    return { executeNow: others, deferredCount: c1SelfSeal.length };
  }
  return { executeNow: sortedSkills, deferredCount: 0 };
}

function normalizeStatusList(raw: unknown): any[] {
  if (Array.isArray(raw)) return raw;
  if (raw && typeof raw === 'object') return Object.values(raw as Record<string, unknown>);
  return [];
}

/**
 * Detects whether a character currently has an active Ulfhedinn buff or Skill Seal status
 * in either buff or debuff arrays.
 */
export function detectCharacterSkillSealed(input: { buffs?: unknown; debuffs?: unknown }): { sealed: boolean; reason: string } {
  const entries = [...normalizeStatusList(input.buffs), ...normalizeStatusList(input.debuffs)];
  const customSealIds = StatusCatalogService.getStatusIdsByEffectTag('skill_seal');

  for (const entry of entries) {
    if (!entry) continue;
    if (typeof entry === 'string') {
      const s = entry.trim();
      const norm = normalizeStatusId(s);
      if (ULFHEDINN_STATUS_RX.test(s) || ULFHEDINN_RX.test(s)) {
        return { sealed: true, reason: 'Buff Ulfhedinn masih aktif (tidak bisa menggunakan skill)' };
      }
      if (SKILL_SEAL_STATUS_RX.test(s) || SKILL_SEAL_TEXT_RX.test(s) || (norm && customSealIds.has(norm.baseId))) {
        return { sealed: true, reason: 'Karakter terkena status tidak bisa menggunakan skill' };
      }
      continue;
    }
    if (typeof entry === 'object') {
      const rec = entry as Record<string, unknown>;
      const status = String(rec.status ?? '').trim();
      const norm = normalizeStatusId(status);
      const text = `${String(rec.name ?? '')} ${String(rec.comment ?? '')} ${String(rec.detail ?? '')}`.trim();
      if (ULFHEDINN_STATUS_RX.test(status) || (text && ULFHEDINN_RX.test(text))) {
        return { sealed: true, reason: 'Buff Ulfhedinn masih aktif (tidak bisa menggunakan skill)' };
      }
      if (SKILL_SEAL_STATUS_RX.test(status) || (norm && customSealIds.has(norm.baseId)) || (text && SKILL_SEAL_TEXT_RX.test(text))) {
        const displayName = status ? StatusCatalogService.getStatusDisplayName(status) : '';
        return {
          sealed: true,
          reason: displayName && displayName !== status
            ? `Status ${displayName} aktif (tidak bisa menggunakan skill)`
            : 'Karakter terkena status tidak bisa menggunakan skill',
        };
      }
    }
  }
  return { sealed: false, reason: '' };
}

/**
 * Determines whether a character is currently locked out of skills by Ulfhedinn's 5-turn lock window
 * or an active Ulfhedinn / Skill Seal buff on the live battlefield state.
 */
export function isCharacterLockedByUlfhedinn(input: CharacterSkillLockInput): { locked: boolean; reason: string } {
  const sealed = detectCharacterSkillSealed({ buffs: input.buffs, debuffs: input.debuffs });
  if (sealed.sealed) {
    return { locked: true, reason: sealed.reason };
  }

  if (typeof input.ulfhedinnCastTurn === 'number' && Number.isFinite(input.ulfhedinnCastTurn)) {
    const elapsed = input.currentTurn - input.ulfhedinnCastTurn;
    if (elapsed === 0) {
      return { locked: true, reason: 'Baru saja mengaktifkan Ulfhedinn di turn ini (skill terkunci)' };
    }
    if (elapsed > 0 && elapsed < ULFHEDINN_LOCK_TURNS) {
      if (input.hasExplicitDomAvailableSkill) {
        return { locked: false, reason: '' };
      }
      return {
        locked: true,
        reason: `Buff Ulfhedinn masih dalam durasi kunci (${elapsed + 1}/${ULFHEDINN_LOCK_TURNS} turn)`,
      };
    }
  }

  // Cold-resume / F5 inference: if MC's self-sealing skill (e.g. Ulfhedinn) is still on active cooldown
  // corresponding to its buff duration (default 5T CD, 4T duration -> recast >= 2) and DOM has no unlocked skills
  if (
    !input.hasExplicitDomAvailableSkill &&
    typeof input.selfSealSkillRecast === 'number' &&
    Number.isFinite(input.selfSealSkillRecast) &&
    input.selfSealSkillRecast > 0
  ) {
    const defRecast =
      typeof input.selfSealSkillDefaultRecast === 'number' &&
      Number.isFinite(input.selfSealSkillDefaultRecast) &&
      input.selfSealSkillDefaultRecast > 0
        ? input.selfSealSkillDefaultRecast
        : ULFHEDINN_LOCK_TURNS;
    const dur =
      typeof input.selfSealSkillDuration === 'number' &&
      Number.isFinite(input.selfSealSkillDuration) &&
      input.selfSealSkillDuration > 0
        ? input.selfSealSkillDuration
        : 4;
    const minActiveRecast = Math.max(1, defRecast - dur + 1);
    if (input.selfSealSkillRecast >= minActiveRecast) {
      return {
        locked: true,
        reason: `Buff Ulfhedinn terdeteksi masih aktif (CD Ulfhedinn sisa ${input.selfSealSkillRecast} turn)`,
      };
    }
  }

  return { locked: false, reason: '' };
}

/**
 * Extracts Battleheart stack level (0..5) from character condition buffs (status 6483_<lvl>).
 */
export function extractBattleheartLevel(buffs: unknown): number {
  const entries = normalizeStatusList(buffs);
  for (const entry of entries) {
    if (!entry) continue;
    if (typeof entry === 'string') {
      const s = entry.trim();
      const mStatus = s.match(BATTLEHEART_STATUS_RX);
      if (mStatus) return Number(mStatus[1]);
      const mText = s.match(BATTLEHEART_TEXT_RX);
      if (mText) return Number(mText[1] || mText[2] || 0);
      continue;
    }
    if (typeof entry === 'object') {
      const rec = entry as Record<string, unknown>;
      const status = String(rec.status ?? '').trim();
      const mStatus = status.match(BATTLEHEART_STATUS_RX);
      if (mStatus) return Number(mStatus[1]);
      const text = `${String(rec.name ?? '')} ${String(rec.comment ?? '')} ${String(rec.detail ?? '')}`.trim();
      const mText = text.match(BATTLEHEART_TEXT_RX);
      if (mText) return Number(mText[1] || mText[2] || 0);
    }
  }
  return 0;
}

function parseHypeFromStatusCode(statusStr: string): number {
  const s = String(statusStr || '').trim();
  if (s === '15024') return 4;
  if (s === '15023') return 3;
  if (s === '15022') return 2;
  if (s === '15021') return 1;
  const mUnderscore = s.match(/^1502_(\d+)$/);
  if (mUnderscore) return Math.min(4, Math.max(0, Number(mUnderscore[1]) || 0));
  return 0;
}

/**
 * Extracts active Hype level (0..4) from character condition buffs (status IDs 1502, 15021..15024 or Hype text).
 */
export function extractHypeLevel(buffs: unknown): number {
  const entries = normalizeStatusList(buffs);
  let maxHype = 0;
  for (const entry of entries) {
    if (!entry) continue;
    if (typeof entry === 'string') {
      const s = entry.trim();
      const byId = parseHypeFromStatusCode(s);
      if (byId > maxHype) maxHype = byId;
      const mText = s.match(HYPE_TEXT_RX);
      if (mText) {
        const val = Number(mText[1] || mText[2] || 0);
        if (val > maxHype) maxHype = val;
      }
      continue;
    }
    if (typeof entry === 'object') {
      const rec = entry as Record<string, unknown>;
      const status = String(rec.status ?? '').trim();
      const byId = parseHypeFromStatusCode(status);
      if (byId > maxHype) maxHype = byId;
      const text = `${String(rec.name ?? '')} ${String(rec.comment ?? '')} ${String(rec.detail ?? '')}`.trim();
      const mText = text.match(HYPE_TEXT_RX);
      if (mText) {
        const val = Number(mText[1] || mText[2] || 0);
        if (val > maxHype) maxHype = val;
      }
    }
  }
  return maxHype;
}

/**
 * Checks special activation requirements beyond cooldown/seal, such as Unlimited Boost (Battleheart lvl 5)
 * and Rat Shrine/Shine and Rainbows (all alive frontline allies at Hype lvl 4).
 */
export function checkSkillConditionRequirement(input: {
  abilityName?: string | null;
  textData?: string | null;
  buffs?: unknown;
  allAllies?: Array<{ charNum: number; alive?: boolean; buffs?: unknown }>;
}): { met: boolean; reason: string } {
  const combined = `${String(input.abilityName || '')} ${String(input.textData || '')}`.trim();
  if (combined && UNLIMITED_BOOST_REQ_RX.test(combined)) {
    const lvl = extractBattleheartLevel(input.buffs);
    if (lvl < 5) {
      return {
        met: false,
        reason: `Stack Battleheart MC baru ${lvl}/5 (butuh 5 untuk Unlimited Boost)`,
      };
    }
  }
  if (combined && HYPE_4_REQ_RX.test(combined)) {
    const aliveAllies = Array.isArray(input.allAllies)
      ? input.allAllies.filter(a => a && a.alive !== false)
      : [];
    if (aliveAllies.length > 0) {
      const lowAllies = aliveAllies
        .map(a => ({ charNum: a.charNum, hype: extractHypeLevel(a.buffs) }))
        .filter(x => x.hype < 4);
      if (lowAllies.length > 0) {
        const summary = lowAllies.map(x => `C${x.charNum}:${x.hype}/4`).join(', ');
        return {
          met: false,
          reason: `Hype party belum 4 semua (${summary})`,
        };
      }
    } else {
      const hype = extractHypeLevel(input.buffs);
      if (hype < 4) {
        return {
          met: false,
          reason: `Hype belum 4 (${hype}/4)`,
        };
      }
    }
  }
  return { met: true, reason: '' };
}
