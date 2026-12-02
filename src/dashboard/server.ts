// src/dashboard/server.ts
// Peta file:
// - Tipe data & konstanta path: state job, jadwal kalender, akun, dan file konfigurasi
// - Lifetime stats & analytics: agregasi metrik run, kecepatan, win rate, dan distribusi klik
// - Calendar schedules: aturan penjadwalan otomatis berbasis tanggal dan jam
// - Accounts & environment settings: pengelolaan accounts.config.json, setting .env, dan template JSON
// - Process runner & macro recorder: start/stop proses bot per akun serta perekaman aksi CDP
// - CDP screencast hub & HTTP server (startDashboardServer): API REST, SSE real-time, dan preview browser
import Fastify, { FastifyRequest, FastifyReply } from 'fastify';
import fastifyCors from '@fastify/cors';
import fs from 'fs';
import path from 'path';
import net from 'net';
import { spawn, ChildProcess, execSync } from 'child_process';
import { fileURLToPath } from 'url';
import dotenv from 'dotenv';
import { AccountRegistry } from '../auth/account-registry.js';
import { CdpConnectionManager } from '../cdp-connection.js';
import { validateWorkflowTemplate } from '../templates/template-schema.js';
import { getCategorizedRaidCatalog } from '../domain/assist/search-raid.catalog.js';
import {
  isCaptchaInspectableTargetUrl,
  isCaptchaDetectedLogLine,
  isCaptchaResolvedLogLine,
  collectUniqueCaptchaEventTimestamps,
  CAPTCHA_INSPECT_EXPRESSION,
  buildCaptchaSubmitExpression,
} from './captcha-panel.helper.js';
import {
  BossIntelService,
  detectVikalaSkill2Form,
  StatusCatalogService,
  GbfWikiStatusService,
  RaidStickerCatalogService,
  sanitizeStickerImageName,
  normalizeStatusId,
} from '../engines/universal/index.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '../..');
const TEMPLATES_DIR = path.join(ROOT_DIR, 'templates');
const LOGS_DIR = path.join(ROOT_DIR, 'logs');
const ENV_PATH = path.join(ROOT_DIR, '.env');
const ACCOUNT_SETTINGS_PATH = path.join(ROOT_DIR, 'data', 'dashboard-account-settings.json');
const ACCOUNT_STATS_PATH = path.join(ROOT_DIR, 'data', 'dashboard-account-stats.json');
const CALENDAR_SCHEDULES_PATH = path.join(ROOT_DIR, 'data', 'dashboard-calendar-schedules.json');
const ACCOUNTS_CONFIG_PATH = path.join(ROOT_DIR, 'accounts.config.json');
const DASHBOARD_HTML_PATH = path.join(ROOT_DIR, 'public', 'dashboard.html');

export interface LogEntry {
  id: number;
  ts: number;
  accountId: string; // specific accountId (e.g. 'acc1') or 'all' for global system messages
  stream: 'stdout' | 'stderr' | 'system';
  text: string;
}

export interface ActiveJobState {
  running: boolean;
  kind: 'workflow' | 'daily' | 'daily-host' | 'setup' | null;
  accountId: string;
  templateId: string | null;
  runs: number | null; // 0 = infinite
  durationMinutes: number | null;
  stopAt: number | null;
  finishingAfterRun: boolean;
  windowed: boolean;
  pid: number | null;
  startedAt: number | null;
  finishedAt: number | null;
  exitCode: number | null;
  currentRun: number;
  completedRuns: number;
  lastEnemyLine: string | null;
  lastHonors: string | null;
  captchaDetected: boolean;
}

export interface ScheduledJobState {
  active: boolean;
  scheduledAt: number | null;
  kind: 'workflow' | 'daily' | 'daily-host' | null;
  accountId: string;
  templateId: string | null;
  runs: number; // 0 = infinite
  durationMinutes: number;
  windowed: boolean;
}

export interface ServerClockInfo {
  nowMs: number;
  iso: string;
  dateKey: string;
  timeStr: string;
  dateLabelId: string;
  shortDateLabelId: string;
  timezone: string;
  utcOffsetMinutes: number;
  utcOffsetLabel: string;
}

export interface CalendarScheduleRule {
  id: string;
  accountId: string;
  kind: 'workflow' | 'daily' | 'daily-host';
  templateId: string;
  label: string;
  startDate: string;
  endDate: string;
  startTime: string;
  endTime: string;
  daysOfWeek: number[];
  runs: number;
  windowed: boolean;
  cpuDiet: boolean;
  autoCatchUp: boolean;
  enabled: boolean;
  createdAt: number;
  lastTriggeredDateKey: string | null;
  lastTriggeredAt: number | null;
}

export interface EditableSettings {
  SPEED_PROFILE: 'stealth' | 'fast' | 'turbo';
  EXECUTION_MODE: 'hybrid' | 'dom';
  ANIMATION_SPEEDUP_ENABLED: boolean;
  ANIMATION_SPEEDUP_SCALE: number;
  TICKER_FPS: number;
  ANIMATION_UNLOCK_LOCKS: boolean;
  AUTO_MUTE_GAME: boolean;
  AUTO_RAID_STICKER: boolean;
  RAID_STICKER_SLOT: number;
  RAID_STICKER_ID: string;
  LAST_TEMPLATE_ID?: string;
}

export interface CaptchaStatEvent {
  ts: number;
  runsSincePrev: number;
  activeMsSincePrev: number;
  templateId: string | null;
}

export interface AccountClickStats {
  totalClicks: number;
  hybridClicks: number;
  domClicks: number;
  sumOffsetDist: number;
  offsetCount: number;
  viewportWidth: number;
  viewportHeight: number;
  lastClickAt?: number | null;
  /** Ring buffer of last 1,500 clicks: [xNorm (0..1), yNorm (0..1), dxPx, dyPx, isHybrid (1|0)] */
  recentPoints: Array<[number, number, number, number, number]>;
}

export interface AccountLifetimeStats {
  totalSessions: number;
  totalRuns: number;
  totalActiveMs: number;
  totalCaptchas: number;
  runsSinceLastCaptcha: number;
  activeMsSinceLastCaptcha: number;
  lastCaptchaAt: number | null;
  lastRunAt: number | null;
  captchaEvents: CaptchaStatEvent[];
  clickStats: AccountClickStats;
  seededFromLogs?: boolean;
}

const MAX_LOG_LINES = 500;
const MAX_CLICK_POINTS = 1500;
const CLICK_TELEMETRY_PREFIX = '__GBF_CLICK__';
let nextLogId = 1;
const logBuffers = new Map<string, LogEntry[]>();
const activeProcs = new Map<string, ChildProcess>();
const durationTimers = new Map<string, ReturnType<typeof setTimeout>>();
const scheduleTickers = new Map<string, ReturnType<typeof setInterval>>();
const clickFlushTimers = new Map<string, ReturnType<typeof setTimeout>>();
const clickBroadcastTimers = new Map<string, ReturnType<typeof setTimeout>>();
const jobStates = new Map<string, ActiveJobState>();
const scheduleStates = new Map<string, ScheduledJobState>();
const statsCache = new Map<string, AccountLifetimeStats>();
const sseClients = new Set<FastifyReply>();
let statsInitialized = false;
let calendarSchedules: CalendarScheduleRule[] = [];
let calendarSchedulesLoaded = false;
let calendarSchedulerTimer: ReturnType<typeof setInterval> | null = null;

// Bagian ini mengatur inisialisasi dan persistensi statistik klik serta metrik lifetime akun.
function createEmptyClickStats(): AccountClickStats {
  return {
    totalClicks: 0,
    hybridClicks: 0,
    domClicks: 0,
    sumOffsetDist: 0,
    offsetCount: 0,
    viewportWidth: 600,
    viewportHeight: 960,
    lastClickAt: null,
    recentPoints: [],
  };
}

function normalizeClickStats(raw: any): AccountClickStats {
  const base = createEmptyClickStats();
  if (!raw || typeof raw !== 'object') return base;
  const pts: Array<[number, number, number, number, number]> = [];
  if (Array.isArray(raw.recentPoints)) {
    for (const item of raw.recentPoints.slice(-MAX_CLICK_POINTS)) {
      if (Array.isArray(item) && item.length >= 2) {
        const xn = Number(item[0]);
        const yn = Number(item[1]);
        const dx = Number(item[2] ?? 0);
        const dy = Number(item[3] ?? 0);
        const isHybrid = item.length >= 5 ? (Number(item[4]) === 0 ? 0 : 1) : 1;
        if (Number.isFinite(xn) && Number.isFinite(yn)) {
          pts.push([
            Math.max(0, Math.min(1, xn)),
            Math.max(0, Math.min(1, yn)),
            Number.isFinite(dx) ? dx : 0,
            Number.isFinite(dy) ? dy : 0,
            isHybrid,
          ]);
        }
      }
    }
  }
  return {
    totalClicks: Math.max(0, Number(raw.totalClicks || 0) || 0),
    hybridClicks: Math.max(0, Number(raw.hybridClicks || 0) || 0),
    domClicks: Math.max(0, Number(raw.domClicks || 0) || 0),
    sumOffsetDist: Math.max(0, Number(raw.sumOffsetDist || 0) || 0),
    offsetCount: Math.max(0, Number(raw.offsetCount || 0) || 0),
    viewportWidth: Math.max(100, Number(raw.viewportWidth || 600) || 600),
    viewportHeight: Math.max(100, Number(raw.viewportHeight || 960) || 960),
    lastClickAt: typeof raw.lastClickAt === 'number' ? raw.lastClickAt : null,
    recentPoints: pts,
  };
}

function createEmptyAccountStats(): AccountLifetimeStats {
  return {
    totalSessions: 0,
    totalRuns: 0,
    totalActiveMs: 0,
    totalCaptchas: 0,
    runsSinceLastCaptcha: 0,
    activeMsSinceLastCaptcha: 0,
    lastCaptchaAt: null,
    lastRunAt: null,
    captchaEvents: [],
    clickStats: createEmptyClickStats(),
    seededFromLogs: true,
  };
}

function persistAllAccountStats(): void {
  try {
    const dir = path.dirname(ACCOUNT_STATS_PATH);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    const out: Record<string, AccountLifetimeStats> = {};
    for (const [id, st] of statsCache.entries()) {
      out[id] = st;
    }
    fs.writeFileSync(ACCOUNT_STATS_PATH, JSON.stringify(out, null, 2) + '\n', 'utf-8');
  } catch {}
}

function seedStatsFromExistingLogs(): void {
  if (!fs.existsSync(LOGS_DIR)) return;
  let files: string[] = [];
  try {
    files = fs.readdirSync(LOGS_DIR).filter(f => f.startsWith('workflow-') && f.endsWith('.jsonl')).sort();
  } catch {
    return;
  }

  for (const file of files) {
    try {
      const content = fs.readFileSync(path.join(LOGS_DIR, file), 'utf-8');
      const lines = content.split(/\r?\n/);
      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        let rec: any;
        try {
          rec = JSON.parse(trimmed);
        } catch {
          continue;
        }
        const accId = String(rec.accountId || '').trim();
        if (!accId) continue;
        let st = statsCache.get(accId);
        if (!st) {
          st = createEmptyAccountStats();
          statsCache.set(accId, st);
        }
        const durMs = Math.max(0, Number(rec.durationMs || 0) || 0);
        const ts = rec.timestamp ? Date.parse(rec.timestamp) : 0;
        if (Number(rec.runNumber) === 1) {
          st.totalSessions += 1;
        }
        if (String(rec.status || '').toUpperCase() === 'CAPTCHA') {
          st.totalCaptchas += 1;
          st.captchaEvents.push({
            ts: Number.isFinite(ts) && ts > 0 ? ts : Date.now(),
            runsSincePrev: st.runsSinceLastCaptcha,
            activeMsSincePrev: st.activeMsSinceLastCaptcha,
            templateId: rec.templateName || null,
          });
          if (st.captchaEvents.length > 100) st.captchaEvents = st.captchaEvents.slice(-100);
          st.lastCaptchaAt = Number.isFinite(ts) && ts > 0 ? ts : st.lastCaptchaAt;
          st.runsSinceLastCaptcha = 0;
          st.activeMsSinceLastCaptcha = 0;
        } else {
          st.totalRuns += 1;
          st.totalActiveMs += durMs;
          st.runsSinceLastCaptcha += 1;
          st.activeMsSinceLastCaptcha += durMs;
          if (Number.isFinite(ts) && ts > (st.lastRunAt || 0)) {
            st.lastRunAt = ts;
          }
        }
      }
    } catch {}
  }
}

function ensureStatsLoaded(): void {
  if (statsInitialized) return;
  statsInitialized = true;

  if (fs.existsSync(ACCOUNT_STATS_PATH)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(ACCOUNT_STATS_PATH, 'utf-8'));
      if (parsed && typeof parsed === 'object') {
        for (const [id, raw] of Object.entries(parsed)) {
          const base = createEmptyAccountStats();
          const r = (raw as any) || {};
          statsCache.set(id, {
            ...base,
            totalSessions: Math.max(0, Number(r.totalSessions || 0) || 0),
            totalRuns: Math.max(0, Number(r.totalRuns || 0) || 0),
            totalActiveMs: Math.max(0, Number(r.totalActiveMs || 0) || 0),
            totalCaptchas: Math.max(0, Number(r.totalCaptchas || 0) || 0),
            runsSinceLastCaptcha: Math.max(0, Number(r.runsSinceLastCaptcha || 0) || 0),
            activeMsSinceLastCaptcha: Math.max(0, Number(r.activeMsSinceLastCaptcha || 0) || 0),
            lastCaptchaAt: typeof r.lastCaptchaAt === 'number' ? r.lastCaptchaAt : null,
            lastRunAt: typeof r.lastRunAt === 'number' ? r.lastRunAt : null,
            captchaEvents: Array.isArray(r.captchaEvents) ? r.captchaEvents.slice(-100) : [],
            clickStats: normalizeClickStats(r.clickStats),
            seededFromLogs: true,
          });
        }
      }
    } catch {}
  } else {
    seedStatsFromExistingLogs();
    persistAllAccountStats();
  }
}

function getOrCreateAccountStats(accountId: string): AccountLifetimeStats {
  ensureStatsLoaded();
  let st = statsCache.get(accountId);
  if (!st) {
    st = createEmptyAccountStats();
    statsCache.set(accountId, st);
  }
  return st;
}

function getAllStatsRecord(): Record<string, AccountLifetimeStats> {
  ensureStatsLoaded();
  const accounts = AccountRegistry.loadAccounts();
  for (const acc of accounts) {
    getOrCreateAccountStats(acc.id);
  }
  const out: Record<string, AccountLifetimeStats> = {};
  for (const [id, st] of statsCache.entries()) {
    out[id] = st;
  }
  return out;
}

function recordSessionStartStat(accountId: string): void {
  const st = getOrCreateAccountStats(accountId);
  st.totalSessions += 1;
  persistAllAccountStats();
  invalidateAnalyticsCache();
  broadcastEvent('stats', { accountId, stats: st, statsByAccount: getAllStatsRecord() });
}

function recordRunCompletedStat(accountId: string, durationMs: number): void {
  const st = getOrCreateAccountStats(accountId);
  const safeDur = Math.max(0, Math.round(durationMs));
  st.totalRuns += 1;
  st.totalActiveMs += safeDur;
  st.runsSinceLastCaptcha += 1;
  st.activeMsSinceLastCaptcha += safeDur;
  st.lastRunAt = Date.now();
  persistAllAccountStats();
  invalidateAnalyticsCache();
  broadcastEvent('stats', { accountId, stats: st, statsByAccount: getAllStatsRecord() });
}

function recordCaptchaStat(accountId: string, templateId: string | null): void {
  const st = getOrCreateAccountStats(accountId);
  const now = Date.now();
  // Deduplicate multiple log lines from the same CAPTCHA screen (60s cooldown)
  if (st.lastCaptchaAt && now - st.lastCaptchaAt < 60_000) {
    return;
  }
  st.totalCaptchas += 1;
  st.captchaEvents.push({
    ts: now,
    runsSincePrev: st.runsSinceLastCaptcha,
    activeMsSincePrev: st.activeMsSinceLastCaptcha,
    templateId,
  });
  if (st.captchaEvents.length > 100) {
    st.captchaEvents = st.captchaEvents.slice(-100);
  }
  st.lastCaptchaAt = now;
  st.runsSinceLastCaptcha = 0;
  st.activeMsSinceLastCaptcha = 0;
  persistAllAccountStats();
  invalidateAnalyticsCache();
  broadcastEvent('stats', { accountId, stats: st, statsByAccount: getAllStatsRecord() });
}

interface AnalyticsHourlyBucket {
  hourKey: string;
  hourLabel: string;
  runs: number;
  success: number;
  failed: number;
  captcha: number;
  avgDurationSec: number;
}

interface AnalyticsDailyBucket {
  dateKey: string;
  dateLabel: string;
  runs: number;
  success: number;
  failed: number;
  captcha: number;
  activeMs: number;
  activeMin: number;
}

interface AnalyticsDurationPoint {
  runNumber: number;
  timeStr: string;
  durationSec: number;
  status: string;
  templateName: string;
  ts: number;
}

interface AnalyticsPresetRow {
  name: string;
  runs: number;
  avgDurationSec: number;
  successRatePct: number;
  pct: number;
}

interface AccountAnalyticsPayload {
  accountId: string;
  summary: {
    totalRuns: number;
    todayRuns: number;
    todayActiveMs: number;
    lastHourRuns: number;
    paceRunsPerHour: number;
    avgCycleSec: number;
    avgDurationSec: number;
    fastestDurationSec: number;
    winRatePct: number | null;
    totalActiveMs: number;
    totalSessions: number;
    totalCaptchas: number;
    runsSinceLastCaptcha: number;
    activeMsSinceLastCaptcha: number;
    lastCaptchaAt: number | null;
    lastRunAt: number | null;
  };
  outcomes: {
    success: number;
    failed: number;
    captcha: number;
    total: number;
  };
  hourly24h: AnalyticsHourlyBucket[];
  daily7d: AnalyticsDailyBucket[];
  recentDurations: AnalyticsDurationPoint[];
  presetBreakdown: AnalyticsPresetRow[];
}

interface AccountComparisonRow {
  id: string;
  name: string;
  running: boolean;
  cdpPort: number;
  todayRuns: number;
  totalRuns: number;
  totalActiveMs: number;
  avgDurationSec: number;
  totalCaptchas: number;
  winRatePct: number | null;
}

interface AnalyticsResponse {
  generatedAt: number;
  byAccount: Record<string, AccountAnalyticsPayload>;
  accountComparison: AccountComparisonRow[];
  totals: {
    todayRuns: number;
    totalRuns: number;
    totalActiveMs: number;
    totalCaptchas: number;
    runningAccounts: number;
    totalAccounts: number;
  };
}

let analyticsCache: { builtAt: number; data: AnalyticsResponse } | null = null;

function invalidateAnalyticsCache(): void {
  analyticsCache = null;
}

const SHORT_MONTH_NAMES_ID = ['Jan', 'Feb', 'Mar', 'Apr', 'Mei', 'Jun', 'Jul', 'Agu', 'Sep', 'Okt', 'Nov', 'Des'];
const DAY_NAMES_ID = ['Minggu', 'Senin', 'Selasa', 'Rabu', 'Kamis', 'Jumat', 'Sabtu'];
const SHORT_DAY_NAMES_ID = ['Min', 'Sen', 'Sel', 'Rab', 'Kam', 'Jum', 'Sab'];

function toLocalDateKey(d: Date): string {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

function toLocalHourKey(d: Date): string {
  const dateKey = toLocalDateKey(d);
  const hh = String(d.getHours()).padStart(2, '0');
  return `${dateKey}T${hh}`;
}

function formatDateShortId(d: Date): string {
  return `${d.getDate()} ${SHORT_MONTH_NAMES_ID[d.getMonth()] || ''}`;
}

// Bagian ini mengatur jam server, utilitas tanggal lokal, dan pengelolaan aturan jadwal kalender.
function getServerClockInfo(nowMs = Date.now()): ServerClockInfo {
  const d = new Date(nowMs);
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  const ss = String(d.getSeconds()).padStart(2, '0');
  const dayIdx = d.getDay();
  const shortMonth = SHORT_MONTH_NAMES_ID[d.getMonth()] || '';
  const offsetMin = -d.getTimezoneOffset();
  const sign = offsetMin >= 0 ? '+' : '-';
  const absOffset = Math.abs(offsetMin);
  const offH = String(Math.floor(absOffset / 60)).padStart(2, '0');
  const offM = String(absOffset % 60).padStart(2, '0');
  let timezone = 'Local';
  try {
    timezone = Intl.DateTimeFormat().resolvedOptions().timeZone || 'Local';
  } catch {}
  return {
    nowMs,
    iso: d.toISOString(),
    dateKey: toLocalDateKey(d),
    timeStr: `${hh}:${mm}:${ss}`,
    dateLabelId: `${DAY_NAMES_ID[dayIdx] || ''}, ${d.getDate()} ${shortMonth} ${d.getFullYear()}`,
    shortDateLabelId: `${SHORT_DAY_NAMES_ID[dayIdx] || ''}, ${d.getDate()} ${shortMonth} ${d.getFullYear()}`,
    timezone,
    utcOffsetMinutes: offsetMin,
    utcOffsetLabel: `UTC${sign}${offH}:${offM}`,
  };
}

function isValidDateKey(s: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  const [y, m, d] = s.split('-').map(Number);
  const dt = new Date(y, m - 1, d, 12, 0, 0, 0);
  return dt.getFullYear() === y && dt.getMonth() === m - 1 && dt.getDate() === d;
}

function parseTimeToMinutes(s: string): number | null {
  const m = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(s.trim());
  if (!m) return null;
  return Number(m[1]) * 60 + Number(m[2]);
}

function computeWindowDurationMinutes(startTime: string, endTime: string): number {
  const startMin = parseTimeToMinutes(startTime);
  const endMin = parseTimeToMinutes(endTime);
  if (startMin === null || endMin === null) return 0;
  if (endMin > startMin) return endMin - startMin;
  if (endMin < startMin) return 1440 - startMin + endMin;
  return 0;
}

function parseLocalDateKeyAtMinutes(dateKey: string, totalMinutes: number): number {
  const [y, m, d] = dateKey.split('-').map(Number);
  const hh = Math.floor(totalMinutes / 60);
  const mm = totalMinutes % 60;
  return new Date(y, m - 1, d, hh, mm, 0, 0).getTime();
}

function normalizeCalendarScheduleRule(raw: any): CalendarScheduleRule | null {
  if (!raw || typeof raw !== 'object') return null;
  const id = String(raw.id || '').trim();
  const accountId = String(raw.accountId || '').trim();
  const startDate = String(raw.startDate || '').trim();
  const endDate = String(raw.endDate || '').trim();
  const startTime = String(raw.startTime || '').trim();
  const endTime = String(raw.endTime || '').trim();
  if (!id || !accountId || !isValidDateKey(startDate) || !isValidDateKey(endDate)) return null;
  if (computeWindowDurationMinutes(startTime, endTime) <= 0) return null;
  const kind: 'workflow' | 'daily' | 'daily-host' =
    raw.kind === 'daily' || raw.kind === 'daily-host' ? raw.kind : 'workflow';
  const rawDays: unknown[] = Array.isArray(raw.daysOfWeek) ? raw.daysOfWeek : [0, 1, 2, 3, 4, 5, 6];
  const daysOfWeek: number[] = Array.from(
    new Set(rawDays.map((v: unknown) => Number(v)).filter((n: number) => Number.isInteger(n) && n >= 0 && n <= 6))
  ).sort((a: number, b: number) => a - b);
  return {
    id,
    accountId,
    kind,
    templateId: String(raw.templateId || (kind === 'workflow' ? '' : kind)).trim(),
    label: String(raw.label || raw.templateId || 'Jadwal Bot').trim(),
    startDate,
    endDate,
    startTime,
    endTime,
    daysOfWeek: daysOfWeek.length > 0 ? daysOfWeek : [0, 1, 2, 3, 4, 5, 6],
    runs: Math.max(0, Math.floor(Number(raw.runs || 0) || 0)),
    windowed: typeof raw.windowed === 'boolean' ? raw.windowed : true,
    cpuDiet: Boolean(raw.cpuDiet),
    autoCatchUp: typeof raw.autoCatchUp === 'boolean' ? raw.autoCatchUp : true,
    enabled: typeof raw.enabled === 'boolean' ? raw.enabled : true,
    createdAt: Number(raw.createdAt || Date.now()) || Date.now(),
    lastTriggeredDateKey: typeof raw.lastTriggeredDateKey === 'string' ? raw.lastTriggeredDateKey : null,
    lastTriggeredAt: typeof raw.lastTriggeredAt === 'number' ? raw.lastTriggeredAt : null,
  };
}

function ensureCalendarSchedulesLoaded(): void {
  if (calendarSchedulesLoaded) return;
  calendarSchedulesLoaded = true;
  if (!fs.existsSync(CALENDAR_SCHEDULES_PATH)) {
    calendarSchedules = [];
    return;
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(CALENDAR_SCHEDULES_PATH, 'utf-8'));
    const list: unknown[] = Array.isArray(parsed) ? parsed : (Array.isArray(parsed?.rules) ? parsed.rules : []);
    calendarSchedules = list
      .map((item: unknown) => normalizeCalendarScheduleRule(item))
      .filter((x: CalendarScheduleRule | null): x is CalendarScheduleRule => Boolean(x));
  } catch {
    calendarSchedules = [];
  }
}

function persistCalendarSchedules(): void {
  try {
    const dir = path.dirname(CALENDAR_SCHEDULES_PATH);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(CALENDAR_SCHEDULES_PATH, JSON.stringify(calendarSchedules, null, 2) + '\n', 'utf-8');
  } catch {}
}

function getCalendarSchedules(): CalendarScheduleRule[] {
  ensureCalendarSchedulesLoaded();
  return calendarSchedules;
}

function getAllCheckpointsRecord(): Record<string, any> {
  const accounts = AccountRegistry.loadAccounts();
  const out: Record<string, any> = {};
  const now = Date.now();
  for (const acc of accounts) {
    const safeId = String(acc.id || 'acc1').replace(/[^a-zA-Z0-9_-]/g, '') || 'acc1';
    const cpPath = path.join(ROOT_DIR, 'data', `workflow-checkpoint-${safeId}.json`);
    if (!fs.existsSync(cpPath)) continue;
    try {
      const parsed = JSON.parse(fs.readFileSync(cpPath, 'utf-8'));
      if (parsed && parsed.status === 'IN_BATTLE' && now - Number(parsed.updatedAt || 0) < 12 * 3600_000) {
        out[acc.id] = parsed;
      }
    } catch {}
  }
  return out;
}

