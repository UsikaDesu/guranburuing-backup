# Aturan Pengembangan & Proteksi Kode Bot GBF

Panduan ini otomatis aktif di setiap sesi. Gunakan bersama aturan workspace:
- `.agents/rules/runtime.md` (standar runtime Bun dan pola interaksi browser)
- `.agents/rules/workflow-templates.md` (kedaulatan template milik user di `templates/*.json`)
- `.agents/rules/code-protection.md` (peta modul lengkap dan kontrak zona terkunci)

## Aturan 1 - Zona Terkunci (`[Fixed]`) yang Tidak Boleh Dirusak

Bagian berikut sudah diverifikasi bekerja dengan benar dan dilindungi penanda `[Fixed]`. Dilarang mengubah, merefaktor, atau menyederhanakan perilakunya kecuali user secara eksplisit melaporkan bug atau meminta perubahan pada bagian tersebut.

| # | Modul / Subsistem | Lokasi File | Kontrak Terkunci | Test Regresi |
| :--- | :--- | :--- | :--- | :--- |
| 1 | Outcome server-authoritative & multi-wave guard | `src/engines/universal/combat-resolution.service.ts`, `src/engines/universal/telemetry.service.ts`, `src/engines/universal/combat-execution.service.ts` | Deteksi boss mati langsung dari `summon_result.json`, `ability_result.json`, `normal_attack_result.json` sebelum animasi selesai; aman untuk multi-wave & multi-enemy; reload sinkronisasi 1x saat UI masih lock | `tests/unit/combat-outcome.test.ts` |
| 2 | Boss Intel auto-learner | `src/engines/universal/boss-intel.service.ts` | Mempertahankan HP awal turn (Kasus 1 & 2) untuk trigger HP tetap, deteksi diamond penuh (`recast` countdown), dan tolak duplikat 13ms serta Repel | `tests/unit/boss-intel.test.ts` |
| 3 | Tactical Skill Smart Full Auto | `src/engines/universal/tactical-skill.service.ts`, `src/engines/universal/combat-execution.service.ts` | Ulfhedinn diposisikan terakhir di C1 saja + lock 5 turn; cek biaya charge bar, Battleheart Lvl 5 untuk Unlimited Boost, Hype Lvl 4 (`15024`) untuk Rat Shine | `tests/unit/tactical-skill.test.ts` |
| 4 | Triple Zero smart wing alternation | `src/engines/universal/triple-zero.service.ts`, `src/engines/universal/combat-execution.service.ts` | Selang-seling White Wing dan Black Wing sesuai jumlah panggilan, stack wing MC, omen aktif, atau jumlah buff musuh | `tests/unit/triple-zero.test.ts` |
| 5 | Vikala Skill 2 dual-form | `src/engines/universal/vikala-field.service.ts`, `src/engines/universal/combat-execution.service.ts` | Membedakan Field Utopia vs Buff Eccentric Parade dan menahan cast Eccentric Parade saat sisa turn Utopia di bawah ambang | `tests/unit/vikala-field.test.ts` |
| 6 | Raid Start Sticker ID/label matching | `src/engines/universal/raid-sticker.service.ts`, `src/engines/universal/raid-sticker-catalog.service.ts` | Pencocokan stiker memakai ID/label permanen sehingga tetap tepat meski posisi grid stiker tiap akun berbeda | `tests/unit/raid-sticker.test.ts` |
| 7 | Status Catalog & GBF Wiki offline lookup | `src/engines/universal/status-catalog.service.ts`, `src/engines/universal/gbf-wiki-status.service.ts` | Koleksi ikon buff/debuff berdasarkan ID numerik ascending, catatan user terjaga, dan lookup wiki offline | `tests/unit/status-catalog.test.ts` |
| 8 | User Intervention cooldown guard | `src/engines/universal/user-intervention.service.ts` | Jeda 5 detik saat ada input fisik user (`ev.isTrusted === true`), mengabaikan input sintetik bot dan mousemove | `tests/unit/user-intervention.test.ts` |
| 9 | Mid-battle checkpoint & sleep/crash resume | `src/engines/universal/battle-checkpoint.service.ts`, `src/engines/universal-workflow.engine.ts` | Checkpoint status `IN_BATTLE`, deteksi putus koneksi/sleep, dan resume tepat di step/turn berikutnya | `tests/unit/battle-checkpoint.test.ts` |
| 10 | Skill choice modal resolution | `src/engines/universal/combat-execution.service.ts` | Pemilihan opsi pada popup skill multi-pilihan tanpa mengganggu skill normal atau single-target | `tests/unit/skill-choices.test.ts` |
| 11 | Auth Mobage Session Immunity & CDP isolation | `src/auth/account-auth.manager.ts`, `src/auth/session-immunity.ts`, `src/cdp-connection.ts` | Netralisasi logout palsu Mobage, verifikasi profil dual-view, serta isolasi port & profil browser per akun | - |
| 12 | Dashboard UI modern backup & modern theme | `public/dashboard.modern.backup.html`, `public/dashboard.html` | `public/dashboard.modern.backup.html` bersifat immutable (jangan diubah); `public/dashboard.html` menjaga tema Modern Light & Dark WCAG AA (tema pixel dihapus atas permintaan user) | - |
| 13 | Template workflow milik user | `templates/*.json` | File strategi milik user tidak boleh ditimpa, diubah, atau dikembalikan ke versi lama tanpa permintaan eksplisit user | - |

## Aturan 2 - Batasan Edit Bedah (Surgical Edits Only)

1. Baca komentar peta bagian (`// Peta file:`) di bagian atas file besar sebelum mengedit bagian tertentu.
2. Jangan menyentuh blok atau modul bertanda `[Fixed]` jika tugas yang diminta user tidak berkaitan dengannya.
3. Jangan melakukan refactor menyeluruh, mengubah kontrak tipe data bersama, atau menghapus fallback stabil saat memperbaiki bug terlokalisasi.
4. Simpan setiap perubahan tetap lokal pada file dan fungsi yang memang diminta oleh user.

## Aturan 3 - Gerbang Verifikasi Wajib Setelah Edit

Setelah mengedit kode `.ts`, wajib jalankan seluruh pemeriksaan berikut sebelum melaporkan hasil selesai:

```powershell
bunx tsc --noEmit; if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }; bun test tests/unit; if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }; bun run audit:secrets
```

Ketentuan tambahan:
- Jika ada unit test yang gagal, perbaiki sampai seluruh test pass (`0 fail`).
- Jika perubahan yang disetujui user menyentuh perilaku pada zona `[Fixed]`, wajib perbarui atau tambahkan kasus uji di file test regresi terkait.
- Jangan menutup atau mengganggu proses runner background milik user maupun sesi Chrome CDP yang sedang berjalan.

## Aturan 4 - Standar Komentar Bagian

Untuk memudahkan orientasi pada file berukuran besar, ikuti format komentar berikut:
- Peta bagian di awal file: `// Peta file:` dengan daftar singkat bagian utama dan fungsinya.
- Penanda bagian fungsional: `// Bagian ini mengatur ...` dalam satu baris kalimat biasa.
- Penanda kode terkunci: `// [Fixed] Bagian ini mengatur ... Verifikasi: tests/unit/<nama>.test.ts` sebelum simbol atau blok terkait.
- Dilarang memakai garis pemisah dekoratif (`// ======`, `// ------`), judul huruf kapital penuh, emoji di komentar kode, end marker penutup blok, atau komentar baris demi baris yang mengulang isi kode secara harfiah.
