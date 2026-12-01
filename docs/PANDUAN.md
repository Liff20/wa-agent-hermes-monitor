# Panduan Pemasangan — WA Agent Hermes Monitor

Panduan ini untuk siapa pun yang baru pertama kali memakai paket ini. Ikuti berurutan; setiap langkah punya cara memeriksa bahwa langkah itu berhasil.

Estimasi waktu: **10–15 menit**, sebagian besar menunggu scan QR.

---

## 0. Isi paket

```
wa-agent-hermes-monitor/
├── bridge.mjs            # proses utama: menyambung WhatsApp + menyimpan pesan
├── digest.mjs            # membuat ringkasan untuk satu rentang waktu
├── send-report.sh        # mengirim laporan ke WhatsApp sendiri
├── doctor.sh             # cek kesehatan sistem
├── config.example.json   # contoh konfigurasi (copy jadi config.json)
├── README.md             # dokumentasi teknis lengkap
├── docs/PANDUAN.md       # file ini
├── docs/PROMPT-SETUP.md  # prompt siap pakai kalau mau diserahkan ke agen AI
└── package.json          # daftar dependensi
```

Yang **tidak** ada di dalam paket (dan memang tidak boleh dibagikan): folder `auth/`, `store.db`, `config.json`, `groups.json`, `logs/`, `reports/`. Itu berisi kredensial dan isi percakapan.

---

## 1. Yang dibutuhkan

| Kebutuhan | Keterangan |
|---|---|
| **Node.js 22 atau lebih baru** | cek dengan `node -v`. Kalau belum ada: unduh dari nodejs.org (LTS) atau `brew install node` |
| macOS atau Linux | Windows belum diuji |
| Akun WhatsApp | akun yang chat-nya mau dipantau. Satu akun = satu instance |
| HP untuk scan QR | hanya sekali di awal |

Tidak perlu browser tambahan, tidak perlu Chromium, tidak perlu API key WhatsApp.

---

## 2. Pasang

Buka **Terminal**, lalu:

```bash
cd ~/Downloads                       # atau folder tempat kamu mengekstrak paket
unzip wa-agent-hermes-monitor.zip
cd wa-agent-hermes-monitor

npm install                          # mengunduh 2 dependensi (Baileys + qrcode)
cp config.example.json config.json   # konfigurasi awal
mkdir -p auth logs reports
```

**Cek berhasil:** `npm install` selesai tanpa error merah, dan `ls` menampilkan `node_modules`.

---

## 3. Tautkan WhatsApp (sekali saja)

```bash
node bridge.mjs
```

Biarkan terminal ini terbuka. Di log akan muncul:

```
QR page -> http://127.0.0.1:8787
QR_READY -> .../qr-latest.png
```

Buka **http://127.0.0.1:8787** di browser. Halaman itu menampilkan QR yang **diperbarui otomatis setiap 2 detik**, jadi tidak akan kedaluwarsa.

Di HP:
1. WhatsApp → **Pengaturan**
2. **Perangkat tertaut** → **Tautkan perangkat**
3. Scan QR di layar komputer

**Cek berhasil:** log menampilkan

```
CONNECTED as 62812xxxxxxx:12@s.whatsapp.net
groups refreshed: N
watching: group:all | community:all | channel:none | personal:none
```

Halaman QR berubah menjadi "Tertaut ✓".

> Kredensial tersimpan di `auth/`. Setelah ini kamu **tidak perlu scan lagi** — cukup jalankan bridge dan dia menyambung sendiri.

---

## 4. Atur chat yang dipantau

Edit `config.json`:

```json
{
  "watch": {
    "group":     { "mode": "all" },
    "community": { "mode": "all" },
    "channel":   { "mode": "none" },
    "personal":  { "mode": "none" }
  },
  "report_target": "self"
}
```

| mode | arti |
|---|---|
| `all` | rekam semua chat jenis itu |
| `none` | jangan rekam |
| `allow` | hanya yang namanya ada di `names: ["Nama Grup A", "Nama Grup B"]` |
| `patterns` | hanya yang namanya cocok regex di `patterns: ["BTD", "UGM[\\s\\-_]*AI"]` |

Contoh: hanya grup kerja tertentu + semua DM.

```json
{
  "watch": {
    "group":     { "mode": "patterns", "patterns": ["BTD", "AITF"] },
    "community": { "mode": "all" },
    "channel":   { "mode": "none" },
    "personal":  { "mode": "all" }
  }
}
```

Perubahan berlaku **langsung** untuk pesan berikutnya — tidak perlu restart.

