// src/engines/universal/triple-zero.service.ts
// [Fixed] Bagian ini mengatur deteksi identitas summon Triple Zero, pembacaan stack White/Black Wing pada MC,
// serta keputusan rotasi White Wing lalu Black Wing saat omen aktif atau buff musuh tinggi. Verifikasi: tests/unit/triple-zero.test.ts

export const TRIPLE_ZERO_SUMMON_ID = '2040425000';
export const DEFAULT_TRIPLE_ZERO_BLACK_WING_MIN_BUFFS = 4;

export type TripleZeroWing = 'white' | 'black';

export interface TripleZeroIdentityInput {
  id?: string | number | null;
  name?: string | null;
  imgSrc?: string | null;
}

export interface TripleZeroNextWingInput {
  callCountThisBattle: number;
  summonCallName?: string | null;
  mcBuffNames?: string[] | null;
  mcWingFromBuff?: TripleZeroWing | null;
  hasCancelOmenBuff?: boolean;
  explicitCallCount?: number | null;
}

export interface TripleZeroWingStackInfo {
  wing: TripleZeroWing | null;
  stacks: number | null;
  rawStatus: string | null;
  canCancelOmen?: boolean;
}

export interface TripleZeroNextWingResult {
  wing: TripleZeroWing;
  nextCallNumber: number;
  source: 'state' | 'counter';
}

export interface TripleZeroDecisionInput {
  enabled: boolean;
  phase: 'pre_skills' | 'post_skills';
  found: boolean;
  isReady: boolean;
  summonUsedThisTurn: boolean;
  wingStacks?: number | null;
  mcBuffsInspected?: boolean;
  nextWing: TripleZeroWing;
  nextCallNumber: number;
  hasActiveOmen: boolean;
  enemyBuffCount: number;
  minEnemyBuffs: number;
}

export interface TripleZeroDecisionResult {
  shouldCall: boolean;
  reason: string;
}

const TRIPLE_ZERO_NAME_RX = /triple\s*zero|トリプルゼロ|\b000\b/i;
const BLACK_CALL_RX = /paradise\s*lost|パラダイス|apocalypse|終末/i;
const WHITE_CALL_RX = /infinite|インフィニット|promise|約束/i;
const BLACK_BUFF_RX = /wings\s+of\s+apocalypse|終末の羽/i;
const WHITE_BUFF_RX = /wings\s+of\s+promise|約束の羽/i;
const WHITE_WING_STATUS_RX = /^7743(?:_(\d+))?$/;
const BLACK_WING_STATUS_RX = /^7742(?:_(\d+))?$/;
const CANCEL_OMEN_STATUS_RX = /^7758(?:_\d+)?$/;
const LUCIFER_PROMISE_STATUS_RX = /^7548(?:_\d+)?$/;

/**
 * Identifies whether a summon card or Quick Summon slot corresponds to Triple Zero (2040425000).
 */
export function isTripleZeroIdentity(input: TripleZeroIdentityInput): boolean {
  const idStr = String(input.id || '').trim();
  const imgStr = String(input.imgSrc || '').trim();
  const nameStr = String(input.name || '').trim();

  if (idStr.includes(TRIPLE_ZERO_SUMMON_ID) || imgStr.includes(TRIPLE_ZERO_SUMMON_ID)) {
    return true;
  }
  return Boolean(nameStr && TRIPLE_ZERO_NAME_RX.test(nameStr));
}

/**
 * Extracts Triple Zero's active Wing buff polarity and current stack count (0..12) from MC buff entries.
 * Live GBF status codes: 7743_<stacks> (White Wing), 7742_<stacks> (Black Wing, 12 after 1st summon),
 * and 7758 (Paradise Lost: Cancel Omen ready on 2nd summon). Ignores 7548 (Lucifer Wings of Promise).
 */
