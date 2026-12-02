// src/engines/universal/raid-sticker-catalog.service.ts
import fs from 'fs';
import path from 'path';

export interface RaidStickerCatalogEntry {
  chatId: string;
  image: string;
  priority: number;
  category: number;
  hasVoice: boolean;
  text: string;
}

export interface RaidStickerCatalogStore {
  version: number;
  updatedAt: number;
  entries: Record<string, RaidStickerCatalogEntry>;
}

export const DEFAULT_STICKER_CATALOG_PATH = path.resolve(process.cwd(), 'data', 'sticker-catalog.json');
export const DEFAULT_STICKER_ICON_DIR = path.resolve(process.cwd(), 'data', 'sticker-icons');

/**
 * Normalizes a sticker image identifier (e.g. `stamp410`, `stamp410.png`, or `410`) into safe `stamp<digits>`.
 */
export function sanitizeStickerImageName(raw: unknown): string | null {
  const s = String(raw ?? '').trim().replace(/\.png$/i, '');
  if (!s || s.includes('..') || s.includes('/') || s.includes('\\')) return null;
  if (/^\d+$/.test(s)) return `stamp${s}`;
  if (/^stamp\d+[a-z0-9_]*$/i.test(s)) return s;
  return null;
}

/** Builds ordered GBF CDN URLs (`assets_en` then `assets`) for a full stamp image name. */
export function buildGbfStickerImageUrls(imageName: string): string[] {
  const safe = sanitizeStickerImageName(imageName);
  if (!safe) return [];
  return [
    `https://prd-game-a-granbluefantasy.akamaized.net/assets_en/img/sp/assets/stamp/full/${safe}.png`,
    `https://prd-game-a-granbluefantasy.akamaized.net/assets/img/sp/assets/stamp/full/${safe}.png`,
  ];
}

/**
 * Extracts normalized sticker catalog entries from GBF's `/rest/multiraid/stamp_list` response payload.
 */
export function parseStampListPayload(payload: any): RaidStickerCatalogEntry[] {
  const rawMap = payload?.stamp && typeof payload.stamp === 'object' ? payload.stamp : payload;
  if (!rawMap || typeof rawMap !== 'object') return [];

  const list = Array.isArray(rawMap) ? rawMap : Object.values(rawMap);
  const out: RaidStickerCatalogEntry[] = [];
  const seen = new Set<string>();

  for (const item of list) {
    if (!item || typeof item !== 'object') continue;
    const chatId = String((item as any).chat_id ?? (item as any).chatid ?? '').trim();
    if (!/^\d+$/.test(chatId) || seen.has(chatId)) continue;
    const image = sanitizeStickerImageName((item as any).image || chatId) || `stamp${chatId}`;
    const priorityRaw = Number((item as any).priority);
    const categoryRaw = Number((item as any).category);
    const voiceArr = (item as any).stamp_voice;
    seen.add(chatId);
    out.push({
      chatId,
      image,
      priority: Number.isFinite(priorityRaw) ? priorityRaw : 999999,
      category: Number.isFinite(categoryRaw) ? categoryRaw : 9999,
      hasVoice: Array.isArray(voiceArr) && voiceArr.length > 0,
      text: String((item as any).text || '').trim(),
    });
  }

  return out;
}

interface StoreCacheBucket {
  loadedAt: number;
  store: RaidStickerCatalogStore;
}

export class RaidStickerCatalogService {
  private static cacheByPath = new Map<string, StoreCacheBucket>();
  private static readonly CACHE_TTL_MS = 3000;
  private static readonly NEGATIVE_TTL_MS = 10 * 60 * 1000;
  private static inFlight = new Map<string, Promise<{ filePath: string; buffer: Buffer } | null>>();
  private static negativeUntil = new Map<string, number>();

  public static invalidateCache(filePath?: string): void {
    if (filePath) this.cacheByPath.delete(filePath);
    else this.cacheByPath.clear();
  }

  public static loadStore(filePath = DEFAULT_STICKER_CATALOG_PATH): RaidStickerCatalogStore {
    const now = Date.now();
    const cached = this.cacheByPath.get(filePath);
    if (cached && now - cached.loadedAt < this.CACHE_TTL_MS) {
      return cached.store;
    }

    let store: RaidStickerCatalogStore = { version: 1, updatedAt: 0, entries: {} };
    try {
      if (fs.existsSync(filePath)) {
        const parsed = JSON.parse(fs.readFileSync(filePath, 'utf-8'));
        if (parsed && typeof parsed === 'object' && parsed.entries && typeof parsed.entries === 'object') {
          store = {
            version: Number(parsed.version || 1),
            updatedAt: Number(parsed.updatedAt || 0),
            entries: { ...parsed.entries },
          };
        }
      }
    } catch {}

    this.cacheByPath.set(filePath, { loadedAt: now, store });
    return store;
  }

