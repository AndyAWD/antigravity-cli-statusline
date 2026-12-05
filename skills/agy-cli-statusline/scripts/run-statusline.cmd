@echo off
setlocal
set "HOOK_DIR=%~dp0"
set "TARGET_SCRIPT=%HOOK_DIR%statusline-quota.mjs"
set "HOOK_EVENT="
set "IS_HOOK_MODE=0"
if "%~1"=="--popd" popd 2>nul
if "%~1"=="--popd" shift
if "%~1"=="--hook-target" if not "%~2"=="" set "IS_HOOK_MODE=1"
if "%~1"=="--hook-target" if not "%~2"=="" set "TARGET_SCRIPT=%~2"
if "%~1"=="--hook-target" if not "%~2"=="" set "HOOK_EVENT=%~3"

set "NODE_BIN="
set "NO_SYS=%STATUSLINE_LAUNCHER_NO_SYSTEM_PATHS%"
set "BEST_VER_NODE="
set /a BEST_MAJ=-1
set /a BEST_MIN=-1
set /a BEST_PAT=-1

rem 0. Explicit override for diagnostics or custom setups
if defined STATUSLINE_NODE_BIN call :try_node "%STATUSLINE_NODE_BIN%"
if defined NODE_BIN goto :run_node

rem 1. Built-in PATH lookup without spawning where.exe
for %%I in (node.exe) do if not "%%~$PATH:I"=="" call :try_node "%%~$PATH:I"
if defined NODE_BIN goto :run_node

rem 2. Stable unversioned aliases and standard install locations (single-line guards, no parens)
if defined NVM_SYMLINK call :try_node "%NVM_SYMLINK%\node.exe"
if not "%NO_SYS%"=="1" call :try_node "C:\nvm4w\nodejs\node.exe"
if defined FNM_DIR call :try_node "%FNM_DIR%\aliases\default\node.exe"
if defined APPDATA call :try_node "%APPDATA%\fnm\aliases\default\node.exe"
if defined LOCALAPPDATA call :try_node "%LOCALAPPDATA%\fnm\aliases\default\node.exe"
if defined SCOOP call :try_node "%SCOOP%\apps\nodejs\current\node.exe"
if defined SCOOP call :try_node "%SCOOP%\apps\nodejs-lts\current\node.exe"
if defined USERPROFILE call :try_node "%USERPROFILE%\scoop\apps\nodejs\current\node.exe"
if defined USERPROFILE call :try_node "%USERPROFILE%\scoop\apps\nodejs-lts\current\node.exe"
if defined ProgramFiles call :try_node "%ProgramFiles%\nodejs\node.exe"
if defined ProgramFiles(x86) call :try_node "%ProgramFiles(x86)%\nodejs\node.exe"
if defined LOCALAPPDATA call :try_node "%LOCALAPPDATA%\Programs\nodejs\node.exe"
if not "%NO_SYS%"=="1" if defined SystemDrive call :try_node "%SystemDrive%\Program Files\nodejs\node.exe"
if defined NODE_BIN goto :run_node

rem 3. Version directory scan sorted numerically by SemVer (real installs before shims)
if defined NVM_HOME call :scan_ver_dir "%NVM_HOME%" "node.exe"
if defined APPDATA call :scan_ver_dir "%APPDATA%\nvm" "node.exe"
if defined LOCALAPPDATA call :scan_ver_dir "%LOCALAPPDATA%\nvm" "node.exe"
if defined FNM_DIR call :scan_ver_dir "%FNM_DIR%\node-versions" "installation\node.exe"
if defined APPDATA call :scan_ver_dir "%APPDATA%\fnm\node-versions" "installation\node.exe"
if defined LOCALAPPDATA call :scan_ver_dir "%LOCALAPPDATA%\fnm\node-versions" "installation\node.exe"
if defined VOLTA_HOME call :scan_ver_dir "%VOLTA_HOME%\tools\image\node" "node.exe"
if defined LOCALAPPDATA call :scan_ver_dir "%LOCALAPPDATA%\Volta\tools\image\node" "node.exe"
if defined USERPROFILE call :scan_ver_dir "%USERPROFILE%\.volta\tools\image\node" "node.exe"
if defined MISE_DATA_DIR call :scan_ver_dir "%MISE_DATA_DIR%\installs\node" "node.exe"
if defined LOCALAPPDATA call :scan_ver_dir "%LOCALAPPDATA%\mise\installs\node" "node.exe"
if defined PROTO_HOME call :scan_ver_dir "%PROTO_HOME%\tools\node" "node.exe"
if defined USERPROFILE call :scan_ver_dir "%USERPROFILE%\.proto\tools\node" "node.exe"
if defined BEST_VER_NODE set "NODE_BIN=%BEST_VER_NODE%"
if defined NODE_BIN goto :run_node

