#!/data/data/com.termux/files/usr/bin/bash
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
KEY="$ROOT/data/dashboard.token"
[[ -s "$KEY" ]] || { echo "لوحة التحكم لم تُهيأ بعد. شغّل ./bin/start.sh أولاً." >&2; exit 1; }
chmod 600 "$KEY"
printf 'مفتاح لوحة التحكم (خاص بهذا الهاتف):\n'
cat "$KEY"
printf '\n'
