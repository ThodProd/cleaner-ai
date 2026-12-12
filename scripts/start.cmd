@echo off
setlocal
cd /d "%~dp0.."
node app\server.js --open %*
