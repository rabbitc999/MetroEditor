// 构建 Electron 桌面壳：
//   tsx scripts/build-electron.ts              → 打包主进程并生成 Windows 可执行壳 release/win/MetroEditor.exe
//   tsx scripts/build-electron.ts --bundle     → 只打包主进程/预加载（供开发模式 electron . 使用）
//
// 模块职责：
//   1) 用 esbuild 把 electron/main.ts、electron/preload.ts 打成 CJS（dist-electron/main.cjs、preload.cjs），
//      并通过 define 注入 METRO_EMBEDDED=1（避免打包后的服务端再自动 CLI 监听）；
//   2) 非 --bundle 模式下，复制 Electron 运行时到 release/win、重命名 electron.exe 为 MetroEditor.exe、
//      用 rcedit 写入图标与版本信息，并随包携带前端 dist、resources/maps 与地理编码索引。
// 运行环境：Node.js CLI 脚本（npm run build:electron 调用）。
// 副作用：清空并重写 release/win/ 目录（需先关闭正在运行的 MetroEditor.exe）。

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { rcedit } from 'rcedit';

// ---------- 配置常量 ----------
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
// --bundle：只做 esbuild 打包，跳过生成 Windows 安装壳（开发模式用）
const BUNDLE_ONLY = process.argv.includes('--bundle');

// ---------- 主流程 ----------

/**
 * 删除文件或目录，遇到 Windows 杀毒/索引造成的短暂占用时重试。
 * @param {string} target 目标路径
 * @param {number} [retries] 最大尝试次数
 */
async function removeWithRetry(target: string, retries = 3): Promise<void> {
  for (let i = 0; i < retries; i++) {
    try {
      fs.rmSync(target, { recursive: true, force: true });
      return;
    } catch (e) {
      if (i === retries - 1) throw e;
      await new Promise(resolve => setTimeout(resolve, 300));
    }
  }
}

/**
 * 重命名文件，遇到 Windows 刚复制完大 exe 后的短暂占用时重试。
 * @param {string} from 原路径
 * @param {string} to 目标路径
 * @param {number} [retries] 最大尝试次数
 */
async function renameWithRetry(from: string, to: string, retries = 5): Promise<void> {
  for (let i = 0; i < retries; i++) {
    try {
      fs.renameSync(from, to);
      return;
    } catch (e) {
      if (i === retries - 1) throw e;
      await new Promise(resolve => setTimeout(resolve, 500));
    }
  }
}

/**
 * 清理旧的输出目录，并容忍 Electron 自带回退包 default_app.asar 被系统进程占用。
 * Windows 上 Defender / 搜索索引可能短暂持有文件；本应用入口是 resources/app，
 * 因此残留该回退包不影响新 exe，其余文件持续被占用才判定为旧实例未关闭。
 * @param {string} outDir 输出目录（release/win）
 */
async function cleanOutDir(outDir: string): Promise<void> {
  if (!fs.existsSync(outDir)) return;
  const busyError = '无法清理旧的 release/win：请先关闭正在运行的 MetroEditor.exe 再重新打包';
  try {
    await removeWithRetry(outDir);
    return;
  } catch {
    // 目录整体删除失败时逐项清理，定位具体被占用的文件
  }
  const fallbackAsar = path.join(outDir, 'resources', 'default_app.asar');
  for (const name of fs.readdirSync(outDir)) {
    const item = path.join(outDir, name);
    try {
      await removeWithRetry(item);
    } catch {
      if (name !== 'resources') throw new Error(busyError);
      // resources 目录中只有 default_app.asar 允许残留，其余条目必须删除成功
      for (const sub of fs.readdirSync(item)) {
        const subItem = path.join(item, sub);
        if (path.resolve(subItem) === path.resolve(fallbackAsar)) continue;
        try {
          await removeWithRetry(subItem);
        } catch {
          throw new Error(busyError);
        }
      }
    }
  }
}

/**
 * 打包 Electron 主进程/预加载；完整模式下继续生成 release/win 可执行壳。
 * 前置条件：已执行 npm run build（存在 dist/index.html）且 node_modules/electron 已安装。
 * 副作用：写入 dist-electron/，完整模式下删除并重建 release/win/。
 */
