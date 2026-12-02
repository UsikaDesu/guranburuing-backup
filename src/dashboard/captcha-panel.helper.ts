// src/dashboard/captcha-panel.helper.ts
// Peta file:
// - isCaptchaInspectableTargetUrl: filter URL target CDP agar halaman login pihak ketiga atau kosong tidak memicu CAPTCHA
// - isCaptchaDetectedLogLine & isCaptchaResolvedLogLine: pencocokan log kemunculan & penyelesaian CAPTCHA Sentinel
// - collectUniqueCaptchaEventTimestamps: penggabungan captchaEvents dengan log JSONL tanpa duplikasi 60 detik
// - CAPTCHA_INSPECT_EXPRESSION: skrip DOM Chrome untuk membaca status, gambar, tile, dan posisi modal CAPTCHA
// - buildCaptchaSubmitExpression: pembentuk skrip pengisian dan pengiriman jawaban CAPTCHA dari Dashboard

// Bagian ini menyaring URL target Chrome agar hanya halaman GBF atau sec_challenge yang diperiksa CAPTCHA-nya.
export function isCaptchaInspectableTargetUrl(url: string): boolean {
  const cleanUrl = String(url || '').trim();
  if (!cleanUrl || cleanUrl === 'about:blank' || cleanUrl.startsWith('chrome://') || cleanUrl.startsWith('devtools://')) {
    return false;
  }
  if (cleanUrl.includes('sec_challenge')) {
    return true;
  }
  if (cleanUrl.includes('mobage.jp') || cleanUrl.includes('mbga.jp') || cleanUrl.includes('dmm.com')) {
    return false;
  }
  return true;
}

// Bagian ini mencocokkan log penyelesaian dan kemunculan CAPTCHA dari Sentinel Watchdog maupun diagnostik.
export function isCaptchaResolvedLogLine(text: string): boolean {
  return /CAPTCHA\s+(is\s+no\s+longer\s+present|resolved|solved|verified|cleared)/i.test(String(text || ''));
}

export function isCaptchaDetectedLogLine(text: string): boolean {
  const line = String(text || '');
  if (!line || /Stop on CAPTCHA:/i.test(line) || isCaptchaResolvedLogLine(line)) {
    return false;
  }
  return (
    /GBF\s+CAPTCHA\s*\/\s*VERIFICATION\s+CHALLENGE\s+DETECTED/i.test(line) ||
    /Verification\s+Challenge\s*\/\s*CAPTCHA\s+detected/i.test(line) ||
    /CAPTCHA\s+(detected|terdeteksi)/i.test(line) ||
    /Access\s+Verification\s+challenge\s+encountered/i.test(line) ||
    /AUTOMATION\s+PAUSED:\s*GBF\s+CAPTCHA/i.test(line) ||
    /Waiting\s+for\s+operator\s+to\s+solve\s+CAPTCHA/i.test(line) ||
    /Capturing\s+CAPTCHA\s+artifacts/i.test(line) ||
    /SENTINEL_(HALT|LOCKED)/i.test(line) ||
    /Sentinel.*(HALT|FROZEN|verification\s+challenge)/i.test(line)
  );
}

// Bagian ini menyaring timestamp captchaEvents agar tidak ganda dengan catatan status=CAPTCHA pada log JSONL.
export function collectUniqueCaptchaEventTimestamps(
  jsonlCaptchaTimestamps: number[],
  statEventTimestamps: number[],
  dedupeWindowMs = 60_000
): number[] {
  const seen = jsonlCaptchaTimestamps.filter(ts => Number.isFinite(ts) && ts > 0);
  const uniqueExtras: number[] = [];
  for (const ts of statEventTimestamps) {
    if (!Number.isFinite(ts) || ts <= 0) continue;
    const isDuplicate = seen.some(prev => Math.abs(ts - prev) < dedupeWindowMs);
    if (!isDuplicate) {
      seen.push(ts);
      uniqueExtras.push(ts);
    }
  }
  return uniqueExtras;
}

