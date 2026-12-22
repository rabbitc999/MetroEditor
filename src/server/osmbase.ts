// 本地底图数据访问：检测 OSM 文件与已生成的分块数据，按 bbox 查询合并 GeoJSON。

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

/** 按 bbox 查询分块要素，合并返回。网格过多时截断返回。 */
export async function queryTiles(
  dir: string,
  minLon: number,
  minLat: number,
  maxLon: number,
  maxLat: number,
  maxTiles = 400,
): Promise<TileQueryResult> {
  const gxMin = Math.floor((minLon + 180) / GRID);
  const gxMax = Math.floor((maxLon + 180) / GRID);
  const gyMin = Math.floor((minLat + 90) / GRID);
  const gyMax = Math.floor((maxLat + 90) / GRID);

  const features: unknown[] = [];
  let tilesLoaded = 0;
  let truncated = false;
  const total = (gxMax - gxMin + 1) * (gyMax - gyMin + 1);
  if (total > maxTiles) truncated = true;

  outer: for (let gx = gxMin; gx <= gxMax; gx++) {
    for (let gy = gyMin; gy <= gyMax; gy++) {
      if (tilesLoaded >= maxTiles) {
        truncated = true;
        break outer;
      }
      const file = path.join(dir, `${gridKey(gx, gy)}.json`);
      try {
        const text = await readFile(file, 'utf-8');
        const fc = JSON.parse(text) as { features?: unknown[] };
        if (fc.features && fc.features.length) {
          features.push(...fc.features);
          tilesLoaded++;
        }
      } catch {
        /* 该块无数据或不存在 */
      }
    }
  }
  return { type: 'FeatureCollection', features, truncated, tilesLoaded };
}
