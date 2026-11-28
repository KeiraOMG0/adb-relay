# Starts the relay in the foreground on 127.0.0.1:8787 (alternative to pm2). Expose it with a reverse proxy or tunnel.
$ErrorActionPreference = 'Stop'
$env:RELAY_TOKEN = (Get-Content -Raw "$PSScriptRoot\token.txt").Trim()
$env:HOST = '127.0.0.1'
$env:PORT = '8787'
Set-Location $PSScriptRoot
node server.js *>> "$PSScriptRoot\relay.log"
