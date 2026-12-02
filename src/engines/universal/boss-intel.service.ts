// src/engines/universal/boss-intel.service.ts
// [Fixed] Bagian ini mengatur pembelajaran otomatis pola serangan boss: fixed HP trigger Kasus 1 & Kasus 2
// (pakai HP awal turn), deteksi diamond penuh (recast countdown), filter duplikat 13ms dan skill Repel,
// serta persistensi profil boss ke data/boss-intel.json. Verifikasi: tests/unit/boss-intel.test.ts
import fs from 'fs';
import path from 'path';
import { Page } from 'puppeteer-core';
import { StatusCatalogService } from './status-catalog.service.js';

export type BossMode = 'normal' | 'overdrive' | 'break';

export type BossActionKind =
  | 'HP_TRIGGER'
  | 'CHARGE_DIAMOND_NORMAL'
  | 'CHARGE_DIAMOND_OVERDRIVE'
  | 'NORMAL_ATTACK';

export interface BossTriggerStat {
  key: string;
  kind: BossActionKind;
  hpTriggerPct: number | null;
  triggerBoundMinPct?: number;
  triggerBoundMaxPct?: number;
  isConfirmedMarker?: boolean;
  attackName: string;
  occurrences: number;
  avgTotalDamage: number;
  maxTotalDamage: number;
  avgMaxCharHpDrop: number;
  maxCharHpDrop: number;
  maxCharHpDropPct: number;
  charDeaths: number;
  bossBuffs: string[];
  avgBossBuffCount: number;
  partyDebuffs: string[];
  lastObservedAt: number;
}

export interface BossTurnRecord {
  ts: number;
  turn: number;
  bossHpBeforePct: number;
  bossHpAfterPct: number;
  recastBefore: number;
  recastAfter: number;
  recastMax: number;
  mode: BossMode;
  kind: BossActionKind;
  hpTriggerPct: number | null;
  attackName: string;
  totalEnemyDamage: number;
  charDamage: number[];
  charHpDrops: number[];
  charHpDropPcts: number[];
  charDeaths: number;
  bossBuffsAdded: string[];
  partyDebuffsAdded: string[];
}

export interface BossIntelProfile {
  bossKey: string;
  name: string;
  level: number | null;
  maxHp: number;
  recastMax: number;
  questId: string | null;
  officialHpTriggerMarkers?: number[];
  hpTriggerMarkers: number[];
  battlesObserved: number;
  lastSeenAt: number;
  triggers: BossTriggerStat[];
  recentTurns: BossTurnRecord[];
}

export interface BossIntelStore {
  version: number;
  updatedAt: number;
  bosses: Record<string, BossIntelProfile>;
}

export interface ExtractedBossSnapshot {
  bossKey: string;
  name: string;
  level: number | null;
  hp: number;
  hpMax: number;
  hpPct: number;
  recast: number;
  recastMax: number;
  mode: BossMode;
  buffs: string[];
  hpTriggerMarkers: number[];
  turn: number;
  playerHps: number[];
  playerHpMaxs: number[];
  playerDebuffs: string[];
}

export interface ParsedEnemyScenario {
  hasSpecialAction: boolean;
  attackName: string;
  totalEnemyDamage: number;
  charDamage: number[];
  recastResetToZero: boolean;
  recastResetToMax: boolean;
  bossHpAtSpecial: number | null;
  bossBuffsAdded: string[];
  partyDebuffsAdded: string[];
}

export interface ClassifyBossActionInput {
  hasSpecialAction: boolean;
  hpPctBefore: number;
  hpPctAfter: number;
  hpPctTurnStart?: number;
  hpPctLastNonTrigger?: number;
  prevTurnWasHpTrigger?: boolean;
  hasScenario?: boolean;
  knownMarkers: number[];
  officialMarkers?: number[];
  firedMarkers: Set<number>;
  firedTriggerKeys?: Set<string>;
  existingTriggers?: BossTriggerStat[];
  attackName?: string;
  hpPctAtSpecial?: number | null;
  recastBefore: number;
  recastAfter: number;
  recastMax: number;
  recastResetToZero: boolean;
  recastResetToMax?: boolean;
  mode: BossMode;
}

export interface ClassifyBossActionResult {
  kind: BossActionKind;
  hpTriggerPct: number | null;
  crossedMarker: number | null;
  matchedTriggerKey?: string | null;
  lowerBoundPct?: number | null;
  upperBoundPct?: number | null;
  strictUpperBound?: boolean;
  isConfirmedMarker?: boolean;
}

const DEFAULT_BOSS_INTEL_PATH = path.resolve(process.cwd(), 'data', 'boss-intel.json');

function toArray(val: unknown): any[] {
  if (!val) return [];
  if (Array.isArray(val)) return val;
  if (typeof val === 'object') return Object.values(val as Record<string, unknown>);
  return [];
}

function normalizeTextName(raw: unknown): string {
  if (!raw) return '';
  if (typeof raw === 'object') {
    const obj = raw as Record<string, unknown>;
    return String(obj.en || obj.ja || obj.name || '').trim();
  }
  return String(raw).trim();
}

function normalizeConditionNames(raw: unknown): string[] {
  const list = toArray(raw);
  const out: string[] = [];
  for (const item of list) {
    if (!item || typeof item !== 'object') continue;
    const explicitName = String((item as any).name || '').trim();
    const statusRaw = String((item as any).status || (item as any).status_id || '').trim();
    const resolvedFromCatalog = !explicitName && statusRaw
      ? StatusCatalogService.getStatusDisplayName(statusRaw)
      : '';
    const label = String(
      explicitName ||
        resolvedFromCatalog ||
        statusRaw ||
        (item as any).comment ||
        (item as any).effect_name ||
        ''
    ).trim();
    if (label) out.push(label);
  }
  return out;
}

function normalizeMode(rawBoss: any): BossMode {
  const flag = rawBoss?.modeflag ?? rawBoss?.mode_flag ?? rawBoss?.mode;
  if (flag === 2 || flag === '2' || String(flag).toLowerCase() === 'overdrive' || rawBoss?.overdrive === 1) {
    return 'overdrive';
  }
  if (flag === 3 || flag === '3' || String(flag).toLowerCase() === 'break' || rawBoss?.break === 1) {
    return 'break';
  }
  return 'normal';
}

function buildBossKey(name: string, level: number | null, questId: string | null, enemyId?: string): string {
  const cleanName = name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'boss';
  if (enemyId && /^[a-z0-9_-]+$/i.test(enemyId)) {
    return questId ? `q${questId}-${enemyId}-${cleanName}` : `${enemyId}-${cleanName}`;
  }
  const lvlPart = level ? `lv${level}` : 'any';
  return questId ? `q${questId}-${lvlPart}-${cleanName}` : `${lvlPart}-${cleanName}`;
}

const FIVE_PERCENT_TRIGGER_STEPS = [
  95, 90, 85, 80, 75, 70, 65, 60, 55, 50, 45, 40, 35, 30, 25, 20, 15, 10, 5,
];

function computeHpTriggerMarkers(profile: BossIntelProfile): number[] {
  const combined = new Set<number>([
    ...(profile.officialHpTriggerMarkers || []),
    ...(Array.isArray(profile.triggers)
      ? profile.triggers
          .filter(t => t.kind === 'HP_TRIGGER' && t.hpTriggerPct !== null)
          .map(t => t.hpTriggerPct as number)
      : []),
  ]);
  return Array.from(combined).sort((a, b) => b - a);
}

function isGenericOrCompatibleAttackName(a: string, b: string): boolean {
  const al = String(a || '').trim().toLowerCase();
  const bl = String(b || '').trim().toLowerCase();
  if (!al || !bl) return true;
  if (al.startsWith('hp trigger') || bl.startsWith('hp trigger')) return true;
  return al === bl;
}

