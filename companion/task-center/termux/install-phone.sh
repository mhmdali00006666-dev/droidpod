#!/data/data/com.termux/files/usr/bin/bash
set -euo pipefail

REPOSITORY="mhmdali00006666-dev/droidpod"
BRANCH="feature/background-task-center"
BUNDLE_PATH="task-center/release/task-center-bundle.zip.b64"
LOCAL_BUNDLE="${1:-}"
DEST="$HOME/droidpod-task-center"
TMP_BASE="${TMPDIR:-$HOME/tmp}"
mkdir -p "$TMP_BASE"
TMP="$(mktemp -d "$TMP_BASE/task-center-install.XXXXXX")"
trap 'rm -rf "$TMP"' EXIT

command -v node >/dev/null || { echo "Node.js is not installed in Termux." >&2; exit 1; }
command -v curl >/dev/null || { echo "curl is required." >&2; exit 1; }
command -v unzip >/dev/null || { echo "unzip is required." >&2; exit 1; }
node -e 'if (Number(process.versions.node.split(".")[0]) < 20) process.exit(1)' || { echo "Node.js 20 or later is required." >&2; exit 1; }

if [[ -n "$LOCAL_BUNDLE" ]]; then
  [[ -f "$LOCAL_BUNDLE" ]] || { echo "Bundle file not found: $LOCAL_BUNDLE" >&2; exit 1; }
  cp "$LOCAL_BUNDLE" "$TMP/bundle.zip"
else
  DEFAULT_DOWNLOAD="$HOME/storage/downloads/droidpod-task-center-v0.2.1.zip"
  if [[ -f "$DEFAULT_DOWNLOAD" ]]; then
    cp "$DEFAULT_DOWNLOAD" "$TMP/bundle.zip"
  elif command -v gh >/dev/null; then
    gh api -H "Accept: application/vnd.github.raw" "repos/${REPOSITORY}/contents/${BUNDLE_PATH}?ref=${BRANCH}" > "$TMP/bundle.zip.b64"
    base64 -d "$TMP/bundle.zip.b64" > "$TMP/bundle.zip"
  else
    echo "Install GitHub CLI and sign in, or place droidpod-task-center-v0.2.1.zip in Download." >&2
    exit 1
  fi
fi
unzip -tq "$TMP/bundle.zip" >/dev/null
unzip -q "$TMP/bundle.zip" -d "$TMP/unpacked"
SOURCE="$TMP/unpacked/task-center"
[[ -f "$SOURCE/server.js" && -f "$SOURCE/package.json" ]] || { echo "The downloaded Task Center bundle is incomplete." >&2; exit 1; }
(cd "$SOURCE" && npm test)

if [[ -f "$DEST/data/tasks.json" ]]; then
  node - "$DEST/data/tasks.json" <<'NODE'
const fs = require('node:fs');
try {
  const tasks = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));
  const unsafe = Array.isArray(tasks) && tasks.some(task => task && (task.status === 'running' || task.screenLeaseWorkerId || (task.kind === 'phone' && task.status === 'running' && task.workerId)));
  if (unsafe) { console.error('توجد مهمة تعمل أو حجز شاشة محفوظ. أوقف المهام وحرر الشاشة بأمان قبل التحديث.'); process.exit(2); }
} catch (error) { console.error('تعذر التحقق من حالة المهام؛ أوقفت التحديث للحفاظ على الحالة.'); process.exit(3); }
NODE
fi
if [[ -x "$DEST/bin/stop.sh" ]]; then "$DEST/bin/stop.sh"; fi

mkdir -p "$DEST"
for file in server.js package.json README.md .gitignore; do [[ -f "$SOURCE/$file" ]] && cp "$SOURCE/$file" "$DEST/$file"; done
for dir in public lib bin termux test; do
  [[ -d "$SOURCE/$dir" ]] && { mkdir -p "$DEST/$dir"; cp -R "$SOURCE/$dir/." "$DEST/$dir/"; }
done
mkdir -p "$DEST/data" "$DEST/logs"
chmod 700 "$DEST/data" "$DEST/logs"
chmod +x "$DEST/bin/"*.sh "$DEST/termux/"*.sh

cd "$DEST"
npm test
./bin/start.sh
./bin/status.sh

if command -v pm >/dev/null && pm list packages 2>/dev/null | grep -q 'com.termux.boot'; then
  ./termux/install-boot.sh
else
  echo "Termux:Boot was not detected; automatic startup was not enabled."
fi

echo "Installed safely at: $DEST"
echo "Dashboard (on this phone): http://127.0.0.1:8789"
echo "لوحة التحكم محمية بمفتاح محلي. اعرضه بالأمر: cd \"$DEST\" && ./bin/dashboard-key.sh"
echo "مفتاح العامل مستقل ومحفوظ في: $DEST/data/worker.token"
