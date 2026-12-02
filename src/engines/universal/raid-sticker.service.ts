// src/engines/universal/raid-sticker.service.ts
// [Fixed] Bagian ini mengatur konfigurasi dan pemilihan stiker chat awal raid berdasarkan ID atau label
// permanen agar tetap akurat walaupun urutan grid stiker tiap akun berbeda. Verifikasi: tests/unit/raid-sticker.test.ts

export const DEFAULT_RAID_STICKER_SLOT = 1;

export interface RaidStickerCandidate {
  index: number;
  stampId: string;
  imgSrc: string;
  label?: string;
}

export interface RaidStickerConfigInput {
  templateAutoSticker?: boolean;
  templateStickerSlot?: number;
  templateStickerId?: string;
  envAutoSticker?: boolean;
  envStickerSlot?: number;
  envStickerId?: string;
  isSoloQuest?: boolean;
  isTapReadyStart?: boolean;
}

export interface RaidStickerResolvedConfig {
  enabled: boolean;
  slot: number;
  stickerId: string;
}

export interface RaidStickerSelection {
  index: number;
  slot: number;
  stampId: string;
  imgSrc: string;
}

function clampStickerSlot(val: unknown): number | null {
  if (val === undefined || val === null || val === '') return null;
  const num = Math.floor(Number(val));
  if (!Number.isFinite(num)) return null;
  return Math.max(1, Math.min(30, num));
}

/**
 * Resolves whether to auto-send a sticker at multi-raid battle start for the +2 Blue Potions bonus
 * and which custom slot (1-30) or sticker ID to press.
 */
export function resolveRaidStickerConfig(input: RaidStickerConfigInput): RaidStickerResolvedConfig {
  let enabled: boolean;
  if (input.isSoloQuest) {
    enabled = false;
  } else if (typeof input.templateAutoSticker === 'boolean') {
    enabled = input.templateAutoSticker;
  } else if (input.isTapReadyStart) {
    enabled = false;
  } else {
    enabled = input.envAutoSticker !== false;
  }

  const slot =
    clampStickerSlot(input.templateStickerSlot) ??
    clampStickerSlot(input.envStickerSlot) ??
    DEFAULT_RAID_STICKER_SLOT;

  const stickerId = String(input.templateStickerId ?? input.envStickerId ?? '').trim();

  return { enabled, slot, stickerId };
}

/**
 * Selects which stamp candidate inside GBF's Raid Chat popup to press, matching explicit sticker ID first
 * and falling back cleanly to 1-based slot index (clamped within available candidates).
 */
export function selectRaidStickerCandidate(
  candidates: RaidStickerCandidate[],
  prefs: { stickerId?: string; slot?: number }
): RaidStickerSelection | null {
  if (!Array.isArray(candidates) || candidates.length === 0) {
    return null;
  }

  const rawId = String(prefs.stickerId || '').trim().toLowerCase();
  if (rawId) {
    const digits = rawId.replace(/^stamp/i, '').replace(/\.png$/i, '');
    const matchedIdx = candidates.findIndex(c => {
      const cId = String(c.stampId || '').trim().toLowerCase();
      const cImg = String(c.imgSrc || '').trim().toLowerCase();
      const cLbl = String(c.label || '').trim().toLowerCase();
      return (
        cId === rawId ||
        (digits && cId === digits) ||
        (digits && cImg.includes(`stamp${digits}`)) ||
        (digits && cImg.includes(`/${digits}.`)) ||
        Boolean(cLbl && cLbl.includes(rawId))
      );
    });
    if (matchedIdx !== -1) {
      const match = candidates[matchedIdx];
      return {
        index: matchedIdx,
        slot: matchedIdx + 1,
        stampId: String(match.stampId || ''),
        imgSrc: String(match.imgSrc || ''),
      };
    }
  }

  const requestedSlot = Math.floor(Number(prefs.slot) || DEFAULT_RAID_STICKER_SLOT);
  const slot = Math.max(1, Math.min(candidates.length, requestedSlot));
  const picked = candidates[slot - 1];
  return {
    index: slot - 1,
    slot,
    stampId: String(picked.stampId || ''),
    imgSrc: String(picked.imgSrc || ''),
  };
}
