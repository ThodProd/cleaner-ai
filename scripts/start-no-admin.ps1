# Run CleanerAI without administrator rights (for debugging only).
# The app still works, but Windows system paths and some quick actions need admin.
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
Set-Location $root
node app/server.js --no-elevate --open
