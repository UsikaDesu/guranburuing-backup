# Peta Modul & Aturan Proteksi Kode Terkunci

Dokumen ini menjadi referensi detail pendamping `AGENTS.md` untuk menjaga stabilitas bot `gbf-remote-controller` ketika melakukan perbaikan atau penambahan fitur.

## Peta Modul Utama

1. **Orchestrator Alur Kerja**
   - `src/engines/universal-workflow.engine.ts`: loop run utama, reset state per-run, inisialisasi sub-service, checkpoint resume, dan dispatcher step.
   - `src/engines/universal/types.ts`: kontrak tipe state bersama (`UniversalWorkflowState`, `UniversalContext`) dan analisis kondisi layar.

2. **Eksekusi & Resolusi Combat**
   - `src/engines/universal/combat-execution.service.ts`: eksekusi aksi manual (`skill`, `summon`, `quick_call`, `attack`, `tap_ready`, `heal`, `reload`) serta logika Smart Full Auto dan prioritas skill taktis.
   - `src/engines/universal/combat-resolution.service.ts`: deteksi battle selesai dari payload server (`inspectBattlePayloadOutcome`, `applyServerPayloadOutcome`), keamanan multi-wave, lock animasi UI, `handleConfirmResult()`, dan deteksi rare drop di DOM.
   - `src/engines/universal/telemetry.service.ts`: listener respon HTTP combat (`start.json`, `summon_result.json`, `ability_result.json`, `normal_attack_result.json`, result/reward) serta pencatatan log.

3. **Spesialis Taktis & Proteksi Mekanik `[Fixed]`**
   - `src/engines/universal/boss-intel.service.ts`: pembelajaran pola trigger HP boss, diamond charge attack, dedup respon ganda, dan persistensi profil.
   - `src/engines/universal/tactical-skill.service.ts`: aturan pembacaan kesiapan skill Smart Full Auto, biaya charge bar, Ulfhedinn C1-terakhir, Battleheart Lvl 5, dan Rat Shine Hype Lvl 4.
   - `src/engines/universal/triple-zero.service.ts`: tracking stack White Wing / Black Wing Triple Zero dan aturan pakai saat omen/buff musuh tinggi.
   - `src/engines/universal/vikala-field.service.ts`: deteksi dual-form Skill 2 Vikala (Field Utopia vs Eccentric Parade) dan penahanan cast saat Utopia masih aktif.
   - `src/engines/universal/raid-sticker.service.ts` & `src/engines/universal/raid-sticker-catalog.service.ts`: pemilihan stiker raid awal berdasarkan ID/label independen dari urutan akun.
   - `src/engines/universal/status-catalog.service.ts` & `src/engines/universal/gbf-wiki-status.service.ts`: pengumpulan status ID buff/debuff, ikon cache, dan pengayaan wiki offline.
   - `src/engines/universal/user-intervention.service.ts`: monitor input fisik user berbasis `isTrusted` untuk cooldown 5 detik agar bot tidak berebut kursor dengan user.
   - `src/engines/universal/battle-checkpoint.service.ts`: penyimpanan dan pemulihan checkpoint pertempuran saat putus koneksi atau restart.

4. **Navigasi & Diagnostik Layar**
   - `src/engines/universal/quest-navigation.service.ts`: seleksi supporter, navigasi raid assist, pengecekan AP/EP, dan start quest.
   - `src/engines/universal/screen-diagnostic.service.ts` & `src/engines/universal/milestone-sweeper.service.ts`: pemulihan modal error/limit raid dan klaim pending battles.
   - `src/engines/universal/routine-execution.service.ts` & `src/engines/universal/step-execution-monitor.service.ts`: eksekusi mode routine harian serta pencatatan receipt verifikasi step.

5. **Dashboard Backend & Frontend**
   - `src/dashboard/server.ts`: server API/SSE, lifetime stats, analitik, kalender jadwal otomatis, manajemen akun dan `.env`, pengelola proses runner, macro recorder, dan hub screencast CDP.
   - `public/dashboard.html`: tampilan kontrol operasional tema Modern (Light & Dark), live preview & panel CAPTCHA, chart kanvas, analitik, boss intel, status catalog, kalender, dan pengaturan sistem.
   - `public/dashboard.modern.backup.html`: salinan cadangan utuh tampilan modern sebelum pembaruan tema retro (wajib dibiarkan utuh tanpa edit).

## Protokol Sebelum & Sesudah Mengedit Kode

### Sebelum Mengedit
- Cek apakah file target memiliki header `[Fixed]` atau terdaftar di tabel Zona Terkunci pada `AGENTS.md`.
- Gunakan peta bagian (`// Peta file:`) untuk langsung menuju fungsi terkait dan meminimalkan pembacaan baris yang tidak perlu.
- Pastikan perubahan tidak memodifikasi file cadangan `public/dashboard.modern.backup.html` atau konfigurasi user di `templates/*.json`.

### Saat Mengedit Komentar atau Logika
- Tambahkan komentar singkat pada awal blok logika utama saja, bukan pada setiap baris kode.
- Jangan mengubah perilaku blok `[Fixed]` lain saat memperbaiki bug di luar blok tersebut.
- Pada script shell Windows PowerShell 5.1, rangkai perintah memakai `;` dengan pengecekan `$LASTEXITCODE` (hindari `&&`).

### Sesudah Mengedit
- Jalankan `bunx tsc --noEmit`, `bun test tests/unit`, dan `bun run audit:secrets`.
- Pastikan `git status --short` hanya memuat file yang memang menjadi cakupan tugas saat ini, tanpa kebocoran nama akun pribadi (cek panduan di `.agents/skills/gbf-privacy-hygiene/SKILL.md`).
- Untuk perubahan pada logika battle/navigasi atau sinkronisasi dari repo upstream, ikuti daftar periksa di `.agents/skills/gbf-combat-logic-audit/SKILL.md` dan `.agents/skills/gbf-upstream-sync/SKILL.md`.
