# Removes both daemons' logon autostart entries.
# Run:  powershell -ExecutionPolicy Bypass -File scripts\unregister-autostart.ps1

$startup = [Environment]::GetFolderPath('Startup')
foreach ($name in @("jira-pr-agent.lnk", "jira-pr-reviewer.lnk")) {
  $lnk = Join-Path $startup $name
  if (Test-Path $lnk) { Remove-Item $lnk -Force; Write-Host "Removed $lnk" } else { Write-Host "Not present: $name" }
}

# Clean up a legacy scheduled task if an older version created one.
try {
  Unregister-ScheduledTask -TaskName "jira-pr-agent" -Confirm:$false -ErrorAction Stop
  Write-Host "Also removed legacy scheduled task."
} catch { }
