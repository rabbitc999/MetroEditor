// Electron 桌面壳：Metro View 电脑版 UI（含线路编辑功能）。
// 在同一个主进程内启动本地 TypeScript 服务（dist 静态资源 + /api），
// 并注册 MetroDesktop 的地图/存储 IPC，窗口关闭即退出，不残留后台服务。
//
// 运行环境：Electron 主进程（Node 集成环境）。
// 打包/入口：scripts/build-electron.ts 把本文件用 esbuild 打成 dist-electron/main.cjs（CJS），
//           直接引用此源文件（esbuild 会连带打包 src/server/index.ts）；
//           scripts/launch-electron.ts 开发模式下用 electron . 启动（package.json main 指向该产物）。
// 渲染进程：通过 electron/preload.ts 暴露的 window.desktop 调用这里注册的 IPC 通道。

import { app, BrowserWindow, dialog, ipcMain, Menu, shell } from 'electron';
import fs from 'node:fs';
import path from 'node:path';
import { startServer, type RunningServer } from '../src/server/index';
import type { MapMeta } from '../src/desktop/types';

// ---------- 路径约定 ----------
// 打包壳与开发模式使用不同的用户数据目录，避免单实例锁与项目数据互相干扰
app.setName(app.isPackaged ? 'MetroEditor' : 'MetroEditor Dev');

const APP_DIR = app.getAppPath();
const USER_DATA = () => app.getPath('userData');
/** 随应用分发的内置地图目录（resources/maps）。 */
const BUILTIN_MAPS = () => path.join(APP_DIR, 'resources', 'maps');
/** 用户导入/保存的地图目录（userData/maps）。 */
const USER_MAPS = () => path.join(USER_DATA(), 'maps');
/** 键值存储目录（userData/store，替代 localStorage）。 */
const STORE_DIR = () => path.join(USER_DATA(), 'store');

// ---------- 运行时状态 ----------
let server: RunningServer | null = null;
let win: BrowserWindow | null = null;
/** 关闭确认完成后允许真正销毁窗口，避免 close 事件递归。 */
let allowClose = false;

// ---------- 文件系统辅助 ----------
/** 同步判断路径是否为已存在的普通文件。 */
function exists(p: string): boolean {
  try {
    return fs.statSync(p).isFile();
  } catch {
    return false;
  }
}

/** 递归创建目录（已存在则忽略）。 */
function ensureDir(dir: string): void {
  fs.mkdirSync(dir, { recursive: true });
}