⚠️ Mengaktifkan `personal` berarti isi chat pribadi tersimpan dan **ikut terkirim ke penyedia AI** jika kamu memakai laporan otomatis berbasis AI. Aktifkan kalau memang perlu.

---

## 5. Uji bahwa semuanya jalan

```bash
./doctor.sh
```

Yang harus terlihat (semua ✓):

```
✓ Node.js   : v26.x
✓ dependensi: baileys … · qrcode terpasang
✓ config    : group:all | community:all | channel:none | personal:none
✓ bridge    : berjalan (pid …)
✓ whatsapp  : tertaut · N grup
✓ database  : … pesan · … chat · … pesan hari ini
✓ heartbeat : aktif, 0 menit lalu
```

Lalu coba buat satu laporan:

```bash
node digest.mjs --label malam --plain       # ringkasan siap kirim, tanpa AI
```

Dan kirim ke WhatsApp sendiri:

```bash
node digest.mjs --label malam --plain | ./send-report.sh -
```

**Cek berhasil:** muncul `{"ok":true,...,"sent_now":1}` dan pesan masuk ke chat **"Pesan ke diri sendiri"** di WhatsApp.

---

## 6. Jadwal otomatis

Ada dua pilihan. Keduanya valid — pilih sesuai kebutuhan.

### 6a. Tanpa AI (paling sederhana)

Laporan berupa ringkasan mentah (jumlah pesan, 3 pesan terakhir per chat, daftar yang belum dijawab). Tidak butuh API key, tidak ada biaya.

Tambahkan ke crontab (`crontab -e`):

```cron
# ringkasan tiap hari jam 05.00, 16.00, 22.00
0 5  * * *  cd "$HOME/wa-agent-hermes-monitor" && node digest.mjs --label pagi --plain | ./send-report.sh - >> logs/cron.log 2>&1
0 16 * * *  cd "$HOME/wa-agent-hermes-monitor" && node digest.mjs --label sore --plain  | ./send-report.sh - >> logs/cron.log 2>&1
0 22 * * *  cd "$HOME/wa-agent-hermes-monitor" && node digest.mjs --label malam --plain | ./send-report.sh - >> logs/cron.log 2>&1
```

### 6b. Dengan AI (laporan naratif)

Laporan ditulis model bahasa: topik per grup, siapa yang perlu direspon, keputusan penting. Butuh agen yang bisa menjalankan perintah terjadwal + API key model.

Kalau memakai **Hermes Agent**, jalankan tiga hal ini lewat tool `cronjob` (satu job per jam):

| field | nilai |
|---|---|
| `schedule` | `0 5 * * *`, `0 16 * * *`, `0 22 * * *` |
| `script` | nama file di `~/.hermes/scripts/` yang memanggil `digest.mjs --label <pagi/malam/sore>` |
| `enabled_toolsets` | `["terminal"]` |
| `deliver` | `local` (laporan dikirim sendiri ke WhatsApp lewat `send-report.sh`) |
| `failure_deliver` | `origin` (kalau gagal, baru muncul di chat) |

Prompt job-nya (self-contained): *"Kamu menerima JSON digest aktivitas chat WhatsApp. Tulis laporan Bahasa Indonesia: ringkas topik per chat, bagian **PERLU DIJAWAB** (nama + chat + inti + jam), info penting, maksimal 3500 karakter, format WhatsApp. Simpan ke `reports/`, kirim dengan `./send-report.sh <file>`, pastikan output `"ok": true`. Kalau tidak ada pesan, laporkan tidak ada aktivitas."*

---

## 7. Supaya tetap hidup

### macOS

Buat `~/Library/LaunchAgents/com.<nama>.wa-monitor.plist`:

```xml
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>com.<nama>.wa-monitor</string>
  <key>ProgramArguments</key>
  <array>
    <string>/usr/local/bin/node</string>
    <string>/Users/<nama>/wa-agent-hermes-monitor/bridge.mjs</string>
  </array>
  <key>WorkingDirectory</key><string>/Users/<nama>/wa-agent-hermes-monitor</string>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>ThrottleInterval</key><integer>20</integer>
  <key>StandardOutPath</key><string>/Users/<nama>/wa-agent-hermes-monitor/logs/launchd.out.log</string>
  <key>StandardErrorPath</key><string>/Users/<nama>/wa-agent-hermes-monitor/logs/launchd.err.log</string>
</dict></plist>
```

Ganti `<nama>` dan path `node` (cek dengan `which node`), lalu:

```bash
launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/com.<nama>.wa-monitor.plist
launchctl print gui/$(id -u)/com.<nama>.wa-monitor | grep -E 'state|pid'
```

`state = running` + ada `pid` = berhasil.

