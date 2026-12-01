# WhatsApp Group Monitor

Bot monitoring grup WhatsApp: merekam pesan grup secara real-time ke database lokal, lalu mengirim laporan terjadwal (apa yang dibahas, siapa yang perlu direspon) ke WhatsApp pemilik akun atau ke chat Hermes.

Dibangun tanpa WhatsApp Business API — perangkat ditautkan sebagai **WhatsApp Web** memakai [Baileys](https://github.com/WhiskeySockets/Baileys). Tidak butuh browser, tidak butuh Chromium.

```
┌──────────────┐   linked device   ┌──────────────────┐   SQLite    ┌──────────────┐
│ WhatsApp HP  │ ────────────────► │  bridge.mjs      │ ──────────► │  store.db    │
│ (akun user)  │   pesan grup      │  (proses hidup)  │             │  messages    │
└──────────────┘                   │  + HTTP :8787    │             │  chats       │
                                   └────────┬─────────┘             │  contacts    │
                                            │ kirim laporan          │  outbox      │
                                            ▼                        └──────┬───────┘
                                   ┌──────────────────┐                     │ query
                                   │ WhatsApp         │              ┌──────▼───────┐
                                   │ "Pesan ke diri"  │ ◄────────────│  digest.mjs  │
                                   └──────────────────┘   POST /send │  (JSON)      │
                                                                     └──────┬───────┘
                                                                            │ stdout
                                                                     ┌──────▼───────┐
                                                                     │ Hermes cron  │
                                                                     │ (LLM → teks) │
                                                                     └──────────────┘
```

---

## Arsitektur

Sistem ini **tiga proses/komponen terpisah yang saling lepas** (loosely coupled). Tidak ada satu pun yang saling memanggil secara langsung lewat kode; semuanya berkomunikasi lewat **SQLite** dan **HTTP lokal**. Konsekuensinya: bridge boleh mati tanpa membuat penjadwal ikut mati, dan bagian laporan bisa diganti tanpa menyentuh perekam.

### Komponen

| Komponen | Berkas | Proses | Tanggung jawab | Boleh mati? |
|---|---|---|---|---|
| **Bridge** | `bridge.mjs` | satu proses Node, hidup terus | socket WhatsApp, menulis setiap pesan grup ke DB, HTTP `:8787` (QR/status/send), outbox, heartbeat | ya — pesan baru hilang sampai hidup lagi |
| **Penyimpanan** | `store.db` | dibuka dua proses (WAL) | satu-satunya titik temu antar-komponen | tidak — ini state sebenarnya |
| **Digest** | `digest.mjs` | proses pendek, sekali jalan | membaca DB untuk satu rentang waktu → JSON (transcript, peserta, pertanyaan belum dijawab, peringatan cakupan) | ya — tidak dipanggil, tidak ada laporan |
| **Penjadwal** | Hermes cron | mengikuti gateway | memicu digest pada jam tertentu, meneruskan JSON ke LLM, menyimpan teks laporan | ya — jadwal terlewat (menyusul saat hidup) |
| **Pengirim** | `send-report.sh` → `POST /send` | bagian dari bridge | menaruh laporan di `outbox` lalu mengirim ke WhatsApp | tidak bisa tanpa bridge |

### Alur A — perekaman (selalu berjalan)

```
WhatsApp server
   │  (socket terenkripsi, perangkat tertaut)
   ▼
bridge.mjs  ── messages.upsert ──►  filter: jenis chat diizinkan config + cocok aturan
   │                                      │
   │                                      ├─ nama pengirim: metadata grup → contacts → pushName
   │                                      └─ INSERT OR IGNORE ke messages (id pesan = idempotensi)
   ▼
store.db  ◄── juga: contacts.upsert, messaging-history.set (backfill), refresh metadata tiap 30 menit
```

Tiga detail yang menentukan keandalan:

1. **Idempotensi lewat `messages.id`** — WhatsApp bisa mengirim ulang stanza yang sama (reconnect, history sync, `append`). `INSERT OR IGNORE` membuat duplikat tidak mungkin.
2. **Nama pengirim diselesaikan berlapis** — metadata grup → tabel `contacts` → `pushName` pesan → nomor telepon. Di era LID, `participant.id` bukan nomor telepon; nomor diambil dari `phoneNumber`.
3. **Backfill hanya saat tautan** — `messaging-history.set` membawa bundel riwayat yang dikirim WhatsApp ketika perangkat baru dipasangkan. Setelah itu tidak ada cara meminta ulang rentang tanggal tertentu (`fetchMessageHistory` butuh id pesan sebagai jangkar).

### Alur B — pelaporan (terjadwal)

```
cron 16:00
   │  menjalankan script wrapper
   ▼
digest.mjs --label sore
   │  1. hitung jendela dari ANCHOR JAM DINDING (bukan "terakhir jalan")
   │  2. query messages + chats + contacts dalam jendela
   │  3. hitung "belum dijawab": pesan masuk setelah pesan terakhir SAYA (from_me)
   │  4. cek heartbeat → coverage_warning kalau monitoring bolong
   ▼
JSON (stdout, tidak ditulis ke disk)
   │  disuntikkan sebagai konteks ke prompt cron
   ▼
LLM (DeepSeek/OpenAI/dll)
   │  menulis laporan Bahasa Indonesia + memutuskan apa yang mendesak
   ▼
reports/<label>-<tanggal>.md
   │  ./send-report.sh
   ▼
POST /send  ──► outbox (SQLite) ──► terkirim saat connected
```

Empat keputusan desain di jalur ini, dan alasannya:

| Keputusan | Alasan |
|---|---|
| Jendela waktu dari **anchor jam dinding** (16:00 kemarin, 22:00, dst.) | Kalau start dihitung dari "last run", satu kali job gagal/tertunda akan diam-diam memakan atau menggandakan berjam-jam pesan. Anchor membuat setiap run idempoten. |
| **`from_me` dihitung di SQL, bukan oleh LLM** | "Siapa yang masih menunggu jawaban" adalah pertanyaan deterministik. Menyerahkannya ke LLM berarti bisa salah hitung dan tidak bisa diuji. |
| Laporan disimpan ke **file dulu**, lalu dikirim | Kalau pengiriman gagal, isi laporan tidak hilang; tinggal kirim ulang. Arsipnya juga jadi jejak audit. |
| Kirim lewat **`outbox`**, bukan langsung dari proses cron | Bridge bisa sedang mati saat laporan dibuat (Mac tidur). Outbox membuat pengiriman tertunda, bukan hilang. |

### Batas privasi — apa yang keluar dari mesin ini

Ini penting kalau dipakai untuk orang lain:

| Data | Tinggal di mesin | Dikirim keluar | Ke mana |
|---|---|---|---|
| Seluruh isi pesan (`store.db`) | ✅ | ❌ | — |
| Kredensial sesi (`auth/`) | ✅ | ❌ | — |
| **Transkrip jendela laporan (JSON digest)** | — | ✅ | penyedia LLM yang dipakai (DeepSeek/OpenAI/…) saat job cron jalan |
| Teks laporan final | ✅ (di `reports/`) | ✅ | WhatsApp (chat pribadi pemilik akun) |

Artinya: **isi percakapan grup yang masuk laporan ikut terkirim ke penyedia model.** Kalau itu tidak bisa diterima, matikan lapisan LLM (pakai `digest.mjs` mentah saja) atau pakai model lokal.

### Siklus hidup bridge

```
        start
          │
          ▼
     connecting ──qr──► QR ditampilkan (halaman :8787)
          │                      │ discan
          │                      ▼
          │                   open  ──► refresh grup, flush outbox, heartbeat tiap 60 dtk
          │                      │
          │                      │ close
          ▼                      ▼
     close(code) ◄──────────────┘
          │  408/428/440/515 → reconnect (backoff 3s → 60s)
          │  loggedOut       → hapus auth/, mulai dari QR lagi
          ▼
     (tidur, tunggu timer)
```

Kode yang akan muncul di `logs/bridge.log`:

| Kode | Arti | Tindakan |
|---|---|---|
| `515` | restart setelah pairing berhasil | normal, abaikan |
| `408` | timeout / koneksi diambil alih | reconnect otomatis |
| `440` | **sesi bentrok** — dua proses memakai `auth/` sama | matikan duplikat (`pgrep -fl bridge.mjs`) |
| `428` | handshake ditolak | restart sekali; kalau berulang, cek versi live di log |
| `405` | versi protokol usang **atau** akun diblokir untuk perangkat tertaut baru | sejak v1.1.1 versi live dipakai otomatis; kalau tetap, tes link lewat browser |
| `401`/`loggedOut` | perangkat di-unlink dari HP | scan QR ulang |

### Model konkurensi

- Satu event loop Node; semua penulisan DB terjadi di handler socket (sinkron, cepat, `INSERT OR IGNORE`).
- **Satu bridge per folder `auth/`** — aturan keras. Dua proses = perang sesi (`440`).
- `digest.mjs` membuka DB mode baca-tulis dalam mode WAL, jadi bisa membaca saat bridge menulis tanpa saling mengunci.
- Semua waktu disimpan sebagai epoch milidetik UTC; penggeseran ke WIB dilakukan saat **menampilkan**, bukan saat menyimpan.

### Titik ekstensi

| Mau menambah | Sentuh apa | Jangan sentuh |
|---|---|---|
| Sumber pesan lain (Telegram, Slack) | komponen baru yang menulis ke `store.db` dengan skema sama | `bridge.mjs` |
| Format laporan lain (PDF, Notion, Sheets) | tahap setelah LLM menulis | `digest.mjs` |
| Ringkasan tanpa LLM | konsumen baru atas JSON `digest.mjs` | skema DB |
| Multi-akun | satu folder `instances/<nama>/` + port berbeda | kontrak `/status` dan `/send` |

Kontrak yang sebaiknya dijaga: **skema tabel**, **bentuk JSON `digest.mjs`**, dan **endpoint `/status` + `/send`**. Tiga hal itu adalah API internal sistem ini.

---

## 1. Prasyarat

| Kebutuhan | Versi / catatan |
|---|---|
| Node.js | **22+** (memakai `node:sqlite` bawaan, tanpa kompilasi native) |
| npm | ikut Node |
| OS | macOS / Linux. Windows belum diuji |
| Akun WhatsApp | akun yang grupnya mau dipantau (scan QR sekali) |
| Hermes Agent | opsional tapi disarankan — untuk ringkasan LLM + penjadwalan |

Dependensi npm hanya dua: `@whiskeysockets/baileys` dan `qrcode`.

---

## 2. Instalasi

> **Menyerahkan pemasangan ke agen AI?** Pakai [`docs/PROMPT-SETUP.md`](docs/PROMPT-SETUP.md) — prompt siap copy-paste yang memandu agen dari clone sampai laporan pertama terkirim.
>
> **Baru pertama kali dan ingin langkah yang lebih pelan?** Ikuti [`docs/PANDUAN.md`](docs/PANDUAN.md): pasang, tautkan, atur chat, jadwalkan, sampai troubleshooting.

```bash
git clone <repo-ini> whatsapp-monitor
cd whatsapp-monitor
npm install
mkdir -p auth logs reports
cp config.example.json config.json
```

Struktur folder yang dipakai:

```
whatsapp-monitor/
├── bridge.mjs          # proses utama: socket WhatsApp + HTTP server + penulis DB
├── db.mjs              # skema SQLite + helper query
├── digest.mjs          # pembuat JSON laporan untuk satu rentang waktu
├── digest-run.sh       # wrapper cron → digest.mjs
├── send-report.sh      # kirim file laporan ke WhatsApp lewat bridge
├── doctor.sh           # cek kesehatan sistem
├── doctor-db.mjs       # bagian database dari doctor.sh
├── docs/PROMPT-SETUP.md # prompt copy-paste untuk memasang lewat agen AI
├── config.json         # grup yang dipantau (jangan di-commit)
├── auth/               # kredensial hasil scan QR (JANGAN di-commit, jangan dibagikan)
├── store.db            # database pesan (jangan di-commit)
├── groups.json         # cache daftar grup (dibuat otomatis)
├── logs/bridge.log     # log bridge
└── reports/            # arsip laporan yang pernah dikirim
```

---

## 3. Menautkan perangkat (sekali saja)

```bash
node bridge.mjs
```

Bridge akan menulis QR ke `qr-latest.png` dan menyajikan **halaman QR live** di:

**http://127.0.0.1:8787**

Halaman itu me-refresh QR setiap 2 detik, jadi tidak akan kedaluwarsa saat discan. Di HP:

1. WhatsApp → **Pengaturan** → **Perangkat tertaut**
2. **Tautkan perangkat**
3. Scan QR di halaman browser

Berhasil ditandai di log dengan `CONNECTED as <nomor>:<device>@s.whatsapp.net`, dan halaman berubah menjadi "Tertaut ✓".

> **Kenapa halaman web, bukan gambar di chat?** Kode QR WhatsApp hanya hidup ±20 detik. Gambar statis hampir selalu kedaluwarsa sebelum sempat discan — hasilnya pesan "Couldn't Link Device".

Kredensial tersimpan di `auth/`. Setelah ada isinya, bridge tidak perlu scan lagi — cukup dijalankan dan ia reconnect sendiri.

---

## 4. Konfigurasi — `config.json`

```json
{
  "watch": {
    "group":     { "mode": "patterns", "patterns": ["BTD", "UGM[\\s\\-_]*AI", "UGMAI", "AITF"] },
    "community": { "mode": "all" },
    "channel":   { "mode": "all" },
    "personal":  { "mode": "all" }
  },
  "report_target": "self"
}
```

Empat jenis chat yang dikenali, berdasarkan JID-nya:

| Jenis | Sumber | JID |
|---|---|---|
| `group` | grup biasa | `…@g.us` |
| `community` | grup di bawah komunitas (punya `linkedParent`) | `…@g.us` |
| `channel` | WhatsApp Channel / newsletter | `…@newsletter` |
| `personal` | chat 1-on-1 | `…@s.whatsapp.net`, `…@lid` |

Status/story (`status@broadcast`) **tidak pernah** direkam.

Tiap jenis punya aturan sendiri, `mode`-nya salah satu dari:

| `mode` | Arti |
|---|---|
| `"all"` | rekam semua chat jenis itu |
| `"none"` | jangan rekam (default aman untuk `channel` & `personal`) |
| `"allow"` | rekam yang namanya persis ada di `names: [...]` |
| `"patterns"` | rekam yang namanya cocok regex di `patterns: [...]` |

Contoh-contoh:

```jsonc
// semua grup + semua DM, channel diabaikan
{ "watch": { "group": {"mode":"all"}, "community": {"mode":"all"},
             "channel": {"mode":"none"}, "personal": {"mode":"all"} } }

// hanya 3 orang tertentu yang DM-nya direkam
{ "watch": { "group": {"mode":"all"}, "personal":
             { "mode":"allow", "names":["Bu Rustanti - Sekretariat UGM [TURT]", "dedieko"] } } }
```

Format lama (`groups` / `patterns` di level atas) **masih didukung**: otomatis dipetakan ke `watch.group` dan `watch.community`, sedangkan `channel`/`personal` dimatikan — supaya config lama tidak tiba-tiba merekam DM.

Daftar grup yang terdeteksi ada di `groups.json` (dibuat otomatis saat connect, berisi `jid`, `name`, `members`). Pakai file itu untuk menyusun `patterns`.

```bash
# lihat grup yang cocok dengan pola sekarang
node -e "const g=require('./groups.json');const p=[/BTD/i,/UGM[\s\-_]*AI/i];console.log(g.filter(x=>p.some(r=>r.test(x.name))).map(x=>x.name).join('\n'))"
```

Perubahan `config.json` **langsung berlaku** untuk pesan baru (bridge membaca file setiap ada pesan). Tidak perlu restart.

> ⚠️ **Privasi:** mengaktifkan `personal` berarti isi chat pribadi ikut tersimpan di `store.db` dan ikut masuk laporan kalau ada di jendela waktu — yang berarti ikut terkirim ke penyedia LLM saat job cron berjalan. Aktifkan hanya kalau kamu memang perlu, dan pertimbangkan `"mode":"allow"` untuk daftar orang tertentu saja.

---

## 5. Perintah harian

```bash
# laporan siap pakai untuk jendela waktu standar
node digest.mjs --label sore      # 24 jam terakhir (ancor 16:00 kemarin)
node digest.mjs --label malam     # sejak 16:00 hari ini
node digest.mjs --label pagi      # sejak 22:00 kemarin

# jendela bebas (WIB). Format: "YYYY-MM-DD HH:MM"
node digest.mjs --from "2026-11-04 06:00" --to "2026-11-04 17:00"

# simpan ke file + batasi panjang tiap pesan
node digest.mjs --label malam --out /tmp/digest.json --max-chars 300
```

Output: JSON ke stdout (`window`, `total_messages`, per grup `transcript`, `participants_active`, `questions_after_my_last_message`, `mentions_of_me`, `my_last_message_at`, `unanswered_count`, ditambah `coverage_warning`).

Kirim teks/file ke WhatsApp pemilik akun:

```bash
./send-report.sh reports/rekap.md      # {"ok":true,"queued_id":3,"sent_now":1}
```

**Perintah lewat WhatsApp.** Bot menjawab pesan yang kamu kirim di chat "Pesan ke diri sendiri" (hanya dari akun sendiri); tanpa atau dengan garis miring sama saja (`rekap` = `/rekap`): `rekap`, `rekap kemarin`, `rekap 24`, `rekap pagi|sore|malam`, `file`, `agenda`, `status`, `bantuan`. Matikan dengan `"commands": false` di `config.json`. Balasannya memakai format `--plain` (tanpa LLM).

### Lampiran otomatis

Media yang masuk diunduh dan disimpan ke folder berkas — struktur default:

```
~/Documents/WA Files/<YYYY-MM-DD>/<Nama Chat>/<jam>-<pengirim>-<namafile>
```

```json
"files": {
  "enabled": true,
  "dir": "~/Documents/WA Files",
  "max_mb": 100,
  "types": ["document", "image", "video", "audio"],
  "org": "date"
}
```

`org`: `date` (per tanggal lalu per chat) atau `flat` (semua di satu folder). Metadata tersimpan di tabel `files`; laporan harian menampilkan bagian **📎 Berkas**, dan perintah WhatsApp `file` / `file kemarin` menampilkannya.

Hanya berlaku untuk pesan **baru** — lampiran lama tidak bisa diunduh ulang karena WhatsApp tidak menyimpan kunci dekripsinya.

### Agenda & Google Calendar

`events.mjs` mengekstrak acara dari pesan secara **deterministik** (regex tanggal/jam + kata kunci acara), bukan tebakan LLM:

```bash
node events.mjs --days 5              # kandidat 5 hari terakhir → JSON
node events.mjs --ics agenda.ics      # sekaligus tulis file .ics
node events.mjs --days 5 --push       # kirim yang confidence "tinggi" ke Google Calendar
node events.mjs --days 5 --push --all # sertakan yang jamnya belum pasti
```

Lewat WhatsApp: `agenda` (daftar kandidat) dan `agenda simpan` (kirim ke Google Calendar, hanya yang 🟢).

Push memakai token OAuth Hermes (`~/.hermes/google_token.json`) lewat skill `google-workspace`; tidak ada event ganda karena pasangan `start|judul` dicatat di tabel `state`.

Cek kesehatan:

```bash
./doctor.sh
curl -s http://127.0.0.1:8787/status   # {"connected":true,"groups":151,...}
```

---

## 6. Menjadwalkan laporan otomatis

Bagian ini memakai Hermes (LLM menulis ringkasan dari JSON digest). Tiga komponen:

**a. Wrapper per jadwal** — di `~/.hermes/scripts/` (path absolut tidak boleh ada spasi kosong di nama file):

```bash
#!/bin/bash
exec "/path/ke/whatsapp-monitor/digest-run.sh" sore
```

**b. Cron job** — dibuat lewat tool `cronjob` Hermes, satu job per jam laporan:

| Field | Nilai |
|---|---|
| `schedule` | `0 16 * * *` (16:00), `0 22 * * *`, `0 5 * * *` |
| `script` | `wa-digest-sore.sh` — **nama file saja**, relatif ke `~/.hermes/scripts/` |
| `enabled_toolsets` | `["terminal"]` |
| `deliver` | `local` (laporan dikirim sendiri ke WhatsApp lewat `send-report.sh`) |
| `failure_deliver` | `origin` (kalau gagal, baru muncul di chat Hermes) |

**c. Prompt job** (self-contained, cron tidak punya konteks chat). Inti yang harus ada:

> Kamu menerima JSON digest aktivitas grup WhatsApp. Tulis laporan dalam Bahasa Indonesia:
> (1) per grup, ringkas topik yang dibahas; (2) `PERLU KAMU RESPON` — nama orang + grup + inti pertanyaan + jam, dari `questions_after_my_last_message` dan `mentions_of_me`; (3) info/keputusan penting; (4) hal tidak mendesak. Maksimal 3500 karakter, format WhatsApp.
> Simpan ke `reports/<label>-YYYYMMDD-HHMM.md`, lalu kirim dengan `./send-report.sh <file>` dan pastikan outputnya `"ok": true`. Jangan mengarang: kalau `total_messages` 0, laporkan tidak ada aktivitas.
> Jawaban akhir: satu baris status.

> ⚠️ **Model cron mengikuti `model.default` di config Hermes, bukan model chat.** Kalau default menunjuk model yang tidak dilayani provider (mis. `anthropic/claude-opus-4.6` tapi yang ada hanya key DeepSeek), job gagal dengan `HTTP 400: The supported API model names are ...`. Cek dengan `hermes config get model.default`, perbaiki lewat `hermes config set model.default <model-valid>`.

---

## 7. Supaya tetap hidup (persistence)

Ada tiga lapisan yang harus hidup bersamaan:

| Lapisan | Kalau mati | Cara menjaganya |
|---|---|---|
| **Bridge** | tidak ada pesan terekam | launchd/systemd (di bawah) |
| **Gateway Hermes** | cron tidak menembak | `hermes gateway install` |
| **Mesin** | tidak merekam saat tidur | `caffeinate -s` / `pmset` |

### macOS — LaunchAgent

Buat `~/Library/LaunchAgents/com.hermes.whatsapp-monitor.plist` (`ProgramArguments` berisi path absolut `node` dan `bridge.mjs`, `RunAtLoad` + `KeepAlive` true, `WorkingDirectory` = folder proyek), lalu:

```bash
launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/com.hermes.whatsapp-monitor.plist
launchctl print gui/$(id -u)/com.hermes.whatsapp-monitor | grep -E 'state|pid'
```

`state = running` + ada `pid` berarti berhasil. Karena `KeepAlive`, bridge otomatis dihidupkan ulang kalau crash **dan** otomatis jalan saat login.

> Kalau memasang dari dalam sesi Hermes, `launchctl bootstrap` diblokir (proteksi restart-loop gateway). Jalankan dari Terminal.app.

### Linux — systemd (contoh)

```ini
# ~/.config/systemd/user/whatsapp-monitor.service
[Unit]
Description=WhatsApp Group Monitor
After=network-online.target

[Service]
WorkingDirectory=/path/ke/whatsapp-monitor
ExecStart=/usr/bin/node /path/ke/whatsapp-monitor/bridge.mjs
Restart=always
RestartSec=10
Environment=TZ=Asia/Jakarta

[Install]
WantedBy=default.target
```

```bash
systemctl --user daemon-reload && systemctl --user enable --now whatsapp-monitor
loginctl enable-linger "$USER"     # agar tetap jalan walau tidak login
```

---

## 8. Skema database (`store.db`)

```sql
messages(id PRIMARY KEY, chat_jid, chat_name, chat_type, sender_jid, sender_name,
         ts, body, kind, quoted_id, from_me)
chats(jid PRIMARY KEY, name, is_group, chat_type, seen_at)
participants(group_jid, jid, name, phone, updated)   -- PK (group_jid, jid)
contacts(id PRIMARY KEY, name, notify, lid, phone, updated)
outbox(id INTEGER PK AUTOINCREMENT, jid, text, created, sent_at)
state(key PRIMARY KEY, value)
```

Catatan desain:

- `messages.id` = id pesan WhatsApp, `INSERT OR IGNORE` → replay/duplikat aman.
- `from_me` adalah kunci untuk menghitung "siapa yang masih menunggu jawaban" tanpa LLM.
- `state` menyimpan `my_jid`, `last_connect`, `heartbeat`. **Heartbeat** dipakai digest untuk membedakan "hari sepi" dari "monitoring mati".
- `outbox` = antrean keluar. Laporan yang dibuat saat bridge mati tetap terkirim setelah reconnect.
- `ts` dalam milidetik Unix. Tampilan waktu memakai offset eksplisit UTC+7 (WIB), tidak bergantung timezone mesin.

---

## 9. API bridge (`http://127.0.0.1:8787`)

| Endpoint | Fungsi |
|---|---|
| `GET /` | halaman QR live + status |
| `GET /qr.png` | PNG QR terbaru (di-generate ulang tiap request, `no-store`) |
| `GET /status` | `{connected, qr_available, groups, last_connect}` |
| `POST /send` | kirim teks. Body boleh JSON `{"text":"...","jid":"..."}` atau teks biasa. Default `jid` = chat pribadi pemilik akun. Balasan: `{ok, queued_id, to, sent_now, connected}` |

Server hanya listen di `127.0.0.1` — tidak terbuka ke jaringan.

---

## 10. Troubleshooting

| Gejala | Penyebab | Solusi |
|---|---|---|
| `Couldn't Link Device` | QR kedaluwarsa (±20 detik) | pakai halaman `http://127.0.0.1:8787`, bukan gambar statis |
| `DISCONNECTED code= 428` berulang, tanpa QR | handshake ditolak; pada kasus ini dipicu `syncFullHistory: true` | set `syncFullHistory: false`, tunggu ~20 detik, jalankan ulang |
| `code= 440` berulang | **dua bridge** memakai `auth/` yang sama | `pgrep -fl bridge.mjs` → sisakan satu proses |
| `code= 515` sekali saat connect | normal (restart setelah pairing) | biarkan, bridge reconnect sendiri |
| Laporan "tidak ada aktivitas" padahal grup ramai | monitoring mati / Mac tidur | cek `coverage_warning` di JSON digest; `./doctor.sh` |
| Nama pengirim muncul sebagai nomor (`+62…`) | nama kontak tidak ikut sinkronisasi riwayat; hanya pesan **live** membawa `pushName` | normal; nama terkumpul seiring waktu lewat `contacts.upsert` |
| Cron gagal `HTTP 400 ... passed anthropic/...` | `model.default` menunjuk model yang tidak dilayani provider | `hermes config set model.default <model-valid>` |
| `EADDRINUSE :8787` | bridge lama masih hidup | matikan duplikat, atau ubah `PORT` di `bridge.mjs` |
| Database terkunci | dua proses menulis `store.db` | pastikan hanya satu bridge aktif |

`./doctor.sh` memeriksa sekaligus: versi Node, dependensi, proses bridge, status socket, heartbeat, jumlah pesan, outbox yang belum terkirim.

---

## 11. Batasan & risiko

Baca ini sebelum memakainya untuk orang lain.

- **Klien tidak resmi.** Ini menautkan perangkat seperti WhatsApp Web, bukan API resmi Meta. **Risiko ban rendah tapi bukan nol.** Aman untuk *membaca*; jangan dipakai blast pesan massal dari nomor ini.
- **Hanya pesan masuk.** Riwayat sebelum perangkat ditautkan terbatas pada bundel yang dikirim WhatsApp saat pairing — tidak lengkap dan tidak bisa diminta ulang per rentang waktu.
- **Butuh mesin menyala.** Saat Mac/PC tidur atau mati, pesan yang lewat tidak terekam (sebagian kecil bisa masuk lewat history sync saat reconnect — tidak dijamin).
- **Privasi.** `store.db` berisi isi percakapan grup dan nomor peserta. Perlakukan sebagai data sensitif: jangan commit, jangan upload, enkripsi kalau disimpan lama. `auth/` setara kredensial login — siapa pun yang memegangnya bisa mengakses akun.
- **Satu bridge per akun per folder `auth/`.** Menjalankan dua proses pada `auth/` yang sama akan saling tendang (`440`).
- **Satu akun = satu folder proyek.** Untuk memantau beberapa akun, jalankan instance terpisah (lihat bagian 12).

---

## 12. Mengembangkan untuk banyak pengguna

Sasaran: satu repo yang bisa dipakai orang lain tanpa mengedit kode.

**Yang perlu diparameterkan (checklist porting):**

1. **Path proyek** — saat ini muncul di 3 tempat: plist LaunchAgent, wrapper `~/.hermes/scripts/wa-digest-*.sh`, dan prompt cron. Ganti ketiganya (atau generate lewat skrip installer).
2. **Port HTTP** — `PORT` di `bridge.mjs` (default `8787`). Wajib berbeda untuk tiap instance di satu mesin.
3. **Zona waktu** — `TZ_OFFSET_MIN` di `digest.mjs` (default `+420` = WIB).
4. **Model & bahasa laporan** — bahasa ada di prompt cron; model di config Hermes.

**Arah pengembangan yang masuk akal:**

- [ ] `install.sh` — cek Node, `npm install`, buat `config.json`, tulis plist/systemd unit, cetak langkah scan QR.
- [ ] Baca path & port dari `.env` (`MONITOR_DIR`, `PORT`, `TZ_OFFSET_MIN`) agar kode tidak perlu disentuh.
- [ ] Multi-akun: satu folder `instances/<nama>/` dengan `auth/`, `store.db`, dan port sendiri; satu supervisor.
- [ ] Ringkasan berbasis aturan untuk pengguna tanpa LLM (`--format=markdown` tanpa cron agent).
- [ ] Retensi data: hapus pesan lebih lama dari N hari (`DELETE FROM messages WHERE ts < ...`) + `VACUUM`.
- [ ] Dashboard baca-saja (HTML dari SQLite) berisi grup paling ramai dan yang belum dijawab.
- [ ] Ekspor laporan ke PDF/Notion/Sheets.
- [ ] Deteksi mention LID → nama (mapping `participants.phone` sudah tersedia).

**Kontrak yang sebaiknya dijaga saat mengembangkan:** skema tabel, bentuk JSON `digest.mjs`, dan endpoint `/status` + `/send`. Tiga hal itu yang dipakai bagian lain sistem.

---

## 13. Lisensi & kredit

MIT. Dibangun di atas [Baileys](https://github.com/WhiskeySockets/Baileys) (MIT). WhatsApp adalah merek Meta Platforms; proyek ini tidak berafiliasi dengan Meta.

> Untuk pemakai Hermes: prosedur lengkap pemasangan ini juga tersimpan sebagai skill `whatsapp-group-monitor`, sehingga bisa dipakai ulang di sesi lain.
