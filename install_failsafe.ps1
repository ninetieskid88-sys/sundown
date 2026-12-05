# Windows shutdown fail-safe: puts the inverter back in self-consumption on EVERY restart / shutdown,
# Windows Update restarts included, signed in or not. Uses a machine shutdown script (Group Policy), which
# Windows runs and waits for (up to 10 min) before it powers off. Also turns off Fast Startup, which can skip it.
# The supervisor's own shutdown hook (run.pyw) stays as a second layer.
# Run once as administrator:   powershell -ExecutionPolicy Bypass -File install_failsafe.ps1
# Remove:                      powershell -ExecutionPolicy Bypass -File install_failsafe.ps1 -Remove
param([switch]$Remove)
$ErrorActionPreference = 'Stop'

$admin = ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
if (-not $admin) { throw 'Run this as administrator (right-click PowerShell > Run as administrator).' }

$here = Split-Path -Parent $MyInvocation.MyCommand.Path
$py = Join-Path $here '.venv\Scripts\python.exe'
$fs = Join-Path $here 'failsafe.py'
if (-not (Test-Path $py)) { throw "No .venv\Scripts\python.exe in $here" }

$gp = Join-Path $env:SystemRoot 'System32\GroupPolicy'
$scriptsDir = Join-Path $gp 'Machine\Scripts'
$ini = Join-Path $scriptsDir 'scripts.ini'
$gpt = Join-Path $gp 'gpt.ini'
$CSE = '[{42B5FAAE-6536-11D2-AE5A-0000F87571E3}{40B6664F-4972-11D1-A7CA-0000F87571E3}]'   # Scripts extension

# ---- scripts.ini: keep any other scripts, (re)write ours in [Shutdown] ----
$sections = [ordered]@{}
if (Test-Path $ini) {
    $cur = $null
    foreach ($line in (Get-Content $ini -Encoding Unicode)) {
        if ($line -match '^\s*\[(.+)\]\s*$') { $cur = $Matches[1]; if (-not $sections.Contains($cur)) { $sections[$cur] = @() } }
        elseif ($cur -and $line.Trim()) { $sections[$cur] += $line.Trim() }
    }
}
# existing shutdown entries as (cmd, params) pairs, minus ours
$shut = @()
if ($sections.Contains('Shutdown')) {
    $kv = @{}
    foreach ($l in $sections['Shutdown']) { if ($l -match '^(\d+)(CmdLine|Parameters)=(.*)$') { if (-not $kv[$Matches[1]]) { $kv[$Matches[1]] = @{} }; $kv[$Matches[1]][$Matches[2]] = $Matches[3] } }
    foreach ($k in ($kv.Keys | Sort-Object { [int]$_ })) {
        if ("$($kv[$k].Parameters)" -notlike '*failsafe.py*') { $shut += , @($kv[$k].CmdLine, $kv[$k].Parameters) }
    }
}
if (-not $Remove) { $shut += , @($py, "`"$fs`" --deadline 45 `"Windows restart/shutdown (shutdown script)`"") }
$sections['Shutdown'] = @()
for ($i = 0; $i -lt $shut.Count; $i++) { $sections['Shutdown'] += "${i}CmdLine=$($shut[$i][0])"; $sections['Shutdown'] += "${i}Parameters=$($shut[$i][1])" }
if (-not $sections['Shutdown'].Count) { $sections.Remove('Shutdown') }

New-Item -ItemType Directory -Force $scriptsDir | Out-Null
foreach ($d in 'Shutdown', 'Startup') { New-Item -ItemType Directory -Force (Join-Path $scriptsDir $d) | Out-Null }
$out = @(); foreach ($s in $sections.Keys) { $out += "[$s]"; $out += $sections[$s]; $out += '' }
if (Test-Path $ini) { (Get-Item $ini -Force).Attributes = 'Normal' }
Set-Content -Path $ini -Value $out -Encoding Unicode
(Get-Item $ini -Force).Attributes = 'Hidden'

# ---- gpt.ini: scripts extension listed + version bumped, so Windows re-reads the policy ----
$ver = 0; $ext = ''; $rest = @()
if (Test-Path $gpt) {
    foreach ($line in (Get-Content $gpt)) {
        if ($line -match '^Version=(\d+)') { $ver = [int64]$Matches[1] }
        elseif ($line -match '^gPCMachineExtensionNames=(.*)$') { $ext = $Matches[1] }
        elseif ($line -notmatch '^\[General\]') { if ($line.Trim()) { $rest += $line } }
    }
}
if ($ext -notlike "*$CSE*") { $ext = $ext + $CSE }
$ver = ($ver -band 0xFFFF0000) + (($ver -band 0xFFFF) + 1)   # low word = computer policy version
Set-Content -Path $gpt -Value (@('[General]', "gPCMachineExtensionNames=$ext", "Version=$ver") + $rest) -Encoding ASCII

gpupdate /target:computer /force | Out-Null

# ---- Fast Startup off (with it on, "Shut down" can skip shutdown scripts) ----
if (-not $Remove) {
    Set-ItemProperty 'HKLM:\SYSTEM\CurrentControlSet\Control\Session Manager\Power' -Name HiberbootEnabled -Value 0 -Type DWord
}

# ---- check Windows picked it up ----
$reg = 'HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\Group Policy\Scripts\Shutdown'
$found = Get-ChildItem $reg -Recurse -ErrorAction SilentlyContinue | Where-Object { (Get-ItemProperty $_.PSPath -ErrorAction SilentlyContinue).Parameters -like '*failsafe.py*' }
if ($Remove) {
    if ($found) { Write-Warning 'Still registered; reboot and check again.' } else { Write-Host 'Shutdown fail-safe removed.' }
    return
}
if (-not $found) { throw 'Group Policy did not register the shutdown script. Check gpedit.msc > Computer Configuration > Windows Settings > Scripts > Shutdown.' }
Write-Host 'Shutdown script registered. Fast Startup off.'

# ---- test it the way Windows will run it: as SYSTEM, from a scheduled task ----
$name = 'SundownFailsafeTest'
$a = New-ScheduledTaskAction -Execute $py -Argument "`"$fs`" --deadline 45 `"install test (as SYSTEM)`"" -WorkingDirectory $here
Register-ScheduledTask -TaskName $name -Action $a -User 'NT AUTHORITY\SYSTEM' -RunLevel Highest -Force | Out-Null
$log = Join-Path $here 'logs\failsafe.log'
$before = if (Test-Path $log) { (Get-Content $log).Count } else { 0 }
Start-ScheduledTask -TaskName $name
$t0 = Get-Date
do { Start-Sleep 1; $st = (Get-ScheduledTask -TaskName $name).State } while ($st -eq 'Running' -and ((Get-Date) - $t0).TotalSeconds -lt 60)
Unregister-ScheduledTask -TaskName $name -Confirm:$false
$new = if (Test-Path $log) { Get-Content $log | Select-Object -Skip $before } else { @() }
Write-Host "Test run as SYSTEM:"; $new | ForEach-Object { Write-Host "  $_" }
if (-not ($new -match 'OK:|control off')) { Write-Warning 'The SYSTEM test did not report OK. See logs\failsafe.log.' }
