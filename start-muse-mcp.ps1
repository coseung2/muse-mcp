# Start Muse MCP server (+ optional reverse SSH tunnel).
# Token and state are read from state/ and never printed.
param(
    [string]$Python = $(if ($env:MUSE_MCP_PYTHON) { $env:MUSE_MCP_PYTHON } else { 'python' }),
    [int]$Port = $(if ($env:MUSE_MCP_PORT) { [int]$env:MUSE_MCP_PORT } else { 8791 }),
    [string]$TunnelTarget = $env:MUSE_TUNNEL_TARGET,
    [string]$TunnelForward = $env:MUSE_TUNNEL_FORWARD
)
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $MyInvocation.MyCommand.Path
if (-not $TunnelForward) { $TunnelForward = "127.0.0.1:$Port:127.0.0.1:$Port" }
$tokPath = Join-Path $root 'state\mcp_token.txt'
if (-not (Test-Path $tokPath)) { throw 'state\mcp_token.txt missing' }
$tok = (Get-Content -LiteralPath $tokPath -Raw).Trim()
$stateDir = if ($env:MUSE_MCP_STATE_DIR) { $env:MUSE_MCP_STATE_DIR } else { Join-Path $root 'state' }
$logs = Join-Path $root 'logs'
New-Item -ItemType Directory -Force -Path $logs | Out-Null

# Stop old instances.
$oldPid = Join-Path $stateDir 'server.pid'
if (Test-Path $oldPid) {
    $p = Get-Content -LiteralPath $oldPid -ErrorAction SilentlyContinue
    if ($p) { Stop-Process -Id ([int]$p) -Force -ErrorAction SilentlyContinue }
}
Get-CimInstance Win32_Process -ErrorAction SilentlyContinue |
    Where-Object { $_.CommandLine -match 'muse_worker\.mjs' } |
    ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
$oldTun = Join-Path $stateDir 'ssh-tunnel.pid'
if (Test-Path $oldTun) {
    $p = Get-Content -LiteralPath $oldTun -ErrorAction SilentlyContinue
    if ($p) { Stop-Process -Id ([int]$p) -Force -ErrorAction SilentlyContinue }
}

$env:MUSE_MCP_PATH = "/mcp-$tok"
$env:MUSE_MCP_BEARER_TOKEN = $tok
$env:MUSE_MCP_PORT = "$Port"
$env:MUSE_MCP_HOST = '0.0.0.0'
$env:MUSE_MCP_STATE_DIR = $stateDir
if (-not $env:MUSE_MCP_NODE) { $env:MUSE_MCP_NODE = 'node' }

$proc = Start-Process -FilePath $Python -ArgumentList 'muse_server.py','--http' -WorkingDirectory $root `
    -RedirectStandardOutput (Join-Path $logs 'server.out.log') `
    -RedirectStandardError (Join-Path $logs 'server.err.log') -WindowStyle Hidden -PassThru
Set-Content -LiteralPath $oldPid -Value $proc.Id

if ($TunnelTarget) {
    $sshArgs = @('-N','-o','ServerAliveInterval=30','-o','ServerAliveCountMax=3','-o','ExitOnForwardFailure=yes',
                 '-R',$TunnelForward,$TunnelTarget)
    $tun = Start-Process -FilePath 'ssh' -ArgumentList $sshArgs -WindowStyle Hidden -PassThru `
        -RedirectStandardError (Join-Path $logs 'ssh-tunnel.err.log')
    Set-Content -LiteralPath $oldTun -Value $tun.Id
    Write-Output "server pid=$($proc.Id) tunnel pid=$($tun.Id)"
} else {
    Write-Output "server pid=$($proc.Id) (no tunnel; set MUSE_TUNNEL_TARGET to enable)"
}
