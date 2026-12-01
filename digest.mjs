// Builds a raw digest of WhatsApp group activity for a report window.
// Usage: node digest.mjs --label sore|malam|pagi [--hours N] [--max-chars 220]
// Output: JSON on stdout (consumed by the Hermes cron agent to write the summary).
import fs from 'node:fs';
import path from 'node:path';
import { ROOT, openDb, getState } from './db.mjs';

const args = process.argv.slice(2);
const arg = (name, dflt = null) => {
  const i = args.indexOf('--' + name);
  return i >= 0 ? args[i + 1] : dflt;
};

const label = arg('label', 'sore');
const MAX_CHARS = Number(arg('max-chars', 220));
const TZ_OFFSET_MIN = 7 * 60; // WIB (UTC+7)
const NOW = Date.now();

// WIB wall clock helpers
const wib = new Date(NOW + TZ_OFFSET_MIN * 60000);
const wibMidnightUTC = Date.UTC(wib.getUTCFullYear(), wib.getUTCMonth(), wib.getUTCDate()) - TZ_OFFSET_MIN * 60000;
const atWib = (hour, dayOffset = 0) => wibMidnightUTC + dayOffset * 86400000 + hour * 3600000;

function windowFor(l) {
  if (l === 'pagi') {
    // 05:00 → since 22:00 yesterday
    return { from: atWib(22, -1), to: NOW, desc: 'sejak 22:00 tadi malam' };
  }
  if (l === 'malam') {
    // 22:00 → since 16:00 today
    return { from: atWib(16, 0), to: NOW, desc: 'sejak 16:00 sore ini' };
  }
  // sore (16:00) → since 16:00 yesterday (24 jam terakhir)
  return { from: atWib(16, -1), to: NOW, desc: '24 jam terakhir (sejak jam 16:00 kemarin)' };
}

let win = windowFor(label);

// CATCH-UP GUARD: kalau job jalan jauh di luar jam yang diasumsikan label
// (mis. job 'malam' 22:00 ke-rugi lalu dijalankan pagi hari), jendela bisa
// terbalik (from > to) dan laporan selalu "0 pesan". Dalam kasus itu geser
// awal jendela mundur 1 hari, dan tandai di deskripsi.
if (!(win.from < win.to)) {
  win = {
    from: win.from - 86400000,
    to: win.to,
    desc: win.desc.replace('sore ini', 'kemarin') + ' (job jalan di luar jadwal; awal jendela dimundurkan 1 hari)',
  };
}
const hoursArg = arg('hours');
if (hoursArg) win = { from: NOW - Number(hoursArg) * 3600000, to: NOW, desc: `sejak ${hoursArg} jam lalu` };

// Explicit window: --from "YYYY-MM-DD HH:MM" [--to "..."] in WIB (ISO also accepted)
const fromArg = arg('from');
const toArg = arg('to');
if (fromArg || toArg) {
  const parseTs = (s) => {
    const m = String(s).match(/^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})/);
    if (m) return Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5]) - TZ_OFFSET_MIN * 60000;
    const t = new Date(s).getTime();
    return Number.isFinite(t) ? t : NaN;
  };
  const f = fromArg ? parseTs(fromArg) : NOW - 86400000;
  const t2 = toArg ? parseTs(toArg) : NOW;
  if (Number.isFinite(f) && Number.isFinite(t2)) win = { from: f, to: t2, desc: 'rentang waktu khusus' };
}

const db = openDb();

// display names: contacts (name/notify) > group participant name > phone > raw id
const nameMap = new Map();
try {
  for (const c of db.prepare('SELECT id, name, notify, lid FROM contacts').all()) {
    const n = c.name || c.notify;
    if (n) { nameMap.set(c.id, n); if (c.lid) nameMap.set(c.lid, n); }
  }
} catch {}
try {
  for (const p of db.prepare('SELECT jid, name, phone FROM participants').all()) {
    const n = p.name || (p.phone && !p.phone.endsWith('@lid') ? '+' + p.phone.replace(/@.*/, '') : null);
    if (n && !nameMap.has(p.jid)) nameMap.set(p.jid, n);
  }
} catch {}
const displayName = (jid, fallback) => {
  const n = nameMap.get(jid);
  if (n) return n;
  const raw = (fallback ?? '').toString();
  if (raw && !/^\d+$/.test(raw)) return raw;
  const num = String(jid || '').split('@')[0];
  return num ? 'ID ' + num : 'unknown';
};
let cfg = {};
try { cfg = JSON.parse(fs.readFileSync(path.join(ROOT, 'config.json'), 'utf8')); } catch {}

// same watch rules as the bridge: per chat type, mode all | none | allow | patterns
function legacyWatch(c) {
  const names = c.groups ?? [];
  const pats = c.patterns ?? [];
  const group = names.length ? { mode: 'allow', names }
    : pats.length ? { mode: 'patterns', patterns: pats }
      : { mode: 'all' };
  return { group, community: group, channel: { mode: 'none' }, personal: { mode: 'none' } };
}
const WATCH = cfg.watch ?? legacyWatch(cfg);
const watching = Object.values(WATCH).some((r) => r?.mode && r.mode !== 'none');

