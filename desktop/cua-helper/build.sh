#!/usr/bin/env bash
# 编译 cua-helper（本机架构即可）：bash desktop/cua-helper/build.sh → desktop/cua-helper/bin/cua-helper
set -euo pipefail
DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
mkdir -p "$DIR/bin"
# Some CLT installs select a beta SDK newer than the active swiftc.
if [[ -z "${SDKROOT:-}" && -d /Library/Developer/CommandLineTools/SDKs/MacOSX26.5.sdk ]] && swiftc -version 2>/dev/null | grep -q 'Swift version 6.3'; then
  export SDKROOT=/Library/Developer/CommandLineTools/SDKs/MacOSX26.5.sdk
fi
# Embed the sandboxed card renderer so the single signed helper is relocatable.
ASSETS="$(mktemp -d)/GenieAssets.swift"
trap 'rm -f "$ASSETS"; rmdir "$(dirname "$ASSETS")"' EXIT
{
  echo 'import Foundation'
  echo 'enum GenieAssets {'
  for ext in js css; do
    printf 'static let %s = String(decoding: Data(base64Encoded: "' "$ext"
    base64 <"$DIR/Resources/genie-ui.$ext" | tr -d '\n'
    echo '")!, as: UTF8.self)'
  done
  echo '}'
} >"$ASSETS"
swiftc -O -swift-version 5 \
  -target "$(uname -m)-apple-macos13.0" \
  -o "$DIR/bin/cua-helper" \
  "$DIR"/Sources/*.swift "$DIR"/Sources/LivePilot/*.swift "$ASSETS" \
  -framework WebKit -framework AppKit -framework ApplicationServices -framework CoreGraphics -framework ScreenCaptureKit -framework AVFoundation \
  -Xlinker -sectcreate -Xlinker __TEXT -Xlinker __info_plist -Xlinker "$DIR/Info.plist"
echo "built $DIR/bin/cua-helper"
