// 地铁线路编辑器 —— 单一 Node.js TypeScript 服务（无 Rust）。
// 同时托管前端静态资源 + 提供 /api（地理编码、项目 CRUD、导入导出）。
// 既可作为独立 CLI 服务运行，也可由 Electron 主进程通过 startServer() 内嵌启动。
//
// 模块职责：
//   1) 托管 dist/ 下的前端单页（/、/editor.html、/map.html），未知路径回退 index.html；
//   2) 提供 /api/* 接口：健康检查、地理编码（search / reverse / nearby）、
//      MetroAndroid 地铁数据导入导出、项目 CRUD、内置/用户地图读写、
//      键值存储（替代 localStorage）、本地 OSM 底图状态与 bbox 分块查询。
// 运行环境：Node.js（tsx 直跑 ESM）或由 esbuild 打包进 Electron 主进程（CJS，
//           构建时以 define 注入 METRO_EMBEDDED=1 以禁用自动监听）。
// 调用方：npm run dev（scripts/dev.ts）、electron/main.ts 的 startServer()、独立 CLI。

import { createServer, IncomingMessage, ServerResponse } from 'node:http';
import { readFile, writeFile, mkdir, stat, readdir, unlink } from 'node:fs/promises';
import { statSync } from 'node:fs';
import path from 'node:path';

import { Geocoder } from './geocode';
import { importMetro, exportMetro, type MetroRaw } from '../shared/metro';
import * as projects from './projects';
import { readOsmBase, queryTiles, type OsmBaseStatus, type OsmDetail } from './osmbase';
import type { Project } from '../shared/types';

// ESM 直接运行时用 process.argv[1]；被 esbuild 打进 Electron CJS 主进程时直接用 __dirname
const SERVER_DIR = typeof __dirname === 'string' ? __dirname : path.dirname(path.resolve(process.argv[1] ?? 'src/server/index.ts'));
// 被打进 Electron CJS 主进程时 __dirname 即 resources/app，直接用它定位随包资源
const ROOT = process.env.METRO_EMBEDDED === '1' && typeof __dirname === 'string'
  ? __dirname
  : path.resolve(SERVER_DIR, '..', '..');

// ---------- 配置 ----------
/** 服务运行配置；未显式传入的字段由默认值、CLI 参数与环境变量补齐（见 parseArgs）。 */
interface Config {
  /** 监听端口；0 表示由系统分配空闲端口（Electron 内嵌时使用）。 */
  port: number;
  /** 地理编码索引 index.json 的路径。 */
  index: string;
  /** MetroAndroid 地铁 JSON 数据目录；null 表示未找到，导入功能不可用。 */
  metroDataDir: string | null;
  /** 前端构建产物目录（vite build 输出 dist/）。 */
  distDir: string;
  /** 项目 JSON 及 maps/、store/ 子目录所在的数据目录。 */
  projectsDir: string;
  /** OSM 原始数据目录（仅作路径配置展示）。 */
  osmDir: string;
  /** 本地底图分块数据目录（build-osmbase 的输出）。 */
  osmbaseDir: string;
}

/**
 * 解析最终生效的服务配置：默认值 → `overrides` → 命令行参数 → 环境变量。
 * 支持的命令行参数（均为 `--flag value` 形式）：
 *   --port <n>          监听端口
 *   --index <path>      地理编码索引路径
 *   --metro-data <dir>  MetroAndroid 地铁数据目录
 *   --dist <dir>        前端静态资源目录
 *   --projects <dir>    项目/地图/存储数据目录
 *   --osm <dir>         OSM 原始数据目录
 *   --osmbase <dir>     OSM 分块底图目录
 * 相关环境变量：GEO_INDEX、METRO_DATA_DIR、OSM_DIR、OSMBASE_DIR（后三者覆盖同名参数）。
 * @param overrides 以代码方式传入的覆盖字段（优先级低于 CLI 参数）
 * @returns 合并后的完整配置
 */
