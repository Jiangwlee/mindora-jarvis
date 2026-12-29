#!/usr/bin/env bash
# Only needed for development with an older macOS shell that has no /overlay windows.
set -euo pipefail
dir="$(cd "$(dirname "$0")" && pwd)"
mkdir -p "$dir/../cua-helper/bin"
if [[ -z "${SDKROOT:-}" && -d /Library/Developer/CommandLineTools/SDKs/MacOSX26.5.sdk ]] && swiftc -version 2>/dev/null | grep -q 'Swift version 6.3'; then
  export SDKROOT=/Library/Developer/CommandLineTools/SDKs/MacOSX26.5.sdk
fi
swiftc -O -swift-version 5 -target "$(uname -m)-apple-macos13.0" -framework AppKit -framework WebKit \
  "$dir/overlay-host.swift" -o "$dir/../cua-helper/bin/cpm-overlay-host"
