// WhatsApp group monitor bridge — links as a WhatsApp Web device (Baileys),
// stores every group message into store.db, keeps itself alive.
import makeWASocket, {
  useMultiFileAuthState,
  DisconnectReason,
  fetchLatestBaileysVersion,
  fetchLatestWaWebVersion,
  downloadMediaMessage,
  Browsers,
} from '@whiskeysockets/baileys';
import pino from 'pino';
import QRCode from 'qrcode';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { spawn, execFile } from 'node:child_process';
import { ROOT, openDb, upsertChat, insertMessage, setState, getState } from './db.mjs';

const AUTH_DIR = path.join(ROOT, 'auth');
const QR_PNG = path.join(ROOT, 'qr-latest.png');
const QR_RAW = path.join(ROOT, 'qr-latest.txt');
const LOG = path.join(ROOT, 'logs', 'bridge.log');

const db = openDb();
// Pause switch: touch .pause to stop connecting (cooldown after a 405/rate-limit,
// or when the user wants monitoring off without uninstalling the LaunchAgent).
if (fs.existsSync(path.join(ROOT, '.pause'))) process.exit(0);
const log = (...a) => {
  const line = `[${new Date().toISOString()}] ${a.join(' ')}`;
  console.log(line);
  fs.appendFileSync(LOG, line + '\n');
};

// ---- which chats are recorded ----
// config.json may use the modern `watch` block (per chat type) or the legacy
// groups/patterns pair, which only ever applied to groups.
const CONFIG = path.join(ROOT, 'config.json');
function loadConfig() {
  try { return JSON.parse(fs.readFileSync(CONFIG, 'utf8')); } catch { return {}; }
}

function legacyWatch(cfg) {
  const names = cfg.groups ?? [];
  const pats = cfg.patterns ?? [];
  const group = names.length ? { mode: 'allow', names }
    : pats.length ? { mode: 'patterns', patterns: pats }
      : { mode: 'all' };
  return { group, community: group, channel: { mode: 'none' }, personal: { mode: 'none' } };
}

function watchFor(cfg) {
  return cfg.watch ?? legacyWatch(cfg);
}

// Status/story broadcasts are never recorded; everything else can be.
function isSupportedJid(jid) {
  if (!jid) return false;
  if (jid === 'status@broadcast' || jid.endsWith('@broadcast')) return false;
  return jid.endsWith('@g.us') || jid.endsWith('@newsletter') || jid.endsWith('@s.whatsapp.net') || jid.endsWith('@lid');
}

function chatTypeOf(jid, meta) {
  if (jid.endsWith('@newsletter')) return 'channel';
  if (jid.endsWith('@g.us')) return (meta?.isCommunity || meta?.linkedParent) ? 'community' : 'group';
  return 'personal';
}

// mode: all | none | allow (exact names) | patterns (regex)
function chatAllowed(type, name) {
  const rule = watchFor(loadConfig())[type] ?? { mode: 'none' };
  if (rule.mode === 'none') return false;
  if (rule.mode === 'all') return true;
  if (!name) return true; // name not known yet — keep it, the digest filters again
  const n = name.toLowerCase().trim();
  if (rule.mode === 'allow') return (rule.names ?? []).some((x) => x.toLowerCase().trim() === n);
  if (rule.mode === 'patterns') {
    return (rule.patterns ?? []).some((p) => { try { return new RegExp(p, 'i').test(name); } catch { return false; } });
  }
  return true;
}

// Best name available for a chat: group metadata → chats table → contact → LID→phone map → pushName.
function chatNameOf(jid, m) {
  const g = groupCache.get(jid);
  if (g?.name) return g.name;
  const row = db.prepare(`SELECT name FROM chats WHERE jid=?`).get(jid);
  if (row?.name) return row.name;
  if (jid.endsWith('@g.us') || jid.endsWith('@newsletter')) return null;
  // personal chat: the chat name is the other party's name, not ours
  const c = db.prepare(`SELECT name, notify, phone FROM contacts WHERE id=?`).get(jid);
  if (c?.name || c?.notify) return c.name || c.notify;
  if (c?.phone) return '+' + String(c.phone).replace(/@.*/, '');
  const p = db.prepare(`SELECT name, phone FROM participants WHERE jid=? ORDER BY updated DESC LIMIT 1`).get(jid);
  if (p?.name && !/^\d+$/.test(p.name)) return p.name;
  if (p?.phone) return '+' + String(p.phone).replace(/@.*/, '');
  if (m?.pushName) return m.pushName;
  const num = String(jid).split('@')[0];
  return jid.endsWith('@lid') ? 'ID ' + num : num;
}

