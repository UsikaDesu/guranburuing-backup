# Wiki Panduan Preset & Fitur Lengkap

> **Language / Bahasa:** [English](./WIKI.md) | **Bahasa Indonesia** | [Kembali ke README](../README.id.md)

Panduan lanjutan untuk membuat, memodifikasi, dan menguji preset workflow di **GBF Control Panel** (baik lewat **Rekam Rotasi**, **Editor Visual**, maupun **JSON manual**).

> [!WARNING]
> **Disclaimer (Risiko Ditanggung Sendiri):** Menggunakan bot ini maupun preset apa pun yang dibahas di Wiki ini berarti Anda sudah mengetahui dan memahami segala konsekuensi ke depannya, termasuk verifikasi CAPTCHA, pembatasan akun sementara, hingga ban permanen sesuai Ketentuan Layanan Granblue Fantasy / Cygames. Segala hal yang terjadi sepenuhnya ditanggung sendiri oleh pengguna; pembuat dan kontributor tidak bertanggung jawab atas risiko atau sanksi apa pun.

## Daftar Isi

1. [3 Cara Membuat Preset](#1-3-cara-membuat-preset)
2. [Cara Mendapatkan URL Quest yang Benar](#2-cara-mendapatkan-url-quest-yang-benar)
3. [Referensi Field Utama Preset (Header)](#3-referensi-field-utama-preset-header)
4. [Referensi Lengkap Step Aksi (`steps`)](#4-referensi-lengkap-step-aksi-steps)
5. [Contoh Preset Siap Pakai](#5-contoh-preset-siap-pakai)
   - [Contoh 1: 1-Turn Burst (Meat / NM90 / NM95)](#contoh-1-1-turn-burst-meat--nm90--nm95)
   - [Contoh 2: Rotasi Manual 2-3 Turn (Per Turn + Target Skill + Guard)](#contoh-2-rotasi-manual-2-3-turn-per-turn--target-skill--guard)
   - [Contoh 3: Opening Manual lalu Full Auto + Refresh (NM150 / NM200)](#contoh-3-opening-manual-lalu-full-auto--refresh-nm150--nm200)
   - [Contoh 4: Smart Full Auto + Auto Green/Blue Potion](#contoh-4-smart-full-auto--auto-greenblue-potion)
   - [Contoh 5: Raid Finder / Gold Bar Farm dengan Target Honors](#contoh-5-raid-finder--gold-bar-farm-dengan-target-honors)
   - [Contoh 6: Quest Multi-Wave (2 Wave)](#contoh-6-quest-multi-wave-2-wave)
6. [Pengaturan Ritme Klik, Statistik, dan Heatmap](#6-pengaturan-ritme-klik-statistik-dan-heatmap)
7. [Troubleshooting Cepat](#7-troubleshooting-cepat)
8. [Alur Logika Pemrosesan Template (Flowchart)](#8-alur-logika-pemrosesan-template-flowchart)

---

## 1. 3 Cara Membuat Preset

### Cara A: Rekam Rotasi Otomatis (Paling Mudah)
Cocok jika kamu ingin langsung memainkan 1 battle manual dan mengubahnya menjadi preset otomatis:
1. Pilih akun di bilah atas dashboard, pastikan Chrome bot akun tersebut sedang terbuka (atau klik **Buka GBF (Headless)** lalu nyalakan **Live Preview**).
2. Di tab **Workflow**, klik tombol **Rekam Rotasi**.
3. Buka halaman **Supporter** quest yang ingin direkam (supaya `questUrl` dan pilihan Supporter otomatis tercatat), lalu mainkan 1 battle secara manual:
   - Klik Skill (termasuk skill yang memilih target teman), Summon slot 1-6, Quick Summon, Guard, Ougi ON/OFF, Potion, Attack, maupun tekan **F5** untuk reload.
   - Jika kamu menyalakan **Full Auto** lalu menekan **F5** setelah Attack, perekam otomatis mencatatnya sebagai `Full Auto + Refresh F5`.
4. Setiap klik muncul langsung di kartu **Rekam Rotasi** dan otomatis dikelompokkan menjadi **Turn 1**, **Turn 2**, **Turn 3**, hingga **Result Screen**.
5. Klik **Selesai & Buka Editor** -> cek/rapikan di **Editor Visual** -> beri nama file preset -> klik **Validasi dan Simpan**.

> Saat dijalankan ulang nanti, preset hasil rekaman tetap dijalankan lewat **Universal Workflow Engine + Human Motor** (klik Gaussian acak, kursor Bézier, delay Log-Normal, dan deteksi CAPTCHA), bukan macro klik piksel statis.

### Cara B: Editor Preset Visual (Tanpa Ngetik JSON)
1. Di tab **Workflow**, klik **Buat Baru** (untuk preset baru) atau pilih preset yang ada lalu klik **Edit Preset**.
2. Isi pengaturan dasar: Nama, Pemilik Akun, URL Quest, Supporter, Ougi, Speed Profile.
3. Susun urutan step memakai tombol tambah cepat (`+ Skill`, `+ Summon`, `+ Attack`, `+ Reload F5`, `+ Full Auto Refresh`, `+ Smart Full Auto`, `+ Guard`, `+ Potion`, `+ Confirm Result`).
4. Atur urutan dengan tombol **Naik**, **Turun**, atau **Hapus**, lalu klik **Validasi dan Simpan**.
5. Kamu juga bisa berpindah ke tab **Mode JSON** kapan saja untuk melihat atau mengedit kode JSON mentahnya.

### Cara C: Edit File JSON Langsung
Semua preset berada di folder `templates/` dengan ekstensi `.json` (nama file hanya huruf kecil, angka, `-`, atau `_`). Setelah mengedit manual, validasi seluruh template dengan perintah:

```powershell
bun run workflow:validate
```

---

## 2. Cara Mendapatkan URL Quest yang Benar

- **Quest Solo / Guild War / Event / Trial**:
  1. Masuk ke halaman **Select a Support Summon** di GBF (tepat sebelum masuk battle).
  2. Salin alamat URL dari address bar browser, contohnya:
     `https://game.granbluefantasy.jp/#quest/supporter/980701/1/0/10116`
  3. Tempel ke field `questUrl`.
- **Raid Finder (Join Raid Orang Lain / Gold Bar Farm)**:
  - Gunakan URL: `https://game.granbluefantasy.jp/#quest/assist`
  - Lalu tambahkan `raidSlot` (`1`, `2`, `3`, atau `4` sesuai posisi slot filter di Finder tab).

---

## 3. Referensi Field Utama Preset (Header)

| Field | Tipe | Wajib? | Keterangan |
| :--- | :--- | :--- | :--- |
| `name` | string | Ya | Nama tampilan preset di dashboard dan log |
| `description` | string | Tidak | Catatan singkat rotasi agar mudah diingat |
| `accountId` | string | Tidak | Membatasi preset hanya untuk akun tertentu (misal `"acc1"` atau `"acc2"`). Kosongkan agar bisa dipakai semua akun |
| `mode` | `"combat"` \| `"assist"` \| `"routine"` | Tidak | Default `"combat"`. Gunakan `"assist"` untuk Raid Finder |
| `questUrl` | string | Ya | URL Supporter quest atau `#quest/assist` |
| `isSolo` | boolean | Tidak | `true` untuk quest solo/GW/Arcarum agar tidak menunggu honor guard multi-raid |
| `supporterPriority` | string[] | Tidak | Daftar urutan summon yang dicari, misal `["Hades", "Bahamut"]`. Kosong `[]` berarti ambil supporter teratas yang tersedia |
| `chargeAttack` | `"on"` \| `"off"` | Tidak | Mengatur tombol Ougi otomatis di awal battle (`"on"` = Auto Ougi, `"off"` = Hold Ougi) |
| `speedProfile` | `"stealth"` \| `"fast"` \| `"turbo"` | Tidak | Profil kecepatan default untuk preset ini |
| `autoElixir` | boolean | Tidak | Default `true`. Otomatis minum Half-Elixir saat AP kurang |
| `autoBerry` | boolean | Tidak | Default `true`. Otomatis minum Soul Berry saat EP kurang (untuk raid) |
| `humanMotor` | boolean | Tidak | Default `true`. Mengaktifkan gerakan mouse Bézier, acakan klik Gaussian, dan delay Log-Normal |
| `stopOnCaptcha` | boolean | Tidak | Default `true`. Langsung berhenti dan kirim alarm jika layar CAPTCHA terdeteksi |
| `raidSlot` | number (1-4) | Tidak | Nomor slot filter Raid Finder (khusus `#quest/assist`) |
| `targetScore` | number | Tidak | Target honors minimum (misal `1500000` untuk Blue Chest PBHL) |
| `exitIfHpPct` | number (0-100) | Tidak | Keluar otomatis jika HP boss sudah turun di bawah persentase ini (misal `12` di Seofon HL) |
| `waves` | number | Tidak | Jumlah wave pada quest multi-wave (misal `2` untuk Shiny Slime Search) |
| `defaultRuns` | number | Tidak | Jumlah run default jika dijalankan lewat CLI tanpa argumen |
| `steps` | array | Ya | Daftar urutan aksi battle yang akan dijalankan |

---

## 4. Referensi Lengkap Step Aksi (`steps`)

Setiap item di dalam `"steps": [ ... ]` dijalankan berurutan dari atas ke bawah. Jika boss sudah mati di tengah urutan (misal di Turn 2 dari rencana 3 Turn), engine otomatis berhenti menyerang dan langsung lanjut ke `confirm_result`.

### `skill` (Skill Karakter)
```json
{
  "code": "skill",
  "character": 4,
  "skill": 1,
  "targetCharacter": 1,
  "ensureCast": true,
  "waitForNetwork": "ability_result.json"
}
```
- `character`: posisi karakter frontline (`1` = MC, `2` = karakter 2, `3` = karakter 3, `4` = karakter 4).
- `skill`: urutan skill karakter (`1` sampai `4`).
- `targetCharacter` *(opsional)*: isi `1` sampai `4` jika skill meminta pilih target teman (misal buff single-target ke MC).
- `ensureCast`: `true` agar bot memastikan skill benar-benar terkirim dan melakukan retry jika popup/drawer sempat terlewat.

### `summon` (Summon Slot 1-6)
```json
{
  "code": "summon",
  "slot": 2,
  "ensureCast": true,
  "waitForNetwork": "summon_result.json"
}
```
- `slot`: nomor posisi summon dari kiri ke kanan (`1` sampai `6`, dimana slot `1` adalah main summon, `2-5` sub summon, `6` supporter summon).

### `quick_call` (Quick Summon)
```json
{
  "code": "quick_call",
  "waitForNetwork": "summon_result.json"
}
```

### `attack` & `reload` (Serang + Pindah Turn Cepat)
```json
{
  "code": "attack",
  "waitForNetwork": "normal_attack_result.json"
},
{
  "code": "reload"
}
```
- Kombinasi `attack` diikuti `reload` (F5) memotong animasi serangan dan langsung membawa battle ke Turn berikutnya.
- Jika tidak ingin reload, cukup pakai `wait_turn` setelah `attack`.

### `auto` (Full Auto / Semi Auto Bawaan Game)
```json
{
  "code": "auto",
  "mode": "full",
  "reloadAfterAttack": true,
  "delayAfterMs": 400,
  "timeoutMs": 600000
}
```
- Catatan penting: kode aksi resminya adalah `"auto"` (bukan `"full_auto"`).
- `mode`: `"full"` (Full Auto) atau `"semi"` (Semi Auto).
- `reloadAfterAttack`: jika `true`, bot memantau respons `normal_attack_result.json`, menunggu `delayAfterMs` (misal `400` ms), lalu otomatis F5 reload dan menyalakan Full Auto kembali sampai battle selesai.
- `timeoutMs`: batas waktu tunggu maksimal battle dalam milidetik (`600000` = 10 menit).

### `smart_full_auto` (Smart Full Auto + Auto Potion)
```json
{
  "code": "smart_full_auto",
  "tacticalSkillsMode": "smart",
  "quickSummon": true,
  "autoPotion": true,
  "autoBluePotion": true,
  "autoGreenPotion": true,
  "bluePotionHpThreshold": 0.5,
  "greenPotionHpThreshold": 0.45,
  "healHpThreshold": 0.75,
  "minHealHpThreshold": 0.6,
  "delayAfterMs": 350,
  "maxLoops": 25
}
```
- `tacticalSkillsMode`:
  - `"smart"`: pakai semua skill ready tiap turn dengan prioritas Field -> Debuff -> Buff -> Damage -> Heal.
  - `"turn1_only"`: hanya pakai skill di Turn 1, turn selanjutnya langsung Attack + Reload.
  - `"off"`: tanpa skill (hanya Quick Summon + Attack + Reload).
- `quickSummon`: `true` untuk menekan Quick Summon di Turn 1 jika siap.
- `healHpThreshold` (`0.75`) & `minHealHpThreshold` (`0.60`): batas HP untuk memakai **skill heal hijau gratis** milik karakter.
- `autoPotion`: `true` (default) untuk mengaktifkan heal otomatis memakai **Blue Potion** & **Green Potion** setelah skill heal gratis dicek (tidak pernah memakai Full Elixir, dan otomatis skip jika terkena **Zombified** atau **Strong Armed**):
  - `bluePotionHpThreshold`: default `0.50` (minum Blue Potion jika rata-rata HP frontline < 50% atau minimal 2 ally HP < 55%).
  - `greenPotionHpThreshold`: default `0.45` (minum Green Potion tepat ke karakter dengan HP terendah jika HP < 45%).
- `characters` *(opsional)*: batasi karakter mana yang boleh memakai skill, contoh `[1, 2]` (hanya MC dan karakter 2).

### `guard` (Guard All)
```json
{ "code": "guard" }
```

### `heal` (Minum Potion di Step Tertentu)
```json
{
  "code": "heal",
  "potionType": "blue",
  "optional": true
}
```
- `potionType`: `"green"` (1 karakter, otomatis pilih HP terendah atau atur `"targetCharacter": 1-4`), `"blue"` (semua karakter), atau `"elixir"`.

### `target_enemy` (Ganti Target Musuh)
```json
{ "code": "target_enemy", "enemyIndex": 2 }
```
- `enemyIndex`: `1` (atas), `2` (tengah), atau `3` (bawah).

### `repeat` & `exit_if_score` (Pengulangan & Berhenti di Target Honors)
```json
{
  "code": "repeat",
  "repeatCount": 6,
  "subSteps": [
    { "code": "exit_if_score", "targetScore": 1500000 },
    { "code": "attack", "waitForNetwork": "normal_attack_result.json" },
    { "code": "reload" }
  ]
}
```

### `wait`, `wait_random`, `wait_wave`, `confirm_result`
- `{ "code": "wait", "ms": 800 }`: jeda tetap dalam milidetik.
- `{ "code": "wait_random", "minMs": 500, "maxMs": 1200 }`: jeda acak.
- `{ "code": "wait_wave", "wave": 2 }`: menunggu masuk Wave 2 pada quest multi-wave.
- `{ "code": "confirm_result" }`: konfirmasi layar result, catat honors/drop, lalu tutup 1 siklus loop.

### Parameter Tambahan yang Berlaku di Semua Step
- `"optional": true`: jika step ini gagal (misal skill masih cooldown), run tidak dihentikan dan lanjut ke step berikutnya.
- `"delayAfterMs": 300`: jeda tambahan setelah step selesai.
- `"retries": 2`: jumlah percobaan ulang jika step gagal.

---

## 5. Contoh Preset Siap Pakai

### Contoh 1: 1-Turn Burst (Meat / NM90 / NM95)
Cocok untuk clear 1 turn super cepat (Skill -> Quick Summon -> Attack -> Reload -> Result):

```json
{
  "name": "GW NM90 - 1T Burst",
  "description": "Quick Call -> C1S1 -> C2S1 -> Attack -> F5 -> Result",
  "accountId": "acc1",
  "mode": "combat",
  "questUrl": "https://game.granbluefantasy.jp/#quest/supporter/980671/1/0/10116",
  "isSolo": true,
  "chargeAttack": "off",
  "supporterPriority": ["Hades", "Celeste"],
  "autoElixir": true,
  "speedProfile": "fast",
  "steps": [
    { "code": "quick_call", "waitForNetwork": "summon_result.json" },
    { "code": "skill", "character": 1, "skill": 1, "ensureCast": true, "waitForNetwork": "ability_result.json" },
    { "code": "skill", "character": 2, "skill": 1, "ensureCast": true, "waitForNetwork": "ability_result.json" },
    { "code": "attack", "waitForNetwork": "normal_attack_result.json" },
    { "code": "reload" },
    { "code": "confirm_result" }
  ]
}
```

### Contoh 2: Rotasi Manual 2-3 Turn (Per Turn + Target Skill + Guard)
Contoh rotasi manual bertahap dari Turn 1 ke Turn 2 (pakai skill target teman & Guard) lalu Turn 3:

```json
{
  "name": "Rotasi Manual 3 Turn",
  "description": "T1: C4S1 + Summon 2 + Attack | T2: C2S1 ke MC + Guard + Attack | T3: Quick Call + Attack",
  "accountId": "acc2",
  "mode": "combat",
  "questUrl": "https://game.granbluefantasy.jp/#quest/supporter/980701/1/0/10116",
  "isSolo": true,
  "chargeAttack": "on",
  "supporterPriority": ["Hades"],
  "autoElixir": true,
  "speedProfile": "fast",
  "steps": [
    { "code": "skill", "name": "T1: C4S1", "character": 4, "skill": 1, "ensureCast": true, "waitForNetwork": "ability_result.json" },
    { "code": "summon", "name": "T1: Summon Slot 2", "slot": 2, "ensureCast": true, "waitForNetwork": "summon_result.json" },
    { "code": "attack", "name": "T1: Attack", "waitForNetwork": "normal_attack_result.json" },
    { "code": "reload", "name": "T1: F5 ke Turn 2" },

    { "code": "skill", "name": "T2: C2S1 target MC", "character": 2, "skill": 1, "targetCharacter": 1, "ensureCast": true, "waitForNetwork": "ability_result.json" },
    { "code": "guard", "name": "T2: Guard All" },
    { "code": "attack", "name": "T2: Attack", "waitForNetwork": "normal_attack_result.json" },
    { "code": "reload", "name": "T2: F5 ke Turn 3" },

    { "code": "quick_call", "name": "T3: Quick Summon", "waitForNetwork": "summon_result.json" },
    { "code": "attack", "name": "T3: Attack", "waitForNetwork": "normal_attack_result.json" },
    { "code": "reload", "name": "T3: F5 selesai" },
    { "code": "confirm_result" }
  ]
}
```

### Contoh 3: Opening Manual lalu Full Auto + Refresh (NM150 / NM200)
Menekan setup penting di Turn 1 (misal Nier/Death swap), lalu menyerahkan sisa battle ke Full Auto bawaan game yang otomatis F5 tiap selesai Attack:

```json
{
  "name": "GW NM150 - Setup T1 + FA Refresh",
  "description": "C4S1 -> Death (Slot 2) -> Full Auto dengan F5 otomatis tiap attack",
  "accountId": "acc2",
  "mode": "combat",
  "questUrl": "https://game.granbluefantasy.jp/#quest/supporter/980701/1/0/10116",
  "isSolo": true,
  "supporterPriority": [],
  "autoElixir": true,
  "speedProfile": "fast",
  "steps": [
    { "code": "skill", "character": 4, "skill": 1, "ensureCast": true, "waitForNetwork": "ability_result.json" },
    { "code": "summon", "slot": 2, "ensureCast": true, "waitForNetwork": "summon_result.json" },
    {
      "code": "auto",
      "mode": "full",
      "reloadAfterAttack": true,
      "delayAfterMs": 400,
      "timeoutMs": 600000
    },
    { "code": "confirm_result" }
  ]
}
```

### Contoh 4: Smart Full Auto + Auto Green/Blue Potion
Tidak perlu menyusun urutan skill manual; bot membaca skill yang siap pakai, menekan Quick Summon T1, otomatis minum Blue/Green Potion jika HP kritis, dan F5 tiap turn:

```json
{
  "name": "GW NM90 - Smart FA + Auto Potion",
  "accountId": "acc1",
  "mode": "combat",
  "questUrl": "https://game.granbluefantasy.jp/#quest/supporter/980671/1/0/10116",
  "isSolo": true,
  "supporterPriority": [],
  "autoElixir": true,
  "speedProfile": "fast",
  "steps": [
    {
      "code": "smart_full_auto",
      "tacticalSkillsMode": "smart",
      "quickSummon": true,
      "autoPotion": true,
      "bluePotionHpThreshold": 0.5,
      "greenPotionHpThreshold": 0.45,
      "delayAfterMs": 350,
      "maxLoops": 25
    },
    { "code": "confirm_result" }
  ]
}
```

### Contoh 5: Raid Finder / Gold Bar Farm dengan Target Honors
Masuk raid lewat Finder (`#quest/assist`), burst sampai mencapai target honors Blue Chest, lalu langsung keluar cari raid berikutnya:

```json
{
  "name": "PBHL Blue Chest Burst",
  "mode": "assist",
  "questUrl": "https://game.granbluefantasy.jp/#quest/assist",
  "raidSlot": 4,
  "targetScore": 1500000,
  "supporterPriority": ["Hades", "Bahamut"],
  "autoElixir": false,
  "autoBerry": true,
  "speedProfile": "fast",
  "steps": [
    { "code": "quick_call", "waitForNetwork": "summon_result.json" },
    { "code": "reload" },
    { "code": "skill", "character": 4, "skill": 1, "ensureCast": true, "waitForNetwork": "ability_result.json" },
    { "code": "skill", "character": 3, "skill": 1, "ensureCast": true, "waitForNetwork": "ability_result.json" },
    { "code": "attack", "waitForNetwork": "normal_attack_result.json" },
    { "code": "reload" },
    {
      "code": "repeat",
      "repeatCount": 4,
      "subSteps": [
        { "code": "exit_if_score", "targetScore": 1500000 },
        { "code": "attack", "optional": true, "waitForNetwork": "normal_attack_result.json" },
        { "code": "reload" }
      ]
    },
    { "code": "confirm_result" }
  ]
}
```

### Contoh 6: Quest Multi-Wave (2 Wave)
Misalnya untuk Shiny Slime Search atau quest 2-3 wave menggunakan `wait_wave`:

```json
{
  "name": "Slime 2 Wave Cepat",
  "mode": "combat",
  "questUrl": "https://game.granbluefantasy.jp/#quest/supporter/400181/4",
  "isSolo": true,
  "waves": 2,
  "supporterPriority": ["Kaguya", "Nobiyo"],
  "autoElixir": true,
  "speedProfile": "fast",
  "steps": [
    { "code": "skill", "name": "Wave 1: Nuke MC S1", "character": 1, "skill": 1, "ensureCast": true, "waitForNetwork": "ability_result.json" },
    { "code": "wait_wave", "wave": 2 },
    { "code": "skill", "name": "Wave 2: Nuke MC S2", "character": 1, "skill": 2, "ensureCast": true, "waitForNetwork": "ability_result.json" },
    { "code": "confirm_result" }
  ]
}
```

---

## 6. Pengaturan Ritme Klik, Statistik, dan Heatmap

Di tab **Kecepatan** dan tab **Statistik & Peta** pada dashboard:

- **Speed Profile**:
  - `stealth`: jeda antar klik dan antar run paling santai (1,8 - 8,8 detik antar run + micro-break 7,5 - 22 detik).
  - `fast`: seimbang untuk farming harian dan Guild War (0,95 - 4,2 detik antar run + micro-break 4,5 - 13,5 detik).
  - `turbo`: jeda paling singkat untuk speed-farming.
- **Execution Mode**:
  - `hybrid` *(disarankan)*: menggerakkan kursor melengkung (Cubic Bézier) ke koordinat acak Gaussian di dalam tombol dengan durasi tahan klik alami.
  - `dom`: tap DOM langsung tanpa gerakan mouse virtual.
- **Mode Hemat CPU/RAM**: opsi hemat sumber daya khusus mode Headless untuk menekan penggunaan CPU, RAM, dan GPU saat menjalankan beberapa akun bersamaan sambil menjaga tombol penting dan tampilan CAPTCHA tetap jelas.
- **Peta Persebaran Klik Mouse**:
  - **Peta Layar GBF**: titik putih/biru muda menandakan klik mouse virtual (`Hybrid`), sedangkan titik ungu menandakan tap DOM (`DOM`).
  - **Sebaran Relatif ke Tengah Tombol**: memetakan jarak acak `(dx, dy)` dari pusat tombol. Titik yang menyebar melingkar membuktikan klik tidak menekan 1 piksel mati berulang kali.

---

## 7. Troubleshooting Cepat

- **Error validasi saat menyimpan preset**: pastikan `questUrl` diawali `https://game.granbluefantasy.jp/...`, `character` & `skill` di rentang `1-4`, `slot` summon di rentang `1-6`, dan gunakan `"code": "auto"` (bukan `"full_auto"`).
- **Port CDP bentrok di Windows**: hindari port `9222` (sering dipakai Edge WebView2). Pakai `9225`, `9226`, dst di `accounts.config.json`.
- **Sesi login habis / minta login ulang**: jalankan ulang `bun run account:setup acc1 --windowed` (atau `acc2`), login sampai `#mypage`, lalu tutup.
- **Tutup Chrome bot untuk bebaskan RAM**: gunakan tombol **Tutup Chrome Bot (Bebaskan RAM)** di tab Workflow (hanya menutup Chrome milik akun tersebut, tidak mengganggu browser utama kamu).
- **Cara menarik update dari repo asli (`upstream`) nanti**:
  ```powershell
  git fetch upstream
  git merge upstream/main
  bun run workflow:validate
  bun run audit:secrets
  git push origin custom-dashboard
  ```

---

## 8. Alur Logika Pemrosesan Template (Flowchart)

Secara garis besar, setiap template yang dijalankan melewati alur terstruktur agar eksekusi tetap konsisten, aman terhadap gangguan, dan mudah dipantau.

```mermaid
flowchart TD
    A["1. Pilih Template & Target Run"] --> B["2. Validasi Skema & Konfigurasi"]
    B -->|Tidak Valid| B_ERR["Hentikan & Tampilkan Error Validasi"]
    B -->|Valid| C["3. Cek Sesi Akun & Checkpoint"]

    C --> D{"Ada Battle Terjeda Sebelumnya?"}
    D -->|Ya| E["Lanjutkan dari Turn / Step Tersimpan"]
    D -->|Tidak| F{"Mode Template"}

    F -->|"Solo / Event / GW (combat)"| G["Buka Quest, Cek AP & Pilih Supporter"]
    F -->|"Raid Finder (assist)"| H["Filter Raid (HP, Pemain, Sisa Waktu, Host Aktif)"]
    F -->|"Rutinitas Harian (routine)"| R["Jalankan Daftar Tugas Harian"]

    H --> H_OK{"Raid Cocok Ditemukan?"}
    H_OK -->|Belum| H_WAIT["Jeda Singkat & Cek Ulang"] --> H
    H_OK -->|Ya| G_RAID["Masuk Raid, Cek EP & Pilih Supporter"]

    G --> I["Verifikasi Party & Deck Pra-Battle"]
    G_RAID --> I
    I -->|Tidak Sesuai / Mode Ketat| I_STOP["Batalkan Masuk & Coba Ulang / Berhenti Aman"]
    I -->|Sesuai| J["Masuk ke Pertempuran"]

    E --> K["4. Loop Eksekusi Step per Turn"]
    J --> K

    K --> L{"Penjaga Keamanan Aktif"}
    L -->|"CAPTCHA Terdeteksi"| L_CAP["Jeda Bot & Beri Notifikasi Hingga Selesai"] --> K
    L -->|"Input Manual Pengguna"| L_USR["Beri Ruang Sementara (Cooldown)"] --> K
    L -->|"Aman"| M["Jalankan Step Berikutnya (Skill / Summon / Guard / FA / Attack / Reload)"]

    M --> N{"Pertempuran Selesai?"}
    N -->|"Wave Berikutnya / Masih Berjalan"| K
    N -->|"Menang / Berakhir"| O["5. Konfirmasi Hasil & Catat Statistik Lokal"]

    R --> O
    O --> P{"Target Run Tercapai atau Diminta Berhenti?"}
    P -->|Belum| Q["Jeda Alami Antar Run"] --> C
    P -->|Ya| Z["Selesai dengan Bersih & Kembali Standby"]
```

### Ringkasan Tiap Tahap

1. **Validasi Template**:
   - Sebelum aksi apa pun dimulai, struktur header dan daftar `steps` diperiksa terhadap skema (validitas mode, format URL quest, rentang karakter/skill, serta opsi pengaman seperti `strictSupporter`, `deckPriority`, atau `honorGuard`).
2. **Cek Sesi & Pemulihan Checkpoint**:
   - Runner memastikan sesi akun siap dipakai. Jika run sebelumnya terputus di tengah battle (misalnya laptop sleep atau koneksi sempat terputus), mekanisme checkpoint akan melanjutkan dari titik terakhir agar battle tidak terbengkalai.
3. **Masuk Quest / Raid & Verifikasi Pra-Battle**:
   - **Mode `combat`**: membuka quest tujuan, menangani pemulihan AP bila diaktifkan, memilih supporter sesuai urutan `supporterPriority` (menolak fallback bila `strictSupporter` aktif), lalu memverifikasi party/deck sebelum mulai.
   - **Mode `assist`**: menyaring raid yang tersedia berdasarkan kriteria template (rentang HP, jumlah pemain, batas minimum sisa waktu, serta status host aktif) agar raid yang sudah ditinggalkan atau hampir habis waktunya dilewati sebelum menghabiskan EP.
   - **Mode `routine`**: menjalankan rangkaian aktivitas harian non-combat secara berurutan.
4. **Eksekusi Battle & Penjaga Keamanan Paralel**:
   - Setiap step dijalankan berurutan sesuai template Anda (Skill, Summon, Quick Summon, Guard, Potion, pengaturan Ougi, Full Auto / Smart Full Auto, Attack, Reload, atau pengulangan bersyarat).
   - Selama berjalan, tiga penjaga otomatis selalu aktif:
     - **Penjaga CAPTCHA**: langsung menjeda otomasi dan mengirim peringatan lewat Dashboard (serta notifikasi eksternal bila diaktifkan) hingga verifikasi diselesaikan.
     - **Penjaga Intervensi Manual**: memberi jeda singkat setiap kali Anda menggerakkan atau mengklik secara manual agar bot tidak berebut kendali.
     - **Penjaga Multi-Wave & Hasil Battle**: membedakan perpindahan wave dengan akhir pertempuran sehingga quest multi-wave tidak berhenti terlalu cepat dan hasil battle terselesaikan dengan rapi.
5. **Penyelesaian Hasil & Siklus Run**:
   - Setelah battle berakhir, hasil dikonfirmasi, statistik run dan ringkasan drop lokal dicatat, lalu bot menunggu jeda acak alami sebelum memulai run berikutnya sampai target tercapai atau Anda menekan **Stop**.
