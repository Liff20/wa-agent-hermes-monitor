#!/bin/bash
# Posts a finished report to the user's own WhatsApp ("Pesan ke diri sendiri").
# usage: send-report.sh /path/to/report.md
set -euo pipefail
FILE="${1:?usage: send-report.sh <file>}"
curl -sS -X POST "http://127.0.0.1:8787/send" \
  -H 'Content-Type: text/plain; charset=utf-8' \
  --data-binary @"$FILE"
echo
