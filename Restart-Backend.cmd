@echo off
setlocal
powershell -NoProfile -Command "$pids = Get-NetTCPConnection -LocalPort 8765 -State Listen -ErrorAction SilentlyContinue | Select-Object -ExpandProperty OwningProcess -Unique; if ($pids) { $pids | ForEach-Object { Stop-Process -Id $_ -Force -ErrorAction SilentlyContinue } }"
timeout /t 1 /nobreak >nul
start "" /b "%USERPROFILE%\.local\bin\uv.exe" run --python cpython-3.14.11-windows-x86_64-none "%~dp0scripts\nats\ui_server.py" --host 127.0.0.1 --port 8765
echo AgentCommand Python 3.14.11 backend restarted on http://127.0.0.1:8765