async function main() {
  const mainOut = path.join(ROOT, 'dist-electron', 'main.cjs');
  const preloadOut = path.join(ROOT, 'dist-electron', 'preload.cjs');
  fs.mkdirSync(path.dirname(mainOut), { recursive: true });
  // 1) esbuild 打包入口：主进程与预加载均输出 CJS，electron 模块保持外部引用
  for (const [entry, outfile] of [
    [path.join(ROOT, 'electron', 'main.ts'), mainOut],
    [path.join(ROOT, 'electron', 'preload.ts'), preloadOut],
  ]) {
    await build({
      entryPoints: [entry],
      bundle: true,
      platform: 'node',
      format: 'cjs',
      target: 'node20',
      outfile,
      external: ['electron'],
      define: { 'process.env.METRO_EMBEDDED': '"1"' },
      logLevel: 'info',
    });
  }
  if (BUNDLE_ONLY) {
    console.log('[electron] 主进程与预加载已打包:', path.dirname(mainOut));
    return;
  }

  // 2) 校验 Electron 二进制与前端构建产物
  const electronPkg = path.join(ROOT, 'node_modules', 'electron');
  const distSrc = path.join(electronPkg, 'dist');
  if (!fs.existsSync(path.join(distSrc, 'electron.exe'))) {
    throw new Error('未找到 Electron 二进制，请先运行 npm install（或在别的机器复用已装的 electron/dist）');
  }
  if (!fs.existsSync(path.join(ROOT, 'dist', 'index.html'))) {
    throw new Error('未找到前端构建产物，请先运行 npm run build');
  }

  const outDir = path.join(ROOT, 'release', 'win');
  const appDir = path.join(outDir, 'resources', 'app');
  // 3) 清空并重建输出目录（若旧 exe 正在运行会删除失败，给出友好提示）
  await cleanOutDir(outDir);
  fs.mkdirSync(appDir, { recursive: true });

  // 复制 Electron 运行时（含 DLL / locales / pak），并把 electron.exe 改名为应用名
  fs.cpSync(distSrc, outDir, { recursive: true, force: true });
  const exePath = path.join(outDir, 'MetroEditor.exe');
  await renameWithRetry(path.join(outDir, 'electron.exe'), exePath);

  // 写入与 MetroAndroid 一致的应用图标（exe 文件、任务栏与窗口标题栏共用）
  await rcedit(exePath, {
    icon: path.join(ROOT, 'public', 'icon.ico'),
    'version-string': {
      FileDescription: '城轨图册',
      ProductName: '城轨图册',
    },
  });

  // 写入 app 入口包描述，并放入主进程/预加载产物与前端静态资源
  fs.writeFileSync(
    path.join(appDir, 'package.json'),
    JSON.stringify({ name: 'metro-editor', version: '1.0.0', private: true, main: 'main.cjs' }, null, 2),
    'utf8',
  );
  fs.copyFileSync(mainOut, path.join(appDir, 'main.cjs'));
  fs.mkdirSync(path.join(appDir, 'dist-electron'), { recursive: true });
  fs.copyFileSync(preloadOut, path.join(appDir, 'dist-electron', 'preload.cjs'));
  fs.cpSync(path.join(ROOT, 'dist'), path.join(appDir, 'dist'), { recursive: true, force: true });

  // 内置城市地图（Metro View 数据）随应用分发
  const mapsSrc = path.join(ROOT, 'resources', 'maps');
  if (fs.existsSync(mapsSrc)) {
    fs.cpSync(mapsSrc, path.join(appDir, 'resources', 'maps'), { recursive: true, force: true });
  }

  // 地理编码索引随应用分发；用户项目数据保存在 %APPDATA%/MetroEditor/projects
  const geoIndex = path.join(ROOT, 'data', 'geodata', 'index.json');
  if (fs.existsSync(geoIndex)) {
    const dest = path.join(appDir, 'data', 'geodata');
    fs.mkdirSync(dest, { recursive: true });
    fs.copyFileSync(geoIndex, path.join(dest, 'index.json'));
  }

  console.log('[electron] Windows 应用壳已生成:', path.join(outDir, 'MetroEditor.exe'));
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
