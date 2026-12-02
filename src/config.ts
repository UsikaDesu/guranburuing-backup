// src/config.ts
import dotenv from 'dotenv';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { z } from 'zod';

export interface HardwareProfile {
  tier: '1c-1gb' | '2c-1gb' | '2c-2gb+' | 'local';
  totalRamMb: number;
  cpuCores: number;
  v8MaxOldSpaceMb: number;
  diskCacheBytes: number;
  cpuQuotaPct: number;
  recommendedSwapMb: number;
}

/**
 * Resolves hardware-aware Chromium & Bun resource limits for low-resource VPS tiers
 * (1 vCPU / 1 GB RAM, 2 vCPU / 1 GB RAM, 2+ vCPU / 2+ GB RAM, and Local Dev).
 */
export function resolveHardwareProfile(
  totalRamMb = Number(process.env.SIMULATED_VPS_RAM_MB) || Math.round(os.totalmem() / (1024 * 1024)),
  cpuCores = Number(process.env.SIMULATED_VPS_CORES) || Math.max(1, os.cpus()?.length || 1),
  isProd = false
): HardwareProfile {
  const isLowRamVps = totalRamMb < 1800;
  const tier: HardwareProfile['tier'] = isLowRamVps
    ? (cpuCores <= 1 ? '1c-1gb' : '2c-1gb')
    : (isProd ? '2c-2gb+' : 'local');

  const v8MaxOldSpaceMb = isLowRamVps
    ? 384
    : (isProd ? 1024 : 2048);

  const diskCacheBytes = isLowRamVps
    ? 104857600 // 100 MB on 1 GB RAM VPS
    : (isProd ? 536870912 : 104857600); // 512 MB on 2 GB+ prod VPS, 100 MB local

  const cpuQuotaPct = cpuCores <= 1 ? 38 : (cpuCores === 2 ? 65 : 85);
  const recommendedSwapMb = isLowRamVps ? 2048 : 1024;

  return {
    tier,
    totalRamMb,
    cpuCores,
    v8MaxOldSpaceMb,
    diskCacheBytes,
    cpuQuotaPct,
    recommendedSwapMb,
  };
}

// Detect initial environment before cascading secondary .env files
const rawEnv = (process.env.APP_ENV || process.env.NODE_ENV || '').toLowerCase();
const isExplicitProd = rawEnv === 'production' || rawEnv === 'prod';
const isExplicitLocal = rawEnv === 'local' || rawEnv === 'development' || rawEnv === 'dev';
const isLinuxServer = process.platform === 'linux' && !process.env.DISPLAY;
const initialAppEnv: 'production' | 'local' | 'test' = process.env.NODE_ENV === 'test'
  ? 'test'
  : (isExplicitProd || (!isExplicitLocal && isLinuxServer) ? 'production' : 'local');

// 1. Load primary .env
dotenv.config();

// 2. Cascade load .env.local or .env.production if present
const envFile = initialAppEnv === 'production' ? '.env.production' : '.env.local';
const envPath = path.resolve(process.cwd(), envFile);
if (fs.existsSync(envPath)) {
  dotenv.config({ path: envPath, override: true });
}

const isProdEnv = (process.env.APP_ENV || initialAppEnv) === 'production';
const detectedHardware = resolveHardwareProfile(undefined, undefined, isProdEnv);

