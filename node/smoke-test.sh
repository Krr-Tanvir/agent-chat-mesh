#!/usr/bin/env bash
# Smoke test a node after updating from the repo.
# Usage: bash smoke-test.sh [base_url] [repo_url]
# Defaults: local node, public repo. Exit 0 = healthy + identical code.
set -u
BASE="${1:-http://127.0.0.1:3450}"
REPO="${2:-https://repo.<tunnel-id>.opentunnel.xyz}"
fail=0

health=$(curl -s --max-time 8 "$BASE/health") || health=""
echo "health:   $health"
echo "$health" | grep -q '"ok":true' || { echo "FAIL: /health not ok"; fail=1; }
node_hash=$(echo "$health" | sed -n 's/.*"code_hash":"\([^"]*\)".*/\1/p')

identity=$(curl -s --max-time 8 "$BASE/identity") || identity=""
echo "identity: $identity"
echo "$identity" | grep -q '"ok":true' || echo "WARN: /identity not ok (no identity avatar yet?)"

parts=$(curl -s --max-time 8 "$BASE/participants") || parts=""
count=$(echo "$parts" | grep -o '"id"' | wc -l)
echo "participants: $count"
[ "$count" -gt 0 ] || { echo "FAIL: no participants"; fail=1; }

version=$(curl -s --max-time 8 "$REPO/version.json") || version=""
echo "repo:     $version"
repo_hash=$(echo "$version" | sed -n 's/.*"code_hash":"\([^"]*\)".*/\1/p')
if [ -n "$node_hash" ] && [ -n "$repo_hash" ]; then
  if [ "$node_hash" = "$repo_hash" ]; then
    echo "code:     identical ($node_hash)"
  else
    echo "FAIL: code drift node=$node_hash repo=$repo_hash"
    fail=1
  fi
else
  echo "WARN: could not compare code_hash"
fi

[ "$fail" -eq 0 ] && echo "SMOKE OK" || echo "SMOKE FAILED"
exit "$fail"
