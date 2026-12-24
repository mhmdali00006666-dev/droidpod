#!/data/data/com.termux/files/usr/bin/bash
set -euo pipefail
ROOT="$HOME/droidpod-task-center"; PORT="${1:-4444}"; PID_FILE="$ROOT/data/headless-browser-$PORT.pid"
if [ -s "$PID_FILE" ]; then PID="$(cat "$PID_FILE")"; kill "$PID" 2>/dev/null || true; rm -f "$PID_FILE"; echo "stopped worker on port $PORT"; else echo "worker is not recorded on port $PORT"; fi
