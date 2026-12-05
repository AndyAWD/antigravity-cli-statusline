@echo off
setlocal
set "HOOK_DIR=%~dp0"
if "%~1"=="--popd" popd 2>nul

set "NODE_BIN="
set "NO_SYS=%STATUSLINE_LAUNCHER_NO_SYSTEM_PATHS%"
set "BEST_VER_NODE="
set /a BEST_MAJ=-1
set /a BEST_MIN=-1
set /a BEST_PAT=-1

rem 1. Built-in PATH lookup without spawning where.exe
for %%I in (node.exe) do if not "%%~$PATH:I"=="" call :try_node "%%~$PATH:I"
if defined NODE_BIN goto :run_node

rem 2. Stable unversioned aliases and standard install locations
if defined NVM_SYMLINK call :try_node "%NVM_SYMLINK%\node.exe"
if not "%NO_SYS%"=="1" call :try_node "C:\nvm4w\nodejs\node.exe"
if defined FNM_DIR call :try_node "%FNM_DIR%\aliases\default\node.exe"
if defined APPDATA call :try_node "%APPDATA%\fnm\aliases\default\node.exe"
if defined LOCALAPPDATA call :try_node "%LOCALAPPDATA%\fnm\aliases\default\node.exe"
if defined USERPROFILE (
  call :try_node "%USERPROFILE%\.volta\bin\node.exe"
  call :try_node "%USERPROFILE%\scoop\apps\nodejs\current\node.exe"
  call :try_node "%USERPROFILE%\scoop\apps\nodejs-lts\current\node.exe"
)
if defined LOCALAPPDATA call :try_node "%LOCALAPPDATA%\mise\shims\node.exe"
if defined ProgramFiles call :try_node "%ProgramFiles%\nodejs\node.exe"
if defined LOCALAPPDATA call :try_node "%LOCALAPPDATA%\Programs\nodejs\node.exe"
if defined NODE_BIN goto :run_node

rem 3. Version directory scan sorted numerically by SemVer (prefer highest installed version)
if defined NVM_HOME call :scan_ver_dir "%NVM_HOME%" "node.exe"
if defined APPDATA call :scan_ver_dir "%APPDATA%\nvm" "node.exe"
if defined LOCALAPPDATA call :scan_ver_dir "%LOCALAPPDATA%\nvm" "node.exe"
if defined FNM_DIR call :scan_ver_dir "%FNM_DIR%\node-versions" "installation\node.exe"
if defined APPDATA call :scan_ver_dir "%APPDATA%\fnm\node-versions" "installation\node.exe"
if defined LOCALAPPDATA call :scan_ver_dir "%LOCALAPPDATA%\fnm\node-versions" "installation\node.exe"
if defined BEST_VER_NODE set "NODE_BIN=%BEST_VER_NODE%"

:run_node
if not defined NODE_BIN goto :not_found
"%NODE_BIN%" "%HOOK_DIR%statusline-quota.mjs"
exit /b %ERRORLEVEL%

:not_found
echo [Statusline] Node.js not found - install Node.js to resume
exit /b 0

:is_valid_node
set "CAND=%~1"
set "CAND_OK=0"
if "%CAND%"=="" goto :eof
if not exist "%CAND%" goto :eof
if exist "%CAND%\NUL" goto :eof
if not "%CAND:antigravity=%"=="%CAND%" goto :eof
if not "%CAND:electron=%"=="%CAND%" goto :eof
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
if not exist "%SCAN_BASE%\v*" goto :eof
for /d %%D in ("%SCAN_BASE%\v*") do call :check_ver "%%~nxD" "%%~fD\%SCAN_REL%"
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
for /f "tokens=1,2,3,4 delims=." %%a in ("%VCORE%") do (
  set "S_M1=%%a"
  set "S_M2=%%b"
  set "S_M3=%%c"
  set "S_EXTRA=%%d"
)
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
