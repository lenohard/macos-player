#!/bin/bash
# Validate the actual two distributions. A signature on the build directory alone is insufficient.
set -euo pipefail
version=$(node -p "require('./package.json').version")
dir=${1:-dist}
prefix="$dir/corner-$version-mac-arm64"
work=$(mktemp -d)
cleanup() {
  if [[ -d "$work/mounted" ]]; then
    hdiutil detach "$work/mounted" -quiet || { echo "Unmount $work/mounted before removing temporary files" >&2; return 1; }
  fi
  rm -rf "$work"
}
trap cleanup EXIT

verify() {
  local app="$1" info="$1/Contents/Info.plist" config="$1/Contents/Resources/app-update.yml"
  codesign --verify --deep --strict --verbose=2 "$app" 2>"$work/verify.log" || { tail -20 "$work/verify.log" >&2; return 1; }
  codesign -dvvv "$app" 2>"$work/signature"
  grep -q '^Authority=Developer ID Application:' "$work/signature"
  grep -qx 'TeamIdentifier=285P3M6846' "$work/signature"
  grep -q 'flags=.*runtime' "$work/signature"
  [[ $(/usr/libexec/PlistBuddy -c 'Print :CFBundleIdentifier' "$info") == 'com.lenohard.corner.desktop' ]]
  [[ $(/usr/libexec/PlistBuddy -c 'Print :CFBundleShortVersionString' "$info") == "$version" ]]
  local wma="$app/Contents/Resources/wma"
  [[ -s "$wma/worker.cjs" && -s "$wma/node_modules/@audio/decode-wma/src/wma.wasm.js" ]]
  grep -qx 'provider: github' "$config"
  grep -qx 'owner: lenohard' "$config"
  grep -qx 'repo: macos-player' "$config"
  echo "Developer ID, runtime, version and update feed verified for $app"
  grep '^CDHash=' "$work/signature" >> "$work/hashes"
}

ditto -x -k "$prefix.zip" "$work/zip"
verify "$work/zip/corner.app"
hdiutil attach -nobrowse -readonly -noautoopen -mountpoint "$work/mounted" "$prefix.dmg" -quiet
verify "$work/mounted/corner.app"
[[ $(sort -u "$work/hashes" | wc -l) -eq 1 ]]
cmp "$work/zip/corner.app/Contents/Resources/app.asar" "$work/mounted/corner.app/Contents/Resources/app.asar"
echo "The DMG and ZIP contain the same signed Corner $version."
