@echo off
rem Development server on port 3100, for testing while the installed Unknown AI uses 3000.
set UNKNOWN_AI_PORT=3100
cd /d "%~dp0.."
npx tsx server.ts
