#!/bin/bash
# Health check for the WhatsApp group monitor.
# Usage: ./doctor.sh
cd "$(dirname "$0")" || exit 1
ok="✓"; bad="✗"; warn="!"

echo "── WhatsApp Group Monitor — health check ─────────────────"
printf "%s Node.js   : " "$ok"; node -v

# deps
if node -e "require('@whiskeysockets/baileys');require('qrcode')" 2>/dev/null; then
  printf "%s dependensi: baileys %s · qrcode terpasang\n" "$ok" \
    "$(node -e "console.log(require('@whiskeysockets/baileys/package.json').version)")"
else
  printf "%s dependensi belum lengkap — jalankan: npm install\n" "$bad"
fi

# config
if [ -f config.json ]; then
  printf "%s config    : " "$ok"; node -e "
    const c=require('./config.json');
    if(!c.watch){const n=(c.groups||[]).length,p=(c.patterns||[]).length;
      console.log(n||p?'legacy: '+n+' nama + '+p+' pola (grup saja)':'SEMUA grup (legacy)');}
    else console.log(Object.entries(c.watch).map(([k,v])=>k+':'+(v.mode||'?')).join(' | '));"
else
  printf "%s config.json tidak ada (copy dari config.example.json)\n" "$bad"
fi

# proses
n=$(pgrep -f "node .*bridge.mjs" | wc -l | tr -d ' ')
if [ "$n" = "1" ]; then
  printf "%s bridge    : berjalan (pid %s)\n" "$ok" "$(pgrep -f 'node .*bridge.mjs' | head -1)"
elif [ "$n" = "0" ]; then
  printf "%s bridge    : TIDAK berjalan\n" "$bad"
else
  printf "%s bridge    : %s proses berjalan — harus 1 saja (konflik 440)\n" "$bad" "$n"
fi

# socket & heartbeat
if curl -sf --max-time 3 http://127.0.0.1:8787/status >/dev/null 2>&1; then
  curl -s http://127.0.0.1:8787/status | node -e "
    let s='';process.stdin.on('data',d=>s+=d).on('end',()=>{
      const j=JSON.parse(s);
      console.log((j.connected?'✓':'✗')+' whatsapp  : '+(j.connected?'tertaut':'belum tertaut — scan QR di http://127.0.0.1:8787')+(j.groups?' · '+j.groups+' grup':''));
      if(j.last_connect) console.log('  terakhir  : '+j.last_connect);
    })"
else
  printf "%s HTTP 8787 : tidak merespons (bridge mati / port beda)\n" "$bad"
fi

# database
node doctor-db.mjs

# log terakhir
if [ -f logs/bridge.log ]; then
  printf "  log       : %s baris\n" "$(wc -l < logs/bridge.log | tr -d ' ')"
  grep -E "FAILED|uncaughtException|unhandledRejection|MONITORING" logs/bridge.log | tail -3 | sed 's/^/  ! /'
fi

printf "  laporan   : %s arsip di reports/\n" "$(ls -1 reports/*.md 2>/dev/null | wc -l | tr -d ' ')"
echo "──────────────────────────────────────────────────────────"
