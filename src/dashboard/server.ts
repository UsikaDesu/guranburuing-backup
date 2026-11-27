// src/dashboard/server.ts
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

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '../..');
const TEMPLATES_DIR = path.join(ROOT_DIR, 'templates');
const LOGS_DIR = path.join(ROOT_DIR, 'logs');
const ENV_PATH = path.join(ROOT_DIR, '.env');
const ACCOUNT_SETTINGS_PATH = path.join(ROOT_DIR, 'data', 'dashboard-account-settings.json');
const ACCOUNT_STATS_PATH = path.join(ROOT_DIR, 'data', 'dashboard-account-stats.json');
const CALENDAR_SCHEDULES_PATH = path.join(ROOT_DIR, 'data', 'dashboard-calendar-schedules.json');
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
  kind: 'workflow' | 'daily' | 'daily-host' | null;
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

          if (isCaptcha) acc.outcomes.captcha += 1;
          else if (isSuccess) acc.outcomes.success += 1;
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
  if (
    !/Stop on CAPTCHA:/i.test(text) &&
    /Verification Challenge\s*\/\s*CAPTCHA detected|CAPTCHA DETECTED|Sentinel.*(HALT|FROZEN|verification)/i.test(text)
  ) {
    st.captchaDetected = true;
    stateChanged = true;
    recordCaptchaStat(accountId, st.templateId);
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

  return {
    SPEED_PROFILE: speed,
    EXECUTION_MODE: mode,
    ANIMATION_SPEEDUP_ENABLED: animEnabled,
    ANIMATION_SPEEDUP_SCALE: Number(scale.toFixed(2)),
    TICKER_FPS: fps,
    ANIMATION_UNLOCK_LOCKS: unlock,
    AUTO_MUTE_GAME: muteDiet,
  };
}

