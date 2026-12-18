@echo off
setlocal EnableExtensions
chcp 65001 >nul

set "TOOL_DIR=%LOCALAPPDATA%\zalobot-clasp"
set "PATH=%TOOL_DIR%\node;%TOOL_DIR%\node_modules\.bin;%PATH%"
set "DEPLOY_ID=AKfycbw4H-lAQzT20jW423s-wUgTOUSyP5hEOExmX5QaNpe1cWAjkF-Qj6l26bg1Awyf7HwGvA"

cd /d "%~dp0"

echo ============================================================
echo   ZALOBOT - TU DONG DAY CODE VA CAP NHAT WEB APP (/exec)
echo ============================================================
echo.

if not exist ".clasp.json" (
    echo [LOI] Chua co file .clasp.json!
    echo Vui long chay file setup_clasp.bat truoc de dang nhap va gan Script ID.
    pause
    exit /b 1
)

if not exist "%USERPROFILE%\.clasprc.json" (
    echo [LOI] Chua dang nhap Clasp!
    echo Vui long chay file setup_clasp.bat truoc de dang nhap tai khoan Google.
    pause
    exit /b 1
)

where clasp.cmd >nul 2>&1
if errorlevel 1 (
    echo [LOI] Khong tim thay clasp.cmd. Vui long kiem tra cai dat trong %TOOL_DIR%.
    pause
    exit /b 1
)

echo [1/3] Danh sach file se duoc day len Google Apps Script:
call clasp.cmd status
if errorlevel 1 (
    echo [LOI] Khong doc duoc trang thai file.
    pause
    exit /b 1
)
echo.

echo [2/3] Dang day code len Google Apps Script (clasp push)...
call clasp.cmd push -f
if errorlevel 1 (
    echo.
    echo [LOI] Day code that bai!
    echo Hay kiem tra:
    echo   - Da bat Google Apps Script API tai: https://script.google.com/home/usersettings
    echo   - Phien dang nhap con hieu luc hay khong (chay lai setup_clasp.bat neu can)
    pause
    exit /b 1
)
echo.

echo [3/3] Dang cap nhat ban trien khai Web App co dinh...
echo Deployment ID: %DEPLOY_ID%
for /f "usebackq delims=" %%T in (`powershell -NoProfile -Command "Get-Date -Format 'yyyy-MM-dd HH:mm:ss'"`) do set "NOW_TS=%%T"
call clasp.cmd deploy -i %DEPLOY_ID% -d "Auto deploy %NOW_TS%"
if errorlevel 1 (
    echo.
    echo [LOI] Cap nhat Deployment that bai!
    echo Kiem tra xem Deployment ID co thuoc dung Script ID trong .clasp.json hay khong.
    pause
    exit /b 1
)

echo.
echo ============================================================
echo   THANH CONG! Ban Web App /exec da duoc cap nhat moi nhat.
echo   Link Zalo khong doi:
echo   https://script.google.com/macros/s/%DEPLOY_ID%/exec
echo ============================================================
pause
