// TS 地理编码：加载由 build-geoindex 生成的 JSON 索引，提供 search / reverse / nearby。
//
// 模块职责：把 `data/geodata/index.json`（紧凑元组数组）载入内存，提供：
//   - search：名称 → 坐标的模糊匹配（分级 + 重要性 + 同名合并）；
//   - reverse：坐标 → 最近居民地 / POI 的文字描述；
//   - nearby：指定中心与半径内的居民地 / POI 列表。
// 运行环境：Node.js；由 src/server/index.ts 的 /api/search、/api/reverse、/api/nearby 调用。
// 索引口径：由 scripts/build-geoindex.ts 从 OSM PBF 提取，条目覆盖居民地（place）与 POI。

import { readFile } from 'node:fs/promises';
import { haversineM } from '../shared/metro';
import type { SearchHit } from '../shared/types';

/** 索引中的单条地理要素（由紧凑元组反序列化而来）。 */
export interface GeoEntry {
  /** 中文/本地名称。 */
  name: string;
  /** 英文名或 int_name（可为空串）。 */
  en: string;
  /** 要素类别：place=居民地，poi=兴趣点。 */
  kind: 'place' | 'poi';
  /** 细分分类：居民地为 place 值（如 city/town），POI 为 `标签_值` 组合串。 */
  cat: string;
  /** 经度（WGS84）。 */
  lon: number;
  /** 纬度（WGS84）。 */
  lat: number;
  /** OSM 原始要素 id。 */
  id: number;
}

/** 居民地细分类型的重要性权重（数值越小越重要，默认 3）。 */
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

// ---------- 重要性 / 分词工具 ----------
/**
 * POI 分类的重要性权重（数值越小越重要）：
 * 轨道/公交类 3，机场/旅游/公交站 4，其余默认 5。
 */
function poiImportance(cat: string): number {
  if (cat.startsWith('railway') || cat.startsWith('public_transport')) return 3;
  if (cat === 'aeroway' || cat === 'tourism' || cat === 'highway_bus_stop') return 4;
  return 5;
}

/** 计算条目的重要性权重（居民地查 PLACE_IMPORTANCE 表，POI 按分类）。 */
function importance(e: GeoEntry): number {
  return e.kind === 'place' ? (PLACE_IMPORTANCE[e.cat] ?? 3) : poiImportance(e.cat);
}

/** 把字符串拆成相邻字符二元组（bigram），长度不足 2 时返回空数组；用于中文模糊匹配。 */
function bigrams(s: string): string[] {
  const chars = [...s];
  if (chars.length < 2) return [];
  const out: string[] = [];
  for (let i = 0; i < chars.length - 1; i++) out.push(chars[i] + chars[i + 1]);
  return out;
}

// ---------- 地理编码器 ----------
/** 内存地理编码器：加载索引后提供正向检索、逆地理编码与附近查询。 */
export class Geocoder {
  /** 全部索引条目。 */
  private entries: GeoEntry[] = [];
  /** 与 entries 等长的「中文名 + 英文名」小写拼接串，用于加速匹配。 */
  private names: string[] = [];
  /** 索引是否已成功加载。 */
  loaded = false;
  /** 已加载条目数。 */
  count = 0;

  /**
   * 读取并解析索引文件。
   * 副作用：填充 entries / names / count 并置 loaded=true；失败时抛出异常且 loaded 保持 false。
   * @param indexPath index.json 路径
   */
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

  /**
   * 名称 → 坐标（正向地理编码）。
   * 匹配分级：0 完全相同、1 前缀匹配、2 包含匹配、3 二元组模糊匹配（至少命中 2 个且覆盖率 ≥ 50%）。
   * 排序规则：分级优先，其次重要性、模糊命中数、名称长度与距离；同名同类的多个坐标合并进 `coords`。
   * @param qRaw 查询名称（可为中英文）
   * @param opts 可选位置约束：lat/lon/radius 同时给出时仅保留半径内结果；limit 默认 10
   * @returns SearchHit 列表（最多 limit 条）
   */
  search(
    qRaw: string,
    opts: { lat?: number; lon?: number; radius?: number; limit?: number } = {},
  ): SearchHit[] {
    const q = qRaw.trim();
    if (!q) return [];
    const limit = opts.limit ?? 10;
    // 3 个字符及以上才启用二元组模糊匹配，避免短词误召回
    const grams = [...q].length >= 3 ? bigrams(q) : [];
    const qLower = q.toLowerCase();

    /** 候选条目（含分级、模糊命中数、重要性、距离等排序字段）。 */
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

    // 逐条计算匹配分级：完全相等 / 前缀 / 包含 / 二元组模糊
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

  /**
   * 坐标 → 位置（逆向地理编码）：在全量条目中找最近的居民地与最近的 POI。
   * @param lat 纬度
   * @param lon 经度
   * @returns 原坐标、最近居民地、最近 POI 及可读的中文 summary（无匹配时提示“未匹配到附近地物”）
   */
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

  /**
   * 附近查询：返回距中心点 radius 米内、符合 kinds 过滤的条目。
   * @param lat 中心纬度
   * @param lon 中心经度
   * @param radius 搜索半径（米）
   * @param limit 最多返回条数
   * @param kinds 类别开关：place=居民地，poi=兴趣点
   * @returns 按距离升序排列的条目（含中文类别与 detail 描述）
   */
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

/** 距离格式化：不足 1km 显示整数米，否则显示两位小数的千米。 */
function fmtDist(m: number): string {
  return m < 1000 ? `${Math.round(m)} m` : `${(m / 1000).toFixed(2)} km`;
}
