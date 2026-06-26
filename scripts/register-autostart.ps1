# Installs BOTH daemons to start automatically at every logon, via the per-user
# Startup folder (no admin, no Task Scheduler).
#   - dev daemon     (Jira ticket -> PR, fixes review comments) -> daemon.log
#   - reviewer daemon (reviews PRs as the configured reviewer account)                     -> reviewer.log
# Run once:  powershell -ExecutionPolicy Bypass -File scripts\register-autostart.ps1

$ErrorActionPreference = "Stop"

$proj = Split-Path $PSScriptRoot -Parent
if (-not (Get-Command node -ErrorAction SilentlyContinue)) { throw "node not found on PATH." }
$startup = [Environment]::GetFolderPath('Startup')
$ws = New-Object -ComObject WScript.Shell

function Install-Daemon($name, $entry, $log, $linkName) {
  $vbs = Join-Path $proj "$name.vbs"
  $content = @"
Set sh = CreateObject("Wscript.Shell")
sh.CurrentDirectory = "$proj"
sh.Run "cmd /c node $entry >> $log 2>&1", 0, False
"@
  Set-Content -Path $vbs -Value $content -Encoding ASCII
  $lnk = Join-Path $startup $linkName
  $sc = $ws.CreateShortcut($lnk)
  $sc.TargetPath = "wscript.exe"
  $sc.Arguments = "`"$vbs`""
  $sc.WorkingDirectory = $proj
  $sc.WindowStyle = 7
  $sc.Save()
  Write-Host "  $linkName -> $vbs"
}

Write-Host "Installing logon autostart for both daemons:"
Install-Daemon "start-hidden"          "src\daemon.js"          "daemon.log"   "jira-pr-agent.lnk"
Install-Daemon "start-reviewer-hidden" "src\reviewer-daemon.js" "reviewer.log" "jira-pr-reviewer.lnk"

Write-Host ""
Write-Host "Both will start hidden at every logon. Logs: daemon.log / reviewer.log"
Write-Host "Start them now without logging out:"
Write-Host "  wscript `"$proj\start-hidden.vbs`""
Write-Host "  wscript `"$proj\start-reviewer-hidden.vbs`""
