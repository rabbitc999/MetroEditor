// 自动地铁简图：把项目线网转成八方向示意图（布局算法移植自 city-and-metro/js/netlayout.js）。
// 输出可直接渲染的站位与折线（y 已翻转为 SVG 坐标）。
// 模块职责：从 Project 提取当前时间轴可见线路与相邻站对，投影到等距平面（公里）后交给
//   schematicLayout.solveSchematic 做八方向排版，再整理为站点、折线、包围盒供渲染。
// 使用层：src/web / src/desktop 的线路图页面与导出图片。
// 关键约定：
//   - 坐标系：经纬度先以线网重心为原点、按纬度余弦换算为公里平面 (x 东, y 北)，布局后再翻转 y 为 SVG 坐标；
//   - 边上的折点（via）以站对键「a|b」索引，反向边需反转折点顺序；
//   - 换乘站指被 2 条及以上可见线路经过的站点。

import type { Line, Project, Station } from './types';
import { solveSchematic, type SchematicLayout, type SchematicNet } from './schematicLayout';

// ---------- 对外数据类型 ----------

/** 简图站点：布局后的 SVG 坐标、是否换乘站及经过的线路 id 列表。 */
export interface SchematicStation {
  name: string;
  x: number;
  y: number;
  transfer: boolean;
  lines: string[];
}

/** 简图线路：某条线按站对顺序拼接后的 SVG 折线（含 via 折点）。 */
export interface SchematicRoute {
  lineId: string;
  name: string;
  color: string;
  points: [number, number][];
}

/** 简图完整数据：站点、线路折线与全部点的包围盒（SVG 坐标）。 */
export interface SchematicData {
  stations: SchematicStation[];
  routes: SchematicRoute[];
  bbox: { minX: number; maxX: number; minY: number; maxY: number };
}

// ---------- 常量 ----------

/** 示意图基准站间距（布局单位），求解时传入其 0.9 倍作为八方向网格的基准长度。 */
const UNIT = 96;
/** 纬度方向每度对应的公里数（用于等距投影）。 */
const DEG_KM_LAT = 110.574;
/** 经度方向每度对应的公里数（赤道处，实际需乘 cos(纬度)）。 */
const DEG_KM_LON = 111.32;

// ---------- 线路可见性与相邻站对 ----------

/** 当前时间轴下线路可见站序（现在模式跳过未来站；未来模式跳过撤销站与撤销线路）。 */
function visibleStationIds(l: Line, future: boolean): string[] {
  if (future) {
    if (l.is_future_removed) return [];
    const base = l.future_station_ids?.length ? l.future_station_ids : l.station_ids;
    return base.filter((n) => !l.removed_stops?.includes(n));
  }
  if (l.is_future) return [];
  return l.station_ids.filter((n) => !l.future_stops?.includes(n));
}

/**
 * 某条线在可见站序下的实际相邻站对：有区间台账（segments）时以台账为准（删中间站已重连）。
 * 环线若首尾站名不同，额外补一条「末站 → 首站」闭合边（台账中已有则不重复）。
 * @param line 线路
 * @param seq 当前时间轴下的可见站序
 * @param future 是否未来模式（决定采用 future_segments 还是 segments）
 * @returns 相邻站对列表 [起站, 止站]
 */
function linePairs(line: Line, seq: string[], future: boolean): [string, string][] {
  const idSet = new Set(seq);
  const result: [string, string][] = [];
  const segs = future && line.future_segments?.length ? line.future_segments : line.segments;
  const isLoop = line.is_loop === true || (seq.length > 2 && seq[0] === seq[seq.length - 1]);
  if (segs !== undefined) {
    for (const sg of segs) if (sg.a !== sg.b && idSet.has(sg.a) && idSet.has(sg.b)) result.push([sg.a, sg.b]);
    if (isLoop && seq[0] !== seq[seq.length - 1]) {
      const first = seq[0];
      const last = seq[seq.length - 1];
      if (!segs.some((sg) => (sg.a === first && sg.b === last) || (sg.a === last && sg.b === first))) result.push([last, first]);
    }
  } else {
    for (let i = 0; i + 1 < seq.length; i++) result.push([seq[i], seq[i + 1]]);
    if (isLoop && seq[0] !== seq[seq.length - 1]) result.push([seq[seq.length - 1], seq[0]]);
  }
  return result;
}

