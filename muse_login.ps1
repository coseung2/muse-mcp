# One-time interactive login for the dedicated Muse refresh profile.
# Opens a visible Chrome window using ./chrome-profile at https://muse.ai/.
$root = Split-Path -Parent $MyInvocation.MyCommand.Path
$chrome = 'C:\Program Files\Google\Chrome\Application\chrome.exe'
if (-not (Test-Path $chrome)) { $chrome = 'C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe' }
$profile = Join-Path $root 'chrome-profile'
New-Item -ItemType Directory -Force -Path $profile | Out-Null
Start-Process -FilePath $chrome -ArgumentList @("--user-data-dir=$profile", '--no-first-run', '--no-default-browser-check', '--new-window', 'https://muse.ai/')
Write-Output "Opened dedicated profile: $profile"
