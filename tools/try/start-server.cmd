@echo off
rem Starts the server of a try. Ctrl+C stops it.
node "%~dp0server.mjs" start %*
pause