function bodyOf(msg) {
  if (!msg) return { body: null, kind: 'unknown' };
  const m = msg.ephemeralMessage?.message ?? msg.viewOnceMessage?.message ?? msg.viewOnceMessageV2?.message ?? msg;
  if (m.conversation) return { body: m.conversation, kind: 'text' };
  if (m.extendedTextMessage?.text) return { body: m.extendedTextMessage.text, kind: 'text' };
  if (m.imageMessage) return { body: m.imageMessage.caption || '[foto]', kind: 'image' };
  if (m.videoMessage) return { body: m.videoMessage.caption || '[video]', kind: 'video' };
  if (m.audioMessage) return { body: '[voice note]', kind: 'audio' };
  if (m.documentMessage) return { body: m.documentMessage.fileName || '[dokumen]', kind: 'document' };
  if (m.stickerMessage) return { body: '[stiker]', kind: 'sticker' };
  if (m.locationMessage || m.liveLocationMessage) return { body: '[lokasi]', kind: 'location' };
  if (m.contactMessage || m.contactsArrayMessage) return { body: '[kontak]', kind: 'contact' };
  if (m.pollCreationMessage || m.pollCreationMessageV3) return { body: `[poll] ${m.pollCreationMessage?.name ?? ''}`, kind: 'poll' };
  if (m.reactionMessage) return { body: `[reaksi ${m.reactionMessage.text}]`, kind: 'reaction' };
  if (m.protocolMessage) return { body: null, kind: 'protocol' };
  if (m.senderKeyDistributionMessage) return { body: null, kind: 'protocol' };
  return { body: '[pesan lain]', kind: 'other' };
}

const groupCache = new Map(); // jid -> { name, participants: Map(jid->name) }

