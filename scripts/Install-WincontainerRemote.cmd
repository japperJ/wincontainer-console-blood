@echo off
setlocal
set "EXIT_CODE=0"
"%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -ExecutionPolicy Bypass -File "%~dp0scripts\install-remote.ps1" %*
set "EXIT_CODE=%ERRORLEVEL%"
echo.
if not "%EXIT_CODE%"=="0" (
    echo Remote setup failed with exit code %EXIT_CODE%. Review the error above, then rerun this file.
) else (
    echo Remote setup finished successfully.
)
echo.
pause
exit /b %EXIT_CODE%
