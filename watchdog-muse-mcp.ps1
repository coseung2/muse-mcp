# Keep Muse MCP server and optional reverse SSH tunnel alive (idempotent).
# Run by Scheduled Task every 5 minutes; does not restart healthy processes.
param(
    [string]$Python = $(if ($env:MUSE_MCP_PYTHON) { $env:MUSE_MCP_PYTHON } else { 'python' }),
    [int]$Port = $(if ($env:MUSE_MCP_PORT) { [int]$env:MUSE_MCP_PORT } else { 8791 }),
    [string]$TunnelTarget = $env:MUSE_TUNNEL_TARGET,
    [string]$TunnelForward = $env:MUSE_TUNNEL_FORWARD
)
$ErrorActionPreference = 'Continue'
$root = Split-Path -Parent $MyInvocation.MyCommand.Path
if (-not $TunnelForward) { $TunnelForward = "127.0.0.1:$Port:127.0.0.1:$Port" }
$logs = Join-Path $root 'logs'
New-Item -ItemType Directory -Force -Path $logs | Out-Null
$log = Join-Path $logs 'watchdog.log'
$stateDir = if ($env:MUSE_MCP_STATE_DIR) { $env:MUSE_MCP_STATE_DIR } else { Join-Path $root 'state' }
$tokPath = Join-Path $stateDir 'mcp_token.txt'
if (-not (Test-Path $tokPath)) { Add-Content -LiteralPath $log -Value "$(Get-Date -Format o) missing mcp_token.txt"; exit 1 }
$tok = (Get-Content -LiteralPath $tokPath -Raw).Trim()

function Test-PidAlive([string]$pidFile) {
    if (-not (Test-Path $pidFile)) { return $false }
    $v = Get-Content -LiteralPath $pidFile -ErrorAction SilentlyContinue
    if (-not $v) { return $false }
    $p = Get-Process -Id ([int]$v) -ErrorAction SilentlyContinue
    return ($null -ne $p)
}

# server
$serverPid = Join-Path $stateDir 'server.pid'
$listen = Get-NetTCPConnection -State Listen -LocalPort $Port -ErrorAction SilentlyContinue
if (-not (Test-PidAlive $serverPid) -or -not $listen) {
    Get-CimInstance Win32_Process -ErrorAction SilentlyContinue |
        Where-Object { $_.CommandLine -match 'muse_worker\.mjs' } |
        ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
    $env:MUSE_MCP_PATH = "/mcp-$tok"
    $env:MUSE_MCP_BEARER_TOKEN = $tok
    $env:MUSE_MCP_PORT = "$Port"
    $env:MUSE_MCP_HOST = '0.0.0.0'
    $env:MUSE_MCP_STATE_DIR = $stateDir
    if (-not $env:MUSE_MCP_NODE) { $env:MUSE_MCP_NODE = 'node' }
    $proc = Start-Process -FilePath $Python -ArgumentList 'muse_server.py','--http' -WorkingDirectory $root `
        -RedirectStandardOutput (Join-Path $logs 'server.out.log') `
        -RedirectStandardError (Join-Path $logs 'server.err.log') -WindowStyle Hidden -PassThru
    Set-Content -LiteralPath $serverPid -Value $proc.Id
    Add-Content -LiteralPath $log -Value "$(Get-Date -Format o) restarted server pid=$($proc.Id)"
}

# optional reverse SSH tunnel
if ($TunnelTarget) {
    $tunPid = Join-Path $stateDir 'ssh-tunnel.pid'
    if (-not (Test-PidAlive $tunPid)) {
        $sshArgs = @('-N','-o','ServerAliveInterval=30','-o','ServerAliveCountMax=3','-o','ExitOnForwardFailure=yes',
                     '-R',$TunnelForward,$TunnelTarget)
        $tun = Start-Process -FilePath 'ssh' -ArgumentList $sshArgs -WindowStyle Hidden -PassThru `
            -RedirectStandardError (Join-Path $logs 'ssh-tunnel.err.log')
        Set-Content -LiteralPath $tunPid -Value $tun.Id
        Add-Content -LiteralPath $log -Value "$(Get-Date -Format o) restarted tunnel pid=$($tun.Id)"
    }
}
exit 0
