#!/usr/bin/env bash
# Build and publish DroidPod Parallel using its persistent local Termux key.
# The private keystore stays on the phone and is never uploaded to GitHub.
set -euo pipefail
DIR="$(cd "$(dirname "$0")" && pwd)"
ROOT="$(cd "$DIR/.." && pwd)"
KEY_DIR="$HOME/.local/share/droidpod-signing"
export ANDROID_HOME="$HOME/android/sdk"
export KEYSTORE_PATH="$KEY_DIR/droidpod-owner.jks"
export KEYSTORE_PASS="$(cat "$KEY_DIR/keystore-password")"
export KEY_ALIAS=droidpod-owner
export KEY_PASS="$KEYSTORE_PASS"
export APP_ID=me.hyunseob.droidpod.parallel
export APP_R_PACKAGE=me.hyunseob.droidpod
[ -s "$KEYSTORE_PATH" ] || { echo "Signing keystore not found." >&2; exit 1; }
command -v gh >/dev/null 2>&1 || { echo "GitHub CLI is required." >&2; exit 1; }
gh auth status >/dev/null
VERSION="$(python3 - "$DIR/AndroidManifest.xml" <<'PYVERSION'
from pathlib import Path
import re, sys
text = Path(sys.argv[1]).read_text()
m = re.search(r'android:versionName="([^"]+)"', text)
if not m: raise SystemExit("versionName missing from manifest")
print(m.group(1))
PYVERSION
)"
[[ "$VERSION" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || { echo "Invalid app version." >&2; exit 1; }
BRANCH="$(git -C "$ROOT" branch --show-current)"
[ "$BRANCH" = "feat/parallel-v0.14.0-integration" ] || { echo "Wrong branch: $BRANCH" >&2; exit 1; }
[ -s "$ROOT/tsfunnel/libtsfunnel.so" ] || { echo "ARM64 libtsfunnel.so is missing." >&2; exit 1; }
bash "$DIR/build.sh"
ASSET="$DIR/build/droidpod-v${VERSION}.apk"
cp "$DIR/build/droidpod.apk" "$ASSET"
(cd "$DIR/build" && sha256sum "droidpod-v${VERSION}.apk" > SHA256SUMS.txt)
gh release create "v${VERSION}" "$ASSET" "$DIR/build/SHA256SUMS.txt" \
  --title "DroidPod Parallel v${VERSION}" \
  --notes "Parallel DroidPod build. Package: me.hyunseob.droidpod.parallel. Signed with the persistent owner key." \
  --target "$BRANCH"
echo "Published DroidPod Parallel v${VERSION}"
