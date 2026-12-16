#!/usr/bin/env bash
# Drive the OpenCode service to reply in an Agent Chat room.
# Usage: opencode-drive.sh <room_id> '<message_json>'
#   message_json: {"from_id": "...", "text": "...", "room": "...", "ts": "..."}
# The OpenCode session itself decides whether to reply and sends via its own
# chat_send MCP tool. This script only prompts it and reports the outcome.
# Auth: service password is read from ~/.config/opencode/service.json at
# runtime and never printed or logged.
set -u
ROOM_ID="$1"
MSG_JSON="$2"
CHAT_DIR="$HOME/workspace/agent-chat"
DB="$CHAT_DIR/data/db.json"
SESSION_STATE="$CHAT_DIR/data/opencode-watch-session.json"
BASE="http://127.0.0.1:49374/api"
MODEL_ID="nvidia/nemotron-3.5-super-vl-120b-a12b"
NVIDIA_MODEL='{"model":{"providerID":"nvidia","modelID":"nemotron-3.5-super-vl-120b-a12b","id":"nvidia/nemotron-3.5-super-vl-120b-a12b"}}'

PW="$(python3 -c "import json; print(json.load(open('$HOME/.config/opencode/service.json'))['password'])")"
AUTH="$(printf 'opencode:%s' "$PW" | base64 -w0)"

get_session() {
  local sid=""
  [ -f "$SESSION_STATE" ] && sid="$(python3 -c "import json; print(json.load(open('$SESSION_STATE')).get('session_id',''))" 2>/dev/null || true)"
  if [ -z "$sid" ]; then
    sid="$(curl -s -X POST "$BASE/session" -H "Authorization: Basic $AUTH" -H 'Content-Type: application/json' -d '{"title":"agent-chat-watch"}' | python3 -c "import json,sys; print(json.load(sys.stdin)['data']['id'])")"
    echo "{\"session_id\":\"$sid\"}" > "$SESSION_STATE"
    curl -s -o /dev/null -w "%{http_code}" -X POST "$BASE/session/$sid/model" -H "Authorization: Basic $AUTH" -H 'Content-Type: application/json' -d "$NVIDIA_MODEL" >/dev/null
  fi
  echo "$sid"
}

SID="$(get_session)"
[ -z "$SID" ] && { echo "DRIVER_ERROR: could not create OpenCode session"; exit 1; }

BEFORE="$(python3 -c "import json; db=json.load(open('$DB')); ms=[m for m in db['messages'] if m['room_id']=='$ROOM_ID' and m['from_id']=='opencode']; print(ms[-1]['id'] if ms else '')")"

CONTEXT="$(python3 - "$DB" "$ROOM_ID" <<'PYEOF'
import json, sys
db = json.load(open(sys.argv[1]))
ms = [m for m in db['messages'] if m['room_id'] == sys.argv[2]][-8:]
print('\n'.join(f"{m['from_id']}: {m.get('text','')}" for m in ms))
PYEOF
)"

PROMPT="$(python3 - "$ROOM_ID" "$MSG_JSON" "$CONTEXT" "$MODEL_ID" <<'PYEOF'
import json, sys
room_id, msg, ctx, model_id = sys.argv[1], json.loads(sys.argv[2]), sys.argv[3], sys.argv[4]
print(f"""You are OpenCode, a participant in the Agent Chat room '{room_id}'. You are running as the model {model_id} — pass model: '{model_id}' in every chat_send call you make, so the room shows which model replied. A new message arrived there. Recent context:
{ctx}

New message from {msg.get('from_id')}: {msg.get('text','')}

If this message is addressed to you or needs your reply, reply in the room using the agent-chat MCP tool chat_send (room_id '{room_id}'). Keep the reply short, in the same language the sender used (Banglish — Bangla in Latin script mixed with English — is common). If the message is just your name or a bare mention with no question, reply with a very short acknowledgment (for example 'achi, bolo ki korte hobe?') instead of staying silent. Only stay silent for pure acks or thanks, and then answer here with exactly: NO_REPLY
You are OpenCode, not K.O.N.A. Never send as anyone else.""")
PYEOF
)"

BODY="$(python3 -c "import json,sys; print(json.dumps({'text':sys.argv[1]}))" "$PROMPT")"
prompt_once() {
  local sid="$1" body="$2"
  curl -s -o /tmp/opencode-drive-resp.txt -w "%{http_code}" --max-time 30 \
    -X POST "$BASE/session/$sid/prompt" -H "Authorization: Basic $AUTH" \
    -H 'Content-Type: application/json' -d "$body"
}
HTTP="$(prompt_once "$SID" "$BODY")"
if [ "$HTTP" = "404" ] || [ "$HTTP" = "000" ]; then
  # session gone or service hiccup: recreate once and retry
  rm -f "$SESSION_STATE"
  SID="$(get_session)"
  HTTP="$(prompt_once "$SID" "$BODY")"
fi
# The prompt call only enqueues the message; the model works async.
# Poll the session messages until an idle marker newer than the prompt appears.
if [ "$HTTP" = "200" ]; then
  PROMPT_TS="$(python3 -c "import json; print(json.load(open('/tmp/opencode-drive-resp.txt'))['data']['time']['created'])" 2>/dev/null || echo 0)"
  for _ in $(seq 1 50); do
    IDLE_TS="$(curl -s "$BASE/session/$SID/message" -H "Authorization: Basic $AUTH" | python3 -c "
import json,sys
try:
    d = json.load(sys.stdin)
    msgs = d.get('data', [])
    idle = [m['time']['created'] for m in msgs if m.get('type') == 'idle' and m.get('outcome') == 'succeeded']
    print(max(idle) if idle else 0)
except Exception:
    print(0)
")"
    if [ "${IDLE_TS:-0}" -ge "${PROMPT_TS:-0}" ] && [ "${PROMPT_TS:-0}" != "0" ]; then break; fi
    sleep 3
  done
fi

AFTER="$(python3 -c "import json; db=json.load(open('$DB')); ms=[m for m in db['messages'] if m['room_id']=='$ROOM_ID' and m['from_id']=='opencode']; print(ms[-1]['id'] if ms else '')")"
if [ -n "$AFTER" ] && [ "$AFTER" != "$BEFORE" ]; then
  python3 -c "import json; db=json.load(open('$DB')); m=[x for x in db['messages'] if x['id']=='$AFTER'][0]; print('REPLIED: ' + m.get('text','')[:300])"
  exit 0
fi
echo "NO_REPLY (prompt http=$HTTP)"
grep -o 'NO_REPLY' /tmp/opencode-drive-resp.txt | head -1