### Linux (systemd)

```ini
# ~/.config/systemd/user/wa-monitor.service
[Unit]
Description=WA Agent Hermes Monitor
After=network-online.target

[Service]
WorkingDirectory=%h/wa-agent-hermes-monitor
ExecStart=/usr/bin/node %h/wa-agent-hermes-monitor/bridge.mjs
Restart=always
RestartSec=10

[Install]
WantedBy=default.target
```

```bash
systemctl --user daemon-reload && systemctl --user enable --now wa-monitor
loginctl enable-linger "$USER"
```

---

## 8. Perintah harian yang sering dipakai

| Mau apa | Perintah |
|---|---|
| Cek kesehatan | `./doctor.sh` |
| Lihat status koneksi | `curl -s http://127.0.0.1:8787/status` |
| Ringkasan hari ini | `node digest.mjs --from "2026-12-01 00:00" --plain` |
| Ringkasan 24 jam | `node digest.mjs --label sore --plain` |
| Data mentah (JSON) | `node digest.mjs --label malam` |
| Kirim file ke WhatsApp | `./send-report.sh laporan.md` |
| Matikan sementara | `touch .pause` (lalu `pkill -f bridge.mjs`) |
| Nyalakan lagi | `rm .pause` (lalu jalankan/`launchctl start` lagi) |
| Lihat log | `tail -30 logs/bridge.log` |

`--label`: `pagi` (sejak 22:00 kemarin), `sore` (24 jam terakhir), `malam` (sejak 16:00 hari ini).

### Tanya bot langsung dari WhatsApp

Bot juga bisa dimintai rekap lewat chat **"Pesan ke diri sendiri"** (chat pribadi dengan nomor sendiri) — cukup kirim teks biasa. **Tidak perlu garis miring**, tapi `/rekap` juga diterima (huruf besar/kecil sama saja):

| Kirim | Balasan |
|---|---|
| `rekap` | ringkasan hari ini: per chat, jumlah pesan, siapa yang belum dijawab |
| `rekap kemarin` | ringkasan hari sebelumnya |
| `rekap 24` | 24 jam terakhir |
| `rekap pagi` / `sore` / `malam` | sesuai jendela laporan |
| `file` / `file kemarin` | berkas yang dikirim di chat (lihat §8b) |
| `agenda` | acara terdeteksi dari pesan, siap ditautkan ke kalender |
| `agenda simpan` | kirim acara (yang tanggal+jamnya jelas) ke Google Calendar |
| `status` | kondisi koneksi, heartbeat, jumlah pesan |
| `bantuan` | daftar perintah |

**Hanya pesan dari akunmu sendiri yang dijawab** — bot tidak akan pernah membalas orang lain, jadi tidak bisa dipakai orang luar untuk mengorek isi chat.

Matikan fitur ini dengan `"commands": false` di `config.json` (berlaku langsung, tanpa restart).

Balasan memakai format `--plain` — cepat dan tanpa biaya AI. Untuk ringkasan naratif (topik, keputusan, siapa yang perlu direspon), tetap pakai jadwal laporan di §6b.

### 8b. Lampiran: dikumpulkan otomatis

Setiap dokumen/gambar/video/audio yang masuk diunduh dan disimpan:

```
~/Documents/WA Files/2026-12-01/<Nama Chat>/<jam>-<pengirim>-<namafile>
```

Atur di `config.json`:

```json
"files": {
  "enabled": true,
  "dir": "~/Documents/WA Files",
  "max_mb": 100,
  "types": ["document", "image", "video", "audio"],
  "org": "date"
}
```

- `org: "date"` → subfolder per tanggal lalu per chat. `"flat"` → semua langsung di `dir`.
- `max_mb` mencegah unduhan besar tak sengaja.
- Berlaku untuk pesan **baru**; lampiran lama tidak bisa ditarik ulang.
- Cek lewat WhatsApp: `file` atau `file kemarin`.

### 8c. Agenda → Google Calendar

`events.mjs` membaca pesan dan mengekstrak acara (tanggal + jam + kata kunci seperti rapat/undangan/workshop). Ini cocok untuk pertanyaan "ada acara apa minggu ini".

```bash
node events.mjs --days 5                 # lihat kandidat (JSON)
node events.mjs --days 5 --ics agenda.ics # ekspor file .ics (impor manual)
node events.mjs --days 5 --push           # kirim ke Google Calendar
```

Lewat WhatsApp: `agenda` untuk melihat, `agenda simpan` untuk mengirim. Hanya acara bertanda 🟢 (tanggal **dan** jam jelas) yang dikirim — yang 🟡 dilewati supaya kalender tidak penuh tebakan.