// ---------- 简图生成入口 ----------

/**
 * 生成线网简图数据；无线可用时返回 null。
 * 算法说明：
 *   1. 过滤出当前时间轴可见且至少有 2 个有效站的线路，取得站序与相邻站对（环线含闭合对）；
 *   2. 以所有可见站点的经纬度均值作为投影原点，按余弦修正换算为公里平面坐标；
 *   3. 合并重复站对（同一对站被多条线路共用为一条布局边，并记录经过的线路），按首次出现顺序编号站点；
 *   4. 边的几何长度取平面直线距离，中位数作为基准边长 L，连同邻接表交给 solveSchematic 做八方向排版；
 *   5. 按各线路站对顺序拼接站点坐标与边上的 via 折点，翻转 y 轴，统计站点包围盒。
 * 注意：via 键为有向站对「a|b」，取不到时尝试反向键并反转点序。
 * @param project 项目数据
 * @param opts.future 是否未来模式（默认 false，按现在时间轴）
 * @returns 站点、线路折线与包围盒；没有可用线路或排版失败时返回 null
 */
export function buildSchematic(project: Project, opts: { future?: boolean } = {}): SchematicData | null {
  const future = opts.future ?? false;
  const stationMap = new Map<string, Station>(project.stations.map((s) => [s.name, s]));

  // 可见线路 + 站序 + 实际相邻站对
  const lines: { line: Line; seq: string[]; pairs: [string, string][] }[] = [];
  for (const l of project.lines) {
    if (future ? l.is_future_removed : l.is_future) continue;
    const seq = visibleStationIds(l, future).filter((n) => stationMap.has(n));
    if (seq.length >= 2) lines.push({ line: l, seq, pairs: linePairs(l, seq, future) });
  }
  if (!lines.length) return null;

  // 投影为等距平面（公里）坐标
  const used = new Set<string>();
  for (const { seq } of lines) for (const n of seq) used.add(n);
  let lonSum = 0;
  let latSum = 0;
  for (const n of used) {
    const s = stationMap.get(n)!;
    lonSum += s.lon;
    latSum += s.lat;
  }
  const lon0 = lonSum / used.size;
  const lat0 = latSum / used.size;
  const kx = DEG_KM_LON * Math.cos((lat0 * Math.PI) / 180);
  const ky = DEG_KM_LAT;
  const proj = (s: Station): [number, number] => [(s.lon - lon0) * kx, (s.lat - lat0) * ky];

  // 站对合并（同站对多条线路共用一个边）
  interface PairE {
    a: string;
    b: string;
    lines: { lid: string }[];
  }
  const pairMap = new Map<string, PairE>();
  const addPair = (a: string, b: string, lid: string): void => {
    if (!a || !b || a === b) return;
    const k = a < b ? a + '|' + b : b + '|' + a;
    let e = pairMap.get(k);
    if (!e) {
      e = { a, b, lines: [] };
      pairMap.set(k, e);
    }
    if (!e.lines.some((x) => x.lid === lid)) e.lines.push({ lid });
  };
  const stationLines = new Map<string, string[]>();
  const addLineTo = (n: string, lid: string): void => {
    let arr = stationLines.get(n);
    if (!arr) stationLines.set(n, (arr = []));
    if (!arr.includes(lid)) arr.push(lid);
  };
  for (const { line, seq, pairs } of lines) {
    for (const n of seq) addLineTo(n, line.id);
    for (const [a, b] of pairs) addPair(a, b, line.id);
  }
  if (!pairMap.size) return null;

  // 站索引（按首次出现顺序）
  const st: string[] = [];
  const ix = new Map<string, number>();
  const addSt = (n: string): void => {
    if (!ix.has(n)) {
      ix.set(n, st.length);
      st.push(n);
    }
  };
  for (const { seq } of lines) for (const n of seq) addSt(n);

  const edges = Array.from(pairMap.values()).map((e) => {
    const A = proj(stationMap.get(e.a)!);
    const B = proj(stationMap.get(e.b)!);
    return { a: ix.get(e.a)!, b: ix.get(e.b)!, lines: e.lines, geo: Math.hypot(A[0] - B[0], A[1] - B[1]) };
  });
  const lens = edges
    .map((e) => e.geo)
    .sort((a, b) => a - b);
  const L = Math.max(0.5, lens[lens.length >> 1] || 1);
  const nb: number[][] = st.map(() => []);
  for (const e of edges) {
    nb[e.a].push(e.b);
    nb[e.b].push(e.a);
  }
  const lay: SchematicLayout = { st, edges, xEdges: [], nb, L };
  const net: SchematicNet = { stations: {} };
  for (const n of st) {
    const q = proj(stationMap.get(n)!);
    net.stations[n] = { x: q[0], y: q[1] };
  }

  // 交给八方向排版求解器：返回站点坐标 pos、边折点 via 与调试信息
  const pos = solveSchematic(lay, net, UNIT * 0.9);
  if (!pos.size) return null;

  // 生成各线折线（含 via 折点），y 翻转为 SVG 坐标
  const flip = (p: [number, number]): [number, number] => [p[0], -p[1]];
  const routes: SchematicRoute[] = [];
  for (const { line, pairs } of lines) {
    const pts: [number, number][] = [];
    const append = (p: [number, number]): void => {
      const q = flip(p);
      const last = pts[pts.length - 1];
      if (last && Math.abs(last[0] - q[0]) < 1e-6 && Math.abs(last[1] - q[1]) < 1e-6) return;
      pts.push(q);
    };
    for (const [a, b] of pairs) {
      const pa = pos.get(a);
      const pb = pos.get(b);
      if (!pa || !pb) continue;
      append(pa);
      let via = pos.via?.get(a + '|' + b);
      if (!via) {
        const r = pos.via?.get(b + '|' + a);
        if (r) via = r.slice().reverse();
      }
      if (via) for (const p of via) append(p);
      append(pb);
    }
    if (pts.length >= 2) {
      routes.push({ lineId: line.id, name: line.name, color: line.color || '#888888', points: pts });
    }
  }
  if (!routes.length) return null;

  // 统计包围盒：遍历站点与所有折线顶点（SVG 坐标）
  const flat: [number, number][] = [];
  for (const r of routes) for (const p of r.points) flat.push(p);

  const stations: SchematicStation[] = [];
  let minX = Infinity;
  let maxX = -Infinity;
  let minY = Infinity;
  let maxY = -Infinity;
  for (const n of st) {
    const p = pos.get(n);
    if (!p) continue;
    const q = flip(p);
    const ls = stationLines.get(n) ?? [];
    stations.push({ name: n, x: q[0], y: q[1], transfer: ls.length >= 2, lines: ls });
    if (q[0] < minX) minX = q[0];
    if (q[0] > maxX) maxX = q[0];
    if (q[1] < minY) minY = q[1];
    if (q[1] > maxY) maxY = q[1];
  }
  for (const p of flat) {
    if (p[0] < minX) minX = p[0];
    if (p[0] > maxX) maxX = p[0];
    if (p[1] < minY) minY = p[1];
    if (p[1] > maxY) maxY = p[1];
  }
  if (!stations.length) return null;
  return { stations, routes, bbox: { minX, maxX, minY, maxY } };
}
