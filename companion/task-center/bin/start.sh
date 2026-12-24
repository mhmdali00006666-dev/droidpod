#!/data/data/com.termux/files/usr/bin/bash
set -euo pipefail
umask 077
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
DATA="$ROOT/data"
LOGS="$ROOT/logs"
PID_FILE="$DATA/task-center.pid"
mkdir -p "$DATA" "$LOGS"
chmod 700 "$DATA" "$LOGS"
if [[ -f "$PID_FILE" ]]; then
  old_pid="$(cat "$PID_FILE" 2>/dev/null || true)"
  if [[ "$old_pid" =~ ^[0-9]+$ ]] && kill -0 "$old_pid" 2>/dev/null; then
    if curl -fsS --max-time 2 http://127.0.0.1:8789/api/health >/dev/null; then
      echo "Task Center already running (PID $old_pid) at http://127.0.0.1:8789"
      exit 0
    fi
    echo "PID file points to a process, but the service is not healthy; refusing to kill it." >&2
    exit 1
  fi
  rm -f "$PID_FILE"
fi
cd "$ROOT"
nohup node "$ROOT/server.js" >> "$LOGS/service.log" 2>&1 &
new_pid=$!
printf '%s\n' "$new_pid" > "$PID_FILE"
chmod 600 "$PID_FILE"
for attempt in {1..20}; do
  if curl -fsS --max-time 1 http://127.0.0.1:8789/api/health >/dev/null; then
    echo "Task Center started (PID $new_pid) at http://127.0.0.1:8789"
    exit 0
  fi
  sleep 0.25
done
echo "Task Center did not become healthy. Recent log:" >&2
tail -40 "$LOGS/service.log" >&2
exit 1
