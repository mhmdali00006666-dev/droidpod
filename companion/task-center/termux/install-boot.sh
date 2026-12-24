#!/data/data/com.termux/files/usr/bin/bash
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
BOOT_DIR="$HOME/.termux/boot"
mkdir -p "$BOOT_DIR"
cat > "$BOOT_DIR/start-droidpod-task-center" <<BOOT
#!/data/data/com.termux/files/usr/bin/bash
set -euo pipefail
sleep 5
"$ROOT/bin/start.sh" >> "$ROOT/logs/boot.log" 2>&1 || true
BOOT
chmod 700 "$BOOT_DIR/start-droidpod-task-center"
echo "Termux:Boot startup hook installed. It starts the local-only dashboard after Android boot."
