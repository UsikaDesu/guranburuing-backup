# Granblue Fantasy Local Control Dashboard & Automation

> **Language / Bahasa:** [English](./README.md) | **Bahasa Indonesia**

Alat bantu otomasi dan kontrol lokal untuk **Granblue Fantasy (GBF)** menggunakan **Bun** dan **Chrome DevTools Protocol (CDP)**. Semua kontrol utama tersedia di Web Dashboard lokal (`http://localhost:3030`) dengan dukungan multi-akun terpisah, simulasi klik manusia, deteksi CAPTCHA, statistik per akun, dan peta persebaran klik mouse.

> [!WARNING]
> **Disclaimer (Risiko Ditanggung Sendiri):** Menggunakan bot ini berarti Anda sudah mengetahui dan memahami segala konsekuensi yang mungkin terjadi ke depannya, termasuk verifikasi CAPTCHA, pembatasan akun sementara, hingga penangguhan/ban permanen karena melanggar Ketentuan Layanan Granblue Fantasy / Cygames. Segala hal yang terjadi pada akun, progres, maupun perangkat sepenuhnya ditanggung sendiri oleh pengguna. Pembuat dan kontributor tidak bertanggung jawab atas segala risiko atau kerugian yang timbul.

---

## Yang Perlu Disiapkan