  private static saveStore(store: RaidStickerCatalogStore, filePath = DEFAULT_STICKER_CATALOG_PATH): void {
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

  /**
   * Merges `/rest/multiraid/stamp_list` entries into the persistent catalog without removing prior entries.
   */
  public static mergeStampList(
    payload: any,
    filePath = DEFAULT_STICKER_CATALOG_PATH
  ): { added: number; total: number } {
    const parsed = parseStampListPayload(payload);
    const store = this.loadStore(filePath);
    let added = 0;
    let changed = false;

    for (const item of parsed) {
      const prev = store.entries[item.chatId];
      if (!prev) {
        added++;
        store.entries[item.chatId] = item;
        changed = true;
      } else if (
        prev.image !== item.image ||
        prev.priority !== item.priority ||
        prev.category !== item.category ||
        prev.hasVoice !== item.hasVoice ||
        prev.text !== item.text
      ) {
        store.entries[item.chatId] = item;
        changed = true;
      }
    }

    if (changed) {
      this.saveStore(store, filePath);
    }

    return {
      added,
      total: Object.keys(store.entries).length,
    };
  }

  /**
   * Lists cached stickers sorted by GBF slot priority or numeric chat ID.
   */
  public static listStickers(
    options?: { sort?: 'priority' | 'id'; search?: string; voiceOnly?: boolean },
    filePath = DEFAULT_STICKER_CATALOG_PATH
  ): { entries: RaidStickerCatalogEntry[]; total: number; updatedAt: number } {
    const store = this.loadStore(filePath);
    const all = Object.values(store.entries);
    const sortMode = options?.sort === 'id' ? 'id' : 'priority';
    const q = String(options?.search || '').trim().toLowerCase().replace(/^#/, '');
    const voiceOnly = Boolean(options?.voiceOnly);

    const filtered = all.filter(e => {
      if (voiceOnly && !e.hasVoice) return false;
      if (q) {
        const hay = `${e.chatId} ${e.image} ${e.text}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });

    filtered.sort((a, b) => {
      if (sortMode === 'id') {
        return Number(a.chatId) - Number(b.chatId);
      }
      if (a.priority !== b.priority) return a.priority - b.priority;
      return Number(a.chatId) - Number(b.chatId);
    });

    return {
      entries: filtered,
      total: all.length,
      updatedAt: store.updatedAt || 0,
    };
  }

  /**
   * Resolves a sticker image (`stamp410` or chatId `14` -> `stamp17`) from permanent local disk cache or GBF CDN.
   */
  public static async ensureStickerImageCached(
    imageOrChatId: string,
    iconDir = DEFAULT_STICKER_ICON_DIR,
    catalogPath = DEFAULT_STICKER_CATALOG_PATH
  ): Promise<{ filePath: string; buffer: Buffer } | null> {
    const raw = String(imageOrChatId || '').trim();
    let imageName: string | null = null;
    if (/^\d+$/.test(raw)) {
      const store = this.loadStore(catalogPath);
      const entry = store.entries[raw];
      imageName = entry?.image || `stamp${raw}`;
    } else {
      imageName = sanitizeStickerImageName(raw);
    }
    if (!imageName) return null;

    const localPath = path.join(iconDir, `${imageName}.png`);
    try {
      if (fs.existsSync(localPath)) {
        const stat = fs.statSync(localPath);
        if (stat.size > 0) {
          const buf = fs.readFileSync(localPath);
          if (buf.length > 0) return { filePath: localPath, buffer: buf };
        }
      }
    } catch {}

    const negKey = `${iconDir}::${imageName}`;
    if ((this.negativeUntil.get(negKey) || 0) > Date.now()) return null;

    const existingPromise = this.inFlight.get(negKey);
    if (existingPromise) return existingPromise;

    const work = (async () => {
      try {
        if (!fs.existsSync(iconDir)) {
          fs.mkdirSync(iconDir, { recursive: true });
        }
      } catch {}

      const urls = buildGbfStickerImageUrls(imageName);
      for (const url of urls) {
        try {
          const res = await fetch(url);
          if (!res.ok) continue;
          const buf = Buffer.from(await res.arrayBuffer());
          if (buf.length === 0) continue;
          try {
            fs.writeFileSync(localPath, buf);
          } catch {}
          this.negativeUntil.delete(negKey);
          return { filePath: localPath, buffer: buf };
        } catch {}
      }

      this.negativeUntil.set(negKey, Date.now() + this.NEGATIVE_TTL_MS);
      return null;
    })();

    this.inFlight.set(negKey, work);
    try {
      return await work;
    } finally {
      this.inFlight.delete(negKey);
    }
  }

  /**
   * Downloads and permanently caches all sticker PNGs with bounded concurrency.
   */
  public static async prefetchStickerImages(
    entries: RaidStickerCatalogEntry[],
    iconDir = DEFAULT_STICKER_ICON_DIR,
    catalogPath = DEFAULT_STICKER_CATALOG_PATH,
    concurrency = 10
  ): Promise<{ downloaded: number; cached: number; failed: number }> {
    const queue = Array.from(new Set(entries.map(e => e.image).filter(Boolean)));
    let downloaded = 0;
    let cached = 0;
    let failed = 0;

    const workers = Math.max(1, Math.min(concurrency, queue.length));
    await Promise.all(
      Array.from({ length: workers }, async () => {
        while (queue.length > 0) {
          const img = queue.shift();
          if (!img) break;
          const localPath = path.join(iconDir, `${img}.png`);
          try {
            if (fs.existsSync(localPath) && fs.statSync(localPath).size > 0) {
              cached++;
              continue;
            }
          } catch {}
          const res = await this.ensureStickerImageCached(img, iconDir, catalogPath).catch(() => null);
          if (res) downloaded++;
          else failed++;
        }
      })
    );

    return { downloaded, cached, failed };
  }
}
