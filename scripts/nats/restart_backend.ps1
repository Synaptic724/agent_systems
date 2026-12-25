param(
    [int]$DelayMs = 0
)

$ErrorActionPreference = 'SilentlyContinue'

if ($DelayMs -gt 0) {
    Start-Sleep -Milliseconds $DelayMs
}

$repoRoot = (Resolve-Path (Join-Path $PSScriptRoot '..\..')).Path
$serverScript = Join-Path $repoRoot 'scripts\nats\ui_server.py'

$pids = Get-NetTCPConnection -LocalPort 8765 -State Listen |
    Select-Object -ExpandProperty OwningProcess -Unique

if ($pids) {
    foreach ($procId in $pids) {
        Stop-Process -Id $procId -Force
    }
    Start-Sleep -Milliseconds 900
}

$uv = Join-Path $env:USERPROFILE '.local\bin\uv.exe'
if (-not (Test-Path $uv)) {
    $uv = 'uv'
}

$env:PYTHON_GIL = '0'
Start-Process -FilePath $uv `
    -ArgumentList @(
        'run',
        '--python', 'cpython-3.14.11+freethreaded-windows-x86_64-none',
        $serverScript,
        '--host', '127.0.0.1',
        '--port', '8765'
    ) `
    -WorkingDirectory $repoRoot `
    -WindowStyle Hidden

$ready = $false
for ($i = 0; $i -lt 30; $i++) {
    Start-Sleep -Milliseconds 500
    try {
        $resp = Invoke-WebRequest -UseBasicParsing -Uri 'http://127.0.0.1:8765/api/models' -TimeoutSec 2
        if ($resp.StatusCode -eq 200) {
            $ready = $true
            break
        }
    } catch {
        # Backend still booting
    }
}

if ($ready) {
    Write-Host 'SynapticCommand Python 3.14.11t (free-threaded) backend restarted on http://127.0.0.1:8765 (/api/models OK).' -ForegroundColor Green
    Write-Host 'Press Ctrl+R inside SynapticCommand to reload.' -ForegroundColor Cyan
} else {
    Write-Host 'Backend launched, but /api/models did not respond within 15s.' -ForegroundColor Yellow
    exit 1
}
