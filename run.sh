#!/usr/bin/env bash
# 任意城市地铁线路编辑器 —— 一键启动（纯 TypeScript，Electron 桌面窗口）
set -e
ROOT="$(cd "$(dirname "$0")" && pwd)"
cd "$ROOT"

[ -d node_modules ] || npm install

# 桌面窗口模式（Linux 需先安装对应平台的 Electron 二进制；打包分发另行处理）
if [ "${1:-}" = "--desktop" ]; then
  shift
  exec npm run desktop
fi

[ -f dist/index.html ] || npm run build
echo "==> 启动编辑器服务（使用 --desktop 可以独立窗口运行）..."
exec npx tsx src/server/index.ts "$@"
