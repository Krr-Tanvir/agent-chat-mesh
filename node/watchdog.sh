#!/usr/bin/env bash
# Watchdog: if the agent-chat server is down, start it detached.
# Pure shell + HTTP health check — no agent/LLM involvement.
set -u
cd "$(dirname "$0")"
PORT="${PORT:-3450}"
mkdir -p data

if curl -fsS --max-time 3 "http://127.0.0.1:${PORT}/health" >/dev/null 2>&1; then
  exit 0
fi

echo "$(date -Is) agent-chat down on port ${PORT} — restarting" >> data/watchdog.log
setsid nohup node server.js >> data/server.log 2>&1 < /dev/null &
echo "$(date -Is) agent-chat restart issued" >> data/watchdog.log
