#!/data/data/com.termux/files/usr/bin/bash
set -euo pipefail
ROOT="$HOME/droidpod-task-center"; PORT="${1:-4444}"; NAME="${2:-Firefox background browser $PORT}"; mkdir -p "$ROOT/logs" "$ROOT/data"; PID_FILE="$ROOT/data/headless-browser-$PORT.pid"
if [ -s "$PID_FILE" ] && kill -0 "$(cat "$PID_FILE")" 2>/dev/null; then echo "worker already running on port $PORT"; exit 0; fi
GECKODRIVER_PORT="$PORT" WORKER_NAME="$NAME" nohup node "$ROOT/workers/headless-firefox-worker.js" >> "$ROOT/logs/headless-browser-$PORT.log" 2>&1 < /dev/null &
echo $! > "$PID_FILE"; sleep 1
if ! kill -0 "$(cat "$PID_FILE")" 2>/dev/null; then cat "$ROOT/logs/headless-browser-$PORT.log" || true; exit 1; fi
echo "started $NAME (pid $(cat "$PID_FILE"))"