// Bagian ini membaca visibilitas, gambar base64, kotak tile, dan koordinat modal CAPTCHA pada DOM halaman GBF.
export const CAPTCHA_INSPECT_EXPRESSION = `(() => {
  const isVisible = (el) => {
    if (!el) return false;
    const style = window.getComputedStyle(el);
    if (!style || style.display === 'none' || style.visibility === 'hidden' || parseFloat(style.opacity || '1') <= 0.05) return false;
    const rect = el.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0;
  };
  const containerSel = '#cnt-verification, .cnt-verification, .prt-verification, .pop-usual.verification, #c-a-i-frm-group, .prt-c-a-i-input, .prt-c-a-i-image, .cnt-captcha, .pop-captcha';
  const imgSel = 'img.img-verification, img[src*="c/i?"], img[src*="/c/i?"], img.image[src*="c/i?"], .prt-popup-body img.img-verification, .prt-popup-body img[src*="c/i"], .prt-c-a-i-image img, #c-a-i-frm-group img, li.c-a-i-image img, #cnt-verification img, .cnt-verification img, .pop-usual.verification img, .cnt-captcha img, .pop-captcha img';
  const containers = Array.from(document.querySelectorAll(containerSel)).filter(isVisible);
  const textMatchModals = Array.from(document.querySelectorAll('.pop-usual, #pop, .prt-popup-body')).filter(el => {
    if (!isVisible(el)) return false;
    const txt = (el.innerText || el.textContent || '').toLowerCase();
    return (
      txt.includes('access verification') ||
      txt.includes('verify access') ||
      txt.includes('verification challenge') ||
      txt.includes('enter the verification below') ||
      txt.includes('画像認証') ||
      txt.includes('アクセス認証') ||
      txt.includes('セキュリティ認証') ||
      txt.includes('不正アクセス防止') ||
      txt.includes('歪んでいる文字') ||
      txt.includes('表示されている画像')
    );
  });
  const allContainers = containers.length > 0 ? containers : textMatchModals;
  const images = Array.from(document.querySelectorAll(imgSel)).filter(img => isVisible(img) && img.complete && img.naturalWidth > 24 && img.naturalHeight > 16);
  if (allContainers.length === 0 && images.length === 0) return { active: false };

  const tiles = Array.from(document.querySelectorAll('li.c-a-i-image, .lis-c-a-i-image > li')).filter(isVisible);
  const input = Array.from(document.querySelectorAll('textarea.frm-message, input.frm-message, .prt-c-a-i-input textarea, .prt-c-a-i-input input, #c-a-i-frm-group textarea, #c-a-i-frm-group input, .pop-usual.verification textarea, .pop-usual.verification input[type="text"], .pop-usual textarea, .prt-popup-body textarea, .prt-popup-body input[type="text"]')).find(isVisible);
  const main = images.find(img => !img.closest('li.c-a-i-image, .lis-c-a-i-image')) || null;

  let dataUrl = '';
  let rect = null;
  const target = main || (tiles.length > 0 ? (tiles[0].closest('.prt-c-a-i-image, .lis-c-a-i-image, ul') || tiles[0]) : allContainers[0]);
  if (main) {
    try {
      const canvas = document.createElement('canvas');
      canvas.width = main.naturalWidth;
      canvas.height = main.naturalHeight;
      const ctx = canvas.getContext('2d');
      if (ctx) {
        ctx.drawImage(main, 0, 0);
        dataUrl = canvas.toDataURL('image/png');
      }
    } catch (e) {
      dataUrl = '';
    }
  }
  if (target) {
    const r = target.getBoundingClientRect();
    const scrollX = Number(window.scrollX || 0);
    const scrollY = Number(window.scrollY || 0);
    rect = {
      x: Math.max(0, Math.round(r.left + scrollX)),
      y: Math.max(0, Math.round(r.top + scrollY)),
      width: Math.max(1, Math.round(r.width)),
      height: Math.max(1, Math.round(r.height))
    };
  }
  return {
    active: true,
    kind: tiles.length > 0 && !input ? 'tiles' : 'text',
    tileCount: tiles.length,
    hasInput: Boolean(input),
    dataUrl,
    rect
  };
})()`;

