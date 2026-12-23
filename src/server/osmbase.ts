// 本地底图数据访问：检测 OSM 文件与已生成的分块数据，按 bbox 查询合并 GeoJSON。
// 支持按显示层级（detail）过滤道路等级并抽稀几何，同时缓存已解析的分块。

import { readFile, readdir, stat } from 'node:fs/promises';
import path from 'node:path';

const GRID = 0.1; // 与 build-osmbase 一致

export interface OsmMeta {
  grid: number;
  tiles: number;
  ways: number;
}

export interface OsmBaseStatus {
  available: boolean;
  osmFile: string | null;
  osmbaseDir: string;
  meta: OsmMeta | null;
  tileCount: number;
}

/** 显示层级：low 只留主干道（motorway/trunk/primary）+ 轨道/水系并抽稀；mid 加 secondary；high 全量。 */
export type OsmDetail = 'low' | 'mid' | 'high';

const DETAIL_RANK: Record<OsmDetail, number> = { low: 1, mid: 2, high: 4 };
const DETAIL_TOL: Record<OsmDetail, number> = { low: 0.0018, mid: 0.0008, high: 0 };

interface OsmFeature {
  type?: string;
  properties?: { kind?: string; cls?: string };
  geometry?: { type?: string; coordinates?: [number, number][] };
}

/** 在给定目录下查找第一个 .osm.pbf / .pbf / .osm 文件。 */
export async function findOsmFile(dir: string): Promise<string | null> {
  try {
    const files = await readdir(dir);
    const sorted = files.sort();
    for (const f of sorted) {
      if (/\.(osm\.pbf|pbf|osm)$/i.test(f)) {
        const p = path.join(dir, f);
        const st = await stat(p);
        if (st.isFile() && st.size > 0) return p;
      }
    }
  } catch {
    /* ignore */
  }
  return null;
}

/** 读取分块目录状态。 */
export async function readOsmBase(dir: string): Promise<OsmBaseStatus> {
  let meta: OsmMeta | null = null;
  let tileCount = 0;
  try {
    const metaText = await readFile(path.join(dir, 'meta.json'), 'utf-8');
    meta = JSON.parse(metaText) as OsmMeta;
  } catch {
    /* no meta */
  }
  if (meta) {
    try {
      const files = await readdir(dir);
      tileCount = files.filter((f) => /^\d+_-?\d+\.json$/.test(f) || /^-?\d+_-?\d+\.json$/.test(f)).length;
    } catch {
      /* ignore */
    }
  }
  return {
    available: meta != null && tileCount > 0,
    osmFile: null,
    osmbaseDir: dir,
    meta,
    tileCount,
  };
}

function gridKey(gx: number, gy: number): string {
  return `${gx}_${gy}`;
}

export interface TileQueryResult {
  type: 'FeatureCollection';
  features: unknown[];
  truncated: boolean;
  tilesLoaded: number;
}

/** 道路等级序：0 motorway/trunk，1 primary，2 secondary，3 tertiary，4 其它。 */
function roadRank(cls: string): number {
  if (cls.startsWith('motorway') || cls.startsWith('trunk')) return 0;
  if (cls.startsWith('primary')) return 1;
  if (cls.startsWith('secondary')) return 2;
  if (cls.startsWith('tertiary')) return 3;
  return 4;
}

/** Douglas–Peucker 抽稀经纬度折线。 */
function simplifyCoords(pts: [number, number][], tol: number): [number, number][] {
  if (pts.length <= 2 || tol <= 0) return pts;
  const keep = new Uint8Array(pts.length);
  keep[0] = 1;
  keep[pts.length - 1] = 1;
  const tol2 = tol * tol;
  const stack: [number, number][] = [[0, pts.length - 1]];
  while (stack.length) {
    const [i0, i1] = stack.pop()!;
    if (i1 - i0 < 2) continue;
    const ax = pts[i0][0];
    const ay = pts[i0][1];
    const dx = pts[i1][0] - ax;
    const dy = pts[i1][1] - ay;
    const len2 = dx * dx + dy * dy;
    let best = -1;
    let bd = tol2;
    for (let k = i0 + 1; k < i1; k++) {
      const px = pts[k][0] - ax;
      const py = pts[k][1] - ay;
      let d2: number;
      if (len2 === 0) {
        d2 = px * px + py * py;
      } else {
        let t = (px * dx + py * dy) / len2;
        t = t < 0 ? 0 : t > 1 ? 1 : t;
        const qx = px - t * dx;
        const qy = py - t * dy;
        d2 = qx * qx + qy * qy;
      }
      if (d2 > bd) {
        bd = d2;
        best = k;
      }
    }
    if (best >= 0) {
      keep[best] = 1;
      stack.push([i0, best], [best, i1]);
    }
  }
  const out: [number, number][] = [];
  for (let k = 0; k < pts.length; k++) if (keep[k]) out.push(pts[k]);
  return out;
}

