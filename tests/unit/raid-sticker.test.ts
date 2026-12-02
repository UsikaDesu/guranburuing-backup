import { describe, expect, it } from 'bun:test';
import fs from 'fs';
import os from 'os';
import path from 'path';
import {
  DEFAULT_RAID_STICKER_SLOT,
  resolveRaidStickerConfig,
  selectRaidStickerCandidate,
} from '../../src/engines/universal/raid-sticker.service.js';
import {
  parseStampListPayload,
  sanitizeStickerImageName,
  RaidStickerCatalogService,
} from '../../src/engines/universal/raid-sticker-catalog.service.js';
import { WorkflowTemplateSchema } from '../../src/templates/template-schema.js';

describe('Raid Sticker Auto-Claim (+Blue Potion) Service', () => {
  it('enables auto sticker by default on multi-raid and skips solo or tap_ready OTK bursts unless opted in', () => {
    expect(resolveRaidStickerConfig({})).toEqual({
      enabled: true,
      slot: DEFAULT_RAID_STICKER_SLOT,
      stickerId: '',
    });

    expect(
      resolveRaidStickerConfig({
        isSoloQuest: true,
        envAutoSticker: true,
        envStickerSlot: 4,
      }).enabled
    ).toBe(false);

    expect(
      resolveRaidStickerConfig({
        isTapReadyStart: true,
        envAutoSticker: true,
      }).enabled
    ).toBe(false);

    expect(
      resolveRaidStickerConfig({
        isTapReadyStart: true,
        templateAutoSticker: true,
        templateStickerSlot: 5,
        templateStickerId: '102',
      })
    ).toEqual({
      enabled: true,
      slot: 5,
      stickerId: '102',
    });
  });

  it('prefers explicit custom sticker ID or filename and falls back cleanly to clamped slot', () => {
    const candidates = [
      { index: 0, stampId: '1', imgSrc: 'https://prd-game-a1-granbluefantasy.akamaized.net/assets/img/sp/assets/stamp/full/stamp1.png', label: 'Sticker 1' },
      { index: 1, stampId: '102', imgSrc: 'https://prd-game-a1-granbluefantasy.akamaized.net/assets/img/sp/assets/stamp/full/stamp102.png', label: 'Nice!' },
      { index: 2, stampId: '205', imgSrc: 'https://prd-game-a1-granbluefantasy.akamaized.net/assets/img/sp/assets/stamp/full/stamp205.png', label: 'Thanks!' },
    ];

    // Match by stamp ID
    expect(selectRaidStickerCandidate(candidates, { stickerId: '102', slot: 1 })).toEqual({
      index: 1,
      slot: 2,
      stampId: '102',
      imgSrc: candidates[1].imgSrc,
    });

    // Match by stamp filename variant
    expect(selectRaidStickerCandidate(candidates, { stickerId: 'stamp205.png', slot: 1 })?.slot).toBe(3);

    // Match live GBF multi-raid stamp chatid attribute values (e.g., 9, 44, 410 from .pop-ready-stamp)
    const liveCandidates = [
      { index: 0, stampId: '9', imgSrc: 'https://prd-game-a-granbluefantasy.akamaized.net/assets_en/img/sp/assets/stamp/full/stamp9.png', label: '' },
      { index: 1, stampId: '44', imgSrc: 'https://prd-game-a-granbluefantasy.akamaized.net/assets_en/img/sp/assets/stamp/full/stamp44.png', label: '' },
      { index: 2, stampId: '410', imgSrc: 'https://prd-game-a-granbluefantasy.akamaized.net/assets_en/img/sp/assets/stamp/full/stamp410.png', label: '' },
    ];
    expect(selectRaidStickerCandidate(liveCandidates, { stickerId: '410', slot: 1 })).toEqual({
      index: 2,
      slot: 3,
      stampId: '410',
      imgSrc: liveCandidates[2].imgSrc,
    });
    expect(selectRaidStickerCandidate(liveCandidates, { stickerId: 'stamp410', slot: 1 })?.stampId).toBe('410');
    expect(selectRaidStickerCandidate(liveCandidates, { stickerId: '', slot: 1 })?.stampId).toBe('9');

    // Fallback to clamped 1-based slot
    expect(selectRaidStickerCandidate(candidates, { stickerId: '', slot: 2 })?.stampId).toBe('102');
    expect(selectRaidStickerCandidate(candidates, { stickerId: '', slot: 99 })?.slot).toBe(3);
    expect(selectRaidStickerCandidate([], { slot: 1 })).toBeNull();
  });

  it('validates autoRaidSticker, raidStickerSlot, and raidStickerId in WorkflowTemplateSchema', () => {
    const valid = WorkflowTemplateSchema.safeParse({
      name: 'Test Raid Sticker Template',
      questUrl: 'https://game.granbluefantasy.jp/#quest/supporter/305411/1',
      autoRaidSticker: true,
      raidStickerSlot: 3,
      raidStickerId: '102',
      steps: [{ code: 'attack' }, { code: 'confirm_result' }],
    });
    expect(valid.success).toBe(true);

    const badSlot = WorkflowTemplateSchema.safeParse({
      name: 'Invalid Sticker Slot',
      questUrl: 'https://game.granbluefantasy.jp/#quest/supporter/305411/1',
      raidStickerSlot: 0,
      steps: [{ code: 'attack' }],
    });
    expect(badSlot.success).toBe(false);
  });

  it('extracts stamp_list payloads, handles non-matching chat_id/image like 14->stamp17, and serves local cache offline', async () => {
    const payload = {
      stamp_page_mode: '2',
      stamp: {
        '410': { chat_id: '410', category: 9999, priority: 8, text: null, image: 'stamp410', stamp_voice: null },
        '14': { chat_id: '14', category: 9999, priority: 5, text: null, image: 'stamp17', stamp_voice: ['3050000000_stamp003'] },
        '9': { chat_id: '9', category: 9999, priority: 1, text: null, image: 'stamp9', stamp_voice: ['3990219000_stamp012'] },
      },
    };

    expect(sanitizeStickerImageName('stamp410.png')).toBe('stamp410');
    expect(sanitizeStickerImageName('../secret')).toBeNull();

    const parsed = parseStampListPayload(payload);
    expect(parsed.length).toBe(3);
    expect(parsed.find(e => e.chatId === '14')?.image).toBe('stamp17');
    expect(parsed.find(e => e.chatId === '14')?.hasVoice).toBe(true);
    expect(parsed.find(e => e.chatId === '410')?.hasVoice).toBe(false);

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gbf-sticker-cat-'));
    const catalogPath = path.join(tmpDir, 'sticker-catalog.json');
    const iconDir = path.join(tmpDir, 'sticker-icons');

    try {
      const merged = RaidStickerCatalogService.mergeStampList(payload, catalogPath);
      expect(merged.added).toBe(3);
      expect(merged.total).toBe(3);

      const byPriority = RaidStickerCatalogService.listStickers({ sort: 'priority' }, catalogPath);
      expect(byPriority.entries.map(e => e.chatId)).toEqual(['9', '14', '410']);

      const byId = RaidStickerCatalogService.listStickers({ sort: 'id' }, catalogPath);
      expect(byId.entries.map(e => e.chatId)).toEqual(['9', '14', '410']);

      const searched = RaidStickerCatalogService.listStickers({ search: 'stamp17' }, catalogPath);
      expect(searched.entries.map(e => e.chatId)).toEqual(['14']);

      fs.mkdirSync(iconDir, { recursive: true });
      const pngPath = path.join(iconDir, 'stamp17.png');
      fs.writeFileSync(pngPath, Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));

      // Resolving chatId '14' must look up image 'stamp17' from catalog without touching network
      const hit = await RaidStickerCatalogService.ensureStickerImageCached('14', iconDir, catalogPath);
      expect(hit?.filePath).toBe(pngPath);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
