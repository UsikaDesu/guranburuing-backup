// src/engines/universal/gbf-wiki-status.service.ts
import fs from 'fs';
import path from 'path';

export type WikiStatusKind = 'buff' | 'debuff';
export type WikiEffectTag =
  | 'normal'
  | 'skill_seal'
  | 'anti_heal'
  | 'wing_stack'
  | 'skill_requirement'
  | 'boss_dispel_priority';

export interface GbfWikiStatusRecord {
  kind: WikiStatusKind;
  name: string;
  detail: string;
  status: string;
}

export interface GbfWikiStatusIndex {
  version: number;
  updatedAt: number;
  totalParsed: number;
  exact: Record<string, GbfWikiStatusRecord>;
  base: Record<string, GbfWikiStatusRecord>;
}

export const DEFAULT_GBF_WIKI_INDEX_PATH = path.resolve(process.cwd(), 'data', 'gbf-wiki-status-index.json');
export const GBF_WIKI_STATUS_LIST_API =
  'https://gbf.wiki/api.php?action=query&titles=Module:StatusList&prop=revisions&rvprop=content&rvslots=main&format=json';

function normalizeWikiId(raw: unknown): { baseId: string; fullStatus: string; stack: number | null } | null {
  const s = String(raw ?? '').trim();
  const m = s.match(/^(\d+)(?:_(\d+))?$/);
  if (!m) return null;
  const baseId = m[1];
  const stack = m[2] !== undefined ? Number(m[2]) : null;
  return {
    baseId,
    fullStatus: stack !== null ? `${baseId}_${stack}` : baseId,
    stack: stack !== null && Number.isFinite(stack) ? stack : null,
  };
}

