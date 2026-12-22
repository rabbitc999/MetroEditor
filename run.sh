#!/usr/bin/env bash
# 任意城市地铁线路编辑器 —— 一键启动（纯 TypeScript，无 Rust）
set -e
ROOT="$(cd "$(dirname "$0")" && pwd)"
cd "$ROOT"

[ -d node_modules ] || npm install
[ -f dist/index.html ] || npm run build

echo "==> 启动编辑器服务（首次启动若已生成索引会自动加载地理编码）..."
exec npx tsx src/server/index.ts "$@"
