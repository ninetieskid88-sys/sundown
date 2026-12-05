# Sets the battery app to start at Windows logon, keep running, and stops the PC sleeping.
# Run once:  powershell -ExecutionPolicy Bypass -File install_autostart.ps1
# Remove:    Unregister-ScheduledTask -TaskName BatteryApp -Confirm:$false
$ErrorActionPreference = 'Stop'
$here = Split-Path -Parent $MyInvocation.MyCommand.Path
$pyw = Join-Path $here '.venv\Scripts\pythonw.exe'
if (-not (Test-Path $pyw)) { throw "No .venv yet. Run: C:\Python314\python.exe -m venv .venv; .venv\Scripts\pip install -r requirements.txt" }

$action   = New-ScheduledTaskAction -Execute $pyw -Argument "`"$here\run.pyw`"" -WorkingDirectory $here
$trigger  = New-ScheduledTaskTrigger -AtLogOn -User $env:USERNAME
$settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries `
            -ExecutionTimeLimit ([TimeSpan]::Zero) -RestartCount 999 -RestartInterval (New-TimeSpan -Minutes 1) `
            -MultipleInstances IgnoreNew -StartWhenAvailable
Register-ScheduledTask -TaskName 'BatteryApp' -Action $action -Trigger $trigger -Settings $settings `
    -Description 'Sungrow battery logger/controller + dashboard (http://localhost:8000)' -Force | Out-Null
Write-Host 'Task BatteryApp registered (starts at logon).'

# No sleep / hibernate on mains power (screen can still turn off)
powercfg /change standby-timeout-ac 0
powercfg /change hibernate-timeout-ac 0
Write-Host 'Sleep and hibernate disabled on AC power.'

Start-ScheduledTask -TaskName 'BatteryApp'
Write-Host 'Started. Open http://localhost:8000'
