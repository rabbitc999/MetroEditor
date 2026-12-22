@echo off
rem 任意城市地铁线路编辑器 - 启动脚本（纯 TypeScript，无 Rust）
cd /d "%~dp0"
if not exist node_modules call npm install
if not exist dist\index.html call npm run build
echo ==^> 启动编辑器服务...
call npx tsx src\server\index.ts %*
