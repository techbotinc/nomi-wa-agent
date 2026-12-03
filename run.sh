#!/usr/bin/env bash
# Nomi WA Agent — auto-restart loop.
# Termux me sirf ye ek command chalao:  bash run.sh
# Agent band ho, crash ho ya dashboard se Restart dabao — ye loop use
# 3 second me dobara chalu kar deta hai. Rokne ke liye Ctrl+C.
cd "$(dirname "$0")" || exit 1
if command -v termux-wake-lock >/dev/null 2>&1; then
  termux-wake-lock
  echo "Wake-lock ON (phone soye ga nahi jab tak Termux chalu hai)"
fi
while true; do
  node src/index.js
  echo "--- Agent band hua. 3 second me dobara chalu ho raha hai... (rokne ke liye Ctrl+C) ---"
  sleep 3
done
