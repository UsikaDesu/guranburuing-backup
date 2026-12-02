// src/engines/universal/status-catalog.service.ts
// [Fixed] Bagian ini mengatur kamus status buff/debuff otomatis: pengumpulan status ID dari payload battle,
// cache ikon lokal, pengurutan numerik ID, pelestarian anotasi user, dan lookup gbf.wiki offline.
// Verifikasi: tests/unit/status-catalog.test.ts
import fs from 'fs';
import path from 'path';
import {
  GbfWikiStatusService,
  GbfWikiStatusIndex,
  lookupGbfWikiStatus,
  inferEffectTagFromWiki,
  cleanWikiStatusDisplayName,
} from './gbf-wiki-status.service.js';

export type StatusKind = 'buff' | 'debuff';
export type StatusOwner = 'player' | 'boss' | 'both';
export type StatusEffectTag =
  | 'normal'
  | 'skill_seal'
  | 'anti_heal'
  | 'wing_stack'
  | 'skill_requirement'
  | 'boss_dispel_priority';

export interface StatusCatalogEntry {
  baseId: string;
  sampleStatus: string;
  kind: StatusKind;
  owner: StatusOwner;
  known: boolean;
  name: string;
  description: string;
  effectTag: StatusEffectTag;
  maxObservedStack: number | null;
  observedVariants?: string[];
  firstSeenAt: number;
  lastSeenAt: number;
  seenCount: number;
  contexts: string[];
  source: 'builtin' | 'gbf_detail' | 'wiki' | 'user' | 'auto';
}

export interface StatusCatalogStore {
  version: number;
  updatedAt: number;
  entries: Record<string, StatusCatalogEntry>;
}

export const DEFAULT_STATUS_CATALOG_PATH = path.resolve(process.cwd(), 'data', 'status-catalog.json');
export const DEFAULT_STATUS_ICON_DIR = path.resolve(process.cwd(), 'data', 'status-icons');
const MAX_PLAUSIBLE_STACK = 12;

interface BuiltinSeed {
  kind: StatusKind;
  owner: StatusOwner;
  name: string;
  description: string;
  effectTag: StatusEffectTag;
  sampleStatus?: string;
}

export const BUILTIN_KNOWN_STATUSES: Record<string, BuiltinSeed> = {
  '7743': {
    kind: 'buff',
    owner: 'player',
    name: 'Wings of Promise',
    description: 'Boost to MC ATK and DEF based on White Wing stacks (Max: 12). Butuh 12 stack untuk pemanggilan pertama Triple Zero.',
    effectTag: 'wing_stack',
    sampleStatus: '7743_12',
  },
  '7742': {
    kind: 'buff',
    owner: 'player',
    name: 'Wings of Apocalypse',
    description: 'Boost to MC ATK and DEF based on Black Wing stacks (Max: 12 / langsung 12 setelah panggilan pertama Triple Zero).',
    effectTag: 'wing_stack',
    sampleStatus: '7742_12',
  },
  '7758': {
    kind: 'buff',
    owner: 'player',
    name: 'Paradise Lost: Cancel Omen',
    description: 'Triple Zero call Paradise Lost effect is boosted (1 time / dapat membatalkan Omen).',
    effectTag: 'normal',
    sampleStatus: '7758',
  },
  '6483': {
    kind: 'buff',
    owner: 'player',
    name: 'Battleheart',
    description: 'Gains effects in order based on lvl (Max: 5). Dibutuhkan lvl 5 untuk Unlimited Boost.',
    effectTag: 'skill_requirement',
    sampleStatus: '6483_5',
  },
  '3097': {
    kind: 'buff',
    owner: 'player',
    name: 'Ulfhedinn',
    description: "ATK and DEF are boosted / Deal triple attacks / Bonus Elemental DMG / Debuff resistance is sharply boosted / Can't use skills.",
    effectTag: 'skill_seal',
    sampleStatus: '3097',
  },
  '1012': {
    kind: 'debuff',
    owner: 'player',
    name: 'Strong Armed',
    description: "HP cannot be restored by healing or potion effects (can't heal).",
    effectTag: 'anti_heal',
    sampleStatus: '1012_1',
  },
  '1263': {
    kind: 'debuff',
    owner: 'player',
    name: 'Asleep',
    description: "Can't attack and takes big DMG (Ends upon taking DMG).",
    effectTag: 'normal',
  },
  '1111': {
    kind: 'debuff',
    owner: 'player',
    name: 'Skill Sealed',
    description: "Can't use skills while in effect.",
    effectTag: 'skill_seal',
  },
  '1001': {
    kind: 'buff',
    owner: 'both',
    name: 'ATK Boosted',
    description: 'ATK is boosted.',
    effectTag: 'normal',
  },
  '1003': {
    kind: 'buff',
    owner: 'both',
    name: 'Debuff Resistance Boosted',
    description: 'Debuff resistance is boosted.',
    effectTag: 'normal',
  },
  '1019': {
    kind: 'buff',
    owner: 'player',
    name: 'DEF Boosted',
    description: 'DEF is boosted.',
    effectTag: 'boss_dispel_priority',
  },
  '1044': {
    kind: 'buff',
    owner: 'player',
    name: 'Triple Attack Rate Boosted',
    description: 'Triple attack rate is boosted.',
    effectTag: 'normal',
  },
  '1053': {
    kind: 'buff',
    owner: 'both',
    name: 'C.A. DMG Boosted',
    description: 'Charge attack DMG is boosted.',
    effectTag: 'normal',
  },
  '1162': {
    kind: 'buff',
    owner: 'player',
    name: 'Impaling',
    description: "Ignores a percentage of foes' DEF.",
    effectTag: 'normal',
  },
  '1469': {
    kind: 'buff',
    owner: 'player',
    name: 'DMG Cap Boosted',
    description: 'Maximum amount of DMG that can be dealt per hit is boosted.',
    effectTag: 'normal',
  },
};

