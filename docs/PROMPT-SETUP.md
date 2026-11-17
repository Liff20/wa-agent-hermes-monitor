# Prompt Siap Pakai — untuk orang yang baru clone repo ini

File ini berisi prompt yang bisa **di-copy-paste** ke agen AI (Hermes, Claude Code, Codex, Cursor, dll) supaya orang lain bisa memasang dan menjalankan sistem ini tanpa harus membaca seluruh README.

Ganti bagian dalam `[...]` sebelum dikirim.

---

## Versi lengkap (disarankan)

```text
Saya mau memasang WhatsApp Group Monitor dari repo
https://github.com/Liff20/wa-agent-hermes-monitor di mesin ini.

Kerjakan sampai selesai, satu langkah demi satu, dan laporkan hasil nyatanya
(setiap klaim harus disertai output perintah, jangan mengarang).

1. CEK PRASYARAT
   - `node -v` harus 22 atau lebih (butuh `node:sqlite`).
   - `git` tersedia. Catat OS-nya (macOS/Linux).
   - Kalau Node terlalu tua, hentikan dan beri saya perintah pemasangannya.

2. AMBIL KODE
   - Clone ke: [FOLDER_PROYEK, mis. ~/Documents/Local App Development/wa-agent-hermes-monitor]
   - Kalau folder tujuan sudah ada isinya, tanya saya dulu sebelum menimpa.

3. SIAPKAN DEPENDENSI
   - `npm install`
   - `cp config.example.json config.json`
   - `mkdir -p auth logs reports`

4. JALANKAN BRIDGE
   - Jalankan `node bridge.mjs` sebagai proses background yang dilacak.
   - Tunggu sampai `logs/bridge.log` berisi `QR_READY`.
   - Bridge menyediakan halaman QR live di http://127.0.0.1:8787 — buka untuk saya.

5. MINTA SAYA SCAN
   - Instruksi: WhatsApp → Pengaturan → Perangkat tertaut → Tautkan perangkat → scan.
   - Jelaskan bahwa QR hanya hidup ±20 detik, tapi halaman itu auto-refresh
     sehingga tidak akan kedaluwarsa.

6. PILIH GRUP
   - Tunggu log berisi `CONNECTED as ...` lalu `groups refreshed: N`.
   - Tampilkan daftar grup dari `groups.json` (nama + jumlah anggota).
   - Tanya chat mana yang mau dipantau, atau apakah semua grup.
   - Tulis jawabannya ke `config.json` memakai blok `watch`, per jenis chat
     (`group`, `community`, `channel`, `personal`) dengan mode `all` / `none` / `allow` / `patterns`.
     Default aman: channel & personal `none` — aktifkan hanya kalau saya minta eksplisit,
     karena isi DM akan tersimpan dan ikut terkirim ke penyedia LLM saat laporan dibuat.

7. VERIFIKASI DASAR
   - `./doctor.sh` harus menampilkan semua ✓ (bridge, whatsapp, database, heartbeat).
   - `node digest.mjs --label malam` harus mengeluarkan JSON valid, tanpa exception.

8. PASANG JADWAL LAPORAN
   - Tiga job cron, satu per jam: [JAM_LAPORAN, mis. 05:00, 16:00, 22:00] (zona waktu [ZONA, mis. Asia/Jakarta]).
   - Untuk tiap job: buat wrapper di ~/.hermes/scripts/ yang memanggil
     `digest-run.sh <label>`, set `deliver: local`, `failure_deliver: origin`,
     `enabled_toolsets: ["terminal"]`, dan prompt laporan dalam [BAHASA, mis. Bahasa Indonesia].
   - Format laporan yang saya mau:
       * ringkasan topik per grup (maks 10 grup paling ramai)
       * bagian "PERLU KAMU RESPON": nama orang + grup + inti pertanyaan + jam
         (ambil dari questions_after_my_last_message dan mentions_of_me)
       * info/keputusan penting
       * hal yang tidak mendesak
       * maksimal 3500 karakter, format WhatsApp
   - Laporan dikirim ke WhatsApp saya sendiri lewat `./send-report.sh <file>`.
   - Kalau JSON digest berisi `coverage_warning`, tulis peringatan itu di laporan.

9. PASI AUTOSTART
   - macOS: LaunchAgent dengan RunAtLoad + KeepAlive, lalu `launchctl bootstrap`.
     Kalau `launchctl` diblokir dari dalam sesi agen, berikan saya satu perintah
     untuk dijalankan sendiri di Terminal.app.
   - Linux: systemd user unit + `loginctl enable-linger`.
   - Pastikan `launchctl print` / `systemctl status` menunjukkan state running.

10. UJI TEMBAK
   - Jalankan satu job cron sekarang (aksi `run`), lalu BUKTIKAN laporan benar-benar
     masuk ke WhatsApp saya: cek output `send-report.sh` (`"ok":true`, `sent_now:1`)
     dan log bridge (`outbox sent id= ...`). Jangan berhenti di "job success".

11. RINGKASAN AKHIR
   - Folder proyek, jumlah grup dipantau, jam laporan, cara cek kesehatan,
     dan apa yang harus dilakukan kalau perlu scan ulang atau ganti grup.

ATURAN PENTING
- Jangan pernah meminta, mengetik, atau menyimpan kata sandi, PIN, atau kode 2FA saya.
  Satu-satunya langkah kredensial adalah saya scan QR sendiri.
- Jangan commit/upload `auth/`, `store.db`, `config.json`, `groups.json`, atau `reports/`
  ke repo mana pun — isinya kredensial dan isi percakapan.
- Kalau sebuah langkah gagal, laporkan error aslinya dan berhenti; jangan cari jalan pintas
  yang mengorbankan data atau keamanan.
```