function parseArgs(overrides: Partial<Config> = {}): Config {
  const args = process.argv.slice(2);
  const cfg: Config = {
    port: 8787,
    index: process.env.GEO_INDEX ?? path.join(ROOT, 'data', 'geodata', 'index.json'),
    metroDataDir: defaultMetroDir(),
    distDir: path.join(ROOT, 'dist'),
    projectsDir: path.join(ROOT, 'data', 'projects'),
    osmDir: path.join(ROOT, 'osm'),
    osmbaseDir: path.join(ROOT, 'data', 'osmbase'),
    ...overrides,
  };
  // 逐个识别 `--flag value` 形式的命令行参数
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    const v = args[i + 1];
    if (a === '--port' && v) {
      cfg.port = Number(v) || cfg.port; // --port <n>：监听端口
      i++;
    } else if (a === '--index' && v) {
      cfg.index = v; // --index <path>：地理编码索引路径
      i++;
    } else if (a === '--metro-data' && v) {
      cfg.metroDataDir = v; // --metro-data <dir>：MetroAndroid 地铁数据目录
      i++;
    } else if (a === '--dist' && v) {
      cfg.distDir = v; // --dist <dir>：前端构建产物目录
      i++;
    } else if (a === '--projects' && v) {
      cfg.projectsDir = v; // --projects <dir>：项目/地图/存储数据目录
      i++;
    } else if (a === '--osm' && v) {
      cfg.osmDir = v; // --osm <dir>：OSM 原始数据目录
      i++;
    } else if (a === '--osmbase' && v) {
      cfg.osmbaseDir = v; // --osmbase <dir>：OSM 分块底图目录
      i++;
    }
  }
  // 环境变量具备最高优先级（便于部署/测试时注入）
  if (process.env.METRO_DATA_DIR) cfg.metroDataDir = process.env.METRO_DATA_DIR;
  if (process.env.OSM_DIR) cfg.osmDir = process.env.OSM_DIR;
  if (process.env.OSMBASE_DIR) cfg.osmbaseDir = process.env.OSMBASE_DIR;
  return cfg;
}

/**
 * 推断默认的 MetroAndroid 地铁数据目录：先尝试固定开发路径，再尝试本仓库同级的 MetroAndroid。
 * @returns 存在的第一个候选目录；均不存在时返回 null。
 */
function defaultMetroDir(): string | null {
  const cands = [
    'D:/Desktop/Workspace/MetroAndroid/app/src/main/assets/map',
    path.join(ROOT, '..', 'MetroAndroid', 'app', 'src', 'main', 'assets', 'map'),
  ];
  for (const c of cands) {
    if (existsSync(c)) return c;
  }
  return null;
}

/** 同步判断路径是否存在（文件或目录均可）。 */
function existsSync(p: string): boolean {
  try {
    statSync(p);
    return true;
  } catch {
    return false;
  }
}

// ---------- HTTP 工具 ----------
/**
 * 输出 JSON 响应（带 UTF-8 编码与宽松 CORS 头）。
 * @param res Node 响应对象
 * @param code HTTP 状态码
 * @param data 可被 JSON.stringify 的数据
 */
function sendJson(res: ServerResponse, code: number, data: unknown): void {
  const body = JSON.stringify(data);
  res.writeHead(code, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Access-Control-Allow-Origin': '*',
  });
  res.end(body);
}

/** 输出 `{ "error": msg }` 形式的 JSON 错误响应。 */
function sendError(res: ServerResponse, code: number, msg: string): void {
  sendJson(res, code, { error: msg });
}

/** 完整读取请求体并解码为 UTF-8 字符串（用于 JSON/text 请求）。 */
async function readBody(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(c as Buffer);
  return Buffer.concat(chunks).toString('utf-8');
}

/** 从请求 URL 中截取 `?` 之后的查询串并解析为 URLSearchParams（无查询串时为空）。 */
function parseQuery(url: string): URLSearchParams {
  const idx = url.indexOf('?');
  return new URLSearchParams(idx >= 0 ? url.slice(idx + 1) : '');
}

// ---------- 主逻辑 ----------

/** 已启动服务实例的句柄，供 Electron 主进程感知端口、配置与关闭服务。 */
export interface RunningServer {
  /** 实际监听端口（port=0 时为系统分配的端口）。 */
  port: number;
  /** 本次启动最终生效的配置。 */
  config: Config;
  /** 地理编码索引加载失败的错误信息；成功加载则为 null。 */
  geoError: string | null;
  /** 关闭 HTTP 服务并等待端口释放。 */
  close: () => Promise<void>;
}