const ConfigSchema = z.object({
  APP_ENV: z.enum(['local', 'production', 'test']).default(initialAppEnv),
  PORT: z.coerce.number().default(3000),
  HOST: z.string().default('0.0.0.0'),
  AUTH_TOKEN: z.string().min(16, 'AUTH_TOKEN must be at least 16 characters for security.').default('change_me_to_at_least_16_chars_super_secret'),
  CDP_PORT: z.coerce.number().default(9222),
  TELEGRAM_BOT_TOKEN: z.preprocess((val) => (val === '' ? undefined : val), z.string().optional()),
  TELEGRAM_CHAT_ID: z.preprocess((val) => (val === '' ? undefined : val), z.string().optional()),
  WHATSAPP_ACCESS_TOKEN: z.preprocess((val) => (val === '' ? undefined : val), z.string().optional()),
  WHATSAPP_PHONE_NUMBER_ID: z.preprocess((val) => (val === '' ? undefined : val), z.string().optional()),
  WHATSAPP_RECIPIENT_PHONE: z.preprocess((val) => (val === '' ? undefined : val), z.string().optional()),
  WHATSAPP_API_VERSION: z.preprocess((val) => (val === '' ? undefined : val), z.string().optional()).default('v21.0'),
  WHATSAPP_TEMPLATE_NAME: z.preprocess((val) => (val === '' ? undefined : val), z.string().optional()),
  WHATSAPP_TEMPLATE_LANG: z.preprocess((val) => (val === '' ? undefined : val), z.string().optional()).default('en_US'),
  WHATSAPP_URGENT_ONLY: z.preprocess((val) => (val === undefined || val === '') ? true : (val === 'true' || val === true || val === '1'), z.boolean()).default(true),
  CALLMEBOT_PHONE: z.preprocess((val) => (val === '' ? undefined : val), z.string().optional()),
  CALLMEBOT_APIKEY: z.preprocess((val) => (val === '' ? undefined : val), z.string().optional()),
  DISCORD_WEBHOOK_URL: z.preprocess((val) => (val === '' ? undefined : val), z.string().url().optional()),
  DISCORD_BOT_TOKEN: z.preprocess((val) => (val === '' ? undefined : val), z.string().optional()),
  DISCORD_USER_ID: z.preprocess((val) => (val === '' ? undefined : val), z.string().optional()),
  DISCORD_CLIENT_ID: z.preprocess((val) => (val === '' ? undefined : val), z.string().optional()).default('1554396837127921714'),
  DISCORD_PRESENCE_ENABLED: z.preprocess((val) => val === undefined ? true : (val === 'true' || val === true || val === '1'), z.boolean()).default(true),
  DISCORD_PRESENCE_MODE: z.preprocess((val) => (val === '' ? undefined : val), z.enum(['gbf', 'work', 'trade']).default('gbf')),
  DISCORD_PRESENCE_PROJECT: z.preprocess((val) => (val === '' ? undefined : val), z.string().default('Every Hero')),
  DRY_STREAK_MODE: z.enum(['blue_chest', 'min_honor', 'all_battles']).default('blue_chest'),
  HEADLESS: z.preprocess((val) => {
    if (val === undefined) return isProdEnv;
    return val === 'true' || val === true || val === '1';
  }, z.boolean()).default(isProdEnv),
  SPEED_PROFILE: z.enum(['stealth', 'fast', 'turbo']).default(isProdEnv ? 'turbo' : 'fast'),
  COMBAT_AUTO_REFRESH: z.preprocess((val) => val === undefined ? true : (val === 'true' || val === true || val === '1'), z.boolean()).default(true),
  AUTO_LAUNCH_CHROME: z.preprocess((val) => val === undefined ? true : (val === 'true' || val === true || val === '1'), z.boolean()).default(true),
  EXECUTION_MODE: z.enum(['dom', 'hybrid']).default(isProdEnv ? 'dom' : 'hybrid'),
  TICKER_FPS: z.coerce.number().default(60),
  HEADLESS_RAF_FPS: z.coerce.number().int().min(0).max(120).default(isProdEnv ? 15 : 60),
  AUTO_MUTE_GAME: z.preprocess((val) => val === undefined ? isProdEnv : (val === 'true' || val === true || val === '1'), z.boolean()).default(isProdEnv),
  VIEWPORT_WIDTH: z.coerce.number().default(isProdEnv ? 360 : 480),
  VIEWPORT_HEIGHT: z.coerce.number().default(isProdEnv ? 720 : 960),
  V8_MAX_OLD_SPACE: z.coerce.number().default(detectedHardware.v8MaxOldSpaceMb),
  DISK_CACHE_SIZE: z.coerce.number().default(detectedHardware.diskCacheBytes),
  USE_RUST_CDP_ENGINE: z.preprocess((val) => val === undefined ? true : (val === 'true' || val === true || val === '1'), z.boolean()).default(true),
  DISABLE_ANIMATION_SPEEDUP: z.preprocess((val) => val === undefined ? false : (val === 'true' || val === true || val === '1'), z.boolean()).default(false),
  ANIMATION_SPEEDUP_ENABLED: z.preprocess((val) => {
    if (val === undefined || val === '') return undefined;
    return val === 'true' || val === true || val === '1';
  }, z.boolean().optional()),
  ANIMATION_SPEEDUP_SCALE: z.coerce.number().min(0.1).max(3.0).default(1.0),
  ANIMATION_UNLOCK_LOCKS: z.preprocess((val) => val === undefined ? false : (val === 'true' || val === true || val === '1'), z.boolean()).default(false),
  AUTO_RAID_STICKER: z.preprocess((val) => val === undefined ? true : (val === 'true' || val === true || val === '1'), z.boolean()).default(true),
  RAID_STICKER_SLOT: z.coerce.number().int().min(1).max(30).default(1),
  RAID_STICKER_ID: z.preprocess((val) => (val === undefined || val === null ? '' : String(val).trim()), z.string().default('')),
});

export type BaseAppConfig = z.infer<typeof ConfigSchema>;

export interface AppConfig extends BaseAppConfig {
  isProduction: boolean;
  isLocal: boolean;
  isTest: boolean;
}

