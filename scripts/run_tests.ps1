<#
.SYNOPSIS
Run the SynapticCommand / Agent Systems pytest suite on free-threaded Python 3.14.11t.

.EXAMPLE
.\scripts\run_tests.ps1
.\scripts\run_tests.ps1 -v -k "transcript"
.\scripts\run_tests.ps1 -m api
#>
param(
    [Parameter(ValueFromRemainingArguments = $true)]
    [string[]]$PytestArgs
)

$ErrorActionPreference = 'Stop'
$repoRoot = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path
$uv = Join-Path $env:USERPROFILE '.local\bin\uv.exe'
if (-not (Test-Path $uv)) {
    $uv = 'uv'
}

$env:PYTHON_GIL = '0'
Push-Location $repoRoot
try {
    & $uv run `
        --python cpython-3.14.11+freethreaded-windows-x86_64-none `
        --with pytest `
        --with httpx `
        --with fastapi `
        --with uvicorn `
        --with nats-py `
        --with pg8000 `
        pytest @PytestArgs
    exit $LASTEXITCODE
} finally {
    Pop-Location
}