const allow = (type, name) => {
  const rule = WATCH[type] ?? { mode: 'none' };
  if (rule.mode === 'none') return false;
  if (rule.mode === 'all') return true;
  if (!name) return true;
  const n = name.toLowerCase().trim();
  if (rule.mode === 'allow') return (rule.names ?? []).some((x) => x.toLowerCase().trim() === n);
  if (rule.mode === 'patterns') {
    return (rule.patterns ?? []).some((p) => { try { return new RegExp(p, 'i').test(name); } catch { return false; } });
  }
  return true;
};

const rows = db.prepare(
  `SELECT m.chat_jid, COALESCE(m.chat_name, c.name) AS chat_name,
          COALESCE(m.chat_type, c.chat_type, 'group') AS chat_type,
          m.sender_name, m.sender_jid, m.ts, m.body, m.kind, m.from_me
   FROM messages m LEFT JOIN chats c ON c.jid = m.chat_jid
   WHERE m.ts >= ? AND m.ts <= ? ORDER BY m.ts ASC`
).all(win.from, win.to);

// lampiran dalam jendela ini
let fileRows = [];
try {
  fileRows = db.prepare(`SELECT chat_jid, chat_name, sender_name, ts, kind, fname, path, size
                         FROM files WHERE ts >= ? AND ts <= ? ORDER BY ts ASC`).all(win.from, win.to);
} catch { /* tabel files belum ada di DB lama */ }
const filesByChat = new Map();
const fileTime = (ts) => {
  const d = new Date(ts + TZ_OFFSET_MIN * 60000);
  const p = (n) => String(n).padStart(2, '0');
  return `${p(d.getUTCDate())}/${p(d.getUTCMonth() + 1)} ${p(d.getUTCHours())}:${p(d.getUTCMinutes())}`;
};
for (const f of fileRows) {
  if (!filesByChat.has(f.chat_jid)) filesByChat.set(f.chat_jid, []);
  filesByChat.get(f.chat_jid).push({ time: fileTime(f.ts), sender: f.sender_name, kind: f.kind, name: f.fname, size_kb: Math.round((f.size ?? 0) / 1024), path: f.path });
}

const fmtTime = (ts) => {
  const d = new Date(ts + TZ_OFFSET_MIN * 60000);
  const pad = (n) => String(n).padStart(2, '0');
  return `${pad(d.getUTCDate())}/${pad(d.getUTCMonth() + 1)} ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}`;
};

const groups = new Map();
for (const r of rows) {
  const name = r.chat_name || r.chat_jid;
  if (!allow(r.chat_type, name)) continue;
  if (!groups.has(r.chat_jid)) {
    groups.set(r.chat_jid, { jid: r.chat_jid, name, type: r.chat_type, target: false, msgs: [] });
  }
  groups.get(r.chat_jid).msgs.push(r);
}

// who am I / where was I last seen in each group
const myJidRaw = getState(db, 'my_jid') || '';
const myNumber = myJidRaw.split(':')[0].split('@')[0];

const out = [];
for (const g of groups.values()) {
  const msgs = g.msgs.map((r) => ({
    time: fmtTime(r.ts),
    sender: r.from_me ? 'SAYA' : displayName(r.sender_jid, r.sender_name),
    kind: r.kind,
    text: (r.body || '').replace(/\s+/g, ' ').slice(0, MAX_CHARS),
  }));

  // messages since my last reply in this group (what is still unanswered)
  const lastMine = [...g.msgs].reverse().find((r) => r.from_me);
  const sinceMine = lastMine ? g.msgs.filter((r) => r.ts > lastMine.ts && !r.from_me) : g.msgs.filter((r) => !r.from_me);

  const questions = sinceMine.filter((r) => /\?/.test(r.body || '')).map((r) => ({
    time: fmtTime(r.ts), sender: displayName(r.sender_jid, r.sender_name),
    text: (r.body || '').replace(/\s+/g, ' ').slice(0, MAX_CHARS),
  }));

  const mentions = sinceMine.filter((r) =>
    myNumber && (r.body || '').includes('@' + myNumber)
  ).map((r) => ({
    time: fmtTime(r.ts), sender: displayName(r.sender_jid, r.sender_name),
    text: (r.body || '').replace(/\s+/g, ' ').slice(0, MAX_CHARS),
  }));

  const speakers = [...new Set(g.msgs.filter((r) => !r.from_me).map((r) => displayName(r.sender_jid, r.sender_name)))];

  out.push({
    group: g.name,
    type: g.type,
    total_messages: g.msgs.length,
    files: filesByChat.get(g.jid) ?? [],
    participants_active: speakers,
    my_messages: g.msgs.filter((r) => r.from_me).length,
    my_last_message_at: lastMine ? fmtTime(lastMine.ts) : null,
    unanswered_count: sinceMine.length,
    questions_after_my_last_message: questions.slice(0, 15),
    mentions_of_me: mentions.slice(0, 10),
    transcript: msgs.slice(-400),
  });
}