function mergeBossTriggerStatInto(dst: BossTriggerStat, src: BossTriggerStat): void {
  const dstOcc = Math.max(0, dst.occurrences || 0);
  const srcOcc = Math.max(0, src.occurrences || 0);
  const totalOcc = dstOcc + srcOcc;
  if (totalOcc > 0) {
    dst.avgTotalDamage = Math.round(((dst.avgTotalDamage * dstOcc) + (src.avgTotalDamage * srcOcc)) / totalOcc);
    dst.avgMaxCharHpDrop = Math.round(((dst.avgMaxCharHpDrop * dstOcc) + (src.avgMaxCharHpDrop * srcOcc)) / totalOcc);
    dst.avgBossBuffCount = Number(
      (((dst.avgBossBuffCount * dstOcc) + (src.avgBossBuffCount * srcOcc)) / totalOcc).toFixed(1)
    );
  }
  dst.occurrences = totalOcc;
  dst.maxTotalDamage = Math.max(dst.maxTotalDamage, src.maxTotalDamage);
  dst.maxCharHpDrop = Math.max(dst.maxCharHpDrop, src.maxCharHpDrop);
  dst.maxCharHpDropPct = Math.max(dst.maxCharHpDropPct, src.maxCharHpDropPct);
  dst.charDeaths += src.charDeaths;
  for (const b of src.bossBuffs || []) {
    if (!dst.bossBuffs.includes(b)) dst.bossBuffs.push(b);
  }
  for (const d of src.partyDebuffs || []) {
    if (!dst.partyDebuffs.includes(d)) dst.partyDebuffs.push(d);
  }
  if (src.isConfirmedMarker) dst.isConfirmedMarker = true;
  if (
    src.attackName &&
    !src.attackName.toLowerCase().startsWith('hp trigger') &&
    (!dst.attackName || dst.attackName.toLowerCase().startsWith('hp trigger'))
  ) {
    dst.attackName = src.attackName;
  }
}

// Bagian ini mengatur analisis snapshot HP/recast, klasifikasi aksi boss (HP Trigger Kasus 1 & 2 vs
// Charge Diamond), pembacaan marker DOM, serta persistensi profil ke boss-intel.json.
export class BossIntelService {
  private readonly storePath: string;
  private activeBossKey: string | null = null;
  private activeRaidId: string | null = null;
  private prevSnapshot: ExtractedBossSnapshot | null = null;
  private prevTurnRecorded = -1;
  private battleCountedForKey: string | null = null;
  private firedMarkers = new Set<number>();
  private firedTriggerKeys = new Set<string>();
  private turnStartHpPct: number | null = null;
  private lastTurnEndHpPct: number | null = null;
  private lastNonTriggerEndHpPct: number | null = null;
  private prevTurnWasHpTrigger = false;
  private lastAttackFingerprint: string | null = null;
  private lastObservedPostTurn = 0;

  constructor(storePath?: string) {
    this.storePath = storePath || DEFAULT_BOSS_INTEL_PATH;
  }

  /**
   * In GBF boss JSON, `recast` counts DOWN from `recastMax` to `1`.
   * Full diamonds occur at `recast <= 1` (not `recast >= recastMax`).
   */
  public static isBossDiamondsFull(recast: number, recastMax: number): boolean {
    return recastMax > 0 && recast >= 0 && recast <= 1;
  }

  /**
   * Detects Charge Attack completion when boss diamonds were full (`recastBefore <= 1`)
   * and reset upward back to `recastMax` (or remained at `1` for 1-diamond bosses).
   */
  public static didBossDiamondsReset(
    recastBefore: number,
    recastAfter: number,
    recastMax: number,
    recastResetToMax = false
  ): boolean {
    if (recastMax <= 0 || recastBefore < 0 || recastBefore > 1) return false;
    if (recastMax === 1) {
      return recastResetToMax || recastAfter >= 1;
    }
    return (recastAfter >= recastMax && recastAfter > recastBefore) || recastResetToMax;
  }

  /**
   * Maps an observed trigger interval `[minPct, maxPct]` to a canonical fixed percentage,
   * preferring standard 5%-step thresholds when uniquely consistent, and refining dynamically.
   */
  public static estimateCanonicalTriggerPct(
    minPct: number,
    maxPct: number,
    strictUpper: boolean,
    excludeMarkers?: Set<number>
  ): number {
    const lo = Math.max(1, Math.min(99, minPct));
    const hi = Math.max(lo, Math.min(100, maxPct));

    const fiveStepMatches = FIVE_PERCENT_TRIGGER_STEPS.filter(m => {
      if (excludeMarkers?.has(m)) return false;
      if (m < lo - 0.5) return false;
      if (strictUpper) {
        return hi - lo < 0.25 ? m <= hi + 0.05 : m < hi;
      }
      return m <= hi + 0.5;
    });
    if (fiveStepMatches.length > 0) {
      return fiveStepMatches[0];
    }

    const intLo = Math.max(1, Math.ceil(lo - 0.25));
    const intHi = Math.min(
      99,
      strictUpper && hi - lo >= 0.5 ? Math.ceil(hi - 0.01) - 1 : Math.floor(hi + 0.25)
    );
    const intCandidates: number[] = [];
    for (let pct = intHi; pct >= intLo; pct--) {
      if (!excludeMarkers?.has(pct)) {
        intCandidates.push(pct);
      }
    }
    if (intCandidates.length > 0) {
      const mid = Math.round((intCandidates[0] + intCandidates[intCandidates.length - 1]) / 2);
      if (!excludeMarkers?.has(mid)) return mid;
      return intCandidates[0];
    }

    return Math.max(1, Math.min(99, Math.round(lo)));
  }

  /**
   * Extracts HP trigger percentages (1..99) directly from boss JSON parameter fields when present.
   */
  public static extractHpTriggerMarkersFromBossParam(boss: any): number[] {
    if (!boss || typeof boss !== 'object') return [];
    const candidateKeys = [
      'hp_trigger',
      'hp_triggers',
      'special_gauge',
      'hp_gauge_trigger',
      'trigger_hp',
      'special_skill_trigger',
      'action_point',
      'hp_trigger_list',
    ];
    const markers = new Set<number>();
    const addCandidate = (v: unknown) => {
      if (v === null || v === undefined) return;
      if (typeof v === 'number' || typeof v === 'string') {
        const n = Math.round(Number(v));
        if (Number.isFinite(n) && n >= 1 && n <= 99) markers.add(n);
        return;
      }
      if (Array.isArray(v)) {
        for (const item of v) addCandidate(item);
        return;
      }
      if (typeof v === 'object') {
        const obj = v as Record<string, unknown>;
        for (const field of ['hp', 'hp_pct', 'percent', 'rate', 'trigger', 'threshold', 'value']) {
          if (obj[field] !== undefined) addCandidate(obj[field]);
        }
      }
    };

    for (const k of candidateKeys) {
      if ((boss as any)[k] !== undefined) {
        addCandidate((boss as any)[k]);
      }
    }
    return Array.from(markers).sort((a, b) => b - a);
  }

