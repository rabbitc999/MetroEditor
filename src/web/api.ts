/**
 * 后端 API 封装（浏览器端唯一的网络出口）。
 *
 * 与后端 `src/server/index.ts` 的 REST 路由一一对应：
 *   - 地名搜索 / 逆地理 / 周边检索（geo-locator 索引）：search、reverse、nearby、cities
 *   - 项目持久化（本地 JSON 存储）：listProjects、getProject、saveProject、deleteProject
 *   - MetroAndroid 数据互操作：import（按文件名导入）、export（生成 MetroAndroid JSON）
 *
 * 约定：
 *   - 所有请求都经 `json<T>()` 发送，非 2xx 时优先取响应体里的 `{ error }` 文案抛出 Error；
 *   - 调用方（ui.ts / map.ts）统一用 try/catch 捕获后通过 showToast 提示，不在此处处理 UI；
 *   - 路径参数与查询参数一律 encodeURIComponent / URLSearchParams，避免中文站名、文件名出错。
 */

import type {
  CityEntry,
  Project,
  ProjectMeta,
  ReverseResult,
  SearchResult,
  NearbyResult,
} from '../shared/types';

// ---------- 底层请求 ----------

/**
 * 通用 JSON 请求：发送 fetch，检查状态码，解析并返回响应体。
 * 失败时抛出 `Error`，消息优先使用后端返回的 `error` 字段，其次 statusText / HTTP 状态码。
 */
async function json<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, init);
  if (!res.ok) {
    let msg = res.statusText;
    try {
      const body = await res.json();
      if (body?.error) msg = body.error;
    } catch {
      /* ignore */
    }
    throw new Error(msg || `HTTP ${res.status}`);
  }
  return (await res.json()) as T;
}

// ---------- 接口集合 ----------

/**
 * 后端接口表：全部为薄封装，返回 Promise；具体字段见 `src/shared/types.ts` 与后端路由。
 * 注意：调用处不要在请求进行中直接改 store，需先 await 结果再写入。
 */
export const api = {
  /** 健康检查：确认后端服务可用。 */
  health: () => json<Record<string, unknown>>('/api/health'),

  /**
   * 地名 / 站点搜索。
   * @param q 关键词
   * @param near 可选中心点（编辑器传入当前地图中心），用于结果按距离加权
   * @param radius 附近搜索半径（米），仅在传 near 时生效
   * @param limit 返回条数上限
   */
  search: (q: string, near?: { lat: number; lon: number }, radius = 5000, limit = 10) => {
    const p = new URLSearchParams({ q, limit: String(limit) });
    if (near) {
      p.set('lat', String(near.lat));
      p.set('lon', String(near.lon));
      p.set('radius', String(radius));
    }
    return json<SearchResult>(`/api/search?${p}`);
  },

  /** 逆地理编码：按坐标取最近 POI / 居民地，建站后自动识别站名用。 */
  reverse: (lat: number, lon: number) =>
    json<ReverseResult>(`/api/reverse?lat=${lat}&lon=${lon}`),

  /** 周边检索：可按关键词 + 中心点 + 半径 + 条数组合查询。 */
  nearby: (opts: { q?: string; lat?: number; lon?: number; radius?: number; limit?: number }) => {
    const p = new URLSearchParams();
    if (opts.q) p.set('q', opts.q);
    if (opts.lat != null) p.set('lat', String(opts.lat));
    if (opts.lon != null) p.set('lon', String(opts.lon));
    if (opts.radius) p.set('radius', String(opts.radius));
    if (opts.limit) p.set('limit', String(opts.limit));
    return json<NearbyResult>(`/api/nearby?${p}`);
  },

  /** 可用城市索引列表（底图 / 检索覆盖的城市）。 */
  cities: () => json<{ count: number; cities: CityEntry[] }>('/api/cities'),

  /** 按文件名导入 MetroAndroid 数据，返回标准化后的项目与统计。 */
  import: (file: string) =>
    json<{ project: Project; stats: { stations: number; lines: number; transfers: number } }>(
      `/api/import?file=${encodeURIComponent(file)}`,
    ),

  /** 列出已保存项目的元信息（不含完整站点 / 线路数据）。 */
  listProjects: () => json<{ projects: ProjectMeta[] }>('/api/projects'),

  /** 读取单个项目完整数据。 */
  getProject: (id: string) => json<Project>(`/api/projects/${encodeURIComponent(id)}`),

  /** 保存（新建或覆盖）项目，返回后端分配的 id。 */
  saveProject: (project: Project) =>
    json<{ id: string }>('/api/projects', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(project),
    }),

  /** 删除已保存项目。 */
  deleteProject: (id: string) =>
    json<{ deleted: boolean }>(`/api/projects/${encodeURIComponent(id)}`, { method: 'DELETE' }),

  /** 导出为 MetroAndroid 可读的 JSON（返回值由前端下载为文件）。 */
  export: (project: Project) =>
    json<unknown>('/api/export', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(project),
    }),
};