out.sort((a, b) => b.total_messages - a.total_messages);

const summary = {
  report_label: label,
  window: { from_wib: fmtTime(win.from), to_wib: fmtTime(win.to), description: win.desc },
  generated_at_wib: fmtTime(NOW),
  groups_monitored: WATCH,
  total_by_type: out.reduce((acc, g) => { acc[g.type] = (acc[g.type] ?? 0) + g.total_messages; return acc; }, {}),
  total_groups_with_activity: out.length,
  total_messages: rows.length,
  total_files: fileRows.length,
  bridge_last_connect: getState(db, 'last_connect'),
  groups: out,
};

// Coverage guard: tell the reporter when the bridge was not recording for part of the window,
// so an empty digest is never mistaken for a quiet day.
try {
  const lastConn = getState(db, 'last_connect');
  const newest = db.prepare('SELECT MAX(ts) m FROM messages').get()?.m ?? 0;
  const lastConnTs = lastConn ? new Date(lastConn).getTime() : 0;
  const gaps = [];
  if (!lastConnTs) gaps.push('bridge belum pernah terhubung');
  else if (lastConnTs > win.to) gaps.push(`bridge baru terhubung ${fmtTime(lastConnTs)} (setelah jendela ini)`);
  // only a first-ever recording start is a real gap; later reconnects are normal restarts
  const firstRec = Number(getState(db, 'first_record') || 0);
  if (firstRec && firstRec > win.from + 5 * 60000 && firstRec < win.to) {
    gaps.push(`perekaman dimulai ${fmtTime(firstRec)}`);
  }
  if (newest && newest < win.to - 30 * 60000) gaps.push(`pesan terakhir tersimpan ${fmtTime(newest)}`);
  const hb = Number(getState(db, 'heartbeat') || 0);
  const hbLag = hb ? Math.round((NOW - hb) / 60000) : null;
  if (!hb) gaps.push('heartbeat bridge belum pernah tercatat');
  else if (hbLag > 6) gaps.push(`MONITORING MATI: heartbeat terakhir ${hbLag} menit lalu (${fmtTime(hb)})`);
  summary.coverage_warning = gaps.length ? gaps.join('; ') : null;
} catch (e) {
  summary.coverage_warning = 'gagal menghitung cakupan: ' + e.message;
}

if (!out.length) {
  summary.note = 'TIDAK ADA pesan pada rentang waktu ini.';
}

const target = arg('out');
if (target) fs.writeFileSync(target, JSON.stringify(summary, null, 2));

// --plain: WhatsApp-ready text without any LLM (for users who schedule this with system cron)
if (args.includes('--plain')) {
  const TYPE_LABEL = { group: 'grup', community: 'komunitas', channel: 'channel', personal: 'pribadi' };
  const lines = [];
  lines.push(`📋 *RINGKASAN CHAT — ${summary.window.to_wib}*`);
  lines.push(`_${out.length} chat aktif · ${rows.length} pesan · ${summary.window.description}_`);
  if (summary.coverage_warning) lines.push(`⚠️ _${summary.coverage_warning}_`);
  lines.push('');

  for (const g of out.slice(0, 10)) {
    lines.push(`*${g.group}* (${TYPE_LABEL[g.type] ?? g.type} · ${g.total_messages} pesan)`);
    const speakers = g.participants_active.slice(0, 5).join(', ');
    if (speakers) lines.push(`aktif: ${speakers}`);
    const last = g.transcript.slice(-3);
    for (const m of last) lines.push(`• ${m.time} ${m.sender}: ${m.text.slice(0, 120)}`);
    lines.push('');
  }

  if (fileRows.length) {
    lines.push(`📎 *BERKAS (${fileRows.length})*`);
    for (const f of fileRows.slice(0, 12)) {
      lines.push(`• ${f.fname} — ${f.chat_name ?? '-'} · ${f.sender_name ?? '-'} · ${Math.round((f.size ?? 0) / 1024)} KB · ${fileTime(f.ts)}`);
    }
    if (fileRows.length > 12) lines.push(`… dan ${fileRows.length - 12} berkas lainnya`);
    lines.push('');
  }

  const needReply = out.filter((g) => g.unanswered_count > 0)
    .sort((a, b) => b.unanswered_count - a.unanswered_count).slice(0, 8);
  lines.push('🔴 *BELUM DIJAWAB*');
  if (!needReply.length) {
    lines.push('Tidak ada pesan yang menunggu jawabanmu.');
  } else {
    for (const g of needReply) {
      lines.push(`• *${g.group}* — ${g.unanswered_count} pesan sejak pesan terakhirmu${g.my_last_message_at ? ` (${g.my_last_message_at})` : ''}`);
      for (const q of (g.questions_after_my_last_message ?? []).slice(0, 2)) {
        lines.push(`   - ${q.sender} (${q.time}): ${q.text.slice(0, 100)}`);
      }
    }
  }

  if (!out.length) lines.push('_Tidak ada aktivitas chat pada rentang ini._');
  console.log(lines.join('\n'));
} else {
  console.log(JSON.stringify(summary, null, 2));
}
