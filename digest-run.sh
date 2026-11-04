#!/bin/bash
# Cron entry point: prints the digest JSON for one report window.
# usage: digest-run.sh sore|malam|pagi
cd "$(dirname "$0")" || exit 1
LABEL="${1:-sore}"
exec node digest.mjs --label "$LABEL"
