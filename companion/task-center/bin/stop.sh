#!/data/data/com.termux/files/usr/bin/bash
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
PID_FILE="$ROOT/data/task-center.pid"
if [[ ! -f "$PID_FILE" ]]; then echo "Task Center is not running (no PID file)."; exit 0; fi
pid="$(cat "$PID_FILE" 2>/dev/null || true)"
if [[ ! "$pid" =~ ^[0-9]+$ ]] || ! kill -0 "$pid" 2>/dev/null; then rm -f "$PID_FILE"; echo "Task Center is not running."; exit 0; fi
args="$(tr '\0' ' ' < "/proc/$pid/cmdline" 2>/dev/null || true)"
if [[ "$args" != *"$ROOT/server.js"* ]]; then echo "Refusing to stop PID $pid: it is not the Task Center process." >&2; exit 1; fi
kill -TERM "$pid"
for attempt in {1..20}; do
  if ! kill -0 "$pid" 2>/dev/null; then rm -f "$PID_FILE"; echo "Task Center stopped."; exit 0; fi
  sleep 0.25
done
echo "Task Center did not stop in time; no force kill was issued." >&2
exit 1