---

## Versi singkat (kalau agennya sudah punya skill)

```text
Pasang WhatsApp Group Monitor dari https://github.com/Liff20/wa-agent-hermes-monitor
ke [FOLDER_PROYEK]. Ikuti skill `whatsapp-group-monitor` + README repo.

Ringkas: node 22+, npm install, jalankan bridge, saya scan QR di
http://127.0.0.1:8787, pilih grup ke config.json, verifikasi dengan ./doctor.sh,
pasang 3 cron laporan ([JAM]) yang mengirim ke WhatsApp saya lewat send-report.sh,
lalu pasang autostart (launchd/systemd).

Aturan: jangan minta password/kode 2FA saya; jangan commit auth/, store.db,
config.json; buktikan pengiriman ke WhatsApp, bukan hanya "job ok".
```

---

## Yang perlu diganti sebelum dipakai

| Placeholder | Contoh | Catatan |
|---|---|---|
| `[FOLDER_PROYEK]` | `~/Documents/Local App Development/wa-agent-hermes-monitor` | hindari path berspasi kalau memakai wrapper shell |
| `[JAM_LAPORAN]` | `05:00, 16:00, 22:00` | pakai zona waktu mesin |
| `[ZONA]` | `Asia/Jakarta` | `digest.mjs` memakai offset UTC+7; ubah `TZ_OFFSET_MIN` untuk zona lain |
| `[BAHASA]` | `Bahasa Indonesia` | bahasa laporan yang dihasilkan agen |

## Kalau orang itu tidak memakai agen AI

Arahkan ke bagian **2–7 README** (instalasi → scan → config → verifikasi). Semua langkah itu bisa dijalankan manual di terminal; bagian 8 (laporan) butuh penjadwal apa pun — cron sistem biasa juga bisa memanggil `digest-run.sh` dan mengirim hasilnya dengan `send-report.sh`.

## Jebakan yang paling sering terjadi

1. **QR kedaluwarsa** — selalu pakai halaman `http://127.0.0.1:8787`, bukan gambar QR statis.
2. **Dua bridge sekaligus** — gejalanya disconnect `440` berulang. `pgrep -fl bridge.mjs`, sisakan satu.
3. **Model cron tidak valid** — job gagal `HTTP 400`, karena `model.default` di config agen menunjuk model yang tidak dilayani providernya.
4. **Laporan "tidak ada aktivitas" padahal ramai** — cek `coverage_warning` dan `./doctor.sh`; biasanya bridge mati atau mesin tidur.
5. **Nama pengirim jadi nomor** — normal untuk pesan hasil sinkronisasi riwayat; pesan baru akan membawa nama.
