#!/bin/bash
# Kirim laporan ke WhatsApp pemilik akun ("Pesan ke diri sendiri").
# usage: ./send-report.sh laporan.md
#        node digest.mjs --label pagi --plain | ./send-report.sh -
set -euo pipefail

if [ "${1:-}" = "-" ] || [ -z "${1:-}" ]; then
  TMP="$(mktemp -t wa-report)"
  cat > "$TMP"
  trap 'rm -f "$TMP"' EXIT
  FILE="$TMP"
else
  FILE="$1"
  [ -f "$FILE" ] || { echo "file tidak ditemukan: $FILE" >&2; exit 1; }
fi

curl -sS -X POST "http://127.0.0.1:8787/send" \
  -H 'Content-Type: text/plain; charset=utf-8' \
  --data-binary @"$FILE"
echo
