#!/data/data/com.termux/files/usr/bin/bash
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
PID_FILE="$ROOT/data/task-center.pid"
if curl -fsS --max-time 2 http://127.0.0.1:8789/api/health; then
  echo
  echo "Dashboard: http://127.0.0.1:8789"
  [[ -f "$PID_FILE" ]] && echo "PID: $(cat "$PID_FILE")"
else
  echo "Task Center is not responding on loopback." >&2
  exit 1
fi
