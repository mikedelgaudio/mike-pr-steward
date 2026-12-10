# Windows: run mike-pr-steward at logon as the current user, restarting if it exits.
#
#   powershell -ExecutionPolicy Bypass -File deploy\install-windows-task.ps1
#
# Remove it later with:  Unregister-ScheduledTask -TaskName mike-pr-steward -Confirm:$false
# Logs: %USERPROFILE%\.mike-pr-steward\steward.log

param(
  [string]$Config = "$env:USERPROFILE\.mike-pr-steward\steward.toml"
)

$ErrorActionPreference = "Stop"

$steward = (Get-Command pr-steward.cmd -ErrorAction SilentlyContinue).Source
if (-not $steward) { throw "pr-steward not found on PATH. Run 'npm install -g' in the repo first." }
if (-not (Test-Path $Config)) { throw "Config not found: $Config" }

$logDir = Join-Path $env:USERPROFILE ".mike-pr-steward"
New-Item -ItemType Directory -Force -Path $logDir | Out-Null
$log = Join-Path $logDir "steward.log"

$action = New-ScheduledTaskAction -Execute "cmd.exe" `
  -Argument "/c `"`"$steward`" --config `"$Config`" >> `"$log`" 2>&1`""
$trigger = New-ScheduledTaskTrigger -AtLogOn -User $env:USERNAME
$settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries `
  -RestartCount 999 -RestartInterval (New-TimeSpan -Minutes 1) -ExecutionTimeLimit ([TimeSpan]::Zero)

Register-ScheduledTask -TaskName "mike-pr-steward" -Action $action -Trigger $trigger -Settings $settings `
  -Description "Self-hosted PR steward (GitHub / Azure DevOps) using GitHub Copilot CLI" -Force | Out-Null
Start-ScheduledTask -TaskName "mike-pr-steward"
Write-Host "Installed and started. Logs: $log"