1. **Google Chrome** (atau browser berbasis Chromium).
2. **[Bun](https://bun.sh)** versi 1.2 atau lebih baru.
   - Di Windows (PowerShell):
     ```powershell
     powershell -c "irm bun.sh/install.ps1 | iex"
     ```
3. **Git** (opsional, jika ingin clone dan update lewat terminal).

---

## Tutorial Setup (Sekali Saja)

### 1. Download & Install Dependensi
Buka PowerShell di folder tujuan, lalu jalankan:

```powershell
git clone https://github.com/UsikaDesu/guranburuing-backup.git
cd guranburuing-backup
bun install
```

### 2. Buat File Konfigurasi Lokal
Salin file contoh menjadi file konfigurasi aktif:

```powershell
copy .env.example .env
copy accounts.config.example.json accounts.config.json
```

### 3. Atur Daftar Akun (`accounts.config.json`)
Buka `accounts.config.json` lalu sesuaikan akun yang ingin dipakai. Setiap akun wajib memakai **`cdpPort`** dan **`profileDir`** yang berbeda agar tidak bentrok.

```json
[
  {
    "id": "acc1",
    "name": "Akun Utama",
    "enabled": true,
    "service": "mobage",
    "cdpPort": 9225,
    "profileDir": "~/.gbf-profiles/acc1",
    "proxy": null
  },
  {
    "id": "acc2",
    "name": "Akun Kedua",
    "enabled": true,
    "service": "mobage",
    "cdpPort": 9226,
    "profileDir": "~/.gbf-profiles/acc2",
    "proxy": null
  }
]
```

> **Tips Windows:** Gunakan port mulai dari `9225`, `9226`, dst. Port `9222` sering sudah terpakai oleh Microsoft Edge WebView2 di Windows.

### 4. Login Pertama Kali (Simpan Sesi & Cookies)
Jalankan perintah setup untuk masing-masing akun agar jendela Chrome terbuka dan kamu bisa login secara manual satu kali:

```powershell
bun run account:setup acc1 --windowed
```

1. Login ke akun Granblue Fantasy (Mobage / DMM / Google) di jendela Chrome yang muncul sampai masuk ke halaman `#mypage`.
2. Sistem otomatis menyimpan sesi dan cookies ke `data/acc1-cookies.json`.
3. Jika memakai akun kedua, ulangi dengan `bun run account:setup acc2 --windowed`.

Setelah tahap ini selesai, bot bisa dijalankan di background (Headless) tanpa perlu login ulang.

---

## Cara Menjalankan Bot (App Mode & Web Dashboard)

Klik ganda file **`Start-GBF-UI.bat`** di folder utama (atau jalankan `bun run ui` di terminal). Sistem otomatis membuka **GBF Control Panel** dalam jendela App mandiri (tanpa address bar dan tab browser) pada **`http://localhost:3030`**.

### Fitur Utama di Dashboard

- **Multi-Akun Bersamaan**: Bilah status semua akun selalu terlihat di bagian atas sehingga kamu bisa memantau dan berpindah antar akun dengan sekali klik. Bisa juga membuka dua jendela lewat `http://localhost:3030/?account=acc1` dan `?account=acc2`.
- **Tab Kontrol Ringkas (`Workflow` | `Kecepatan` | `Statistik & Peta`)**: Pengaturan kecepatan, `Execution Mode` (`hybrid`/`dom`), speedup animasi, dan preset terakhir diingat terpisah per akun. Selama workflow berjalan, tombol pengaturan otomatis dikunci agar tidak salah pencet.
- **Editor Preset Visual & Rekam Rotasi (Macro)**: Buat/edit rotasi per-turn lewat dropdown tanpa mengetik JSON, atau klik **Rekam Rotasi** lalu mainkan 1 battle secara manual agar Turn 1, Turn 2, dst otomatis berubah menjadi preset workflow.
- **Mode Berhenti & Stop Halus**: Bisa berhenti berdasarkan **Jumlah Run**, **Durasi (Menit)**, atau **Tanpa Batas**. Klik **Hentikan** sekali akan menunggu battle dan layar result selesai dulu lalu berhenti bersih; klik kedua (**Paksa Stop Sekarang**) untuk mematikan paksa.
- **Auto-Heal Potion di Smart Full Auto**: Otomatis memprioritaskan skill heal gratis, lalu memakai **Blue Potion** (< 50% HP) atau **Green Potion** (< 45% HP pada karakter terendah) dengan proteksi anti-Zombified & Strong Armed.
- **Live Preview & Mode Hemat CPU/RAM**: Pantau layar Chrome Headless secara langsung (termasuk klik/ketik manual saat CAPTCHA muncul), plus tombol **Tutup Chrome Bot** untuk membebaskan RAM.
- **Notifikasi Suara & Desktop**: Alarm bunyi bawaan (bisa di-mute) dan popup notifikasi Windows/browser saat muncul **CAPTCHA**, **Gold Bar drop**, atau **sesi selesai**.
- **Statistik Akun & Peta Klik Mouse**: Mencatat total run, jam aktif, frekuensi CAPTCHA, dan heatmap persebaran klik mouse secara realtime.
- **Mode Log Simple vs Debug**: Pilih **Mode Simple** untuk ringkasan rapi tiap run (sukses/gagal, durasi, honors), atau **Mode Debug** untuk log teknis lengkap.

---

## Mengedit atau Membuat Preset Workflow

Semua preset tersimpan sebagai file JSON di folder `templates/`. Kamu bisa membuatnya dengan 3 cara:
1. Klik **Rekam Rotasi** di dashboard lalu mainkan 1 battle manual.
2. Klik **Buat Baru** / **Edit Preset** di dashboard memakai **Editor Visual** (atau pindah ke **Mode JSON**).
3. Edit langsung file di `templates/` lalu validasi dengan `bun run workflow:validate`.

> **Panduan Lengkap & Contoh Preset:** Baca **[Wiki Panduan Preset & Fitur Lengkap](./docs/WIKI.id.md)** untuk referensi semua field, seluruh kode aksi (`skill`, `summon`, `auto` + `reloadAfterAttack`, `smart_full_auto` + Auto Potion, `repeat`, `guard`, `wait_wave`), serta 6 contoh preset siap pakai (1T burst, 2-3T manual, NM150 FA Refresh, Smart FA, PBHL Raid Finder, dan Multi-Wave).

Contoh struktur sederhana:

```json
{
  "name": "Contoh Rotasi 1 Turn",
  "accountId": "acc1",
  "mode": "combat",
  "questUrl": "https://game.granbluefantasy.jp/#quest/supporter/980671/1/0/10116",
  "isSolo": true,
  "supporterPriority": ["Hades", "Bahamut"],
  "autoElixir": true,
  "speedProfile": "fast",
  "steps": [
    { "code": "skill", "character": 4, "skill": 1, "ensureCast": true, "waitForNetwork": "ability_result.json" },
    { "code": "summon", "slot": 2, "ensureCast": true, "waitForNetwork": "summon_result.json" },
    { "code": "attack", "waitForNetwork": "normal_attack_result.json" },
    { "code": "reload" },
    { "code": "confirm_result" }
  ]
}
```

- Field **`accountId`** bersifat opsional. Jika diisi (misal `"acc1"`), preset hanya muncul di dropdown akun tersebut.

### Kode Aksi yang Paling Sering Dipakai

| Kode Aksi | Parameter Utama | Fungsi |
| :--- | :--- | :--- |
| `skill` | `character` (1-4), `skill` (1-4) | Menekan skill karakter |
| `summon` | `slot` (1-6) | Memanggil summon sesuai slot |
| `quick_call` | - | Memanggil Quick Summon |
| `attack` | - | Menekan tombol Attack |
| `reload` | - | Refresh halaman (F5) untuk potong animasi |
| `auto` | `mode` (`full`/`semi`), `reloadAfterAttack` | Mengaktifkan Full Auto bawaan game (bisa auto-refresh tiap selesai attack) |
| `smart_full_auto` | `tacticalSkillsMode`, `quickSummon` | Casting skill taktis otomatis + Quick Summon + F5 reload |
| `guard` | - | Mengaktifkan Guard |
| `heal` | `potionType` (`green`/`blue`/`elixir`) | Menggunakan potion |
| `confirm_result` | - | Konfirmasi layar result dan lanjut ke run berikutnya |

Setelah mengedit preset secara manual, cek apakah formatnya valid dengan:

```powershell
bun run workflow:validate
```

---

## Perintah CLI Berguna

Selain lewat Web Dashboard, beberapa perintah terminal berikut bisa dipakai langsung:

| Perintah | Fungsi |
| :--- | :--- |
| `bun run ui` | Menjalankan Web Dashboard lokal di `http://localhost:3030` |
| `bun run account:setup acc1 --windowed` | Setup login pertama kali untuk `acc1` |
| `bun src/cli/run-workflow.ts acc1 <nama-template> <jumlah-run>` | Menjalankan template tertentu lewat terminal |
| `bun run daily` | Menjalankan rutinitas harian (Pro Skip, Rupie Gacha) |
| `bun run daily:host` | Host raid harian |
| `bun run discord:bot` | Menjalankan bot Discord (notifikasi & balas CAPTCHA lewat DM) |
| `bun run audit:secrets` | Mengecek agar tidak ada file pribadi/rahasia yang ikut ter-commit |

---

## Integrasi Notifikasi (Opsional)

Jika ingin menerima notifikasi CAPTCHA atau drop langka, isi variabel yang diperlukan di file `.env`:

- **Discord (2-Way CAPTCHA DM & Remote)**: isi `DISCORD_BOT_TOKEN` dan `DISCORD_USER_ID`.
- **Discord Webhook (Notifikasi Drop)**: isi `DISCORD_WEBHOOK_URL`.
- **Telegram (Notifikasi Darurat)**: isi `TELEGRAM_BOT_TOKEN` dan `TELEGRAM_CHAT_ID`.
- **WhatsApp (Peringatan Darurat 1 Arah)**: isi `CALLMEBOT_PHONE` dan `CALLMEBOT_APIKEY`.

Jika tidak dipakai, cukup biarkan kosong.

---

## Keamanan & Privasi

File berikut sudah otomatis diblokir oleh `.gitignore` agar tidak pernah ikut ter-upload ke GitHub:

- `.env` (token bot, webhook, API key)
- `accounts.config.json` (daftar akun)
- `data/*-cookies.json` (cookies sesi login)
- `data/dashboard-account-settings.json` & `data/dashboard-account-stats.json` (pengaturan & statistik lokal)
- `logs/` dan profil browser Chrome lokal

Sebelum melakukan `git push` kapan saja, jalankan pengecekan keamanan:

```powershell
bun run audit:secrets
```

---

## Disclaimer & Lisensi

Alat ini dibuat untuk keperluan edukasi dan otomasi pribadi. Granblue Fantasy adalah merek dagang milik Cygames, Inc. Dengan menjalankan atau menggunakan bot ini, Anda dianggap sudah memahami seluruh konsekuensi ke depannya (termasuk pelanggaran Ketentuan Layanan game, munculnya CAPTCHA, pembatasan, hingga ban akun). **Segala hal yang terjadi sepenuhnya ditanggung sendiri oleh pengguna**; pembuat dan kontributor tidak bertanggung jawab atas segala kerugian atau sanksi akun.

Lisensi: [MIT License](./LICENSE).
