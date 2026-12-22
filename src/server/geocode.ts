// TS 地理编码：加载由 build-geoindex 生成的 JSON 索引，提供 search / reverse / nearby。

import { readFile } from 'node:fs/promises';
import { haversineM } from '../shared/metro';
import type { SearchHit } from '../shared/types';

export interface GeoEntry {
  name: string;
  en: string;
  kind: 'place' | 'poi';
  cat: string;
  lon: number;
  lat: number;
  id: number;
}

const PLACE_IMPORTANCE: Record<string, number> = {
  city: 1,
  town: 2,
  suburb: 3,
  quarter: 3,
  neighbourhood: 3,
  village: 4,
  hamlet: 5,
  island: 3,
};

function poiImportance(cat: string): number {
  if (cat.startsWith('railway') || cat.startsWith('public_transport')) return 3;
  if (cat === 'aeroway' || cat === 'tourism' || cat === 'highway_bus_stop') return 4;
  return 5;
}

function importance(e: GeoEntry): number {
  return e.kind === 'place' ? (PLACE_IMPORTANCE[e.cat] ?? 3) : poiImportance(e.cat);
}

function bigrams(s: string): string[] {
  const chars = [...s];
  if (chars.length < 2) return [];
  const out: string[] = [];
  for (let i = 0; i < chars.length - 1; i++) out.push(chars[i] + chars[i + 1]);
  return out;
}

export class Geocoder {
  private entries: GeoEntry[] = [];
  private names: string[] = [];
  loaded = false;
  count = 0;

  async load(indexPath: string): Promise<void> {
    const t0 = Date.now();
    const text = await readFile(indexPath, 'utf-8');
    // 紧凑元组：[name, name_en, kindCode(0=place,1=poi), cat, lon, lat, id]
    const data = JSON.parse(text) as (string | number)[][];
    this.entries = data.map((t) => ({
      name: String(t[0]),
      en: String(t[1]),
      kind: t[2] === 0 ? 'place' : 'poi',
      cat: String(t[3]),
      lon: Number(t[4]),
      lat: Number(t[5]),
      id: Number(t[6]),
    }));
    this.names = this.entries.map((e) => (e.name + ' ' + e.en).toLowerCase());
    this.count = this.entries.length;
    this.loaded = true;
    // eslint-disable-next-line no-console
    console.log(`[geocode] 已加载索引 ${this.entries.length} 条（${((Date.now() - t0) / 1000).toFixed(1)}s）`);
  }

  /** 名称 → 坐标（正向地理编码）。 */
  search(
    qRaw: string,
    opts: { lat?: number; lon?: number; radius?: number; limit?: number } = {},
  ): SearchHit[] {
    const q = qRaw.trim();
    if (!q) return [];
    const limit = opts.limit ?? 10;
    const grams = [...q].length >= 3 ? bigrams(q) : [];
    const qLower = q.toLowerCase();

    interface Cand {
      tier: number;
      fuzzy: number;
      imp: number;
      len: number;
      dist: number;
      name: string;
      kind: string;
      detail: string;
      lon: number;
      lat: number;
      id: number;
    }
    const cands: Cand[] = [];

    for (let i = 0; i < this.entries.length; i++) {
      const e = this.entries[i];
      const n = this.names[i];
      let tier = 4;
      let fuzzy = 0;
      const name = e.name.toLowerCase();
      const en = e.en.toLowerCase();
      if (name === qLower || en === qLower) tier = 0;
      else if (name.startsWith(qLower) || en.startsWith(qLower)) tier = 1;
      else if (name.includes(qLower) || en.includes(qLower)) tier = 2;
      else if (grams.length) {
        let hit = 0;
        for (const g of grams) if (name.includes(g) || en.includes(g)) hit++;
        if (hit >= 2 && hit * 2 >= grams.length) {
          tier = 3;
          fuzzy = hit;
        }
      }
      if (tier >= 4) continue;

      // 可选位置限制
      let dist = 0;
      if (opts.lat != null && opts.lon != null && opts.radius) {
        dist = haversineM(e.lon, e.lat, opts.lon, opts.lat);
        if (dist > opts.radius) continue;
      }

      cands.push({
        tier,
        fuzzy,
        imp: importance(e),
        len: e.name.length,
        dist,
        name: e.name,
        kind: e.kind === 'place' ? '居民地' : 'POI',
        detail: e.kind === 'place' ? `place / ${e.cat}` : `category / ${e.cat}`,
        lon: e.lon,
        lat: e.lat,
        id: e.id,
      });
    }

    cands.sort((a, b) => {
      const rank = (c: Cand) => c.tier * 50 + c.imp * 20 - c.fuzzy * 5;
      // 排名越低越好（升序），其次是更长的名称更具体、更近的距离优先
      return rank(a) - rank(b) || b.fuzzy - a.fuzzy || a.len - b.len || a.dist - b.dist;
    });

    // 同名去重
    const seen = new Map<string, SearchHit>();
    const hits: SearchHit[] = [];
    for (const c of cands) {
      const key = `${c.kind}|${c.name}`;
      const exist = seen.get(key);
      if (exist) {
        exist.coords = exist.coords ?? [];
        exist.coords.push([c.lat, c.lon]);
      } else {
        const h: SearchHit = {
          kind: c.kind,
          id: c.id,
          name: c.name,
          name_en: '',
          detail: c.detail,
          lat: c.lat,
          lon: c.lon,
          coords: [[c.lat, c.lon]],
        };
        seen.set(key, h);
        hits.push(h);
      }
      if (hits.length >= limit) break;
    }
    return hits;
  }