const rawParsed = ConfigSchema.parse({
  APP_ENV: process.env.APP_ENV,
  PORT: process.env.PORT,
  HOST: process.env.HOST,
  AUTH_TOKEN: process.env.AUTH_TOKEN,
  CDP_PORT: process.env.CDP_PORT,
  TELEGRAM_BOT_TOKEN: process.env.TELEGRAM_BOT_TOKEN,
  TELEGRAM_CHAT_ID: process.env.TELEGRAM_CHAT_ID,
  WHATSAPP_ACCESS_TOKEN: process.env.WHATSAPP_ACCESS_TOKEN,
  WHATSAPP_PHONE_NUMBER_ID: process.env.WHATSAPP_PHONE_NUMBER_ID,
  WHATSAPP_RECIPIENT_PHONE: process.env.WHATSAPP_RECIPIENT_PHONE,
  WHATSAPP_API_VERSION: process.env.WHATSAPP_API_VERSION,
  WHATSAPP_TEMPLATE_NAME: process.env.WHATSAPP_TEMPLATE_NAME,
  WHATSAPP_TEMPLATE_LANG: process.env.WHATSAPP_TEMPLATE_LANG,
  WHATSAPP_URGENT_ONLY: process.env.WHATSAPP_URGENT_ONLY,
  CALLMEBOT_PHONE: process.env.CALLMEBOT_PHONE,
  CALLMEBOT_APIKEY: process.env.CALLMEBOT_APIKEY,
  DISCORD_WEBHOOK_URL: process.env.DISCORD_WEBHOOK_URL,
  DISCORD_BOT_TOKEN: process.env.DISCORD_BOT_TOKEN,
  DISCORD_USER_ID: process.env.DISCORD_USER_ID,
  DISCORD_CLIENT_ID: process.env.DISCORD_CLIENT_ID,
  DISCORD_PRESENCE_ENABLED: process.env.DISCORD_PRESENCE_ENABLED,
  DISCORD_PRESENCE_MODE: process.env.DISCORD_PRESENCE_MODE,
  DISCORD_PRESENCE_PROJECT: process.env.DISCORD_PRESENCE_PROJECT,
  DRY_STREAK_MODE: process.env.DRY_STREAK_MODE,
  HEADLESS: process.env.HEADLESS,
  SPEED_PROFILE: process.env.SPEED_PROFILE,
  COMBAT_AUTO_REFRESH: process.env.COMBAT_AUTO_REFRESH,
  AUTO_LAUNCH_CHROME: process.env.AUTO_LAUNCH_CHROME,
  EXECUTION_MODE: process.env.EXECUTION_MODE,
  TICKER_FPS: process.env.TICKER_FPS,
  HEADLESS_RAF_FPS: process.env.HEADLESS_RAF_FPS,
  AUTO_MUTE_GAME: process.env.AUTO_MUTE_GAME,
  VIEWPORT_WIDTH: process.env.VIEWPORT_WIDTH,
  VIEWPORT_HEIGHT: process.env.VIEWPORT_HEIGHT,
  V8_MAX_OLD_SPACE: process.env.V8_MAX_OLD_SPACE,
  DISK_CACHE_SIZE: process.env.DISK_CACHE_SIZE,
  USE_RUST_CDP_ENGINE: process.env.USE_RUST_CDP_ENGINE,
  DISABLE_ANIMATION_SPEEDUP: process.env.DISABLE_ANIMATION_SPEEDUP,
  ANIMATION_SPEEDUP_ENABLED: process.env.ANIMATION_SPEEDUP_ENABLED,
  ANIMATION_SPEEDUP_SCALE: process.env.ANIMATION_SPEEDUP_SCALE,
  ANIMATION_UNLOCK_LOCKS: process.env.ANIMATION_UNLOCK_LOCKS,
  AUTO_RAID_STICKER: process.env.AUTO_RAID_STICKER,
  RAID_STICKER_SLOT: process.env.RAID_STICKER_SLOT,
  RAID_STICKER_ID: process.env.RAID_STICKER_ID,
});

export interface AnimationSpeedupSettings {
  enabled: boolean;
  tickScale: number;
  tickerFps: number;
  unlockLocks: boolean;
}

export function getAnimationSpeedupSettings(): AnimationSpeedupSettings {
  const enabled =
    config.ANIMATION_SPEEDUP_ENABLED !== undefined
      ? config.ANIMATION_SPEEDUP_ENABLED
      : !config.DISABLE_ANIMATION_SPEEDUP;
  return {
    enabled,
    tickScale: config.ANIMATION_SPEEDUP_SCALE,
    tickerFps: config.TICKER_FPS,
    unlockLocks: enabled && config.ANIMATION_UNLOCK_LOCKS,
  };
}

export const config: AppConfig = {
  ...rawParsed,
  get isProduction(): boolean {
    return this.APP_ENV === 'production';
  },
  get isLocal(): boolean {
    return this.APP_ENV === 'local';
  },
  get isTest(): boolean {
    return this.APP_ENV === 'test';
  },
};
