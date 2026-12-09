# Deploys the remote page + Firestore rules to the Firebase project chosen with `firebase use`.
# First time:  cd remote; firebase use --add   (pick your project)
$here = Split-Path -Parent $MyInvocation.MyCommand.Path
New-Item -ItemType Directory -Force "$here\public\static\vendor" | Out-Null
Copy-Item "$here\..\static\style.css" "$here\public\static\style.css" -Force
Copy-Item "$here\..\static\vendor\inter.woff2" "$here\public\static\vendor\inter.woff2" -Force
Copy-Item "$here\..\static\vendor\chart.umd.min.js" "$here\public\static\vendor\chart.umd.min.js" -Force
foreach ($f in "icon.svg", "apple-touch-icon.png") { Copy-Item "$here\..\static\$f" "$here\public\static\$f" -Force }
# version stamp for the page: the git commit it was deployed from (the page compares it with the hub's)
$commit = (git -C "$here\.." rev-parse --short HEAD 2>$null); $ctime = (git -C "$here\.." log -1 --format=%ct 2>$null)
$ptime = (git -C "$here\.." log -1 --format=%ct -- remote/public 2>$null)   # last change to the page's own files
if (-not $ctime) { $commit = $null; $ctime = 0 }
if (-not $ptime) { $ptime = $ctime }
@{commit = $commit; time = [int64]$ctime; page_time = [int64]$ptime; deployed = [int64][DateTimeOffset]::UtcNow.ToUnixTimeSeconds()} | ConvertTo-Json -Compress |
    Set-Content -Path "$here\public\version.json" -Encoding ASCII
Push-Location $here
firebase deploy --only "hosting,firestore:rules"
Pop-Location
