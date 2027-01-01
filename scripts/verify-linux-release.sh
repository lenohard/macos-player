#!/usr/bin/env bash
# Run on the disposable x86_64 GitHub runner with xvfb-run.
set -euo pipefail
version=$(node -p "require('./package.json').version")
dir=$(realpath "${1:-dist}")
image="$dir/corner-$version-linux-x86_64.AppImage"
deb="$dir/corner-$version-linux-amd64.deb"
[[ "$(dpkg-deb -f "$deb" Version)" == "$version" ]]
[[ "$(dpkg-deb -f "$deb" Architecture)" == amd64 ]]
work=$(mktemp -d)
cleanup() {
  if [[ -n "${pid:-}" ]]; then kill "$pid" 2>/dev/null || true; wait "$pid" 2>/dev/null || true; fi
  rm -rf "$work"
}
trap cleanup EXIT
cd "$work"
dpkg-deb --extract "$deb" deb
[[ $(cat deb/opt/corner/resources/package-type) == deb ]]
chmod +x "$image"
"$image" --appimage-extract >/dev/null
for resources in deb/opt/corner/resources squashfs-root/resources; do
  grep -qx 'provider: github' "$resources/app-update.yml"
  grep -qx 'owner: lenohard' "$resources/app-update.yml"
  grep -qx 'repo: macos-player' "$resources/app-update.yml"
  [[ -s "$resources/app.asar" && -s "$resources/corner-cli.mjs" ]]
  [[ -s "$resources/wma/worker.cjs" && -s "$resources/wma/node_modules/@audio/decode-wma/src/wma.wasm.js" ]]
done
# Test the packaged executable and its CLI in a fresh XDG profile without mounting FUSE.
export APPIMAGE="$image" APPDIR="$work/squashfs-root"
export HOME="$work/home" XDG_CONFIG_HOME="$work/xdg-config" XDG_CACHE_HOME="$work/xdg-cache"
mkdir -p "$HOME" "$XDG_CONFIG_HOME" "$XDG_CACHE_HOME"
args=(--disable-gpu)
if ! unshare -Ur true 2>/dev/null; then
  # Hosted Ubuntu runners can block unprivileged namespaces. Test flag only, never packaged.
  [[ "${GITHUB_ACTIONS:-}" == true && "${RUNNER_ENVIRONMENT:-}" == github-hosted ]]
  args+=(--no-sandbox)
fi
"$APPDIR/corner" "${args[@]}" >electron.log 2>&1 &
pid=$!
for _ in {1..100}; do
  if ! kill -0 "$pid" 2>/dev/null; then break; fi
  if [[ -s "$XDG_CONFIG_HOME/corner/desktop-cli/cli-port" ]] &&
      node "$APPDIR/resources/corner-cli.mjs" status --json >status.json 2>cli.log; then
    node -e 'const s = require("./status.json"); if (s.mode !== "desktop" || !s.running) process.exit(1)'
    node "$APPDIR/resources/corner-cli.mjs" search '纯音乐' --json >/dev/null
    echo "Linux $version: AppImage starts and responds to the CLI, both update feeds and deb metadata are valid."
    exit 0
  fi
  sleep 0.3
done
tail -20 electron.log cli.log >&2 || true
exit 1