  /**
   * Extracts normalized primary boss & frontline player telemetry from a GBF battle JSON payload,
   * inheriting static fields (name, maxHp, recastMax, bossKey) from `fallback` when partial result
   * payloads omit them or deliver post-turn updates exclusively via `scenario`.
   */
  public static extractBossSnapshot(
    payload: any,
    questIdOverride?: string | null,
    fallback?: ExtractedBossSnapshot | null
  ): ExtractedBossSnapshot | null {
    if (!payload || typeof payload !== 'object') return null;
    const status = payload.status && typeof payload.status === 'object' ? payload.status : payload;
    const rawBossContainer = status?.boss?.param || payload?.boss?.param || status?.boss || payload?.boss;
    const bosses = toArray(rawBossContainer);
    const boss = bosses.length > 0
      ? (bosses.find((b: any) => b && b.hp !== undefined && Number(b.hp) > 0) || bosses[0])
      : null;

    if (!boss && !fallback) return null;

    const rawName = boss ? (normalizeTextName(boss.name) || normalizeTextName(boss.monster)) : '';
    const name = rawName || fallback?.name || 'Unknown Boss';
    const levelRaw = boss ? (boss.lv ?? boss.Lv ?? boss.level) : undefined;
    const level = levelRaw !== undefined && Number.isFinite(Number(levelRaw))
      ? Number(levelRaw)
      : (fallback?.level ?? null);

    let hpMax = boss && (boss.hpmax ?? boss.hpMax) !== undefined
      ? Math.max(1, parseInt(String(boss.hpmax ?? boss.hpMax), 10) || 1)
      : (fallback?.hpMax ?? (boss ? Math.max(1, parseInt(String(boss.hp ?? 1), 10) || 1) : 1));

    let hp = boss && boss.hp !== undefined
      ? Math.max(0, parseInt(String(boss.hp), 10) || 0)
      : (fallback?.hp ?? 0);

    let recast = boss && (boss.recast ?? boss.recast_count) !== undefined
      ? Math.max(0, parseInt(String(boss.recast ?? boss.recast_count), 10) || 0)
      : (fallback?.recast ?? 0);

    let recastMax = boss && (boss.recastmax ?? boss.recast_max) !== undefined
      ? Math.max(0, parseInt(String(boss.recastmax ?? boss.recast_max), 10) || 0)
      : (fallback?.recastMax ?? 0);

    let mode: BossMode = boss && (boss.modeflag ?? boss.mode_flag ?? boss.mode) !== undefined
      ? normalizeMode(boss)
      : (fallback?.mode ?? 'normal');

    const buffs = boss && boss.condition?.buff !== undefined
      ? normalizeConditionNames(boss.condition?.buff)
      : [...(fallback?.buffs || [])];

    const hpTriggerMarkers = Array.from(
      new Set<number>([
        ...(fallback?.hpTriggerMarkers || []),
        ...(boss ? BossIntelService.extractHpTriggerMarkersFromBossParam(boss) : []),
      ])
    ).sort((a, b) => b - a);

    const questId = questIdOverride || (payload.quest_id ? String(payload.quest_id) : status.quest_id ? String(status.quest_id) : null);
    const enemyId = boss?.enemy_id ? String(boss.enemy_id) : boss?.id ? String(boss.id) : undefined;
    const matchesFallbackBoss = Boolean(
      fallback?.bossKey &&
      (!rawName || rawName.toLowerCase() === fallback.name.toLowerCase()) &&
      !enemyId
    );
    const bossKey = matchesFallbackBoss
      ? fallback!.bossKey
      : buildBossKey(name, level, questId, enemyId);

    const rawPlayers = status?.player?.param || payload?.player?.param || [];
    const players = toArray(rawPlayers).slice(0, 4);
    const playerHps = fallback ? [...fallback.playerHps] : [0, 0, 0, 0];
    const playerHpMaxs = fallback ? [...fallback.playerHpMaxs] : [0, 0, 0, 0];
    const debuffSet: string[] = [];

    for (let i = 0; i < players.length; i++) {
      const p = players[i];
      if (!p) continue;
      const idx = p.pos !== undefined && Number(p.pos) >= 0 && Number(p.pos) < 4 ? Number(p.pos) : i;
      if (p.hp !== undefined) {
        playerHps[idx] = Math.max(0, parseInt(String(p.hp), 10) || 0);
      }
      if ((p.hpmax ?? p.hpMax) !== undefined) {
        playerHpMaxs[idx] = Math.max(0, parseInt(String(p.hpmax ?? p.hpMax), 10) || 0);
      }
      if (p.condition?.debuff !== undefined) {
        for (const d of normalizeConditionNames(p.condition.debuff)) {
          if (!debuffSet.includes(d)) debuffSet.push(d);
        }
      }
    }

    let turnVal = status?.turn ?? payload?.turn;
    let turn = turnVal !== undefined && Number.isFinite(Number(turnVal)) && Number(turnVal) >= 1
      ? Math.floor(Number(turnVal))
      : (fallback?.turn ?? 1);

    const hasExplicitBossHp = Boolean(boss && boss.hp !== undefined);
    const hasExplicitPlayerHp = players.some((p: any) => p && p.hp !== undefined);

    // Reconstruct missing boss or player HP updates delivered via `scenario` commands
    if ((!hasExplicitBossHp || !hasExplicitPlayerHp) && Array.isArray(payload?.scenario)) {
      for (const cmdObj of payload.scenario) {
        if (!cmdObj || typeof cmdObj !== 'object') continue;
        const cmd = String(cmdObj.cmd || '').toLowerCase();
        const from = String(cmdObj.from || '').toLowerCase();
        const to = String(cmdObj.to || '').toLowerCase();
        if (!hasExplicitBossHp) {
          if (cmd === 'boss_gauge') {
            if (cmdObj.hp !== undefined) hp = Math.max(0, parseInt(String(cmdObj.hp), 10) || 0);
            if (cmdObj.hpmax !== undefined) hpMax = Math.max(1, parseInt(String(cmdObj.hpmax), 10) || 1);
            if (cmdObj.recast !== undefined) recast = Math.max(0, parseInt(String(cmdObj.recast), 10) || 0);
            if (cmdObj.recastmax !== undefined) recastMax = Math.max(0, parseInt(String(cmdObj.recastmax), 10) || 0);
            if ((cmdObj.modeflag ?? cmdObj.mode_flag ?? cmdObj.mode) !== undefined) mode = normalizeMode(cmdObj);
          } else if (cmd === 'recast' && (from === 'boss' || from === 'enemy' || to === 'boss' || to === 'enemy' || cmdObj.boss !== undefined)) {
            const val = Number(cmdObj.value ?? cmdObj.recast ?? cmdObj.count);
            if (Number.isFinite(val) && val >= 0) recast = Math.floor(val);
          } else if (cmd === 'mode_gauge' && (cmdObj.modeflag ?? cmdObj.mode) !== undefined) {
            mode = normalizeMode(cmdObj);
          } else if (cmd === 'hp' && (to === 'boss' || to === 'enemy')) {
            if (cmdObj.hp !== undefined || cmdObj.value !== undefined) {
              hp = Math.max(0, parseInt(String(cmdObj.hp ?? cmdObj.value), 10) || 0);
            }
          } else if (cmd === 'turn') {
            const tv = Number(cmdObj.turn ?? cmdObj.value);
            if (Number.isFinite(tv) && tv >= 1) turn = Math.floor(tv);
          }
        }
        if (!hasExplicitPlayerHp && cmd === 'hp' && (to === 'player' || to === 'member')) {
          const pPos = Number(cmdObj.pos);
          if (Number.isFinite(pPos) && pPos >= 0 && pPos < 4 && (cmdObj.hp !== undefined || cmdObj.value !== undefined)) {
            playerHps[Math.floor(pPos)] = Math.max(0, parseInt(String(cmdObj.hp ?? cmdObj.value), 10) || 0);
          }
        }
      }
    }

    const hpPct = Number(Math.min(100, Math.max(0, (hp / Math.max(1, hpMax)) * 100)).toFixed(2));
    const finalDebuffs = players.some((p: any) => p?.condition?.debuff !== undefined)
      ? debuffSet
      : [...(fallback?.playerDebuffs || [])];

    return {
      bossKey,
      name,
      level,
      hp,
      hpMax,
      hpPct,
      recast,
      recastMax,
      mode,
      buffs,
      hpTriggerMarkers,
      turn,
      playerHps,
      playerHpMaxs,
      playerDebuffs: finalDebuffs,
    };
  }

