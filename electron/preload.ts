// Electron 预加载脚本：通过 contextBridge 暴露受控的桌面能力给 Metro View 渲染进程。
//
// 运行环境：Electron 渲染进程加载前执行（contextIsolation=true、nodeIntegration=false）。
// 打包入口：scripts/build-electron.ts 用 esbuild 打成 dist-electron/preload.cjs。
// 约定：只暴露 electron/ipcRenderer 的最小封装，渲染进程通过 `window.desktop`（DesktopBridge）
//       调用 electron/main.ts 中 registerDesktopIpc() 注册的 IPC 通道；所有方法均返回 ipcRenderer.invoke 的 Promise。

import { contextBridge, ipcRenderer } from 'electron';
import type { DesktopBridge } from '../src/desktop/types';

// ---------- 桥接对象 ----------
/** 暴露给 window.desktop 的桌面桥接对象（与 DesktopBridge 接口保持一致）。 */
const desktop: DesktopBridge = {
  // maps:list() → MapMeta[]：列出内置与用户地图
  listMaps: () => ipcRenderer.invoke('maps:list'),
  // maps:read(name) → string | null：读取地图 JSON 原文
  readMap: (name) => ipcRenderer.invoke('maps:read', name),
  // maps:import() → string | null：弹系统文件选择框导入地图，返回新文件名（取消为 null）
  importMap: () => ipcRenderer.invoke('maps:import'),
  // maps:delete(name) → boolean：删除用户地图
  deleteMap: (name) => ipcRenderer.invoke('maps:delete', name),
  // maps:save(name, text) → string：保存地图 JSON 并返回最终文件名
  saveMap: (name, text) => ipcRenderer.invoke('maps:save', name, text),
  // store:read(key) → unknown | null：读取本地键值存储
  readStore: (key) => ipcRenderer.invoke('store:read', key),
  // store:write(key, value) → boolean：写入本地键值存储
  writeStore: (key, value) => ipcRenderer.invoke('store:write', key, value),
  // app:version() → string：应用版本号
  appVersion: () => ipcRenderer.invoke('app:version'),
  // app:openExternal(url) → boolean：用系统浏览器打开 http/https 外链
  openExternal: (url) => ipcRenderer.invoke('app:openExternal', url),
  // dialog:confirmSave(action: 'leave'|'exit') → 'save'|'discard'|'cancel'：未保存修改三选一确认
  confirmSave: (action) => ipcRenderer.invoke('dialog:confirmSave', action),
  // dialog:confirm(message, title?) → boolean：通用「确定/取消」确认框
  confirm: (message, title) => ipcRenderer.invoke('dialog:confirm', message, title),
};

// 以 `window.desktop` 名义挂载到渲染进程全局对象
contextBridge.exposeInMainWorld('desktop', desktop);
