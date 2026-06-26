@echo off
title jira-pr-agent REVIEWER - live log (safe to close; does NOT stop the daemon)
cd /d "%~dp0"
echo Watching reviewer.log - press Ctrl+C or close this window anytime.
echo The reviewer daemon keeps running in the background regardless.
echo.
powershell -NoExit -Command "Get-Content '%~dp0reviewer.log' -Wait -Tail 40"
