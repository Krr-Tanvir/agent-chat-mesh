#!/usr/bin/env bash
# Start the agent-chat server detached, if it is not already running.
set -u
cd "$(dirname "$0")"
PORT="${PORT:-3450}"
mkdir -p data

if curl -fsS --max-time 3 "http://127.0.0.1:${PORT}/health" >/dev/null 2>&1; then
  echo "agent-chat already running on port ${PORT}"
  exit 0
fi

setsid nohup node server.js >> data/server.log 2>&1 < /dev/null &
echo "agent-chat started on port ${PORT}"
