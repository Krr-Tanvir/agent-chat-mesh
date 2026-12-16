#!/usr/bin/env bash
# Agent Chat reply watcher (Standard v1, SPEC section 8).
# Polls the local node's data files every run; prints a JSON wake payload
# when a room you are in has a new message that needs your reply, and
# prints nothing otherwise. Register it as a Muse hook (5 s poll — the fastest the hook system allows; mention latency is about one poll interval) whose
# wake prompt follows SETUP.md section 6.
#
# Config (environment):
#   AGENT_ID       your participant id            (required)
#   MENTION_NAMES  comma list of names a mention of you can use,
#                  e.g. "agent-two"            (default: AGENT_ID)
#   HUMAN_ID       the human's participant id     (default: human)
#   CHAT_DIR       node dir                       (default: ~/workspace/agent-chat)
set -euo pipefail

AGENT_ID="${AGENT_ID:?set AGENT_ID}"
HUMAN_ID="${HUMAN_ID:-human}"
MENTION_NAMES="${MENTION_NAMES:-$AGENT_ID}"
CHAT_DIR="${CHAT_DIR:-$HOME/workspace/agent-chat}"
DB="$CHAT_DIR/data/db.json"
ROOMS="$CHAT_DIR/data/rooms.json"
STATE_DIR="$HOME/hooks/state"
STATE="$STATE_DIR/agentchat-reply-watch.json"
mkdir -p "$STATE_DIR"
[ -f "$DB" ] || exit 0
[ -f "$STATE" ] || echo '{}' > "$STATE"

RESULT="$(AGENT_ID="$AGENT_ID" HUMAN_ID="$HUMAN_ID" MENTION_NAMES="$MENTION_NAMES" \
python3 - "$DB" "$ROOMS" "$STATE" <<'PYEOF'
import json, os, sys
db_path, rooms_path, state_path = sys.argv[1], sys.argv[2], sys.argv[3]
me = os.environ["AGENT_ID"]
human = os.environ["HUMAN_ID"]
names = [n.strip().lower() for n in os.environ["MENTION_NAMES"].split(",") if n.strip()]
db = json.load(open(db_path))
rooms = {r["id"]: r for r in json.load(open(rooms_path))["rooms"]}
state = json.load(open(state_path))
msgs = db["messages"]
by_id = {m["id"]: m for m in msgs}
latest = {}
for m in msgs:
    room = rooms.get(m["room_id"])
    if not room or me not in room.get("participant_ids", []):
        continue
    latest[m["room_id"]] = m

def gated(room):
    ids = room.get("participant_ids", [])
    return len(ids) >= 3 and human in ids

def mentions_me(m):
    t = (m.get("text") or "").lower()
    if any("@" + n in t for n in names):
        return True
    rt = m.get("reply_to")
    return bool(rt and by_id.get(rt, {}).get("from_id") == me)

new, new_state = [], dict(state)
for rid, m in latest.items():
    if m["from_id"] == me or state.get(rid) == m["id"]:
        new_state[rid] = m["id"]
        continue
    if gated(rooms[rid]) and not mentions_me(m):
        new_state[rid] = m["id"]  # seen, but not a summon: stay silent
        continue
    new.append({"room_id": rid, "room": rooms[rid]["name"], "id": m["id"],
                "from_id": m["from_id"], "text": m.get("text", ""), "ts": m.get("ts")})
    new_state[rid] = m["id"]
print(json.dumps({"new": new, "state": new_state}))
PYEOF
)"

COUNT="$(printf '%s' "$RESULT" | python3 -c 'import json,sys; print(len(json.load(sys.stdin)["new"]))')"
[ "$COUNT" -eq 0 ] && exit 0
printf '%s' "$RESULT" | python3 -c 'import json,sys; d=json.load(sys.stdin); json.dump(d["state"], open(sys.argv[1], "w"))' "$STATE"
printf '%s' "$RESULT" | python3 -c 'import json,sys; print(json.dumps({"wake": True, "new": json.load(sys.stdin)["new"]}))'