export function normalizeStatusId(raw: unknown): { baseId: string; fullStatus: string; stack: number | null } | null {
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

/** Sorts observed GBF status variants ascending (base first, then _1, _2, ..., _12). */
export function sortStatusVariants(variants: Iterable<string>): string[] {
  const unique = new Set<string>();
  for (const raw of variants) {
    const norm = normalizeStatusId(raw);
    if (norm) unique.add(norm.fullStatus);
  }
  return Array.from(unique).sort((a, b) => {
    const na = normalizeStatusId(a);
    const nb = normalizeStatusId(b);
    if (!na || !nb) return a.localeCompare(b);
    if (na.baseId !== nb.baseId) return Number(na.baseId) - Number(nb.baseId);
    const sa = na.stack ?? -1;
    const sb = nb.stack ?? -1;
    return sa - sb;
  });
}

/** Collects all already-cached PNG status variants grouped by baseId. */
export function collectCachedVariantsByBaseId(iconDir = DEFAULT_STATUS_ICON_DIR): Map<string, string[]> {
  const grouped = new Map<string, string[]>();
  try {
    if (!fs.existsSync(iconDir)) return grouped;
    const files = fs.readdirSync(iconDir);
    for (const file of files) {
      const m = file.match(/^status_(\d+(?:_\d+)?)\.png$/);
      if (!m) continue;
      const norm = normalizeStatusId(m[1]);
      if (!norm) continue;
      let arr = grouped.get(norm.baseId);
      if (!arr) {
        arr = [];
        grouped.set(norm.baseId, arr);
      }
      arr.push(norm.fullStatus);
    }
    for (const [baseId, list] of grouped.entries()) {
      grouped.set(baseId, sortStatusVariants(list));
    }
  } catch {}
  return grouped;
}

export function buildGbfStatusIconUrl(statusId: string, root: 'assets_en' | 'assets' = 'assets_en'): string {
  const clean = String(statusId || '').replace(/[^0-9_]/g, '');
  return `https://prd-game-a-granbluefantasy.akamaized.net/${root}/img/sp/ui/icon/status/x64/status_${clean}.png`;
}

/** Builds ordered GBF status icon candidate IDs for stacked buffs/debuffs (exact -> base -> _1). */
export function buildGbfStatusIconCandidateIds(statusId: string): string[] {
  const norm = normalizeStatusId(statusId);
  if (!norm) return [];
  return Array.from(new Set([norm.fullStatus, norm.baseId, `${norm.baseId}_1`]));
}

/** Builds ordered fallback CDN URLs (assets_en then assets) for a GBF status ID. */
export function buildGbfStatusIconFallbackUrls(statusId: string): Array<{ id: string; url: string }> {
  const candidateIds = buildGbfStatusIconCandidateIds(statusId);
  const out: Array<{ id: string; url: string }> = [];
  for (const id of candidateIds) {
    out.push({ id, url: buildGbfStatusIconUrl(id, 'assets_en') });
    out.push({ id, url: buildGbfStatusIconUrl(id, 'assets') });
  }
  return out;
}

function toArray(val: unknown): any[] {
  if (!val) return [];
  if (Array.isArray(val)) return val;
  if (typeof val === 'object') return Object.values(val as Record<string, unknown>);
  return [];
}

function mergeOwner(cur: StatusOwner, incoming: StatusOwner): StatusOwner {
  if (cur === incoming || cur === 'both') return cur;
  return 'both';
}

const NON_ENEMY_CONTEXT_RX =
  /^(?:live\s+scan(?:\s*\(|$)|rekaman\s+rotasi(?:\s*\(|$)|gw\s+nm\d+|event[\s_-])|\b(?:smart\s+full\s+auto|full\s+auto|meat\s*farm|otk\s*burst|rekaman\s+rotasi|live\s+scan)\b|\s\+{1,2}$/i;

let blockedContextCache: { loadedAt: number; names: Set<string>; accountNames: string[] } | null = null;

function getBlockedNonEnemyContextNames(): { names: Set<string>; accountNames: string[] } {
  const now = Date.now();
  if (blockedContextCache && now - blockedContextCache.loadedAt < 30_000) {
    return blockedContextCache;
  }
  const names = new Set<string>();
  const accountNames: string[] = [];

  try {
    const accPath = path.resolve(process.cwd(), 'accounts.config.json');
    if (fs.existsSync(accPath)) {
      const parsed = JSON.parse(fs.readFileSync(accPath, 'utf-8'));
      const accs = Array.isArray(parsed) ? parsed : (Array.isArray(parsed?.accounts) ? parsed.accounts : []);
      for (const acc of accs) {
        const nm = String(acc?.name || '').trim();
        const id = String(acc?.id || '').trim();
        if (nm) {
          names.add(nm.toLowerCase());
          accountNames.push(nm.toLowerCase());
        }
        if (id) {
          names.add(id.toLowerCase());
        }
      }
    }
  } catch {}

  try {
    const tmplDir = path.resolve(process.cwd(), 'templates');
    if (fs.existsSync(tmplDir)) {
      for (const file of fs.readdirSync(tmplDir)) {
        if (!file.endsWith('.json')) continue;
        try {
          const parsed = JSON.parse(fs.readFileSync(path.join(tmplDir, file), 'utf-8'));
          const nm = String(parsed?.name || '').trim();
          if (nm) names.add(nm.toLowerCase());
        } catch {}
      }
    }
  } catch {}

  blockedContextCache = { loadedAt: now, names, accountNames };
  return blockedContextCache;
}

/** Sanitizes a status context label so only enemy/boss names are kept (never template or account names). */
export function sanitizeStatusEnemyContext(raw: unknown, checkLocalConfigs = false): string {
  const clean = String(raw ?? '').trim();
  if (!clean) return '';
  if (NON_ENEMY_CONTEXT_RX.test(clean)) return '';
  if (checkLocalConfigs) {
    const lower = clean.toLowerCase();
    const blocked = getBlockedNonEnemyContextNames();
    if (blocked.names.has(lower)) return '';
    for (const accName of blocked.accountNames) {
      if (accName.length >= 2 && lower.includes(`(${accName})`)) return '';
    }
  }
  return clean;
}

interface CacheBucket {
  loadedAt: number;
  store: StatusCatalogStore;
}

export class StatusCatalogService {
  private static cacheByPath = new Map<string, CacheBucket>();
  private static readonly CACHE_TTL_MS = 3000;
  private static readonly ICON_NEGATIVE_TTL_MS = 10 * 60 * 1000;
  private static iconInFlight = new Map<string, Promise<{ filePath: string; buffer: Buffer } | null>>();
  private static iconNegativeUntil = new Map<string, number>();

  /** Finds an already cached local PNG icon for a status ID or its stacked fallback variant. */
  public static findCachedIconPath(statusId: string, iconDir = DEFAULT_STATUS_ICON_DIR): string | null {
    const candidateIds = buildGbfStatusIconCandidateIds(statusId);
    for (const candidateId of candidateIds) {
      const localPath = path.join(iconDir, `status_${candidateId}.png`);
      try {
        if (fs.existsSync(localPath)) {
          const stat = fs.statSync(localPath);
          if (stat.size > 0) return localPath;
        }
      } catch {}
    }
    return null;
  }

  /** Resolves a status icon from permanent local disk cache or downloads and saves it permanently. */
  public static async ensureStatusIconCached(
    statusId: string,
    iconDir = DEFAULT_STATUS_ICON_DIR
  ): Promise<{ filePath: string; buffer: Buffer } | null> {
    const norm = normalizeStatusId(statusId);
    if (!norm) return null;

    // 1. Always prefer the exact variant file on disk (e.g., 7743_4 -> status_7743_4.png)
    const exactLocalPath = path.join(iconDir, `status_${norm.fullStatus}.png`);
    try {
      if (fs.existsSync(exactLocalPath)) {
        const stat = fs.statSync(exactLocalPath);
        if (stat.size > 0) {
          const buf = fs.readFileSync(exactLocalPath);
          if (buf.length > 0) return { filePath: exactLocalPath, buffer: buf };
        }
      }
    } catch {}

    // Offline / isolated temp iconDir (used in unit tests): check fallback variants on local disk before any network fetch
    if (iconDir !== DEFAULT_STATUS_ICON_DIR) {
      const localFallback = this.findCachedIconPath(norm.fullStatus, iconDir);
      if (localFallback) {
        try {
          const buf = fs.readFileSync(localFallback);
          if (buf.length > 0) return { filePath: localFallback, buffer: buf };
        } catch {}
      }
    }

    const negKey = `${iconDir}::${norm.fullStatus}`;
    const negUntil = this.iconNegativeUntil.get(negKey) || 0;
    if (negUntil > Date.now()) {
      const cachedFallback = this.findCachedIconPath(norm.fullStatus, iconDir);
      if (cachedFallback) {
        try {
          const buf = fs.readFileSync(cachedFallback);
          if (buf.length > 0) return { filePath: cachedFallback, buffer: buf };
        } catch {}
      }
      return null;
    }

    const existingPromise = this.iconInFlight.get(negKey);
    if (existingPromise) return existingPromise;

    const work = (async () => {
      try {
        if (!fs.existsSync(iconDir)) {
          fs.mkdirSync(iconDir, { recursive: true });
        }
      } catch {}

      const urls = buildGbfStatusIconFallbackUrls(norm.fullStatus);
      for (const candidate of urls) {
        // For default dir fallback candidates (when exact variant returned 404), check local cache before CDN
        if (candidate.id !== norm.fullStatus) {
          const candidateLocal = path.join(iconDir, `status_${candidate.id}.png`);
          try {
            if (fs.existsSync(candidateLocal)) {
              const stat = fs.statSync(candidateLocal);
              if (stat.size > 0) {
                const buf = fs.readFileSync(candidateLocal);
                if (buf.length > 0) return { filePath: candidateLocal, buffer: buf };
              }
            }
          } catch {}
        }

        try {
          const res = await fetch(candidate.url);
          if (!res.ok) continue;
          const buf = Buffer.from(await res.arrayBuffer());
          if (buf.length === 0) continue;
          const localPath = path.join(iconDir, `status_${candidate.id}.png`);
          try {
            fs.writeFileSync(localPath, buf);
          } catch {}
          this.iconNegativeUntil.delete(negKey);
          return { filePath: localPath, buffer: buf };
        } catch {}
      }

      this.iconNegativeUntil.set(negKey, Date.now() + this.ICON_NEGATIVE_TTL_MS);
      return null;
    })();

    this.iconInFlight.set(negKey, work);
    try {
      return await work;
    } finally {
      this.iconInFlight.delete(negKey);
    }
  }

  /** Eagerly caches exact status icons on disk in the background with bounded concurrency. */
  public static prefetchIcons(statusIds: string[], iconDir = DEFAULT_STATUS_ICON_DIR): void {
    const queue = Array.from(
      new Set(
        statusIds
          .map(id => normalizeStatusId(id)?.fullStatus || '')
          .filter(id => {
            if (!id) return false;
            const exactPath = path.join(iconDir, `status_${id}.png`);
            try {
              return !(fs.existsSync(exactPath) && fs.statSync(exactPath).size > 0);
            } catch {
              return true;
            }
          })
      )
    );
    if (queue.length === 0) return;

    void (async () => {
      const workers = Math.min(3, queue.length);
      await Promise.all(
        Array.from({ length: workers }, async () => {
          while (queue.length > 0) {
            const nextId = queue.shift();
            if (!nextId) break;
            await this.ensureStatusIconCached(nextId, iconDir).catch(() => null);
          }
        })
      );
    })();
  }

  public static invalidateCache(filePath?: string): void {
    if (filePath) {
      this.cacheByPath.delete(filePath);
    } else {
      this.cacheByPath.clear();
    }
  }

  // Bagian ini mengatur pemuatan store kamus status, pengayaan dari gbf.wiki offline, dan pencatatan status ID baru.
  public static loadStore(filePath = DEFAULT_STATUS_CATALOG_PATH): StatusCatalogStore {
    const now = Date.now();
    const cached = this.cacheByPath.get(filePath);
    if (cached && now - cached.loadedAt < this.CACHE_TTL_MS) {
      return cached.store;
    }

    let store: StatusCatalogStore = { version: 1, updatedAt: now, entries: {} };
    try {
      if (fs.existsSync(filePath)) {
        const parsed = JSON.parse(fs.readFileSync(filePath, 'utf-8'));
        if (parsed && typeof parsed === 'object' && parsed.entries && typeof parsed.entries === 'object') {
          store = {
            version: Number(parsed.version || 1),
            updatedAt: Number(parsed.updatedAt || now),
            entries: { ...parsed.entries },
          };
        }
      }
    } catch {}

    // Seed or sync built-in known statuses without ever touching user or live-observed entries
    let storeChanged = false;
    const isDefaultStore = filePath === DEFAULT_STATUS_CATALOG_PATH;
    for (const [baseId, entry] of Object.entries(store.entries)) {
      if (entry && entry.source === 'builtin' && (entry.seenCount || 0) === 0 && !BUILTIN_KNOWN_STATUSES[baseId]) {
        delete store.entries[baseId];
        storeChanged = true;
        continue;
      }
      if (entry && Array.isArray(entry.contexts) && entry.contexts.length > 0) {
        const cleanedContexts = Array.from(
          new Set(
            entry.contexts
              .map(c => sanitizeStatusEnemyContext(c, isDefaultStore))
              .filter(Boolean)
          )
        );
        if (
          cleanedContexts.length !== entry.contexts.length ||
          cleanedContexts.some((c, idx) => c !== entry.contexts[idx])
        ) {
          entry.contexts = cleanedContexts;
          storeChanged = true;
        }
      }
    }

    for (const [baseId, seed] of Object.entries(BUILTIN_KNOWN_STATUSES)) {
      const existing = store.entries[baseId];
      if (!existing) {
        store.entries[baseId] = {
          baseId,
          sampleStatus: seed.sampleStatus || baseId,
          kind: seed.kind,
          owner: seed.owner,
          known: true,
          name: seed.name,
          description: seed.description,
          effectTag: seed.effectTag,
          maxObservedStack: seed.sampleStatus?.includes('_') ? Number(seed.sampleStatus.split('_')[1]) : null,
          firstSeenAt: now,
          lastSeenAt: 0,
          seenCount: 0,
          contexts: [],
          source: 'builtin',
        };
        storeChanged = true;
      } else if (existing.source === 'builtin' && (existing.seenCount || 0) === 0) {
        const expectedSample = seed.sampleStatus || baseId;
        const expectedMaxStack = seed.sampleStatus?.includes('_') ? Number(seed.sampleStatus.split('_')[1]) : null;
        if (
          existing.sampleStatus !== expectedSample ||
          existing.name !== seed.name ||
          existing.description !== seed.description ||
          existing.effectTag !== seed.effectTag ||
          existing.kind !== seed.kind ||
          existing.owner !== seed.owner ||
          existing.maxObservedStack !== expectedMaxStack
        ) {
          existing.sampleStatus = expectedSample;
          existing.name = seed.name;
          existing.description = seed.description;
          existing.effectTag = seed.effectTag;
          existing.kind = seed.kind;
          existing.owner = seed.owner;
          existing.maxObservedStack = expectedMaxStack;
          storeChanged = true;
        }
      }
    }

    if (storeChanged && fs.existsSync(filePath)) {
      this.saveStore(store, filePath);
    } else {
      this.cacheByPath.set(filePath, { loadedAt: now, store });
    }
    return store;
  }

  private static saveStore(store: StatusCatalogStore, filePath = DEFAULT_STATUS_CATALOG_PATH): void {
    try {
      const dir = path.dirname(filePath);
      if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
      store.updatedAt = Date.now();
      const tmp = `${filePath}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(store, null, 2), 'utf-8');
      fs.renameSync(tmp, filePath);
      this.cacheByPath.set(filePath, { loadedAt: Date.now(), store });
    } catch {}
  }

  // Bagian ini mengatur pencatatan status ID buff/debuff dari payload battle tanpa menimpa catatan user.
  public static observeBattlePayload(
    payload: any,
    contextLabel?: string,
    filePath = DEFAULT_STATUS_CATALOG_PATH
  ): { newlyDiscovered: string[]; totalTracked: number } {
    if (!payload || typeof payload !== 'object') {
      const s = this.loadStore(filePath);
      return { newlyDiscovered: [], totalTracked: Object.keys(s.entries).length };
    }

    const store = this.loadStore(filePath);
    const wikiIndex = filePath === DEFAULT_STATUS_CATALOG_PATH ? GbfWikiStatusService.loadIndex() : null;
    const now = Date.now();
    const newlyDiscovered: string[] = [];
    const iconCandidatesToPrefetch = new Set<string>();
    let dirty = false;

    const statusObj = payload.status && typeof payload.status === 'object' ? payload.status : payload;
    const rawBosses = statusObj?.boss?.param || payload?.boss?.param || statusObj?.boss || payload?.boss;
    const bossArr = toArray(rawBosses);
    const primaryBossName = (() => {
      const b = bossArr[0];
      if (!b) return '';
      if (typeof b.name === 'object' && b.name) return String(b.name.en || b.name.ja || '').trim();
      return String(b.name || '').trim();
    })();
    const isDefaultStore = filePath === DEFAULT_STATUS_CATALOG_PATH;
    const fallbackCtx = sanitizeStatusEnemyContext(primaryBossName, false) || sanitizeStatusEnemyContext(contextLabel, isDefaultStore);

    const recordItem = (
      rawStatus: unknown,
      kind: StatusKind,
      owner: StatusOwner,
      optName?: string,
      optDetail?: string,
      optCtx?: string
    ) => {
      const norm = normalizeStatusId(rawStatus);
      if (!norm) return;

      const ctx = String(optCtx || fallbackCtx || '').trim();
      const cleanName = String(optName || '').trim();
      const cleanDetail = String(optDetail || '').trim();
      const existing = store.entries[norm.baseId];

      const plausibleStack = norm.stack !== null && norm.stack <= MAX_PLAUSIBLE_STACK ? norm.stack : null;

      if (!existing) {
        const hasDetail = Boolean(cleanName || cleanDetail);
        const wikiHit = !cleanName ? lookupGbfWikiStatus(wikiIndex, norm.fullStatus, kind) : null;
        const resolvedName =
          cleanName || (wikiHit ? cleanWikiStatusDisplayName(wikiHit.name, norm.fullStatus) : '');
        const resolvedDesc = cleanDetail || wikiHit?.detail || '';
        const resolvedTag = wikiHit ? inferEffectTagFromWiki(resolvedName, resolvedDesc, norm.baseId) : 'normal';
        store.entries[norm.baseId] = {
          baseId: norm.baseId,
          sampleStatus: norm.fullStatus,
          kind,
          owner,
          known: Boolean(resolvedName),
          name: resolvedName,
          description: resolvedDesc,
          effectTag: resolvedTag,
          maxObservedStack: plausibleStack,
          observedVariants: [norm.fullStatus],
          firstSeenAt: now,
          lastSeenAt: now,
          seenCount: 1,
          contexts: ctx ? [ctx] : [],
          source: hasDetail ? 'gbf_detail' : (wikiHit ? 'wiki' : 'auto'),
        };
        newlyDiscovered.push(norm.fullStatus);
        iconCandidatesToPrefetch.add(norm.fullStatus);
        dirty = true;
        return;
      }

      // Record every newly observed stack variant (e.g., 7743_2, 7743_4, ..., 7743_12)
      const prevVariants = Array.isArray(existing.observedVariants) ? existing.observedVariants : [];
      if (!prevVariants.includes(norm.fullStatus)) {
        const nextVariants = sortStatusVariants([...prevVariants, existing.sampleStatus || norm.baseId, norm.fullStatus]).slice(0, 24);
        existing.observedVariants = nextVariants;
        iconCandidatesToPrefetch.add(norm.fullStatus);
        dirty = true;
      } else if (!existing.observedVariants) {
        existing.observedVariants = sortStatusVariants([existing.sampleStatus || norm.baseId, norm.fullStatus]);
        dirty = true;
      }

      // Track activity without clobbering user annotations
      if (now - (existing.lastSeenAt || 0) >= 1000) {
        existing.seenCount = (existing.seenCount || 0) + 1;
        existing.lastSeenAt = now;
        dirty = true;
      }

      const nextOwner = mergeOwner(existing.owner, owner);
      if (nextOwner !== existing.owner) {
        existing.owner = nextOwner;
        dirty = true;
      }

      if (plausibleStack !== null && (existing.maxObservedStack === null || plausibleStack > existing.maxObservedStack)) {
        existing.maxObservedStack = plausibleStack;
        existing.sampleStatus = norm.fullStatus;
        iconCandidatesToPrefetch.add(norm.fullStatus);
        dirty = true;
      } else if (!existing.sampleStatus) {
        existing.sampleStatus = norm.fullStatus;
        iconCandidatesToPrefetch.add(norm.fullStatus);
        dirty = true;
      }

      if (ctx && !existing.contexts.includes(ctx) && existing.contexts.length < 6) {
        existing.contexts.push(ctx);
        dirty = true;
      }

      if (existing.source !== 'user') {
        if (!existing.name && cleanName) {
          existing.name = cleanName;
          existing.known = true;
          existing.source = 'gbf_detail';
          dirty = true;
        }
        if (!existing.description && cleanDetail) {
          existing.description = cleanDetail;
          if (existing.source === 'auto') existing.source = 'gbf_detail';
          dirty = true;
        }
      }
    };

    // 1. Frontline / Player condition buffs & debuffs
    const players = toArray(statusObj?.player?.param || payload?.player?.param);
    for (const p of players) {
      if (!p) continue;
      for (const b of toArray(p?.condition?.buff)) {
        if (b && typeof b === 'object') {
          recordItem((b as any).status, 'buff', 'player', (b as any).name, (b as any).detail || (b as any).comment);
        } else if (typeof b === 'string') {
          recordItem(b, 'buff', 'player');
        }
      }
      for (const d of toArray(p?.condition?.debuff)) {
        if (d && typeof d === 'object') {
          recordItem((d as any).status, 'debuff', 'player', (d as any).name, (d as any).detail || (d as any).comment);
        } else if (typeof d === 'string') {
          recordItem(d, 'debuff', 'player');
        }
      }
    }

    // 2. Boss condition buffs & debuffs
    for (const bNode of bossArr) {
      if (!bNode) continue;
      const bName = (typeof bNode.name === 'object' && bNode.name ? String(bNode.name.en || bNode.name.ja || '') : String(bNode.name || '')).trim();
      const ctx = bName || fallbackCtx;
      for (const b of toArray(bNode?.condition?.buff)) {
        if (b && typeof b === 'object') {
          recordItem((b as any).status, 'buff', 'boss', (b as any).name, (b as any).detail || (b as any).comment, ctx);
        } else if (typeof b === 'string') {
          recordItem(b, 'buff', 'boss', undefined, undefined, ctx);
        }
      }
      for (const d of toArray(bNode?.condition?.debuff)) {
        if (d && typeof d === 'object') {
          recordItem((d as any).status, 'debuff', 'boss', (d as any).name, (d as any).detail || (d as any).comment, ctx);
        } else if (typeof d === 'string') {
          recordItem(d, 'debuff', 'boss', undefined, undefined, ctx);
        }
      }
    }

    // 3. Ability detail buff/debuff metadata from pJsnData.ability (context records enemy/boss only)
    const abilityMap = payload?.ability;
    if (abilityMap && typeof abilityMap === 'object') {
      for (const charEntry of toArray(abilityMap)) {
        for (const abArr of toArray(charEntry?.list)) {
          const ab = Array.isArray(abArr) ? abArr[0] : abArr;
          const detail = ab?.ability_detail;
          if (!detail || typeof detail !== 'object') continue;
          for (const b of toArray(detail.buff)) {
            if (!b || typeof b !== 'object') continue;
            const desc = [String((b as any).detail || '').trim(), String((b as any).effect || '').trim()]
              .filter(Boolean)
              .join(' | ');
            recordItem((b as any).status, 'buff', 'player', undefined, desc, fallbackCtx);
          }
          for (const d of toArray(detail.debuff)) {
            if (!d || typeof d !== 'object') continue;
            const desc = [String((d as any).detail || '').trim(), String((d as any).effect || '').trim()]
              .filter(Boolean)
              .join(' | ');
            recordItem((d as any).status, 'debuff', 'boss', undefined, desc, fallbackCtx);
          }
        }
      }
    }

    // 4. Scenario condition updates
    if (Array.isArray(payload.scenario)) {
      for (const ev of payload.scenario) {
        if (!ev || typeof ev !== 'object' || String(ev.cmd || '').toLowerCase() !== 'condition') continue;
        const to = String(ev.to || '').toLowerCase();
        const owner: StatusOwner = to === 'boss' || to === 'enemy' ? 'boss' : 'player';
        for (const b of toArray(ev.condition?.buff || ev.buff)) {
          if (b && typeof b === 'object') {
            recordItem((b as any).status, 'buff', owner, (b as any).name, (b as any).detail || (b as any).comment);
          }
        }
        for (const d of toArray(ev.condition?.debuff || ev.debuff)) {
          if (d && typeof d === 'object') {
            recordItem((d as any).status, 'debuff', owner, (d as any).name, (d as any).detail || (d as any).comment);
          }
        }
      }
    }

    if (dirty) {
      this.saveStore(store, filePath);
      if (newlyDiscovered.length > 0) {
        console.log(
          `[StatusCatalog] 🖼️ Menemukan ${newlyDiscovered.length} status ID baru (${newlyDiscovered.slice(0, 6).join(', ')}${newlyDiscovered.length > 6 ? ', ...' : ''}).`
        );
      }
    }

    if (iconCandidatesToPrefetch.size > 0 && filePath === DEFAULT_STATUS_CATALOG_PATH && process.env.NODE_ENV !== 'test') {
      this.prefetchIcons(Array.from(iconCandidatesToPrefetch));
    }

    return {
      newlyDiscovered,
      totalTracked: Object.keys(store.entries).length,
    };
  }

  public static listEntries(
    options?: { filter?: 'all' | 'unknown' | 'known'; kind?: 'all' | 'buff' | 'debuff'; search?: string },
    filePath = DEFAULT_STATUS_CATALOG_PATH
  ): { entries: StatusCatalogEntry[]; counts: { total: number; unknown: number; known: number } } {
    const store = this.loadStore(filePath);
    const cachedVariantsMap = filePath === DEFAULT_STATUS_CATALOG_PATH ? collectCachedVariantsByBaseId(DEFAULT_STATUS_ICON_DIR) : null;

    const all = Object.values(store.entries).map(entry => {
      const cachedVars = cachedVariantsMap?.get(entry.baseId) || [];
      const mergedVariants = sortStatusVariants([
        ...(Array.isArray(entry.observedVariants) ? entry.observedVariants : []),
        ...cachedVars,
        entry.sampleStatus || entry.baseId,
      ]);
      return {
        ...entry,
        observedVariants: mergedVariants,
      };
    });

    const unknownCount = all.filter(e => !e.known).length;
    const knownCount = all.length - unknownCount;

    const filter = options?.filter || 'all';
    const kind = options?.kind || 'all';
    const q = String(options?.search || '').trim().toLowerCase();

    const filtered = all.filter(e => {
      if (filter === 'unknown' && e.known) return false;
      if (filter === 'known' && !e.known) return false;
      if (kind !== 'all' && e.kind !== kind) return false;
      if (q) {
        const hay = `${e.baseId} ${e.sampleStatus} ${e.name} ${e.description} ${e.contexts.join(' ')} ${(e.observedVariants || []).join(' ')}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });

    filtered.sort((a, b) => {
      const numA = Number(a.baseId);
      const numB = Number(b.baseId);
      if (Number.isFinite(numA) && Number.isFinite(numB) && numA !== numB) {
        return numA - numB;
      }
      return a.baseId.localeCompare(b.baseId);
    });

    return {
      entries: filtered,
      counts: {
        total: all.length,
        unknown: unknownCount,
        known: knownCount,
      },
    };
  }

  public static annotateStatus(
    baseIdRaw: string,
    patch: { name?: string; description?: string; effectTag?: StatusEffectTag; kind?: StatusKind },
    filePath = DEFAULT_STATUS_CATALOG_PATH
  ): StatusCatalogEntry | null {
    const norm = normalizeStatusId(baseIdRaw);
    if (!norm) return null;

    const store = this.loadStore(filePath);
    const now = Date.now();
    const existing = store.entries[norm.baseId] || {
      baseId: norm.baseId,
      sampleStatus: norm.fullStatus,
      kind: patch.kind || 'buff',
      owner: 'player',
      known: false,
      name: '',
      description: '',
      effectTag: 'normal',
      maxObservedStack: norm.stack !== null && norm.stack <= MAX_PLAUSIBLE_STACK ? norm.stack : null,
      observedVariants: [norm.fullStatus],
      firstSeenAt: now,
      lastSeenAt: 0,
      seenCount: 0,
      contexts: [],
      source: 'user',
    };

    const nextName = patch.name !== undefined ? String(patch.name).trim() : existing.name;
    const nextDesc = patch.description !== undefined ? String(patch.description).trim() : existing.description;
    const nextTag: StatusEffectTag =
      patch.effectTag && ['normal', 'skill_seal', 'anti_heal', 'wing_stack', 'skill_requirement', 'boss_dispel_priority'].includes(patch.effectTag)
        ? patch.effectTag
        : existing.effectTag;
    const nextKind: StatusKind = patch.kind === 'debuff' || patch.kind === 'buff' ? patch.kind : existing.kind;

    existing.name = nextName;
    existing.description = nextDesc;
    existing.effectTag = nextTag;
    existing.kind = nextKind;
    existing.known = Boolean(nextName || nextTag !== 'normal');
    existing.source = 'user';

    store.entries[norm.baseId] = existing;
    this.saveStore(store, filePath);
    return existing;
  }

  public static deleteEntry(baseIdRaw: string, filePath = DEFAULT_STATUS_CATALOG_PATH): boolean {
    const store = this.loadStore(filePath);
    if (baseIdRaw === 'unknown') {
      let deletedAny = false;
      for (const [k, entry] of Object.entries(store.entries)) {
        if (!entry.known) {
          delete store.entries[k];
          deletedAny = true;
        }
      }
      if (deletedAny) this.saveStore(store, filePath);
      return deletedAny;
    }

    const norm = normalizeStatusId(baseIdRaw);
    if (!norm || !store.entries[norm.baseId]) return false;
    delete store.entries[norm.baseId];
    this.saveStore(store, filePath);
    return true;
  }

  public static getStatusDisplayName(rawStatus: string, filePath = DEFAULT_STATUS_CATALOG_PATH): string {
    const raw = String(rawStatus || '').trim();
    const norm = normalizeStatusId(raw);
    if (!norm) return raw;
    const store = this.loadStore(filePath);
    const entry = store.entries[norm.baseId];
    if (entry && entry.known && entry.name) {
      return norm.stack !== null && norm.stack <= MAX_PLAUSIBLE_STACK ? `${entry.name} (Lv.${norm.stack})` : entry.name;
    }
    return raw;
  }

  /**
   * Enriches catalog entries with official gbf.wiki names/descriptions.
   * By default preserves all user-labeled entries unless `options.overwriteNames` is explicitly enabled.
   */
  public static enrichFromWikiIndex(
    index: GbfWikiStatusIndex,
    filePath = DEFAULT_STATUS_CATALOG_PATH,
    options?: { overwriteNames?: boolean }
  ): { enrichedCount: number; totalTracked: number } {
    const store = this.loadStore(filePath);
    const overwriteNames = options?.overwriteNames === true;
    let enrichedCount = 0;

    for (const entry of Object.values(store.entries)) {
      if (!entry) continue;
      if (entry.source === 'user' && !overwriteNames) continue;

      const hit = lookupGbfWikiStatus(index, entry.sampleStatus || entry.baseId, entry.kind);
      const builtinSeed = BUILTIN_KNOWN_STATUSES[entry.baseId];

      // Core verified seeds override generic Wiki ID collisions (e.g. 1053 C.A. DMG Boosted, 1003 Debuff Res)
      const preferredName = builtinSeed
        ? builtinSeed.name
        : entry.baseId === '1383'
          ? 'Bonus DMG'
          : hit
            ? cleanWikiStatusDisplayName(hit.name, entry.sampleStatus || entry.baseId)
            : '';
      const preferredDesc = hit?.detail || builtinSeed?.description || '';

      let updated = false;
      if (overwriteNames && preferredName && entry.name !== preferredName) {
        entry.name = preferredName;
        entry.known = true;
        updated = true;
      } else if (!entry.name && preferredName) {
        entry.name = preferredName;
        entry.known = true;
        updated = true;
      }

      if (!entry.description && preferredDesc) {
        entry.description = preferredDesc;
        updated = true;
      }

      if (builtinSeed && entry.source === 'builtin' && entry.effectTag !== builtinSeed.effectTag) {
        entry.effectTag = builtinSeed.effectTag;
        updated = true;
      } else if (entry.effectTag === 'normal' && preferredName) {
        const inferredTag = inferEffectTagFromWiki(entry.name || preferredName, entry.description || preferredDesc, entry.baseId);
        if (inferredTag !== 'normal') {
          entry.effectTag = inferredTag;
          updated = true;
        }
      }

      if (updated) {
        if (entry.source === 'auto' || entry.source === 'gbf_detail') {
          entry.source = 'wiki';
        }
        enrichedCount++;
      }
    }

    if (enrichedCount > 0) {
      this.saveStore(store, filePath);
    }

    return {
      enrichedCount,
      totalTracked: Object.keys(store.entries).length,
    };
  }

  public static getStatusIdsByEffectTag(tag: StatusEffectTag, filePath = DEFAULT_STATUS_CATALOG_PATH): Set<string> {
    const store = this.loadStore(filePath);
    const out = new Set<string>();
    for (const entry of Object.values(store.entries)) {
      if (entry.effectTag === tag) {
        out.add(entry.baseId);
      }
    }
    return out;
  }
}
