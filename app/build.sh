#!/usr/bin/env bash
# Builds app/build/Cut.app (ad-hoc signed) and app/build/engine-test with plain swiftc (Command Line Tools only).
set -euo pipefail
APP_DIR="$(cd "$(dirname "$0")" && pwd)"
OUT="$APP_DIR/build"
BUNDLE="$OUT/Cut.app"
FLAGS=(-O -swift-version 5 -suppress-warnings)
mkdir -p "$OUT"
echo "[1/3] engine-test"
swiftc "${FLAGS[@]}" "$APP_DIR/Sources/Engine.swift" "$APP_DIR/engine-test/main.swift" -o "$OUT/engine-test" \
  -framework AVFoundation -framework CoreMedia -framework CoreVideo
echo "[2/3] Cut.app"
rm -rf "$BUNDLE"
mkdir -p "$BUNDLE/Contents/MacOS" "$BUNDLE/Contents/Resources"
cp "$APP_DIR/Resources/AppIcon.icns" "$BUNDLE/Contents/Resources/AppIcon.icns"
cat > "$BUNDLE/Contents/Info.plist" <<'PLIST'
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
    <key>CFBundleExecutable</key><string>Cut</string>
    <key>CFBundleIdentifier</key><string>dev.aicut.Cut</string>
    <key>CFBundleName</key><string>Cut</string>
    <key>CFBundleIconFile</key><string>AppIcon</string>
    <key>CFBundleDisplayName</key><string>Cut</string>
    <key>CFBundlePackageType</key><string>APPL</string>
    <key>CFBundleShortVersionString</key><string>0.1.0</string>
    <key>CFBundleVersion</key><string>1</string>
    <key>LSMinimumSystemVersion</key><string>14.0</string>
    <key>LSApplicationCategoryType</key><string>public.app-category.video</string>
    <key>NSHighResolutionCapable</key><true/>
    <key>NSSupportsAutomaticGraphicsSwitching</key><true/>
    <key>CFBundleDocumentTypes</key>
    <array><dict>
        <key>CFBundleTypeName</key><string>Episode Folder</string>
        <key>CFBundleTypeRole</key><string>Editor</string>
        <key>LSItemContentTypes</key><array><string>public.folder</string></array>
        <key>LSHandlerRank</key><string>None</string>
    </dict></array>
    <key>NSAppTransportSecurity</key>
    <dict><key>NSAllowsLocalNetworking</key><true/></dict>
</dict>
</plist>
PLIST
swiftc "${FLAGS[@]}" "$APP_DIR"/Sources/*.swift -o "$BUNDLE/Contents/MacOS/Cut" \
  -framework Cocoa -framework WebKit -framework AVFoundation -framework CoreMedia -framework CoreVideo
echo "[3/3] codesign (ad-hoc)"
codesign --force --deep --sign - "$BUNDLE"
echo "built $BUNDLE and $OUT/engine-test"
