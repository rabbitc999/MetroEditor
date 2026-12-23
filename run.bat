@echo off
rem 任意城市地铁线路编辑器 - Windows 桌面窗口启动（无浏览器）
cd /d "%~dp0"
if not exist node_modules call npm install
if "%~1"=="--browser" goto browser
if not exist "release\win\MetroEditor.exe" call npm run package:exe
if errorlevel 1 exit /b 1
echo ==^> 启动桌面窗口...
set "ELECTRON_RUN_AS_NODE="
start "" "%~dp0release\win\MetroEditor.exe"
exit /b 0
:browser
if not exist dist\index.html call npm run build
echo ==^> 启动浏览器模式...
call npx tsx src\server\index.ts %*
