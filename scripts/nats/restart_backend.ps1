param(
    [int]$DelayMs = 0
)

$ErrorActionPreference = 'Continue'

$logDir = Join-Path $env:LOCALAPPDATA 'agent-bus'
if (-not (Test-Path $logDir)) {
    New-Item -ItemType Directory -Path $logDir -Force | Out-Null
}
$logFile = Join-Path $logDir 'restart_backend.log'

function Write-RestartLog {
    param([string]$Message)
    $ts = (Get-Date).ToString('yyyy-MM-dd HH:mm:ss.fff')
    Add-Content -Path $logFile -Value "[$ts] $Message" -ErrorAction SilentlyContinue
}

Write-RestartLog "=== restart_backend.ps1 invoked (DelayMs=$DelayMs, SelfPID=$PID) ==="

if ($DelayMs -gt 0) {
    Start-Sleep -Milliseconds $DelayMs
}

$repoRoot = (Resolve-Path (Join-Path $PSScriptRoot '..\..')).Path
$serverScript = Join-Path $repoRoot 'scripts\nats\ui_server.py'

function Get-BackendPids {
    $found = New-Object System.Collections.Generic.HashSet[int]

    # 1. Fast netstat lookup for any listener on :8765
    try {
        $netstatLines = & netstat.exe -ano -p TCP 2>$null
        foreach ($line in $netstatLines) {
            if ($line -match '^\s*TCP\s+\S+:8765\s+\S+\s+LISTENING\s+(\d+)\s*$') {
                [void]$found.Add([int]$Matches[1])
            }
        }
    } catch {
        Write-RestartLog "netstat lookup error: $($_.Exception.Message)"
    }

    # 2. Fallback Get-NetTCPConnection
    if ($found.Count -eq 0) {
        try {
            $conns = Get-NetTCPConnection -LocalPort 8765 -State Listen -ErrorAction SilentlyContinue
            foreach ($c in $conns) {
                if ($c.OwningProcess -gt 0) {
                    [void]$found.Add([int]$c.OwningProcess)
                }
            }
        } catch {
            Write-RestartLog "Get-NetTCPConnection error: $($_.Exception.Message)"
        }
    }

    # 3. Also catch parent wrapper python.exe running ui_server.py
    try {
        $procs = Get-CimInstance Win32_Process -Filter "Name LIKE 'python%'" -ErrorAction SilentlyContinue
        foreach ($p in $procs) {
            if ($p.CommandLine -and $p.CommandLine -like '*scripts*nats*ui_server.py*') {
                [void]$found.Add([int]$p.ProcessId)
            }
        }
    } catch {
        Write-RestartLog "Win32_Process lookup error: $($_.Exception.Message)"
    }

    return @($found | Where-Object { $_ -gt 0 -and $_ -ne $PID })
}

$pids = Get-BackendPids
Write-RestartLog "Found existing backend PID(s): $($pids -join ', ')"

if ($pids.Count -gt 0) {
    foreach ($procId in $pids) {
        if ($procId -eq $PID) { continue }
        Write-RestartLog "Terminating PID $procId (Stop-Process / taskkill /F)"
        # Avoid /T so browser-triggered restarts spawned by ui_server.py never kill this script itself.
        Stop-Process -Id $procId -Force -ErrorAction SilentlyContinue
        & taskkill.exe /PID $procId /F 2>$null | Out-Null
    }

    # Wait until port 8765 actually stops listening before launching the replacement
    for ($w = 0; $w -lt 24; $w++) {
        Start-Sleep -Milliseconds 250
        $remaining = Get-BackendPids
        if ($remaining.Count -eq 0) {
            Write-RestartLog "Port 8765 clear after $($w * 250)ms"
            break
        }
    }
}

$uv = Join-Path $env:USERPROFILE '.local\bin\uv.exe'
if (-not (Test-Path $uv)) {
    $uvCmd = Get-Command uv -ErrorAction SilentlyContinue
    $uv = if ($uvCmd) { $uvCmd.Source } else { 'uv' }
}

Write-RestartLog "Launching replacement backend via $uv"
$env:PYTHON_GIL = '0'
$proc = Start-Process -FilePath $uv `
    -ArgumentList @(
        'run',
        '--python', 'cpython-3.14.11+freethreaded-windows-x86_64-none',
        $serverScript,
        '--host', '127.0.0.1',
        '--port', '8765'
    ) `
    -WorkingDirectory $repoRoot `
    -WindowStyle Hidden `
    -PassThru

Write-RestartLog "Spawned launcher PID $($proc.Id)"

$ready = $false
$newPid = $null
for ($i = 0; $i -lt 40; $i++) {
    Start-Sleep -Milliseconds 500
    try {
        $resp = Invoke-WebRequest -UseBasicParsing -Uri 'http://127.0.0.1:8765/api/health' -TimeoutSec 2
        if ($resp.StatusCode -eq 200) {
            $parsed = $resp.Content | ConvertFrom-Json
            $newPid = $parsed.pid
            if ($newPid -and ($pids -notcontains [int]$newPid)) {
                $ready = $true
                break
            }
        }
    } catch {
        # Backend still booting
    }
}

if ($ready) {
    Write-RestartLog "Backend ready on http://127.0.0.1:8765 with NEW PID=$newPid"
    Write-Host "SynapticCommand Python 3.14.11t backend restarted on http://127.0.0.1:8765 (PID $newPid)." -ForegroundColor Green
    Write-Host 'Press Ctrl+R inside SynapticCommand to reload.' -ForegroundColor Cyan
} else {
    Write-RestartLog "WARNING: Replacement backend did not confirm a new PID within 20s (last seen PID=$newPid)"
    Write-Host 'Backend launched, but /api/health did not confirm a new PID within 20s.' -ForegroundColor Yellow
    exit 1
}
