@echo off
rem Run CleanerAI without administrator rights (debugging only).
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0start-no-admin.ps1"