  /**
   * Parses GBF `scenario` commands for enemy attacks, specials, diamond resets, buffs, and debuffs.
   */
  public static parseEnemyScenarioEvents(scenario: unknown, recastMaxHint = 0): ParsedEnemyScenario {
    const out: ParsedEnemyScenario = {
      hasSpecialAction: false,
      attackName: '',
      totalEnemyDamage: 0,
      charDamage: [0, 0, 0, 0],
      recastResetToZero: false,
      recastResetToMax: false,
      bossHpAtSpecial: null,
      bossBuffsAdded: [],
      partyDebuffsAdded: [],
    };
    if (!Array.isArray(scenario)) return out;

    let lastSeenBossHp: number | null = null;

    const recordCharDamage = (posRaw: unknown, dmgRaw: unknown) => {
      const dmg = Math.max(0, parseInt(String(dmgRaw ?? 0), 10) || 0);
      if (dmg <= 0) return;
      out.totalEnemyDamage += dmg;
      const pos = Number(posRaw);
      if (Number.isFinite(pos) && pos >= 0 && pos < 4) {
        out.charDamage[Math.floor(pos)] += dmg;
      }
    };

    const scanEnemyDamageNode = (node: any, defaultPos?: unknown) => {
      if (!node) return;
      if (Array.isArray(node)) {
        for (const item of node) scanEnemyDamageNode(item, defaultPos);
        return;
      }
      if (typeof node !== 'object') {
        if (typeof node === 'number' && node > 0) recordCharDamage(defaultPos, node);
        return;
      }
      const pos = node.pos ?? node.target_pos ?? defaultPos;
      if (node.damage !== undefined && !Array.isArray(node.damage) && typeof node.damage !== 'object') {
        recordCharDamage(pos, node.damage);
      }
      if (node.hp_damage !== undefined && typeof node.hp_damage !== 'object') {
        recordCharDamage(pos, node.hp_damage);
      }
      if (node.value !== undefined && typeof node.value !== 'object') {
        recordCharDamage(pos, node.value);
      }
      if (node.damage && typeof node.damage === 'object') {
        scanEnemyDamageNode(Array.isArray(node.damage) ? node.damage : Object.values(node.damage), pos);
      }
      if (node.list && typeof node.list === 'object') {
        scanEnemyDamageNode(Array.isArray(node.list) ? node.list : Object.values(node.list), pos);
      }
      // Handle numeric-keyed GBF damage maps such as { "0": [{ pos: 0, value: 8500 }] }
      for (const [k, v] of Object.entries(node)) {
        if (/^\d+$/.test(k) && v && typeof v === 'object') {
          scanEnemyDamageNode(v, pos);
        }
      }
    };

    for (const cmdObj of scenario) {
      if (!cmdObj || typeof cmdObj !== 'object') continue;
      const cmd = String(cmdObj.cmd || '').toLowerCase();
      const from = String(cmdObj.from || '').toLowerCase();
      const to = String(cmdObj.to || '').toLowerCase();
      const target = String(cmdObj.target || '').toLowerCase();
      const isEnemyActor = from === 'boss' || from === 'enemy';
      const isPlayerActor = from === 'player' || from === 'member' || to === 'boss' || to === 'enemy';
      const isPlayerTarget = to === 'player' || to === 'member' || target === 'player' || target === 'member';

      if (cmd === 'hp' && (to === 'boss' || to === 'enemy') && (cmdObj.hp !== undefined || cmdObj.value !== undefined)) {
        const hpVal = parseInt(String(cmdObj.hp ?? cmdObj.value), 10);
        if (Number.isFinite(hpVal) && hpVal >= 0 && !out.hasSpecialAction) {
          lastSeenBossHp = hpVal;
        }
      }

      if (cmd === 'super' || cmd === 'special' || cmd === 'special_boss') {
        const isBossSpecial =
          cmd === 'special_boss' ||
          isEnemyActor ||
          isPlayerTarget ||
          (cmd === 'super' && !isPlayerActor && target !== 'boss');
        if (isBossSpecial) {
          if (!out.hasSpecialAction && lastSeenBossHp !== null) {
            out.bossHpAtSpecial = lastSeenBossHp;
          }
          out.hasSpecialAction = true;
          const spName = String(cmdObj.name || cmdObj.ability_name || cmdObj.comment || cmdObj.text || '').trim();
          if (spName && !out.attackName) out.attackName = spName;
          scanEnemyDamageNode(cmdObj.list || cmdObj.damage || cmdObj);
        }
        continue;
      }

      if (cmd === 'attack' && (isEnemyActor || isPlayerTarget)) {
        scanEnemyDamageNode(cmdObj.list || cmdObj.damage || cmdObj);
        continue;
      }

      if (cmd === 'damage' && (isEnemyActor || isPlayerTarget)) {
        scanEnemyDamageNode(cmdObj.list || cmdObj.damage || cmdObj, cmdObj.pos);
        continue;
      }

      if (cmd === 'recast' && (isEnemyActor || to === 'boss' || to === 'enemy' || cmdObj.boss !== undefined)) {
        const val = Number(cmdObj.value ?? cmdObj.recast ?? cmdObj.count);
        const maxVal = Number(cmdObj.recastmax ?? cmdObj.recast_max ?? recastMaxHint ?? 0);
        if (Number.isFinite(val) && val === 0) {
          out.recastResetToZero = true;
        }
        if (Number.isFinite(val) && maxVal > 0 && val >= maxVal) {
          out.recastResetToMax = true;
        }
        continue;
      }

      if (cmd === 'boss_gauge') {
        if (cmdObj.hp !== undefined && !out.hasSpecialAction) {
          const hpVal = parseInt(String(cmdObj.hp), 10);
          if (Number.isFinite(hpVal) && hpVal >= 0) {
            lastSeenBossHp = hpVal;
          }
        }
        const rVal = Number(cmdObj.recast);
        const maxVal = Number(cmdObj.recastmax ?? cmdObj.recast_max ?? recastMaxHint ?? 0);
        if (Number.isFinite(rVal) && rVal === 0) {
          out.recastResetToZero = true;
        }
        if (Number.isFinite(rVal) && maxVal > 0 && rVal >= maxVal) {
          out.recastResetToMax = true;
        }
        continue;
      }

      if (cmd === 'condition') {
        if (to === 'boss' || to === 'enemy') {
          const buffs = normalizeConditionNames(cmdObj.condition?.buff || cmdObj.buff || cmdObj.list);
          for (const b of buffs) {
            if (!out.bossBuffsAdded.includes(b)) out.bossBuffsAdded.push(b);
          }
        } else if (isPlayerTarget) {
          const debuffs = normalizeConditionNames(cmdObj.condition?.debuff || cmdObj.debuff || cmdObj.list);
          for (const d of debuffs) {
            if (!out.partyDebuffsAdded.includes(d)) out.partyDebuffsAdded.push(d);
          }
        }
      }
    }

    return out;
  }

