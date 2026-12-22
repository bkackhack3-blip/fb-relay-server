#!/usr/bin/env bash
# fb-relay worker: push SOURCE_URL into a Facebook Live stream, capture the
# signed *.fbcdn.net playback URL, and publish status back to this repo.
set -uo pipefail

: "${JOB_ID:?JOB_ID missing}"
: "${SOURCE_URL:?SOURCE_URL missing}"
IS_FB_LINK=0
if printf '%s' "$SOURCE_URL" | grep -qiE '^https?://([a-z0-9.-]+\.)?(facebook\.com|fb\.watch|fb\.com)/'; then
  IS_FB_LINK=1
fi
if [ "$IS_FB_LINK" = "0" ]; then
  : "${STREAM_KEY:?STREAM_KEY missing}"
  : "${FB_TOKEN:?FB_TOKEN missing}"
fi
DURATION="${DURATION_SECONDS:-19800}"      # 5.5h default, under the 6h job cap
REFRESH_HOURS="${REFRESH_HOURS:-11}"
REFRESH_SECONDS=$(( REFRESH_HOURS * 3600 ))
GRAPH="https://graph.facebook.com/v19.0"
INGEST="rtmp://live-api-s.facebook.com:443/rtmp/${STREAM_KEY}"
CHANNEL_ID="${CHANNEL_ID:-$JOB_ID}"
STATUS_FILE="status/${CHANNEL_ID}.json"

echo "::add-mask::${STREAM_KEY}"
echo "::add-mask::${FB_TOKEN}"

command -v ffmpeg >/dev/null || { sudo apt-get update -qq && sudo apt-get install -y -qq ffmpeg; }
command -v jq >/dev/null || sudo apt-get install -y -qq jq

STARTED=$(date -u +%s)
STARTED_AT=$(date -u +%Y-%m-%dT%H:%M:%SZ)
FFLOG="/tmp/ffmpeg.log"

PHASE="starting"
PLAYBACK_URL=""
PLAYBACK_KIND=""
LIVE_VIDEO_ID=""
LAST_ERROR=""
FF_PID=""

write_status() {
  mkdir -p status
  local now elapsed ends_at run_url
  now=$(date -u +%s)
  elapsed=$(( now - STARTED ))
  ends_at=$(date -u -d "@$(( STARTED + DURATION ))" +%Y-%m-%dT%H:%M:%SZ 2>/dev/null || echo "")
  run_url="${GITHUB_SERVER_URL:-https://github.com}/${GITHUB_REPOSITORY:-}/actions/runs/${GITHUB_RUN_ID:-}"
  local bytes
  bytes=$(( $(grep -oE 'size=[[:space:]]*[0-9]+' "$FFLOG" 2>/dev/null | tail -1 | grep -oE '[0-9]+' || echo 0) * 1024 ))
  jq -n \
    --argjson bytes_pushed "$bytes" \
    --arg job_id "$JOB_ID" \
    --arg channel_id "$CHANNEL_ID" \
    --arg run_id "${GITHUB_RUN_ID:-}" \
    --arg run_url "$run_url" \
    --arg phase "$PHASE" \
    --arg source_url "$SOURCE_URL" \
    --arg playback_url "$PLAYBACK_URL" \
    --arg playback_kind "$PLAYBACK_KIND" \
    --arg live_video_id "$LIVE_VIDEO_ID" \
    --arg error "$LAST_ERROR" \
    --arg started_at "$STARTED_AT" \
    --arg ends_at "$ends_at" \
    --arg updated_at "$(date -u +%Y-%m-%dT%H:%M:%SZ)" \
    --argjson duration_seconds "$DURATION" \
    --argjson elapsed_seconds "$elapsed" \
    '{job_id:$job_id, channel_id:$channel_id, run_id:$run_id, run_url:$run_url,
      phase:$phase, source_url:$source_url, playback_url:$playback_url,
      playback_kind:$playback_kind, live_video_id:$live_video_id, error:$error,
      started_at:$started_at, ends_at:$ends_at, duration_seconds:$duration_seconds,
      elapsed_seconds:$elapsed_seconds, bytes_pushed:$bytes_pushed, updated_at:$updated_at}' > "$STATUS_FILE"
}

commit_status() {
  git config user.name "fb-relay-bot" >/dev/null 2>&1
  git config user.email "fb-relay-bot@users.noreply.github.com" >/dev/null 2>&1
  git add -A status >/dev/null 2>&1
  git diff --cached --quiet && return 0
  git commit -q -m "status: ${CHANNEL_ID} ${PHASE}" >/dev/null 2>&1 || return 0
  local i
  for i in 1 2 3 4 5; do
    if git push -q origin HEAD:main >/dev/null 2>&1; then return 0; fi
    git pull -q --rebase --autostash origin main >/dev/null 2>&1 || true
  done
  return 0
}

publish() {
  write_status
  commit_status
}

graph_get() { curl -sS --max-time 25 "$1"; }