/** 已解析分块的 LRU 缓存（命中免读盘/免解析）。 */
const tileCache = new Map<string, OsmFeature[]>();
const TILE_CACHE_MAX = 600;

async function loadTile(file: string): Promise<OsmFeature[]> {
  const hit = tileCache.get(file);
  if (hit) {
    tileCache.delete(file);
    tileCache.set(file, hit);
    return hit;
  }
  let list: OsmFeature[] = [];
  try {
    const text = await readFile(file, 'utf-8');
    const fc = JSON.parse(text) as { features?: OsmFeature[] };
    if (Array.isArray(fc.features)) list = fc.features;
  } catch {
    /* 该块无数据或不存在 */
  }
  if (list.length) {
    tileCache.set(file, list);
    if (tileCache.size > TILE_CACHE_MAX) {
      const oldest = tileCache.keys().next().value;
      if (oldest) tileCache.delete(oldest);
    }
  }
  return list;
}

/** 按 bbox 查询分块要素，合并返回；detail 控制过滤等级与抽稀程度。分块并行读取/解析。 */
export async function queryTiles(
  dir: string,
  minLon: number,
  minLat: number,
  maxLon: number,
  maxLat: number,
  maxTiles = 400,
  detail: OsmDetail = 'high',
): Promise<TileQueryResult> {
  const gxMin = Math.floor((minLon + 180) / GRID);
  const gxMax = Math.floor((maxLon + 180) / GRID);
  const gyMin = Math.floor((minLat + 90) / GRID);
  const gyMax = Math.floor((maxLat + 90) / GRID);

  const maxRank = DETAIL_RANK[detail] ?? 4;
  const tol = DETAIL_TOL[detail] ?? 0;
  const filterLevel = detail === 'low' || detail === 'mid';

  const total = (gxMax - gxMin + 1) * (gyMax - gyMin + 1);
  let truncated = total > maxTiles;

  // 收集要读的分块文件（按网格顺序，最多 maxTiles 个）
  const files: string[] = [];
  outer: for (let gx = gxMin; gx <= gxMax; gx++) {
    for (let gy = gyMin; gy <= gyMax; gy++) {
      if (files.length >= maxTiles) {
        truncated = true;
        break outer;
      }
      files.push(path.join(dir, `${gridKey(gx, gy)}.json`));
    }
  }

  // 并行读盘 + 解析（默认 12 并发）；结果按原网格顺序放回
  const lists: OsmFeature[][] = new Array(files.length);
  let cursor = 0;
  const CONCURRENCY = 12;
  const worker = async (): Promise<void> => {
    for (;;) {
      const i = cursor++;
      if (i >= files.length) return;
      lists[i] = await loadTile(files[i]);
    }
  };
  await Promise.all(Array.from({ length: Math.min(CONCURRENCY, files.length) }, worker));

  const features: unknown[] = [];
  let tilesLoaded = 0;
  for (const list of lists) {
    if (!list || !list.length) continue;
    tilesLoaded++;
    for (const f of list) {
      const props = f.properties ?? {};
      if (filterLevel && props.kind === 'road' && roadRank(props.cls ?? '') > maxRank) continue;
      if (tol > 0) {
        const g = f.geometry;
        const cs = g?.coordinates;
        if (g?.type === 'LineString' && Array.isArray(cs) && cs.length > 2) {
          const sc = simplifyCoords(cs, tol);
          if (sc.length < 2) continue;
          features.push({ type: 'Feature', properties: props, geometry: { type: 'LineString', coordinates: sc } });
          continue;
        }
      }
      features.push(f);
    }
  }
  return { type: 'FeatureCollection', features, truncated, tilesLoaded };
}