function unescapeLuaString(raw: string): string {
  return raw
    .replace(/\\'/g, "'")
    .replace(/\\"/g, '"')
    .replace(/\\\\/g, '\\')
    .trim();
}

function extractLuaField(block: string, field: string): string {
  const singleRx = new RegExp(`\\b${field}\\s*=\\s*'((?:\\\\.|[^'\\\\])*)'`);
  const m1 = block.match(singleRx);
  if (m1) return unescapeLuaString(m1[1]);
  const doubleRx = new RegExp(`\\b${field}\\s*=\\s*"((?:\\\\.|[^"\\\\])*)"`);
  const m2 = block.match(doubleRx);
  return m2 ? unescapeLuaString(m2[1]) : '';
}

const GENERIC_PARENTHETICAL_RX = /\((?:can't be removed|can't be extended|stackable|local|special|1 time|all allies|after \d+ hits)\)/i;
const STACKABLE_CORE_RX = /\((?:stackable)\)/i;

/**
 * Scores Module:StatusList candidates so standard canonical names beat quest/boss/character-specific variants.
 */
function scoreWikiCandidate(
  key: string,
  name: string,
  detail: string,
  statusRaw: string,
  targetId: string
): number {
  let score = 0;
  if (statusRaw === targetId) score += 50;
  if (key === name) score += 25;
  if (detail) score += 10;

  // Prefer canonical generic names (ATK Boosted, DEF Boosted, Bonus DMG, Hyped 1) over variants like (Proud), (Wilnas), (Chest)
  if (!key.includes('(') && !name.includes('(')) {
    score += 30;
  } else if (STACKABLE_CORE_RX.test(key) || STACKABLE_CORE_RX.test(name)) {
    score += 26;
  } else if (GENERIC_PARENTHETICAL_RX.test(key) || GENERIC_PARENTHETICAL_RX.test(name)) {
    score += 12;
  } else {
    score -= 25;
  }

  // Prefer standard GBF buff phrasing over niche character-specific named buffs that happen to share base icon IDs
  if (/^(?:ATK|DEF|Double Attack|Triple Attack|C\.A\.|Skill|Debuff|DMG|Dark|Light|Fire|Water|Earth|Wind|Bonus DMG$|Bonus Light DMG|Hyped|Strength|Strong Armed|Armored|Asleep|Skill Sealed|Ulfhedinn)/i.test(name)) {
    score += 24;
  }
  if (/^Save Up$/i.test(name)) score -= 20;
  if (/destruction/i.test(name)) score -= 10;
  score -= Math.min(20, Math.floor(name.length / 4));
  return score;
}

/**
 * Removes redundant trailing stack numbers from wiki names for stacked `_N` status IDs (e.g. `Wings of Promise 12` -> `Wings of Promise`),
 * while preserving level digits on 5-digit per-level IDs (Hyped 4, Adorbs 3, Fantasy Festival 2) and local turn codes (Repel 3).
 */
export function cleanWikiStatusDisplayName(wikiName: string, sampleStatus: string): string {
  const name = String(wikiName || '').trim();
  const norm = normalizeWikiId(sampleStatus);
  if (!name || !norm || norm.stack === null || norm.stack > 12) return name;
  // Never strip suffix numbers from `_13`/`_15`/`_21`/`_1005` or known duration-suffix base IDs (Repel 3, TA Boosted 5, etc.)
  if (['1045', '1442', '1443', '1931', '6107', '6628', '6711'].includes(norm.baseId)) {
    return name;
  }
  const trailingRx = new RegExp(`\\s+${norm.stack}$`);
  return name.replace(trailingRx, '').trim() || name;
}

/**
 * Parses MediaWiki's Module:StatusList Lua table from gbf.wiki into exact and base status ID lookup maps.
 */
export function parseGbfWikiStatusListLua(luaSource: string): GbfWikiStatusIndex {
  const sections: Array<{ name: 'buffs' | 'debuffs'; start: number; end: number }> = [];
  const headerMatches = [...luaSource.matchAll(/^local\s+(buffs|debuffs|effects|aliases)\s*=\s*\{/gm)];
  for (let i = 0; i < headerMatches.length; i++) {
    const secName = headerMatches[i][1];
    if (secName !== 'buffs' && secName !== 'debuffs') continue;
    sections.push({
      name: secName,
      start: headerMatches[i].index!,
      end: i + 1 < headerMatches.length ? headerMatches[i + 1].index! : luaSource.length,
    });
  }

  const byKey = new Map<
    string,
    { key: string; kind: WikiStatusKind; name: string; detail: string; status: string; link: string }
  >();

  for (const sec of sections) {
    const kind: WikiStatusKind = sec.name === 'debuffs' ? 'debuff' : 'buff';
    const chunk = luaSource.slice(sec.start, sec.end);
    const entryRx = /^\t\['((?:\\.|[^'\\])*)'\]\s*=\s*\{([\s\S]*?)^\t\},?/gm;
    for (const em of chunk.matchAll(entryRx)) {
      const key = unescapeLuaString(em[1]);
      const body = em[2];
      const status = extractLuaField(body, 'status');
      const name = extractLuaField(body, 'name') || key;
      const detail = extractLuaField(body, 'detail') || extractLuaField(body, 'wiki_detail');
      const link = extractLuaField(body, 'link');
      byKey.set(`${kind}::${key}`, { key, kind, name, detail, status, link });
    }
  }

  const exact: Record<string, GbfWikiStatusRecord> = {};
  const exactScore = new Map<string, number>();
  const base: Record<string, GbfWikiStatusRecord> = {};
  const baseScore = new Map<string, number>();
  let totalParsed = 0;

  for (const rec of byKey.values()) {
    if (!rec.status) continue;
    let name = rec.name;
    let detail = rec.detail;
    let curLink = rec.link;
    let depth = 0;
    while (curLink && (!detail || !name) && depth < 5) {
      const parent =
        byKey.get(`${rec.kind}::${curLink}`) ||
        byKey.get(`buff::${curLink}`) ||
        byKey.get(`debuff::${curLink}`);
      if (!parent) break;
      if (!detail && parent.detail) detail = parent.detail;
      if (!name && parent.name) name = parent.name;
      curLink = parent.link;
      depth++;
    }

    const cleanStatus = rec.status.trim();
    const m = cleanStatus.match(/^(\d+)(?:_(\d+))?/);
    if (!m) continue;
    totalParsed++;
    const baseId = m[1];
    const normStatus = m[2] !== undefined ? `${m[1]}_${m[2]}` : m[1];

    // Fix known gbf.wiki typo on 1378 (DEF Boosted Stackable has detail 'DEF is lowered while active')
    if (baseId === '1378' && rec.kind === 'buff' && /DEF is lowered while active/i.test(detail)) {
      detail = detail.replace(/DEF is lowered while active/i, 'DEF is boosted');
    }

    const record: GbfWikiStatusRecord = {
      kind: rec.kind,
      name,
      detail,
      status: normStatus,
    };

    const exactKey = `${rec.kind}::${normStatus}`;
    const eScore = scoreWikiCandidate(rec.key, name, detail, cleanStatus, normStatus);
    if (!exact[exactKey] || eScore > (exactScore.get(exactKey) ?? -9999)) {
      exact[exactKey] = record;
      exactScore.set(exactKey, eScore);
    }

    const baseKey = `${rec.kind}::${baseId}`;
    const bScore = scoreWikiCandidate(rec.key, name, detail, cleanStatus, baseId);
    if (!base[baseKey] || bScore > (baseScore.get(baseKey) ?? -9999)) {
      base[baseKey] = record;
      baseScore.set(baseKey, bScore);
    }
  }

  return {
    version: 1,
    updatedAt: Date.now(),
    totalParsed,
    exact,
    base,
  };
}

/**
 * Resolves a status ID against a parsed gbf.wiki index, preferring matching kind and exact stack suffixes.
 */
export function lookupGbfWikiStatus(
  index: GbfWikiStatusIndex | null,
  statusId: string,
  kind: WikiStatusKind
): GbfWikiStatusRecord | null {
  if (!index) return null;
  const norm = normalizeWikiId(statusId);
  if (!norm) return null;
  const otherKind: WikiStatusKind = kind === 'buff' ? 'debuff' : 'buff';

  return (
    index.exact[`${kind}::${norm.fullStatus}`] ||
    index.exact[`${kind}::${norm.baseId}`] ||
    index.base[`${kind}::${norm.baseId}`] ||
    index.exact[`${otherKind}::${norm.fullStatus}`] ||
    index.exact[`${otherKind}::${norm.baseId}`] ||
    index.base[`${otherKind}::${norm.baseId}`] ||
    null
  );
}

/**
 * Infers operational bot behavior tags from verified status IDs or gbf.wiki names/descriptions.
 */
export function inferEffectTagFromWiki(name: string, detail: string, baseId: string): WikiEffectTag {
  if (baseId === '7742' || baseId === '7743') return 'wing_stack';
  if (baseId === '6483') return 'skill_requirement';
  const combined = `${name || ''} ${detail || ''}`;
  if (
    baseId === '3097' ||
    baseId === '1111' ||
    /\bskill\s*seal|can['’]?t\s+use\s+skills|ulfhedinn/i.test(combined)
  ) {
    return 'skill_seal';
  }
  if (
    baseId === '1012' ||
    /\bzombified|\bundead\b|\bstrong\s+armed\b|healing\s+effects\s+deal\s+dmg|can['’]?t\s+be\s+healed|hp\s+can['’]?t\s+be\s+restored/i.test(
      combined
    )
  ) {
    return 'anti_heal';
  }
  return 'normal';
}

export class GbfWikiStatusService {
  private static indexCache = new Map<string, GbfWikiStatusIndex>();

  public static invalidateCache(filePath?: string): void {
    if (filePath) {
      this.indexCache.delete(filePath);
    } else {
      this.indexCache.clear();
    }
  }

  /** Loads cached local gbf.wiki index from disk without any network access. */
  public static loadIndex(filePath = DEFAULT_GBF_WIKI_INDEX_PATH): GbfWikiStatusIndex | null {
    const cached = this.indexCache.get(filePath);
    if (cached) return cached;
    try {
      if (!fs.existsSync(filePath)) return null;
      const parsed = JSON.parse(fs.readFileSync(filePath, 'utf-8'));
      if (parsed && typeof parsed === 'object' && parsed.exact && parsed.base) {
        this.indexCache.set(filePath, parsed as GbfWikiStatusIndex);
        return parsed as GbfWikiStatusIndex;
      }
    } catch {}
    return null;
  }

  /** Downloads Module:StatusList from gbf.wiki MediaWiki API, parses it, and persists the local index. */
  public static async syncFromWiki(filePath = DEFAULT_GBF_WIKI_INDEX_PATH): Promise<GbfWikiStatusIndex> {
    const res = await fetch(GBF_WIKI_STATUS_LIST_API, {
      headers: { 'User-Agent': 'GBF-Status-Catalog-Sync/1.0' },
    });
    if (!res.ok) {
      throw new Error(`HTTP ${res.status} saat mengambil Module:StatusList dari gbf.wiki`);
    }
    const payload = (await res.json()) as any;
    const pages = payload?.query?.pages || {};
    const firstPage: any = Object.values(pages)[0];
    const lua: string = firstPage?.revisions?.[0]?.slots?.main?.['*'] || '';
    if (!lua || lua.length < 1000) {
      throw new Error('Konten Lua Module:StatusList kosong atau tidak valid.');
    }

    const index = parseGbfWikiStatusListLua(lua);
    try {
      const dir = path.dirname(filePath);
      if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
      const tmp = `${filePath}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(index), 'utf-8');
      fs.renameSync(tmp, filePath);
    } catch {}
    this.indexCache.set(filePath, index);
    return index;
  }
}