rem 4. Version-manager shims as final fallback
if defined VOLTA_HOME call :try_node "%VOLTA_HOME%\bin\node.exe"
if defined LOCALAPPDATA call :try_node "%LOCALAPPDATA%\Volta\bin\node.exe"
if defined USERPROFILE call :try_node "%USERPROFILE%\.volta\bin\node.exe"
if defined MISE_DATA_DIR call :try_node "%MISE_DATA_DIR%\shims\node.exe"
if defined LOCALAPPDATA call :try_node "%LOCALAPPDATA%\mise\shims\node.exe"
if defined PROTO_HOME call :try_node "%PROTO_HOME%\shims\node.exe"
if defined USERPROFILE call :try_node "%USERPROFILE%\.proto\shims\node.exe"
if defined SCOOP call :try_node "%SCOOP%\shims\node.exe"
if defined USERPROFILE call :try_node "%USERPROFILE%\scoop\shims\node.exe"

:run_node
if not defined NODE_BIN goto :not_found
if defined HOOK_EVENT goto :run_hook
"%NODE_BIN%" "%TARGET_SCRIPT%"
exit /b %ERRORLEVEL%

:run_hook
"%NODE_BIN%" "%TARGET_SCRIPT%" "%HOOK_EVENT%"
exit /b %ERRORLEVEL%

:not_found
if "%HOOK_EVENT%"=="Stop" echo {"decision":"allow"}
if "%HOOK_EVENT%"=="Stop" exit /b 0
if "%IS_HOOK_MODE%"=="1" echo {}
if "%IS_HOOK_MODE%"=="1" exit /b 0
echo [Statusline] Node.js not found - install Node.js to resume
exit /b 0

:is_valid_node
set "CAND=%~1"
set "CAND_NAME=%~nx1"
set "CAND_OK=0"
if "%CAND%"=="" goto :eof
if not exist "%CAND%" goto :eof
if exist "%CAND%\NUL" goto :eof
if /i "%CAND_NAME%"=="electron.exe" goto :eof
if /i "%CAND_NAME%"=="antigravity.exe" goto :eof
if not "%CAND:\antigravity\resources\=%"=="%CAND%" goto :eof
if not "%CAND:\electron\=%"=="%CAND%" goto :eof
set "CAND_OK=1"
goto :eof

:try_node
if defined NODE_BIN goto :eof
call :is_valid_node "%~1"
if "%CAND_OK%"=="1" set "NODE_BIN=%~1"
goto :eof

:scan_ver_dir
set "SCAN_BASE=%~1"
set "SCAN_REL=%~2"
if "%SCAN_BASE%"=="" goto :eof
if not exist "%SCAN_BASE%" goto :eof
for /d %%D in ("%SCAN_BASE%\*") do call :check_ver "%%~nxD" "%%~fD\%SCAN_REL%"
goto :eof

:parse_dec
set "P_OUT="
set "P_RAW=%~1"
if "%P_RAW%"=="" goto :eof
set "P_CHK=%P_RAW%"
for %%C in (0 1 2 3 4 5 6 7 8 9) do if defined P_CHK call set "P_CHK=%%P_CHK:%%C=%%"
if defined P_CHK goto :eof
:strip_zero
if "%P_RAW:~1%"=="" goto :strip_done
if not "%P_RAW:~0,1%"=="0" goto :strip_done
set "P_RAW=%P_RAW:~1%"
goto :strip_zero
:strip_done
set /a "P_OUT=%P_RAW%" 2>nul
goto :eof

:check_ver
set "VNAME=%~1"
set "VNODE=%~2"
call :is_valid_node "%VNODE%"
if not "%CAND_OK%"=="1" goto :eof

set "VCORE=%VNAME%"
if /i "%VCORE:~0,1%"=="v" set "VCORE=%VCORE:~1%"
for /f "tokens=1 delims=-+" %%A in ("%VCORE%") do set "VCORE=%%A"
if "%VCORE%"=="" goto :eof

set "S_M1="
set "S_M2="
set "S_M3="
set "S_EXTRA="
for /f "tokens=1,2,3,4 delims=." %%a in ("%VCORE%") do call :set_ver_parts "%%a" "%%b" "%%c" "%%d"
if not "%S_EXTRA%"=="" goto :eof
if "%S_M1%"=="" goto :eof
if "%S_M2%"=="" set "S_M2=0"
if "%S_M3%"=="" set "S_M3=0"

call :parse_dec "%S_M1%"
if "%P_OUT%"=="" goto :eof
set /a "C_MAJ=%P_OUT%"

call :parse_dec "%S_M2%"
if "%P_OUT%"=="" goto :eof
set /a "C_MIN=%P_OUT%"

call :parse_dec "%S_M3%"
if "%P_OUT%"=="" goto :eof
set /a "C_PAT=%P_OUT%"

set "IS_NEWER=0"
if %C_MAJ% gtr %BEST_MAJ% set "IS_NEWER=1"
if %C_MAJ% equ %BEST_MAJ% if %C_MIN% gtr %BEST_MIN% set "IS_NEWER=1"
if %C_MAJ% equ %BEST_MAJ% if %C_MIN% equ %BEST_MIN% if %C_PAT% gtr %BEST_PAT% set "IS_NEWER=1"
if not "%IS_NEWER%"=="1" goto :eof

set /a "BEST_MAJ=%C_MAJ%"
set /a "BEST_MIN=%C_MIN%"
set /a "BEST_PAT=%C_PAT%"
set "BEST_VER_NODE=%VNODE%"
goto :eof

:set_ver_parts
set "S_M1=%~1"
set "S_M2=%~2"
set "S_M3=%~3"
set "S_EXTRA=%~4"
goto :eof
