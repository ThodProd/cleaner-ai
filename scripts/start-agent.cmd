@echo off
setlocal
cd /d "%~dp0.."
node app\agent-worker.js %*