/** 文件名消毒：仅保留 basename 并替换 Windows 非法字符，防止路径穿越。 */
function safeName(name: string): string {
  return path.basename(String(name || '')).replace(/[\\/:*?"<>|]/g, '_');
}

/**
 * 列举内置与用户地图 JSON（内置在前、用户在后），按名称（中文排序）去重并返回元信息。
 * 同名地图以先出现的内置版本为准。
 */
function listMaps(): MapMeta[] {
  const result: MapMeta[] = [];
  for (const [dir, origin] of [[BUILTIN_MAPS(), 'builtin'], [USER_MAPS(), 'user']] as const) {
    if (!fs.existsSync(dir)) continue;
    for (const file of fs.readdirSync(dir)) {
      if (!file.endsWith('.json')) continue;
      result.push({ name: file, origin, size: fs.statSync(path.join(dir, file)).size });
    }
  }
  const order = result.slice().sort((a, b) => a.name.localeCompare(b.name, 'zh-CN'));
  const seen = new Set<string>();
  return order.filter((m) => {
    if (seen.has(m.name)) return false;
    seen.add(m.name);
    return true;
  });
}

/** 解析地图文件名到实际路径：优先用户目录，其次内置目录；均不存在返回 null。 */
function mapPath(name: string): string | null {
  const clean = safeName(name);
  const user = path.join(USER_MAPS(), clean);
  if (exists(user)) return user;
  const builtin = path.join(BUILTIN_MAPS(), clean);
  if (exists(builtin)) return builtin;
  return null;
}

/** 读取地图 JSON 原文；文件不存在返回 null。 */
function readMap(name: string): string | null {
  const file = mapPath(name);
  return file ? fs.readFileSync(file, 'utf8') : null;
}

/** 读取键值存储（store/<key>.json）；不存在或解析失败返回 null（失败仅记录日志）。 */
function readStore(key: string): unknown {
  const file = path.join(STORE_DIR(), safeName(key) + '.json');
  if (!exists(file)) return null;
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (e) {
    console.error('读取本地数据失败', key, e);
    return null;
  }
}

/** 写入键值存储（store/<key>.json，1 空格缩进）；目录不存在时自动创建，恒返回 true。 */
function writeStore(key: string, value: unknown): boolean {
  ensureDir(STORE_DIR());
  fs.writeFileSync(path.join(STORE_DIR(), safeName(key) + '.json'),
    JSON.stringify(value, null, 1), 'utf8');
  return true;
}

// ---------- 原生对话框 ----------

/**
 * 三选一保存确认：保存 / 不保存 / 取消（同步阻塞）。
 * @param browser 作为对话框父窗口的 BrowserWindow
 * @param action 'leave'=离开当前页面，'exit'=退出应用（仅文案不同）
 * @returns 'save' | 'discard' | 'cancel'（系统关闭或 Esc 视为 cancel）
 */
function confirmSaveDialog(browser: BrowserWindow, action: 'leave' | 'exit'): 'save' | 'discard' | 'cancel' {
  const res = dialog.showMessageBoxSync(browser, {
    type: 'question',
    buttons: action === 'exit' ? ['保存并退出', '不保存退出', '取消'] : ['保存并离开', '不保存离开', '取消'],
    defaultId: 0,
    cancelId: 2,
    title: '未保存的修改',
    message: '线路编辑有未保存的修改，是否保存？',
    detail: '选择保存会先保存当前编辑内容，再继续操作。',
  });
  return res === 0 ? 'save' : res === 1 ? 'discard' : 'cancel';
}

// ---------- IPC 注册 ----------
// 方向：渲染进程经 preload 的 ipcRenderer.invoke(channel, ...args) → 主进程 ipcMain.handle。
// 返回值（含抛出的错误）由 invoke 的 Promise 回传给渲染进程。
/** 注册桌面能力 IPC 通道：保存确认、通用确认、地图读写删、键值存储、版本与外链。 */
function registerDesktopIpc(): void {
  // dialog:confirmSave(action: 'leave'|'exit') → 'save'|'discard'|'cancel'；三选一未保存修改确认
  ipcMain.handle('dialog:confirmSave', (_e, action: 'leave' | 'exit') =>
    confirmSaveDialog(win!, action === 'exit' ? 'exit' : 'leave'));
  // dialog:confirm(message: string, title?: string) → boolean；「确定/取消」二元确认框
  ipcMain.handle('dialog:confirm', (_e, message: string, title?: string) =>
    dialog.showMessageBoxSync(win!, {
      type: 'question',
      buttons: ['确定', '取消'],
      defaultId: 0,
      cancelId: 1,
      title: title || '请确认',
      message: message || '',
    }) === 0);
  // maps:list() → MapMeta[]；列举内置 + 用户地图（内置优先去重）
  ipcMain.handle('maps:list', () => listMaps());
  // maps:read(name: string) → string | null；返回地图 JSON 原文
  ipcMain.handle('maps:read', (_e, name: string) => readMap(name));
  // maps:import() → string | null；弹系统「打开文件」选择 JSON，复制进用户目录并返回文件名（取消返回 null）
  ipcMain.handle('maps:import', async () => {
    const res = await dialog.showOpenDialog({
      title: '导入地图 JSON',
      filters: [{ name: '地图数据', extensions: ['json'] }],
      properties: ['openFile'],
    });
    if (res.canceled || !res.filePaths.length) return null;
    const src = res.filePaths[0];
    const name = safeName(path.basename(src));
    ensureDir(USER_MAPS());
    fs.copyFileSync(src, path.join(USER_MAPS(), name));
    return name;
  });
  // maps:save(name: string, text: string) → string；写入用户地图目录并返回消毒后的文件名
  ipcMain.handle('maps:save', (_e, name: string, text: string) => {
    ensureDir(USER_MAPS());
    const file = path.join(USER_MAPS(), safeName(name));
    // 再次校验目标路径仍位于用户地图目录内（防路径穿越）
    if (!file.startsWith(USER_MAPS() + path.sep)) throw new Error('非法文件名');
    fs.writeFileSync(file, String(text), 'utf8');
    return safeName(name);
  });
  // maps:delete(name: string) → boolean；仅允许删除用户目录内已存在的地图
  ipcMain.handle('maps:delete', (_e, name: string) => {
    const file = path.join(USER_MAPS(), safeName(name));
    if (!file.startsWith(USER_MAPS() + path.sep) || !exists(file)) return false;
    fs.unlinkSync(file);
    return true;
  });
  // store:read(key: string) → unknown | null；读取键值存储
  ipcMain.handle('store:read', (_e, key: string) => readStore(key));
  // store:write(key: string, value: unknown) → boolean；写入键值存储
  ipcMain.handle('store:write', (_e, key: string, value: unknown) => writeStore(key, value));
  // app:version() → string；应用版本号
  ipcMain.handle('app:version', () => app.getVersion());
  // app:openExternal(url: string) → boolean；仅放行 http/https 链接，交系统浏览器打开
  ipcMain.handle('app:openExternal', (_e, url: string) => {
    if (/^https?:\/\//.test(String(url))) void shell.openExternal(url);
    return true;
  });
}

/**
 * 计算内嵌服务所需路径：dist 在前端构建产物目录，项目数据放用户目录（避免安装目录只读），
 * 地铁数据按候选顺序探测（需含「北京地铁.json」）。
 * @returns 传给 startServer 的配置覆盖项；port=0 表示由系统分配端口
 */
function resolvePaths() {
  // 打包后 dist 在 resources/app/dist；项目数据写在用户目录，避免安装目录只读
  const distDir = path.join(APP_DIR, 'dist');
  const projectsDir = path.join(USER_DATA(), 'projects');
  const index = path.join(APP_DIR, 'data', 'geodata', 'index.json');
  const metroCandidates = [
    process.env.METRO_DATA_DIR,
    path.join(APP_DIR, 'data', 'metro'),
    path.join(APP_DIR, '..', '..', 'MetroAndroid', 'app', 'src', 'main', 'assets', 'map'),
    'D:/Desktop/Workspace/MetroAndroid/app/src/main/assets/map',
  ].filter((x): x is string => !!x && exists(path.join(x, '北京地铁.json')));
  return {
    port: 0,
    distDir,
    projectsDir,
    index: exists(index) ? index : path.join(APP_DIR, 'data', 'geodata', 'index.json'),
    metroDataDir: metroCandidates[0] ?? null,
  };
}

/**
 * 创建主窗口并加载内嵌服务首页。
 * 配置为无菜单、无地址栏、开启上下文隔离且禁用 Node 集成（仅通过 preload 暴露能力），
 * 拦截站外导航与弹窗改由系统浏览器打开，并接管下载为「另存为」对话框。
 * @param port 内嵌服务实际监听端口
 * @returns 已创建并开始加载页面的 BrowserWindow
 */
function createWindow(port: number): BrowserWindow {
  const browser = new BrowserWindow({
    width: 1440,
    height: 900,
    minWidth: 980,
    minHeight: 640,
    title: '城轨图册',
    icon: path.join(APP_DIR, 'dist', 'icon.ico'),
    backgroundColor: '#F5F6F8',
    show: false,
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(APP_DIR, 'dist-electron', 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      spellcheck: false,
      webSecurity: true,
    },
  });
  // 彻底隐藏原生菜单（Windows/Linux 顶栏、macOS 应用菜单）
  browser.setMenu(null);
  browser.once('ready-to-show', () => browser.show());

  const origin = `http://127.0.0.1:${port}`;
  // 禁止页面导航（无前进/后退/地址栏），外链交给系统浏览器
  browser.webContents.on('will-navigate', (e, url) => {
    if (url.startsWith(origin + '/') || url === origin) return;
    e.preventDefault();
    if (/^https?:\/\//.test(url)) void shell.openExternal(url).catch(() => {});
  });
  browser.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//.test(url)) void shell.openExternal(url).catch(() => {});
    return { action: 'deny' };
  });

  // 导出 JSON 时弹出系统「另存为」对话框，而不是浏览器默认下载栏
  browser.webContents.session.on('will-download', (_e, item) => {
    const savePath = dialog.showSaveDialogSync(browser, {
      title: '导出地铁 JSON',
      defaultPath: item.getFilename(),
      filters: [{ name: '地铁数据 JSON', extensions: ['json'] }],
    });
    if (savePath) item.setSavePath(savePath);
    else item.cancel();
  });

  // 未保存修改的退出确认（与浏览器 beforeunload 二选一，避免重复弹窗）
  browser.on('close', (e) => {
    if (allowClose) return;
    e.preventDefault();
    browser.webContents
      .executeJavaScript('Boolean(window.__metroIsDirty)')
      .then(async (dirty) => {
        if (dirty) {
          const choice = confirmSaveDialog(browser, 'exit');
          if (choice === 'cancel') return;
          if (choice === 'save') {
            const ok = await browser.webContents
              .executeJavaScript('window.__metroEditorSave ? Promise.resolve(window.__metroEditorSave()) : Promise.resolve(true)')
              .catch(() => false);
            if (!ok) {
              dialog.showErrorBox('保存失败', '未能保存编辑器内容，请返回「线路编辑」手动保存后再退出。');
              return;
            }
          }
        }
        allowClose = true;
        browser.close();
      })
      .catch(() => {
        allowClose = true;
        browser.close();
      });
  });
  browser.on('closed', () => {
    win = null;
  });

  // 加载本地服务首页（失败弹错误框并退出应用）
  browser.loadURL(origin).catch((e) => {
    dialog.showErrorBox('加载失败', String(e));
    app.quit();
  });
  // 开发调试：设置 METRO_DEV=1 时自动打开 DevTools
  if (process.env.METRO_DEV) browser.webContents.openDevTools();
  return browser;
}

// ---------- 应用生命周期 ----------
// 单实例：重复双击 exe 时聚焦已有窗口，避免开多个服务与窗口
if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (win) {
      if (win.isMinimized()) win.restore();
      win.focus();
    }
  });

  // 应用就绪：移除菜单 → 准备用户目录 → 注册 IPC → 启动内嵌服务 → 打开窗口
  app.whenReady().then(async () => {
    Menu.setApplicationMenu(null);
    ensureDir(USER_MAPS());
    ensureDir(STORE_DIR());
    registerDesktopIpc();
    const cfg = resolvePaths();
    try {
      server = await startServer(cfg);
    } catch (e) {
      dialog.showErrorBox('服务启动失败', String(e));
      app.quit();
      return;
    }
    win = createWindow(server.port);
  });

  // 所有窗口关闭即退出应用（不保留托盘/后台服务）
  app.on('window-all-closed', () => {
    app.quit();
  });
  // 退出前放行关闭拦截并关闭内嵌 HTTP 服务
  app.on('before-quit', () => {
    allowClose = true;
    void server?.close();
  });
}
