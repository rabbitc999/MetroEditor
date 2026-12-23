/**
 * 浏览器开发模式下的 window.desktop 兜底实现：Electron 中由 preload 提供 IPC 版本。
 *
 * 职责：当 window.desktop 不存在（纯浏览器打开 Metro View）时，用一组 `/api/*` HTTP 接口
 * 模拟桌面桥的存储与地图管理能力，使页面代码无需区分运行环境。
 * 导出：installDesktopBridge() —— 仅在缺失时定义 window.desktop，不覆盖 Electron preload 注入的实现。
 * 依赖：./types 中的 DesktopBridge / MapMeta 契约；服务端接口由内置 HTTP 服务提供。
 * 约定：
 * - listMaps / readMap / importMap / deleteMap / saveMap 对应地图库读写；
 * - readStore / writeStore 对应键值存储（设置、收藏、历史等）；
 * - confirmSave / confirm 退化为 window.confirm，importMap 退化为 window.prompt 输入文件名与 JSON。
 */

import type { DesktopBridge, MapMeta } from './types';

// ---------- HTTP 辅助 ----------

/**
 * 发送 fetch 请求并解析 JSON 响应；HTTP 状态非 2xx 时抛出带状态码的错误。
 * @param url 请求地址
 * @param init 可选 fetch 配置（方法、请求头、请求体）
 * @returns 解析后的 JSON 数据
 */
async function json<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, init);
  if (!res.ok) throw new Error(`请求失败 ${res.status}: ${url}`);
  return res.json() as Promise<T>;
}

// ---------- 浏览器开发模式 HTTP 桥 ----------

const httpBridge: DesktopBridge = {
  listMaps: () => json<MapMeta[]>('/api/maps'),
  readMap: (name) => json<string | null>(`/api/maps/read?name=${encodeURIComponent(name)}`),
// 浏览器无原生文件选择框，改为两次 prompt 分别收集文件名与 JSON 文本。
  importMap: async () => {
    const name = window.prompt('输入地图文件名（.json）');
    if (!name) return null;
    const text = window.prompt('粘贴地图 JSON 内容');
    if (!text) return null;
    await json<boolean>('/api/maps/import', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name, text }),
    });
    return name.endsWith('.json') ? name : name + '.json';
  },
  deleteMap: (name) => json<boolean>(`/api/maps/delete?name=${encodeURIComponent(name)}`, { method: 'DELETE' }),
  saveMap: async (name, text) => {
    await json<boolean>('/api/maps/import', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name, text }),
    });
    return name;
  },
  readStore: <T>(key: string) => json<T>(`/api/store?key=${encodeURIComponent(key)}`),
  writeStore: (key, value) => json<boolean>('/api/store', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ key, value }),
  }),
  appVersion: async () => '1.0.0',
  openExternal: async (url) => { window.open(url, '_blank'); return true; },
  // 浏览器兜底只有“保存离开 / 取消”两种结果，不提供丢弃分支。
  confirmSave: async (action) => {
    const ok = window.confirm(action === 'exit'
      ? '线路编辑有未保存的修改，是否保存后退出？'
      : '线路编辑有未保存的修改，是否保存后离开？');
    return ok ? 'save' : 'cancel';
  },
  confirm: async (message, title) => window.confirm(message),
};

// ---------- 导出 ----------

/**
 * 安装桌面桥：仅在 window.desktop 尚未定义时写入浏览器 HTTP 兜底实现。
 * Electron 环境已由 preload 注入真实 IPC 桥，此处不会覆盖。
 */
export function installDesktopBridge(): void {
  if (!window.desktop) {
    Object.defineProperty(window, 'desktop', { value: httpBridge, configurable: true });
  }
}
