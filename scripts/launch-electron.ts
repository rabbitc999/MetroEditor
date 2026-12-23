// 开发模式启动 Electron 窗口：清除宿主环境可能设置的 ELECTRON_RUN_AS_NODE，
// 否则 electron.exe 会以纯 Node 模式运行而不是打开桌面窗口。
//
// 运行环境：Node.js CLI 脚本（npm run electron:dev 调用）；前置条件为已执行
// scripts/build-electron.ts --bundle 生成 dist-electron/main.cjs 与 preload.cjs、且已 npm run build。
// 子进程：以 cwd（仓库根目录）启动 electron 可执行文件，参数 `.` 读取 package.json 的 main。

import { spawnSync } from 'node:child_process';
import electron from 'electron';

// ---------- 启动 Electron ----------
const env = { ...process.env };
// 清除 ELECTRON_RUN_AS_NODE（部分 IDE/终端会注入），确保以 GUI 主进程模式启动
delete env.ELECTRON_RUN_AS_NODE;
// 在纯 Node 下 require('electron') 返回可执行文件路径（类型定义按 Electron 主进程声明）
const electronPath = electron as unknown as string;
// 同步等待 Electron 退出，并以其退出码作为本脚本退出码（异常时返回 1）
const res = spawnSync(electronPath, ['.'], { stdio: 'inherit', env });
process.exit(res.status ?? 1);