  /**
   * Distinguishes HP Triggers from Charge Diamond (CT Normal / Overdrive) attacks using countdown diamond
   * reset rules, turn-start HP bounds, and incremental interval convergence across runs.
   */
  public static classifyBossAction(input: ClassifyBossActionInput): ClassifyBossActionResult {
    const lowerBound = input.hpPctAtSpecial !== undefined && input.hpPctAtSpecial !== null
      ? input.hpPctAtSpecial
      : input.hpPctAfter;
    const strictUpper = !input.prevTurnWasHpTrigger;
    const baseUpper = Math.max(input.hpPctBefore, input.hpPctTurnStart ?? input.hpPctBefore);
    const upperBound = strictUpper
      ? baseUpper
      : Math.max(baseUpper, input.hpPctLastNonTrigger ?? baseUpper);

    const markerSource = input.officialMarkers !== undefined ? input.officialMarkers : input.knownMarkers;
    const sortedUnfired = [...markerSource]
      .filter(m => !input.firedMarkers.has(m))
      .sort((a, b) => b - a);

    let crossedMarker: number | null = null;
    for (const marker of sortedUnfired) {
      const upperMatch = strictUpper ? marker < upperBound : marker <= upperBound;
      if (upperMatch && marker >= lowerBound) {
        crossedMarker = marker;
        break;
      }
    }
    if (crossedMarker === null) {
      for (const marker of sortedUnfired) {
        const upperMatch = strictUpper ? marker < upperBound + 0.25 : marker <= upperBound + 0.5;
        if (upperMatch && marker >= lowerBound - 0.5) {
          crossedMarker = marker;
          break;
        }
      }
    }

    const diamondsWereFull = BossIntelService.isBossDiamondsFull(input.recastBefore, input.recastMax);
    const diamondsReset = BossIntelService.didBossDiamondsReset(
      input.recastBefore,
      input.recastAfter,
      input.recastMax,
      Boolean(input.recastResetToMax)
    );

    if (!input.hasSpecialAction) {
      if (diamondsWereFull && diamondsReset) {
        return {
          kind: input.mode === 'overdrive' ? 'CHARGE_DIAMOND_OVERDRIVE' : 'CHARGE_DIAMOND_NORMAL',
          hpTriggerPct: null,
          crossedMarker: null,
        };
      }
      if (input.hasScenario !== true && crossedMarker !== null) {
        return {
          kind: 'HP_TRIGGER',
          hpTriggerPct: crossedMarker,
          crossedMarker,
          isConfirmedMarker: true,
          lowerBoundPct: lowerBound,
          upperBoundPct: upperBound,
          strictUpperBound: strictUpper,
        };
      }
      return {
        kind: 'NORMAL_ATTACK',
        hpTriggerPct: null,
        crossedMarker: null,
      };
    }

    if (crossedMarker !== null) {
      return {
        kind: 'HP_TRIGGER',
        hpTriggerPct: crossedMarker,
        crossedMarker,
        isConfirmedMarker: true,
        lowerBoundPct: lowerBound,
        upperBoundPct: upperBound,
        strictUpperBound: strictUpper,
      };
    }

    if (diamondsWereFull && diamondsReset) {
      return {
        kind: input.mode === 'overdrive' ? 'CHARGE_DIAMOND_OVERDRIVE' : 'CHARGE_DIAMOND_NORMAL',
        hpTriggerPct: null,
        crossedMarker: null,
      };
    }

    // Dynamic HP trigger without an official marker: converge into an existing trigger interval if compatible
    const atkName = String(input.attackName || '');
    const matchingExisting = (input.existingTriggers || [])
      .filter(t => {
        if (t.kind !== 'HP_TRIGGER') return false;
        if (input.firedTriggerKeys?.has(t.key)) return false;
        if (t.hpTriggerPct !== null && input.firedMarkers.has(t.hpTriggerPct)) return false;
        if (!isGenericOrCompatibleAttackName(atkName, t.attackName)) return false;

        const basePct = t.hpTriggerPct ?? Math.round((lowerBound + upperBound) / 2);
        const exMin = t.triggerBoundMinPct ?? (basePct - 2);
        const exMax = t.triggerBoundMaxPct ?? (basePct + 2);
        const overlapsInterval = Math.max(exMin, lowerBound) <= Math.min(exMax, upperBound) + 0.5;
        const pctInsideObserved = basePct >= lowerBound - 0.5 && basePct <= upperBound + 0.5;
        return overlapsInterval || pctInsideObserved;
      })
      .sort((a, b) => (b.hpTriggerPct || 0) - (a.hpTriggerPct || 0));

    if (matchingExisting.length > 0) {
      const match = matchingExisting[0];
      const matchPct = match.hpTriggerPct ?? Math.round((lowerBound + upperBound) / 2);
      const exMin = match.triggerBoundMinPct ?? (matchPct - 2);
      const exMax = match.triggerBoundMaxPct ?? (matchPct + 2);
      const rawMergedMin = Math.max(exMin, lowerBound);
      const rawMergedMax = Math.min(exMax, upperBound);
      let mergedMin = exMin;
      let mergedMax = exMax;
      if (rawMergedMin <= rawMergedMax) {
        mergedMin = rawMergedMin;
        mergedMax = rawMergedMax;
      } else if (rawMergedMin - rawMergedMax <= 1.0) {
        mergedMin = Math.min(exMin, lowerBound);
        mergedMax = Math.max(exMax, upperBound);
      }

      const currentPctValid =
        Boolean(match.isConfirmedMarker) ||
        (matchPct >= mergedMin - 0.5 &&
          (strictUpper
            ? mergedMax - mergedMin < 0.25
              ? matchPct <= mergedMax + 0.05
              : matchPct < mergedMax
            : matchPct <= mergedMax + 0.5));

      const excludeSet = new Set<number>(input.firedMarkers);
      const resolvedPct = currentPctValid
        ? matchPct
        : BossIntelService.estimateCanonicalTriggerPct(mergedMin, mergedMax, strictUpper, excludeSet);

      return {
        kind: 'HP_TRIGGER',
        hpTriggerPct: resolvedPct,
        crossedMarker: null,
        matchedTriggerKey: match.key,
        lowerBoundPct: mergedMin,
        upperBoundPct: mergedMax,
        strictUpperBound: strictUpper,
        isConfirmedMarker: Boolean(match.isConfirmedMarker),
      };
    }

    const estimatedPct = BossIntelService.estimateCanonicalTriggerPct(
      lowerBound,
      upperBound,
      strictUpper,
      input.firedMarkers
    );
    return {
      kind: 'HP_TRIGGER',
      hpTriggerPct: estimatedPct,
      crossedMarker: null,
      matchedTriggerKey: null,
      lowerBoundPct: lowerBound,
      upperBoundPct: upperBound,
      strictUpperBound: strictUpper,
      isConfirmedMarker: false,
    };
  }

  /**
   * Inspects the live GBF DOM HP gauge bar for tick markers indicating boss HP trigger percentages.
   */
  public static async inspectDomHpBarMarkers(page: Page): Promise<number[]> {
    try {
      return await page.evaluate(() => {
        const selectors = [
          '.prt-enemy-gauge [style*="left"]',
          '.prt-hp-gauge [style*="left"]',
          '.prt-gauge [style*="left"]',
          '[class*="hp-gauge"] [style*="left"]',
          '[class*="trigger"][style*="left"]',
          '[data-hp-trigger]',
          '[data-trigger-hp]',
        ];
        const found = new Set<number>();
        const els = document.querySelectorAll(selectors.join(','));
        els.forEach(el => {
          const h = el as HTMLElement;
          const styleAttr = h.getAttribute('style') || '';
          const m = styleAttr.match(/left\s*:\s*([0-9]+(?:\.[0-9]+)?)\s*%/i);
          if (m) {
            const pct = Math.round(Number(m[1]));
            if (Number.isFinite(pct) && pct >= 1 && pct <= 99) {
              // Filter out dynamic indicator bars whose width fills across the bar; markers are tiny ticks/triangles
              const rect = h.getBoundingClientRect();
              if (rect.width <= 36) {
                found.add(pct);
              }
            }
          }
          for (const attr of ['data-hp-trigger', 'data-trigger-hp', 'data-rate']) {
            const val = h.getAttribute(attr);
            if (val !== null) {
              const pct = Math.round(Number(val));
              if (Number.isFinite(pct) && pct >= 1 && pct <= 99) found.add(pct);
            }
          }
        });
        return Array.from(found).sort((a, b) => b - a);
      });
    } catch {
      return [];
    }
  }

  // Bagian ini mengatur pembacaan dan penyimpanan profil boss ke data/boss-intel.json serta prediksi trigger.
  public static loadStore(filePath = DEFAULT_BOSS_INTEL_PATH): BossIntelStore {
    try {
      if (!fs.existsSync(filePath)) {
        return { version: 2, updatedAt: Date.now(), bosses: {} };
      }
      const parsed = JSON.parse(fs.readFileSync(filePath, 'utf-8'));
      if (parsed && typeof parsed === 'object' && parsed.bosses && typeof parsed.bosses === 'object') {
        const version = Number(parsed.version || 1);
        return {
          version: version >= 2 ? version : 1,
          updatedAt: Number(parsed.updatedAt || Date.now()),
          bosses: parsed.bosses,
        };
      }
    } catch {}
    return { version: 2, updatedAt: Date.now(), bosses: {} };
  }

