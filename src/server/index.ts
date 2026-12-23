// 地铁线路编辑器 —— 单一 Node.js TypeScript 服务（无 Rust）。
// 同时托管前端静态资源 + 提供 /api（地理编码、项目 CRUD、导入导出）。

import { createServer, IncomingMessage, ServerResponse } from 'node:http';
import { readFile, stat, readdir } from 'node:fs/promises';
import { statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { Geocoder } from './geocode';
import { importMetro, exportMetro, type MetroRaw } from '../shared/metro';
import * as projects from './projects';
import { readOsmBase, queryTiles, type OsmBaseStatus, type OsmDetail } from './osmbase';
import type { Project } from '../shared/types';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..', '..');

// ---------- 配置 ----------
interface Config {
  port: number;
  index: string;
  metroDataDir: string | null;
  distDir: string;
  projectsDir: string;
  osmDir: string;
  osmbaseDir: string;
}

function parseArgs(): Config {
  const args = process.argv.slice(2);
  const cfg: Config = {
    port: 8787,
    index: process.env.GEO_INDEX ?? path.join(ROOT, 'data', 'geodata', 'index.json'),
    metroDataDir: defaultMetroDir(),
    distDir: path.join(ROOT, 'dist'),
    projectsDir: path.join(ROOT, 'data', 'projects'),
    osmDir: path.join(ROOT, 'osm'),
    osmbaseDir: path.join(ROOT, 'data', 'osmbase'),
  };
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    const v = args[i + 1];
    if (a === '--port' && v) {
      cfg.port = Number(v) || cfg.port;
      i++;
    } else if (a === '--index' && v) {
      cfg.index = v;
      i++;
    } else if (a === '--metro-data' && v) {
      cfg.metroDataDir = v;
      i++;
    } else if (a === '--dist' && v) {
      cfg.distDir = v;
      i++;
    } else if (a === '--projects' && v) {
      cfg.projectsDir = v;
      i++;
    } else if (a === '--osm' && v) {
      cfg.osmDir = v;
      i++;
    } else if (a === '--osmbase' && v) {
      cfg.osmbaseDir = v;
      i++;
    }
  }
  if (process.env.METRO_DATA_DIR) cfg.metroDataDir = process.env.METRO_DATA_DIR;
  if (process.env.OSM_DIR) cfg.osmDir = process.env.OSM_DIR;
  if (process.env.OSMBASE_DIR) cfg.osmbaseDir = process.env.OSMBASE_DIR;
  return cfg;
}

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

function existsSync(p: string): boolean {
  try {
    statSync(p);
    return true;
  } catch {
    return false;
  }
}

// ---------- 工具 ----------
function sendJson(res: ServerResponse, code: number, data: unknown): void {
  const body = JSON.stringify(data);
  res.writeHead(code, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Access-Control-Allow-Origin': '*',
  });
  res.end(body);
}

function sendError(res: ServerResponse, code: number, msg: string): void {
  sendJson(res, code, { error: msg });
}

async function readBody(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(c as Buffer);
  return Buffer.concat(chunks).toString('utf-8');
}

function parseQuery(url: string): URLSearchParams {
  const idx = url.indexOf('?');
  return new URLSearchParams(idx >= 0 ? url.slice(idx + 1) : '');
}

// ---------- 主逻辑 ----------
async function main(): Promise<void> {
  const cfg = parseArgs();
  const geocoder = new Geocoder();
  let geoErr: string | null = null;
  try {
    await geocoder.load(cfg.index);
  } catch (e) {
    geoErr = (e as Error).message;
    console.warn(`[geocode] 未加载索引（${geoErr}），地理编码功能不可用。运行 npm run build:index 生成。`);
  }

  const server = createServer(async (req, res) => {
    const url = (req.url ?? '/').split('?')[0];
    const method = req.method ?? 'GET';
    const q = parseQuery(req.url ?? '');

    // CORS 预检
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
      if (url.startsWith('/api/')) {
        await handleApi(req, res, url, q, cfg, geocoder, geoErr);
        return;
      }
      await serveStatic(res, url, cfg.distDir);
    } catch (e) {
      sendError(res, 500, (e as Error).message);
    }
  });

  server.listen(cfg.port, '127.0.0.1', () => {
    console.log(`地铁线路编辑器已启动: http://127.0.0.1:${cfg.port}`);
    if (geoErr) console.log(`  ⚠ 地理编码不可用：${geoErr}`);
    if (!cfg.metroDataDir) console.log('  ⚠ 未检测到 MetroAndroid 地铁数据目录（METRO_DATA_DIR）');
  });
}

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

  if (url === '/api/reverse') {
    if (!geocoder.loaded) return sendError(res, 503, geoErr ?? '索引未加载');
    const lat = Number(q.get('lat'));
    const lon = Number(q.get('lon'));
    return sendJson(res, 200, geocoder.reverse(lat, lon));
  }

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

  if (url === '/api/export') {
    const body = await readBody(req);
    const project = JSON.parse(body) as Project;
    return sendJson(res, 200, exportMetro(project));
  }

  // 项目 CRUD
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

  // 本地底图状态
  if (url === '/api/osmbase') {
    return sendJson(res, 200, await readOsmBase(cfg.osmbaseDir));
  }

  // 本地底图 bbox 查询：/api/osmbase/tiles?bbox=minLon,minLat,maxLon,maxLat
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

async function serveStatic(res: ServerResponse, url: string, distDir: string): Promise<void> {
  let rel = url === '/' ? '/index.html' : url;
  // 防止路径穿越
  const safe = path.normalize(rel).replace(/^(\.\.[/\\])+/, '');
  let filePath = path.join(distDir, safe);
  try {
    let st = await stat(filePath);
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

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