function saveSettingsToEnv(next: EditableSettings): void {
  const updates: Record<string, string> = {
    SPEED_PROFILE: next.SPEED_PROFILE,
    EXECUTION_MODE: next.EXECUTION_MODE,
    ANIMATION_SPEEDUP_ENABLED: String(next.ANIMATION_SPEEDUP_ENABLED),
    ANIMATION_SPEEDUP_SCALE: String(next.ANIMATION_SPEEDUP_SCALE),
    TICKER_FPS: String(next.TICKER_FPS),
    ANIMATION_UNLOCK_LOCKS: String(next.ANIMATION_UNLOCK_LOCKS),
    AUTO_MUTE_GAME: String(next.AUTO_MUTE_GAME),
  };

  let content = fs.existsSync(ENV_PATH) ? fs.readFileSync(ENV_PATH, 'utf-8') : '';
  const eol = content.includes('\r\n') ? '\r\n' : '\n';

  for (const [key, value] of Object.entries(updates)) {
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

  return {
    SPEED_PROFILE: speed,
    EXECUTION_MODE: mode,
    ANIMATION_SPEEDUP_ENABLED: animEnabled,
    ANIMATION_SPEEDUP_SCALE: Number(scale.toFixed(2)),
    TICKER_FPS: fps,
    ANIMATION_UNLOCK_LOCKS: unlock,
    AUTO_MUTE_GAME: muteDiet,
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
  lastHint: {
    kind: 'skill' | 'summon' | 'quick_call' | null;
    character?: number;
    skill?: number;
    slot?: number;
    summonId?: string;
    name?: string;
    ts: number;
  };
  listenerRef: ((method: string, params: any) => void) | null;
  listenerSession: CdpPreviewSession | null;
  injectedScriptId: string | null;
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

  function onPointer(ev) {
    if (!window.__gbfMacroObserverActive) return;
    var el = ev.target;
    if (!el || typeof el.closest !== 'function') return;

    // 1. Skill click hint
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
        var abilName = (abilEl.getAttribute && abilEl.getAttribute('ability-name')) || '';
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

    // 4. Full Auto / Semi Auto button
    var autoEl = el.closest('.btn-auto, .btn-ability-auto, #btn-auto');
    if (autoEl) {
      var isSemi = String(autoEl.className || '').includes('semi');
      emit({ type: 'auto_click', mode: isSemi ? 'semi' : 'full', turn: getTurn() });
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
    emit({ type: 'hash_change', url: window.location.href, hash: window.location.hash, turn: getTurn() });
  });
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
        rec.lastHint = { kind: 'skill', character: ev.character, skill: ev.skill, name: ev.name, ts: Date.now() };
      } else if (ev.type === 'quick_summon_hint') {
        rec.lastHint = { kind: 'quick_call', ts: Date.now() };
      } else if (ev.type === 'summon_hint') {
        rec.lastHint = { kind: 'summon', slot: ev.slot, summonId: ev.summonId, name: ev.name, ts: Date.now() };
      } else if (ev.type === 'auto_click') {
        rec.fullAutoActive = !rec.fullAutoActive;
        if (rec.fullAutoActive) {
          const mode = ev.mode === 'semi' ? 'semi' : 'full';
          const alreadyHasAuto = rec.steps.length > 0 && rec.steps[rec.steps.length - 1].step.code === 'auto';
          if (!alreadyHasAuto) {
            recordMacroStep(
              rec,
              { code: 'auto', mode, reloadAfterAttack: false, delayAfterMs: 400, timeoutMs: 600000 },
              mode === 'semi' ? 'Semi Auto' : 'Full Auto'
            );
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
        // Ignore auto-casted skills while Full Auto is active
        if (rec.fullAutoActive) return;

        const charFromNet = postObj && postObj.ability_character_num !== undefined ? Number(postObj.ability_character_num) + 1 : 0;
        const aimFromNet = postObj && postObj.ability_aim_num !== undefined && postObj.ability_aim_num !== '' ? Number(postObj.ability_aim_num) + 1 : 0;
        const abilId = postObj && postObj.ability_id ? String(postObj.ability_id) : '';
        const hintFresh = rec.lastHint.kind === 'skill' && Date.now() - rec.lastHint.ts < 6000;

        const commitSkill = (cNum: number, sNum: number, abilName?: string) => {
          if (!rec.active) return;
          const safeC = cNum >= 1 && cNum <= 4 ? cNum : 1;
          const safeS = sNum >= 1 && sNum <= 4 ? sNum : 1;
          const stepObj: Record<string, any> = {
            code: 'skill',
            character: safeC,
            skill: safeS,
            ensureCast: true,
            waitForNetwork: 'ability_result.json',
          };
          if (aimFromNet >= 1 && aimFromNet <= 4) {
            stepObj.targetCharacter = aimFromNet;
          }
          const lbl = `Skill C${safeC}S${safeS}` + (aimFromNet >= 1 && aimFromNet <= 4 ? ` -> C${aimFromNet}` : '') + (abilName ? ` (${abilName})` : '');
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
        if (rec.fullAutoActive) return;
        const hintAge = Date.now() - rec.lastHint.ts;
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
        if (rec.fullAutoActive) return;
        const turnNow = rec.currentTurn;
        recordMacroStep(rec, { code: 'attack', waitForNetwork: 'normal_attack_result.json' }, 'Attack', turnNow);
        rec.currentTurn = turnNow + 1;
        broadcastRecorderUpdate(rec.accountId);
        return;
      }

      if (reqUrl.includes('temporary_item_result.json')) {
        const itemId = String(postObj?.item_id || '');
        const pType = itemId === '2' ? 'blue' : (itemId === '3' ? 'elixir' : 'green');
        const label = pType === 'blue' ? 'Blue Potion' : (pType === 'elixir' ? 'Full Elixir' : 'Green Potion');
        recordMacroStep(rec, { code: 'heal', potionType: pType }, `Heal (${label})`);
      }
    }
  };

  rec.listenerRef = onCdpEvent;
  session.eventListeners.add(onCdpEvent);
  broadcastRecorderUpdate(accountId);
  return { ok: true, recorder: getRecorderSnapshot(accountId) };
}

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

    const next: EditableSettings = {
      SPEED_PROFILE: speedProfile,
      EXECUTION_MODE: executionMode,
      ANIMATION_SPEEDUP_ENABLED: Boolean(body.ANIMATION_SPEEDUP_ENABLED ?? current.ANIMATION_SPEEDUP_ENABLED),
      ANIMATION_SPEEDUP_SCALE: Number(scale.toFixed(2)),
      TICKER_FPS: fps,
      ANIMATION_UNLOCK_LOCKS: Boolean(body.ANIMATION_UNLOCK_LOCKS ?? current.ANIMATION_UNLOCK_LOCKS),
      AUTO_MUTE_GAME: Boolean(body.AUTO_MUTE_GAME ?? current.AUTO_MUTE_GAME),
    };

    saveSettingsForAccount(account.id, next);
    appendLog(
      account.id,
      'system',
      `[Dashboard] [${account.id}] Pengaturan disimpan: speed=${next.SPEED_PROFILE}, mode=${next.EXECUTION_MODE}, speedup=${next.ANIMATION_SPEEDUP_ENABLED ? `ON (${next.ANIMATION_SPEEDUP_SCALE}x, ${next.TICKER_FPS}fps)` : 'OFF (Normal)'}, hematCPU=${next.AUTO_MUTE_GAME ? 'ON' : 'OFF'}`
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
