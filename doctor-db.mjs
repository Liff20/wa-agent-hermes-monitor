// DB diagnostics used by doctor.sh — prints health lines, exits 0 always.
import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';

if (!fs.existsSync('store.db')) {
  console.log('! database  : store.db belum ada (normal sebelum tautan pertama)');
  process.exit(0);
}

try {
  const d = new DatabaseSync('store.db', { readOnly: true });
  const one = (sql, params = []) => {
    try { return d.prepare(sql).get(...params); } catch { return null; }
  };
  const now = Date.now();
  const startTodayWib = Math.floor((now + 7 * 3600000) / 86400000) * 86400000 - 7 * 3600000;

  const total = one('SELECT COUNT(*) c FROM messages')?.c ?? 0;
  const today = one('SELECT COUNT(*) c FROM messages WHERE ts >= ?', [startTodayWib])?.c ?? 0;
  const groups = one('SELECT COUNT(DISTINCT chat_jid) c FROM messages')?.c ?? 0;
  const pending = one('SELECT COUNT(*) c FROM outbox WHERE sent_at IS NULL')?.c ?? 0;
  const hb = Number(one("SELECT value FROM state WHERE key='heartbeat'")?.value ?? 0);

  console.log(`✓ database  : ${total} pesan · ${groups} chat · ${today} pesan hari ini`);
  const byType = d.prepare(`
    SELECT COALESCE(chat_type, CASE WHEN chat_jid LIKE '%@g.us' THEN 'group' ELSE 'personal' END) t, COUNT(*) n
    FROM messages GROUP BY t ORDER BY n DESC`).all();
  if (byType.length) console.log('  jenis chat: ' + byType.map((r) => `${r.t}=${r.n}`).join(' · '));
  if (pending) console.log(`! outbox    : ${pending} laporan belum terkirim (dikirim otomatis saat connected)`);
  if (!hb) {
    console.log('✗ heartbeat : belum pernah tercatat');
  } else {
    const lag = Math.round((now - hb) / 60000);
    console.log(lag > 6
      ? `✗ heartbeat : TERAKHIR ${lag} MENIT LALU — monitoring kemungkinan mati`
      : `✓ heartbeat : aktif, ${lag} menit lalu`);
  }
} catch (e) {
  console.log(`✗ database  : tidak bisa dibaca — ${e.message}`);
}
