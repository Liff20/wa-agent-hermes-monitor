// Ekstraksi acara/rapat dari pesan WhatsApp — deterministik, tanpa LLM.
// usage:
//   node events.mjs                       # kandidat 3 hari terakhir → JSON
//   node events.mjs --days 7              # jendela pesan lebih lebar
//   node events.mjs --from "2026-12-01" --to "2026-12-07"
//   node events.mjs --ics out.ics         # juga tulis file .ics
//   node events.mjs --push                # kirim ke Google Calendar (dedupe)
import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { ROOT, openDb, getState, setState } from './db.mjs';

const args = process.argv.slice(2);
const arg = (n, d = null) => { const i = args.indexOf('--' + n); return i >= 0 ? args[i + 1] : d; };
const WIB = 7 * 3600000;
const NOW = Date.now();
const pad = (n) => String(n).padStart(2, '0');
const wibDate = (ms) => new Date(ms + WIB);

const MONTHS = {
  jan: 1, januari: 1, feb: 2, februari: 2, mar: 3, maret: 3, apr: 4, april: 4,
  mei: 5, may: 5, jun: 6, juni: 6, jul: 7, juli: 7, agu: 8, agt: 8, agustus: 8, aug: 8,
  sep: 9, sept: 9, september: 9, okt: 10, oktober: 10, oct: 10, nov: 11, november: 11, des: 12, des: 12, desember: 12, dec: 12,
};
const WEEKDAYS = { minggu: 0, senin: 1, selasa: 2, rabu: 3, kamis: 4, jumat: 5, "jum'at": 5, sabtu: 6 };
const KEYWORD = /\b(rapat|rakor|rapim|meeting|undang(an)?|workshop|gladi|sidang|seminar|pelatihan|sosialisasi|deadline|batas|tenggat|wawancara|kick ?off|demo ?day|onboarding|benchmarking|pertemuan|agenda|acara|webinar|focus group|fgd)\b/i;

function startOfWibDay(ms) {
  const d = wibDate(ms);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()) - WIB;
}

