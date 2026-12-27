@echo off
chcp 65001 >nul
rem 任意城市地铁线路编辑器 - Windows 可执行程序构建（release/win/MetroEditor.exe）
cd /d "%~dp0"
if not exist node_modules call npm install
if errorlevel 1 exit /b 1

rem npm 11 的 allow-scripts 可能拦截 electron 安装脚本，补装缺失的 Electron 二进制
if exist "node_modules\electron\install.js" if not exist "node_modules\electron\dist\electron.exe" (
  echo ==^> 安装 Electron 运行时...
  call node "node_modules\electron\install.js"
  if errorlevel 1 exit /b 1
)

rem 打包会清空 release/win，先关闭旧实例，避免文件占用导致删除失败
"%SystemRoot%\System32\tasklist.exe" /FI "IMAGENAME eq MetroEditor.exe" | "%SystemRoot%\System32\find.exe" /I "MetroEditor.exe" >nul
if not errorlevel 1 (
  echo ==^> 关闭正在运行的 MetroEditor.exe...
  "%SystemRoot%\System32\taskkill.exe" /IM MetroEditor.exe /F >nul
)

echo ==^> 构建前端并打包 Windows 可执行程序...
call npm run package:exe
exit /b %errorlevel%
