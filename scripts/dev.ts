// 开发启动：同时拉起本地 API 服务（8787，已在运行则复用）与 Vite 前端（5173）。
// 这样打开 http://localhost:5173/ 即带完整的本地底图 / 地理编码接口，不会因后端未启动退回慢速云瓦片。
//
// 运行环境：Node.js CLI 脚本（npm run dev 调用）；Vite 通过其 Node API 在同进程内启动，
// API 服务以子进程 `npx tsx src/server/index.ts` 方式拉起，退出时一并清理。

import { spawn, type ChildProcess } from 'node:child_process';
import { createServer } from 'vite';

/**
 * 探测本地 API 服务是否已就绪：600ms 超时内请求 /api/health，返回 2xx 即视为在运行。
 * @returns 可用返回 true；超时/连接失败返回 false
 */
async function apiUp(): Promise<boolean> {
  try {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 600);
    const res = await fetch('http://127.0.0.1:8787/api/health', { signal: ctrl.signal });
    clearTimeout(timer);
    return res.ok;
  } catch {
    return false;
  }
}

// ---------- 启动 API 服务 ----------
let apiProc: ChildProcess | null = null;
if (await apiUp()) {
  console.log('==> 检测到本地 API（8787）已在运行，直接复用');
} else {
  console.log('==> 启动本地 API 服务（8787）...');
  // stdio: 'inherit' 继承终端输出；shell: true 以便 Windows 下解析 npx
  apiProc = spawn('npx tsx src/server/index.ts', { stdio: 'inherit', shell: true });
}

// ---------- 启动 Vite 开发服务器 ----------
const server = await createServer();
await server.listen();
server.printUrls();

// 退出时关闭由本脚本拉起的 API 子进程（复用的外部服务不受影响）
const cleanup = (): void => {
  try {
    apiProc?.kill();
  } catch {
    /* ignore */
  }
};
process.on('SIGINT', () => {
  cleanup();
  process.exit(0);
});
process.on('SIGTERM', () => {
  cleanup();
  process.exit(0);
});
