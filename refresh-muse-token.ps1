# Refresh Muse gateway token.
# 1) Primary: dedicated Chrome profile (headless, no Ego Lite dependency).
# 2) Fallback: Ego Lite default logged-in profile, only if running.
# Logs status only; never prints token values.
$ErrorActionPreference = 'Continue'
$root = Split-Path -Parent $MyInvocation.MyCommand.Path
$logs = Join-Path $root 'logs'
New-Item -ItemType Directory -Force -Path $logs | Out-Null
$log = Join-Path $logs 'refresh.log'
$ts = Get-Date -Format o

$node = (Get-Command node -ErrorAction SilentlyContinue).Source
if (-not $node) {
    Add-Content -LiteralPath $log -Value "$ts ERROR node not found"
    exit 1
}

$out = & $node (Join-Path $root 'refresh_token_dedicated.mjs') 2>&1
$code = $LASTEXITCODE
$out | ForEach-Object { Add-Content -LiteralPath $log -Value "$ts [dedicated] $_" }
if ($code -eq 0) { exit 0 }

# Dedicated profile failed (e.g. logged out or Chrome profile locked). Try Ego Lite fallback.
if (-not (Get-Process -Name 'ego' -ErrorAction SilentlyContinue)) {
    Add-Content -LiteralPath $log -Value "$ts [fallback] skipped: ego lite not running"
    exit $code
}
$ego = $null
try { $ego = (Get-Command ego-browser -ErrorAction Stop).Source } catch {}
if (-not $ego) {
    $cand = Join-Path $env:USERPROFILE '.local\share\ego\active_version_dir\ego-browser.exe'
    if (Test-Path $cand) { $ego = $cand }
}
if (-not $ego) {
    Add-Content -LiteralPath $log -Value "$ts [fallback] skipped: ego-browser not found"
    exit $code
}
$fileUrl = 'file:///' + ((Join-Path $root 'refresh_token.mjs') -replace '\\','/')
$fb = & $ego nodejs -e "await import('$fileUrl')" 2>&1
$fbCode = $LASTEXITCODE
$fb | ForEach-Object { Add-Content -LiteralPath $log -Value "$ts [ego] $_" }
exit $fbCode
