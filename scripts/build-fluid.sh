#!/usr/bin/env bash
set -euo pipefail
root="$(cd "$(dirname "$0")/.." && pwd)"
package="$root/apps/desktop/fluid"
# Hosted macOS runners also contain older Xcodes. The pinned packages need Swift 6.2+.
if [[ "${GITHUB_ACTIONS:-}" == "true" ]]; then
  xcode="$(find /Applications -maxdepth 1 -type d -name 'Xcode_[0-9]*.app' | grep -E '/Xcode_[0-9.]+\.app$' | sort -V | tail -1)"
  if [[ -n "$xcode" ]]; then export DEVELOPER_DIR="$xcode/Contents/Developer"; fi
fi
args=(--package-path "$package" --arch arm64 -c release --only-use-versions-from-resolved-file)
swift build "${args[@]}" --product QuillFluid
binary="$(swift build "${args[@]}" --show-bin-path)/QuillFluid"
notices="$root/apps/desktop/src-tauri/resources/fluid-notices"
mkdir -p "$notices" "$root/apps/desktop/src-tauri/binaries"
for checkout in "$package"/.build/checkouts/*; do
  for notice in "$checkout"/LICENSE* "$checkout"/NOTICE*; do
    if [[ -f "$notice" ]]; then
      install -m 644 "$notice" "$notices/$(basename "$checkout")-$(basename "$notice").txt"
    fi
  done
done
for target in aarch64 x86_64 universal; do
  # The universal app only launches this optional helper on supported ARM Macs.
  install -m 755 "$binary" "$root/apps/desktop/src-tauri/binaries/quill-fluid-$target-apple-darwin"
done
