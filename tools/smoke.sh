#!/bin/sh
# smoke.sh — end-to-end check against a running bridge, from the terminal.
#
# Prerequisites (see README):
#   * the extension is loaded and a signed-in Gemini tab is open;
#   * native-host/install.js has been run, so Chrome can launch the host;
#   * the host is listening (it starts with the extension, not with this script).
#
# Usage:  sh tools/smoke.sh            # uses http://127.0.0.1:8765
#         BASE=http://127.0.0.1:9000 PROMPT='diga apenas ok' sh tools/smoke.sh
set -u

BASE="${BASE:-http://127.0.0.1:8765}"
MODEL="${MODEL:-gemini-auto}"
PROMPT="${PROMPT:-Responda apenas: ok}"

say() { printf '\n=== %s\n' "$1"; }
die() { printf 'FAIL: %s\n' "$1" >&2; exit 1; }

command -v curl >/dev/null 2>&1 || die "curl is required"

# Loopback must never go through a proxy. On machines with ALL_PROXY/HTTP_PROXY set
# globally, curl would try to reach 127.0.0.1 through that proxy and fail with a
# confusing "cannot complete SOCKS5 connection" error.
CURLOPTS="--noproxy 127.0.0.1,localhost"
ERRFILE=$(mktemp)
trap 'rm -f "$ERRFILE"' EXIT

if [ -n "${GEMINI_BRIDGE_TOKEN:-}" ]; then
  AUTH_HEADER="Authorization: Bearer $GEMINI_BRIDGE_TOKEN"
else
  AUTH_HEADER=""
fi

curl_v1() {
  if [ -n "$AUTH_HEADER" ]; then
    curl $CURLOPTS -H "$AUTH_HEADER" "$@"
  else
    curl $CURLOPTS "$@"
  fi
}

say "health ($BASE/health)"
HEALTH=$(curl $CURLOPTS -sS --max-time 10 "$BASE/health") || die "the bridge is not listening on $BASE (start Chrome with the extension loaded)"
printf '%s\n' "$HEALTH"
case "$HEALTH" in
  *'"connected":true'*) ;;
  *) die "the extension is not connected to the host: load the extension and keep a Gemini tab open" ;;
esac

say "GET /v1/models"
MODELS=$(curl_v1 -sS --max-time 10 "$BASE/v1/models") || die "GET /v1/models failed"
printf '%s\n' "$MODELS"
case "$MODELS" in
  *"$MODEL"*) ;;
  *) die "model $MODEL missing from /v1/models" ;;
esac

say "POST /v1/chat/completions (stream:false)"
NONSTREAM=$(curl_v1 -sS --max-time 300 -H 'Content-Type: application/json' \
  -d "{\"model\":\"$MODEL\",\"messages\":[{\"role\":\"user\",\"content\":\"$PROMPT\"}]}" \
  "$BASE/v1/chat/completions") || die "non-streaming completion failed"
printf '%s\n' "$NONSTREAM"
case "$NONSTREAM" in
  *'"content":""'*) die "the bridge returned an empty completion: that is a failure, not an answer" ;;
  *'"content"'*) ;;
  *) die "no content in the non-streaming response" ;;
esac

say "POST /v1/chat/completions (stream:true, SSE)"
STREAM=$(curl_v1 -sS -N --max-time 300 -H 'Content-Type: application/json' \
  -d "{\"model\":\"$MODEL\",\"stream\":true,\"messages\":[{\"role\":\"user\",\"content\":\"$PROMPT\"}]}" \
  "$BASE/v1/chat/completions") || die "streaming completion failed"
printf '%s\n' "$STREAM" | head -n 20
case "$STREAM" in
  *'[DONE]'*) ;;
  *) die "the SSE stream never terminated with [DONE]" ;;
esac
case "$STREAM" in
  *'"delta":{"role":"assistant"'*) ;;
  *) die "the SSE stream did not start with the assistant role chunk" ;;
esac

say "error shape: unknown model must be a 404 model_not_found"
ERR=$(curl_v1 -sS -o "$ERRFILE" -w '%{http_code}' --max-time 10 \
  -H 'Content-Type: application/json' \
  -d '{"model":"does-not-exist","messages":[{"role":"user","content":"x"}]}' \
  "$BASE/v1/chat/completions")
printf 'status=%s body=%s\n' "$ERR" "$(cat "$ERRFILE")"
[ "$ERR" = "404" ] || die "expected 404 for an unknown model, got $ERR"
grep -q 'model_not_found' "$ERRFILE" || die "missing model_not_found error code"

printf '\nOK: the bridge answered models, a blocking turn, an SSE turn and a 404.\n'
