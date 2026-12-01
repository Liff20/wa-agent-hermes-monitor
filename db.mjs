import { DatabaseSync } from 'node:sqlite';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const ROOT = path.dirname(fileURLToPath(import.meta.url));
export const DB_PATH = path.join(ROOT, 'store.db');

export function openDb() {
  const db = new DatabaseSync(DB_PATH);
  db.exec(`
    PRAGMA journal_mode = WAL;
    CREATE TABLE IF NOT EXISTS messages (
      id          TEXT PRIMARY KEY,
      chat_jid    TEXT NOT NULL,
      chat_name   TEXT,
      chat_type   TEXT,
      sender_jid  TEXT,
      sender_name TEXT,
      ts          INTEGER NOT NULL,
      body        TEXT,
      kind        TEXT,
      quoted_id   TEXT,
      from_me     INTEGER DEFAULT 0
    );
    CREATE INDEX IF NOT EXISTS idx_msg_ts ON messages(ts);
    CREATE INDEX IF NOT EXISTS idx_msg_chat ON messages(chat_jid, ts);
    CREATE TABLE IF NOT EXISTS chats (
      jid       TEXT PRIMARY KEY,
      name      TEXT,
      is_group  INTEGER,
      seen_at   INTEGER
    );
    CREATE TABLE IF NOT EXISTS participants (
      group_jid TEXT NOT NULL,
      jid       TEXT NOT NULL,
      name      TEXT,
      updated   INTEGER,
      PRIMARY KEY (group_jid, jid)
    );
    CREATE TABLE IF NOT EXISTS contacts (
      id      TEXT PRIMARY KEY,
      name    TEXT,
      notify  TEXT,
      lid     TEXT,
      phone   TEXT,
      updated INTEGER
    );
    CREATE TABLE IF NOT EXISTS state (
      key   TEXT PRIMARY KEY,
      value TEXT
    );
    CREATE TABLE IF NOT EXISTS outbox (
      id       INTEGER PRIMARY KEY AUTOINCREMENT,
      jid      TEXT NOT NULL,
      text     TEXT NOT NULL,
      created  INTEGER,
      sent_at  INTEGER
    );
    CREATE TABLE IF NOT EXISTS files (
      msg_id      TEXT PRIMARY KEY,
      chat_jid    TEXT,
      chat_name   TEXT,
      sender_name TEXT,
      ts          INTEGER,
      kind        TEXT,
      mime        TEXT,
      fname       TEXT,
      path        TEXT,
      size        INTEGER
    );
    CREATE INDEX IF NOT EXISTS idx_files_ts ON files(ts);
  `);
  // migration: phone column on participants (added after the first version)
  try { db.exec(`ALTER TABLE participants ADD COLUMN phone TEXT`); } catch { /* already there */ }
  // migration: chat_type (group | community | channel | personal) — added when all chat types became readable
  try { db.exec(`ALTER TABLE messages ADD COLUMN chat_type TEXT`); } catch { /* already there */ }
  try { db.exec(`ALTER TABLE chats ADD COLUMN chat_type TEXT`); } catch { /* already there */ }
  return db;
}

export function upsertChat(db, jid, name, isGroup, chatType = null) {
  db.prepare(
    `INSERT INTO chats (jid, name, is_group, chat_type, seen_at) VALUES (?,?,?,?,?)
     ON CONFLICT(jid) DO UPDATE SET name=COALESCE(excluded.name, chats.name), is_group=excluded.is_group,
       chat_type=COALESCE(excluded.chat_type, chats.chat_type), seen_at=excluded.seen_at`
  ).run(jid, name ?? null, isGroup ? 1 : 0, chatType, Date.now());
}

export function insertMessage(db, m) {
  db.prepare(
    `INSERT OR IGNORE INTO messages (id, chat_jid, chat_name, chat_type, sender_jid, sender_name, ts, body, kind, quoted_id, from_me)
     VALUES (?,?,?,?,?,?,?,?,?,?,?)`
  ).run(
    m.id, m.chat_jid, m.chat_name ?? null, m.chat_type ?? null, m.sender_jid ?? null, m.sender_name ?? null,
    m.ts, m.body ?? null, m.kind ?? 'text', m.quoted_id ?? null, m.from_me ? 1 : 0
  );
}

export function setState(db, key, value) {
  db.prepare(`INSERT INTO state (key, value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value`)
    .run(key, String(value));
}

export function getState(db, key) {
  const row = db.prepare(`SELECT value FROM state WHERE key=?`).get(key);
  return row?.value ?? null;
}