export function extractTripleZeroWingStacks(mcBuffs: unknown): TripleZeroWingStackInfo {
  const list = Array.isArray(mcBuffs)
    ? mcBuffs
    : (mcBuffs && typeof mcBuffs === 'object' ? Object.values(mcBuffs as Record<string, unknown>) : []);

  let matchedWing: TripleZeroWing | null = null;
  let matchedStacks: number | null = null;
  let matchedRaw: string | null = null;
  let canCancelOmen = false;

  for (const item of list) {
    if (!item) continue;
    if (typeof item === 'string') {
      const s = item.trim();
      if (LUCIFER_PROMISE_STATUS_RX.test(s)) continue;
      if (CANCEL_OMEN_STATUS_RX.test(s)) {
        canCancelOmen = true;
        continue;
      }
      const mBlack = s.match(BLACK_WING_STATUS_RX);
      if (mBlack) {
        matchedWing = 'black';
        matchedStacks = mBlack[1] !== undefined ? Number(mBlack[1]) : null;
        matchedRaw = s;
        continue;
      }
      const mWhite = s.match(WHITE_WING_STATUS_RX);
      if (mWhite && matchedWing !== 'black') {
        matchedWing = 'white';
        matchedStacks = mWhite[1] !== undefined ? Number(mWhite[1]) : null;
        matchedRaw = s;
        continue;
      }
      if (matchedWing === null) {
        if (BLACK_BUFF_RX.test(s)) {
          const mNum = s.match(/(\d+)/);
          matchedWing = 'black';
          matchedStacks = mNum ? Number(mNum[1]) : null;
          matchedRaw = s;
        } else if (WHITE_BUFF_RX.test(s)) {
          const mNum = s.match(/(\d+)/);
          matchedWing = 'white';
          matchedStacks = mNum ? Number(mNum[1]) : null;
          matchedRaw = s;
        }
      }
      continue;
    }

    if (typeof item === 'object') {
      const rec = item as Record<string, unknown>;
      const status = String(rec.status ?? '').trim();
      const name = String(rec.name ?? '').trim();
      const comment = String(rec.comment ?? '').trim();
      const levelVal = rec.level !== undefined && rec.level !== null && Number.isFinite(Number(rec.level))
        ? Number(rec.level)
        : null;

      if (LUCIFER_PROMISE_STATUS_RX.test(status)) continue;
      if (CANCEL_OMEN_STATUS_RX.test(status)) {
        canCancelOmen = true;
        continue;
      }

      const mBlack = status.match(BLACK_WING_STATUS_RX);
      if (mBlack) {
        matchedWing = 'black';
        matchedStacks = mBlack[1] !== undefined ? Number(mBlack[1]) : levelVal;
        matchedRaw = status;
        continue;
      }

      const mWhite = status.match(WHITE_WING_STATUS_RX);
      if (mWhite && matchedWing !== 'black') {
        matchedWing = 'white';
        matchedStacks = mWhite[1] !== undefined ? Number(mWhite[1]) : levelVal;
        matchedRaw = status;
        continue;
      }

      if (matchedWing === null) {
        if ((name && BLACK_BUFF_RX.test(name)) || (comment && BLACK_BUFF_RX.test(comment))) {
          const mNum = `${name} ${comment}`.match(/(\d+)/);
          matchedWing = 'black';
          matchedStacks = levelVal ?? (mNum ? Number(mNum[1]) : null);
          matchedRaw = status || name || comment;
        } else if ((name && WHITE_BUFF_RX.test(name)) || (comment && WHITE_BUFF_RX.test(comment))) {
          const mNum = `${name} ${comment}`.match(/(\d+)/);
          matchedWing = 'white';
          matchedStacks = levelVal ?? (mNum ? Number(mNum[1]) : null);
          matchedRaw = status || name || comment;
        }
      }
    }
  }

  return {
    wing: matchedWing,
    stacks: matchedStacks,
    rawStatus: matchedRaw,
    ...(canCancelOmen ? { canCancelOmen: true } : {}),
  };
}

/**
 * Determines whether the next Triple Zero invocation will trigger White Wing (odd calls: 1, 3, 5...)
 * or Black Wing (even calls: 2, 4, 6...) using live GBF state signals with call-counter fallback.
 */
