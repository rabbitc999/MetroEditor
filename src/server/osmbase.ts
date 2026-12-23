// 本地底图数据访问：检测 OSM 文件与已生成的分块数据，按 bbox 查询合并 GeoJSON。
// 支持按显示层级（detail）过滤道路等级并抽稀几何，同时缓存已解析的分块。
//
// 模块职责：读取 scripts/build-osmbase.ts 生成的 `data/osmbase/meta.json` 与 `gx_gy.json` 分块，
// 为前端提供「bbox → 合并 FeatureCollection」查询，避免运行时直连云端瓦片。
// 运行环境：Node.js；调用方为 src/server/index.ts 的 /api/osmbase 与 /api/osmbase/tiles。
// 坐标约定：经纬度均为 WGS84（度），bbox 顺序为 [minLon, minLat, maxLon, maxLat]。

import { readFile, readdir, stat } from 'node:fs/promises';
import path from 'node:path';

// 分块网格边长（度），需与 scripts/build-osmbase.ts 的 GRID 保持一致；0.1° ≈ 11km
const GRID = 0.1; // 与 build-osmbase 一致

/** build-osmbase 写出的元信息（meta.json）。 */
export interface OsmMeta {
  /** 网格边长（度）。 */
  grid: number;
  /** 实际生成的分块文件数。 */
  tiles: number;
  /** 参与分块的 way 总数。 */
  ways: number;
}

/** 分块底图目录的当前状态。 */
export interface OsmBaseStatus {
  /** 是否可用（存在 meta.json 且至少有一个分块文件）。 */
  available: boolean;
  /** 检测到的原始 OSM 文件名（当前实现恒为 null）。 */
  osmFile: string | null;
  /** 分块数据目录。 */
  osmbaseDir: string;
  /** meta.json 内容；不存在或损坏时为 null。 */
  meta: OsmMeta | null;
  /** 目录中匹配命名规则的分块文件数。 */
  tileCount: number;
}

/** 显示层级：low 只留主干道（motorway/trunk/primary）+ 轨道/水系并抽稀；mid 加 secondary；high 全量。 */
export type OsmDetail = 'low' | 'mid' | 'high';

// 显示层级 → 允许保留的最高道路等级序（见 roadRank）与抽稀容差（度）；high 不抽稀
const DETAIL_RANK: Record<OsmDetail, number> = { low: 1, mid: 2, high: 4 };
const DETAIL_TOL: Record<OsmDetail, number> = { low: 0.0018, mid: 0.0008, high: 0 };

/** 底图分块中的单个 GeoJSON 线要素：properties 仅使用 kind（road/rail/water）与 cls（原始标签值）。 */
interface OsmFeature {
  type?: string;
  properties?: { kind?: string; cls?: string };
  geometry?: { type?: string; coordinates?: [number, number][] };
}

/**
 * 在给定目录下查找第一个 .osm.pbf / .pbf / .osm 文件。
 * 按文件名排序后取第一个非空文件（大小 > 0）。
 * @param dir 待扫描目录
 * @returns 找到的绝对路径；目录不存在或无匹配文件时返回 null
 */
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

/**
 * 读取分块目录状态：解析 meta.json 并统计符合 `gx_gy.json` 命名（网格坐标可带负号）的分块数。
 * @param dir 分块数据目录（build-osmbase 的输出）
 * @returns 状态对象；meta.json 缺失或分块为 0 时 available=false
 */
export async function readOsmBase(dir: string): Promise<OsmBaseStatus> {
  let meta: OsmMeta | null = null;
  let tileCount = 0;
  try {
    const metaText = await readFile(path.join(dir, 'meta.json'), 'utf-8');
    meta = JSON.parse(metaText) as OsmMeta;
  } catch {
    /* no meta */
  }
  // 只有读到 meta 才去统计分块，避免无意义地扫描大目录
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

/** 由网格坐标生成分块文件名（不含 .json 后缀），如 `1161_319`。 */
function gridKey(gx: number, gy: number): string {
  return `${gx}_${gy}`;
}

/** 分块 bbox 查询结果。 */
export interface TileQueryResult {
  /** 合并后的 GeoJSON FeatureCollection。 */
  type: 'FeatureCollection';
  /** 合并后的要素数组（按网格顺序）。 */
  features: unknown[];
  /** 请求的网格数超过 maxTiles 时为 true（结果被截断）。 */
  truncated: boolean;
  /** 实际包含要素的分块数。 */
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

/**
 * Douglas–Peucker 抽稀经纬度折线（迭代栈实现，避免深递归）。
 * @param pts 原始坐标序列 [lon, lat]
 * @param tol 垂直距离容差（度）；<=0 或点数 <=2 时原样返回
 * @returns 抽稀后的坐标序列（首尾点必保留）
 */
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

// ---------- 分块缓存 ----------
// 已解析分块的 LRU 缓存（命中免读盘/免解析），按 Map 插入顺序淘汰最久未用项
const tileCache = new Map<string, OsmFeature[]>();
const TILE_CACHE_MAX = 600;

/**
 * 读取并缓存单个分块文件的要素数组。
 * 副作用：命中缓存时将其移到 LRU 队尾；未命中时读盘解析并写入缓存（超上限淘汰最旧项）。
 * 读盘或解析失败按「空分块」处理。
 * @param file 分块文件绝对路径
 * @returns 要素数组（可能为空）
 */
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

/**
 * 按 bbox 查询分块要素，合并返回；detail 控制过滤等级与抽稀程度。分块并行读取/解析。
 * 网格计算与 build-osmbase 完全一致：`gx = floor((lon+180)/GRID)`、`gy = floor((lat+90)/GRID)`。
 * @param dir 分块数据目录
 * @param minLon bbox 西边界经度
 * @param minLat bbox 南边界纬度
 * @param maxLon bbox 东边界经度
 * @param maxLat bbox 北边界纬度
 * @param maxTiles 最多读取的分块数（默认 400），超出则截断并置 truncated=true
 * @param detail 显示层级：low/mid 过滤低等级道路并抽稀，high 返回全量原始几何
 * @returns 合并后的 FeatureCollection 及截断、加载统计
 */
export async function queryTiles(
  dir: string,
  minLon: number,
  minLat: number,
  maxLon: number,
  maxLat: number,
  maxTiles = 400,
  detail: OsmDetail = 'high',
): Promise<TileQueryResult> {
  // bbox 覆盖的网格索引范围
  const gxMin = Math.floor((minLon + 180) / GRID);
  const gxMax = Math.floor((maxLon + 180) / GRID);
  const gyMin = Math.floor((minLat + 90) / GRID);
  const gyMax = Math.floor((maxLat + 90) / GRID);

  // 按显示层级确定道路等级上限与抽稀容差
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

  // 按网格顺序合并：low/mid 过滤高等级序的道路，tol>0 时对 LineString 抽稀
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
