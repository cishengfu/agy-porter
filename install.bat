@echo off
setlocal EnableExtensions DisableDelayedExpansion
chcp 65001 >nul

echo ================================================
echo   正在安装 哈基搬运工 · AGY Porter (agy-porter)
echo ================================================
echo.

set "SCRIPT_DIR=%~dp0"
set "NO_PAUSE=0"
set "PASS_ARGS="
:parse_args
if "%~1"=="" goto after_args
if /i "%~1"=="--no-pause" (
  set "NO_PAUSE=1"
  shift
  goto parse_args
)
set "ARG=%~1"
set "TAIL=%ARG%"
:quote_tail
if not defined TAIL goto append_arg
if not "%TAIL:~-1%"=="\" goto append_arg
set "ARG=%ARG%\"
set "TAIL=%TAIL:~0,-1%"
goto quote_tail
:append_arg
set PASS_ARGS=%PASS_ARGS% "%ARG%"
shift
goto parse_args
:after_args

set "RUNTIME="
if defined APPDATA if exist "%APPDATA%\Antigravity\bin\agy-node.cmd" set "RUNTIME=%APPDATA%\Antigravity\bin\agy-node.cmd"
for %%I in (agy-node.exe agy-node.cmd agy-node.bat node.exe node.cmd node.bat) do if not defined RUNTIME set "RUNTIME=%%~$PATH:I"

if not defined RUNTIME (
  echo [错误] 未检测到 Antigravity 内置 agy-node 或系统 Node.js 运行时。
  echo 请先安装 Google Antigravity 或 Node.js (^>=20^) 后重试。
  if "%NO_PAUSE%"=="0" pause
  exit /b 1
)

echo 使用运行时: "%RUNTIME%"
"%ComSpec%" /d /v:off /s /c ""%%RUNTIME%%" "%%SCRIPT_DIR%%scripts\install.mjs" %%PASS_ARGS%%"
set "EXIT_CODE=%ERRORLEVEL%"
echo.
if not "%EXIT_CODE%"=="0" (
  echo [失败] 安装未完成，请检查上方错误信息。
  if "%NO_PAUSE%"=="0" pause
  exit /b %EXIT_CODE%
)

echo [完成] 安装成功！可在 Antigravity 的 Plugins / Customizations 中启用或新开会话体验。
if "%NO_PAUSE%"=="0" pause
exit /b 0