  /** 坐标 → 位置（最近居民地 / POI）。 */
  reverse(lat: number, lon: number): {
    lat: number;
    lon: number;
    nearest_place: { name: string; detail: string; distance_m: number } | null;
    nearest_poi: { name: string; detail: string; distance_m: number } | null;
    summary: string;
  } {
    let np: { name: string; detail: string; distance_m: number } | null = null;
    let npd = Infinity;
    let npoi: { name: string; detail: string; distance_m: number } | null = null;
    let npod = Infinity;
    for (const e of this.entries) {
      const d = haversineM(e.lon, e.lat, lon, lat);
      if (e.kind === 'place' && d < npd) {
        npd = d;
        np = { name: e.name, detail: `place / ${e.cat}`, distance_m: d };
      } else if (e.kind === 'poi' && d < npod) {
        npod = d;
        npoi = { name: e.name, detail: `category / ${e.cat}`, distance_m: d };
      }
    }
    const parts: string[] = [];
    if (np) parts.push(`最近居民地：${np.name}（${np.detail}，约 ${fmtDist(np.distance_m)}）`);
    if (npoi) parts.push(`最近 POI：${npoi.name}（${npoi.detail}，约 ${fmtDist(npoi.distance_m)}）`);
    return {
      lat,
      lon,
      nearest_place: np,
      nearest_poi: npoi,
      summary: parts.length ? `位置：\n${parts.join('\n')}` : '未匹配到附近地物',
    };
  }

  /** 附近查询。 */
  nearby(
    lat: number,
    lon: number,
    radius: number,
    limit: number,
    kinds: { place: boolean; poi: boolean },
  ): { kind: string; name: string; detail: string; lat: number; lon: number; distance_m: number }[] {
    const items: { kind: string; name: string; detail: string; lat: number; lon: number; distance_m: number }[] = [];
    for (const e of this.entries) {
      if (e.kind === 'place' && !kinds.place) continue;
      if (e.kind === 'poi' && !kinds.poi) continue;
      const d = haversineM(e.lon, e.lat, lon, lat);
      if (d <= radius) {
        items.push({
          kind: e.kind === 'place' ? '居民地' : 'POI',
          name: e.name,
          detail: e.kind === 'place' ? `place / ${e.cat}` : `category / ${e.cat}`,
          lat: e.lat,
          lon: e.lon,
          distance_m: d,
        });
      }
    }
    items.sort((a, b) => a.distance_m - b.distance_m);
    return items.slice(0, limit);
  }
}

function fmtDist(m: number): string {
  return m < 1000 ? `${Math.round(m)} m` : `${(m / 1000).toFixed(2)} km`;
}
