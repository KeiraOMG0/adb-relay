#!/usr/bin/env bash
# Builds the phone app and copies it to ./adb-bridge.apk (what `adb-bridge setup` installs) and
# ./dist/adb-bridge-<version>.apk. Needs JDK 17+ and the Android SDK (ANDROID_HOME or android/local.properties).
# Release signing: see the ADB_BRIDGE_* variables in android/app/build.gradle.kts (falls back to the debug key).
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT/android"
chmod +x gradlew 2>/dev/null || true
./gradlew --no-daemon assembleRelease
VER=$(sed -n 's/.*versionName = "\(.*\)".*/\1/p' app/build.gradle.kts)
mkdir -p "$ROOT/dist"
cp app/build/outputs/apk/release/app-release.apk "$ROOT/adb-bridge.apk"
cp app/build/outputs/apk/release/app-release.apk "$ROOT/dist/adb-bridge-$VER.apk"
echo "built adb-bridge.apk and dist/adb-bridge-$VER.apk"
