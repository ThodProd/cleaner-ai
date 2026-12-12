# Запускает CleanerAI с правами администратора через UAC.
# Порт выбирается автоматически: если 7777 занят, сервер возьмёт следующий.
$ErrorActionPreference = 'Stop'

$root = Split-Path -Parent $PSScriptRoot
$node = (Get-Command node -ErrorAction Stop).Source

Start-Process -FilePath $node `
  -ArgumentList @('app/server.js', '--elevated', '--open') `
  -WorkingDirectory $root `
  -Verb RunAs