Syarat: token Google sudah terpasang (`~/.hermes/google_token.json`). Kalau belum, jalankan setup skill `google-workspace` sekali.

---

## 9. Keamanan & privasi — baca sebelum dipakai

1. **`auth/` setara kata sandi akun.** Siapa pun yang memegang folder itu bisa mengakses WhatsApp-mu. Jangan pernah dibagikan, di-zip, atau di-upload.
2. **`store.db` berisi seluruh isi percakapan** yang terekam. Perlakukan seperti dokumen rahasia. Hapus berkala kalau tidak perlu:
   ```bash
   sqlite3 store.db "DELETE FROM messages WHERE ts < (strftime('%s','now')-30*86400)*1000;"  # simpan 30 hari terakhir
   ```
3. **Laporan berbasis AI mengirim isi chat** (jendela waktu laporan) ke penyedia model. Kalau tidak boleh, pakai mode `--plain` (6a) atau model lokal.
4. **Ini klien tidak resmi** (WhatsApp Web). Risiko pembatasan akun rendah tapi bukan nol. Aman untuk **membaca**; **jangan** dipakai mengirim pesan massal.
5. Semua data tinggal di komputermu. Tidak ada server pihak ketiga selain penyedia model (kalau 6b dipakai).

---

## 10. Kalau ada masalah

| Gejala | Penyebab | Solusi |
|---|---|---|
| `Couldn't Link Device` | QR sudah kedaluwarsa | pakai halaman `http://127.0.0.1:8787`, jangan gambar statis |
| `405 Connection Failure` muncul **sebelum** QR dibuat | Versi protokol klien usang — WhatsApp menolak handshake kalau versi di bawah minimum | Sejak v1.1.1 bridge otomatis memakai versi live (`WA version (live): …` di log). Kalau log menunjukkan `fallback`, cek koneksi internet lalu jalankan ulang |
| `405` tetap muncul walau versi live dipakai, sesi baru, dan jaringan berbeda | Akun diblokir untuk pendaftaran perangkat tertaut | Tes: tautkan `web.whatsapp.com` di browser mesin yang sama. Kalau browser berhasil → laporkan sebagai bug klien. Kalau browser juga gagal → tunggu 24–72 jam, atau pakai nomor lain untuk bot |
| `428` berulang tanpa QR | handshake ditolak | restart sekali; kalau berulang, tunggu 15 menit |
| `440` berulang | dua proses memakai `auth/` sama | `pgrep -fl bridge.mjs` → sisakan satu proses |
| `515` sekali saat connect | normal setelah pairing | abaikan |
| `401` / `loggedOut` | perangkat di-unlink dari HP | `rm -rf auth`, jalankan lagi, scan QR baru |
| Laporan bilang "tidak ada aktivitas" padahal ramai | bridge mati / komputer tidur | cek `./doctor.sh`; lihat `coverage_warning` di laporan |
| Nama pengirim jadi nomor | nama kontak tidak ikut sinkronisasi riwayat | normal; nama terkumpul seiring waktu |
| `EADDRINUSE :8787` | dua instance | matikan yang satu, atau ubah `PORT` di `bridge.mjs` |

---

## 11. FAQ

**Ganti nomor WhatsApp?** Hapus `auth/`, jalankan bridge, scan QR dengan nomor baru. Riwayat lama tetap di database (tercampur) — kalau mau bersih, ganti `store.db` juga.

**Beberapa akun sekaligus?** Buat folder instance terpisah (copy paketnya), ubah `PORT` di `bridge.mjs` untuk tiap instance, dan pakai `auth/` masing-masing. Satu akun satu folder.

**Menghapus semua data?** `rm -rf auth store.db* reports/ logs/` lalu mulai dari langkah 3.

**Berhenti permanen?** Linux: `systemctl --user disable --now wa-monitor`. macOS: `launchctl bootout gui/$(id -u)/com.<nama>.wa-monitor` lalu hapus file plist-nya. Jangan lupa **Log out** perangkat bot dari menu Perangkat Tertaut di HP.

**Windows?** Belum diuji. Bagian Node kemungkinan jalan; launchd/systemd harus diganti Task Scheduler.

---

## 12. Bantuan lebih lanjut

- Dokumentasi teknis lengkap: `README.md` (arsitektur, skema database, API, roadmap)
- Masalah & fitur: buka issue di repo GitHub-nya
- Kalau kamu memakai agen AI, serahkan pemasangan lewat `docs/PROMPT-SETUP.md` — prompt-nya sudah memandu agen dari clone sampai laporan pertama terkirim.