  private static saveStore(store: BossIntelStore, filePath = DEFAULT_BOSS_INTEL_PATH): void {
    try {
      const dir = path.dirname(filePath);
      if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
      store.version = 2;
      store.updatedAt = Date.now();
      const tmp = `${filePath}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(store, null, 2), 'utf-8');
      fs.renameSync(tmp, filePath);
    } catch {}
  }

  public static listProfiles(filePath = DEFAULT_BOSS_INTEL_PATH): BossIntelProfile[] {
    const store = BossIntelService.loadStore(filePath);
    const resolveStatusList = (items: unknown): string[] => {
      if (!Array.isArray(items)) return [];
      const resolved: string[] = [];
      for (const raw of items) {
        const str = String(raw || '').trim();
        if (!str) continue;
        const label = /^\d+(?:_\d+)*$/.test(str) ? StatusCatalogService.getStatusDisplayName(str) : str;
        if (!resolved.includes(label)) resolved.push(label);
      }
      return resolved;
    };

    return Object.values(store.bosses)
      .map(profile => ({
        ...profile,
        triggers: Array.isArray(profile.triggers)
          ? profile.triggers.map(t => ({
              ...t,
              bossBuffs: resolveStatusList(t.bossBuffs),
              partyDebuffs: resolveStatusList(t.partyDebuffs),
            }))
          : [],
      }))
      .sort((a, b) => (b.lastSeenAt || 0) - (a.lastSeenAt || 0));
  }

  public static getProfile(bossKeyOrName: string, filePath = DEFAULT_BOSS_INTEL_PATH): BossIntelProfile | null {
    const key = String(bossKeyOrName || '').trim();
    if (!key) return null;
    const store = BossIntelService.loadStore(filePath);
    if (store.bosses[key]) return store.bosses[key];
    const lower = key.toLowerCase();
    return Object.values(store.bosses).find(p => p.name.toLowerCase() === lower) || null;
  }

  public static deleteProfile(bossKey: string, filePath = DEFAULT_BOSS_INTEL_PATH): boolean {
    const store = BossIntelService.loadStore(filePath);
    if (bossKey === 'all') {
      store.bosses = {};
      BossIntelService.saveStore(store, filePath);
      return true;
    }
    if (!store.bosses[bossKey]) return false;
    delete store.bosses[bossKey];
    BossIntelService.saveStore(store, filePath);
    return true;
  }

  /**
   * Finds the most imminent learned trigger or Charge Diamond attack with significant party damage
   * so Smart Full Auto can drink potions proactively before crossing lethal thresholds.
   */
  public static findUpcomingLethalTrigger(
    profile: BossIntelProfile | null,
    currentBossHpPct: number,
    currentRecast: number,
    recastMax: number,
    mode: BossMode
  ): BossTriggerStat | null {
    if (!profile || !Array.isArray(profile.triggers) || profile.triggers.length === 0) return null;

    // 1. Check upcoming HP triggers within the next 15% HP window
    const upcomingHpTriggers = profile.triggers
      .filter(
        t =>
          t.kind === 'HP_TRIGGER' &&
          t.hpTriggerPct !== null &&
          t.hpTriggerPct <= currentBossHpPct &&
          currentBossHpPct - t.hpTriggerPct <= 15 &&
          t.avgMaxCharHpDrop > 0
      )
      .sort((a, b) => (b.hpTriggerPct || 0) - (a.hpTriggerPct || 0));

    if (upcomingHpTriggers.length > 0) {
      return upcomingHpTriggers[0];
    }

    // 2. Check full-diamond Charge Attack if boss diamonds are currently full (recast counts DOWN to 1)
    if (BossIntelService.isBossDiamondsFull(currentRecast, recastMax)) {
      const targetKind: BossActionKind = mode === 'overdrive' ? 'CHARGE_DIAMOND_OVERDRIVE' : 'CHARGE_DIAMOND_NORMAL';
      const ctMatch =
        profile.triggers.find(t => t.kind === targetKind && t.avgMaxCharHpDrop > 0) ||
        profile.triggers.find(
          t => (t.kind === 'CHARGE_DIAMOND_NORMAL' || t.kind === 'CHARGE_DIAMOND_OVERDRIVE') && t.avgMaxCharHpDrop > 0
        );
      if (ctMatch) return ctMatch;
    }

    return null;
  }

  public beginBattle(payload: any, domMarkers: number[] = [], questId?: string | null): BossIntelProfile | null {
    const raidIdRaw = payload?.raid_id ?? payload?.status?.raid_id;
    const raidId = raidIdRaw !== undefined && raidIdRaw !== null && String(raidIdRaw).trim() !== ''
      ? String(raidIdRaw).trim()
      : null;

    const snap = BossIntelService.extractBossSnapshot(payload, questId, this.prevSnapshot);
    if (!snap) return null;

    const cleanMarkers = [
      ...snap.hpTriggerMarkers,
      ...domMarkers.filter(n => Number.isFinite(n) && n >= 1 && n <= 99),
    ];

    const isSameBattleResync = Boolean(
      this.prevSnapshot &&
      this.prevSnapshot.bossKey === snap.bossKey &&
      ((raidId && this.activeRaidId && raidId === this.activeRaidId) || snap.turn > this.prevSnapshot.turn)
    );

    if (isSameBattleResync && this.prevSnapshot) {
      const prevTurn = this.prevSnapshot.turn;
      // Mid-battle F5 reload resync (e.g. start.json on Turn 2+):
      // If the preceding attack response was skipped by F5 refresh timing, reconstruct the turn diff first.
      if (snap.turn > prevTurn && this.prevTurnRecorded < prevTurn) {
        this.observeTurnResponse(payload, 'attack', questId);
      }

      if (snap.turn === prevTurn) {
        this.turnStartHpPct = Math.max(this.turnStartHpPct ?? snap.hpPct, snap.hpPct);
      } else {
        this.turnStartHpPct = snap.hpPct;
        this.lastTurnEndHpPct = snap.hpPct;
        if (!this.prevTurnWasHpTrigger) {
          this.lastNonTriggerEndHpPct = snap.hpPct;
        }
      }

      this.activeBossKey = snap.bossKey;
      this.prevSnapshot = snap;

      const store = BossIntelService.loadStore(this.storePath);
      const profile = store.bosses[snap.bossKey];
      if (profile) {
        const mergedOfficial = new Set<number>([
          ...(profile.officialHpTriggerMarkers || []),
          ...cleanMarkers,
        ]);
        profile.officialHpTriggerMarkers = Array.from(mergedOfficial).sort((a, b) => b - a);
        profile.hpTriggerMarkers = computeHpTriggerMarkers(profile);
        profile.lastSeenAt = Date.now();
        store.bosses[snap.bossKey] = profile;
        BossIntelService.saveStore(store, this.storePath);
        return profile;
      }
    }

    this.activeBossKey = snap.bossKey;
    this.activeRaidId = raidId;
    this.prevSnapshot = snap;
    this.prevTurnRecorded = -1;
    this.firedMarkers.clear();
    this.firedTriggerKeys.clear();
    this.turnStartHpPct = snap.hpPct;
    this.lastTurnEndHpPct = snap.hpPct;
    this.lastNonTriggerEndHpPct = snap.hpPct;
    this.prevTurnWasHpTrigger = false;
    this.lastAttackFingerprint = null;
    this.lastObservedPostTurn = 0;

    const store = BossIntelService.loadStore(this.storePath);
    const existing = store.bosses[snap.bossKey];

    const profile: BossIntelProfile = existing || {
      bossKey: snap.bossKey,
      name: snap.name,
      level: snap.level,
      maxHp: snap.hpMax,
      recastMax: snap.recastMax,
      questId: questId || null,
      officialHpTriggerMarkers: [],
      hpTriggerMarkers: [],
      battlesObserved: 0,
      lastSeenAt: Date.now(),
      triggers: [],
      recentTurns: [],
    };

    profile.name = snap.name;
    if (snap.level) profile.level = snap.level;
    if (snap.hpMax > profile.maxHp) profile.maxHp = snap.hpMax;
    if (snap.recastMax > 0) profile.recastMax = snap.recastMax;
    if (questId) profile.questId = questId;
    const mergedOfficial = new Set<number>([
      ...(profile.officialHpTriggerMarkers || []),
      ...cleanMarkers,
    ]);
    profile.officialHpTriggerMarkers = Array.from(mergedOfficial).sort((a, b) => b - a);
    profile.hpTriggerMarkers = computeHpTriggerMarkers(profile);
    profile.lastSeenAt = Date.now();
    if (this.battleCountedForKey !== snap.bossKey || snap.turn <= 1) {
      profile.battlesObserved = (profile.battlesObserved || 0) + 1;
      this.battleCountedForKey = snap.bossKey;
    }

    store.bosses[snap.bossKey] = profile;
    BossIntelService.saveStore(store, this.storePath);
    return profile;
  }

  public mergeDomMarkers(markers: number[]): void {
    if (!this.activeBossKey || !Array.isArray(markers) || markers.length === 0) return;
    const store = BossIntelService.loadStore(this.storePath);
    const profile = store.bosses[this.activeBossKey];
    if (!profile) return;

    const mergedOfficial = new Set<number>([
      ...(profile.officialHpTriggerMarkers || []),
      ...markers.filter(n => Number.isFinite(n) && n >= 1 && n <= 99),
    ]);
    profile.officialHpTriggerMarkers = Array.from(mergedOfficial).sort((a, b) => b - a);
    profile.hpTriggerMarkers = computeHpTriggerMarkers(profile);
    profile.lastSeenAt = Date.now();
    store.bosses[this.activeBossKey] = profile;
    BossIntelService.saveStore(store, this.storePath);
  }

  public observeTurnResponse(payload: any, responseKind: 'attack' | 'ability' | 'summon', questId?: string | null): BossTurnRecord | null {
    const post = BossIntelService.extractBossSnapshot(payload, questId, this.prevSnapshot);
    if (!post) return null;

    if (!this.prevSnapshot || this.prevSnapshot.bossKey !== post.bossKey) {
      this.beginBattle(payload, [], questId);
      return null;
    }

    const pre = this.prevSnapshot;
    const recastMaxHint = pre.recastMax || post.recastMax || 0;
    const scenarioEvents = BossIntelService.parseEnemyScenarioEvents(payload?.scenario, recastMaxHint);

    // For skill/summon responses without a boss special action (including Repel reflect damage):
    // refresh live pre-attack HP/buffs/debuffs while keeping turnStartHpPct anchored at start-of-turn HP.
    if (responseKind !== 'attack' && !scenarioEvents.hasSpecialAction) {
      this.prevSnapshot = {
        ...pre,
        hp: post.hp,
        hpPct: post.hpPct,
        recast: post.recast,
        recastMax: post.recastMax || pre.recastMax,
        mode: post.mode,
        buffs: post.buffs,
        playerHps: post.playerHps,
        playerHpMaxs: post.playerHpMaxs,
        playerDebuffs: post.playerDebuffs,
      };
      return null;
    }

    const hasExplicitPayloadTurn = Boolean(payload?.status?.turn !== undefined || payload?.turn !== undefined);
    const turnJustPlayed = pre.turn;
    const attackFingerprint = [
      post.bossKey,
      hasExplicitPayloadTurn ? post.turn : 'noturn',
      post.hp,
      post.recast,
      scenarioEvents.hasSpecialAction ? 1 : 0,
      scenarioEvents.attackName || '',
      scenarioEvents.totalEnemyDamage,
      post.playerHps.join(','),
    ].join('|');

    // Deduplicate identical normal_attack_result.json deliveries from handleAttack() and telemetry listener
    if (responseKind === 'attack') {
      if (this.lastAttackFingerprint && this.lastAttackFingerprint === attackFingerprint) {
        return null;
      }
      if (hasExplicitPayloadTurn && post.turn <= this.lastObservedPostTurn) {
        return null;
      }
      if (!hasExplicitPayloadTurn && turnJustPlayed <= this.prevTurnRecorded) {
        return null;
      }
    }

    const store = BossIntelService.loadStore(this.storePath);
    const profile = store.bosses[post.bossKey] || this.beginBattle(payload, [], questId);
    if (!profile) return null;

    const effectiveTurnStart = Math.max(this.turnStartHpPct ?? pre.hpPct, this.lastTurnEndHpPct ?? pre.hpPct);
    const effectiveLastNonTrigger = this.lastNonTriggerEndHpPct ?? effectiveTurnStart;
    let hpPctAtSpecial: number | null = null;
    if (scenarioEvents.bossHpAtSpecial !== null && post.hpMax > 0) {
      const rawSpecialPct = Number(
        Math.min(100, Math.max(0, (scenarioEvents.bossHpAtSpecial / post.hpMax) * 100)).toFixed(2)
      );
      const ceiling = Math.max(pre.hpPct, effectiveTurnStart);
      if (rawSpecialPct >= post.hpPct && rawSpecialPct <= ceiling) {
        hpPctAtSpecial = rawSpecialPct;
      }
    }

    const classification = BossIntelService.classifyBossAction({
      hasSpecialAction: scenarioEvents.hasSpecialAction,
      hpPctBefore: pre.hpPct,
      hpPctAfter: post.hpPct,
      hpPctTurnStart: effectiveTurnStart,
      hpPctLastNonTrigger: effectiveLastNonTrigger,
      prevTurnWasHpTrigger: this.prevTurnWasHpTrigger,
      hasScenario: Array.isArray(payload?.scenario),
      knownMarkers: profile.hpTriggerMarkers,
      officialMarkers: profile.officialHpTriggerMarkers || [],
      firedMarkers: this.firedMarkers,
      firedTriggerKeys: this.firedTriggerKeys,
      existingTriggers: (profile.triggers || []).filter(t => t.kind === 'HP_TRIGGER'),
      attackName: scenarioEvents.attackName,
      hpPctAtSpecial,
      recastBefore: pre.recast,
      recastAfter: post.recast,
      recastMax: profile.recastMax || post.recastMax || pre.recastMax,
      recastResetToZero: scenarioEvents.recastResetToZero,
      recastResetToMax: scenarioEvents.recastResetToMax,
      mode: pre.mode,
    });

    const charHpDrops = [0, 0, 0, 0];
    const charHpDropPcts = [0, 0, 0, 0];
    let charDeaths = 0;
    for (let i = 0; i < 4; i++) {
      const beforeHp = pre.playerHps[i] || 0;
      const afterHp = post.playerHps[i] || 0;
      const maxHp = post.playerHpMaxs[i] || pre.playerHpMaxs[i] || 0;
      const drop = Math.max(0, beforeHp - afterHp);
      charHpDrops[i] = drop;
      charHpDropPcts[i] = maxHp > 0 ? Number(((drop / maxHp) * 100).toFixed(1)) : 0;
      if (beforeHp > 0 && afterHp === 0) {
        charDeaths++;
      }
    }

    const diffBuffs = post.buffs.filter(b => !pre.buffs.includes(b));
    const bossBuffsAdded = Array.from(new Set([...scenarioEvents.bossBuffsAdded, ...diffBuffs]));
    const diffDebuffs = post.playerDebuffs.filter(d => !pre.playerDebuffs.includes(d));
    const partyDebuffsAdded = Array.from(new Set([...scenarioEvents.partyDebuffsAdded, ...diffDebuffs]));

    const fallbackTotalFromHpDrops = charHpDrops.reduce((sum, v) => sum + v, 0);
    const totalEnemyDamage = Math.max(scenarioEvents.totalEnemyDamage, fallbackTotalFromHpDrops);
    const attackName =
      scenarioEvents.attackName ||
      (classification.kind === 'HP_TRIGGER'
        ? `HP Trigger ${classification.hpTriggerPct}%`
        : classification.kind === 'CHARGE_DIAMOND_OVERDRIVE'
          ? 'Charge Attack (Overdrive)'
          : classification.kind === 'CHARGE_DIAMOND_NORMAL'
            ? 'Charge Attack (Normal)'
            : 'Normal Attack');

    const turnRecord: BossTurnRecord = {
      ts: Date.now(),
      turn: pre.turn || post.turn,
      bossHpBeforePct: pre.hpPct,
      bossHpAfterPct: post.hpPct,
      recastBefore: pre.recast,
      recastAfter: post.recast,
      recastMax: profile.recastMax || post.recastMax || pre.recastMax,
      mode: pre.mode,
      kind: classification.kind,
      hpTriggerPct: classification.hpTriggerPct,
      attackName,
      totalEnemyDamage,
      charDamage: scenarioEvents.charDamage,
      charHpDrops,
      charHpDropPcts,
      charDeaths,
      bossBuffsAdded,
      partyDebuffsAdded,
    };

    const maxCharHpDrop = Math.max(...charHpDrops, 0);
    const maxCharHpDropPct = Math.max(...charHpDropPcts, 0);
    const targetStatKey =
      classification.kind === 'HP_TRIGGER'
        ? `HP_${classification.hpTriggerPct ?? 'X'}`
        : classification.kind === 'NORMAL_ATTACK'
          ? 'NORMAL_ATTACK'
          : `${classification.kind}_${attackName.toLowerCase().replace(/[^a-z0-9]+/g, '_')}`;

    let existingStat = classification.matchedTriggerKey
      ? profile.triggers.find(t => t.key === classification.matchedTriggerKey)
      : undefined;

    if (!existingStat) {
      const sameKeyStat = profile.triggers.find(t => t.key === targetStatKey);
      if (
        sameKeyStat &&
        (classification.kind !== 'HP_TRIGGER' || isGenericOrCompatibleAttackName(attackName, sameKeyStat.attackName))
      ) {
        existingStat = sameKeyStat;
      }
    }

    if (existingStat && existingStat.key !== targetStatKey && classification.kind === 'HP_TRIGGER') {
      const collision = profile.triggers.find(t => t !== existingStat && t.key === targetStatKey);
      if (collision && isGenericOrCompatibleAttackName(existingStat.attackName, collision.attackName)) {
        mergeBossTriggerStatInto(collision, existingStat);
        profile.triggers = profile.triggers.filter(t => t !== existingStat);
        existingStat = collision;
      } else if (!collision) {
        existingStat.key = targetStatKey;
        existingStat.hpTriggerPct = classification.hpTriggerPct;
      } else {
        const cleanAtk = attackName.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '');
        existingStat.key = cleanAtk ? `${targetStatKey}_${cleanAtk}` : `${targetStatKey}_alt`;
        existingStat.hpTriggerPct = classification.hpTriggerPct;
      }
    }

    if (!existingStat) {
      const uniqueKey = profile.triggers.some(t => t.key === targetStatKey)
        ? `${targetStatKey}_${attackName.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '') || Date.now()}`
        : targetStatKey;
      existingStat = {
        key: uniqueKey,
        kind: classification.kind,
        hpTriggerPct: classification.hpTriggerPct,
        attackName,
        occurrences: 0,
        avgTotalDamage: 0,
        maxTotalDamage: 0,
        avgMaxCharHpDrop: 0,
        maxCharHpDrop: 0,
        maxCharHpDropPct: 0,
        charDeaths: 0,
        bossBuffs: [],
        avgBossBuffCount: 0,
        partyDebuffs: [],
        lastObservedAt: Date.now(),
      };
      profile.triggers.push(existingStat);
    }

    if (classification.kind === 'HP_TRIGGER') {
      existingStat.hpTriggerPct = classification.hpTriggerPct;
      if (classification.lowerBoundPct !== undefined && classification.lowerBoundPct !== null) {
        existingStat.triggerBoundMinPct = Number(classification.lowerBoundPct.toFixed(2));
      }
      if (classification.upperBoundPct !== undefined && classification.upperBoundPct !== null) {
        existingStat.triggerBoundMaxPct = Number(classification.upperBoundPct.toFixed(2));
      }
      if (classification.isConfirmedMarker) {
        existingStat.isConfirmedMarker = true;
      }
    }

    const prevOcc = existingStat.occurrences;
    const nextOcc = prevOcc + 1;
    existingStat.occurrences = nextOcc;
    existingStat.avgTotalDamage = Math.round(((existingStat.avgTotalDamage * prevOcc) + totalEnemyDamage) / nextOcc);
    existingStat.maxTotalDamage = Math.max(existingStat.maxTotalDamage, totalEnemyDamage);
    existingStat.avgMaxCharHpDrop = Math.round(((existingStat.avgMaxCharHpDrop * prevOcc) + maxCharHpDrop) / nextOcc);
    existingStat.maxCharHpDrop = Math.max(existingStat.maxCharHpDrop, maxCharHpDrop);
    existingStat.maxCharHpDropPct = Math.max(existingStat.maxCharHpDropPct, maxCharHpDropPct);
    existingStat.charDeaths += charDeaths;
    existingStat.avgBossBuffCount = Number(
      (((existingStat.avgBossBuffCount * prevOcc) + bossBuffsAdded.length) / nextOcc).toFixed(1)
    );
    for (const b of bossBuffsAdded) {
      if (!existingStat.bossBuffs.includes(b)) existingStat.bossBuffs.push(b);
    }
    for (const d of partyDebuffsAdded) {
      if (!existingStat.partyDebuffs.includes(d)) existingStat.partyDebuffs.push(d);
    }
    if (scenarioEvents.attackName) existingStat.attackName = scenarioEvents.attackName;
    existingStat.lastObservedAt = Date.now();

    if (classification.kind === 'HP_TRIGGER') {
      if (classification.hpTriggerPct !== null) {
        this.firedMarkers.add(classification.hpTriggerPct);
      }
      if (classification.matchedTriggerKey) {
        this.firedTriggerKeys.add(classification.matchedTriggerKey);
      }
      this.firedTriggerKeys.add(existingStat.key);
    }
    profile.hpTriggerMarkers = computeHpTriggerMarkers(profile);

    profile.triggers.sort((a, b) => {
      const order = { HP_TRIGGER: 0, CHARGE_DIAMOND_OVERDRIVE: 1, CHARGE_DIAMOND_NORMAL: 2, NORMAL_ATTACK: 3 };
      if (order[a.kind] !== order[b.kind]) return order[a.kind] - order[b.kind];
      return (b.hpTriggerPct || 0) - (a.hpTriggerPct || 0);
    });

    profile.recentTurns = [...(profile.recentTurns || []), turnRecord].slice(-12);
    profile.lastSeenAt = Date.now();
    store.bosses[post.bossKey] = profile;
    BossIntelService.saveStore(store, this.storePath);

    if (classification.kind !== 'NORMAL_ATTACK') {
      const tag =
        classification.kind === 'HP_TRIGGER'
          ? `HP Trigger ${classification.hpTriggerPct}%`
          : classification.kind === 'CHARGE_DIAMOND_OVERDRIVE'
            ? 'Diamond Penuh (Overdrive)'
            : 'Diamond Penuh (Normal)';
      console.log(
        `[BossIntel] 🧠 ${post.name} [${tag}]: "${attackName}" | Dmg Musuh: ${totalEnemyDamage.toLocaleString()} | Max HP Turun: -${maxCharHpDrop.toLocaleString()} (${maxCharHpDropPct}%) | +${bossBuffsAdded.length} Buff, +${partyDebuffsAdded.length} Debuff`
      );
    }

    const nextBaselineTurn = responseKind === 'attack'
      ? Math.max(post.turn, turnJustPlayed + 1)
      : post.turn;
    this.prevSnapshot = { ...post, turn: nextBaselineTurn };
    if (responseKind === 'attack') {
      this.prevTurnRecorded = Math.max(this.prevTurnRecorded, turnJustPlayed);
      this.lastAttackFingerprint = attackFingerprint;
      if (hasExplicitPayloadTurn) {
        this.lastObservedPostTurn = Math.max(this.lastObservedPostTurn, post.turn);
      }
      this.turnStartHpPct = post.hpPct;
      this.lastTurnEndHpPct = post.hpPct;
      this.prevTurnWasHpTrigger = classification.kind === 'HP_TRIGGER';
      if (classification.kind !== 'HP_TRIGGER') {
        this.lastNonTriggerEndHpPct = post.hpPct;
      }
    }
    return turnRecord;
  }
}
