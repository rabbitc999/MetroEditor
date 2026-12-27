#!/usr/bin/env bash
# 任意城市地铁线路编辑器 - 构建 Windows 可执行程序（release/win/MetroEditor.exe）
# 说明：打包依赖 Windows 版 Electron 二进制与 rcedit，请在 Windows（Git Bash / MSYS2）下运行。
set -e
ROOT="$(cd "$(dirname "$0")" && pwd)"
cd "$ROOT"

[ -d node_modules ] || npm install

# npm 11 的 allow-scripts 可能拦截 electron 安装脚本，补装缺失的 Electron 二进制
if [ -f node_modules/electron/install.js ] && [ ! -f node_modules/electron/dist/electron.exe ]; then
  echo "==> 安装 Electron 运行时..."
  node node_modules/electron/install.js
fi

# 打包会清空 release/win，先关闭旧实例，避免文件占用导致删除失败
if tasklist //FI "IMAGENAME eq MetroEditor.exe" 2>/dev/null | grep -qi "MetroEditor.exe"; then
  echo "==> 关闭正在运行的 MetroEditor.exe..."
  taskkill //IM MetroEditor.exe //F >/dev/null 2>&1 || true
fi

echo "==> 构建前端并打包 Windows 可执行程序..."
exec npm run package:exe
