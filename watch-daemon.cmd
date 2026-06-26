@echo off
title jira-pr-agent - live log (safe to close; does NOT stop the daemon)
cd /d "%~dp0"
echo Watching daemon.log - press Ctrl+C or close this window anytime.
echo The daemon keeps running in the background regardless.
echo.
powershell -NoExit -Command "Get-Content '%~dp0daemon.log' -Wait -Tail 40"
