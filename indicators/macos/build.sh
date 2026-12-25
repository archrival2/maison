#!/bin/bash
# Build the menu-bar app on a Mac of the pool (a Maison job, never on a user's machine): test, build, bundle as
# "Maison Indicator.app" (LSUIElement: no Dock icon), sign ad hoc only (a real signature needs the owner's certificate), zip into dist/.
set -euo pipefail
cd "$(dirname "$0")"
swift build -c release --arch arm64 --arch x86_64
BIN=$(swift build -c release --arch arm64 --arch x86_64 --show-bin-path)
APP="dist/Maison Indicator.app"
rm -rf dist && mkdir -p "$APP/Contents/MacOS" "$APP/Contents/Resources"
cp "$BIN/MaisonIndicator" "$APP/Contents/MacOS/MaisonIndicator"
cp ../../packaging/macos/resources/maison.icns ../gnome/maison-indicator@maison/icons/*.svg "$APP/Contents/Resources/"
VERSION=$(node -p "require('../../package.json').version" 2>/dev/null || echo 0.1.0)
cat > "$APP/Contents/Info.plist" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>CFBundleIdentifier</key><string>io.github.archrival2.maison.indicator</string>
  <key>CFBundleName</key><string>Maison Indicator</string>
  <key>CFBundleExecutable</key><string>MaisonIndicator</string>
  <key>CFBundleIconFile</key><string>maison</string>
  <key>CFBundlePackageType</key><string>APPL</string>
  <key>CFBundleShortVersionString</key><string>${VERSION}</string>
  <key>CFBundleVersion</key><string>${VERSION}</string>
  <key>LSMinimumSystemVersion</key><string>14.0</string>
  <key>LSUIElement</key><true/>
  <!-- A pool may use plain HTTP on its LAN (any host name, not only .local): App Transport Security would
       otherwise stall the connection. With HTTPS the pinned CA is checked (Pool.swift). -->
  <key>NSAppTransportSecurity</key><dict><key>NSAllowsArbitraryLoads</key><true/></dict>
  <!-- A .local name is looked up with multicast DNS, which macOS gates behind this permission (an address from
       maison indicator setup needs none on the same LAN). -->
  <key>NSLocalNetworkUsageDescription</key><string>Maison Indicator connects to your build pool's coordinator on this network.</string>
</dict></plist>
PLIST
codesign --force --sign - "$APP"
(cd dist && ditto -c -k --keepParent "Maison Indicator.app" "maison-indicator-macos.zip")
lipo -info "$APP/Contents/MacOS/MaisonIndicator"
"$APP/Contents/MacOS/MaisonIndicator" --selftest
ls -la dist
