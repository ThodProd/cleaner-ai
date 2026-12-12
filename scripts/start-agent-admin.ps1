# Запускает воркер удаления с правами администратора (UAC).
$ErrorActionPreference = 'Stop'

$root = Split-Path -Parent $PSScriptRoot
$node = (Get-Command node -ErrorAction Stop).Source

Start-Process -FilePath $node `
  -ArgumentList @('app/agent-worker.js', '--elevated') `
  -WorkingDirectory $root `
  -Verb RunAs