/**
 * 启动服务并返回实际监听端口（port=0 时由系统分配）；供 Electron 主进程同进程内嵌调用。
 * 副作用：尝试加载地理编码索引（失败仅告警，不阻断启动）、在 127.0.0.1 上开始监听。
 * @param overrides 覆盖默认配置的字段（如 port / distDir / projectsDir / index）
 * @returns 运行中的服务句柄（含 port、config、geoError、close）
 */
export async function startServer(overrides: Partial<Config> = {}): Promise<RunningServer> {
  // 1) 合并配置并初始化地理编码器
  const cfg = parseArgs(overrides);
  const geocoder = new Geocoder();
  let geoErr: string | null = null;
  try {
    await geocoder.load(cfg.index);
  } catch (e) {
    geoErr = (e as Error).message;
    console.warn(`[geocode] 未加载索引（${geoErr}），地理编码功能不可用。运行 npm run build:index 生成。`);
  }

  // 2) 创建 HTTP 服务：CORS 预检 → /api/* 接口 → 静态资源
  const server = createServer(async (req, res) => {
    const url = (req.url ?? '/').split('?')[0];
    const method = req.method ?? 'GET';
    const q = parseQuery(req.url ?? '');

    // CORS 预检：所有 /api 与静态资源均允许跨域（默认端口下前端 dev server 5173 会带代理，此处兜底）
    if (method === 'OPTIONS') {
      res.writeHead(204, {
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Allow-Methods': 'GET,POST,PUT,DELETE,OPTIONS',
        'Access-Control-Allow-Headers': 'Content-Type',
      });
      res.end();
      return;
    }

    try {
      // /api/ 前缀交给接口分发器，其余走静态资源托管
      if (url.startsWith('/api/')) {
        await handleApi(req, res, url, q, cfg, geocoder, geoErr);
        return;
      }
      await serveStatic(res, url, cfg.distDir);
    } catch (e) {
      // 兜底异常统一转为 500 JSON，避免连接悬挂
      sendError(res, 500, (e as Error).message);
    }
  });

  // 3) 在 127.0.0.1 上监听；port=0 时由操作系统分配端口，返回实际端口
  const port = await new Promise<number>((resolve, reject) => {
    server.once('error', reject);
    server.listen(cfg.port, '127.0.0.1', () => {
      const addr = server.address();
      resolve(typeof addr === 'object' && addr ? addr.port : cfg.port);
    });
  });
  console.log(`地铁线路编辑器已启动: http://127.0.0.1:${port}`);
  if (geoErr) console.log(`  ⚠ 地理编码不可用：${geoErr}`);
  if (!cfg.metroDataDir) console.log('  ⚠ 未检测到 MetroAndroid 地铁数据目录（METRO_DATA_DIR）');
  return {
    port,
    config: cfg,
    geoError: geoErr,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

/** CLI 独立运行入口：按当前进程参数启动服务并保持监听。 */
async function main(): Promise<void> {
  await startServer();
}

/**
 * 分发所有 `/api/*` 请求：按 URL 与 HTTP 方法匹配路由，统一输出 JSON。
 * @param req Node 请求对象（用于读取方法、查询串、请求体）
 * @param res Node 响应对象
 * @param url 已去除查询串的路径部分
 * @param q 解析后的查询参数
 * @param cfg 服务配置（提供各数据目录）
 * @param geocoder 地理编码器实例
 * @param geoErr 地理编码索引加载失败信息（未加载时为非空）
 */
async function handleApi(
  req: IncomingMessage,
  res: ServerResponse,
  url: string,
  q: URLSearchParams,
  cfg: Config,
  geocoder: Geocoder,
  geoErr: string | null,
): Promise<void> {
  const method = req.method ?? 'GET';

  // ---- Metro View 桌面版浏览器开发模式兜底（Electron 下由 IPC 提供） ----
  // 浏览器开发模式没有 preload/IPC，这里用 HTTP 接口等价实现地图列表/读写与键值存储。
  const builtinMaps = path.join(ROOT, 'resources', 'maps');
  const userMaps = path.join(cfg.projectsDir, 'maps');
  const storeDir = path.join(cfg.projectsDir, 'store');
  /** 文件名消毒：仅保留 basename 并替换 Windows 非法字符，防止路径穿越。 */
  const safeName = (name: unknown) => path.basename(String(name || '')).replace(/[\\/:*?"<>|]/g, '_');
  /** 读取 JSON 请求体（空体按 `{}` 处理）。 */
  const readJsonBody = async (): Promise<any> => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    return JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
  };
  // GET /api/maps → [{ name, origin: 'builtin'|'user', size }]，同名去重且按名称排序
  if (url === '/api/maps' && method === 'GET') {
    const result: { name: string; origin: 'builtin' | 'user'; size: number }[] = [];
    for (const [dir, origin] of [[builtinMaps, 'builtin'], [userMaps, 'user']] as const) {
      try {
        for (const f of await readdir(dir)) {
          if (!f.endsWith('.json')) continue;
          result.push({ name: f, origin, size: (await stat(path.join(dir, f))).size });
        }
      } catch { /* ignore */ }
    }
    const seen = new Set<string>();
    return sendJson(res, 200, result.sort((a, b) => a.name.localeCompare(b.name, 'zh-CN'))
      .filter(m => !seen.has(m.name) && seen.add(m.name)));
  }
  // GET /api/maps/read?name=xxx → 地图 JSON 原文（先查用户地图，再回退内置地图）
  if (url === '/api/maps/read' && method === 'GET') {
    const name = safeName(q.get('name'));
    for (const dir of [userMaps, builtinMaps]) {
      try { return sendJson(res, 200, await readFile(path.join(dir, name), 'utf8')); } catch { /* next */ }
    }
    return sendError(res, 404, '地图不存在：' + name);
  }
  // POST /api/maps/import  body: { name: string, text: string } → 写入用户地图目录（仅允许 .json），返回 true
  if (url === '/api/maps/import' && method === 'POST') {
    const body = await readJsonBody();
    const name = safeName(body.name);
    if (!name.endsWith('.json')) return sendError(res, 400, '文件名必须以 .json 结尾');
    await mkdir(userMaps, { recursive: true });
    await writeFile(path.join(userMaps, name), String(body.text || ''), 'utf8');
    return sendJson(res, 200, true);
  }
  // DELETE /api/maps/delete?name=xxx → 仅删除用户地图，返回 true（成功）/ false（不存在或失败）
  if (url === '/api/maps/delete' && method === 'DELETE') {
    const name = safeName(q.get('name'));
    try { await unlink(path.join(userMaps, name)); return sendJson(res, 200, true); }
    catch { return sendJson(res, 200, false); }
  }
  // GET /api/store?key=xxx → 读取键值存储 JSON，不存在或损坏返回 null
  if (url === '/api/store' && method === 'GET') {
    const key = safeName(q.get('key'));
    try { return sendJson(res, 200, JSON.parse(await readFile(path.join(storeDir, key + '.json'), 'utf8'))); }
    catch { return sendJson(res, 200, null); }
  }
  // POST /api/store  body: { key: string, value: any } → 保存到 store/<key>.json，返回 true
  if (url === '/api/store' && method === 'POST') {
    const body = await readJsonBody();
    await mkdir(storeDir, { recursive: true });
    await writeFile(path.join(storeDir, safeName(body.key) + '.json'), JSON.stringify(body.value, null, 1), 'utf8');
    return sendJson(res, 200, true);
  }
  // GET /api/app/version → 字符串版本号
  if (url === '/api/app/version') return sendJson(res, 200, '1.0.0');

  // GET /api/health → { status, geocoder_loaded, geocoder_count, geo_error, metro_data_dir }
  if (url === '/api/health') {
    sendJson(res, 200, {
      status: 'ok',
      geocoder_loaded: geocoder.loaded,
      geocoder_count: geocoder.count,
      geo_error: geoErr,
      metro_data_dir: cfg.metroDataDir,
    });
    return;
  }

  // GET /api/search?q=&lat=&lon=&radius=&limit= → { query, hits: SearchHit[] }
  // 索引未加载返回 503；lat/lon/radius 同时提供时按半径过滤；limit 默认 10。
  if (url === '/api/search') {
    if (!geocoder.loaded) return sendError(res, 503, geoErr ?? '索引未加载');
    const qs = q.get('q') ?? '';
    const lat = q.get('lat') ? Number(q.get('lat')) : undefined;
    const lon = q.get('lon') ? Number(q.get('lon')) : undefined;
    const radius = q.get('radius') ? Number(q.get('radius')) : undefined;
    const limit = q.get('limit') ? Number(q.get('limit')) : 10;
    const hits = geocoder.search(qs, { lat, lon, radius, limit });
    return sendJson(res, 200, { query: qs, hits });
  }

  // GET /api/reverse?lat=&lon= → { lat, lon, nearest_place, nearest_poi, summary }
  if (url === '/api/reverse') {
    if (!geocoder.loaded) return sendError(res, 503, geoErr ?? '索引未加载');
    const lat = Number(q.get('lat'));
    const lon = Number(q.get('lon'));
    return sendJson(res, 200, geocoder.reverse(lat, lon));
  }

  // GET /api/nearby?lat=&lon=&q=&radius=&limit=&kind= → { query, center, radius_m, count, items }
  // 中心点可用 lat/lon 直接给出，或用 q 先做一次正向检索；radius 默认 1000m，limit 默认 20（上限 200）；
  // kind 取 all / place / poi（可用中文“居民地”）。
  if (url === '/api/nearby') {
    if (!geocoder.loaded) return sendError(res, 503, geoErr ?? '索引未加载');
    const radius = Math.max(1, Number(q.get('radius') ?? 1000));
    const limit = Math.min(200, Math.max(1, Number(q.get('limit') ?? 20)));
    const kindParam = q.get('kind') ?? 'all';
    const kinds = {
      place: kindParam === 'all' || kindParam.includes('place') || kindParam.includes('居民地'),
      poi: kindParam === 'all' || kindParam.includes('poi'),
    };
    let lat = q.get('lat') ? Number(q.get('lat')) : undefined;
    let lon = q.get('lon') ? Number(q.get('lon')) : undefined;
    let centerName = q.get('q') ?? '';
    if ((lat == null || lon == null) && centerName) {
      const hit = geocoder.search(centerName, { limit: 1 })[0];
      if (hit) {
        lat = hit.lat;
        lon = hit.lon;
        centerName = hit.name;
      } else {
        return sendError(res, 404, `未找到「${centerName}」`);
      }
    }
    if (lat == null || lon == null) return sendError(res, 400, '缺少中心点（lat/lon 或 q）');
    const items = geocoder.nearby(lat, lon, radius, limit, kinds);
    return sendJson(res, 200, { query: centerName, center: { name: centerName, lat, lon }, radius_m: radius, count: items.length, items });
  }

  // GET /api/cities → { count, cities: [{ file, city }] }
  // 扫描 metroDataDir 下的 .json，去掉扩展名与“地铁/轨道”后缀作为城市名，按中文排序。
  if (url === '/api/cities') {
    const cities: { file: string; city: string }[] = [];
    if (cfg.metroDataDir) {
      try {
        const files = await readdir(cfg.metroDataDir);
        for (const f of files) {
          if (!f.endsWith('.json')) continue;
          const city = f.replace(/\.json$/, '').replace(/地铁$/, '').replace(/轨道$/, '');
          cities.push({ file: f, city });
        }
        cities.sort((a, b) => a.city.localeCompare(b.city, 'zh'));
      } catch {
        /* ignore */
      }
    }
    return sendJson(res, 200, { count: cities.length, cities });
  }

  // GET /api/import?file=北京地铁.json → { project, stats: { stations, lines, transfers } }
  // 从 MetroAndroid 原始数据目录读取并转换为编辑器项目结构。
  if (url === '/api/import') {
    if (!cfg.metroDataDir) return sendError(res, 400, '未配置地铁数据目录');
    const file = q.get('file') ?? '';
    if (!file) return sendError(res, 400, '缺少 file 参数');
    const p = path.join(cfg.metroDataDir, file);
    const text = await readFile(p, 'utf-8');
    const raw = JSON.parse(text) as MetroRaw;
    const project = importMetro(raw);
    return sendJson(res, 200, {
      project,
      stats: { stations: project.stations.length, lines: project.lines.length, transfers: project.transfers?.length ?? 0 },
    });
  }

  // POST /api/export（请求体为 Project JSON）→ 转换后的 MetroAndroid 原始结构
  if (url === '/api/export') {
    const body = await readBody(req);
    const project = JSON.parse(body) as Project;
    return sendJson(res, 200, exportMetro(project));
  }

  // 项目 CRUD
  // GET /api/projects → { projects: ProjectMeta[] }；POST /api/projects（请求体为 Project）→ { id }
  if (url === '/api/projects') {
    if (method === 'GET') {
      return sendJson(res, 200, { projects: await projects.listProjects(cfg.projectsDir) });
    }
    if (method === 'POST') {
      const body = await readBody(req);
      const project = JSON.parse(body) as Project;
      const id = await projects.saveProject(cfg.projectsDir, project.id || null, project);
      return sendJson(res, 200, { id });
    }
    return sendError(res, 405, 'Method Not Allowed');
  }

  // GET /api/osmbase → 本地底图状态（是否可用、分块数、meta）
  // 本地底图状态
  if (url === '/api/osmbase') {
    return sendJson(res, 200, await readOsmBase(cfg.osmbaseDir));
  }

  // 本地底图 bbox 查询：/api/osmbase/tiles?bbox=minLon,minLat,maxLon,maxLat
  // GET /api/osmbase/tiles?bbox=minLon,minLat,maxLon,maxLat&maxTiles=&detail=
  //   → TileQueryResult { type: 'FeatureCollection', features, truncated, tilesLoaded }
  //   maxTiles 默认 400（1~1000）；detail 取 low/mid/high，缺省为 high。
  if (url === '/api/osmbase/tiles') {
    const bbox = q.get('bbox') ?? '';
    const parts = bbox.split(',').map((s) => Number(s));
    if (parts.length !== 4 || parts.some((n) => !Number.isFinite(n))) {
      return sendError(res, 400, 'bbox 参数应为 minLon,minLat,maxLon,maxLat');
    }
    const [minLon, minLat, maxLon, maxLat] = parts;
    if (minLon >= maxLon || minLat >= maxLat) return sendError(res, 400, 'bbox 无效');
    const maxTiles = Math.min(1000, Math.max(1, Number(q.get('maxTiles') ?? 400)));
    const detailRaw = q.get('detail');
    const detail: OsmDetail = detailRaw === 'low' || detailRaw === 'mid' ? detailRaw : 'high';
    return sendJson(res, 200, await queryTiles(cfg.osmbaseDir, minLon, minLat, maxLon, maxLat, maxTiles, detail));
  }

  // /api/projects/:id —— GET 读取项目（404 若不存在）；DELETE 删除并返回 { deleted }
  const m = url.match(/^\/api\/projects\/([^/]+)$/);
  if (m) {
    const id = decodeURIComponent(m[1]);
    if (method === 'GET') {
      try {
        return sendJson(res, 200, await projects.loadProject(cfg.projectsDir, id));
      } catch {
        return sendError(res, 404, `项目 ${id} 不存在`);
      }
    }
    if (method === 'DELETE') {
      return sendJson(res, 200, { deleted: await projects.deleteProject(cfg.projectsDir, id) });
    }
    return sendError(res, 405, 'Method Not Allowed');
  }

  sendError(res, 404, 'Not Found');
}

// ---------- 静态资源托管 ----------
/** 扩展名 → Content-Type 映射（未命中按 application/octet-stream 处理）。 */
const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
};

/**
 * 托管 distDir 下的静态文件；目录请求补 index.html，未命中则按 SPA 规则回退 index.html。
 * @param res Node 响应对象
 * @param url 已去除查询串的请求路径（'/' 视为 '/index.html'）
 * @param distDir 前端构建产物目录
 */
async function serveStatic(res: ServerResponse, url: string, distDir: string): Promise<void> {
  let rel = url === '/' ? '/index.html' : url;
  // 防止路径穿越：去除开头的 ../ 或 ..\ 片段
  const safe = path.normalize(rel).replace(/^(\.\.[/\\])+/, '');
  let filePath = path.join(distDir, safe);
  try {
    let st = await stat(filePath);
    // 目录请求回退到该目录下的 index.html
    if (st.isDirectory()) {
      filePath = path.join(filePath, 'index.html');
      st = await stat(filePath);
    }
    const data = await readFile(filePath);
    const ext = path.extname(filePath).toLowerCase();
    res.writeHead(200, { 'Content-Type': MIME[ext] ?? 'application/octet-stream' });
    res.end(data);
  } catch {
    // SPA 回退到 index.html
    try {
      const idx = await readFile(path.join(distDir, 'index.html'));
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(idx);
    } catch {
      sendError(res, 404, '前端未构建，请先运行 npm run build');
    }
  }
}

// Electron 内嵌打包时由构建脚本把 METRO_EMBEDDED 定义为 "1"，避免自动启动 CLI 监听
if (process.env.METRO_EMBEDDED !== '1') {
  main().catch((e) => {
    console.error(e);
    process.exit(1);
  });
}
