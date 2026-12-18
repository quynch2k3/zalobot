@echo off
setlocal EnableExtensions EnableDelayedExpansion
chcp 65001 >nul
cd /d "%~dp0"

set "GIT_EXE="
if exist "%LOCALAPPDATA%\zalobot-tools\PortableGit\cmd\git.exe" set "GIT_EXE=%LOCALAPPDATA%\zalobot-tools\PortableGit\cmd\git.exe"
if not defined GIT_EXE (
    where git >nul 2>&1 && set "GIT_EXE=git"
)
if not defined GIT_EXE (
    echo [LOI] Khong tim thay git. Cai Git hoac giai nen PortableGit vao %LOCALAPPDATA%\zalobot-tools\PortableGit
    pause
    exit /b 1
)
if not exist ".git" (
    echo [LOI] Thu muc nay chua phai git repo.
    pause
    exit /b 1
)

set "MSG=%~1"
if "%MSG%"=="" set /p MSG="Nhap mo ta thay doi (Enter de dung mac dinh): "
if "%MSG%"=="" for /f "usebackq delims=" %%T in (`powershell -NoProfile -Command "Get-Date -Format 'yyyy-MM-dd HH:mm:ss'"`) do set "MSG=Cap nhat %%~T"

"%GIT_EXE%" add -A
"%GIT_EXE%" diff --cached --quiet
if not errorlevel 1 (
    echo Khong co thay doi moi de commit.
    pause
    exit /b 0
)

"%GIT_EXE%" diff --cached --name-only | findstr /i /x "secrets.gs" >nul
if not errorlevel 1 (
    echo [LOI] secrets.gs dang nam trong danh sach commit! Kiem tra .gitignore truoc khi tiep tuc.
    pause
    exit /b 1
)

"%GIT_EXE%" commit -m "%MSG%"
if errorlevel 1 (
    echo [LOI] Commit that bai.
    pause
    exit /b 1
)

"%GIT_EXE%" push
if errorlevel 1 (
    echo [LOI] Push that bai. Kiem tra ket noi / dang nhap GitHub.
    pause
    exit /b 1
)

echo Da day thay doi len GitHub thanh cong!
pause
endlocal