// --- date parsing -----------------------------------------------------------
function parseDate(text, msgMs) {
  const t = text.toLowerCase();
  const base = startOfWibDay(msgMs);
  const dayMs = 86400000;

  // relative
  if (/\blusa\b/.test(t)) return base + 2 * dayMs;
  if (/\b(besok|besuk)\b/.test(t)) return base + dayMs;
  if (/\bhari ini\b/.test(t)) return base;

  // "18 november 2026" / "18 nov" / "3 des"
  let m = t.match(/\b(\d{1,2})\s*(jan\w*|feb\w*|mar\w*|apr\w*|mei|jun\w*|jul\w*|agu\w*|agt\w*|sep\w*|okt\w*|nov\w*|des\w*)\b(?:\s*(\d{4}))?/);
  if (m) {
    const day = +m[1];
    const key = m[2].slice(0, 3);
    const mon = MONTHS[key] ?? MONTHS[m[2]];
    if (!mon) return null;
    let year = m[3] ? +m[3] : wibDate(msgMs).getUTCFullYear();
    let ts = Date.UTC(year, mon - 1, day) - WIB;
    // kalau tanggalnya sudah lewat jauh (mis. pesan Des menyebut Jan), majukan setahun
    if (!m[3] && ts < base - 30 * dayMs) ts = Date.UTC(year + 1, mon - 1, day) - WIB;
    return ts;
  }

  // "25/11" atau "2026-11-25"
  m = t.match(/\b(\d{1,2})[\/-](\d{1,2})(?:[\/-](\d{2,4}))?\b/);
  if (m) {
    const day = +m[1], mon = +m[2];
    if (mon >= 1 && mon <= 12 && day >= 1 && day <= 31) {
      let year = m[3] ? (+m[3] < 100 ? 2000 + +m[3] : +m[3]) : wibDate(msgMs).getUTCFullYear();
      let ts = Date.UTC(year, mon - 1, day) - WIB;
      if (!m[3] && ts < base - 30 * dayMs) ts = Date.UTC(year + 1, mon - 1, day) - WIB;
      return ts;
    }
  }

  // nama hari: "senin", "kamis depan"
  m = t.match(/\b(senin|selasa|rabu|kamis|jumat|jum'at|sabtu|minggu)\b/);
  if (m) {
    const want = WEEKDAYS[m[1]];
    const cur = wibDate(msgMs).getUTCDay();
    let diff = (want - cur + 7) % 7;
    if (diff === 0) diff = 7; // "senin" yang belum lewat
    return base + diff * dayMs;
  }
  return null;
}

function parseTimes(text) {
  const t = text.toLowerCase();
  // rentang "09.00-10.00" / "13:00 s.d. 15:00"
  let m = t.match(/\b(\d{1,2})[.:](\d{2})\s*(?:-|–|s\.?d\.?|sampai)\s*(\d{1,2})[.:](\d{2})\b/);
  if (m) return { startH: +m[1], startM: +m[2], endH: +m[3], endM: +m[4] };
  // satu waktu: "jam 9", "pukul 13.30", "08:30"
  m = t.match(/\b(?:jam|pukul)\s*(\d{1,2})(?:[.:](\d{2}))?/);
  if (m) {
    const h = +m[1], mm = m[2] ? +m[2] : 0;
    return { startH: h, startM: mm, endH: Math.min(h + 1, 23), endM: mm };
  }
  m = t.match(/\b(\d{1,2})[.:](\d{2})\s*(?:wib|wita|wit)\b/);
  if (m) {
    const h = +m[1], mm = +m[2];
    return { startH: h, startM: mm, endH: Math.min(h + 1, 23), endM: mm };
  }
  return null;
}

function titleOf(text) {
  let t = String(text)
    .replace(/@\d+/g, ' ')
    .replace(/https?:\/\/\S+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  // buang sapaan pembuka
  t = t.replace(/^(selamat (pagi|siang|sore|malam|datang)[,.\s]*|assalamu.?alaikum[^.]*[,.\s]*|salam[^.]*[,.\s]*|mohon (maaf|izin|bantuan)[^.]*[,.\s]*|izin (menyampaikan|bertanya)[^.]*[,.\s]*)/i, '');
  // ambil klausa yang memuat kata kunci acara
  const parts = t.split(/(?<=[.!?])\s+/);
  const hit = parts.find((p) => KEYWORD.test(p)) ?? parts[0] ?? t;
  const clean = hit.replace(/\s+/g, ' ').trim();
  return clean.length <= 100 ? clean : clean.slice(0, 97).trimEnd() + '…';
}

function locationOf(text) {
  const m = text.match(/\b(?:di|tempat|ruang|via|link)\s*:?\s*([A-Za-z0-9 .\-/]{4,60})/i);
  if (m) return m[1].trim();
  const link = text.match(/https?:\/\/\S+/);
  return link ? link[0] : null;
}

// --- main -------------------------------------------------------------------
const db = openDb();
const daysBack = Number(arg('days', '3'));
const fromArg = arg('from');
const toArg = arg('to');
const fromMs = fromArg ? Date.parse(fromArg + 'T00:00:00+07:00') : NOW - daysBack * 86400000;
const toMs = toArg ? Date.parse(toArg + 'T23:59:59+07:00') : NOW;

const rows = db.prepare(`
  SELECT COALESCE(m.chat_name, c.name) chat, COALESCE(m.chat_type,'group') type,
         m.sender_name, m.ts, m.body, m.from_me, m.chat_jid
  FROM messages m LEFT JOIN chats c ON c.jid = m.chat_jid
  WHERE m.ts >= ? AND m.ts <= ? AND m.body IS NOT NULL
  ORDER BY m.ts ASC`).all(fromMs, toMs);

const ownJid = (getState(db, 'my_jid') || '').split(':')[0].split('@')[0];
const found = new Map();
for (const r of rows) {
  const body = String(r.body);
  if (body.length < 12) continue;
  if (/^[📋📊📎🤖⏳❌✅]/.test(body.trim())) continue;        // laporan bot sendiri
  if (ownJid && String(r.chat_jid).startsWith(ownJid)) continue; // self chat
  if (!KEYWORD.test(body)) continue;
  // butuh sinyal acara yang kuat, bukan sekadar kata "agenda" di obrolan
  const strong = /\b(undang(an)?|rapat|rakor|rapim|meeting|workshop|gladi|sidang|seminar|pelatihan|sosialisasi|wawancara|kick ?off|demo ?day|onboarding|benchmarking|pertemuan|webinar|fgd|focus group)\b/i.test(body);
  if (!strong) continue;
  const dateTs = parseDate(body, r.ts);
  if (!dateTs) continue;
  if (dateTs < startOfWibDay(NOW)) continue;                  // hanya hari ini ke depan
  if (dateTs > NOW + 60 * 86400000) continue;

  const times = parseTimes(body);
  const start = dateTs + (times ? times.startH * 3600000 + times.startM * 60000 : 9 * 3600000);
  const end = dateTs + (times ? times.endH * 3600000 + times.endM * 60000 : 10 * 3600000);
  const title = titleOf(body);
  const key = new Date(start + WIB).toISOString().slice(0, 13) + '|' + title.slice(0, 40).toLowerCase();
  if (found.has(key)) continue;

  found.set(key, {
    title,
    start_wib: new Date(start + WIB).toISOString().slice(0, 16).replace('T', ' '),
    end_wib: new Date(end + WIB).toISOString().slice(0, 16).replace('T', ' '),
    start_iso: new Date(start + WIB).toISOString().replace(/\.\d+Z$/, '+07:00').slice(0, 19) + '+07:00',
    end_iso: new Date(end + WIB).toISOString().replace(/\.\d+Z$/, '+07:00').slice(0, 19) + '+07:00',
    has_time: !!times,
    confidence: times ? 'tinggi' : 'sedang',
    location: locationOf(body),
    chat: r.chat,
    sender: r.sender_name,
    quote: body.replace(/\s+/g, ' ').slice(0, 220),
    msg_ts: r.ts,
  });
}

const events = [...found.values()].sort((a, b) => a.start_iso.localeCompare(b.start_iso));

if (args.includes('--push')) {
  // push ke Google Calendar lewat wrapper resmi Hermes (butuh token di ~/.hermes/google_token.json)
  const gapi = path.join(process.env.HOME, '.hermes/skills/productivity/google-workspace/scripts/google_api.py');
  const py = process.env.HERMES_PY || (() => {
    const base = path.join(process.env.HOME, '.hermes/installs');
    try {
      for (const a of fs.readdirSync(base)) {
        const envs = path.join(base, a, 'environments');
        for (const b of fs.readdirSync(envs)) {
          const p = path.join(envs, b, 'venv/bin/python');
          if (fs.existsSync(p)) return p;
        }
      }
    } catch {}
    return 'python3';
  })();
  const onlyHigh = !args.includes('--all');
  const targets = onlyHigh ? events.filter((e) => e.confidence === 'tinggi') : events;
  const pushed = JSON.parse(getState(db, 'pushed_events') || '{}');
  const out = [];
  for (const e of targets) {
    const key = e.start_iso + '|' + e.title.slice(0, 40);
    if (pushed[key]) continue;
    await new Promise((resolve) => {
      execFile(py, [gapi, 'calendar', 'create', '--summary', e.title.slice(0, 120),
        '--start', e.start_iso, '--end', e.end_iso, '--description', `${e.quote}\n\nvia WA monitor · ${e.chat}`],
      { timeout: 60000 }, (err, stdout) => {
        if (!err) { pushed[key] = new Date().toISOString(); out.push({ ok: true, title: e.title.slice(0, 60), raw: stdout.trim().slice(0, 200) }); }
        else out.push({ ok: false, title: e.title.slice(0, 60), error: String(err.message).slice(0, 200) });
        resolve();
      });
    });
  }
  setState(db, 'pushed_events', JSON.stringify(pushed));
  console.log(JSON.stringify({ kandidat: targets.length, dibuat: out.filter((x) => x.ok).length, gagal: out.filter((x) => !x.ok).length, detail: out }, null, 2));
  process.exit(0);
}

const icsPath = arg('ics');
if (icsPath) {
  const esc = (s) => String(s).replace(/([,;\\])/g, '\\$1').replace(/\n/g, '\\n');
  const stamp = new Date(NOW + WIB).toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z');
  const body = events.map((e) => [
    'BEGIN:VEVENT',
    `UID:${Buffer.from(e.start_iso + e.title).toString('hex').slice(0, 24)}@wa-monitor`,
    `DTSTAMP:${stamp}`,
    `DTSTART;TZID=Asia/Jakarta:${e.start_iso.slice(0, 19).replace(/[-:]/g, '')}`,
    `DTEND;TZID=Asia/Jakarta:${e.end_iso.slice(0, 19).replace(/[-:]/g, '')}`,
    `SUMMARY:${esc(e.title)}`,
    e.location ? `LOCATION:${esc(e.location)}` : null,
    `DESCRIPTION:${esc(e.quote)}`,
    'END:VEVENT',
  ].filter(Boolean).join('\r\n')).join('\r\n');
  fs.writeFileSync(icsPath, ['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//WA Monitor//ID//EN', 'CALSCALE:GREGORIAN', body, 'END:VCALENDAR'].join('\r\n'));
  console.error(`ICS ditulis: ${icsPath} (${events.length} acara)`);
}

console.log(JSON.stringify({ window: { from: new Date(fromMs + WIB).toISOString().slice(0, 10), to: new Date(toMs + WIB).toISOString().slice(0, 10) }, total: events.length, events }, null, 2));