// Bagian ini menyusun skrip pengisian teks atau klik kotak tile dan tombol kirim CAPTCHA pada halaman GBF.
export function buildCaptchaSubmitExpression(code: string): string {
  return `(() => {
    const val = ${JSON.stringify(code)};
    const $ = window.$ || window.Zepto;
    const isVisible = (el) => {
      if (!el) return false;
      const style = window.getComputedStyle(el);
      if (!style || style.display === 'none' || style.visibility === 'hidden') return false;
      const rect = el.getBoundingClientRect();
      return rect.width > 0 && rect.height > 0;
    };
    const tap = (el) => {
      if ($) { $(el).trigger('touchstart'); $(el).trigger('touchend'); $(el).trigger('tap'); }
      if (typeof MouseEvent === 'function') {
        el.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true }));
        el.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, cancelable: true }));
        el.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
      }
      if (typeof el.click === 'function') el.click();
    };

    const tiles = Array.from(document.querySelectorAll('li.c-a-i-image, .lis-c-a-i-image > li')).filter(isVisible);
    const input = Array.from(document.querySelectorAll('textarea.frm-message, input.frm-message, .prt-c-a-i-input textarea, .prt-c-a-i-input input, #c-a-i-frm-group textarea, #c-a-i-frm-group input, .pop-usual.verification textarea, .pop-usual.verification input[type="text"], .pop-usual textarea, .prt-popup-body textarea, .prt-popup-body input[type="text"]')).find(isVisible);

    if (!input && tiles.length > 0) {
      const indices = val.split(/[\\s,#-]+/).map(s => parseInt(s, 10)).filter(n => !isNaN(n) && n > 0);
      if (indices.length === 0) return { ok: false, reason: 'Masukkan nomor kotak gambar, contoh: 1 4 7' };
      for (const idx of indices) {
        const tile = tiles[idx - 1];
        if (tile) tap(tile.querySelector('img') || tile);
      }
    } else if (input) {
      if (typeof input.focus === 'function') input.focus();
      const proto = input.tagName === 'TEXTAREA' && typeof HTMLTextAreaElement !== 'undefined'
        ? HTMLTextAreaElement.prototype
        : (typeof HTMLInputElement !== 'undefined' ? HTMLInputElement.prototype : null);
      const setter = proto ? Object.getOwnPropertyDescriptor(proto, 'value') : null;
      if (setter && setter.set) setter.set.call(input, val); else input.value = val;
      if ($) { $(input).val(val); $(input).trigger('input'); $(input).trigger('change'); $(input).trigger('keyup'); }
      input.dispatchEvent(new Event('input', { bubbles: true }));
      input.dispatchEvent(new Event('change', { bubbles: true }));
      if (typeof KeyboardEvent === 'function') {
        input.dispatchEvent(new KeyboardEvent('keyup', { bubbles: true, key: 'Enter' }));
      }
    } else {
      return { ok: false, reason: 'Kolom jawaban CAPTCHA tidak ditemukan di halaman.' };
    }

    const scope = (input || tiles[0]).closest('.pop-usual, #pop, .prt-popup-body, .cnt-verification, #cnt-verification, form, .prt-c-a-i-input, #c-a-i-frm-group') || document.body;
    const candidates = Array.from(scope.querySelectorAll('div, button, a, span, input[type="button"], input[type="submit"]')).filter(isVisible);
    let btn = candidates.find(el => /^(send|送信)$/i.test((el.innerText || el.textContent || el.value || '').trim()));
    if (!btn) {
      const sels = ['.btn-talk-message', '.btn-send', '.btn-post', '.btn-verify', '.btn-submit', '.btn-usual-ok'];
      for (const sel of sels) {
        const el = scope.querySelector(sel);
        if (isVisible(el)) { btn = el; break; }
      }
    }
    if (!btn) btn = candidates.find(el => /^(ok|verify|決定|認証)$/i.test((el.innerText || el.textContent || el.value || '').trim()));
    if (!btn) return { ok: false, reason: 'Tombol kirim CAPTCHA tidak ditemukan.' };
    tap(btn);
    return { ok: true };
  })()`;
}