# Pull the signed playback URL out of the live video's embed payload.
resolve_playback() {
  local resp vid embed url
  resp=$(graph_get "${GRAPH}/me/live_videos?fields=id,status,stream_url,secure_stream_url,embed_html,permalink_url&access_token=${FB_TOKEN}")
  if echo "$resp" | jq -e '.error' >/dev/null 2>&1; then
    LAST_ERROR=$(echo "$resp" | jq -r '.error.message // "graph error"' | head -c 300)
    PHASE="error"
    return 1
  fi
  vid=$(echo "$resp" | jq -r '[.data[]? | select((.status // "") | test("LIVE"; "i"))][0].id // empty')
  [ -z "$vid" ] && vid=$(echo "$resp" | jq -r '.data[0].id // empty')
  [ -z "$vid" ] && { LAST_ERROR="no live video found on this token"; PHASE="error"; return 1; }
  LIVE_VIDEO_ID="$vid"
  embed=$(echo "$resp" | jq -r --arg id "$vid" '.data[]? | select(.id == $id) | .embed_html // empty')
  if [ -z "$embed" ]; then
    embed=$(graph_get "${GRAPH}/${vid}?fields=embed_html,permalink_url&access_token=${FB_TOKEN}" | jq -r '.embed_html // empty')
  fi
  url=$(printf '%s' "$embed" | grep -oE 'https:[^"'"'"'\\ ]+\.mpd[^"'"'"'\\ ]*' | head -1)
  if [ -n "$url" ]; then
    PLAYBACK_URL="$url"; PLAYBACK_KIND="dash"
  else
    url=$(printf '%s' "$embed" | grep -oE 'https:[^"'"'"'\\ ]+\.m3u8[^"'"'"'\\ ]*' | head -1)
    if [ -n "$url" ]; then
      PLAYBACK_URL="$url"; PLAYBACK_KIND="hls"
    fi
  fi
  if [ -z "$PLAYBACK_URL" ]; then
    url=$(graph_get "${GRAPH}/${vid}?fields=stream_url,secure_stream_url,permalink_url&access_token=${FB_TOKEN}" | jq -r '.secure_stream_url // .stream_url // empty')
    if [ -n "$url" ]; then PLAYBACK_URL="$url"; PLAYBACK_KIND="source"; fi
  fi
  if [ -n "$PLAYBACK_URL" ]; then LAST_ERROR=""; fi
  return 0
}

cleanup() {
  if [ -n "$FF_PID" ] && kill -0 "$FF_PID" 2>/dev/null; then
    kill "$FF_PID" 2>/dev/null
    sleep 1
    kill -9 "$FF_PID" 2>/dev/null
  fi
}
trap cleanup EXIT

if [ "$IS_FB_LINK" = "1" ]; then
  # Facebook link as the source: resolve it to the signed fbcdn URL and hand
  # that straight back. No ffmpeg push and no token involved.
  PHASE="starting"
  LAST_ERROR=""
  publish
  RES=$(python3 scripts/resolve_fb.py "$SOURCE_URL" 2>&1 | tail -1)
  URL=$(printf '%s' "$RES" | jq -r '.hd // .sd // .dash // empty' 2>/dev/null)
  if [ -n "$URL" ]; then
    PLAYBACK_URL="$URL"
    PLAYBACK_KIND="mp4"
    PHASE="running"
    LAST_ERROR=""
    publish
    exit 0
  fi
  PHASE="error"
  LAST_ERROR="resolve failed: $(printf '%s' "$RES" | jq -r '.error // .' 2>/dev/null | head -c 300)"
  publish
  exit 1
fi

publish

ffmpeg -hide_banner -nostdin -loglevel warning -re -i "$SOURCE_URL" \
  -c:v copy -c:a copy -f flv "$INGEST" >"$FFLOG" 2>&1 &
FF_PID=$!
sleep 8
if ! kill -0 "$FF_PID" 2>/dev/null; then
  PHASE="error"
  LAST_ERROR="ffmpeg exited: $(tail -c 600 "$FFLOG" | tr '\n' ' ')"
  publish
  exit 1
fi

PHASE="running"
NEXT_REFRESH=0
LAST_COMMIT=0
while :; do
  NOW=$(date -u +%s)
  ELAPSED=$(( NOW - STARTED ))
  if ! kill -0 "$FF_PID" 2>/dev/null; then
    PHASE="error"
    LAST_ERROR="ffmpeg exited: $(tail -c 600 "$FFLOG" | tr '\n' ' ')"
    publish
    exit 1
  fi
  if [ "$NOW" -ge "$NEXT_REFRESH" ]; then
    resolve_playback || true
    NEXT_REFRESH=$(( NOW + REFRESH_SECONDS ))
    publish
    LAST_COMMIT=$NOW
  fi
  if [ $(( NOW - LAST_COMMIT )) -ge 300 ]; then
    publish
    LAST_COMMIT=$NOW
  fi
  if [ "$ELAPSED" -ge "$DURATION" ]; then
    PHASE="ended"
    LAST_ERROR=""
    publish
    exit 0
  fi
  sleep 15
done