// Bagian ini mengatur pembacaan/penulisan accounts.config.json, sanitasi ID, dan default port akun baru.
function loadRawAccountsConfig(): any[] {
  if (!fs.existsSync(ACCOUNTS_CONFIG_PATH)) return [];
  try {
    const parsed = JSON.parse(fs.readFileSync(ACCOUNTS_CONFIG_PATH, 'utf-8'));
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function saveRawAccountsConfig(list: any[]): void {
  fs.writeFileSync(ACCOUNTS_CONFIG_PATH, JSON.stringify(list, null, 2) + '\n', 'utf-8');
}

function sanitizeAccountId(raw: string): string | null {
  const cleaned = raw.trim().toLowerCase();
  if (!/^[a-z0-9][a-z0-9_-]{0,30}$/.test(cleaned)) return null;
  return cleaned;
}

function isPlaceholderCred(val?: string): boolean {
  const s = String(val || '').trim();
  if (!s) return true;
  return /example\.com|your-acc/i.test(s);
}

function computeNextAccountDefaults(rawList: any[]): { nextId: string; nextPort: number } {
  const usedIds = new Set(rawList.map(a => String(a?.id || '').toLowerCase()));
  const usedPorts = new Set(rawList.map(a => Number(a?.cdpPort || 0)));
  let idx = 1;
  while (usedIds.has(`acc${idx}`)) idx++;
  let port = 9225;
  while (usedPorts.has(port)) port++;
  return { nextId: `acc${idx}`, nextPort: port };
}

// Bagian ini mengatur agregasi metrik analitik (run per jam/hari, kecepatan rata-rata, win rate, dan preset).
function buildAnalyticsSnapshot(): AnalyticsResponse {
  const now = Date.now();
  if (analyticsCache && now - analyticsCache.builtAt < 3000) {
    const cached = analyticsCache.data;
    let runningCount = 0;
    const updatedComparison = cached.accountComparison.map(row => {
      const liveJob = jobStates.get(row.id);
      const isRunning = Boolean(liveJob && liveJob.running);
      if (isRunning) runningCount += 1;
      return { ...row, running: isRunning };
    });
    return {
      ...cached,
      accountComparison: updatedComparison,
      totals: {
        ...cached.totals,
        runningAccounts: runningCount,
      },
    };
  }

  const accounts = AccountRegistry.loadAccounts();
  const allStats = getAllStatsRecord();

  // Build rolling 24h and 7d key skeletons in local time
  const hourKeys: Array<{ hourKey: string; hourLabel: string }> = [];
  const nowDate = new Date(now);
  const currentHourStart = new Date(
    nowDate.getFullYear(),
    nowDate.getMonth(),
    nowDate.getDate(),
    nowDate.getHours(),
    0,
    0,
    0
  );
  for (let i = 23; i >= 0; i--) {
    const d = new Date(currentHourStart.getTime() - i * 3600_000);
    hourKeys.push({
      hourKey: toLocalHourKey(d),
      hourLabel: `${String(d.getHours()).padStart(2, '0')}:00`,
    });
  }
  const hourKeySet = new Set(hourKeys.map(h => h.hourKey));

  const dayKeys: Array<{ dateKey: string; dateLabel: string }> = [];
  const todayStart = new Date(nowDate.getFullYear(), nowDate.getMonth(), nowDate.getDate(), 0, 0, 0, 0);
  for (let i = 6; i >= 0; i--) {
    const d = new Date(todayStart.getTime() - i * 86400_000);
    dayKeys.push({
      dateKey: toLocalDateKey(d),
      dateLabel: formatDateShortId(d),
    });
  }
  const dayKeySet = new Set(dayKeys.map(d => d.dateKey));
  const todayKey = dayKeys[dayKeys.length - 1]?.dateKey || toLocalDateKey(nowDate);

  interface AccAccumulator {
    hourly: Map<string, { runs: number; success: number; failed: number; captcha: number; durSum: number; durCount: number }>;
    daily: Map<string, { runs: number; success: number; failed: number; captcha: number; activeMs: number }>;
    presets: Map<string, { runs: number; success: number; durSum: number; durCount: number }>;
    durations: AnalyticsDurationPoint[];
    lastHourRuns: number;
    todayRuns: number;
    todayActiveMs: number;
    loggedRuns: number;
    allDurSum: number;
    allDurCount: number;
    outcomes: { success: number; failed: number; captcha: number };
    captchaTimestamps: number[];
  }

  const accMap = new Map<string, AccAccumulator>();
  const getOrCreateAcc = (accountId: string): AccAccumulator => {
    let acc = accMap.get(accountId);
    if (!acc) {
      acc = {
        hourly: new Map(),
        daily: new Map(),
        presets: new Map(),
        durations: [],
        lastHourRuns: 0,
        todayRuns: 0,
        todayActiveMs: 0,
        loggedRuns: 0,
        allDurSum: 0,
        allDurCount: 0,
        outcomes: { success: 0, failed: 0, captcha: 0 },
        captchaTimestamps: [],
      };
      accMap.set(accountId, acc);
    }
    return acc;
  };

  for (const a of accounts) {
    getOrCreateAcc(a.id);
  }
  for (const id of Object.keys(allStats)) {
    getOrCreateAcc(id);
  }

  if (fs.existsSync(LOGS_DIR)) {
    let files: string[] = [];
    try {
      files = fs.readdirSync(LOGS_DIR).filter(f => f.startsWith('workflow-') && f.endsWith('.jsonl')).sort();
    } catch {
      files = [];
    }

    for (const file of files) {
      try {
        const content = fs.readFileSync(path.join(LOGS_DIR, file), 'utf-8');
        const lines = content.split(/\r?\n/);
        for (const line of lines) {
          const trimmed = line.trim();
          if (!trimmed) continue;
          let rec: any;
          try {
            rec = JSON.parse(trimmed);
          } catch {
            continue;
          }
          const accId = String(rec.accountId || '').trim();
          if (!accId) continue;

          const acc = getOrCreateAcc(accId);
          const status = String(rec.status || 'SUCCESS').toUpperCase();
          const isCaptcha = status === 'CAPTCHA';
          const isSuccess = status === 'SUCCESS';
          const isFailed = !isCaptcha && !isSuccess;
          const durMs = Math.max(0, Number(rec.durationMs || 0) || 0);
          const ts = rec.timestamp ? Date.parse(rec.timestamp) : 0;
          const validTs = Number.isFinite(ts) && ts > 0;
          const templateName = String(rec.templateName || 'Workflow').trim() || 'Workflow';

          if (isCaptcha) {
            acc.outcomes.captcha += 1;
            if (validTs) acc.captchaTimestamps.push(ts);
          } else if (isSuccess) acc.outcomes.success += 1;
          else acc.outcomes.failed += 1;

          if (!isCaptcha) {
            acc.loggedRuns += 1;
            if (durMs > 0) {
              acc.allDurSum += durMs;
              acc.allDurCount += 1;
            }
            const pRow = acc.presets.get(templateName) || { runs: 0, success: 0, durSum: 0, durCount: 0 };
            pRow.runs += 1;
            if (isSuccess) pRow.success += 1;
            if (durMs > 0) {
              pRow.durSum += durMs;
              pRow.durCount += 1;
            }
            acc.presets.set(templateName, pRow);

            if (validTs && durMs >= 1000) {
              acc.durations.push({
                runNumber: Math.max(0, Number(rec.runNumber || 0) || 0),
                timeStr: String(rec.timeStr || ''),
                durationSec: Number((durMs / 1000).toFixed(1)),
                status,
                templateName,
                ts,
              });
            }
          }

          if (validTs) {
            const d = new Date(ts);
            const hKey = toLocalHourKey(d);
            const dKey = toLocalDateKey(d);

            if (!isCaptcha && now - ts <= 3600_000) {
              acc.lastHourRuns += 1;
            }
            if (dKey === todayKey) {
              if (!isCaptcha) acc.todayRuns += 1;
              acc.todayActiveMs += durMs;
            }

            if (hourKeySet.has(hKey)) {
              const hb = acc.hourly.get(hKey) || { runs: 0, success: 0, failed: 0, captcha: 0, durSum: 0, durCount: 0 };
              if (isCaptcha) {
                hb.captcha += 1;
              } else {
                hb.runs += 1;
                if (isSuccess) hb.success += 1;
                else hb.failed += 1;
                if (durMs > 0) {
                  hb.durSum += durMs;
                  hb.durCount += 1;
                }
              }
              acc.hourly.set(hKey, hb);
            }

            if (dayKeySet.has(dKey)) {
              const db = acc.daily.get(dKey) || { runs: 0, success: 0, failed: 0, captcha: 0, activeMs: 0 };
              if (isCaptcha) {
                db.captcha += 1;
              } else {
                db.runs += 1;
                if (isSuccess) db.success += 1;
                else db.failed += 1;
              }
              db.activeMs += durMs;
              acc.daily.set(dKey, db);
            }
          }
        }
      } catch {}
    }
  }

  const byAccount: Record<string, AccountAnalyticsPayload> = {};
  const accountComparison: AccountComparisonRow[] = [];
  let totalsTodayRuns = 0;
  let totalsTotalRuns = 0;
  let totalsActiveMs = 0;
  let totalsCaptchas = 0;
  let runningAccounts = 0;

  const accountIds = Array.from(accMap.keys());
  for (const accId of accountIds) {
    const acc = accMap.get(accId)!;
    const st = allStats[accId] || createEmptyAccountStats();

    const extraCaptchaTs = collectUniqueCaptchaEventTimestamps(
      acc.captchaTimestamps,
      (st.captchaEvents || []).map(ev => ev.ts)
    );
    for (const cts of extraCaptchaTs) {
      acc.outcomes.captcha += 1;
      const d = new Date(cts);
      const hKey = toLocalHourKey(d);
      const dKey = toLocalDateKey(d);
      if (hourKeySet.has(hKey)) {
        const hb = acc.hourly.get(hKey) || { runs: 0, success: 0, failed: 0, captcha: 0, durSum: 0, durCount: 0 };
        hb.captcha += 1;
        acc.hourly.set(hKey, hb);
      }
      if (dayKeySet.has(dKey)) {
        const db = acc.daily.get(dKey) || { runs: 0, success: 0, failed: 0, captcha: 0, activeMs: 0 };
        db.captcha += 1;
        acc.daily.set(dKey, db);
      }
    }

    acc.durations.sort((a, b) => a.ts - b.ts);
    const recentDurations = acc.durations.slice(-40);

    let avgDurationSec = 0;
    let fastestDurationSec = 0;
    if (recentDurations.length > 0) {
      const sumSec = recentDurations.reduce((sum, pt) => sum + pt.durationSec, 0);
      avgDurationSec = Number((sumSec / recentDurations.length).toFixed(1));
      fastestDurationSec = Number(Math.min(...recentDurations.map(pt => pt.durationSec)).toFixed(1));
    } else if (acc.allDurCount > 0) {
      avgDurationSec = Number((acc.allDurSum / acc.allDurCount / 1000).toFixed(1));
    }

    const cycleDeltas: number[] = [];
    for (let i = 1; i < recentDurations.length; i++) {
      const deltaSec = (recentDurations[i].ts - recentDurations[i - 1].ts) / 1000;
      const minRealistic = Math.max(5, recentDurations[i].durationSec * 0.8);
      if (deltaSec >= minRealistic && deltaSec <= 300) {
        cycleDeltas.push(deltaSec);
      }
    }
    let avgCycleSec = 0;
    if (cycleDeltas.length >= 2) {
      const sorted = [...cycleDeltas].sort((a, b) => a - b);
      const med = sorted[Math.floor(sorted.length / 2)];
      const filtered = cycleDeltas.filter(d => d <= med * 2.5);
      const source = filtered.length > 0 ? filtered : cycleDeltas;
      avgCycleSec = Number((source.reduce((s, d) => s + d, 0) / source.length).toFixed(1));
    } else if (avgDurationSec > 0) {
      avgCycleSec = Number((avgDurationSec + 2.5).toFixed(1));
    }

    const paceRunsPerHour = avgCycleSec > 0 ? Number((3600 / avgCycleSec).toFixed(1)) : 0;
    const outcomeDenom = acc.outcomes.success + acc.outcomes.failed;
    const winRatePct = outcomeDenom > 0 ? Number(((acc.outcomes.success / outcomeDenom) * 100).toFixed(1)) : null;

    const hourly24h: AnalyticsHourlyBucket[] = hourKeys.map(h => {
      const hb = acc.hourly.get(h.hourKey);
      return {
        hourKey: h.hourKey,
        hourLabel: h.hourLabel,
        runs: hb ? hb.runs : 0,
        success: hb ? hb.success : 0,
        failed: hb ? hb.failed : 0,
        captcha: hb ? hb.captcha : 0,
        avgDurationSec: hb && hb.durCount > 0 ? Number((hb.durSum / hb.durCount / 1000).toFixed(1)) : 0,
      };
    });

    const daily7d: AnalyticsDailyBucket[] = dayKeys.map(d => {
      const db = acc.daily.get(d.dateKey);
      const activeMs = db ? db.activeMs : 0;
      return {
        dateKey: d.dateKey,
        dateLabel: d.dateLabel,
        runs: db ? db.runs : 0,
        success: db ? db.success : 0,
        failed: db ? db.failed : 0,
        captcha: db ? db.captcha : 0,
        activeMs,
        activeMin: Math.round(activeMs / 60000),
      };
    });

    const presetBreakdown: AnalyticsPresetRow[] = Array.from(acc.presets.entries())
      .map(([name, row]) => ({
        name,
        runs: row.runs,
        avgDurationSec: row.durCount > 0 ? Number((row.durSum / row.durCount / 1000).toFixed(1)) : 0,
        successRatePct: row.runs > 0 ? Math.round((row.success / row.runs) * 100) : 0,
        pct: acc.loggedRuns > 0 ? Math.round((row.runs / acc.loggedRuns) * 100) : 0,
      }))
      .sort((a, b) => b.runs - a.runs)
      .slice(0, 6);

    const totalRuns = Math.max(st.totalRuns, acc.loggedRuns);
    const totalActiveMs = Math.max(st.totalActiveMs, acc.allDurSum);
    const totalCaptchas = Math.max(st.totalCaptchas, acc.outcomes.captcha);

    byAccount[accId] = {
      accountId: accId,
      summary: {
        totalRuns,
        todayRuns: acc.todayRuns,
        todayActiveMs: acc.todayActiveMs,
        lastHourRuns: acc.lastHourRuns,
        paceRunsPerHour,
        avgCycleSec,
        avgDurationSec,
        fastestDurationSec,
        winRatePct,
        totalActiveMs,
        totalSessions: st.totalSessions,
        totalCaptchas,
        runsSinceLastCaptcha: st.runsSinceLastCaptcha,
        activeMsSinceLastCaptcha: st.activeMsSinceLastCaptcha,
        lastCaptchaAt: st.lastCaptchaAt,
        lastRunAt: st.lastRunAt,
      },
      outcomes: {
        success: acc.outcomes.success,
        failed: acc.outcomes.failed,
        captcha: acc.outcomes.captcha,
        total: acc.outcomes.success + acc.outcomes.failed + acc.outcomes.captcha,
      },
      hourly24h,
      daily7d,
      recentDurations,
      presetBreakdown,
    };

    const meta = accounts.find(a => a.id === accId);
    const liveJob = jobStates.get(accId);
    const isRunning = Boolean(liveJob && liveJob.running);
    if (isRunning) runningAccounts += 1;
    totalsTodayRuns += acc.todayRuns;
    totalsTotalRuns += totalRuns;
    totalsActiveMs += totalActiveMs;
    totalsCaptchas += totalCaptchas;

    accountComparison.push({
      id: accId,
      name: meta ? meta.name : accId,
      running: isRunning,
      cdpPort: meta ? meta.cdpPort : 0,
      todayRuns: acc.todayRuns,
      totalRuns,
      totalActiveMs,
      avgDurationSec,
      totalCaptchas,
      winRatePct,
    });
  }

  const data: AnalyticsResponse = {
    generatedAt: now,
    byAccount,
    accountComparison,
    totals: {
      todayRuns: totalsTodayRuns,
      totalRuns: totalsTotalRuns,
      totalActiveMs: totalsActiveMs,
      totalCaptchas: totalsCaptchas,
      runningAccounts,
      totalAccounts: accountComparison.length,
    },
  };

  analyticsCache = { builtAt: now, data };
  return data;
}

function flushClickStats(accountId: string): void {
  const bt = clickBroadcastTimers.get(accountId);
  if (bt) {
    clearTimeout(bt);
    clickBroadcastTimers.delete(accountId);
  }
  const t = clickFlushTimers.get(accountId);
  if (t) {
    clearTimeout(t);
    clickFlushTimers.delete(accountId);
  }
  const st = statsCache.get(accountId);
  if (!st) return;
  persistAllAccountStats();
  broadcastEvent('stats', { accountId, stats: st, statsByAccount: getAllStatsRecord() });
}

function recordClickTelemetry(accountId: string, rawLine: string): void {
  const jsonPart = rawLine.slice(CLICK_TELEMETRY_PREFIX.length).trim();
  if (!jsonPart) return;
  let parsed: any;
  try {
    parsed = JSON.parse(jsonPart);
  } catch {
    return;
  }

  const st = getOrCreateAccountStats(accountId);
  if (!st.clickStats) {
    st.clickStats = createEmptyClickStats();
  }
  const cs = st.clickStats;
  cs.totalClicks += 1;
  cs.lastClickAt = Date.now();

  const isDom = parsed.m === 'dom';
  if (isDom) {
    cs.domClicks += 1;
  } else {
    cs.hybridClicks += 1;
  }

  const x = Number(parsed.x);
  const y = Number(parsed.y);
  if (Number.isFinite(x) && Number.isFinite(y)) {
    const ox = Number.isFinite(Number(parsed.ox)) ? Number(parsed.ox) : 0;
    const oy = Number.isFinite(Number(parsed.oy)) ? Number(parsed.oy) : 0;
    const vw = Math.max(100, Number(parsed.vw) || cs.viewportWidth || 600);
    const vh = Math.max(100, Number(parsed.vh) || cs.viewportHeight || 960);
    cs.viewportWidth = vw;
    cs.viewportHeight = vh;

    const xNorm = Number(Math.max(0, Math.min(1, (x - ox) / vw)).toFixed(4));
    const yNorm = Number(Math.max(0, Math.min(1, (y - oy) / vh)).toFixed(4));
    const dx = Number(parsed.dx);
    const dy = Number(parsed.dy);
    const safeDx = !isDom && Number.isFinite(dx) ? Number(dx.toFixed(1)) : 0;
    const safeDy = !isDom && Number.isFinite(dy) ? Number(dy.toFixed(1)) : 0;
    if (!isDom) {
      cs.sumOffsetDist += Math.hypot(safeDx, safeDy);
      cs.offsetCount += 1;
    }
    cs.recentPoints.push([xNorm, yNorm, safeDx, safeDy, isDom ? 0 : 1]);
    if (cs.recentPoints.length > MAX_CLICK_POINTS) {
      cs.recentPoints.splice(0, cs.recentPoints.length - MAX_CLICK_POINTS);
    }
  }

  // Real-time UI broadcast (350ms batching) decoupled from disk persist (3000ms)
  if (!clickBroadcastTimers.has(accountId)) {
    const bTimer = setTimeout(() => {
      clickBroadcastTimers.delete(accountId);
      const cur = statsCache.get(accountId);
      if (cur) {
        broadcastEvent('stats', { accountId, stats: cur, statsByAccount: getAllStatsRecord() });
      }
    }, 350);
    clickBroadcastTimers.set(accountId, bTimer);
  }

  if (!clickFlushTimers.has(accountId)) {
    const timer = setTimeout(() => {
      clickFlushTimers.delete(accountId);
      persistAllAccountStats();
    }, 3000);
    clickFlushTimers.set(accountId, timer);
  }
}

// Bagian ini mengatur status job berjalan, stop signal, penjadwalan cepat, buffer log, dan SSE broadcast.
function getStopSignalPath(accountId: string): string {
  const safeId = accountId.replace(/[^a-zA-Z0-9_-]/g, '_');
  return path.join(ROOT_DIR, 'data', `.stop-after-run-${safeId}.flag`);
}

function clearStopSignalFile(accountId: string): void {
  try {
    const p = getStopSignalPath(accountId);
    if (fs.existsSync(p)) fs.unlinkSync(p);
  } catch {}
}

function createEmptyJobState(accountId: string): ActiveJobState {
  return {
    running: false,
    kind: null,
    accountId,
    templateId: null,
    runs: null,
    durationMinutes: null,
    stopAt: null,
    finishingAfterRun: false,
    windowed: true,
    pid: null,
    startedAt: null,
    finishedAt: null,
    exitCode: null,
    currentRun: 0,
    completedRuns: 0,
    lastEnemyLine: null,
    lastHonors: null,
    captchaDetected: false,
  };
}

function createEmptyScheduleState(accountId: string): ScheduledJobState {
  return {
    active: false,
    scheduledAt: null,
    kind: null,
    accountId,
    templateId: null,
    runs: 0,
    durationMinutes: 0,
    windowed: true,
  };
}

function getOrCreateJobState(accountId: string): ActiveJobState {
  let st = jobStates.get(accountId);
  if (!st) {
    st = createEmptyJobState(accountId);
    jobStates.set(accountId, st);
  }
  return st;
}

function getOrCreateScheduleState(accountId: string): ScheduledJobState {
  let sc = scheduleStates.get(accountId);
  if (!sc) {
    sc = createEmptyScheduleState(accountId);
    scheduleStates.set(accountId, sc);
  }
  return sc;
}

function getOrCreateLogBuffer(accountId: string): LogEntry[] {
  let buf = logBuffers.get(accountId);
  if (!buf) {
    buf = [];
    logBuffers.set(accountId, buf);
  }
  return buf;
}

function getAllJobsRecord(): Record<string, ActiveJobState> {
  const accounts = AccountRegistry.loadAccounts();
  for (const acc of accounts) {
    getOrCreateJobState(acc.id);
  }
  const out: Record<string, ActiveJobState> = {};
  for (const [id, st] of jobStates.entries()) {
    out[id] = st;
  }
  return out;
}

function getAllSchedulesRecord(): Record<string, ScheduledJobState> {
  const accounts = AccountRegistry.loadAccounts();
  for (const acc of accounts) {
    getOrCreateScheduleState(acc.id);
  }
  const out: Record<string, ScheduledJobState> = {};
  for (const [id, sc] of scheduleStates.entries()) {
    out[id] = sc;
  }
  return out;
}

function getAllLogsRecord(limitPerAccount = 150): Record<string, LogEntry[]> {
  const accounts = AccountRegistry.loadAccounts();
  for (const acc of accounts) {
    getOrCreateLogBuffer(acc.id);
  }
  const out: Record<string, LogEntry[]> = {};
  for (const [id, buf] of logBuffers.entries()) {
    out[id] = buf.slice(-limitPerAccount);
  }
  return out;
}

function clearDurationTimer(accountId: string): void {
  const timer = durationTimers.get(accountId);
  if (timer) {
    clearTimeout(timer);
    durationTimers.delete(accountId);
  }
}

function clearSchedule(accountId: string): void {
  const ticker = scheduleTickers.get(accountId);
  if (ticker) {
    clearInterval(ticker);
    scheduleTickers.delete(accountId);
  }
  const sc = getOrCreateScheduleState(accountId);
  sc.active = false;
  sc.scheduledAt = null;
  sc.kind = null;
  sc.templateId = null;
  sc.runs = 0;
  sc.durationMinutes = 0;
  sc.windowed = true;
  broadcastEvent('schedule', { accountId, schedule: sc, schedules: getAllSchedulesRecord() });
}

function broadcastEvent(event: string, payload: unknown): void {
  const frame = `event: ${event}\ndata: ${JSON.stringify(payload)}\n\n`;
  for (const reply of sseClients) {
    try {
      reply.raw.write(frame);
    } catch {
      sseClients.delete(reply);
    }
  }
}

function appendLog(accountId: string, stream: LogEntry['stream'], rawLine: string): void {
  const text = rawLine.replace(/\r$/, '');
  if (!text) return;

  const entry: LogEntry = {
    id: nextLogId++,
    ts: Date.now(),
    accountId,
    stream,
    text,
  };

  if (accountId === 'all') {
    const accounts = AccountRegistry.loadAccounts();
    const targetIds = accounts.length > 0 ? accounts.map(a => a.id) : ['acc1'];
    for (const id of targetIds) {
      const buf = getOrCreateLogBuffer(id);
      buf.push({ ...entry, accountId: id });
      if (buf.length > MAX_LOG_LINES) {
        logBuffers.set(id, buf.slice(buf.length - MAX_LOG_LINES));
      }
    }
    broadcastEvent('log', entry);
    return;
  }

  const buf = getOrCreateLogBuffer(accountId);
  buf.push(entry);
  if (buf.length > MAX_LOG_LINES) {
    logBuffers.set(accountId, buf.slice(buf.length - MAX_LOG_LINES));
  }

  const st = getOrCreateJobState(accountId);
  let stateChanged = false;

  // Parse real progress markers from runner stdout for this specific account
  const runMatch = text.match(/\[Run (\d+)\]\s+Initiating Workflow Run/i);
  if (runMatch) {
    st.currentRun = Number(runMatch[1]) || st.currentRun;
    stateChanged = true;
  }
  const doneMatch = text.match(/Overall:\s*(\d+)\s*\//i) || text.match(/\[Run\s+(\d+)\]\s+Completed in/i);
  if (doneMatch) {
    const doneNum = Number(doneMatch[1]);
    if (Number.isFinite(doneNum) && doneNum > st.completedRuns) {
      st.completedRuns = doneNum;
      stateChanged = true;
      const durSecMatch = text.match(/Completed in\s+([\d.]+)s/i);
      const durMs = durSecMatch ? Math.round(Number(durSecMatch[1]) * 1000) : 0;
      recordRunCompletedStat(accountId, durMs);
    }
  }
  if (text.includes('[Combat:Enemy]')) {
    st.lastEnemyLine = text.replace(/^.*\[Combat:Enemy\]\s*/, '').trim();
    stateChanged = true;
  }
  const honorMatch = text.match(/Honors:\s*([\d,]+\s*pt)/i);
  if (honorMatch && honorMatch[1] !== '0 pt') {
    st.lastHonors = honorMatch[1];
    stateChanged = true;
  }
  if (isCaptchaDetectedLogLine(text)) {
    const wasDetected = st.captchaDetected;
    st.captchaDetected = true;
    stateChanged = true;
    if (!wasDetected) {
      recordCaptchaStat(accountId, st.templateId);
    }
  } else if (st.captchaDetected && isCaptchaResolvedLogLine(text)) {
    st.captchaDetected = false;
    stateChanged = true;
  }

  if (stateChanged) {
    broadcastEvent('state', { accountId, job: st, jobs: getAllJobsRecord() });
  }

  broadcastEvent('log', entry);
}

function probePortOpen(port: number, timeoutMs = 200): Promise<boolean> {
  return new Promise(resolve => {
    const socket = new net.Socket();
    let settled = false;
    const finish = (ok: boolean) => {
      if (settled) return;
      settled = true;
      try {
        socket.destroy();
      } catch {}
      resolve(ok);
    };
    socket.setTimeout(timeoutMs);
    socket.once('connect', () => finish(true));
    socket.once('timeout', () => finish(false));
    socket.once('error', () => finish(false));
    socket.connect(port, '127.0.0.1');
  });
}

// Bagian ini mengatur pembacaan/penulisan pengaturan .env per akun, deteksi update GitHub, dan sinkronisasi konfigurasi.
function readEnvFileValues(): Record<string, string> {
  if (!fs.existsSync(ENV_PATH)) return {};
  try {
    const raw = fs.readFileSync(ENV_PATH, 'utf-8');
    return dotenv.parse(raw);
  } catch {
    return {};
  }
}

function getCurrentSettings(): EditableSettings {
  const env = readEnvFileValues();
  const speedRaw = (env.SPEED_PROFILE || process.env.SPEED_PROFILE || 'fast').toLowerCase();
  const speed: EditableSettings['SPEED_PROFILE'] =
    speedRaw === 'stealth' || speedRaw === 'turbo' ? speedRaw : 'fast';

  const modeRaw = (env.EXECUTION_MODE || process.env.EXECUTION_MODE || 'hybrid').toLowerCase();
  const mode: EditableSettings['EXECUTION_MODE'] = modeRaw === 'dom' ? 'dom' : 'hybrid';

  const animEnabledRaw = env.ANIMATION_SPEEDUP_ENABLED ?? process.env.ANIMATION_SPEEDUP_ENABLED;
  const animEnabled = animEnabledRaw === 'true' || animEnabledRaw === '1';

  const scaleRaw = Number(env.ANIMATION_SPEEDUP_SCALE ?? process.env.ANIMATION_SPEEDUP_SCALE ?? '1.0');
  const scale = Number.isFinite(scaleRaw) ? Math.min(3.0, Math.max(0.1, scaleRaw)) : 1.0;

  const fpsRaw = Number(env.TICKER_FPS ?? process.env.TICKER_FPS ?? '60');
  const fps = Number.isFinite(fpsRaw) ? Math.min(120, Math.max(15, Math.round(fpsRaw))) : 60;

  const unlockRaw = env.ANIMATION_UNLOCK_LOCKS ?? process.env.ANIMATION_UNLOCK_LOCKS;
  const unlock = unlockRaw === 'true' || unlockRaw === '1';

  const muteDietRaw = env.AUTO_MUTE_GAME ?? process.env.AUTO_MUTE_GAME;
  const muteDiet = muteDietRaw === 'true' || muteDietRaw === '1';

  const autoStickerRaw = env.AUTO_RAID_STICKER ?? process.env.AUTO_RAID_STICKER;
  const autoSticker = autoStickerRaw === undefined ? true : (autoStickerRaw === 'true' || autoStickerRaw === '1');

  const stickerSlotRaw = Number(env.RAID_STICKER_SLOT ?? process.env.RAID_STICKER_SLOT ?? '1');
  const stickerSlot = Number.isFinite(stickerSlotRaw) ? Math.min(30, Math.max(1, Math.round(stickerSlotRaw))) : 1;

  const stickerId = String(env.RAID_STICKER_ID ?? process.env.RAID_STICKER_ID ?? '').trim();

  return {
    SPEED_PROFILE: speed,
    EXECUTION_MODE: mode,
    ANIMATION_SPEEDUP_ENABLED: animEnabled,
    ANIMATION_SPEEDUP_SCALE: Number(scale.toFixed(2)),
    TICKER_FPS: fps,
    ANIMATION_UNLOCK_LOCKS: unlock,
    AUTO_MUTE_GAME: muteDiet,
    AUTO_RAID_STICKER: autoSticker,
    RAID_STICKER_SLOT: stickerSlot,
    RAID_STICKER_ID: stickerId,
  };
}

function upsertEnvValues(updates: Record<string, string>): void {
  let content = fs.existsSync(ENV_PATH) ? fs.readFileSync(ENV_PATH, 'utf-8') : '';
  const eol = content.includes('\r\n') ? '\r\n' : '\n';

  for (const [key, rawValue] of Object.entries(updates)) {
    const value = String(rawValue ?? '').replace(/[\r\n]/g, '').trim();
    process.env[key] = value;
    const regex = new RegExp(`^${key}=.*$`, 'm');
    if (regex.test(content)) {
      content = content.replace(regex, `${key}=${value}`);
    } else {
      if (content.length > 0 && !content.endsWith('\n')) {
        content += eol;
      }
      content += `${key}=${value}${eol}`;
    }
  }

  fs.writeFileSync(ENV_PATH, content, 'utf-8');
}

function maskSecret(raw?: string): string {
  const s = String(raw || '').trim();
  if (!s) return '';
  if (s.length <= 6) return '****';
  return '****' + s.slice(-4);
}

interface UpdateCommitInfo {
  sha: string;
  shortSha: string;
  title: string;
  body: string;
  author: string;
  date: string;
  url: string;
}

interface UpdateFileChange {
  filename: string;
  status: string;
  additions: number;
  deletions: number;
}

interface UpdateCheckResult {
  checkedAt: number;
  repoSlug: string;
  repoUrl: string;
  branch: string;
  localSha: string;
  localShortSha: string;
  localSubject: string;
  localDate: string;
  remoteSha: string | null;
  remoteShortSha: string | null;
  remoteDate: string | null;
  status: 'up_to_date' | 'update_available' | 'local_ahead' | 'diverged' | 'offline';
  aheadBy: number;
  behindBy: number;
  updateAvailable: boolean;
  newCommits: UpdateCommitInfo[];
  changedFiles: UpdateFileChange[];
  recentLocalCommits: Array<{ shortSha: string; title: string; date: string }>;
  error: string | null;
}

let updateCheckCache: { checkedAt: number; data: UpdateCheckResult } | null = null;

function runGitCommand(cmd: string): string {
  try {
    return execSync(`git ${cmd}`, { cwd: ROOT_DIR, encoding: 'utf-8', timeout: 8000 }).trim();
  } catch {
    return '';
  }
}

function parseGithubRepoSlug(remoteUrl: string): string {
  const m = remoteUrl.match(/github\.com[:/]([^/]+\/[^/\s]+?)(?:\.git)?$/i);
  return m ? m[1] : 'UsikaDesu/guranburuing-backup';
}

async function checkGithubUpdates(force = false): Promise<UpdateCheckResult> {
  const now = Date.now();
  if (!force && updateCheckCache && now - updateCheckCache.checkedAt < 10 * 60_000) {
    return updateCheckCache.data;
  }

  const remoteUrl = runGitCommand('remote get-url origin');
  const repoSlug = parseGithubRepoSlug(remoteUrl);
  const repoUrl = `https://github.com/${repoSlug}`;
  const branch = runGitCommand('branch --show-current') || 'custom-dashboard';
  const localSha = runGitCommand('rev-parse HEAD');
  const localShortSha = runGitCommand('rev-parse --short HEAD') || (localSha ? localSha.slice(0, 7) : 'unknown');
  const localSubject = runGitCommand('log -1 --format=%s');
  const localDate = runGitCommand('log -1 --format=%cI');

  const rawRecent = runGitCommand('log -5 --format=%h%x09%cI%x09%s');
  const recentLocalCommits = rawRecent
    ? rawRecent
        .split(/\r?\n/)
        .map(line => {
          const [shortSha, date, ...rest] = line.split('\t');
          return { shortSha: shortSha || '', date: date || '', title: rest.join('\t') || '' };
        })
        .filter(c => Boolean(c.shortSha))
    : [];

  const baseResult: UpdateCheckResult = {
    checkedAt: now,
    repoSlug,
    repoUrl,
    branch,
    localSha,
    localShortSha,
    localSubject,
    localDate,
    remoteSha: null,
    remoteShortSha: null,
    remoteDate: null,
    status: 'offline',
    aheadBy: 0,
    behindBy: 0,
    updateAvailable: false,
    newCommits: [],
    changedFiles: [],
    recentLocalCommits,
    error: null,
  };

  if (!localSha) {
    baseResult.error = 'Repository git lokal tidak ditemukan.';
    return baseResult;
  }

  try {
    const headers = {
      Accept: 'application/vnd.github+json',
      'User-Agent': 'gbf-control-panel',
    };

    const compareUrl = `https://api.github.com/repos/${repoSlug}/compare/${encodeURIComponent(localSha)}...${encodeURIComponent(branch)}`;
    const compareRes = await fetch(compareUrl, { headers, signal: AbortSignal.timeout(6000) });

    if (compareRes.ok) {
      const json = (await compareRes.json()) as any;
      const aheadBy = Number(json.ahead_by || 0);
      const behindBy = Number(json.behind_by || 0);
      const commitsArr = Array.isArray(json.commits) ? json.commits : [];
      const newCommits: UpdateCommitInfo[] = commitsArr
        .slice()
        .reverse()
        .slice(0, 20)
        .map((c: any) => {
          const fullMsg = String(c?.commit?.message || '');
          const lines = fullMsg.split(/\r?\n/);
          const title = lines[0] || '';
          const body = lines.slice(1).join('\n').trim();
          const sha = String(c?.sha || '');
          return {
            sha,
            shortSha: sha.slice(0, 7),
            title,
            body,
            author: String(c?.commit?.author?.name || c?.author?.login || ''),
            date: String(c?.commit?.author?.date || ''),
            url: String(c?.html_url || `${repoUrl}/commit/${sha}`),
          };
        });

      const filesArr = Array.isArray(json.files) ? json.files : [];
      const changedFiles: UpdateFileChange[] = filesArr.slice(0, 30).map((f: any) => ({
        filename: String(f?.filename || ''),
        status: String(f?.status || 'modified'),
        additions: Number(f?.additions || 0),
        deletions: Number(f?.deletions || 0),
      }));

      const topRemote = newCommits[0];
      const remoteSha = topRemote ? topRemote.sha : localSha;
      const status: UpdateCheckResult['status'] =
        aheadBy > 0 && behindBy > 0
          ? 'diverged'
          : aheadBy > 0
          ? 'update_available'
          : behindBy > 0
          ? 'local_ahead'
          : 'up_to_date';

      const result: UpdateCheckResult = {
        ...baseResult,
        remoteSha,
        remoteShortSha: remoteSha.slice(0, 7),
        remoteDate: topRemote ? topRemote.date : localDate,
        status,
        aheadBy,
        behindBy,
        updateAvailable: aheadBy > 0,
        newCommits,
        changedFiles,
      };
      updateCheckCache = { checkedAt: now, data: result };
      return result;
    }

    // Fallback: local commit is ahead / not pushed yet (GitHub compare returns 404)
    const listUrl = `https://api.github.com/repos/${repoSlug}/commits?sha=${encodeURIComponent(branch)}&per_page=8`;
    const listRes = await fetch(listUrl, { headers, signal: AbortSignal.timeout(6000) });
    if (listRes.ok) {
      const commitsList = (await listRes.json()) as any[];
      const top = Array.isArray(commitsList) ? commitsList[0] : null;
      const remoteSha = top?.sha ? String(top.sha) : null;
      const remoteDate = top?.commit?.author?.date ? String(top.commit.author.date) : null;
      const result: UpdateCheckResult = {
        ...baseResult,
        remoteSha,
        remoteShortSha: remoteSha ? remoteSha.slice(0, 7) : null,
        remoteDate,
        status: remoteSha && remoteSha === localSha ? 'up_to_date' : 'local_ahead',
        aheadBy: 0,
        behindBy: remoteSha && remoteSha !== localSha ? 1 : 0,
        updateAvailable: false,
      };
      updateCheckCache = { checkedAt: now, data: result };
      return result;
    }

    baseResult.error = `GitHub API mengembalikan HTTP ${compareRes.status}`;
    return baseResult;
  } catch (err: any) {
    baseResult.error = `Tidak dapat terhubung ke GitHub (${err?.message || 'offline'})`;
    return baseResult;
  }
}

function saveSettingsToEnv(next: EditableSettings): void {
  upsertEnvValues({
    SPEED_PROFILE: next.SPEED_PROFILE,
    EXECUTION_MODE: next.EXECUTION_MODE,
    ANIMATION_SPEEDUP_ENABLED: String(next.ANIMATION_SPEEDUP_ENABLED),
    ANIMATION_SPEEDUP_SCALE: String(next.ANIMATION_SPEEDUP_SCALE),
    TICKER_FPS: String(next.TICKER_FPS),
    ANIMATION_UNLOCK_LOCKS: String(next.ANIMATION_UNLOCK_LOCKS),
    AUTO_MUTE_GAME: String(next.AUTO_MUTE_GAME),
    AUTO_RAID_STICKER: String(next.AUTO_RAID_STICKER),
    RAID_STICKER_SLOT: String(next.RAID_STICKER_SLOT),
    RAID_STICKER_ID: String(next.RAID_STICKER_ID || ''),
  });
}

function normalizeEditableSettings(raw: Partial<EditableSettings> | null | undefined, base: EditableSettings): EditableSettings {
  const speedRaw = String(raw?.SPEED_PROFILE ?? base.SPEED_PROFILE).toLowerCase();
  const speed: EditableSettings['SPEED_PROFILE'] =
    speedRaw === 'stealth' || speedRaw === 'turbo' ? speedRaw : 'fast';

  const modeRaw = String(raw?.EXECUTION_MODE ?? base.EXECUTION_MODE).toLowerCase();
  const mode: EditableSettings['EXECUTION_MODE'] = modeRaw === 'dom' ? 'dom' : 'hybrid';

  const animEnabled =
    typeof raw?.ANIMATION_SPEEDUP_ENABLED === 'boolean'
      ? raw.ANIMATION_SPEEDUP_ENABLED
      : base.ANIMATION_SPEEDUP_ENABLED;

  const scaleNum = Number(raw?.ANIMATION_SPEEDUP_SCALE ?? base.ANIMATION_SPEEDUP_SCALE);
  const scale = Number.isFinite(scaleNum) ? Math.min(3.0, Math.max(0.1, scaleNum)) : base.ANIMATION_SPEEDUP_SCALE;

  const fpsNum = Number(raw?.TICKER_FPS ?? base.TICKER_FPS);
  const fps = Number.isFinite(fpsNum) ? Math.min(120, Math.max(15, Math.round(fpsNum))) : base.TICKER_FPS;

  const unlock =
    typeof raw?.ANIMATION_UNLOCK_LOCKS === 'boolean'
      ? raw.ANIMATION_UNLOCK_LOCKS
      : base.ANIMATION_UNLOCK_LOCKS;

  const muteDiet =
    typeof raw?.AUTO_MUTE_GAME === 'boolean'
      ? raw.AUTO_MUTE_GAME
      : base.AUTO_MUTE_GAME;

  const autoSticker =
    typeof raw?.AUTO_RAID_STICKER === 'boolean'
      ? raw.AUTO_RAID_STICKER
      : base.AUTO_RAID_STICKER;

  const stickerSlotNum = Number(raw?.RAID_STICKER_SLOT ?? base.RAID_STICKER_SLOT);
  const stickerSlot = Number.isFinite(stickerSlotNum)
    ? Math.min(30, Math.max(1, Math.round(stickerSlotNum)))
    : base.RAID_STICKER_SLOT;

  const stickerId = typeof raw?.RAID_STICKER_ID === 'string'
    ? raw.RAID_STICKER_ID.trim().slice(0, 64)
    : base.RAID_STICKER_ID;

  return {
    SPEED_PROFILE: speed,
    EXECUTION_MODE: mode,
    ANIMATION_SPEEDUP_ENABLED: animEnabled,
    ANIMATION_SPEEDUP_SCALE: Number(scale.toFixed(2)),
    TICKER_FPS: fps,
    ANIMATION_UNLOCK_LOCKS: unlock,
    AUTO_MUTE_GAME: muteDiet,
    AUTO_RAID_STICKER: autoSticker,
    RAID_STICKER_SLOT: stickerSlot,
    RAID_STICKER_ID: stickerId,
    LAST_TEMPLATE_ID: typeof raw?.LAST_TEMPLATE_ID === 'string' && raw.LAST_TEMPLATE_ID.trim()
      ? raw.LAST_TEMPLATE_ID.trim()
      : base.LAST_TEMPLATE_ID,
  };
}

function loadAllSavedAccountSettings(): Record<string, Partial<EditableSettings>> {
  if (!fs.existsSync(ACCOUNT_SETTINGS_PATH)) return {};
  try {
    const parsed = JSON.parse(fs.readFileSync(ACCOUNT_SETTINGS_PATH, 'utf-8'));
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

function getSettingsForAccount(accountId: string): EditableSettings {
  const base = getCurrentSettings();
  const saved = loadAllSavedAccountSettings();
  return normalizeEditableSettings(saved[accountId], base);
}

function getAllSettingsByAccountRecord(): Record<string, EditableSettings> {
  const base = getCurrentSettings();
  const saved = loadAllSavedAccountSettings();
  const accounts = AccountRegistry.loadAccounts();
  const out: Record<string, EditableSettings> = {};
  for (const acc of accounts) {
    out[acc.id] = normalizeEditableSettings(saved[acc.id], base);
  }
  return out;
}

function saveSettingsForAccount(accountId: string, next: EditableSettings): void {
  const dir = path.dirname(ACCOUNT_SETTINGS_PATH);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
  const all = loadAllSavedAccountSettings();
  const prev = all[accountId] || {};
  all[accountId] = {
    ...prev,
    ...next,
    LAST_TEMPLATE_ID: next.LAST_TEMPLATE_ID ?? prev.LAST_TEMPLATE_ID,
  };
  fs.writeFileSync(ACCOUNT_SETTINGS_PATH, JSON.stringify(all, null, 2) + '\n', 'utf-8');
}

function rememberLastTemplateForAccount(accountId: string, templateId: string): void {
  if (!accountId || !templateId) return;
  const cur = getSettingsForAccount(accountId);
  if (cur.LAST_TEMPLATE_ID === templateId) return;
  saveSettingsForAccount(accountId, { ...cur, LAST_TEMPLATE_ID: templateId });
}

// Bagian ini mengatur pembacaan daftar template JSON, sanitasi ID template, dan penghentian proses runner.
function listTemplateSummaries() {
  if (!fs.existsSync(TEMPLATES_DIR)) return [];
  const files = fs.readdirSync(TEMPLATES_DIR).filter(f => f.endsWith('.json')).sort();
  const summaries: Array<{
    id: string;
    name: string;
    description: string;
    questUrl: string;
    speedProfile: string;
    defaultRuns: number;
    stepsCount: number;
    isSolo: boolean;
    category: string;
    accountId: string | null;
  }> = [];

  for (const file of files) {
    const id = file.replace(/\.json$/i, '');
    try {
      const parsed = JSON.parse(fs.readFileSync(path.join(TEMPLATES_DIR, file), 'utf-8'));
      let category = 'Lainnya';
      if (id.startsWith('gw-')) category = 'Guild War';
      else if (id.startsWith('gb-')) category = 'Gold Bar';
      else if (id.startsWith('arcarum-')) category = 'Arcarum';
      else if (id.startsWith('leech-') || id.startsWith('farm-')) category = 'Magna 3';
      else if (id.startsWith('raid-')) category = 'Raid HL';
      else if (id.startsWith('daily-')) category = 'Daily';
      else if (id.startsWith('dread-barrage-') || id.startsWith('event-') || id.startsWith('exo-')) category = 'Event';

      const ownerAccountId =
        typeof parsed.accountId === 'string' && parsed.accountId.trim()
          ? parsed.accountId.trim()
          : null;

      summaries.push({
        id,
        name: String(parsed.name || id),
        description: String(parsed.description || ''),
        questUrl: String(parsed.questUrl || ''),
        speedProfile: String(parsed.speedProfile || 'fast'),
        defaultRuns: Number(parsed.defaultRuns || 10),
        stepsCount: Array.isArray(parsed.steps) ? parsed.steps.length : 0,
        isSolo: Boolean(parsed.isSolo),
        category,
        accountId: ownerAccountId,
      });
    } catch {
      summaries.push({
        id,
        name: id,
        description: 'Gagal membaca metadata JSON',
        questUrl: '',
        speedProfile: 'fast',
        defaultRuns: 1,
        stepsCount: 0,
        isSolo: false,
        category: 'Lainnya',
        accountId: null,
      });
    }
  }

  return summaries;
}

function sanitizeTemplateId(raw: string): string | null {
  const cleaned = raw.trim().toLowerCase().replace(/\.json$/i, '');
  if (!/^[a-z0-9][a-z0-9_-]{0,80}$/.test(cleaned)) return null;
  return cleaned;
}

function killProcessTreeForAccount(accountId: string): boolean {
  const proc = activeProcs.get(accountId);
  if (!proc || !proc.pid) return false;
  const pid = proc.pid;
  try {
    if (process.platform === 'win32') {
      execSync(`taskkill /PID ${pid} /T /F`, { stdio: 'ignore' });
    } else {
      proc.kill('SIGTERM');
    }
    return true;
  } catch {
    try {
      proc.kill('SIGKILL');
      return true;
    } catch {
      return false;
    }
  }
}

function killAllActiveProcesses(): void {
  for (const accId of Array.from(activeProcs.keys())) {
    killProcessTreeForAccount(accId);
  }
}

interface CdpTargetInfo {
  id: string;
  type: string;
  url: string;
  title: string;
  webSocketDebuggerUrl?: string;
}

interface CdpPreviewSession {
  targetId: string;
  wsUrl: string;
  ws: WebSocket;
  nextId: number;
  pending: Map<number, { resolve: (v: any) => void; reject: (e: Error) => void; timer: ReturnType<typeof setTimeout> }>;
  eventListeners: Set<(method: string, params: any) => void>;
}

interface ScreencastHub {
  port: number;
  clients: Set<FastifyReply>;
  everyNthFrame: number;
  quality: number;
  activeTargetId: string | null;
  streaming: boolean;
  lastFrameAt: number;
  lastFrameBase64: string | null;
  lastStatusKey: string;
  lastStatus: {
    online: boolean;
    isStandby: boolean;
    port: number;
    url: string;
    title: string;
    mode: string;
  };
  monitorTimer: ReturnType<typeof setInterval> | null;
  listenerRef: ((method: string, params: any) => void) | null;
  listenerSession: CdpPreviewSession | null;
  syncing: boolean;
}

const previewSessions = new Map<number, CdpPreviewSession>();
const screencastHubs = new Map<number, ScreencastHub>();

interface RecordedMacroStep {
  turn: number;
  label: string;
  step: Record<string, any>;
  ts: number;
}

interface PendingRecordedSkill {
  stepRef: RecordedMacroStep;
  character: number;
  skill: number;
  name?: string;
  pendingChoices: Array<{ index: number; id?: string; label?: string }>;
  ts: number;
}

interface AccountMacroRecorder {
  active: boolean;
  accountId: string;
  port: number;
  startedAt: number;
  questUrl: string;
  supporterPriority: string[];
  chargeAttack: 'on' | 'off' | null;
  currentTurn: number;
  inBattle: boolean;
  lastBattleUrl: string;
  fullAutoActive: boolean;
  resultReached: boolean;
  steps: RecordedMacroStep[];
  pendingSkills: PendingRecordedSkill[];
  lastHint: {
    kind: 'skill' | 'summon' | 'quick_call' | 'attack' | 'potion' | null;
    character?: number;
    skill?: number;
    slot?: number;
    summonId?: string;
    name?: string;
    potionType?: 'green' | 'blue' | 'elixir';
    pendingTargetCharacter?: number;
    pendingChoices?: Array<{ index: number; id?: string; label?: string }>;
    ts: number;
  };
  listenerRef: ((method: string, params: any) => void) | null;
  listenerSession: CdpPreviewSession | null;
  injectedScriptId: string | null;
}

// Bagian ini mengatur Macro Recorder berbasis injeksi CDP dan penyusunan template JSON dari rekaman klik.
function formatRecordedSkillLabel(
  cNum: number,
  sNum: number,
  targetChar?: number,
  choices?: Array<number | string>,
  choiceLabels?: string[],
  abilName?: string,
  skillPhase?: 'field' | 'buff'
): string {
  const choiceSummary =
    Array.isArray(choiceLabels) && choiceLabels.length > 0
      ? ` [${choiceLabels.join(', ')}]`
      : Array.isArray(choices) && choices.length > 0
        ? ` [Opsi: ${choices.join(', ')}]`
        : '';
  const phaseTag = skillPhase === 'field' ? ' [Field: Utopia]' : skillPhase === 'buff' ? ' [Buff: Allies]' : '';
  return (
    `Skill C${cNum}S${sNum}` +
    (targetChar && targetChar >= 1 && targetChar <= 4 ? ` -> C${targetChar}` : '') +
    choiceSummary +
    phaseTag +
    (abilName ? ` (${abilName})` : '')
  );
}

const macroRecorders = new Map<string, AccountMacroRecorder>();

const MACRO_RECORDER_OBSERVER_SCRIPT = `
(function() {
  if (window.__gbfMacroObserverActive) return;
  window.__gbfMacroObserverActive = true;

  function emit(obj) {
    try {
      if (typeof window.__gbfMacroEvent === 'function') {
        window.__gbfMacroEvent(JSON.stringify(obj));
      }
    } catch (e) {}
  }

  function getTurn() {
    try {
      var st = window.stage;
      var t = Number((st && st.pJsnData && st.pJsnData.turn) || (st && st.gGameStatus && st.gGameStatus.turn) || 0);
      return Number.isFinite(t) && t > 0 ? t : 0;
    } catch (e) {
      return 0;
    }
  }

  function isGameAutoActive() {
    try {
      var st = window.stage;
      var gs = st && st.gGameStatus;
      if (gs && (gs.auto === 1 || gs.auto === true || gs.auto_flag === 1 || gs.auto_attack === 1)) {
        return true;
      }
      var autoBtn = document.querySelector('.btn-auto, .btn-ability-auto, #btn-auto, .prt-auto-status');
      if (autoBtn) {
        var cls = String(autoBtn.className || '');
        if ((cls.includes('active') || cls.includes(' on') || cls.startsWith('on')) && !cls.includes('off') && !cls.includes('disabled')) {
          return true;
        }
      }
    } catch (e) {}
    return false;
  }

  var lastAutoClickAt = 0;
  var lastSkillPressKey = '';
  var lastSkillPressAt = 0;

  function onPointer(ev) {
    if (!window.__gbfMacroObserverActive) return;
    var el = ev.target;
    if (!el || typeof el.closest !== 'function') return;

    // 0. Multi-phase / Multi-choice skill popup clicks (must precede main skill bar detection)
    var popEl = el.closest('#pop, .pop-usual, .pop-select-member, .pop-select-ability, .pop-target, .pop-ability, .prt-popup-body');
    if (popEl) {
      var popStyle = window.getComputedStyle(popEl);
      if (popStyle && popStyle.display !== 'none' && popStyle.visibility !== 'hidden') {
        if (el.closest('.btn-usual-cancel, .btn-close, .btn-usual-close')) {
          emit({ type: 'popup_cancel_hint', turn: getTurn() });
          return;
        }
        var potionEl = el.closest('.lis-item, .btn-temporary-small, .btn-temporary-large, .btn-temporary-elixir, .btn-item-small, .btn-item-all, [item-id], [data-item-id]');
        if (potionEl) {
          var pCls = String(potionEl.className || '');
          var pItemId = String(potionEl.getAttribute('item-id') || potionEl.getAttribute('data-item-id') || '').trim();
          var pTxt = String(potionEl.textContent || '');
          var pTypeHint = '';
          if (pItemId === '2' || pCls.includes('item-large') || pCls.includes('temporary-large') || pCls.includes('item-all') || /blue\s*potion|オールポーション/i.test(pTxt)) {
            pTypeHint = 'blue';
          } else if (pItemId === '3' || pCls.includes('elixir') || /full\s*elixir|elixir|エリクシール/i.test(pTxt)) {
            pTypeHint = 'elixir';
          } else if (pItemId === '1' || pCls.includes('item-small') || pCls.includes('temporary-small') || /green\s*potion|キュアポーション/i.test(pTxt)) {
            pTypeHint = 'green';
          }
          if (pTypeHint) {
            emit({ type: 'potion_hint', potionType: pTypeHint, itemId: pItemId, turn: getTurn() });
            return;
          }
        }
        if (el.closest('.btn-usual-ok, .btn-ok, .btn-confirm, .btn-submit')) {
          return;
        }
        var targetCharEl = el.closest('.lis-character0, .lis-character1, .lis-character2, .lis-character3, .btn-command-character[pos], .prt-member [pos]');
        if (targetCharEl) {
          var tCharNum = 0;
          var tcCls = String(targetCharEl.className || '').match(/lis-character(\\d)/);
          if (tcCls) {
            tCharNum = Number(tcCls[1]) + 1;
          } else {
            var tcPos = targetCharEl.getAttribute('pos');
            if (tcPos !== null && tcPos !== '') tCharNum = Number(tcPos) + 1;
          }
          if (tCharNum >= 1 && tCharNum <= 4) {
            emit({ type: 'popup_target_hint', targetCharacter: tCharNum, turn: getTurn() });
            return;
          }
        }
        var choiceEl = el.closest('.lis-ability, .lis-select, .btn-select, .btn-ability, [data-choice-id], [data-ability-id], [data-select-id], [ability-id], .prt-choice-list > *, .prt-ability-list > *, .prt-select-list > *');
        if (choiceEl && popEl.contains(choiceEl)) {
          var parentList = choiceEl.parentElement || popEl;
          var siblings = Array.from(parentList.children).filter(function(node) {
            if (!node || typeof node.matches !== 'function') return false;
            if (node.matches('.btn-usual-ok, .btn-usual-cancel, .btn-close, .btn-ok, .btn-cancel, script, style')) return false;
            var r = node.getBoundingClientRect ? node.getBoundingClientRect() : null;
            return r ? (r.width > 0 && r.height > 0) : true;
          });
          var choiceIdx = siblings.indexOf(choiceEl) + 1;
          if (choiceIdx <= 0) {
            var posAttrChoice = choiceEl.getAttribute('pos');
            if (posAttrChoice !== null && posAttrChoice !== '') choiceIdx = Number(posAttrChoice) + 1;
          }
          var choiceId =
            choiceEl.getAttribute('data-choice-id') ||
            choiceEl.getAttribute('choice-id') ||
            choiceEl.getAttribute('ability-id') ||
            choiceEl.getAttribute('data-ability-id') ||
            choiceEl.getAttribute('data-select-id') ||
            choiceEl.getAttribute('value') ||
            '';
          var labelRaw =
            choiceEl.getAttribute('ability-name') ||
            (choiceEl.querySelector && (choiceEl.querySelector('.txt-ability-name, .prt-ability-name, .txt-name, .name') || {}).textContent) ||
            choiceEl.textContent ||
            '';
          var choiceLabel = String(labelRaw).split(/\\r?\\n/)[0].replace(/\\s+/g, ' ').trim().slice(0, 42);
          emit({ type: 'popup_choice_hint', choiceIndex: choiceIdx > 0 ? choiceIdx : 1, choiceId: String(choiceId), choiceLabel: choiceLabel, turn: getTurn() });
          return;
        }
      }
    }

    // 1. Skill click hint (recorded immediately when pressed or queued)
    var abilEl = el.closest('[class*="ability-character-num-"], .lis-ability');
    if (abilEl) {
      var cls = String(abilEl.className || '');
      var m = cls.match(/ability-character-num-(\\d)-(\\d)/);
      if (!m) {
        var inner = abilEl.querySelector && abilEl.querySelector('[class*="ability-character-num-"]');
        if (inner) m = String(inner.className || '').match(/ability-character-num-(\\d)-(\\d)/);
      }
      var charNum = m ? Number(m[1]) : 0;
      var skillNum = m ? Number(m[2]) : 0;
      if (!charNum || !skillNum) {
        var posAttr = abilEl.getAttribute && abilEl.getAttribute('pos');
        var charaWrap = abilEl.closest('.prt-command-chara');
        var cm = charaWrap ? String(charaWrap.className || '').match(/chara(\\d)/) : null;
        if (cm && posAttr !== null) {
          charNum = Number(cm[1]);
          skillNum = Number(posAttr) + 1;
        }
      }
      if (charNum >= 1 && charNum <= 4 && skillNum >= 1 && skillNum <= 4) {
        var container = (abilEl.closest && abilEl.closest('.lis-ability')) || abilEl;
        var recast = (container.getAttribute && container.getAttribute('ability-recast')) || (abilEl.getAttribute && abilEl.getAttribute('ability-recast')) || '';
        var isQueued =
          (container.classList && (container.classList.contains('btn-ability-wait') || container.classList.contains('ability-wait'))) ||
          Boolean(container.querySelector && container.querySelector('.ico-ability-wait, .prt-ability-wait'));
        var pressKey = charNum + '-' + skillNum;
        var pressNow = Date.now();
        if (lastSkillPressKey === pressKey && pressNow - lastSkillPressAt < 350) {
          return;
        }
        lastSkillPressKey = pressKey;
        lastSkillPressAt = pressNow;

        if (isQueued) {
          emit({ type: 'skill_unqueue', character: charNum, skill: skillNum, turn: getTurn() });
          return;
        }

        var isUnavailable =
          (container.classList && (container.classList.contains('btn-ability-unavailable') || container.classList.contains('btn-ability-off') || container.classList.contains('tmp-unusable'))) ||
          (recast !== '' && recast !== '0');
        if (isUnavailable) {
          return;
        }

        var abilName = (abilEl.getAttribute && abilEl.getAttribute('ability-name')) || (container.getAttribute && container.getAttribute('ability-name')) || '';
        if (!abilName) {
          try {
            var stMap = window.stage && window.stage.pJsnData && window.stage.pJsnData.ability;
            if (stMap) {
              var charObj = stMap[String(charNum)] || stMap[String(charNum - 1)];
              var abData = charObj && charObj.list && charObj.list[String(skillNum)];
              var abItem = Array.isArray(abData) ? abData[0] : abData;
              if (abItem && abItem['ability-name']) abilName = String(abItem['ability-name']);
            }
          } catch (e) {}
        }
        emit({ type: 'skill_hint', character: charNum, skill: skillNum, name: abilName, turn: getTurn() });
        return;
      }
    }

    // 2. Quick Summon hint
    if (el.closest('.btn-quick-summon, #js-btn-quick-summon')) {
      emit({ type: 'quick_summon_hint', turn: getTurn() });
      return;
    }

    // 3. Summon Slot hint
    var sumEl = el.closest('.lis-summon[pos]');
    if (sumEl) {
      var slot = Number(sumEl.getAttribute('pos') || 0);
      var sumId = sumEl.getAttribute('summon-id') || '';
      var sumNameEl = sumEl.querySelector && sumEl.querySelector('.prt-summon-name, .txt-summon-name');
      var sumName = sumNameEl ? String(sumNameEl.textContent || '').trim() : '';
      if (slot >= 1 && slot <= 6) {
        emit({ type: 'summon_hint', slot: slot, summonId: sumId, name: sumName, turn: getTurn() });
        return;
      }
    }

    // 3b. Manual Attack button hint
    if (el.closest('.btn-attack-start')) {
      emit({ type: 'attack_hint', turn: getTurn(), autoActive: isGameAutoActive() });
      return;
    }

    // 4. Full Auto / Semi Auto button (debounced + post-click state sync)
    var autoEl = el.closest('.btn-auto, .btn-ability-auto, #btn-auto');
    if (autoEl) {
      var now = Date.now();
      if (now - lastAutoClickAt < 250) return;
      lastAutoClickAt = now;
      var isSemi = String(autoEl.className || '').includes('semi');
      var wasActive = isGameAutoActive();
      emit({ type: 'auto_click', mode: isSemi ? 'semi' : 'full', wasActive: wasActive, turn: getTurn() });
      setTimeout(function() {
        if (!window.__gbfMacroObserverActive) return;
        emit({ type: 'auto_sync', active: isGameAutoActive(), mode: isSemi ? 'semi' : 'full', turn: getTurn() });
      }, 120);
      return;
    }

    // 5. Guard All button
    if (el.closest('.btn-guard-all')) {
      emit({ type: 'guard_click', turn: getTurn() });
      return;
    }

    // 6. Charge Attack (Ougi) toggle
    var lockEl = el.closest('.btn-lock');
    if (lockEl) {
      var lockCls = String(lockEl.className || '');
      if (lockCls.includes('lock0')) {
        emit({ type: 'ougi_toggle', nextState: 'off', turn: getTurn() });
      } else if (lockCls.includes('lock1')) {
        emit({ type: 'ougi_toggle', nextState: 'on', turn: getTurn() });
      }
      return;
    }

    // 7. Supporter selection card
    var supEl = el.closest('.btn-supporter');
    if (supEl) {
      var nameNode = supEl.querySelector && supEl.querySelector('.prt-summon-name, .txt-summon-name, .prt-supporter-name');
      var rawName = nameNode ? String(nameNode.textContent || '').trim() : '';
      var cleanName = rawName.replace(/Lvl\\s*\\d+/i, '').replace(/\\s+/g, ' ').trim();
      emit({ type: 'supporter_pick', name: cleanName, url: window.location.href });
    }
  }

  document.addEventListener('pointerdown', onPointer, true);
  window.addEventListener('hashchange', function() {
    if (!window.__gbfMacroObserverActive) return;
    emit({ type: 'hash_change', url: window.location.href, hash: window.location.hash, turn: getTurn(), autoActive: isGameAutoActive() });
  });
  setTimeout(function() {
    if (!window.__gbfMacroObserverActive) return;
    if (/^#(raid(_multi|_semi)?|battle)\\/\\d+|replicard\\/battle/.test(window.location.hash || '')) {
      emit({ type: 'auto_sync', active: isGameAutoActive(), turn: getTurn() });
    }
  }, 350);
})();
`;

function getRecorderSnapshot(accountId: string) {
  const rec = macroRecorders.get(accountId);
  if (!rec) {
    return {
      active: false,
      accountId,
      questUrl: '',
      supporterPriority: [],
      chargeAttack: null,
      currentTurn: 1,
      inBattle: false,
      fullAutoActive: false,
      resultReached: false,
      steps: [],
    };
  }
  return {
    active: rec.active,
    accountId: rec.accountId,
    startedAt: rec.startedAt,
    questUrl: rec.questUrl,
    supporterPriority: rec.supporterPriority,
    chargeAttack: rec.chargeAttack,
    currentTurn: rec.currentTurn,
    inBattle: rec.inBattle,
    fullAutoActive: rec.fullAutoActive,
    resultReached: rec.resultReached,
    steps: rec.steps,
  };
}

function getAllRecordersRecord(): Record<string, ReturnType<typeof getRecorderSnapshot>> {
  const out: Record<string, ReturnType<typeof getRecorderSnapshot>> = {};
  for (const id of macroRecorders.keys()) {
    out[id] = getRecorderSnapshot(id);
  }
  return out;
}

function buildTemplateFromRecorder(rec: AccountMacroRecorder) {
  const account = AccountRegistry.getAccountById(rec.accountId);
  const accName = account ? account.name : rec.accountId;
  const steps = rec.steps.map(s => ({ ...s.step }));
  const hasConfirm = steps.some(s => s.code === 'confirm_result');
  if (!hasConfirm && steps.length > 0) {
    steps.push({ code: 'confirm_result', name: 'Confirm Battle Result & Rerun' });
  }
  const tmpl: Record<string, any> = {
    name: `Rekaman Rotasi (${accName})`,
    description: `Hasil rekaman otomatis ${steps.length} step (${rec.currentTurn} turn).`,
    accountId: rec.accountId,
    mode: 'combat',
    questUrl: rec.questUrl || 'https://game.granbluefantasy.jp/#quest/supporter/',
    isSolo: true,
    supporterPriority: rec.supporterPriority.slice(0, 4),
    humanMotor: true,
    stopOnCaptcha: true,
    autoElixir: true,
    autoBerry: false,
    speedProfile: 'fast',
    steps,
  };
  if (rec.chargeAttack === 'on' || rec.chargeAttack === 'off') {
    tmpl.chargeAttack = rec.chargeAttack;
  }
  return tmpl;
}

function broadcastRecorderUpdate(accountId: string): void {
  broadcastEvent('recorder', {
    accountId,
    recorder: getRecorderSnapshot(accountId),
    recorders: getAllRecordersRecord(),
  });
}

function recordMacroStep(rec: AccountMacroRecorder, step: Record<string, any>, label: string, turnOverride?: number): void {
  const turn = turnOverride && turnOverride > 0 ? turnOverride : rec.currentTurn;
  rec.steps.push({ turn, label, step, ts: Date.now() });
  broadcastRecorderUpdate(rec.accountId);
}

function handleRecorderUrlUpdate(rec: AccountMacroRecorder, url: string, isFrameNavigation: boolean): void {
  if (!url) return;
  const hashIdx = url.indexOf('#');
  const hash = hashIdx >= 0 ? url.slice(hashIdx) : '';

  if (hash.startsWith('#quest/supporter/') || hash.startsWith('#replicard/supporter/')) {
    if (rec.questUrl !== url) {
      rec.questUrl = url;
      broadcastRecorderUpdate(rec.accountId);
    }
    return;
  }

  const isBattleHash = /^#(raid(_multi|_semi)?|battle)\/\d+/.test(hash) || hash.includes('replicard/battle');
  if (isBattleHash) {
    const sameBattleReload = isFrameNavigation && rec.inBattle && rec.lastBattleUrl === url;
    rec.inBattle = true;
    rec.lastBattleUrl = url;

    if (sameBattleReload && rec.steps.length > 0) {
      const last = rec.steps[rec.steps.length - 1];
      const sinceLast = Date.now() - last.ts;
      if (rec.fullAutoActive) {
        // Upgrade active Full Auto step to reloadAfterAttack instead of spamming reload entries
        for (let i = rec.steps.length - 1; i >= 0; i--) {
          if (rec.steps[i].step.code === 'auto') {
            if (!rec.steps[i].step.reloadAfterAttack) {
              rec.steps[i].step.reloadAfterAttack = true;
              rec.steps[i].label = 'Full Auto + Refresh F5';
              broadcastRecorderUpdate(rec.accountId);
            }
            break;
          }
        }
      } else if (!(last.step.code === 'reload' && sinceLast < 2000)) {
        // Reload belongs to the turn that just attacked (or current turn if reloading mid-turn)
        const reloadTurn = last.step.code === 'attack' ? last.turn : rec.currentTurn;
        recordMacroStep(rec, { code: 'reload', name: 'Reload F5' }, 'Reload (F5)', reloadTurn);
      }
    }
    return;
  }

  if (hash.startsWith('#result/') || hash.startsWith('#result_multi/')) {
    rec.inBattle = false;
    rec.fullAutoActive = false;
    if (!rec.resultReached) {
      rec.resultReached = true;
      const alreadyHasConfirm = rec.steps.some(s => s.step.code === 'confirm_result');
      if (!alreadyHasConfirm) {
        recordMacroStep(rec, { code: 'confirm_result', name: 'Confirm Battle Result & Rerun' }, 'Result Screen (Selesai)', rec.currentTurn);
      } else {
        broadcastRecorderUpdate(rec.accountId);
      }
    }
  }
}

async function stopMacroRecorder(accountId: string): Promise<AccountMacroRecorder | null> {
  const rec = macroRecorders.get(accountId);
  if (!rec) return null;
  rec.active = false;

  if (rec.listenerSession) {
    if (rec.listenerRef) {
      rec.listenerSession.eventListeners.delete(rec.listenerRef);
    }
    if (rec.injectedScriptId) {
      sendCdpFireAndForget(rec.listenerSession, 'Page.removeScriptToEvaluateOnNewDocument', {
        identifier: rec.injectedScriptId,
      });
    }
    sendCdpFireAndForget(rec.listenerSession, 'Runtime.evaluate', {
      expression: 'window.__gbfMacroObserverActive = false;',
    });
  }
  rec.listenerRef = null;
  rec.listenerSession = null;
  rec.injectedScriptId = null;

  broadcastRecorderUpdate(accountId);
  return rec;
}

async function startMacroRecorder(accountId: string, port: number): Promise<{ ok: true; recorder: ReturnType<typeof getRecorderSnapshot> } | { ok: false; status: number; error: string }> {
  const target = await resolveCdpTarget(port);
  if (!target) {
    return {
      ok: false,
      status: 404,
      error: `Chrome port ${port} belum aktif. Klik "Buka GBF (Headless)" atau buka Chrome bot dulu sebelum merekam.`,
    };
  }

  await stopMacroRecorder(accountId);
  const session = await getOrCreatePreviewSession(port, target);

  const rec: AccountMacroRecorder = {
    active: true,
    accountId,
    port,
    startedAt: Date.now(),
    questUrl: target.url && (target.url.includes('#quest/supporter/') || target.url.includes('#replicard/supporter/')) ? target.url : '',
    supporterPriority: [],
    chargeAttack: null,
    currentTurn: 1,
    inBattle: /#(raid(_multi|_semi)?|battle)\/\d+/.test(target.url || '') || (target.url || '').includes('replicard/battle'),
    lastBattleUrl: target.url || '',
    fullAutoActive: false,
    resultReached: false,
    steps: [],
    pendingSkills: [],
    lastHint: { kind: null, ts: 0 },
    listenerRef: null,
    listenerSession: session,
    injectedScriptId: null,
  };

  macroRecorders.set(accountId, rec);

  await sendCdpPreviewCommand(port, target, 'Network.enable').catch(() => null);
  await sendCdpPreviewCommand(port, target, 'Page.enable').catch(() => null);
  await sendCdpPreviewCommand(port, target, 'Runtime.enable').catch(() => null);
  await sendCdpPreviewCommand(port, target, 'Runtime.addBinding', { name: '__gbfMacroEvent' }).catch(() => null);

  const addedScript = await sendCdpPreviewCommand(port, target, 'Page.addScriptToEvaluateOnNewDocument', {
    source: MACRO_RECORDER_OBSERVER_SCRIPT,
  }).catch(() => null);
  if (addedScript && typeof addedScript.identifier === 'string') {
    rec.injectedScriptId = addedScript.identifier;
  }
  await sendCdpPreviewCommand(port, target, 'Runtime.evaluate', {
    expression: MACRO_RECORDER_OBSERVER_SCRIPT,
  }).catch(() => null);

  const onCdpEvent = (method: string, params: any) => {
    if (!rec.active) return;

    // 1. In-page DOM observer binding events
    if (method === 'Runtime.bindingCalled' && params?.name === '__gbfMacroEvent') {
      let ev: any;
      try {
        ev = JSON.parse(String(params.payload || '{}'));
      } catch {
        return;
      }
      if (typeof ev.turn === 'number' && ev.turn > rec.currentTurn) {
        rec.currentTurn = ev.turn;
      }
      if (ev.type === 'skill_hint') {
        const safeC = Math.max(1, Math.min(4, Number(ev.character || 1) || 1));
        const safeS = Math.max(1, Math.min(4, Number(ev.skill || 1) || 1));
        const abilName = String(ev.name || '').trim() || undefined;
        const detectedPhase = detectVikalaSkill2Form({ abilityName: abilName }) || undefined;
        const nowTs = Date.now();
        rec.pendingSkills = rec.pendingSkills.filter(p => nowTs - p.ts < 60000);
        const stepObj: Record<string, any> = {
          code: 'skill',
          character: safeC,
          skill: safeS,
          ensureCast: true,
          waitForNetwork: 'ability_result.json',
        };
        if (detectedPhase) stepObj.skillPhase = detectedPhase;
        const lbl = formatRecordedSkillLabel(safeC, safeS, undefined, undefined, undefined, abilName, detectedPhase);
        recordMacroStep(rec, stepObj, lbl);
        const committedRef = rec.steps[rec.steps.length - 1];
        rec.pendingSkills.push({
          stepRef: committedRef,
          character: safeC,
          skill: safeS,
          name: abilName,
          pendingChoices: [],
          ts: nowTs,
        });
        rec.lastHint = {
          kind: 'skill',
          character: safeC,
          skill: safeS,
          name: abilName,
          pendingTargetCharacter: undefined,
          pendingChoices: [],
          ts: nowTs,
        };
      } else if (ev.type === 'skill_unqueue') {
        const cNum = Number(ev.character || 0);
        const sNum = Number(ev.skill || 0);
        for (let idx = rec.pendingSkills.length - 1; idx >= 0; idx--) {
          const item = rec.pendingSkills[idx];
          if (item.character === cNum && item.skill === sNum) {
            rec.pendingSkills.splice(idx, 1);
            const stepIdx = rec.steps.indexOf(item.stepRef);
            if (stepIdx !== -1) rec.steps.splice(stepIdx, 1);
            broadcastRecorderUpdate(rec.accountId);
            break;
          }
        }
      } else if (ev.type === 'potion_hint') {
        const pHint = ev.potionType === 'blue' ? 'blue' : (ev.potionType === 'elixir' ? 'elixir' : 'green');
        rec.lastHint = {
          kind: 'potion',
          potionType: pHint,
          ts: Date.now(),
        };
      } else if (ev.type === 'popup_target_hint') {
        const tc = Number(ev.targetCharacter || 0);
        if (rec.lastHint.kind === 'potion') {
          if (tc >= 1 && tc <= 4) rec.lastHint.pendingTargetCharacter = tc;
          rec.lastHint.ts = Date.now();
        } else {
          const latest = rec.pendingSkills[rec.pendingSkills.length - 1];
          if (latest && tc >= 1 && tc <= 4) {
            latest.stepRef.step.targetCharacter = tc;
            latest.stepRef.label = formatRecordedSkillLabel(
              latest.character,
              latest.skill,
              tc,
              latest.stepRef.step.skillChoices,
              latest.stepRef.step.skillChoiceLabels,
              latest.name,
              latest.stepRef.step.skillPhase
            );
            latest.ts = Date.now();
            broadcastRecorderUpdate(rec.accountId);
          }
          if (rec.lastHint.kind === 'skill') {
            if (tc >= 1 && tc <= 4) rec.lastHint.pendingTargetCharacter = tc;
            rec.lastHint.ts = Date.now();
          }
        }
      } else if (ev.type === 'popup_choice_hint') {
        const idx = Math.max(1, Math.min(20, Number(ev.choiceIndex || 1) || 1));
        const cid = String(ev.choiceId || '').trim() || undefined;
        const clbl = String(ev.choiceLabel || '').trim() || undefined;
        const latest = rec.pendingSkills[rec.pendingSkills.length - 1];
        if (latest) {
          const existingPos = latest.pendingChoices.findIndex(item => item.index === idx && item.id === cid);
          if (existingPos !== -1) {
            latest.pendingChoices.splice(existingPos, 1);
          } else if (latest.pendingChoices.length < 10) {
            latest.pendingChoices.push({ index: idx, id: cid, label: clbl });
          }
          if (latest.pendingChoices.length > 0) {
            latest.stepRef.step.skillChoices = latest.pendingChoices.map(c => c.index || c.label || c.id || 1);
            const cleanLabels = latest.pendingChoices.map(c => c.label).filter((v): v is string => Boolean(v));
            if (cleanLabels.length > 0) latest.stepRef.step.skillChoiceLabels = cleanLabels;
            else delete latest.stepRef.step.skillChoiceLabels;
          } else {
            delete latest.stepRef.step.skillChoices;
            delete latest.stepRef.step.skillChoiceLabels;
          }
          latest.stepRef.label = formatRecordedSkillLabel(
            latest.character,
            latest.skill,
            latest.stepRef.step.targetCharacter,
            latest.stepRef.step.skillChoices,
            latest.stepRef.step.skillChoiceLabels,
            latest.name,
            latest.stepRef.step.skillPhase
          );
          latest.ts = Date.now();
          broadcastRecorderUpdate(rec.accountId);
        }
        if (rec.lastHint.kind === 'skill') {
          const list = Array.isArray(rec.lastHint.pendingChoices) ? [...rec.lastHint.pendingChoices] : [];
          const existingPos = list.findIndex(item => item.index === idx && item.id === cid);
          if (existingPos !== -1) list.splice(existingPos, 1);
          else if (list.length < 10) list.push({ index: idx, id: cid, label: clbl });
          rec.lastHint.pendingChoices = list;
          rec.lastHint.ts = Date.now();
        }
      } else if (ev.type === 'popup_cancel_hint') {
        if (rec.lastHint.kind === 'potion') {
          rec.lastHint = { kind: null, ts: 0 };
        } else {
          const latest = rec.pendingSkills.pop();
          if (latest) {
            const stepIdx = rec.steps.indexOf(latest.stepRef);
            if (stepIdx !== -1) rec.steps.splice(stepIdx, 1);
            broadcastRecorderUpdate(rec.accountId);
          }
          if (rec.lastHint.kind === 'skill') {
            rec.lastHint.pendingTargetCharacter = undefined;
            rec.lastHint.pendingChoices = [];
          }
        }
      } else if (ev.type === 'quick_summon_hint') {
        rec.lastHint = { kind: 'quick_call', ts: Date.now() };
      } else if (ev.type === 'summon_hint') {
        rec.lastHint = { kind: 'summon', slot: ev.slot, summonId: ev.summonId, name: ev.name, ts: Date.now() };
      } else if (ev.type === 'attack_hint') {
        rec.lastHint = { kind: 'attack', ts: Date.now() };
      } else if (ev.type === 'auto_click') {
        const nextActive = typeof ev.wasActive === 'boolean' ? !ev.wasActive : !rec.fullAutoActive;
        rec.fullAutoActive = nextActive;
        if (rec.fullAutoActive) {
          const mode = ev.mode === 'semi' ? 'semi' : 'full';
          const alreadyHasAuto = rec.steps.length > 0 && rec.steps[rec.steps.length - 1].step.code === 'auto';
          if (!alreadyHasAuto) {
            recordMacroStep(
              rec,
              { code: 'auto', mode, reloadAfterAttack: false, delayAfterMs: 400, timeoutMs: 600000 },
              mode === 'semi' ? 'Semi Auto' : 'Full Auto'
            );
          } else {
            broadcastRecorderUpdate(rec.accountId);
          }
        } else {
          broadcastRecorderUpdate(rec.accountId);
        }
      } else if (ev.type === 'auto_sync') {
        const synced = Boolean(ev.active);
        if (rec.fullAutoActive !== synced) {
          rec.fullAutoActive = synced;
          if (synced) {
            const mode = ev.mode === 'semi' ? 'semi' : 'full';
            const alreadyHasAuto = rec.steps.length > 0 && rec.steps[rec.steps.length - 1].step.code === 'auto';
            if (!alreadyHasAuto) {
              recordMacroStep(
                rec,
                { code: 'auto', mode, reloadAfterAttack: false, delayAfterMs: 400, timeoutMs: 600000 },
                mode === 'semi' ? 'Semi Auto' : 'Full Auto'
              );
            } else {
              broadcastRecorderUpdate(rec.accountId);
            }
          } else {
            broadcastRecorderUpdate(rec.accountId);
          }
        }
      } else if (ev.type === 'guard_click') {
        const last = rec.steps[rec.steps.length - 1];
        if (!last || last.step.code !== 'guard' || Date.now() - last.ts > 1500) {
          recordMacroStep(rec, { code: 'guard', name: 'Guard All' }, 'Guard All');
        }
      } else if (ev.type === 'ougi_toggle') {
        rec.chargeAttack = ev.nextState === 'off' ? 'off' : 'on';
        broadcastRecorderUpdate(rec.accountId);
      } else if (ev.type === 'supporter_pick') {
        if (ev.url && (ev.url.includes('#quest/supporter/') || ev.url.includes('#replicard/supporter/'))) {
          rec.questUrl = ev.url;
        }
        const cleaned = String(ev.name || '').trim();
        if (cleaned && !rec.supporterPriority.includes(cleaned)) {
          rec.supporterPriority.push(cleaned);
        }
        broadcastRecorderUpdate(rec.accountId);
      } else if (ev.type === 'hash_change') {
        handleRecorderUrlUpdate(rec, String(ev.url || ''), false);
      }
      return;
    }

    // 2. Navigation & F5 reload detection
    if (method === 'Page.frameNavigated' && params?.frame && !params.frame.parentId) {
      handleRecorderUrlUpdate(rec, String(params.frame.url || ''), true);
      return;
    }
    if (method === 'Page.navigatedWithinDocument' && params?.url) {
      handleRecorderUrlUpdate(rec, String(params.url || ''), false);
      return;
    }

    // 3. Authoritative GBF Combat Network Requests
    if (method === 'Network.requestWillBeSent' && params?.request?.url) {
      const reqUrl = String(params.request.url);
      let postObj: any = null;
      if (typeof params.request.postData === 'string' && params.request.postData.trim().startsWith('{')) {
        try {
          postObj = JSON.parse(params.request.postData);
        } catch {}
      }

      if (reqUrl.includes('ability_result.json')) {
        const nowNetTs = Date.now();
        rec.pendingSkills = rec.pendingSkills.filter(p => nowNetTs - p.ts < 60000);

        const charFromNet = postObj && postObj.ability_character_num !== undefined ? Number(postObj.ability_character_num) + 1 : 0;
        const aimFromNet = postObj && postObj.ability_aim_num !== undefined && postObj.ability_aim_num !== '' ? Number(postObj.ability_aim_num) + 1 : 0;
        const abilId = postObj && postObj.ability_id ? String(postObj.ability_id) : '';

        const netChoiceRaw: Array<string | number> = [];
        for (const key of ['ability_sub_param', 'select_list', 'choice_list', 'select_id', 'choice_id', 'ability_choice', 'sub_ability_id']) {
          const val = postObj?.[key];
          if (Array.isArray(val)) {
            for (const v of val) {
              if (v !== undefined && v !== null && String(v).trim() !== '') netChoiceRaw.push(v);
            }
          } else if (val !== undefined && val !== null && String(val).trim() !== '' && String(val) !== '0') {
            netChoiceRaw.push(val);
          }
        }

        // Deduplicate against skills already recorded immediately on button press (FIFO queue)
        let matchedIdx = -1;
        if (charFromNet >= 1 && charFromNet <= 4) {
          matchedIdx = rec.pendingSkills.findIndex(p => p.character === charFromNet);
        } else if (rec.pendingSkills.length > 0) {
          matchedIdx = 0;
        }
        if (matchedIdx !== -1) {
          const matched = rec.pendingSkills.splice(matchedIdx, 1)[0];
          let enriched = false;
          if (aimFromNet >= 1 && aimFromNet <= 4 && !matched.stepRef.step.targetCharacter) {
            matched.stepRef.step.targetCharacter = aimFromNet;
            enriched = true;
          }
          if (netChoiceRaw.length > 0 && (!Array.isArray(matched.stepRef.step.skillChoices) || matched.stepRef.step.skillChoices.length === 0)) {
            matched.stepRef.step.skillChoices = netChoiceRaw.map(v => (/^\d+$/.test(String(v)) ? Number(v) : String(v)));
            enriched = true;
          }
          if (enriched) {
            matched.stepRef.label = formatRecordedSkillLabel(
              matched.character,
              matched.skill,
              matched.stepRef.step.targetCharacter,
              matched.stepRef.step.skillChoices,
              matched.stepRef.step.skillChoiceLabels,
              matched.name,
              matched.stepRef.step.skillPhase
            );
            broadcastRecorderUpdate(rec.accountId);
          }
          return;
        }

        const hintFresh = rec.lastHint.kind === 'skill' && nowNetTs - rec.lastHint.ts < 25000;
        // Ignore auto-casted skills while Full Auto is active unless the user manually clicked a skill
        if (rec.fullAutoActive && !hintFresh) return;

        const pendingTargetChar = hintFresh && rec.lastHint.pendingTargetCharacter ? rec.lastHint.pendingTargetCharacter : 0;
        const pendingChoicesSnap = hintFresh && Array.isArray(rec.lastHint.pendingChoices) ? [...rec.lastHint.pendingChoices] : [];
        const finalTargetChar = aimFromNet >= 1 && aimFromNet <= 4 ? aimFromNet : (pendingTargetChar >= 1 && pendingTargetChar <= 4 ? pendingTargetChar : 0);

        const commitSkill = (cNum: number, sNum: number, abilName?: string) => {
          if (!rec.active) return;
          const safeC = cNum >= 1 && cNum <= 4 ? cNum : 1;
          const safeS = sNum >= 1 && sNum <= 4 ? sNum : 1;
          const detectedPhase = detectVikalaSkill2Form({ abilityName: abilName }) || undefined;
          const stepObj: Record<string, any> = {
            code: 'skill',
            character: safeC,
            skill: safeS,
            ensureCast: true,
            waitForNetwork: 'ability_result.json',
          };
          if (detectedPhase) stepObj.skillPhase = detectedPhase;
          if (finalTargetChar >= 1 && finalTargetChar <= 4) {
            stepObj.targetCharacter = finalTargetChar;
          }
          if (pendingChoicesSnap.length > 0) {
            stepObj.skillChoices = pendingChoicesSnap.map(c => c.index || c.label || c.id || 1);
            const cleanLabels = pendingChoicesSnap.map(c => c.label).filter((v): v is string => Boolean(v));
            if (cleanLabels.length > 0) stepObj.skillChoiceLabels = cleanLabels;
          } else if (netChoiceRaw.length > 0) {
            stepObj.skillChoices = netChoiceRaw.map(v => (/^\d+$/.test(String(v)) ? Number(v) : String(v)));
          }
          const lbl = formatRecordedSkillLabel(
            safeC,
            safeS,
            finalTargetChar,
            stepObj.skillChoices,
            stepObj.skillChoiceLabels,
            abilName,
            detectedPhase
          );
          recordMacroStep(rec, stepObj, lbl);
        };

        if (hintFresh && rec.lastHint.character && rec.lastHint.skill && (!charFromNet || rec.lastHint.character === charFromNet)) {
          const { character, skill, name } = rec.lastHint;
          rec.lastHint = { kind: null, ts: 0 };
          commitSkill(character, skill, name);
        } else if (abilId && rec.listenerSession) {
          // Resolve exact skill slot 1..4 from stage.pJsnData.ability
          sendCdpPreviewCommand(port, target, 'Runtime.evaluate', {
            returnByValue: true,
            expression: `(function(aid, cHint){
              try {
                var map = window.stage && window.stage.pJsnData && window.stage.pJsnData.ability || {};
                for (var k in map) {
                  var ch = map[k];
                  if (!ch || !ch.list) continue;
                  var cNum = (ch.pos !== undefined ? Number(ch.pos) : Number(k) - 1) + 1;
                  for (var sk in ch.list) {
                    var ab = Array.isArray(ch.list[sk]) ? ch.list[sk][0] : ch.list[sk];
                    if (ab && String(ab['ability-id']) === String(aid)) {
                      return { character: cNum, skill: Number(sk), name: String(ab['ability-name'] || '') };
                    }
                  }
                }
              } catch (e) {}
              return { character: cHint || 1, skill: 1, name: '' };
            })(${JSON.stringify(abilId)}, ${charFromNet || 1})`,
          }).then(res => {
            const val = res?.result?.value || { character: charFromNet || 1, skill: 1, name: '' };
            commitSkill(Number(val.character) || 1, Number(val.skill) || 1, val.name || '');
          }).catch(() => {
            commitSkill(charFromNet || 1, 1);
          });
        } else {
          commitSkill(charFromNet || 1, 1);
        }
        return;
      }

      if (reqUrl.includes('summon_result.json')) {
        const hintAge = Date.now() - rec.lastHint.ts;
        const summonHintFresh = (rec.lastHint.kind === 'quick_call' || rec.lastHint.kind === 'summon') && hintAge < 8000;
        if (rec.fullAutoActive && !summonHintFresh) return;
        if (rec.lastHint.kind === 'quick_call' && hintAge < 5000) {
          rec.lastHint = { kind: null, ts: 0 };
          recordMacroStep(rec, { code: 'quick_call', waitForNetwork: 'summon_result.json' }, 'Quick Summon');
          return;
        }
        if (rec.lastHint.kind === 'summon' && rec.lastHint.slot && hintAge < 8000) {
          const slot = rec.lastHint.slot;
          const sumName = rec.lastHint.name || '';
          rec.lastHint = { kind: null, ts: 0 };
          recordMacroStep(
            rec,
            { code: 'summon', slot, ensureCast: true, waitForNetwork: 'summon_result.json' },
            `Summon Slot ${slot}` + (sumName ? ` (${sumName})` : '')
          );
          return;
        }
        const sumId = postObj && postObj.summon_id ? String(postObj.summon_id) : '';
        if (sumId) {
          sendCdpPreviewCommand(port, target, 'Runtime.evaluate', {
            returnByValue: true,
            expression: `(function(sid){
              try {
                var el = document.querySelector('.lis-summon[summon-id="' + sid + '"]');
                if (el) return Number(el.getAttribute('pos') || 0);
              } catch (e) {}
              return 0;
            })(${JSON.stringify(sumId)})`,
          }).then(res => {
            const slot = Number(res?.result?.value || 0);
            if (slot >= 1 && slot <= 6) {
              recordMacroStep(rec, { code: 'summon', slot, ensureCast: true, waitForNetwork: 'summon_result.json' }, `Summon Slot ${slot}`);
            } else {
              recordMacroStep(rec, { code: 'quick_call', waitForNetwork: 'summon_result.json' }, 'Quick Summon');
            }
          }).catch(() => {
            recordMacroStep(rec, { code: 'quick_call', waitForNetwork: 'summon_result.json' }, 'Quick Summon');
          });
        } else {
          recordMacroStep(rec, { code: 'quick_call', waitForNetwork: 'summon_result.json' }, 'Quick Summon');
        }
        return;
      }

      if (reqUrl.includes('normal_attack_result.json')) {
        const attackHintFresh = rec.lastHint.kind === 'attack' && Date.now() - rec.lastHint.ts < 6000;
        const netTurn = postObj && Number(postObj.turn) > 0 ? Number(postObj.turn) : 0;
        const turnNow = Math.max(rec.currentTurn, netTurn);

        if (rec.fullAutoActive && !attackHintFresh) {
          // Keep live turn counter and Full Auto step label advancing instead of appearing frozen
          rec.currentTurn = turnNow + 1;
          for (let i = rec.steps.length - 1; i >= 0; i--) {
            if (rec.steps[i].step.code === 'auto') {
              const baseLbl = rec.steps[i].step.reloadAfterAttack
                ? 'Full Auto + Refresh F5'
                : rec.steps[i].step.mode === 'semi'
                  ? 'Semi Auto'
                  : 'Full Auto';
              rec.steps[i].label = `${baseLbl} (sampai Turn ${rec.currentTurn})`;
              break;
            }
          }
          broadcastRecorderUpdate(rec.accountId);
          return;
        }

        if (rec.lastHint.kind === 'attack') {
          rec.lastHint = { kind: null, ts: 0 };
        }
        if (attackHintFresh && rec.fullAutoActive) {
          rec.fullAutoActive = false;
        }
        recordMacroStep(rec, { code: 'attack', waitForNetwork: 'normal_attack_result.json' }, 'Attack', turnNow);
        rec.currentTurn = turnNow + 1;
        broadcastRecorderUpdate(rec.accountId);
        return;
      }

      if (reqUrl.includes('temporary_item_result.json')) {
        let queryItemId = '';
        try {
          queryItemId = new URL(reqUrl).searchParams.get('item_id') || '';
        } catch {}
        const itemId = String(
          postObj?.item_id ??
          postObj?.temporary_item_id ??
          postObj?.use_item_id ??
          postObj?.potion_id ??
          queryItemId ??
          ''
        ).trim();
        const hintFreshPotion = rec.lastHint.kind === 'potion' && (Date.now() - rec.lastHint.ts) < 15000;
        const hintType = hintFreshPotion ? rec.lastHint.potionType : undefined;
        const hintTarget = hintFreshPotion ? rec.lastHint.pendingTargetCharacter : undefined;
        const rawCharNum = postObj?.character_num ?? postObj?.target_num ?? '';
        const hasCharTarget =
          (rawCharNum !== '' && rawCharNum !== undefined && rawCharNum !== null) ||
          (typeof hintTarget === 'number' && hintTarget >= 1 && hintTarget <= 4);

        let pType: 'green' | 'blue' | 'elixir';
        if (itemId === '2') pType = 'blue';
        else if (itemId === '3') pType = 'elixir';
        else if (itemId === '1') pType = 'green';
        else if (hintType) pType = hintType;
        else if (hasCharTarget) pType = 'green';
        else pType = 'blue';

        let targetCharacter: number | undefined;
        if (pType === 'green') {
          if (typeof hintTarget === 'number' && hintTarget >= 1 && hintTarget <= 4) {
            targetCharacter = hintTarget;
          } else if (rawCharNum !== '' && Number.isFinite(Number(rawCharNum))) {
            const n = Number(rawCharNum);
            if (n >= 0 && n <= 3) targetCharacter = n + 1;
            else if (n >= 1 && n <= 4) targetCharacter = n;
          }
        }

        if (rec.lastHint.kind === 'potion') {
          rec.lastHint = { kind: null, ts: 0 };
        }
        const label = pType === 'blue'
          ? 'Blue Potion'
          : (pType === 'elixir'
            ? 'Full Elixir'
            : (targetCharacter ? `Green Potion -> Char ${targetCharacter}` : 'Green Potion'));
        recordMacroStep(
          rec,
          {
            code: 'heal',
            potionType: pType,
            ...(targetCharacter ? { targetCharacter } : {}),
          },
          `Heal (${label})`
        );
      }
    }
  };

  rec.listenerRef = onCdpEvent;
  session.eventListeners.add(onCdpEvent);
  broadcastRecorderUpdate(accountId);
  return { ok: true, recorder: getRecorderSnapshot(accountId) };
}

// Bagian ini mengatur manajemen sesi websocket CDP preview dan distribusi frame screencast ke browser.
function closePreviewSession(port: number): void {
  const existing = previewSessions.get(port);
  if (!existing) return;
  previewSessions.delete(port);
  for (const [, p] of existing.pending) {
    clearTimeout(p.timer);
    p.reject(new Error('CDP preview session closed'));
  }
  existing.pending.clear();
  existing.eventListeners.clear();
  try {
    existing.ws.close();
  } catch {}
}

function sendCdpFireAndForget(session: CdpPreviewSession, method: string, params: Record<string, unknown> = {}): void {
  if (session.ws.readyState !== WebSocket.OPEN) return;
  try {
    const id = session.nextId++;
    session.ws.send(JSON.stringify({ id, method, params }));
  } catch {}
}

function broadcastHubEvent(hub: ScreencastHub, event: string, dataStr: string): void {
  const payload = `event: ${event}\ndata: ${dataStr}\n\n`;
  for (const client of Array.from(hub.clients)) {
    try {
      // Backpressure guard: drop frame if client socket buffer is already backed up
      if (event === 'frame' && (client.raw as any).writableLength > 512 * 1024) {
        continue;
      }
      client.raw.write(payload);
    } catch {
      hub.clients.delete(client);
    }
  }
}

function detachHubListener(hub: ScreencastHub, sendStopCommand = true): void {
  if (hub.listenerSession && hub.listenerRef) {
    hub.listenerSession.eventListeners.delete(hub.listenerRef);
    if (sendStopCommand && hub.streaming) {
      sendCdpFireAndForget(hub.listenerSession, 'Page.stopScreencast');
    }
  }
  hub.listenerRef = null;
  hub.listenerSession = null;
  hub.streaming = false;
  hub.activeTargetId = null;
}

function stopScreencastHub(port: number): void {
  const hub = screencastHubs.get(port);
  if (!hub) return;
  if (hub.monitorTimer) {
    clearInterval(hub.monitorTimer);
    hub.monitorTimer = null;
  }
  detachHubListener(hub, true);
  screencastHubs.delete(port);
}

async function syncScreencastHub(hub: ScreencastHub, forceRestart = false): Promise<void> {
  if (hub.syncing || hub.clients.size === 0) return;
  hub.syncing = true;
  try {
    const target = await resolveCdpTarget(hub.port);
    if (!target) {
      detachHubListener(hub, false);
      closePreviewSession(hub.port);
      hub.lastFrameBase64 = null;
      const nextStatus = {
        online: false,
        isStandby: false,
        port: hub.port,
        url: '',
        title: '',
        mode: 'screencast',
      };
      const key = JSON.stringify(nextStatus);
      if (key !== hub.lastStatusKey) {
        hub.lastStatus = nextStatus;
        hub.lastStatusKey = key;
        broadcastHubEvent(hub, 'status', key);
      }
      return;
    }

    const isStandby = target.url === 'about:blank' || target.url === '' || target.url === 'chrome://newtab/';
    if (isStandby) {
      detachHubListener(hub, true);
      hub.lastFrameBase64 = null;
      const nextStatus = {
        online: true,
        isStandby: true,
        port: hub.port,
        url: target.url || 'about:blank',
        title: target.title || 'Standby',
        mode: 'screencast',
      };
      const key = JSON.stringify(nextStatus);
      if (key !== hub.lastStatusKey) {
        hub.lastStatus = nextStatus;
        hub.lastStatusKey = key;
        broadcastHubEvent(hub, 'status', key);
      }
      return;
    }

    const nextStatus = {
      online: true,
      isStandby: false,
      port: hub.port,
      url: target.url,
      title: target.title,
      mode: 'screencast',
    };
    const key = JSON.stringify(nextStatus);
    if (key !== hub.lastStatusKey) {
      hub.lastStatus = nextStatus;
      hub.lastStatusKey = key;
      broadcastHubEvent(hub, 'status', key);
    }

    const needAttach =
      forceRestart ||
      !hub.streaming ||
      hub.activeTargetId !== target.id ||
      !hub.listenerSession ||
      hub.listenerSession.ws.readyState !== WebSocket.OPEN;

    if (!needAttach) return;

    detachHubListener(hub, true);
    const session = await getOrCreatePreviewSession(hub.port, target);
    const startedAt = Date.now();
    hub.activeTargetId = target.id;
    hub.streaming = true;
    hub.listenerSession = session;

    const onEvent = (method: string, params: any) => {
      if (method !== 'Page.screencastFrame' || !params) return;
      if (typeof params.sessionId === 'number') {
        sendCdpFireAndForget(session, 'Page.screencastFrameAck', { sessionId: params.sessionId });
      }
      if (typeof params.data === 'string' && params.data.length > 0) {
        hub.lastFrameAt = Date.now();
        hub.lastFrameBase64 = params.data;
        broadcastHubEvent(hub, 'frame', params.data);
      }
    };

    hub.listenerRef = onEvent;
    session.eventListeners.add(onEvent);

    await sendCdpPreviewCommand(
      hub.port,
      target,
      'Page.startScreencast',
      {
        format: 'jpeg',
        quality: hub.quality,
        maxWidth: 600,
        maxHeight: 960,
        everyNthFrame: hub.everyNthFrame,
      },
      3000
    );

    // Fallback initial frame for completely static pages that haven't repainted yet
    setTimeout(async () => {
      if (hub.clients.size === 0 || !hub.streaming || hub.activeTargetId !== target.id) return;
      if (hub.lastFrameAt >= startedAt) return;
      try {
        const shot = await sendCdpPreviewCommand(
          hub.port,
          target,
          'Page.captureScreenshot',
          { format: 'jpeg', quality: hub.quality },
          2500
        );
        if (shot?.data && hub.clients.size > 0 && hub.lastFrameAt < startedAt) {
          hub.lastFrameAt = Date.now();
          hub.lastFrameBase64 = shot.data;
          broadcastHubEvent(hub, 'frame', shot.data);
        }
      } catch {}
    }, 280);
  } catch {
    detachHubListener(hub, false);
  } finally {
    hub.syncing = false;
  }
}

async function resolveCdpTarget(port: number): Promise<CdpTargetInfo | null> {
  try {
    const res = await fetch(`http://127.0.0.1:${port}/json/list`, { signal: AbortSignal.timeout(1500) });
    if (!res.ok) return null;
    const targets = (await res.json()) as CdpTargetInfo[];
    if (!Array.isArray(targets)) return null;
    const pages = targets.filter(t => t && t.type === 'page' && t.webSocketDebuggerUrl && !String(t.url || '').startsWith('devtools://'));
    if (pages.length === 0) return null;

    const gbfPage =
      pages.find(t => t.url.includes('game.granbluefantasy.jp') && (t.url.includes('#raid') || t.url.includes('#battle') || t.url.includes('replicard'))) ||
      pages.find(t => t.url.includes('game.granbluefantasy.jp') || t.url.includes('mbga.jp') || t.url.includes('mobage.jp'));
    return gbfPage || pages[0];
  } catch {
    return null;
  }
}

async function getOrCreatePreviewSession(port: number, target: CdpTargetInfo): Promise<CdpPreviewSession> {
  const existing = previewSessions.get(port);
  if (existing && existing.targetId === target.id && existing.ws.readyState === WebSocket.OPEN) {
    return existing;
  }
  closePreviewSession(port);

  const wsUrl = target.webSocketDebuggerUrl!;
  return await new Promise<CdpPreviewSession>((resolve, reject) => {
    const ws = new WebSocket(wsUrl);
    const session: CdpPreviewSession = {
      targetId: target.id,
      wsUrl,
      ws,
      nextId: 1,
      pending: new Map(),
      eventListeners: new Set(),
    };

    const connectTimer = setTimeout(() => {
      try {
        ws.close();
      } catch {}
      reject(new Error('CDP preview WebSocket connect timeout'));
    }, 3000);

    ws.addEventListener('open', () => {
      clearTimeout(connectTimer);
      previewSessions.set(port, session);
      resolve(session);
    });

    ws.addEventListener('message', ev => {
      try {
        const msg = JSON.parse(String(ev.data));
        if (typeof msg.id === 'number' && session.pending.has(msg.id)) {
          const waiter = session.pending.get(msg.id)!;
          session.pending.delete(msg.id);
          clearTimeout(waiter.timer);
          if (msg.error) {
            waiter.reject(new Error(msg.error.message || 'CDP error'));
          } else {
            waiter.resolve(msg.result);
          }
        } else if (typeof msg.method === 'string' && session.eventListeners.size > 0) {
          for (const listener of Array.from(session.eventListeners)) {
            try {
              listener(msg.method, msg.params);
            } catch {}
          }
        }
      } catch {}
    });

    ws.addEventListener('close', () => {
      clearTimeout(connectTimer);
      if (previewSessions.get(port) === session) {
        closePreviewSession(port);
      }
    });

    ws.addEventListener('error', () => {
      clearTimeout(connectTimer);
      if (previewSessions.get(port) === session) {
        closePreviewSession(port);
      }
      reject(new Error('CDP preview WebSocket error'));
    });
  });
}

async function sendCdpPreviewCommand(
  port: number,
  target: CdpTargetInfo,
  method: string,
  params: Record<string, unknown> = {},
  timeoutMs = 3000
): Promise<any> {
  const session = await getOrCreatePreviewSession(port, target);
  const id = session.nextId++;
  return await new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      session.pending.delete(id);
      reject(new Error(`CDP ${method} timed out`));
    }, timeoutMs);
    session.pending.set(id, { resolve, reject, timer });
    try {
      session.ws.send(JSON.stringify({ id, method, params }));
    } catch (err: any) {
      clearTimeout(timer);
      session.pending.delete(id);
      reject(err);
    }
  });
}

function resolveBunExecutable(): string {
  if (process.execPath && path.basename(process.execPath).toLowerCase().startsWith('bun')) {
    return process.execPath;
  }
  const homeBun = path.join(process.env.USERPROFILE || process.env.HOME || '', '.bun', 'bin', process.platform === 'win32' ? 'bun.exe' : 'bun');
  if (fs.existsSync(homeBun)) return homeBun;
  return 'bun';
}

// Bagian ini mengatur seluruh endpoint Fastify API REST, SSE real-time, serta loop scheduler kalender.
async function startDashboardServer(): Promise<void> {
  const app = Fastify({ logger: false });
  await app.register(fastifyCors, { origin: '*' });

  app.get('/', async (_req: FastifyRequest, reply: FastifyReply) => {
    if (!fs.existsSync(DASHBOARD_HTML_PATH)) {
      reply.code(404);
      return { error: 'Dashboard UI file not found.' };
    }
    reply.type('text/html; charset=utf-8');
    return fs.readFileSync(DASHBOARD_HTML_PATH, 'utf-8');
  });

  app.get('/dashboard-manifest.json', async (_req: FastifyRequest, reply: FastifyReply) => {
    const manifestPath = path.join(ROOT_DIR, 'public', 'dashboard-manifest.json');
    if (!fs.existsSync(manifestPath)) {
      reply.code(404);
      return { error: 'Manifest not found.' };
    }
    reply.type('application/manifest+json; charset=utf-8');
    return fs.readFileSync(manifestPath, 'utf-8');
  });

  app.get('/dashboard-icon.svg', async (_req: FastifyRequest, reply: FastifyReply) => {
    const iconPath = path.join(ROOT_DIR, 'public', 'dashboard-icon.svg');
    if (!fs.existsSync(iconPath)) {
      reply.code(404);
      return { error: 'Icon not found.' };
    }
    reply.type('image/svg+xml; charset=utf-8');
    return fs.readFileSync(iconPath, 'utf-8');
  });

  app.get('/api/state', async (req: FastifyRequest) => {
    const queryAccountId = String((req.query as any)?.accountId || '').trim();
    const accountsRaw = AccountRegistry.loadAccounts();
    const accounts = await Promise.all(
      accountsRaw.map(async acc => {
        const cookieFile = path.join(ROOT_DIR, 'data', `${acc.id}-cookies.json`);
        let cookieCount = 0;
        if (fs.existsSync(cookieFile)) {
          try {
            const parsed = JSON.parse(fs.readFileSync(cookieFile, 'utf-8'));
            cookieCount = Array.isArray(parsed) ? parsed.length : 0;
          } catch {}
        }
        const cdpOnline = await probePortOpen(acc.cdpPort, 180);
        const st = getOrCreateJobState(acc.id);
        const sc = getOrCreateScheduleState(acc.id);
        return {
          id: acc.id,
          name: acc.name,
          enabled: acc.enabled,
          service: acc.service,
          cdpPort: acc.cdpPort,
          cookieCount,
          cdpOnline,
          running: st.running,
          templateId: st.templateId,
          currentRun: st.currentRun,
          completedRuns: st.completedRuns,
          finishingAfterRun: st.finishingAfterRun,
          captchaDetected: st.captchaDetected,
          scheduled: sc.active,
        };
      })
    );

    const jobs = getAllJobsRecord();
    const schedules = getAllSchedulesRecord();
    const settingsByAccount = getAllSettingsByAccountRecord();
    const statsByAccount = getAllStatsRecord();
    const defaultId = queryAccountId || accounts.find(a => a.enabled)?.id || accounts[0]?.id || 'acc1';

    return {
      jobs,
      schedules,
      settingsByAccount,
      statsByAccount,
      recorders: getAllRecordersRecord(),
      job: jobs[defaultId] || getOrCreateJobState(defaultId),
      schedule: schedules[defaultId] || getOrCreateScheduleState(defaultId),
      accounts,
      settings: settingsByAccount[defaultId] || getSettingsForAccount(defaultId),
      stats: statsByAccount[defaultId] || getOrCreateAccountStats(defaultId),
      logsCount: getOrCreateLogBuffer(defaultId).length,
      serverClock: getServerClockInfo(),
      calendarSchedules: getCalendarSchedules(),
      checkpointsByAccount: getAllCheckpointsRecord(),
    };
  });

  app.post('/api/checkpoint/clear', async (req: FastifyRequest) => {
    const body = (req.body as any) || {};
    const accountId = String(body.accountId || 'acc1').trim();
    const safeId = accountId.replace(/[^a-zA-Z0-9_-]/g, '') || 'acc1';
    const cpPath = path.join(ROOT_DIR, 'data', `workflow-checkpoint-${safeId}.json`);
    try {
      if (fs.existsSync(cpPath)) fs.unlinkSync(cpPath);
    } catch {}
    return { success: true, accountId, checkpointsByAccount: getAllCheckpointsRecord() };
  });

  app.get('/api/clock', async () => {
    return { clock: getServerClockInfo() };
  });

  function buildMaskedIntegrations() {
    const env = readEnvFileValues();
    const get = (k: string) => String(env[k] ?? process.env[k] ?? '').trim();
    const webhook = get('DISCORD_WEBHOOK_URL');
    const botToken = get('DISCORD_BOT_TOKEN');
    const userId = get('DISCORD_USER_ID');
    const presenceEnabled = get('DISCORD_PRESENCE_ENABLED') !== 'false';
    const presenceMode = ['gbf', 'work', 'trade'].includes(get('DISCORD_PRESENCE_MODE')) ? get('DISCORD_PRESENCE_MODE') : 'gbf';

    const tgToken = get('TELEGRAM_BOT_TOKEN');
    const tgChatId = get('TELEGRAM_CHAT_ID');

    const cmbPhone = get('CALLMEBOT_PHONE');
    const cmbKey = get('CALLMEBOT_APIKEY');
    const waUrgentOnly = get('WHATSAPP_URGENT_ONLY') !== 'false';
    const waToken = get('WHATSAPP_ACCESS_TOKEN');
    const waPhoneId = get('WHATSAPP_PHONE_NUMBER_ID');
    const waRecipient = get('WHATSAPP_RECIPIENT_PHONE');
    const waTemplate = get('WHATSAPP_TEMPLATE_NAME');

    return {
      discord: {
        webhookConfigured: Boolean(webhook),
        webhookMasked: maskSecret(webhook),
        botTokenConfigured: Boolean(botToken),
        botTokenMasked: maskSecret(botToken),
        userId,
        presenceEnabled,
        presenceMode,
      },
      telegram: {
        configured: Boolean(tgToken && tgChatId),
        botTokenConfigured: Boolean(tgToken),
        botTokenMasked: maskSecret(tgToken),
        chatId: tgChatId,
      },
      whatsapp: {
        callMeBotConfigured: Boolean(cmbPhone && cmbKey),
        callMeBotPhone: cmbPhone,
        callMeBotApiKeyConfigured: Boolean(cmbKey),
        callMeBotApiKeyMasked: maskSecret(cmbKey),
        urgentOnly: waUrgentOnly,
        metaConfigured: Boolean(waToken && waPhoneId && waRecipient),
        metaTokenConfigured: Boolean(waToken),
        metaTokenMasked: maskSecret(waToken),
        metaPhoneNumberId: waPhoneId,
        metaRecipientPhone: waRecipient,
        metaTemplateName: waTemplate,
      },
    };
  }

  app.get('/api/integrations', async () => {
    return { integrations: buildMaskedIntegrations() };
  });

  app.post('/api/integrations', async (req: FastifyRequest) => {
    const body = (req.body as any) || {};
    const updates: Record<string, string> = {};

    const setIfProvided = (envKey: string, val: unknown, allowEmpty = false) => {
      if (typeof val === 'string') {
        const cleaned = val.trim();
        if (cleaned || allowEmpty) {
          updates[envKey] = cleaned;
        }
      }
    };

    // Secrets: only overwrite when user supplies a non-empty value (or explicit clear)
    setIfProvided('DISCORD_WEBHOOK_URL', body.discordWebhookUrl, Boolean(body.clearDiscordWebhook));
    setIfProvided('DISCORD_BOT_TOKEN', body.discordBotToken, Boolean(body.clearDiscordBotToken));
    setIfProvided('DISCORD_USER_ID', body.discordUserId, true);
    if (typeof body.discordPresenceEnabled === 'boolean') {
      updates.DISCORD_PRESENCE_ENABLED = String(body.discordPresenceEnabled);
    }
    if (typeof body.discordPresenceMode === 'string' && ['gbf', 'work', 'trade'].includes(body.discordPresenceMode)) {
      updates.DISCORD_PRESENCE_MODE = body.discordPresenceMode;
    }

    setIfProvided('TELEGRAM_BOT_TOKEN', body.telegramBotToken, Boolean(body.clearTelegramToken));
    setIfProvided('TELEGRAM_CHAT_ID', body.telegramChatId, true);

    setIfProvided('CALLMEBOT_PHONE', body.callMeBotPhone, true);
    setIfProvided('CALLMEBOT_APIKEY', body.callMeBotApiKey, Boolean(body.clearCallMeBotKey));
    if (typeof body.whatsappUrgentOnly === 'boolean') {
      updates.WHATSAPP_URGENT_ONLY = String(body.whatsappUrgentOnly);
    }

    setIfProvided('WHATSAPP_ACCESS_TOKEN', body.waAccessToken, Boolean(body.clearWaToken));
    setIfProvided('WHATSAPP_PHONE_NUMBER_ID', body.waPhoneNumberId, true);
    setIfProvided('WHATSAPP_RECIPIENT_PHONE', body.waRecipientPhone, true);
    setIfProvided('WHATSAPP_TEMPLATE_NAME', body.waTemplateName, true);

    if (Object.keys(updates).length > 0) {
      upsertEnvValues(updates);
      appendLog('all', 'system', `[Dashboard] Konfigurasi integrasi notifikasi (.env) diperbarui (${Object.keys(updates).length} field).`);
    }

    return { success: true, integrations: buildMaskedIntegrations() };
  });

  app.post('/api/integrations/test', async (req: FastifyRequest, reply: FastifyReply) => {
    const body = (req.body as any) || {};
    const channel = String(body.channel || '').trim();
    const env = readEnvFileValues();
    const pick = (bodyVal: unknown, envKey: string) => {
      const s = typeof bodyVal === 'string' ? bodyVal.trim() : '';
      return s || String(env[envKey] ?? process.env[envKey] ?? '').trim();
    };
    const testMsg = `[GBF Control Panel] Tes koneksi notifikasi berhasil (${new Date().toLocaleTimeString('id-ID', { hour12: false })}).`;

    try {
      if (channel === 'discord_webhook') {
        const url = pick(body.discordWebhookUrl, 'DISCORD_WEBHOOK_URL');
        if (!url) { reply.code(400); return { error: 'Masukkan Discord Webhook URL terlebih dahulu.' }; }
        const res = await fetch(url, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ content: testMsg }),
        });
        if (!res.ok) { reply.code(400); return { error: `Discord Webhook error HTTP ${res.status}` }; }
        return { ok: true, message: 'Pesan tes terkirim ke Discord Webhook!' };
      }

      if (channel === 'discord_dm') {
        const token = pick(body.discordBotToken, 'DISCORD_BOT_TOKEN');
        const userId = pick(body.discordUserId, 'DISCORD_USER_ID');
        if (!token || !userId) { reply.code(400); return { error: 'Masukkan Discord Bot Token dan User ID terlebih dahulu.' }; }
        const dmRes = await fetch('https://discord.com/api/v10/users/@me/channels', {
          method: 'POST',
          headers: { Authorization: `Bot ${token}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({ recipient_id: userId }),
        });
        const dmJson = (await dmRes.json().catch(() => null)) as any;
        if (!dmRes.ok || !dmJson?.id) {
          reply.code(400);
          return { error: `Gagal membuka DM Discord (HTTP ${dmRes.status}): ${dmJson?.message || 'periksa Bot Token / User ID'}` };
        }
        const msgRes = await fetch(`https://discord.com/api/v10/channels/${dmJson.id}/messages`, {
          method: 'POST',
          headers: { Authorization: `Bot ${token}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({ content: testMsg }),
        });
        if (!msgRes.ok) { reply.code(400); return { error: `Gagal mengirim DM Discord (HTTP ${msgRes.status})` }; }
        return { ok: true, message: 'Pesan tes terkirim ke Discord DM kamu!' };
      }

      if (channel === 'telegram') {
        const token = pick(body.telegramBotToken, 'TELEGRAM_BOT_TOKEN');
        const chatId = pick(body.telegramChatId, 'TELEGRAM_CHAT_ID');
        if (!token || !chatId) { reply.code(400); return { error: 'Masukkan Telegram Bot Token dan Chat ID terlebih dahulu.' }; }
        const res = await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ chat_id: chatId, text: testMsg }),
        });
        const data = (await res.json().catch(() => null)) as any;
        if (!res.ok || !data?.ok) {
          reply.code(400);
          return { error: `Telegram API error: ${data?.description || `HTTP ${res.status}`}` };
        }
        return { ok: true, message: 'Pesan tes terkirim ke Telegram!' };
      }

      if (channel === 'callmebot') {
        const phone = pick(body.callMeBotPhone, 'CALLMEBOT_PHONE').replace(/[^0-9]/g, '');
        const apikey = pick(body.callMeBotApiKey, 'CALLMEBOT_APIKEY');
        if (!phone || !apikey) { reply.code(400); return { error: 'Masukkan nomor CallMeBot dan API Key terlebih dahulu.' }; }
        const url = `https://api.callmebot.com/whatsapp.php?phone=${encodeURIComponent(phone)}&text=${encodeURIComponent(testMsg)}&apikey=${encodeURIComponent(apikey)}`;
        const res = await fetch(url);
        if (!res.ok) { reply.code(400); return { error: `CallMeBot error HTTP ${res.status}` }; }
        return { ok: true, message: 'Pesan tes dikirim via CallMeBot WhatsApp!' };
      }

      if (channel === 'whatsapp_meta') {
        const token = pick(body.waAccessToken, 'WHATSAPP_ACCESS_TOKEN');
        const phoneId = pick(body.waPhoneNumberId, 'WHATSAPP_PHONE_NUMBER_ID');
        const to = pick(body.waRecipientPhone, 'WHATSAPP_RECIPIENT_PHONE').replace(/[^0-9]/g, '');
        if (!token || !phoneId || !to) { reply.code(400); return { error: 'Lengkapi Access Token, Phone Number ID, dan Recipient Phone.' }; }
        const res = await fetch(`https://graph.facebook.com/v21.0/${phoneId}/messages`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({ messaging_product: 'whatsapp', to, type: 'text', text: { body: testMsg } }),
        });
        const data = (await res.json().catch(() => null)) as any;
        if (!res.ok) {
          reply.code(400);
          return { error: `Meta WhatsApp API error: ${data?.error?.message || `HTTP ${res.status}`}` };
        }
        return { ok: true, message: 'Pesan tes terkirim via WhatsApp Meta Cloud API!' };
      }

      reply.code(400);
      return { error: 'Channel tes tidak dikenal.' };
    } catch (err: any) {
      reply.code(500);
      return { error: `Gagal mengirim tes: ${err.message}` };
    }
  });

  app.get('/api/updates/check', async (req: FastifyRequest) => {
    const force = String((req.query as any)?.force || '') === '1';
    return await checkGithubUpdates(force);
  });

  app.post('/api/updates/pull', async (_req: FastifyRequest, reply: FastifyReply) => {
    if (activeProcs.size > 0) {
      reply.code(409);
      return { error: 'Hentikan semua bot yang sedang berjalan sebelum melakukan update.' };
    }
    const dirty = runGitCommand('status --porcelain');
    if (dirty) {
      reply.code(409);
      return { error: 'Ada perubahan file lokal yang belum di-commit. Commit atau stash dulu sebelum auto-update.' };
    }
    const branch = runGitCommand('branch --show-current') || 'custom-dashboard';
    try {
      const output = execSync(`git pull --ff-only origin ${branch}`, {
        cwd: ROOT_DIR,
        encoding: 'utf-8',
        timeout: 25000,
      }).trim();
      updateCheckCache = null;
      const update = await checkGithubUpdates(true);
      appendLog('all', 'system', `[Dashboard] Update berhasil ditarik dari origin/${branch}. Silakan restart Start-GBF-UI.bat.`);
      return { success: true, output, needsRestart: true, update };
    } catch (err: any) {
      reply.code(500);
      return { error: `git pull gagal: ${err.message}` };
    }
  });

  app.get('/api/accounts', async () => {
    const rawList = loadRawAccountsConfig();
    const resolvedList = AccountRegistry.loadAccounts();
    const allStats = getAllStatsRecord();

    const accounts = await Promise.all(
      resolvedList.map(async acc => {
        const rawAcc = rawList.find(r => String(r?.id || '').toLowerCase() === acc.id.toLowerCase()) || {};
        const cookieFile = path.join(ROOT_DIR, 'data', `${acc.id}-cookies.json`);
        let cookieCount = 0;
        let cookieUpdatedAt: number | null = null;
        if (fs.existsSync(cookieFile)) {
          try {
            const stat = fs.statSync(cookieFile);
            cookieUpdatedAt = stat.mtimeMs;
            const parsed = JSON.parse(fs.readFileSync(cookieFile, 'utf-8'));
            cookieCount = Array.isArray(parsed) ? parsed.length : 0;
          } catch {}
        }
        const cdpOnline = await probePortOpen(acc.cdpPort, 180);
        const st = getOrCreateJobState(acc.id);
        const stats = allStats[acc.id] || createEmptyAccountStats();
        const rawEmail = String(rawAcc?.credentials?.email || '').trim();
        const rawPass = String(rawAcc?.credentials?.password || '').trim();
        const hasCredentials = !isPlaceholderCred(rawEmail) && !isPlaceholderCred(rawPass);

        return {
          id: acc.id,
          name: acc.name,
          enabled: acc.enabled,
          service: acc.service,
          cdpPort: acc.cdpPort,
          profileDir: String(rawAcc.profileDir || acc.profileDir),
          proxy: acc.proxy || null,
          cookieCount,
          cookieUpdatedAt,
          cdpOnline,
          hasCredentials,
          emailMasked: !isPlaceholderCred(rawEmail) ? rawEmail : '',
          job: st,
          stats: {
            totalRuns: stats.totalRuns,
            totalActiveMs: stats.totalActiveMs,
            totalCaptchas: stats.totalCaptchas,
            lastRunAt: stats.lastRunAt,
          },
        };
      })
    );

    return {
      accounts,
      defaults: computeNextAccountDefaults(rawList),
    };
  });

  app.get('/api/analytics', async (req: FastifyRequest) => {
    const queryAccountId = String((req.query as any)?.accountId || '').trim();
    const snap = buildAnalyticsSnapshot();
    const accounts = AccountRegistry.loadAccounts();
    const selectedAccountId = queryAccountId || accounts.find(a => a.enabled)?.id || accounts[0]?.id || 'acc1';
    return {
      ...snap,
      selectedAccountId,
      account: snap.byAccount[selectedAccountId] || null,
    };
  });

  app.get('/api/boss-intel', async () => {
    return {
      bosses: BossIntelService.listProfiles(),
      updatedAt: Date.now(),
    };
  });

  app.delete('/api/boss-intel/:bossKey', async (req: FastifyRequest) => {
    const rawKey = decodeURIComponent(String((req.params as any)?.bossKey || '').trim());
    const deleted = rawKey ? BossIntelService.deleteProfile(rawKey) : false;
    return {
      success: deleted,
      bosses: BossIntelService.listProfiles(),
    };
  });

  app.get('/api/status-catalog', async (req: FastifyRequest) => {
    const q = (req.query as any) || {};
    const filter = ['all', 'unknown', 'known'].includes(String(q.filter)) ? q.filter : 'all';
    const kind = ['all', 'buff', 'debuff'].includes(String(q.kind)) ? q.kind : 'all';
    const search = typeof q.q === 'string' ? q.q : '';
    return {
      ...StatusCatalogService.listEntries({ filter, kind, search }),
      updatedAt: Date.now(),
    };
  });

  app.post('/api/status-catalog/scan-live', async (req: FastifyRequest, reply: FastifyReply) => {
    const body = (req.body as any) || {};
    const accountId = String(body.accountId || 'acc1').trim();
    const account = AccountRegistry.getAccountById(accountId) || AccountRegistry.loadAccounts()[0];
    if (!account) {
      reply.code(400);
      return { error: 'Akun tidak ditemukan.' };
    }
    const target = await resolveCdpTarget(account.cdpPort);
    if (!target) {
      reply.code(404);
      return { error: `Chrome akun ${account.name} (port ${account.cdpPort}) tidak sedang aktif.` };
    }
    try {
      const evalRes = await sendCdpPreviewCommand(
        account.cdpPort,
        target,
        'Runtime.evaluate',
        {
          expression: `(() => {
            const st = window.stage;
            const gStatus = st && st.gGameStatus;
            const pJsn = st && st.pJsnData;
            if (!gStatus && !pJsn) return null;
            return {
              boss: (gStatus && gStatus.boss) || (pJsn && pJsn.boss) || null,
              player: (gStatus && gStatus.player) || (pJsn && pJsn.player) || null,
              ability: (pJsn && pJsn.ability) || null,
            };
          })()`,
          returnByValue: true,
        },
        3000
      );
      const snapPayload = evalRes?.result?.value || null;
      if (!snapPayload) {
        return {
          success: true,
          newlyDiscovered: [],
          message: 'Tidak ada battle aktif yang terbuka di Chrome akun ini.',
          ...StatusCatalogService.listEntries(),
        };
      }
      const res = StatusCatalogService.observeBattlePayload(snapPayload, `Live Scan (${account.name})`);
      return {
        success: true,
        newlyDiscovered: res.newlyDiscovered,
        ...StatusCatalogService.listEntries(),
      };
    } catch (err: any) {
      reply.code(500);
      return { error: `Gagal scan battle live: ${err.message}` };
    }
  });

  app.post('/api/status-catalog/sync-wiki', async (req: FastifyRequest, reply: FastifyReply) => {
    try {
      const body = (req.body as any) || {};
      const overwriteNames = body.overwriteNames === true;
      const index = await GbfWikiStatusService.syncFromWiki();
      const enriched = StatusCatalogService.enrichFromWikiIndex(index, undefined, { overwriteNames });
      return {
        success: true,
        wikiTotalParsed: index.totalParsed,
        wikiExactCount: Object.keys(index.exact).length,
        enrichedCount: enriched.enrichedCount,
        ...StatusCatalogService.listEntries(),
      };
    } catch (err: any) {
      reply.code(500);
      return { error: `Gagal sinkronisasi GBF Wiki: ${err.message}` };
    }
  });

  app.get('/api/status-catalog/icon/:statusId', async (req: FastifyRequest, reply: FastifyReply) => {
    const rawId = decodeURIComponent(String((req.params as any)?.statusId || '').trim());
    const norm = normalizeStatusId(rawId);
    if (!norm) {
      reply.code(400);
      return { error: 'Status ID tidak valid.' };
    }

    const cached = await StatusCatalogService.ensureStatusIconCached(norm.fullStatus);
    if (cached && cached.buffer.length > 0) {
      reply.header('Content-Type', 'image/png');
      reply.header('Cache-Control', 'public, max-age=86400');
      return reply.send(cached.buffer);
    }

    reply.code(404);
    return { error: 'Icon status tidak ditemukan di CDN GBF.' };
  });

  app.post('/api/status-catalog/:baseId', async (req: FastifyRequest, reply: FastifyReply) => {
    const rawId = decodeURIComponent(String((req.params as any)?.baseId || '').trim());
    const norm = normalizeStatusId(rawId);
    if (!norm) {
      reply.code(400);
      return { error: 'Status ID harus berupa angka GBF yang valid.' };
    }
    const body = (req.body as any) || {};
    const entry = StatusCatalogService.annotateStatus(norm.baseId, {
      name: typeof body.name === 'string' ? body.name : undefined,
      description: typeof body.description === 'string' ? body.description : undefined,
      effectTag: typeof body.effectTag === 'string' ? body.effectTag : undefined,
      kind: body.kind === 'debuff' || body.kind === 'buff' ? body.kind : undefined,
    });
    return {
      success: Boolean(entry),
      entry,
      ...StatusCatalogService.listEntries(),
    };
  });

  app.delete('/api/status-catalog/:baseId', async (req: FastifyRequest) => {
    const rawId = decodeURIComponent(String((req.params as any)?.baseId || '').trim());
    const deleted = StatusCatalogService.deleteEntry(rawId);
    return {
      success: deleted,
      ...StatusCatalogService.listEntries(),
    };
  });

  app.get('/api/sticker-catalog', async (req: FastifyRequest) => {
    const q = (req.query as any) || {};
    const sort = String(q.sort) === 'id' ? 'id' : 'priority';
    const search = typeof q.q === 'string' ? q.q : '';
    const voiceOnly = String(q.voiceOnly || '') === '1';
    return RaidStickerCatalogService.listStickers({ sort, search, voiceOnly });
  });

  app.post('/api/sticker-catalog/sync', async (req: FastifyRequest, reply: FastifyReply) => {
    const body = (req.body as any) || {};
    const requestedId = String(body.accountId || '').trim();
    const accounts = AccountRegistry.loadAccounts();
    const candidates = [
      ...(requestedId ? accounts.filter(a => a.id === requestedId) : []),
      ...accounts.filter(a => a.id !== requestedId),
    ];

    let activeAcc = null as (typeof accounts)[number] | null;
    let activeTarget = null as Awaited<ReturnType<typeof resolveCdpTarget>> | null;
    for (const acc of candidates) {
      const t = await resolveCdpTarget(acc.cdpPort);
      if (t) {
        activeAcc = acc;
        activeTarget = t;
        break;
      }
    }

    if (!activeAcc || !activeTarget) {
      reply.code(404);
      return {
        error: 'Tidak ada tab Chrome GBF yang aktif. Klik "Buka GBF (Windowed)" atau "Buka GBF (Headless)" dulu sebelum ekstrak sticker.',
      };
    }

    try {
      const evalRes = await sendCdpPreviewCommand(
        activeAcc.cdpPort,
        activeTarget,
        'Runtime.evaluate',
        {
          expression: `(async () => {
            const t = Date.now();
            const uid = (window.Game && window.Game.userId) || '';
            const res = await fetch('/rest/multiraid/stamp_list?_=' + t + '&t=' + t + (uid ? '&uid=' + uid : ''), {
              credentials: 'include',
            });
            if (!res.ok) return { error: 'HTTP ' + res.status };
            return await res.json();
          })()`,
          awaitPromise: true,
          returnByValue: true,
        },
        8000
      );
      const stampJson = evalRes?.result?.value;
      if (!stampJson || stampJson.error || !stampJson.stamp) {
        reply.code(502);
        return { error: `Gagal mengambil daftar sticker dari GBF (${stampJson?.error || 'pastikan sudah login GBF'}).` };
      }
      const merged = RaidStickerCatalogService.mergeStampList(stampJson);
      const listRes = RaidStickerCatalogService.listStickers({ sort: 'priority' });
      void RaidStickerCatalogService.prefetchStickerImages(listRes.entries);
      return {
        success: true,
        accountId: activeAcc.id,
        accountName: activeAcc.name,
        added: merged.added,
        ...listRes,
      };
    } catch (err: any) {
      reply.code(500);
      return { error: `Gagal ekstrak sticker dari Chrome: ${err.message}` };
    }
  });

  app.get('/api/sticker-catalog/image/:imageName', async (req: FastifyRequest, reply: FastifyReply) => {
    const rawName = decodeURIComponent(String((req.params as any)?.imageName || '').trim());
    if (!/^\d+$/.test(rawName) && !sanitizeStickerImageName(rawName)) {
      reply.code(400);
      return { error: 'Nama gambar sticker tidak valid.' };
    }
    const cached = await RaidStickerCatalogService.ensureStickerImageCached(rawName);
    if (cached && cached.buffer.length > 0) {
      reply.header('Content-Type', 'image/png');
      reply.header('Cache-Control', 'public, max-age=86400');
      return reply.send(cached.buffer);
    }
    reply.code(404);
    return { error: 'Gambar sticker tidak ditemukan di CDN GBF.' };
  });

  app.get('/api/templates', async () => {
    return { templates: listTemplateSummaries() };
  });

  app.get('/api/templates/:id', async (req: FastifyRequest, reply: FastifyReply) => {
    const rawId = String((req.params as any)?.id || '');
    const id = sanitizeTemplateId(rawId);
    if (!id) {
      reply.code(400);
      return { error: 'Nama template tidak valid.' };
    }
    const filePath = path.join(TEMPLATES_DIR, `${id}.json`);
    if (!fs.existsSync(filePath)) {
      reply.code(404);
      return { error: `Template "${id}" tidak ditemukan.` };
    }
    const raw = fs.readFileSync(filePath, 'utf-8');
    return { id, raw };
  });

  app.put('/api/templates/:id', async (req: FastifyRequest, reply: FastifyReply) => {
    const rawId = String((req.params as any)?.id || '');
    const id = sanitizeTemplateId(rawId);
    if (!id) {
      reply.code(400);
      return { error: 'Nama template hanya boleh berisi huruf kecil, angka, tanda hubung (-), atau garis bawah (_).' };
    }

    const body = (req.body as any) || {};
    let parsed: unknown;
    try {
      parsed = typeof body.raw === 'string' ? JSON.parse(body.raw) : body.template;
    } catch (err: any) {
      reply.code(400);
      return { error: `Format JSON tidak valid: ${err.message}` };
    }

    const validation = validateWorkflowTemplate(parsed);
    if (!validation.valid) {
      reply.code(400);
      return {
        error: 'Validasi skema template gagal.',
        details: validation.errors,
      };
    }

    const filePath = path.join(TEMPLATES_DIR, `${id}.json`);
    fs.writeFileSync(filePath, JSON.stringify(parsed, null, 2) + '\n', 'utf-8');
    appendLog('all', 'system', `[Dashboard] Template "${id}" divalidasi dan disimpan.`);

    return {
      success: true,
      id,
      warnings: validation.warnings,
    };
  });

  app.post('/api/settings', async (req: FastifyRequest, reply: FastifyReply) => {
    const body = (req.body as any) || {};
    const accountId = String(body.accountId || 'acc1').trim();
    const account = AccountRegistry.getAccountById(accountId);
    if (!account) {
      reply.code(400);
      return { error: `Akun "${accountId}" tidak ditemukan di accounts.config.json.` };
    }
    const st = getOrCreateJobState(account.id);
    if (st.running && activeProcs.has(account.id)) {
      reply.code(409);
      return { error: `Pengaturan akun ${account.name} (${account.id}) dikunci selama workflow sedang berjalan.` };
    }

    const current = getSettingsForAccount(account.id);

    const speedProfile = body.SPEED_PROFILE ?? current.SPEED_PROFILE;
    if (!['stealth', 'fast', 'turbo'].includes(speedProfile)) {
      reply.code(400);
      return { error: 'SPEED_PROFILE harus stealth, fast, atau turbo.' };
    }

    const executionMode = body.EXECUTION_MODE ?? current.EXECUTION_MODE;
    if (!['hybrid', 'dom'].includes(executionMode)) {
      reply.code(400);
      return { error: 'EXECUTION_MODE harus hybrid atau dom.' };
    }

    const scale = Number(body.ANIMATION_SPEEDUP_SCALE ?? current.ANIMATION_SPEEDUP_SCALE);
    if (!Number.isFinite(scale) || scale < 0.1 || scale > 3.0) {
      reply.code(400);
      return { error: 'ANIMATION_SPEEDUP_SCALE harus di antara 0.1 dan 3.0.' };
    }

    const fps = Math.round(Number(body.TICKER_FPS ?? current.TICKER_FPS));
    if (!Number.isFinite(fps) || fps < 15 || fps > 120) {
      reply.code(400);
      return { error: 'TICKER_FPS harus di antara 15 dan 120.' };
    }

    const stickerSlot = Math.round(Number(body.RAID_STICKER_SLOT ?? current.RAID_STICKER_SLOT ?? 1));
    if (!Number.isFinite(stickerSlot) || stickerSlot < 1 || stickerSlot > 30) {
      reply.code(400);
      return { error: 'RAID_STICKER_SLOT harus di antara 1 dan 30.' };
    }

    const stickerId = typeof body.RAID_STICKER_ID === 'string'
      ? body.RAID_STICKER_ID.trim().slice(0, 64)
      : (current.RAID_STICKER_ID || '');

    const next: EditableSettings = {
      SPEED_PROFILE: speedProfile,
      EXECUTION_MODE: executionMode,
      ANIMATION_SPEEDUP_ENABLED: Boolean(body.ANIMATION_SPEEDUP_ENABLED ?? current.ANIMATION_SPEEDUP_ENABLED),
      ANIMATION_SPEEDUP_SCALE: Number(scale.toFixed(2)),
      TICKER_FPS: fps,
      ANIMATION_UNLOCK_LOCKS: Boolean(body.ANIMATION_UNLOCK_LOCKS ?? current.ANIMATION_UNLOCK_LOCKS),
      AUTO_MUTE_GAME: Boolean(body.AUTO_MUTE_GAME ?? current.AUTO_MUTE_GAME),
      AUTO_RAID_STICKER: Boolean(body.AUTO_RAID_STICKER ?? current.AUTO_RAID_STICKER),
      RAID_STICKER_SLOT: stickerSlot,
      RAID_STICKER_ID: stickerId,
    };

    saveSettingsForAccount(account.id, next);
    appendLog(
      account.id,
      'system',
      `[Dashboard] [${account.id}] Pengaturan disimpan: speed=${next.SPEED_PROFILE}, mode=${next.EXECUTION_MODE}, speedup=${next.ANIMATION_SPEEDUP_ENABLED ? `ON (${next.ANIMATION_SPEEDUP_SCALE}x, ${next.TICKER_FPS}fps)` : 'OFF (Normal)'}, hematCPU=${next.AUTO_MUTE_GAME ? 'ON' : 'OFF'}, sticker=${next.AUTO_RAID_STICKER ? `ON (slot=${next.RAID_STICKER_SLOT}${next.RAID_STICKER_ID ? `, id=${next.RAID_STICKER_ID}` : ''})` : 'OFF'}`
    );

    return {
      success: true,
      accountId: account.id,
      settings: next,
      settingsByAccount: getAllSettingsByAccountRecord(),
    };
  });

  interface LaunchJobParams {
    kind: 'workflow' | 'daily' | 'daily-host';
    accountId: string;
    templateId?: string | null;
    runs?: number;
    durationMinutes?: number;
    windowed?: boolean;
    cpuDiet?: boolean;
  }

  function validateLaunchParams(params: LaunchJobParams): {
    ok: true;
    kind: 'workflow' | 'daily' | 'daily-host';
    account: NonNullable<ReturnType<typeof AccountRegistry.getAccountById>>;
    templateId: string;
    runs: number;
    durationMinutes: number;
    windowed: boolean;
    cpuDiet: boolean;
  } | { ok: false; status: number; error: string } {
    const kind: 'workflow' | 'daily' | 'daily-host' =
      params.kind === 'daily' || params.kind === 'daily-host' ? params.kind : 'workflow';
    const accountId = String(params.accountId || 'acc1').trim();
    const account = AccountRegistry.getAccountById(accountId);
    if (!account) {
      return { ok: false, status: 400, error: `Akun "${accountId}" tidak ditemukan di accounts.config.json.` };
    }

    const windowed = params.windowed !== false;
    const accSettings = getSettingsForAccount(account.id);
    const cpuDiet = typeof params.cpuDiet === 'boolean' ? params.cpuDiet : accSettings.AUTO_MUTE_GAME;
    if (windowed && cpuDiet) {
      return {
        ok: false,
        status: 400,
        error: 'Mode Windowed tidak bisa digunakan saat Mode Hemat CPU/RAM aktif. Gunakan mode Headless atau matikan Mode Hemat CPU/RAM terlebih dahulu.',
      };
    }
    const rawRuns = Number(params.runs ?? 1);
    const runs = Number.isFinite(rawRuns) ? Math.max(0, Math.min(5000, Math.round(rawRuns))) : 1;

    const rawDur = Number(params.durationMinutes ?? 0);
    const durationMinutes = Number.isFinite(rawDur) ? Math.max(0, Math.min(1440, Math.round(rawDur))) : 0;

    let templateId = kind === 'daily' ? 'daily' : 'daily-host';
    if (kind === 'workflow') {
      const cleanedId = sanitizeTemplateId(String(params.templateId || ''));
      const tmplPath = cleanedId ? path.join(TEMPLATES_DIR, `${cleanedId}.json`) : '';
      if (!cleanedId || !fs.existsSync(tmplPath)) {
        return { ok: false, status: 400, error: 'Pilih template workflow yang valid terlebih dahulu.' };
      }
      try {
        const parsedTmpl = JSON.parse(fs.readFileSync(tmplPath, 'utf-8'));
        const ownerId = typeof parsedTmpl?.accountId === 'string' ? parsedTmpl.accountId.trim() : '';
        if (ownerId && ownerId !== account.id) {
          const ownerAcc = AccountRegistry.getAccountById(ownerId);
          const ownerLabel = ownerAcc ? `${ownerAcc.name} (${ownerAcc.id})` : ownerId;
          return {
            ok: false,
            status: 400,
            error: `Preset "${cleanedId}" khusus milik akun ${ownerLabel}, tidak bisa dijalankan di akun ${account.name} (${account.id}).`,
          };
        }
      } catch {}
      templateId = cleanedId;
    }

    return { ok: true, kind, account, templateId, runs, durationMinutes, windowed, cpuDiet };
  }

  function launchJobNow(params: LaunchJobParams): { ok: true; job: ActiveJobState } | { ok: false; status: number; error: string } {
    const validated = validateLaunchParams(params);
    if (!validated.ok) return validated;

    const { kind, account, templateId, runs, durationMinutes, windowed, cpuDiet } = validated;
    const st = getOrCreateJobState(account.id);
    if (st.running && activeProcs.has(account.id)) {
      return {
        ok: false,
        status: 409,
        error: `Akun ${account.name} (${account.id}) masih menjalankan pekerjaan bot. Hentikan dulu akun tersebut sebelum memulai yang baru.`,
      };
    }

    const bunBin = resolveBunExecutable();
    let args: string[] = [];

    if (kind === 'workflow') {
      rememberLastTemplateForAccount(account.id, templateId);
      args = ['src/cli/run-workflow.ts', account.id, templateId, String(runs)];
      if (windowed) args.push('--windowed');
    } else if (kind === 'daily') {
      args = ['src/cli/run-daily.ts', account.id];
      if (windowed) args.push('--windowed');
    } else {
      args = ['src/cli/run-daily-host.ts', account.id];
      if (windowed) args.push('--windowed');
    }

    const now = Date.now();
    const stopAt = durationMinutes > 0 ? now + durationMinutes * 60_000 : null;

    const stopSignalPath = getStopSignalPath(account.id);
    clearStopSignalFile(account.id);

    const currentSettings = getSettingsForAccount(account.id);
    const childEnv: NodeJS.ProcessEnv = {
      ...process.env,
      SPEED_PROFILE: currentSettings.SPEED_PROFILE,
      EXECUTION_MODE: currentSettings.EXECUTION_MODE,
      ANIMATION_SPEEDUP_ENABLED: String(currentSettings.ANIMATION_SPEEDUP_ENABLED),
      ANIMATION_SPEEDUP_SCALE: String(currentSettings.ANIMATION_SPEEDUP_SCALE),
      TICKER_FPS: String(currentSettings.TICKER_FPS),
      ANIMATION_UNLOCK_LOCKS: String(currentSettings.ANIMATION_UNLOCK_LOCKS),
      AUTO_MUTE_GAME: String(cpuDiet),
      AUTO_RAID_STICKER: String(currentSettings.AUTO_RAID_STICKER),
      RAID_STICKER_SLOT: String(currentSettings.RAID_STICKER_SLOT),
      RAID_STICKER_ID: String(currentSettings.RAID_STICKER_ID || ''),
      HEADLESS: windowed ? 'false' : 'true',
      GBF_STOP_AT_MS: stopAt ? String(stopAt) : '',
      GBF_STOP_SIGNAL_FILE: stopSignalPath,
      GBF_TEMPLATE_ID: templateId,
      GBF_CLICK_TELEMETRY: '1',
    };

    const proc = spawn(bunBin, args, {
      cwd: ROOT_DIR,
      env: childEnv,
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    clearDurationTimer(account.id);

    activeProcs.set(account.id, proc);
    st.running = true;
    st.kind = kind;
    st.accountId = account.id;
    st.templateId = templateId;
    st.runs = kind === 'workflow' ? runs : null;
    st.durationMinutes = durationMinutes > 0 ? durationMinutes : null;
    st.stopAt = stopAt;
    st.finishingAfterRun = false;
    st.windowed = windowed;
    st.pid = proc.pid || null;
    st.startedAt = now;
    st.finishedAt = null;
    st.exitCode = null;
    st.currentRun = 0;
    st.completedRuns = 0;
    st.lastEnemyLine = null;
    st.lastHonors = null;
    st.captchaDetected = false;
    recordSessionStartStat(account.id);

    if (durationMinutes > 0 && stopAt) {
      const t1 = setTimeout(() => {
        if (!st.running || !activeProcs.has(account.id)) return;
        st.finishingAfterRun = true;
        broadcastEvent('state', { accountId: account.id, job: st, jobs: getAllJobsRecord() });
        appendLog(
          account.id,
          'system',
          `[Dashboard] [${account.id}] Batas durasi ${durationMinutes} menit tercapai. Menunggu run/battle saat ini selesai sebelum berhenti otomatis...`
        );
        // Safety failsafe only if the current run hangs for > 10 minutes past deadline
        const t2 = setTimeout(() => {
          if (!st.running || !activeProcs.has(account.id)) return;
          appendLog(
            account.id,
            'system',
            `[Dashboard] [${account.id}] Failsafe: run melebihi batas tunggu 10 menit setelah durasi habis. Menghentikan paksa...`
          );
          killProcessTreeForAccount(account.id);
          CdpConnectionManager.putPortOnStandby(account.cdpPort, true).catch(() => null);
        }, 10 * 60_000);
        durationTimers.set(account.id, t2);
      }, durationMinutes * 60_000);
      durationTimers.set(account.id, t1);
    }

    broadcastEvent('state', { accountId: account.id, job: st, jobs: getAllJobsRecord() });
    const runDesc = kind === 'workflow' ? (runs === 0 ? 'tanpa batas' : `${runs} run`) : 'rutin';
    const durDesc = durationMinutes > 0 ? `, batas ${durationMinutes} menit` : '';
    appendLog(
      account.id,
      'system',
      `[Dashboard] Memulai ${templateId} (${runDesc}${durDesc}) pada akun ${account.name} (${account.id}) [${windowed ? 'Windowed' : 'Headless'}]`
    );

    const wireStream = (stream: NodeJS.ReadableStream | null, label: 'stdout' | 'stderr') => {
      if (!stream) return;
      let pending = '';
      const handleLine = (rawLine: string) => {
        const cleaned = rawLine.replace(/\r$/, '');
        if (label === 'stdout' && cleaned.startsWith(CLICK_TELEMETRY_PREFIX)) {
          recordClickTelemetry(account.id, cleaned);
          return;
        }
        appendLog(account.id, label, cleaned);
      };
      stream.on('data', chunk => {
        pending += chunk.toString('utf-8');
        const parts = pending.split('\n');
        pending = parts.pop() || '';
        for (const line of parts) {
          handleLine(line);
        }
      });
      stream.on('end', () => {
        if (pending.trim()) {
          handleLine(pending);
        }
      });
    };

    wireStream(proc.stdout, 'stdout');
    wireStream(proc.stderr, 'stderr');

    proc.on('close', code => {
      clearDurationTimer(account.id);
      clearStopSignalFile(account.id);
      if (clickFlushTimers.has(account.id) || clickBroadcastTimers.has(account.id)) {
        flushClickStats(account.id);
      }
      if (activeProcs.get(account.id) === proc) {
        activeProcs.delete(account.id);
      }
      st.running = false;
      st.pid = null;
      st.stopAt = null;
      st.finishingAfterRun = false;
      st.finishedAt = Date.now();
      st.exitCode = code;
      appendLog(account.id, 'system', `[Dashboard] [${account.id}] Proses selesai (exit code: ${code ?? 'terminated'}).`);
      broadcastEvent('state', { accountId: account.id, job: st, jobs: getAllJobsRecord() });
    });

    proc.on('error', err => {
      clearDurationTimer(account.id);
      clearStopSignalFile(account.id);
      if (activeProcs.get(account.id) === proc) {
        activeProcs.delete(account.id);
      }
      st.running = false;
      st.pid = null;
      st.stopAt = null;
      st.finishingAfterRun = false;
      st.finishedAt = Date.now();
      st.exitCode = -1;
      appendLog(account.id, 'stderr', `[Dashboard] [${account.id}] Gagal menjalankan proses: ${err.message}`);
      broadcastEvent('state', { accountId: account.id, job: st, jobs: getAllJobsRecord() });
    });

    return { ok: true, job: st };
  }

  function launchAccountLoginProcess(params: {
    accountId: string;
    mode: 'auto' | 'manual' | 'midship';
    email?: string;
    password?: string;
    midship?: string;
    windowed: boolean;
  }): { ok: true; job: ActiveJobState } | { ok: false; status: number; error: string } {
    const account = AccountRegistry.getAccountById(params.accountId);
    if (!account) {
      return { ok: false, status: 404, error: `Akun "${params.accountId}" tidak ditemukan.` };
    }
    const st = getOrCreateJobState(account.id);
    if (st.running && activeProcs.has(account.id)) {
      return {
        ok: false,
        status: 409,
        error: `Akun ${account.name} (${account.id}) sedang menjalankan proses lain. Hentikan dulu sebelum login.`,
      };
    }

    const args = ['src/cli/setup-account.ts', account.id, params.windowed ? '--windowed' : '--headless'];
    if (params.mode === 'manual') {
      args.push('--manual');
    } else if (params.mode === 'midship') {
      const token = String(params.midship || '').trim();
      if (!token) {
        return { ok: false, status: 400, error: 'Nilai cookie midship tidak boleh kosong.' };
      }
      args.push('--midship', token);
    }

    const childEnv: NodeJS.ProcessEnv = { ...process.env };
    if (params.mode === 'auto' && params.email && params.password) {
      childEnv.GBF_LOGIN_EMAIL = params.email.trim();
      childEnv.GBF_LOGIN_PASSWORD = params.password;
    }

    const bunBin = resolveBunExecutable();
    const proc = spawn(bunBin, args, {
      cwd: ROOT_DIR,
      env: childEnv,
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    clearDurationTimer(account.id);
    activeProcs.set(account.id, proc);
    st.running = true;
    st.kind = 'setup';
    st.accountId = account.id;
    st.templateId = `login:${params.mode}`;
    st.runs = 1;
    st.durationMinutes = null;
    st.stopAt = null;
    st.finishingAfterRun = false;
    st.windowed = params.windowed;
    st.pid = proc.pid || null;
    st.startedAt = Date.now();
    st.finishedAt = null;
    st.exitCode = null;
    st.currentRun = 1;
    st.completedRuns = 0;
    st.lastEnemyLine = null;
    st.lastHonors = null;
    st.captchaDetected = false;

    broadcastEvent('state', { accountId: account.id, job: st, jobs: getAllJobsRecord() });
    appendLog(
      account.id,
      'system',
      `[Dashboard] [${account.id}] Memulai proses login akun (${params.mode.toUpperCase()}, ${params.windowed ? 'Windowed' : 'Headless'})...`
    );

    const wireStream = (stream: NodeJS.ReadableStream | null, label: 'stdout' | 'stderr') => {
      if (!stream) return;
      let pending = '';
      stream.on('data', chunk => {
        pending += chunk.toString('utf-8');
        const parts = pending.split('\n');
        pending = parts.pop() || '';
        for (const line of parts) {
          appendLog(account.id, label, line.replace(/\r$/, ''));
        }
      });
      stream.on('end', () => {
        if (pending.trim()) appendLog(account.id, label, pending.replace(/\r$/, ''));
      });
    };
    wireStream(proc.stdout, 'stdout');
    wireStream(proc.stderr, 'stderr');

    proc.on('close', code => {
      if (activeProcs.get(account.id) === proc) activeProcs.delete(account.id);
      st.running = false;
      st.pid = null;
      st.finishedAt = Date.now();
      st.exitCode = code;
      if (code === 0) st.completedRuns = 1;
      appendLog(
        account.id,
        code === 0 ? 'system' : 'stderr',
        code === 0
          ? `[Dashboard] [${account.id}] Login & verifikasi akun berhasil!`
          : `[Dashboard] [${account.id}] Proses login selesai dengan exit code ${code ?? 'terminated'}.`
      );
      broadcastEvent('state', { accountId: account.id, job: st, jobs: getAllJobsRecord() });
    });

    proc.on('error', err => {
      if (activeProcs.get(account.id) === proc) activeProcs.delete(account.id);
      st.running = false;
      st.pid = null;
      st.finishedAt = Date.now();
      st.exitCode = -1;
      appendLog(account.id, 'stderr', `[Dashboard] [${account.id}] Gagal menjalankan login: ${err.message}`);
      broadcastEvent('state', { accountId: account.id, job: st, jobs: getAllJobsRecord() });
    });

    return { ok: true, job: st };
  }

  app.post('/api/accounts', async (req: FastifyRequest, reply: FastifyReply) => {
    const body = (req.body as any) || {};
    const id = sanitizeAccountId(String(body.id || ''));
    if (!id) {
      reply.code(400);
      return { error: 'ID akun hanya boleh berisi huruf kecil, angka, tanda hubung (-), atau garis bawah (_).' };
    }

    const rawList = loadRawAccountsConfig();
    if (rawList.some(a => String(a?.id || '').toLowerCase() === id)) {
      reply.code(409);
      return { error: `Akun dengan ID "${id}" sudah terdaftar.` };
    }

    const cdpPort = Math.round(Number(body.cdpPort || 0));
    if (!Number.isInteger(cdpPort) || cdpPort < 1024 || cdpPort > 65535) {
      reply.code(400);
      return { error: 'Port CDP harus angka antara 1024 dan 65535.' };
    }
    if (rawList.some(a => Number(a?.cdpPort) === cdpPort)) {
      reply.code(409);
      return { error: `Port CDP ${cdpPort} sudah dipakai akun lain.` };
    }

    const service = ['mobage', 'dmm', 'gree', 'manual'].includes(String(body.service || '').toLowerCase())
      ? String(body.service).toLowerCase()
      : 'mobage';
    const name = String(body.name || '').trim() || id;
    const enabled = typeof body.enabled === 'boolean' ? body.enabled : true;
    const proxy = String(body.proxy || '').trim() || null;
    const saveCreds = Boolean(body.saveCredentials);
    const email = String(body.email || '').trim();
    const password = String(body.password || '');

    const newEntry = {
      id,
      name,
      enabled,
      service,
      cdpPort,
      profileDir: `~/.gbf-profiles/${id}`,
      credentials: {
        email: saveCreds && email ? email : '',
        password: saveCreds && password ? password : '',
      },
      proxy,
    };

    rawList.push(newEntry);
    saveRawAccountsConfig(rawList);
    appendLog(id, 'system', `[Dashboard] [${id}] Akun baru "${name}" (${service.toUpperCase()}, port ${cdpPort}) ditambahkan.`);
    broadcastEvent('state', { accountId: id, job: getOrCreateJobState(id), jobs: getAllJobsRecord() });

    const loginMode = String(body.loginMode || 'none').toLowerCase();
    let loginResult: { ok: boolean; job?: ActiveJobState; error?: string } | null = null;
    if (loginMode === 'auto' || loginMode === 'manual' || loginMode === 'midship') {
      const res = launchAccountLoginProcess({
        accountId: id,
        mode: loginMode,
        email,
        password,
        midship: body.midship,
        windowed: typeof body.windowed === 'boolean' ? body.windowed : true,
      });
      if (!res.ok) {
        loginResult = { ok: false, error: res.error };
      } else {
        loginResult = { ok: true, job: res.job };
      }
    }

    const { credentials: _creds, ...safeAccount } = newEntry;
    return {
      success: true,
      account: {
        ...safeAccount,
        hasCredentials: Boolean(newEntry.credentials.email && newEntry.credentials.password),
      },
      loginStarted: Boolean(loginResult?.ok),
      loginError: loginResult && !loginResult.ok ? loginResult.error : null,
      job: loginResult?.job || null,
    };
  });

  app.patch('/api/accounts/:id', async (req: FastifyRequest, reply: FastifyReply) => {
    const id = sanitizeAccountId(String((req.params as any)?.id || ''));
    if (!id) {
      reply.code(400);
      return { error: 'ID akun tidak valid.' };
    }

    const st = getOrCreateJobState(id);
    if (st.running && activeProcs.has(id)) {
      reply.code(409);
      return { error: `Akun "${id}" sedang berjalan. Hentikan proses terlebih dahulu.` };
    }

    const rawList = loadRawAccountsConfig();
    const target = rawList.find(a => String(a?.id || '').toLowerCase() === id);
    if (!target) {
      reply.code(404);
      return { error: `Akun "${id}" tidak ditemukan.` };
    }

    const body = (req.body as any) || {};
    if (typeof body.name === 'string' && body.name.trim()) {
      target.name = body.name.trim();
    }
    if (typeof body.enabled === 'boolean') {
      target.enabled = body.enabled;
    }
    if (typeof body.service === 'string' && ['mobage', 'dmm', 'gree', 'manual'].includes(body.service.toLowerCase())) {
      target.service = body.service.toLowerCase();
    }
    if (body.cdpPort !== undefined) {
      const nextPort = Math.round(Number(body.cdpPort));
      if (!Number.isInteger(nextPort) || nextPort < 1024 || nextPort > 65535) {
        reply.code(400);
        return { error: 'Port CDP harus antara 1024 dan 65535.' };
      }
      if (rawList.some(a => String(a?.id || '').toLowerCase() !== id && Number(a?.cdpPort) === nextPort)) {
        reply.code(409);
        return { error: `Port CDP ${nextPort} sudah dipakai akun lain.` };
      }
      target.cdpPort = nextPort;
    }
    if (body.proxy !== undefined) {
      target.proxy = String(body.proxy || '').trim() || null;
    }
    if (body.clearCredentials === true) {
      target.credentials = { email: '', password: '' };
    } else if (body.saveCredentials === true) {
      const em = String(body.email || '').trim();
      const pw = String(body.password || '');
      if (em) target.credentials = { ...(target.credentials || {}), email: em };
      if (pw) target.credentials = { ...(target.credentials || {}), password: pw };
    }

    saveRawAccountsConfig(rawList);
    broadcastEvent('state', { accountId: id, job: st, jobs: getAllJobsRecord() });
    return { success: true, id };
  });

  app.delete('/api/accounts/:id', async (req: FastifyRequest, reply: FastifyReply) => {
    const id = sanitizeAccountId(String((req.params as any)?.id || ''));
    if (!id) {
      reply.code(400);
      return { error: 'ID akun tidak valid.' };
    }
    const st = getOrCreateJobState(id);
    if (st.running && activeProcs.has(id)) {
      reply.code(409);
      return { error: `Akun "${id}" sedang berjalan. Hentikan dulu sebelum menghapus.` };
    }
    const rawList = loadRawAccountsConfig();
    if (rawList.length <= 1) {
      reply.code(400);
      return { error: 'Minimal harus ada 1 akun di accounts.config.json.' };
    }
    const idx = rawList.findIndex(a => String(a?.id || '').toLowerCase() === id);
    if (idx === -1) {
      reply.code(404);
      return { error: `Akun "${id}" tidak ditemukan.` };
    }
    rawList.splice(idx, 1);
    saveRawAccountsConfig(rawList);

    const body = (req.body as any) || {};
    if (body.deleteCookies === true) {
      const cookieFile = path.join(ROOT_DIR, 'data', `${id}-cookies.json`);
      try { if (fs.existsSync(cookieFile)) fs.unlinkSync(cookieFile); } catch {}
    }

    broadcastEvent('state', { accountId: id, job: st, jobs: getAllJobsRecord() });
    return { success: true, id };
  });

  app.post('/api/accounts/:id/login', async (req: FastifyRequest, reply: FastifyReply) => {
    const id = sanitizeAccountId(String((req.params as any)?.id || ''));
    if (!id) {
      reply.code(400);
      return { error: 'ID akun tidak valid.' };
    }
    const body = (req.body as any) || {};
    const mode: 'auto' | 'manual' | 'midship' =
      body.mode === 'manual' ? 'manual' : (body.mode === 'midship' ? 'midship' : 'auto');
    const email = String(body.email || '').trim();
    const password = String(body.password || '');

    if (body.saveCredentials === true && email && password) {
      const rawList = loadRawAccountsConfig();
      const target = rawList.find(a => String(a?.id || '').toLowerCase() === id);
      if (target) {
        target.credentials = { email, password };
        saveRawAccountsConfig(rawList);
      }
    }

    const res = launchAccountLoginProcess({
      accountId: id,
      mode,
      email: email || undefined,
      password: password || undefined,
      midship: body.midship,
      windowed: typeof body.windowed === 'boolean' ? body.windowed : true,
    });
    if (!res.ok) {
      reply.code(res.status);
      return { error: res.error };
    }
    return { success: true, job: res.job, jobs: getAllJobsRecord() };
  });

  function evaluateCalendarSchedules(reason: 'startup' | 'tick' | 'panel_open'): string[] {
    const rules = getCalendarSchedules();
    const now = Date.now();
    const nowDate = new Date(now);
    const todayKey = toLocalDateKey(nowDate);
    const yesterdayKey = toLocalDateKey(new Date(nowDate.getFullYear(), nowDate.getMonth(), nowDate.getDate() - 1));
    const triggeredIds: string[] = [];

    for (const rule of rules) {
      if (!rule.enabled) continue;
      const startMin = parseTimeToMinutes(rule.startTime);
      const endMin = parseTimeToMinutes(rule.endTime);
      const durMin = computeWindowDurationMinutes(rule.startTime, rule.endTime);
      if (startMin === null || endMin === null || durMin <= 0) continue;

      const candidateKeys = endMin < startMin ? [yesterdayKey, todayKey] : [todayKey];
      for (const occKey of candidateKeys) {
        if (occKey < rule.startDate || occKey > rule.endDate) continue;
        const [oy, om, od] = occKey.split('-').map(Number);
        const occDay = new Date(oy, om - 1, od, 12, 0, 0, 0).getDay();
        if (!rule.daysOfWeek.includes(occDay)) continue;
        if (rule.lastTriggeredDateKey === occKey) continue;

        const windowStartMs = parseLocalDateKeyAtMinutes(occKey, startMin);
        const windowEndMs = windowStartMs + durMin * 60_000;
        if (now < windowStartMs || now >= windowEndMs - 60_000) continue;

        if (now - windowStartMs > 120_000 && !rule.autoCatchUp) continue;

        const st = getOrCreateJobState(rule.accountId);
        if (st.running && activeProcs.has(rule.accountId)) continue;

        const remainingMinutes = Math.max(1, Math.min(1440, Math.round((windowEndMs - now) / 60_000)));
        rule.lastTriggeredDateKey = occKey;
        rule.lastTriggeredAt = now;
        persistCalendarSchedules();

        const launched = launchJobNow({
          kind: rule.kind,
          accountId: rule.accountId,
          templateId: rule.templateId,
          runs: rule.runs,
          durationMinutes: remainingMinutes,
          windowed: rule.windowed,
          cpuDiet: rule.cpuDiet,
        });
        if (launched.ok) {
          appendLog(
            rule.accountId,
            'system',
            `[Dashboard] [Kalender] [${rule.accountId}] Menjalankan jadwal "${rule.label}" (${rule.startTime}-${rule.endTime}, sisa ${remainingMinutes} menit, pemicu: ${reason}).`
          );
          triggeredIds.push(rule.id);
        } else {
          appendLog(
            rule.accountId,
            'stderr',
            `[Dashboard] [Kalender] [${rule.accountId}] Jadwal "${rule.label}" gagal dimulai: ${launched.error}`
          );
        }
        break;
      }
    }

    if (triggeredIds.length > 0) {
      broadcastEvent('calendar_schedules', {
        rules: getCalendarSchedules(),
        clock: getServerClockInfo(),
      });
    }
    return triggeredIds;
  }

  app.get('/api/calendar-schedules', async () => {
    return {
      clock: getServerClockInfo(),
      rules: getCalendarSchedules(),
    };
  });

  app.post('/api/calendar-schedules/check', async () => {
    const triggeredIds = evaluateCalendarSchedules('panel_open');
    return {
      clock: getServerClockInfo(),
      rules: getCalendarSchedules(),
      triggeredIds,
    };
  });

  app.post('/api/calendar-schedules', async (req: FastifyRequest, reply: FastifyReply) => {
    const body = (req.body as any) || {};
    const validated = validateLaunchParams({
      kind: body.kind,
      accountId: body.accountId,
      templateId: body.templateId,
      runs: body.runs ?? 0,
      durationMinutes: 0,
      windowed: body.windowed,
      cpuDiet: typeof body.cpuDiet === 'boolean' ? body.cpuDiet : undefined,
    });
    if (!validated.ok) {
      reply.code(validated.status);
      return { error: validated.error };
    }

    const startDate = String(body.startDate || '').trim();
    const endDate = String(body.endDate || '').trim();
    const startTime = String(body.startTime || '').trim();
    const endTime = String(body.endTime || '').trim();

    if (!isValidDateKey(startDate) || !isValidDateKey(endDate)) {
      reply.code(400);
      return { error: 'Tanggal mulai dan tanggal selesai harus berformat YYYY-MM-DD yang valid.' };
    }
    if (endDate < startDate) {
      reply.code(400);
      return { error: 'Tanggal selesai tidak boleh lebih awal dari tanggal mulai.' };
    }

    const durMin = computeWindowDurationMinutes(startTime, endTime);
    if (durMin <= 0) {
      reply.code(400);
      return { error: 'Jam mulai dan jam selesai harus valid dan tidak boleh sama.' };
    }

    const rawDays: unknown[] = Array.isArray(body.daysOfWeek) ? body.daysOfWeek : [0, 1, 2, 3, 4, 5, 6];
    const daysOfWeek: number[] = Array.from(
      new Set(rawDays.map((v: unknown) => Number(v)).filter((n: number) => Number.isInteger(n) && n >= 0 && n <= 6))
    ).sort((a: number, b: number) => a - b);
    if (daysOfWeek.length === 0) {
      reply.code(400);
      return { error: 'Pilih minimal 1 hari aktif dalam seminggu.' };
    }

    const label = String(body.label || '').trim() || validated.templateId;
    const rule: CalendarScheduleRule = {
      id: `cal_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
      accountId: validated.account.id,
      kind: validated.kind,
      templateId: validated.templateId,
      label,
      startDate,
      endDate,
      startTime,
      endTime,
      daysOfWeek,
      runs: validated.runs,
      windowed: validated.windowed,
      cpuDiet: validated.cpuDiet,
      autoCatchUp: typeof body.autoCatchUp === 'boolean' ? body.autoCatchUp : true,
      enabled: true,
      createdAt: Date.now(),
      lastTriggeredDateKey: null,
      lastTriggeredAt: null,
    };

    const rules = getCalendarSchedules();
    rules.push(rule);
    persistCalendarSchedules();

    const triggeredIds = evaluateCalendarSchedules('panel_open');
    const latestRules = getCalendarSchedules();
    const clock = getServerClockInfo();
    broadcastEvent('calendar_schedules', { rules: latestRules, clock });
    appendLog(
      validated.account.id,
      'system',
      `[Dashboard] [Kalender] [${validated.account.id}] Jadwal baru "${rule.label}" (${rule.startDate} s/d ${rule.endDate}, ${rule.startTime}-${rule.endTime}) disimpan.`
    );

    return { success: true, rule, rules: latestRules, clock, triggeredIds };
  });

  app.patch('/api/calendar-schedules/:id', async (req: FastifyRequest, reply: FastifyReply) => {
    const id = String((req.params as any)?.id || '').trim();
    const body = (req.body as any) || {};
    const rules = getCalendarSchedules();
    const rule = rules.find(r => r.id === id);
    if (!rule) {
      reply.code(404);
      return { error: 'Jadwal kalender tidak ditemukan.' };
    }
    if (typeof body.enabled === 'boolean') {
      rule.enabled = body.enabled;
    }
    if (typeof body.autoCatchUp === 'boolean') {
      rule.autoCatchUp = body.autoCatchUp;
    }
    persistCalendarSchedules();
    if (rule.enabled) {
      evaluateCalendarSchedules('panel_open');
    }
    const latestRules = getCalendarSchedules();
    const clock = getServerClockInfo();
    broadcastEvent('calendar_schedules', { rules: latestRules, clock });
    return { success: true, rule, rules: latestRules, clock };
  });

  app.delete('/api/calendar-schedules/:id', async (req: FastifyRequest, reply: FastifyReply) => {
    const id = String((req.params as any)?.id || '').trim();
    const rules = getCalendarSchedules();
    const idx = rules.findIndex(r => r.id === id);
    if (idx === -1) {
      reply.code(404);
      return { error: 'Jadwal kalender tidak ditemukan.' };
    }
    const [removed] = rules.splice(idx, 1);
    persistCalendarSchedules();
    const latestRules = getCalendarSchedules();
    const clock = getServerClockInfo();
    broadcastEvent('calendar_schedules', { rules: latestRules, clock });
    appendLog(removed.accountId, 'system', `[Dashboard] [Kalender] [${removed.accountId}] Jadwal "${removed.label}" dihapus.`);
    return { success: true, id, rules: latestRules, clock };
  });

  app.post('/api/run', async (req: FastifyRequest, reply: FastifyReply) => {
    const body = (req.body as any) || {};
    const res = launchJobNow({
      kind: body.kind,
      accountId: body.accountId,
      templateId: body.templateId,
      runs: body.runs,
      durationMinutes: body.durationMinutes,
      windowed: body.windowed,
      cpuDiet: typeof body.cpuDiet === 'boolean' ? body.cpuDiet : undefined,
    });
    if (!res.ok) {
      reply.code(res.status);
      return { error: res.error };
    }
    return { success: true, job: res.job, jobs: getAllJobsRecord() };
  });

  app.post('/api/schedule', async (req: FastifyRequest, reply: FastifyReply) => {
    const body = (req.body as any) || {};
    const validated = validateLaunchParams({
      kind: body.kind,
      accountId: body.accountId,
      templateId: body.templateId,
      runs: body.runs,
      durationMinutes: body.durationMinutes,
      windowed: body.windowed,
    });
    if (!validated.ok) {
      reply.code(validated.status);
      return { error: validated.error };
    }

    const rawStartAt = String(body.startAt || '').trim();
    if (!rawStartAt) {
      reply.code(400);
      return { error: 'Tentukan waktu mulai jadwal terlebih dahulu.' };
    }

    let scheduledMs: number;
    if (/^\d{2}:\d{2}$/.test(rawStartAt)) {
      const [hh, mm] = rawStartAt.split(':').map(Number);
      const target = new Date();
      target.setHours(hh, mm, 0, 0);
      if (target.getTime() <= Date.now()) {
        target.setDate(target.getDate() + 1);
      }
      scheduledMs = target.getTime();
    } else {
      const parsedDate = new Date(rawStartAt);
      scheduledMs = parsedDate.getTime();
    }

    if (!Number.isFinite(scheduledMs) || scheduledMs <= Date.now() + 5000) {
      reply.code(400);
      return { error: 'Waktu mulai jadwal harus berada di masa depan (minimal beberapa detik dari sekarang).' };
    }

    const accId = validated.account.id;
    clearSchedule(accId);
    const sc = getOrCreateScheduleState(accId);
    sc.active = true;
    sc.scheduledAt = scheduledMs;
    sc.kind = validated.kind;
    sc.accountId = accId;
    sc.templateId = validated.templateId;
    sc.runs = validated.runs;
    sc.durationMinutes = validated.durationMinutes;
    sc.windowed = validated.windowed;

    const ticker = setInterval(() => {
      if (!sc.active || !sc.scheduledAt) {
        clearSchedule(accId);
        return;
      }
      if (Date.now() >= sc.scheduledAt) {
        const snap = { ...sc };
        clearSchedule(accId);
        appendLog(accId, 'system', `[Dashboard] [${accId}] Jadwal tiba! Memulai ${snap.templateId} secara otomatis...`);
        const launched = launchJobNow({
          kind: snap.kind || 'workflow',
          accountId: accId,
          templateId: snap.templateId,
          runs: snap.runs,
          durationMinutes: snap.durationMinutes,
          windowed: snap.windowed,
        });
        if (!launched.ok) {
          appendLog(accId, 'stderr', `[Dashboard] [${accId}] Jadwal gagal dijalankan: ${launched.error}`);
        }
      }
    }, 1000);
    scheduleTickers.set(accId, ticker);

    broadcastEvent('schedule', { accountId: accId, schedule: sc, schedules: getAllSchedulesRecord() });
    const localTimeStr = new Date(scheduledMs).toLocaleString('id-ID', { hour12: false });
    appendLog(
      accId,
      'system',
      `[Dashboard] [${accId}] Jadwal disimpan: ${validated.templateId} (${validated.runs === 0 ? 'tanpa batas' : `${validated.runs} run`}${validated.durationMinutes > 0 ? `, durasi ${validated.durationMinutes} menit` : ''}) akan mulai pada ${localTimeStr}.`
    );

    return { success: true, schedule: sc, schedules: getAllSchedulesRecord() };
  });

  app.post('/api/schedule/cancel', async (req: FastifyRequest) => {
    const body = (req.body as any) || {};
    const accountId = String(body.accountId || 'acc1').trim();
    const sc = getOrCreateScheduleState(accountId);
    if (!sc.active) {
      return { success: true, cancelled: false, message: `Tidak ada jadwal aktif pada akun ${accountId}.` };
    }
    clearSchedule(accountId);
    appendLog(accountId, 'system', `[Dashboard] [${accountId}] Jadwal yang tertunda dibatalkan oleh pengguna.`);
    return { success: true, cancelled: true, schedule: sc, schedules: getAllSchedulesRecord() };
  });

  app.post('/api/stop', async (req: FastifyRequest) => {
    const body = (req.body as any) || {};
    const accountId = String(body.accountId || 'acc1').trim();
    const force = Boolean(body.force);
    const st = getOrCreateJobState(accountId);
    if (!st.running || !activeProcs.has(accountId)) {
      clearDurationTimer(accountId);
      clearStopSignalFile(accountId);
      return { success: true, stopped: false, graceful: false, message: `Tidak ada pekerjaan aktif pada akun ${accountId}.` };
    }

    if (!force && st.kind === 'workflow' && !st.finishingAfterRun) {
      const signalPath = getStopSignalPath(accountId);
      try {
        const dir = path.dirname(signalPath);
        if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
        fs.writeFileSync(signalPath, String(Date.now()), 'utf-8');
      } catch (err: any) {
        appendLog(accountId, 'stderr', `[Dashboard] [${accountId}] Gagal menulis sinyal stop halus: ${err.message}. Menghentikan langsung...`);
        clearDurationTimer(accountId);
        const ok = killProcessTreeForAccount(accountId);
        return { success: ok, stopped: ok, graceful: false, accountId };
      }

      st.finishingAfterRun = true;
      clearDurationTimer(accountId);
      const account = AccountRegistry.getAccountById(accountId);
      const failsafe = setTimeout(() => {
        if (!st.running || !activeProcs.has(accountId)) return;
        appendLog(
          accountId,
          'system',
          `[Dashboard] [${accountId}] Failsafe: run melebihi batas tunggu 10 menit setelah permintaan stop. Menghentikan paksa...`
        );
        clearStopSignalFile(accountId);
        killProcessTreeForAccount(accountId);
        if (account) {
          CdpConnectionManager.putPortOnStandby(account.cdpPort, true).catch(() => null);
        }
      }, 10 * 60_000);
      durationTimers.set(accountId, failsafe);

      broadcastEvent('state', { accountId, job: st, jobs: getAllJobsRecord() });
      appendLog(
        accountId,
        'system',
        `[Dashboard] [${accountId}] Permintaan STOP diterima. Bot akan menyelesaikan battle hingga result screen lalu berhenti otomatis.`
      );
      return {
        success: true,
        stopped: false,
        graceful: true,
        finishingAfterRun: true,
        accountId,
        job: st,
        jobs: getAllJobsRecord(),
      };
    }

    clearDurationTimer(accountId);
    clearStopSignalFile(accountId);
    const ok = killProcessTreeForAccount(accountId);
    appendLog(
      accountId,
      'system',
      `[Dashboard] [${accountId}] Perintah STOP ${force || st.finishingAfterRun ? 'paksa ' : ''}dikirim oleh pengguna.`
    );
    return { success: ok, stopped: ok, graceful: false, accountId };
  });

  app.get('/api/preview/stream', async (req: FastifyRequest, reply: FastifyReply) => {
    const query = (req.query as any) || {};
    const accountId = String(query.accountId || 'acc1');
    const account = AccountRegistry.getAccountById(accountId);
    if (!account) {
      reply.code(400);
      return { error: `Akun "${accountId}" tidak ditemukan.` };
    }

    const mode = String(query.mode || 'realtime').toLowerCase();
    let everyNthFrame = 1;
    let quality = 55;
    if (mode === 'smooth') {
      everyNthFrame = 2;
      quality = 60;
    } else if (mode === 'balanced') {
      everyNthFrame = 4;
      quality = 60;
    } else if (mode === 'light') {
      everyNthFrame = 10;
      quality = 50;
    }

    reply.raw.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'Access-Control-Allow-Origin': '*',
      'X-Accel-Buffering': 'no',
    });

    const port = account.cdpPort;
    let hub = screencastHubs.get(port);
    let configChanged = false;
    if (!hub) {
      hub = {
        port,
        clients: new Set(),
        everyNthFrame,
        quality,
        activeTargetId: null,
        streaming: false,
        lastFrameAt: 0,
        lastFrameBase64: null,
        lastStatusKey: '',
        lastStatus: {
          online: false,
          isStandby: false,
          port,
          url: '',
          title: '',
          mode: 'screencast',
        },
        monitorTimer: null,
        listenerRef: null,
        listenerSession: null,
        syncing: false,
      };
      screencastHubs.set(port, hub);
      hub.monitorTimer = setInterval(() => {
        if (hub) syncScreencastHub(hub, false).catch(() => {});
      }, 1500);
    } else if (hub.everyNthFrame !== everyNthFrame || hub.quality !== quality) {
      hub.everyNthFrame = everyNthFrame;
      hub.quality = quality;
      configChanged = true;
    }

    hub.clients.add(reply);

    if (hub.lastStatusKey) {
      try {
        reply.raw.write(`event: status\ndata: ${hub.lastStatusKey}\n\n`);
      } catch {}
    }
    if (hub.lastFrameBase64 && hub.streaming && !hub.lastStatus.isStandby) {
      try {
        reply.raw.write(`event: frame\ndata: ${hub.lastFrameBase64}\n\n`);
      } catch {}
    }

    syncScreencastHub(hub, configChanged).catch(() => {});

    const heartbeat = setInterval(() => {
      try {
        reply.raw.write(': ping\n\n');
      } catch {
        clearInterval(heartbeat);
        hub?.clients.delete(reply);
      }
    }, 15000);

    req.raw.on('close', () => {
      clearInterval(heartbeat);
      if (hub) {
        hub.clients.delete(reply);
        if (hub.clients.size === 0) {
          stopScreencastHub(port);
        }
      }
    });

    return reply;
  });

  app.get('/api/preview/frame', async (req: FastifyRequest, reply: FastifyReply) => {
    const accountId = String((req.query as any)?.accountId || 'acc1');
    const account = AccountRegistry.getAccountById(accountId);
    if (!account) {
      reply.code(400);
      return { error: `Akun "${accountId}" tidak ditemukan.` };
    }

    const target = await resolveCdpTarget(account.cdpPort);
    if (!target) {
      closePreviewSession(account.cdpPort);
      return {
        online: false,
        isStandby: false,
        port: account.cdpPort,
        url: '',
        title: '',
        image: null,
      };
    }

    const isStandby = target.url === 'about:blank' || target.url === '' || target.url === 'chrome://newtab/';
    if (isStandby) {
      return {
        online: true,
        isStandby: true,
        port: account.cdpPort,
        url: target.url || 'about:blank',
        title: target.title || 'Standby',
        image: null,
      };
    }

    try {
      const quality = Math.max(25, Math.min(85, Number((req.query as any)?.quality || 60)));
      const shot = await sendCdpPreviewCommand(
        account.cdpPort,
        target,
        'Page.captureScreenshot',
        { format: 'jpeg', quality },
        3500
      );
      return {
        online: true,
        isStandby: false,
        port: account.cdpPort,
        url: target.url,
        title: target.title,
        image: shot?.data ? `data:image/jpeg;base64,${shot.data}` : null,
      };
    } catch (err: any) {
      closePreviewSession(account.cdpPort);
      return {
        online: true,
        isStandby: false,
        port: account.cdpPort,
        url: target.url,
        title: target.title,
        image: null,
        warning: err.message,
      };
    }
  });

  app.post('/api/preview/click', async (req: FastifyRequest, reply: FastifyReply) => {
    const body = (req.body as any) || {};
    const accountId = String(body.accountId || 'acc1');
    const account = AccountRegistry.getAccountById(accountId);
    if (!account) {
      reply.code(400);
      return { error: `Akun "${accountId}" tidak ditemukan.` };
    }

    const xRatio = Number(body.xRatio);
    const yRatio = Number(body.yRatio);
    if (!Number.isFinite(xRatio) || !Number.isFinite(yRatio) || xRatio < 0 || xRatio > 1 || yRatio < 0 || yRatio > 1) {
      reply.code(400);
      return { error: 'Koordinat klik tidak valid.' };
    }

    const target = await resolveCdpTarget(account.cdpPort);
    if (!target) {
      reply.code(404);
      return { error: `Chrome port ${account.cdpPort} tidak aktif.` };
    }

    try {
      const layout = await sendCdpPreviewCommand(
        account.cdpPort,
        target,
        'Runtime.evaluate',
        { expression: '({ w: window.innerWidth || 600, h: window.innerHeight || 960 })', returnByValue: true },
        2000
      );
      const dims = layout?.result?.value || { w: 600, h: 960 };
      const x = Math.round(xRatio * Number(dims.w || 600));
      const y = Math.round(yRatio * Number(dims.h || 960));

      await sendCdpPreviewCommand(account.cdpPort, target, 'Runtime.evaluate', {
        expression: "if (typeof window.__gbfNotifyUserIntervention === 'function') window.__gbfNotifyUserIntervention('preview_click', true);",
      }, 1000).catch(() => null);

      await sendCdpPreviewCommand(account.cdpPort, target, 'Input.dispatchMouseEvent', {
        type: 'mouseMoved',
        x,
        y,
      });
      await sendCdpPreviewCommand(account.cdpPort, target, 'Input.dispatchMouseEvent', {
        type: 'mousePressed',
        x,
        y,
        button: 'left',
        clickCount: 1,
      });
      await sendCdpPreviewCommand(account.cdpPort, target, 'Input.dispatchMouseEvent', {
        type: 'mouseReleased',
        x,
        y,
        button: 'left',
        clickCount: 1,
      });

      return { success: true, x, y };
    } catch (err: any) {
      reply.code(500);
      return { error: `Gagal meneruskan klik: ${err.message}` };
    }
  });

  app.post('/api/preview/type', async (req: FastifyRequest, reply: FastifyReply) => {
    const body = (req.body as any) || {};
    const accountId = String(body.accountId || 'acc1');
    const account = AccountRegistry.getAccountById(accountId);
    if (!account) {
      reply.code(400);
      return { error: `Akun "${accountId}" tidak ditemukan.` };
    }

    const target = await resolveCdpTarget(account.cdpPort);
    if (!target) {
      reply.code(404);
      return { error: `Chrome port ${account.cdpPort} tidak aktif.` };
    }

    const text = typeof body.text === 'string' ? body.text : '';
    const pressEnter = Boolean(body.pressEnter);

    try {
      await sendCdpPreviewCommand(account.cdpPort, target, 'Runtime.evaluate', {
        expression: "if (typeof window.__gbfNotifyUserIntervention === 'function') window.__gbfNotifyUserIntervention('preview_type', true);",
      }, 1000).catch(() => null);

      if (text.length > 0) {
        await sendCdpPreviewCommand(account.cdpPort, target, 'Input.insertText', { text });
      }
      if (pressEnter) {
        await sendCdpPreviewCommand(account.cdpPort, target, 'Input.dispatchKeyEvent', {
          type: 'keyDown',
          key: 'Enter',
          code: 'Enter',
          windowsVirtualKeyCode: 13,
          nativeVirtualKeyCode: 13,
        });
        await sendCdpPreviewCommand(account.cdpPort, target, 'Input.dispatchKeyEvent', {
          type: 'keyUp',
          key: 'Enter',
          code: 'Enter',
          windowsVirtualKeyCode: 13,
          nativeVirtualKeyCode: 13,
        });
      }
      return { success: true };
    } catch (err: any) {
      reply.code(500);
      return { error: `Gagal mengirim teks: ${err.message}` };
    }
  });

  // Bagian ini menyediakan daftar katalog raid terurut bintang dan seri untuk dropdown target boss di Editor Visual.
  app.get('/api/raids/catalog', async (_req: FastifyRequest, reply: FastifyReply) => {
    return reply.send({ raids: getCategorizedRaidCatalog() });
  });

  // Bagian ini mengatur endpoint panel CAPTCHA Dashboard: membaca gambar aktif dan meneruskan jawaban operator.
  app.get('/api/captcha/state', async (req: FastifyRequest, reply: FastifyReply) => {
    const query = (req.query as any) || {};
    const accountId = String(query.accountId || 'acc1');
    const account = AccountRegistry.getAccountById(accountId);
    if (!account) {
      reply.code(400);
      return { error: `Akun "${accountId}" tidak ditemukan.` };
    }

    const st = getOrCreateJobState(account.id);
    const clearDetectedFlag = () => {
      if (st.captchaDetected) {
        st.captchaDetected = false;
        broadcastEvent('state', { accountId: account.id, job: st, jobs: getAllJobsRecord() });
      }
    };

    const target = await resolveCdpTarget(account.cdpPort);
    const targetUrl = String(target?.url || '');
    if (!target || !isCaptchaInspectableTargetUrl(targetUrl)) {
      return { active: false, online: Boolean(target) };
    }

    try {
      const evalRes = await sendCdpPreviewCommand(account.cdpPort, target, 'Runtime.evaluate', {
        expression: CAPTCHA_INSPECT_EXPRESSION,
        returnByValue: true,
      }, 2500);
      const info = evalRes?.result?.value || { active: false };
      if (!info.active) {
        clearDetectedFlag();
        return { active: false, online: true };
      }

      if (!st.captchaDetected) {
        st.captchaDetected = true;
        recordCaptchaStat(account.id, st.templateId);
        broadcastEvent('state', { accountId: account.id, job: st, jobs: getAllJobsRecord() });
      }

      let imageDataUrl = typeof info.dataUrl === 'string' && info.dataUrl.startsWith('data:image/') ? info.dataUrl : '';
      if (!imageDataUrl && info.rect && info.rect.width > 0 && info.rect.height > 0) {
        const shot = await sendCdpPreviewCommand(account.cdpPort, target, 'Page.captureScreenshot', {
          format: 'png',
          clip: { x: info.rect.x, y: info.rect.y, width: info.rect.width, height: info.rect.height, scale: 1 },
        }, 3000).catch(() => null);
        if (shot?.data) imageDataUrl = 'data:image/png;base64,' + shot.data;
      }

      return {
        active: true,
        online: true,
        kind: info.kind === 'tiles' ? 'tiles' : 'text',
        tileCount: Number(info.tileCount || 0),
        hasInput: Boolean(info.hasInput),
        imageDataUrl,
      };
    } catch (err: any) {
      reply.code(500);
      return { error: `Gagal membaca CAPTCHA: ${err.message}` };
    }
  });

  app.post('/api/captcha/submit', async (req: FastifyRequest, reply: FastifyReply) => {
    const body = (req.body as any) || {};
    const accountId = String(body.accountId || 'acc1');
    const account = AccountRegistry.getAccountById(accountId);
    if (!account) {
      reply.code(400);
      return { error: `Akun "${accountId}" tidak ditemukan.` };
    }

    const code = typeof body.code === 'string' ? body.code.trim() : '';
    if (!code || code.length > 64) {
      reply.code(400);
      return { error: 'Jawaban CAPTCHA kosong atau terlalu panjang.' };
    }

    const target = await resolveCdpTarget(account.cdpPort);
    if (!target) {
      reply.code(404);
      return { error: `Chrome port ${account.cdpPort} tidak aktif.` };
    }

    try {
      await sendCdpPreviewCommand(account.cdpPort, target, 'Runtime.evaluate', {
        expression: "if (typeof window.__gbfNotifyUserIntervention === 'function') window.__gbfNotifyUserIntervention('captcha_panel', true);",
      }, 1000).catch(() => null);

      const res = await sendCdpPreviewCommand(account.cdpPort, target, 'Runtime.evaluate', {
        expression: buildCaptchaSubmitExpression(code),
        returnByValue: true,
      }, 3000);
      const out = res?.result?.value || { ok: false, reason: 'Tidak ada respon dari halaman GBF.' };
      if (!out.ok) {
        reply.code(409);
        return { error: out.reason || 'Gagal mengirim jawaban CAPTCHA.' };
      }
      appendLog(account.id, 'system', `[Dashboard] Jawaban CAPTCHA dikirim dari panel Dashboard untuk ${account.name}.`);
      return { success: true };
    } catch (err: any) {
      reply.code(500);
      return { error: `Gagal mengirim jawaban CAPTCHA: ${err.message}` };
    }
  });

  app.post('/api/preview/open', async (req: FastifyRequest, reply: FastifyReply) => {
    const body = (req.body as any) || {};
    const accountId = String(body.accountId || 'acc1');
    const account = AccountRegistry.getAccountById(accountId);
    if (!account) {
      reply.code(400);
      return { error: `Akun "${accountId}" tidak ditemukan.` };
    }
    const headless = body.windowed === true ? false : true;
    try {
      const cdp = new CdpConnectionManager();
      await cdp.connectWithRetry(3, 1200, headless, {
        cdpPort: account.cdpPort,
        profileDir: account.profileDir,
        proxy: account.proxy,
      });
      const page = cdp.getPage();
      await page.goto('https://game.granbluefantasy.jp/#mypage', { waitUntil: 'domcontentloaded', timeout: 15000 }).catch(() => null);
      await cdp.disconnect();
      appendLog(account.id, 'system', `[Dashboard] Membuka GBF (#mypage) untuk ${account.name} di port ${account.cdpPort} [${headless ? 'Headless' : 'Windowed'}].`);
      return { success: true, port: account.cdpPort };
    } catch (err: any) {
      reply.code(500);
      return { error: `Gagal membuka tab GBF: ${err.message}` };
    }
  });

  app.post('/api/recorder/start', async (req: FastifyRequest, reply: FastifyReply) => {
    const body = (req.body as any) || {};
    const accountId = String(body.accountId || 'acc1').trim();
    const account = AccountRegistry.getAccountById(accountId);
    if (!account) {
      reply.code(400);
      return { error: `Akun "${accountId}" tidak ditemukan.` };
    }
    const job = getOrCreateJobState(account.id);
    if (job.running && activeProcs.has(account.id)) {
      reply.code(409);
      return { error: `Hentikan workflow akun ${account.name} terlebih dahulu sebelum merekam rotasi.` };
    }
    const res = await startMacroRecorder(account.id, account.cdpPort);
    if (!res.ok) {
      reply.code(res.status);
      return { error: res.error };
    }
    appendLog(account.id, 'system', `[Dashboard] [${account.id}] Perekam Rotasi (Macro Recorder) dimulai pada Chrome port ${account.cdpPort}.`);
    return { success: true, recorder: res.recorder, recorders: getAllRecordersRecord() };
  });

  app.post('/api/recorder/stop', async (req: FastifyRequest) => {
    const body = (req.body as any) || {};
    const accountId = String(body.accountId || 'acc1').trim();
    const rec = await stopMacroRecorder(accountId);
    const template = rec ? buildTemplateFromRecorder(rec) : null;
    if (rec) {
      appendLog(accountId, 'system', `[Dashboard] [${accountId}] Perekam Rotasi selesai (${rec.steps.length} step terekam).`);
    }
    return {
      success: true,
      accountId,
      recorder: getRecorderSnapshot(accountId),
      recorders: getAllRecordersRecord(),
      template,
    };
  });

  app.post('/api/recorder/clear', async (req: FastifyRequest) => {
    const body = (req.body as any) || {};
    const accountId = String(body.accountId || 'acc1').trim();
    const rec = macroRecorders.get(accountId);
    if (rec) {
      rec.steps = [];
      rec.pendingSkills = [];
      rec.currentTurn = 1;
      rec.fullAutoActive = false;
      rec.resultReached = false;
      rec.chargeAttack = null;
      rec.supporterPriority = [];
      broadcastRecorderUpdate(accountId);
    }
    return { success: true, recorder: getRecorderSnapshot(accountId), recorders: getAllRecordersRecord() };
  });

  app.post('/api/standby', async (req: FastifyRequest, reply: FastifyReply) => {
    const body = (req.body as any) || {};
    const accountId = String(body.accountId || 'acc1');
    const account = AccountRegistry.getAccountById(accountId);
    if (!account) {
      reply.code(400);
      return { error: `Akun "${accountId}" tidak ditemukan.` };
    }
    const ok = await CdpConnectionManager.putPortOnStandby(account.cdpPort, true);
    appendLog(
      account.id,
      'system',
      ok
        ? `[Dashboard] Browser akun ${account.name} (port ${account.cdpPort}) masuk mode Standby 0% CPU.`
        : `[Dashboard] Port ${account.cdpPort} sedang tidak aktif atau sedang menahan layar verifikasi.`
    );
    return { success: ok, port: account.cdpPort };
  });

  app.post('/api/chrome/close', async (req: FastifyRequest, reply: FastifyReply) => {
    const body = (req.body as any) || {};
    const accountId = String(body.accountId || 'acc1');
    const account = AccountRegistry.getAccountById(accountId);
    if (!account) {
      reply.code(400);
      return { error: `Akun "${accountId}" tidak ditemukan.` };
    }
    const st = getOrCreateJobState(account.id);
    if (st.running && activeProcs.has(account.id)) {
      reply.code(409);
      return { error: `Hentikan bot akun ${account.name} terlebih dahulu sebelum menutup Chrome bot.` };
    }

    stopScreencastHub(account.cdpPort);
    closePreviewSession(account.cdpPort);

    let closedCount = 0;
    try {
      if (process.platform === 'win32') {
        const portNum = Number(account.cdpPort);
        const safeAccountTag = String(account.id || '').replace(/[^a-zA-Z0-9_-]/g, '');
        const psCmd =
          `$procs = Get-CimInstance Win32_Process -Filter "name = 'chrome.exe'" -ErrorAction SilentlyContinue | ` +
          `Where-Object { $_.CommandLine -like "*remote-debugging-port=${portNum}*"` +
          (safeAccountTag ? ` -or $_.CommandLine -like "*gbf-profiles*${safeAccountTag}*"` : '') +
          ` }; ` +
          `$c = ($procs | Measure-Object).Count; ` +
          `foreach ($p in $procs) { Stop-Process -Id $p.ProcessId -Force -ErrorAction SilentlyContinue }; ` +
          `Write-Output $c`;
        const out = execSync(`powershell -NoProfile -Command "${psCmd.replace(/"/g, '\\"')}"`, {
          encoding: 'utf-8',
          timeout: 8000,
        }).trim();
        closedCount = Math.max(0, Number(out.split(/\r?\n/).pop() || 0) || 0);
      } else {
        execSync(`pkill -f "remote-debugging-port=${Number(account.cdpPort)}" || true`, { stdio: 'ignore' });
        closedCount = 1;
      }
    } catch (err: any) {
      reply.code(500);
      return { error: `Gagal menutup Chrome port ${account.cdpPort}: ${err.message}` };
    }

    appendLog(
      account.id,
      'system',
      closedCount > 0
        ? `[Dashboard] Menutup ${closedCount} proses Chrome bot akun ${account.name} (port ${account.cdpPort}) untuk membebaskan RAM.`
        : `[Dashboard] Tidak ada proses Chrome bot aktif pada port ${account.cdpPort}.`
    );
    return { success: true, closedCount, port: account.cdpPort };
  });

  app.post('/api/stats/reset', async (req: FastifyRequest, reply: FastifyReply) => {
    const body = (req.body as any) || {};
    const accountId = String(body.accountId || 'acc1').trim();
    const scope = String(body.scope || 'all').trim().toLowerCase();
    const account = AccountRegistry.getAccountById(accountId);
    if (!account) {
      reply.code(400);
      return { error: `Akun "${accountId}" tidak ditemukan.` };
    }
    const pendingBroadcast = clickBroadcastTimers.get(account.id);
    if (pendingBroadcast) {
      clearTimeout(pendingBroadcast);
      clickBroadcastTimers.delete(account.id);
    }
    const pendingTimer = clickFlushTimers.get(account.id);
    if (pendingTimer) {
      clearTimeout(pendingTimer);
      clickFlushTimers.delete(account.id);
    }
    let updated: AccountLifetimeStats;
    if (scope === 'clicks') {
      const existing = getOrCreateAccountStats(account.id);
      existing.clickStats = createEmptyClickStats();
      updated = existing;
      appendLog(account.id, 'system', `[Dashboard] [${account.id}] Peta persebaran klik mouse direset oleh pengguna.`);
    } else {
      updated = createEmptyAccountStats();
      statsCache.set(account.id, updated);
      appendLog(account.id, 'system', `[Dashboard] [${account.id}] Statistik akun direset ke 0 oleh pengguna.`);
    }
    persistAllAccountStats();
    invalidateAnalyticsCache();
    const statsByAccount = getAllStatsRecord();
    broadcastEvent('stats', { accountId: account.id, stats: updated, statsByAccount });
    return { success: true, accountId: account.id, scope, stats: updated, statsByAccount };
  });

  app.get('/api/logs', async (req: FastifyRequest) => {
    const accountId = String((req.query as any)?.accountId || 'acc1');
    return { accountId, logs: getOrCreateLogBuffer(accountId), logsByAccount: getAllLogsRecord(150) };
  });

  app.post('/api/logs/clear', async (req: FastifyRequest) => {
    const body = (req.body as any) || {};
    const accountId = String(body.accountId || 'acc1');
    logBuffers.set(accountId, []);
    broadcastEvent('logs_cleared', { accountId, ts: Date.now() });
    return { success: true, accountId };
  });

  app.get('/api/logs/stream', async (req: FastifyRequest, reply: FastifyReply) => {
    reply.raw.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'Access-Control-Allow-Origin': '*',
    });

    sseClients.add(reply);
    reply.raw.write(
      `event: init\ndata: ${JSON.stringify({
        jobs: getAllJobsRecord(),
        schedules: getAllSchedulesRecord(),
        statsByAccount: getAllStatsRecord(),
        recorders: getAllRecordersRecord(),
        logsByAccount: getAllLogsRecord(150),
        serverClock: getServerClockInfo(),
        calendarSchedules: getCalendarSchedules(),
      })}\n\n`
    );

    const heartbeat = setInterval(() => {
      try {
        reply.raw.write(': ping\n\n');
      } catch {
        clearInterval(heartbeat);
        sseClients.delete(reply);
      }
    }, 15000);

    req.raw.on('close', () => {
      clearInterval(heartbeat);
      sseClients.delete(reply);
    });

    return reply;
  });

  const port = Number(process.env.DASHBOARD_PORT || 3030);
  const host = process.env.DASHBOARD_HOST || '0.0.0.0';

  await app.listen({ port, host });
  const startupClock = getServerClockInfo();
  console.log('========================================================================');
  console.log('       Granblue Fantasy Local Control Dashboard (Web UI)                ');
  console.log('========================================================================');
  console.log(`  URL Lokal : http://localhost:${port}`);
  console.log(`  Waktu     : ${startupClock.dateLabelId} | ${startupClock.timeStr} (${startupClock.utcOffsetLabel})`);
  console.log(`  Templates : ${listTemplateSummaries().length} file JSON terdeteksi`);
  console.log('  Tekan Ctrl+C untuk menutup server dashboard.');
  console.log('========================================================================');

  evaluateCalendarSchedules('startup');
  calendarSchedulerTimer = setInterval(() => {
    evaluateCalendarSchedules('tick');
  }, 10_000);

  let shuttingDown = false;
  const shutdown = async () => {
    if (shuttingDown) {
      process.exit(0);
      return;
    }
    shuttingDown = true;
    console.log('\n[Dashboard] Menutup server dashboard...');

    // Hard failsafe so Ctrl+C NEVER hangs on Windows even if a socket stalls
    const forceExitTimer = setTimeout(() => {
      process.exit(0);
    }, 1500);
    if (typeof forceExitTimer.unref === 'function') forceExitTimer.unref();

    if (calendarSchedulerTimer) {
      clearInterval(calendarSchedulerTimer);
      calendarSchedulerTimer = null;
    }

    for (const accId of Array.from(macroRecorders.keys())) {
      await stopMacroRecorder(accId).catch(() => null);
    }
    for (const accId of Array.from(new Set([...clickFlushTimers.keys(), ...clickBroadcastTimers.keys()]))) {
      flushClickStats(accId);
    }
    for (const accId of Array.from(durationTimers.keys())) {
      clearDurationTimer(accId);
    }
    for (const accId of Array.from(scheduleTickers.keys())) {
      clearSchedule(accId);
    }
    for (const hub of Array.from(screencastHubs.values())) {
      for (const client of Array.from(hub.clients)) {
        try { client.raw.end(); } catch {}
        try { client.raw.destroy(); } catch {}
      }
      hub.clients.clear();
    }
    for (const p of Array.from(screencastHubs.keys())) {
      stopScreencastHub(p);
    }
    for (const p of Array.from(previewSessions.keys())) {
      closePreviewSession(p);
    }
    for (const client of Array.from(sseClients)) {
      try { client.raw.end(); } catch {}
      try { client.raw.destroy(); } catch {}
    }
    sseClients.clear();
    for (const accId of Array.from(jobStates.keys())) {
      clearStopSignalFile(accId);
    }
    killAllActiveProcesses();

    try {
      (app.server as any)?.closeAllConnections?.();
    } catch {}
    await Promise.race([
      app.close().catch(() => {}),
      new Promise(r => setTimeout(r, 800)),
    ]);
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
  process.on('SIGBREAK', shutdown);
}

startDashboardServer().catch(err => {
  console.error('[Dashboard] Fatal startup error:', err);
  process.exit(1);
});
