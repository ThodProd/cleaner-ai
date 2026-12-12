@echo off
rem CleanerAI starts with administrator rights by default.
rem The PowerShell script requests UAC once and opens the browser.
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0start-admin.ps1"
