@echo off
setlocal
set "HOOK_SCRIPT_DIR=%~dp0"
call "%HOOK_SCRIPT_DIR%..\..\skills\agy-cli-statusline\scripts\run-statusline.cmd" --hook-target "%HOOK_SCRIPT_DIR%record-session.mjs" "%~1"
exit /b %ERRORLEVEL%
