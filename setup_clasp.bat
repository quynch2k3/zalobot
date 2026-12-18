@echo off
setlocal EnableExtensions EnableDelayedExpansion
chcp 65001 >nul

set "TOOL_DIR=%LOCALAPPDATA%\zalobot-clasp"
set "PATH=%TOOL_DIR%\node;%TOOL_DIR%\node_modules\.bin;%PATH%"
set "DEPLOY_ID=AKfycbw4H-lAQzT20jW423s-wUgTOUSyP5hEOExmX5QaNpe1cWAjkF-Qj6l26bg1Awyf7HwGvA"

cd /d "%~dp0"

echo ============================================================
echo   THIET LAP CLASP TU DONG CHO ZALOBOT
echo ============================================================
echo.

where clasp.cmd >nul 2>&1
if errorlevel 1 (
    echo [LOI] Khong tim thay clasp.cmd trong %TOOL_DIR% hoac PATH.
    pause
    exit /b 1
)

echo [1/4] Kiem tra phien ban Node.js va Clasp...
call node -v
call clasp.cmd -v
echo.

echo [2/4] Dang nhap tai khoan Google (Clasp Login)...
echo LUU Y QUAN TRONG:
echo   1. Trinh duyet se mo ra de ban dang nhap dung tai khoan Google giu Script.
echo   2. Hay dam bao ban da BAT "Google Apps Script API" tai link:
echo      https://script.google.com/home/usersettings
echo.
if exist "%USERPROFILE%\.clasprc.json" (
    set /p RELOGIN="Da co phien dang nhap Clasp cu. Dang nhap lai? (y/N): "
    if /i "!RELOGIN!"=="y" (
        call clasp.cmd login
        if errorlevel 1 (
            echo [LOI] Dang nhap Clasp that bai.
            pause
            exit /b 1
        )
    )
) else (
    call clasp.cmd login
    if errorlevel 1 (
        echo [LOI] Dang nhap Clasp that bai.
        pause
        exit /b 1
    )
)
echo.

echo [3/4] Lien ket Script ID cua du an...
echo (Ban co the dan truc tiep Script ID hoac dan URL cua trang trinh sua Apps Script)
echo Go "list" de xem danh sach Script trong tai khoan Google cua ban.
echo.
:ASK_SCRIPT
set "INPUT_ID="
set /p INPUT_ID="Nhap Script ID (hoac URL / go 'list'): "
if /i "%INPUT_ID%"=="list" (
    call clasp.cmd list
    echo.
    goto ASK_SCRIPT
)
if "%INPUT_ID%"=="" goto ASK_SCRIPT

for /f "usebackq delims=" %%S in (`powershell -NoProfile -Command "$s='%INPUT_ID%'.Trim(); if($s -match '/projects/([A-Za-z0-9_-]+)'){ $Matches[1] } elseif($s -match '/d/([A-Za-z0-9_-]+)'){ $Matches[1] } else { $s }"`) do set "SCRIPT_ID=%%S"

if "%SCRIPT_ID%"=="" (
    echo [LOI] Script ID khong hop le. Vui long thu lai.
    goto ASK_SCRIPT
)

echo Da nhan Script ID: %SCRIPT_ID%
> ".clasp.json" echo {"scriptId":"%SCRIPT_ID%","rootDir":"."}
echo Da tao file .clasp.json thanh cong!
echo.

echo [4/4] Dong bo cau hinh Web App (appsscript.json) va kiem tra Deployment ID...
set "TMP_PULL=%TEMP%\zalobot_manifest_%RANDOM%"
mkdir "%TMP_PULL%" >nul 2>&1
copy /y ".clasp.json" "%TMP_PULL%\.clasp.json" >nul
pushd "%TMP_PULL%"
call clasp.cmd pull >nul 2>&1
popd

if exist "%TMP_PULL%\appsscript.json" (
    copy /y "appsscript.json" "appsscript.json.bak" >nul 2>&1
    powershell -NoProfile -Command "$remote = Get-Content '%TMP_PULL%\appsscript.json' -Raw | ConvertFrom-Json; $local = Get-Content 'appsscript.json' -Raw | ConvertFrom-Json; if($local.oauthScopes){ $merged = @(); if($remote.oauthScopes){ $merged += $remote.oauthScopes }; foreach($sc in $local.oauthScopes){ if($merged -notcontains $sc){ $merged += $sc } }; $remote | Add-Member -NotePropertyName oauthScopes -NotePropertyValue $merged -Force }; $json = ($remote | ConvertTo-Json -Depth 10); [System.IO.File]::WriteAllText((Join-Path (Get-Location) 'appsscript.json'), $json, (New-Object System.Text.UTF8Encoding $false))"
    echo Da cap nhat appsscript.json giu nguyen cau hinh Web App va quyen OAuth!
) else (
    echo [CANH BAO] Chua lay duoc appsscript.json tu xa (hay kiem tra da bat Google Apps Script API chua).
)
rmdir /s /q "%TMP_PULL%" >nul 2>&1

echo.
echo Danh sach Deployment hien tai tren du an:
call clasp.cmd deployments
echo.
echo ============================================================
echo   HOAN TAT THIET LAP!
echo   Tu nay tro di, ban chi can bam dup file: deploy.bat
echo   de day code len va cap nhat ngay Web App /exec.
echo ============================================================
pause