// ---------- attachment collection ----------
const silentLogger = pino({ level: 'silent' });
const FILES_DEFAULT = {
  enabled: true,
  dir: path.join(process.env.HOME || '.', 'Documents', 'WA Files'),
  max_mb: 100,
  types: ['document', 'image', 'video', 'audio'],
  org: 'date', // "date" = <dir>/<YYYY-MM-DD>/<chat>/file · "flat" = <dir>/file
};
function filesCfg() {
  const c = loadConfig().files;
  if (c === false) return { ...FILES_DEFAULT, enabled: false };
  const merged = { ...FILES_DEFAULT, ...(c || {}) };
  if (merged.dir?.startsWith('~')) merged.dir = path.join(process.env.HOME || '', merged.dir.slice(1));
  return merged;
}
const sanitize = (s) => String(s ?? '').replace(/[/\\:*?"<>|]+/g, '_').replace(/\s+/g, ' ').trim().slice(0, 80) || 'x';

function mediaInfo(msg) {
  const m = msg?.ephemeralMessage?.message ?? msg?.viewOnceMessage?.message ?? msg?.viewOnceMessageV2?.message ?? msg;
  if (m?.documentMessage) return { kind: 'document', mime: m.documentMessage.mimetype, fname: m.documentMessage.fileName };
  if (m?.imageMessage) return { kind: 'image', mime: m.imageMessage.mimetype, fname: null };
  if (m?.videoMessage) return { kind: 'video', mime: m.videoMessage.mimetype, fname: null };
  if (m?.audioMessage) return { kind: 'audio', mime: m.audioMessage.mimetype, fname: null };
  return null;
}

let mediaQueue = Promise.resolve();
function queueMedia(fn) {
  mediaQueue = mediaQueue.then(fn).catch((e) => log('media queue error:', e.message));
}

const EXT_BY_MIME = {
  'image/jpeg': '.jpg', 'image/png': '.png', 'image/webp': '.webp',
  'video/mp4': '.mp4', 'audio/ogg': '.ogg', 'audio/mpeg': '.mp3',
  'application/pdf': '.pdf', 'application/zip': '.zip',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': '.docx',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': '.xlsx',
  'application/vnd.openxmlformats-officedocument.presentationml.presentation': '.pptx',
};

async function saveMedia(sock, m, ctx) {
  const cfg = filesCfg();
  if (!cfg.enabled) return;
  const info = mediaInfo(m.message);
  if (!info || !cfg.types.includes(info.kind)) return;
  try {
    const buf = await downloadMediaMessage(m, 'buffer', {}, { logger: silentLogger, reuploadRequest: sock.updateMediaMessage });
    if (!buf?.length) return;
    if (buf.length > cfg.max_mb * 1024 * 1024) {
      log('media dilewati (terlalu besar):', info.kind, Math.round(buf.length / 1048576) + 'MB');
      return;
    }
    const d = new Date(ctx.ts + 7 * 3600000);
    const ymd = d.toISOString().slice(0, 10);
    const hhmm = d.toISOString().slice(11, 16).replace(':', '-');
    let fname = info.fname || `${info.kind}-${hhmm}`;
    if (!/\.[a-z0-9]{2,5}$/i.test(fname)) fname += EXT_BY_MIME[info.mime] || '';
    const rel = cfg.org === 'flat' ? '' : path.join(ymd, sanitize(ctx.chatName || ctx.chatJid));
    const dir = path.join(cfg.dir, rel);
    fs.mkdirSync(dir, { recursive: true });
    const base = path.join(dir, `${hhmm}-${sanitize(ctx.senderName)}-${sanitize(fname)}`);
    let target = base;
    for (let i = 1; fs.existsSync(target); i++) {
      const e = path.extname(base);
      target = base.slice(0, -(e.length || 0)) + `-${i}` + e;
    }
    fs.writeFileSync(target, buf);
    db.prepare(`INSERT OR IGNORE INTO files (msg_id, chat_jid, chat_name, sender_name, ts, kind, mime, fname, path, size)
                VALUES (?,?,?,?,?,?,?,?,?,?)`)
      .run(m.key.id, ctx.chatJid, ctx.chatName ?? null, ctx.senderName ?? null, ctx.ts,
        info.kind, info.mime ?? null, path.basename(target), target, buf.length);
    log('berkas disimpan:', path.relative(cfg.dir, target), Math.round(buf.length / 1024) + 'KB');
  } catch (e) {
    log('gagal unduh media:', info.kind, e.message);
  }
}

async function refreshGroups(sock) {
  try {
    const all = await sock.groupFetchAllParticipating();
    for (const [jid, meta] of Object.entries(all)) {
      const participants = new Map();
      for (const p of meta.participants ?? []) {
        const phone = p.phoneNumber || (p.id?.endsWith('@s.whatsapp.net') ? p.id : null);
        const nm = p.name || p.notify || null;
        participants.set(p.id, nm || phone || null);
        db.prepare(
          `INSERT INTO participants (group_jid, jid, name, phone, updated) VALUES (?,?,?,?,?)
           ON CONFLICT(group_jid, jid) DO UPDATE SET
             name=COALESCE(excluded.name, participants.name),
             phone=COALESCE(excluded.phone, participants.phone),
             updated=excluded.updated`
        ).run(jid, p.id, nm, phone, Date.now());
      }
      if (!globalThis.__sampledParticipant) {
        globalThis.__sampledParticipant = true;
        log('sample participant:', JSON.stringify(meta.participants?.[0]));
      }
      groupCache.set(jid, { name: meta.subject, participants });
      const gt = chatTypeOf(jid, meta);
      upsertChat(db, jid, meta.subject, true, gt);
      db.prepare(`UPDATE messages SET chat_name=? WHERE chat_jid=? AND (chat_name IS NULL OR chat_name='')`)
        .run(meta.subject, jid);
      db.prepare(`UPDATE messages SET chat_type=? WHERE chat_jid=?`).run(gt, jid);
    }
    const list = [...groupCache.entries()].map(([jid, v]) => ({
      jid, name: v.name, members: v.participants.size,
    })).sort((a, b) => a.name.localeCompare(b.name));
    fs.writeFileSync(path.join(ROOT, 'groups.json'), JSON.stringify(list, null, 2));
    log(`groups refreshed: ${list.length}`);
    return list;
  } catch (e) {
    log('refreshGroups failed:', e.message);
    return [];
  }
}

function upsertContacts(list) {
  let n = 0;
  for (const c of list ?? []) {
    if (!c?.id) continue;
    db.prepare(
      `INSERT INTO contacts (id, name, notify, lid, phone, updated) VALUES (?,?,?,?,?,?)
       ON CONFLICT(id) DO UPDATE SET
         name=COALESCE(excluded.name, contacts.name),
         notify=COALESCE(excluded.notify, contacts.notify),
         lid=COALESCE(excluded.lid, contacts.lid),
         phone=COALESCE(excluded.phone, contacts.phone),
         updated=excluded.updated`
    ).run(c.id, c.name ?? null, c.notify ?? null, c.lid ?? null, c.phoneNumber ?? null, Date.now());
    n++;
  }
  return n;
}

function senderNameFor(chatJid, senderJid, pushName) {
  const g = groupCache.get(chatJid);
  const fromMeta = g?.participants.get(senderJid);
  if (fromMeta && !/^\d+$/.test(fromMeta)) return fromMeta;
  const row = db.prepare(`SELECT name, notify, phone FROM contacts WHERE id=?`).get(senderJid);
  const c = row ? (row.name || row.notify || row.phone) : null;
  if (c) return c;
  if (pushName) return pushName;
  if (fromMeta) return fromMeta;
  return senderJid?.split('@')[0] || 'unknown';
}

let reconnectDelay = 3000;
let currentQR = null;
let connected = false;
let sockRef = null;
let throttleHits = 0; // consecutive 405/428 refusals since the last successful connect

// Outbox: reports are queued in SQLite and flushed whenever the socket is up,
// so a report composed while the Mac slept still arrives once it reconnects.
async function flushOutbox() {
  if (!sockRef || !connected) return 0;
  const rows = db.prepare(`SELECT id, jid, text FROM outbox WHERE sent_at IS NULL ORDER BY id LIMIT 20`).all();
  let sent = 0;
  for (const r of rows) {
    try {
      await sockRef.sendMessage(r.jid, { text: r.text });
      db.prepare(`UPDATE outbox SET sent_at=? WHERE id=?`).run(Date.now(), r.id);
      log('outbox sent id=', r.id, 'chars=', r.text.length);
      sent++;
    } catch (e) {
      log('outbox send FAILED id=', r.id, e.message);
      break;
    }
  }
  return sent;
}

function enqueue(jid, text) {
  db.prepare(`INSERT INTO outbox (jid, text, created) VALUES (?,?,?)`).run(jid, text, Date.now());
  return db.prepare(`SELECT last_insert_rowid() AS id`).get().id;
}

function selfJid() {
  const id = getState(db, 'my_jid') || '';
  const num = id.split(':')[0].split('@')[0];
  return num ? `${num}@s.whatsapp.net` : null;
}

// ---------- chat commands (ask the bot from WhatsApp, "Pesan ke diri sendiri") ----------
const WIB = 7 * 3600000;
const wibYmd = (ms) => new Date(ms + WIB).toISOString().slice(0, 10);
const CMD_RE = /^(rekap|status|bantuan|help|menu|file|berkas|agenda)\b/i;
const handledCmdIds = new Set();

function runDigestCli(args) {
  return new Promise((resolve) => {
    execFile(process.execPath, [path.join(ROOT, 'digest.mjs'), ...args, '--plain'],
      { cwd: ROOT, maxBuffer: 16 * 1024 * 1024, timeout: 60000 },
      (err, stdout) => resolve(err ? `❌ Gagal menyusun rekap: ${err.message}` : stdout.trim()));
  });
}

async function handleCommand(sock, jid, body) {
  // tolerate "/rekap", "Rekap", extra spaces
  const cleaned = body.trim().replace(/^\/+/, '').replace(/\s+/g, ' ');
  const words = cleaned.toLowerCase().split(' ');
  const cmd = words[0];
  const arg = words[1] ?? '';

  if (cmd === 'status') {
    const total = db.prepare('SELECT COUNT(*) c FROM messages').get().c;
    const todayStart = Date.UTC(...wibYmd(Date.now()).split('-').map((x, i) => i === 1 ? +x - 1 : +x)) - WIB;
    const today = db.prepare('SELECT COUNT(*) c FROM messages WHERE ts >= ?').get(todayStart).c;
    const hb = Number(getState(db, 'heartbeat') || 0);
    await sock.sendMessage(jid, { text:
      `📊 *Status monitor*\n` +
      `koneksi: ${connected ? 'tersambung ✅' : 'terputus ❌'}\n` +
      `heartbeat: ${hb ? Math.round((Date.now() - hb) / 60000) + ' menit lalu' : '-'}\n` +
      `database: ${total} pesan · ${today} hari ini\n` +
      `terakhir terhubung: ${getState(db, 'last_connect') ?? '-'}` });
    return;
  }

  if (cmd === 'bantuan' || cmd === 'help' || cmd === 'menu') {
    await sock.sendMessage(jid, { text:
      '🤖 *Perintah yang bisa kamu kirim di sini*\n\n' +
      '• `rekap` — ringkasan hari ini\n' +
      '• `rekap kemarin`\n' +
      '• `rekap 24` — 24 jam terakhir\n' +
      '• `rekap pagi` / `sore` / `malam`\n' +
      '• `file` / `file kemarin` — berkas yang dikirim\n' +
      '• `status` — kondisi monitor\n\n' +
      '_Kirim di chat ini ("Pesan ke diri sendiri"). Bot hanya menjawab pesan dari akunmu sendiri._' });
    return;
  }

  if (cmd === 'agenda') {
    const days = Number(arg) > 0 ? Math.min(Number(arg), 14) : 3;
    if (arg === 'simpan') {
      const res = await new Promise((resolve) => {
        execFile(process.execPath, [path.join(ROOT, 'events.mjs'), '--days', '5', '--push'],
          { cwd: ROOT, maxBuffer: 16 * 1024 * 1024, timeout: 120000 },
          (err, stdout, stderr) => resolve(err ? { error: err.message + ' ' + String(stderr).slice(0, 200) } : JSON.parse(stdout || '{}')));
      });
      const text = res.error
        ? `❌ Gagal menyimpan: ${res.error}`
        : `✅ *Agenda → Google Calendar*\n` +
          `dibuat: ${res.dibuat} · gagal: ${res.gagal} · kandidat: ${res.kandidat}\n` +
          (res.detail ?? []).slice(0, 5).map((d) => `${d.ok ? '✅' : '❌'} ${d.title}`).join('\n');
      await sock.sendMessage(jid, { text });
      return;
    }
    const json = await new Promise((resolve) => {
      execFile(process.execPath, [path.join(ROOT, 'events.mjs'), '--days', String(days)],
        { cwd: ROOT, maxBuffer: 16 * 1024 * 1024, timeout: 60000 },
        (err, stdout) => resolve(err ? null : stdout));
    });
    if (!json) {
      await sock.sendMessage(jid, { text: '❌ Gagal membaca agenda.' });
      return;
    }
    let data;
    try { data = JSON.parse(json); } catch { data = { events: [] }; }
    if (!data.events?.length) {
      await sock.sendMessage(jid, { text: `📅 Tidak ada acara terdeteksi dari ${days} hari pesan terakhir.` });
      return;
    }
    const lines = [`📅 *AGENDA terdeteksi* (${data.events.length})`, '_dari pesan masuk, bukan input manual_', ''];
    for (const e of data.events.slice(0, 12)) {
      const dot = e.confidence === 'tinggi' ? '🟢' : '🟡';
      lines.push(`${dot} *${e.start_wib}*`);
      lines.push(`   ${e.title.slice(0, 90)}`);
      lines.push(`   _${e.chat}${e.location ? ' · ' + e.location : ''}_`);
    }
    lines.push('', '🟢 tanggal+jam jelas · 🟡 jam belum pasti', '', 'Simpan ke Google Calendar: kirim `agenda simpan`');
    await sock.sendMessage(jid, { text: lines.join('\n') });
    return;
  }

  if (cmd === 'file' || cmd === 'berkas') {
    const day = arg === 'kemarin' ? wibYmd(Date.now() - 86400000) : wibYmd(Date.now());
    const start = Date.parse(day + 'T00:00:00+07:00');
    const rows = db.prepare(`SELECT chat_name, sender_name, fname, size, ts FROM files WHERE ts >= ? AND ts < ? ORDER BY ts ASC`)
      .all(start, start + 86400000);
    if (!rows.length) {
      await sock.sendMessage(jid, { text: `📎 Tidak ada berkas tercatat untuk ${day}.` });
      return;
    }
    const cfg = filesCfg();
    const lines = [`📎 *BERKAS ${day}* (${rows.length})`, `_folder: ${cfg.dir}_`, ''];
    for (const r of rows.slice(0, 25)) {
      const hhmm = new Date(r.ts + WIB).toISOString().slice(11, 16);
      lines.push(`• ${hhmm} ${r.fname} — ${r.chat_name ?? '-'} · ${r.sender_name ?? '-'} · ${Math.round((r.size ?? 0) / 1024)} KB`);
    }
    if (rows.length > 25) lines.push(`… dan ${rows.length - 25} berkas lainnya`);
    await sock.sendMessage(jid, { text: lines.join('\n') });
    return;
  }

  // rekap ...
  let args;
  if (arg === 'kemarin') {
    const y = wibYmd(Date.now() - 86400000);
    args = ['--from', `${y} 00:00`, '--to', `${y} 23:59`];
  } else if (arg === '24' || arg === '24jam') {
    args = ['--hours', '24'];
  } else if (['pagi', 'sore', 'malam'].includes(arg)) {
    args = ['--label', arg];
  } else {
    args = ['--from', `${wibYmd(Date.now())} 00:00`];
  }

  const text = await runDigestCli(args);
  await sock.sendMessage(jid, { text });
}

async function start() {
  const { state, saveCreds } = await useMultiFileAuthState(AUTH_DIR);
  // The version baked into Baileys goes stale within days; WhatsApp then answers the
  // handshake with 405 before issuing a QR. Always prefer the version WhatsApp Web
  // serves right now, and only fall back to the baked-in one if that lookup fails.
  let version;
  try {
    ({ version } = await fetchLatestWaWebVersion());
    log('WA version (live):', version.join('.'));
  } catch (e) {
    ({ version } = await fetchLatestBaileysVersion());
    log('WA version (fallback, live lookup failed):', version.join('.'), '-', e.message);
  }
  const sock = makeWASocket({
    version,
    auth: state,
    browser: Browsers.macOS('Desktop'),
    syncFullHistory: false, // history:false → WhatsApp still pushes the recent bundle on link,
    markOnlineOnConnect: false,
    getMessage: async () => undefined,
  });

  sock.ev.on('creds.update', saveCreds);

  sock.ev.on('connection.update', async (u) => {
    const { connection, lastDisconnect, qr } = u;
    if (qr) {
      currentQR = qr;
      try {
        await QRCode.toFile(QR_PNG, qr, { width: 720, margin: 2 });
        fs.writeFileSync(QR_RAW, qr);
        log('QR_READY -> ' + QR_PNG);
      } catch (e) { log('qr write failed', e.message); }
    }
    if (connection === 'open') {
      reconnectDelay = 3000;
      connected = true;
      sockRef = sock;
      currentQR = null;
      throttleHits = 0;
      log('CONNECTED as', sock.user?.id);
      try { fs.rmSync(QR_PNG, { force: true }); fs.rmSync(QR_RAW, { force: true }); } catch {}
      setState(db, 'last_connect', new Date().toISOString());
      setState(db, 'heartbeat', Date.now());
      if (!getState(db, 'first_record')) setState(db, 'first_record', Date.now());
      if (sock.user?.id) setState(db, 'my_jid', sock.user.id);
      const groups = await refreshGroups(sock);
      const cfg = loadConfig();
      const w = watchFor(cfg);
      const watched = Object.entries(w).map(([k, v]) => `${k}:${v.mode}`).join(' | ');
      log('watching:', watched, '| groups known:', groups.length);
      flushOutbox().catch(() => {});
      // refresh group metadata every 2h (heavy sync is what triggered WhatsApp's throttle)
      setInterval(() => refreshGroups(sock), 2 * 60 * 60 * 1000);
    }
    if (connection === 'close') {
      connected = false;
      const code = lastDisconnect?.error?.output?.statusCode;
      const loggedOut = code === DisconnectReason.loggedOut;
      log('DISCONNECTED code=', code, 'loggedOut=', loggedOut);
      if (!loggedOut) {
        // 405/428 = WhatsApp refuses the handshake (rate limit / abuse guard).
        // Retrying every minute is what turns a short throttle into a long block,
        // so those codes get a slow, jittered backoff measured in minutes.
        const throttled = code === 405 || code === 428;
        if (throttled) throttleHits++;
        if (throttleHits >= 5) {
          fs.writeFileSync(path.join(ROOT, '.pause'), `auto-paused ${new Date().toISOString()} after ${throttleHits} refusals (code ${code})\n`);
          log(`AUTO-PAUSE: ${throttleHits} penolakan beruntun (kode ${code}) — berhenti mencoba. Hapus .pause untuk mencoba lagi nanti.`);
          setTimeout(() => process.exit(0), 500);
          return;
        }
        const base = throttled ? 10 * 60 * 1000 : reconnectDelay;
        const jitter = Math.floor(Math.random() * (throttled ? 120000 : 3000));
        const wait = Math.min(base + jitter, throttled ? 60 * 60 * 1000 : 120000);
        reconnectDelay = Math.min(reconnectDelay * 2, throttled ? 60 * 60 * 1000 : 120000);
        log('reconnect in', Math.round(wait / 1000), 's');
        setTimeout(start, wait);
      } else {
        log('LOGGED_OUT — scan QR again (auth dir cleared)');
        fs.rmSync(AUTH_DIR, { recursive: true, force: true });
        setTimeout(start, 5000);
      }
    }
  });

  sock.ev.on('messages.upsert', async ({ messages, type }) => {
    if (type !== 'notify' && type !== 'append') return;
    for (const m of messages) {
      const jid = m.key?.remoteJid;
      if (!isSupportedJid(jid)) continue;
      const { body, kind } = bodyOf(m.message);
      if (!body) continue;
      const ctype = chatTypeOf(jid, groupCache.get(jid));
      const cname = chatNameOf(jid, m);
      if (!chatAllowed(ctype, cname)) continue;
      const ts = Number(m.messageTimestamp ?? Math.floor(Date.now() / 1000)) * 1000;
      // in a DM the "chat" and the "sender" are the same party
      const sender = jid.endsWith('@g.us') ? (m.key.participant || m.participant || jid) : jid;
      insertMessage(db, {
        id: m.key.id,
        chat_jid: jid,
        chat_name: cname,
        chat_type: ctype,
        sender_jid: sender,
        sender_name: senderNameFor(jid, sender, m.pushName),
        ts,
        body,
        kind,
        quoted_id: m.message?.extendedTextMessage?.contextInfo?.stanzaId ?? null,
        from_me: !!m.key.fromMe,
      });
      upsertChat(db, jid, cname, jid.endsWith('@g.us'), ctype);

      // Lampiran: unduh & simpan ke folder berkas (antre agar tidak membebani socket)
      if (mediaInfo(m.message)) {
        const sname = senderNameFor(jid, sender, m.pushName);
        queueMedia(() => saveMedia(sock, m, { chatJid: jid, chatName: cname, senderName: sname, ts }));
      }

      // Chat commands: only from the owner's own "message yourself" chat, never from others.
      if (jid === selfJid() && m.key?.fromMe && !handledCmdIds.has(m.key.id)) {
        handledCmdIds.add(m.key.id);
        if (handledCmdIds.size > 500) handledCmdIds.clear();
        const cfgCmd = loadConfig().commands;
        if (cfgCmd !== false && CMD_RE.test(body.trim().replace(/^\/+/, ''))) {
          handleCommand(sock, jid, body).catch((e) => log('command failed:', e.message));
        }
      }
    }
  });

  // Backfill: WhatsApp pushes older messages on a fresh link (syncFullHistory) or after a
  // long disconnect. Store group messages so past windows become reportable.
  sock.ev.on('messaging-history.set', ({ messages, chats, isLatest, progress, syncType, contacts }) => {
    let stored = 0, scanned = 0, chatRows = 0;
    const nc = upsertContacts(contacts);
    log('history contacts stored:', nc);
    // chat names arrive here for every type (groups, channels, DMs)
    for (const c of chats ?? []) {
      const jid = c?.id;
      if (!isSupportedJid(jid) || !c?.name) continue;
      upsertChat(db, jid, c.name, jid.endsWith('@g.us'), chatTypeOf(jid, groupCache.get(jid)));
      chatRows++;
    }
    for (const m of messages ?? []) {
      const jid = m.key?.remoteJid;
      if (!isSupportedJid(jid)) continue;
      scanned++;
      const { body, kind } = bodyOf(m.message);
      if (!body) continue;
      const ctype = chatTypeOf(jid, groupCache.get(jid));
      const cname = chatNameOf(jid, m);
      if (!chatAllowed(ctype, cname)) continue;
      const ts = Number(m.messageTimestamp ?? 0) * 1000;
      if (!ts) continue;
      const sender = jid.endsWith('@g.us') ? (m.key.participant || m.participant || jid) : jid;
      insertMessage(db, {
        id: m.key.id, chat_jid: jid, chat_name: cname, chat_type: ctype,
        sender_jid: sender, sender_name: senderNameFor(jid, sender, m.pushName),
        ts, body, kind,
        quoted_id: m.message?.extendedTextMessage?.contextInfo?.stanzaId ?? null,
        from_me: !!m.key.fromMe,
      });
      upsertChat(db, jid, cname, jid.endsWith('@g.us'), ctype);
      stored++;
    }
    log('history sync', JSON.stringify({ stored, scanned, chatRows, isLatest, syncType }));
    setState(db, 'last_history_sync', new Date().toISOString());
  });

  sock.ev.on('contacts.upsert', (l) => log('contacts.upsert stored:', upsertContacts(l)));
  sock.ev.on('contacts.update', (l) => log('contacts.update stored:', upsertContacts(l)));

  // chat metadata (names, including channels/newsletters) can arrive at any time
  const storeChats = (list) => {
    for (const c of list ?? []) {
      const jid = c?.id;
      if (!isSupportedJid(jid) || !c?.name) continue;
      upsertChat(db, jid, c.name, jid.endsWith('@g.us'), chatTypeOf(jid, groupCache.get(jid)));
    }
  };
  sock.ev.on('chats.upsert', storeChats);
  sock.ev.on('chats.update', storeChats);
  sock.ev.on('chats.set', ({ chats: list } = {}) => storeChats(list));

  return sock;
}

// ---- live QR page (defeats the ~20s QR expiry: the browser always shows the newest one) ----
const PORT = 8787;
const PAGE = `<!doctype html><html lang="id"><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Link WhatsApp — Monitor</title>
<style>
 :root{color-scheme:dark}
 body{margin:0;min-height:100vh;display:grid;place-items:center;background:#0b0b0d;color:#e8e8ea;
      font:15px/1.5 -apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;text-align:center;padding:24px}
 .card{background:#141417;border:1px solid #26262b;border-radius:18px;padding:28px 32px;max-width:460px}
 h1{font-size:18px;margin:0 0 6px;font-weight:600}
 p{margin:6px 0;color:#9a9aa2;font-size:13px}
 img{width:280px;height:280px;background:#fff;border-radius:12px;padding:10px;margin:14px 0}
 ol{text-align:left;color:#c9c9d1;font-size:13px;margin:14px 0 0;padding-left:20px}
 li{margin:4px 0}
 #st{font-size:13px;color:#7bd88f;min-height:18px}
 .ok img,.ok ol,.ok p.scan{display:none}
</style>
<div class="card" id="c">
  <h1 id="t">Tautkan WhatsApp</h1>
  <p class="scan">QR ini otomatis diperbarui — scan kapan pun, tidak akan kedaluwarsa.</p>
  <img id="qr" src="/qr.png" alt="QR">
  <ol>
    <li>Buka WhatsApp di HP</li>
    <li>Pengaturan → <b>Perangkat tertaut</b></li>
    <li><b>Tautkan perangkat</b> → scan QR di atas</li>
  </ol>
  <div id="st"></div>
</div>
<script>
const qr=document.getElementById('qr'),c=document.getElementById('c'),t=document.getElementById('t'),st=document.getElementById('st');
setInterval(()=>{qr.src='/qr.png?t='+Date.now()},2000);
async function poll(){
  try{
    const s=await (await fetch('/status?t='+Date.now())).json();
    if(s.connected){c.classList.add('ok');t.textContent='Tertaut \\u2713';st.textContent=(s.groups||0)+' grup terdeteksi. Halaman ini boleh ditutup.';}
    else{st.textContent=s.qr_available?'Menunggu scan\\u2026':'Menyiapkan QR\\u2026';}
  }catch(e){st.textContent='bridge tidak merespons';}
}
setInterval(poll,2000);poll();
</script></html>`;

http.createServer(async (req, res) => {
  const u = new URL(req.url, 'http://127.0.0.1');
  if (u.pathname === '/qr.png') {
    if (!currentQR) { res.writeHead(404, { 'Content-Type': 'text/plain' }); return res.end('no-qr'); }
    try {
      const buf = await QRCode.toBuffer(currentQR, { width: 640, margin: 2 });
      res.writeHead(200, { 'Content-Type': 'image/png', 'Cache-Control': 'no-store, max-age=0' });
      return res.end(buf);
    } catch (e) { res.writeHead(500); return res.end(String(e.message)); }
  }
  if (u.pathname === '/send' && req.method === 'POST') {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const raw = Buffer.concat(chunks).toString('utf8');
    let text = raw, jid = null, doc = null;
    try {
      const j = JSON.parse(raw);
      if (typeof j === 'object' && j !== null) { text = j.text ?? ''; jid = j.jid ?? null; doc = j.document ?? null; }
    } catch { }
    const to = jid || selfJid();
    if (doc && to) {
      if (!sockRef || !connected) {
        res.writeHead(503, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ ok: false, error: 'bridge not connected' }));
      }
      try {
        await sockRef.sendMessage(to, { document: { url: doc }, fileName: path.basename(doc) });
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ ok: true, sent: 'document', to, file: path.basename(doc) }));
      } catch (e) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ ok: false, error: e.message }));
      }
    }
    if (!text.trim() || !to) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ ok: false, error: 'text and target are required' }));
    }
    const id = enqueue(to, text.trim());
    const sentNow = await flushOutbox();
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ ok: true, queued_id: id, to, sent_now: sentNow, connected }));
  }
  if (u.pathname === '/status') {
    res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    return res.end(JSON.stringify({
      connected, qr_available: !!currentQR, groups: groupCache.size,
      last_connect: getState(db, 'last_connect'),
    }));
  }
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(PAGE);
}).listen(PORT, '127.0.0.1', () => log(`QR page -> http://127.0.0.1:${PORT}`));

// retry anything still queued (bridge was down when the report was written)
setInterval(() => { flushOutbox().catch(() => {}); }, 90 * 1000);

// heartbeat: lets the digest tell "quiet day" apart from "monitoring dead"
setInterval(() => { if (connected) setState(db, 'heartbeat', Date.now()); }, 60 * 1000);

process.on('unhandledRejection', (e) => log('unhandledRejection', e?.message ?? String(e)));
process.on('uncaughtException', (e) => log('uncaughtException', e?.stack ?? String(e)));

log('bridge starting, db=', path.relative(ROOT, 'store.db'), 'last_connect=', getState(db, 'last_connect'));

// macOS: keep the machine from sleeping while the bridge runs. Sleep/wake churn was
// what made this session reconnect dozens of times a day and trip WhatsApp's limiter.
if (process.platform === 'darwin') {
  try {
    const caf = spawn('caffeinate', ['-i', '-s', '-w', String(process.pid)], { stdio: 'ignore' });
    caf.on('error', () => {});
    log('caffeinate aktif (sistem tidak tidur selama bridge hidup)');
  } catch { /* caffeinate optional */ }
}

start();
