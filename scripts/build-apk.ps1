# Builds the phone app and copies it to .\adb-bridge.apk (what `adb-bridge setup` installs) and
# .\dist\adb-bridge-<version>.apk. Needs JDK 17+ and the Android SDK (ANDROID_HOME or android\local.properties).
# Release signing: see the ADB_BRIDGE_* variables in android\app\build.gradle.kts (falls back to the debug key).
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
Push-Location (Join-Path $root 'android')
try {
    & .\gradlew.bat --no-daemon assembleRelease
    if ($LASTEXITCODE -ne 0) { throw "gradle failed ($LASTEXITCODE)" }
    $ver = ([regex]'versionName = "([^"]+)"').Match((Get-Content app\build.gradle.kts -Raw)).Groups[1].Value
    New-Item -ItemType Directory -Force (Join-Path $root 'dist') | Out-Null
    $apk = 'app\build\outputs\apk\release\app-release.apk'
    Copy-Item $apk (Join-Path $root 'adb-bridge.apk') -Force
    Copy-Item $apk (Join-Path $root "dist\adb-bridge-$ver.apk") -Force
    Write-Output "built adb-bridge.apk and dist\adb-bridge-$ver.apk"
} finally { Pop-Location }
