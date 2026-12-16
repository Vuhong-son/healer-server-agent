@echo off
chcp 65001 >nul
title Cai Dat HEALER Server Agent (1-Click cho PC Server RTX 3060)
set "AGENT_DIR=C:\Healer Tool\HEALER Server Agent"
echo ========================================================================
echo   CAI DAT HEALER SERVER AGENT (1 APP DUY NHAT TREN PC SERVER)
echo ========================================================================
echo.
if not exist "%AGENT_DIR%" mkdir "%AGENT_DIR%"

echo [1/5] Kiem tra Node.js & Tailscale...
where node >nul 2>&1
if errorlevel 1 (
  where winget >nul 2>&1 && winget install --id OpenJS.NodeJS.LTS -e --accept-source-agreements --accept-package-agreements
)
where tailscale >nul 2>&1
if errorlevel 1 (
  where winget >nul 2>&1 && winget install --id Tailscale.Tailscale -e --accept-source-agreements --accept-package-agreements
)

echo [2/5] Tai HEALER Server Agent moi nhat tu GitHub...
powershell -NoProfile -Command "$ProgressPreference='SilentlyContinue'; Invoke-WebRequest -Uri 'https://raw.githubusercontent.com/Vuhong-son/healer-server-agent/main/agent-server.js' -OutFile '%AGENT_DIR%\agent-server.js'; Invoke-WebRequest -Uri 'https://raw.githubusercontent.com/Vuhong-son/healer-server-agent/main/Chay_Agent_An.vbs' -OutFile '%AGENT_DIR%\Chay_Agent_An.vbs'"

echo [3/5] Mo Windows Firewall cho dai Tailscale (100.64.0.0/10) cong 18700,3110,18710,18638...
netsh advfirewall firewall delete rule name="HEALER_Tailscale_Ports" >nul 2>&1
netsh advfirewall firewall add rule name="HEALER_Tailscale_Ports" dir=in action=allow protocol=TCP localport=18700,3110,18710,18638 remoteip=100.64.0.0/10 >nul 2>&1

echo [4/5] Gan HEALER Server Agent tu dong chay cung Windows (Startup)...
powershell -NoProfile -Command "$ws = New-Object -ComObject WScript.Shell; $s = $ws.CreateShortcut([Environment]::GetFolderPath('Startup') + '\HEALER_Server_Agent.lnk'); $s.TargetPath = '%AGENT_DIR%\Chay_Agent_An.vbs'; $s.WorkingDirectory = '%AGENT_DIR%'; $s.Save()"

echo [5/5] Khoi dong HEALER Server Agent (cong 18700)...
powershell -NoProfile -Command "Get-NetTCPConnection -LocalPort 18700 -State Listen -ErrorAction SilentlyContinue | ForEach-Object { Stop-Process -Id $_.OwningProcess -Force -ErrorAction SilentlyContinue }"
wscript "%AGENT_DIR%\Chay_Agent_An.vbs"

echo.
echo ========================================================================
echo   HOAN TAT! PC Server da san sang nhan lenh tu Laptop.
echo   Hay dang nhap Tailscale tren PC nay, lay IP 100.x.x.x nhap vao
echo   Tab "Dieu Khien Server PC" trong ACTIVE HEALER AI tren Laptop!
echo ========================================================================
pause
