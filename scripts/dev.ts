// 开发启动：同时拉起本地 API 服务（8787，已在运行则复用）与 Vite 前端（5173）。
// 这样打开 http://localhost:5173/ 即带完整的本地底图 / 地理编码接口，不会因后端未启动退回慢速云瓦片。

import { spawn, type ChildProcess } from 'node:child_process';
import { createServer } from 'vite';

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

let apiProc: ChildProcess | null = null;
if (await apiUp()) {
  console.log('==> 检测到本地 API（8787）已在运行，直接复用');
} else {
  console.log('==> 启动本地 API 服务（8787）...');
  apiProc = spawn('npx tsx src/server/index.ts', { stdio: 'inherit', shell: true });
}

const server = await createServer();
await server.listen();
server.printUrls();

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