export function resolveTripleZeroNextWing(input: TripleZeroNextWingInput): TripleZeroNextWingResult {
  const safeCount = Number.isFinite(input.explicitCallCount as number) && Number(input.explicitCallCount) >= 0
    ? Math.floor(Number(input.explicitCallCount))
    : Math.max(0, Math.floor(Number(input.callCountThisBattle) || 0));

  const callName = String(input.summonCallName || '').trim();
  const buffs = Array.isArray(input.mcBuffNames)
    ? input.mcBuffNames
        .map(b => String(b || '').trim())
        .filter(b => b && !LUCIFER_PROMISE_STATUS_RX.test(b) && !CANCEL_OMEN_STATUS_RX.test(b))
    : [];

  // Explicit buff polarity (7742 Black vs 7743 White) always wins over 7758 (Cancel Omen stays active from Turn 1)
  if (input.mcWingFromBuff === 'black') {
    const nextCallNumber = safeCount % 2 === 1 ? safeCount + 1 : safeCount + 2;
    return { wing: 'black', nextCallNumber, source: 'state' };
  }

  if (input.mcWingFromBuff === 'white') {
    const nextCallNumber = safeCount % 2 === 0 ? safeCount + 1 : safeCount + 2;
    return { wing: 'white', nextCallNumber, source: 'state' };
  }

  if ((callName && BLACK_CALL_RX.test(callName)) || buffs.some(b => BLACK_BUFF_RX.test(b))) {
    const nextCallNumber = safeCount % 2 === 1 ? safeCount + 1 : safeCount + 2;
    return { wing: 'black', nextCallNumber, source: 'state' };
  }

  if ((callName && WHITE_CALL_RX.test(callName)) || buffs.some(b => WHITE_BUFF_RX.test(b))) {
    const nextCallNumber = safeCount % 2 === 0 ? safeCount + 1 : safeCount + 2;
    return { wing: 'white', nextCallNumber, source: 'state' };
  }

  const wing: TripleZeroWing = safeCount % 2 === 0 ? 'white' : 'black';
  return {
    wing,
    nextCallNumber: safeCount + 1,
    source: 'counter',
  };
}

/**
 * Evaluates whether Triple Zero should be called right now based on current turn phase,
 * Wing stack count (requires 12), priority summon usage, active enemy Omens, and post-skill enemy buff count.
 */
export function evaluateTripleZeroDecision(input: TripleZeroDecisionInput): TripleZeroDecisionResult {
  if (!input.enabled) {
    return { shouldCall: false, reason: 'Logika pintar Triple Zero dinonaktifkan' };
  }
  if (!input.found) {
    return { shouldCall: false, reason: 'Triple Zero tidak terpasang di susunan summon' };
  }
  if (input.summonUsedThisTurn) {
    return { shouldCall: false, reason: 'Sudah ada summon lain yang dipanggil di turn ini' };
  }
  const effectiveStacks =
    input.wingStacks !== undefined && input.wingStacks !== null && Number.isFinite(input.wingStacks)
      ? input.wingStacks
      : input.mcBuffsInspected
        ? 0
        : null;
  if (effectiveStacks !== null && effectiveStacks < 12) {
    return {
      shouldCall: false,
      reason: `Stack Wing MC baru ${effectiveStacks}/12 (Triple Zero butuh 12 stack untuk di-summon)`,
    };
  }
  if (!input.isReady) {
    return { shouldCall: false, reason: 'Triple Zero masih cooldown' };
  }

  const threshold = Math.max(1, Math.floor(Number(input.minEnemyBuffs) || DEFAULT_TRIPLE_ZERO_BLACK_WING_MIN_BUFFS));

  if (input.phase === 'pre_skills') {
    if (input.nextWing === 'white') {
      return {
        shouldCall: true,
        reason: `White Wing (panggilan ke-${input.nextCallNumber}) siap dan tidak ada summon prioritas lain lebih dulu`,
      };
    }
    return {
      shouldCall: false,
      reason: `Menahan Black Wing (panggilan ke-${input.nextCallNumber}) sampai semua karakter selesai cast skill`,
    };
  }

  // post_skills phase: exclusively evaluate Black Wing after all characters finish casting skills
  if (input.nextWing !== 'black') {
    return {
      shouldCall: false,
      reason: `Mode Black Wing belum aktif (berikutnya White Wing ke-${input.nextCallNumber})`,
    };
  }

  if (input.hasActiveOmen) {
    return {
      shouldCall: true,
      reason: `Omen musuh aktif setelah seluruh skill karakter selesai`,
    };
  }

  if (input.enemyBuffCount >= threshold) {
    return {
      shouldCall: true,
      reason: `Musuh memiliki ${input.enemyBuffCount} buff (minimal ${threshold}) setelah skill selesai`,
    };
  }

  return {
    shouldCall: false,
    reason: `Tidak ada Omen dan buff musuh baru ${input.enemyBuffCount} (< ${threshold})`,
  };
}
