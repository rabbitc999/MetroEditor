// 路线规划引擎（纯 TS，前后端共用）。
// 逻辑对齐 MetroAndroid MetroGraph / MetroDesktop planner.js：
//   节点 = 站点 + 线路，同线相邻站双向可达，同站换线路计入换乘时间与换乘次数；
//   用 Dijkstra 按权重搜索（最快 / 最少换乘 / 最短距离 / 最低票价）；
//   结果整理为分段路线（每段同一条线），并按票价体系算价。

import type { Fare, FareSystem, Line, Project, Station } from './types';
import { haversineM } from './metro';

export type PlanWeight = 'fast' | 'few' | 'short' | 'cheap';

export interface PlanSegment {
  lineId: string;
  lineName: string;
  color: string;
  from: string;
  to: string;
  stations: string[];
  distanceKm: number;
  minutes: number;
  /** 方向说明，如「开往 环球度假区」 */
  direction: string;
}

export interface PlanRoute {
  path: string[];
  segments: PlanSegment[];
  distanceKm: number;
  minutes: number;
  transfers: number;
  stops: number;
  fare: number;
  /** 票价明细（按特殊线路 / 计价系统结算） */
  fareDetails: FareDetail[];
  weight: PlanWeight;
}

export interface FareDetail {
  lineId: string;
  lineName: string;
  systemId: string;
  systemName: string;
  start: string;
  end: string;
  distanceKm: number;
  total: number;
  isSpecial: boolean;
}

export interface PlanOptions {
  weight?: PlanWeight;
  /** 未来模式（按 future_stops / removed_stops 过滤站点与线路） */
  future?: boolean;
}

// 运营参数（与 MetroAndroid operation_params 默认值一致）
const ENTRY_TIME = 120; // 进站时间（秒）
const WAIT_TIME = 150; // 平均候车（秒）
const DWELL_TIME = 45; // 每站停站（秒）
const TRANSFER_TIME = 300; // 同站换乘步行（秒）
const SPEED_KMH = 35; // 均速（km/h）
const ROUTE_FACTOR = 1.15; // 直线距离 → 轨道里程估算系数
const MAX_TRANSFERS = 8;

interface Edge {
  to: string;
  toStation: string;
  toLine: string;
  distKm: number;
  seconds: number;
  isTransfer: boolean;
}

interface Graph {
  adj: Map<string, Edge[]>;
  linesAt: Map<string, Set<string>>;
  lineMap: Map<string, Line>;
  stationMap: Map<string, Station>;
}

interface SearchState {
  node: string;
  station: string;
  lineId: string;
  seconds: number;
  distKm: number;
  transfers: number;
  stops: number;
  parent?: SearchState;
  incoming?: Edge;
}

interface WipSeg {
  lineId: string;
  lineName: string;
  color: string;
  from: string;
  to: string;
  stations: string[];
  distanceKm: number;
  seconds: number;
  direction: string;
}

function nodeKey(station: string, lineId: string): string {
  return `${station}@@${lineId}`;
}

/** 当前时间轴下线路可见的站序。 */
function visibleStationIds(l: Line, future: boolean): string[] {
  if (future) {
    if (l.is_future_removed) return [];
    const base = l.future_station_ids?.length ? l.future_station_ids : l.station_ids;
    return base.filter((n) => !l.removed_stops?.includes(n));
  }
  if (l.is_future) return [];
  return l.station_ids.filter((n) => !l.future_stops?.includes(n));
}

function stationCoord(st: Station | undefined, lineId: string): [number, number] | null {
  if (!st) return null;
  const pc = st.platform_coords?.[lineId];
  if (pc && pc.length >= 2) return [pc[0], pc[1]];
  return [st.lon, st.lat];
}

/** 方向描述：沿线路站序判断开往首站还是末站。 */
function directionText(l: Line, from: string, to: string): string {
  const ids = l.station_ids;
  const fi = ids.indexOf(from);
  const ti = ids.indexOf(to);
  if (fi < 0 || ti < 0 || fi === ti) return '';
  return fi < ti ? `开往 ${ids[ids.length - 1]}` : `开往 ${ids[0]}`;
}

/** 构建「站点+线路」图（含同站换乘边与环线闭合边）。 */
export function buildGraph(project: Project, future = false): Graph {
  const stationMap = new Map(project.stations.map((s) => [s.name, s]));
  const lineMap = new Map(project.lines.map((l) => [l.id, l]));
  const adj = new Map<string, Edge[]>();
  const linesAt = new Map<string, Set<string>>();

  const addEdge = (from: string, edge: Edge): void => {
    let arr = adj.get(from);
    if (!arr) {
      arr = [];
      adj.set(from, arr);
    }
    arr.push(edge);
  };
  const addRide = (fromStation: string, toStation: string, lineId: string): void => {
    const line = lineMap.get(lineId);
    const a = stationCoord(stationMap.get(fromStation), lineId);
    const b = stationCoord(stationMap.get(toStation), lineId);
    if (!a || !b) return;
    const distKm = Math.max(0.05, (haversineM(a[0], a[1], b[0], b[1]) / 1000) * ROUTE_FACTOR);
    const speed = Math.min(Number(line?.maxspeed || SPEED_KMH) || SPEED_KMH, 45);
    const seconds = Math.round((distKm / speed) * 3600 + DWELL_TIME);
    addEdge(nodeKey(fromStation, lineId), {
      to: nodeKey(toStation, lineId),
      toStation,
      toLine: lineId,
      distKm,
      seconds,
      isTransfer: false,
    });
    addEdge(nodeKey(toStation, lineId), {
      to: nodeKey(fromStation, lineId),
      toStation: fromStation,
      toLine: lineId,
      distKm,
      seconds,
      isTransfer: false,
    });
  };

  for (const l of project.lines) {
    const ids = visibleStationIds(l, future);
    if (ids.length < 2) continue;
    for (const n of ids) {
      if (!linesAt.has(n)) linesAt.set(n, new Set());
      linesAt.get(n)!.add(l.id);
    }
    const isLoop = l.is_loop === true || (ids.length > 2 && ids[0] === ids[ids.length - 1]);
    const idSet = new Set(ids);
    const segs = future && l.future_segments?.length ? l.future_segments : l.segments;
    if (segs !== undefined) {
      // 以区间台账为准：删中间站留下的缺口没有区间，不再连通
      for (const sg of segs) {
        if (sg.a !== sg.b && idSet.has(sg.a) && idSet.has(sg.b)) addRide(sg.a, sg.b, l.id);
      }
      if (isLoop && ids[0] !== ids[ids.length - 1]) {
        const first = ids[0];
        const last = ids[ids.length - 1];
        const hasClose = segs.some((sg) => (sg.a === first && sg.b === last) || (sg.a === last && sg.b === first));
        if (!hasClose) addRide(last, first, l.id);
      }
    } else {
      for (let i = 0; i + 1 < ids.length; i++) {
        if (ids[i] !== ids[i + 1]) addRide(ids[i], ids[i + 1], l.id);
      }
      if (isLoop && ids[0] !== ids[ids.length - 1]) addRide(ids[ids.length - 1], ids[0], l.id);
    }
  }

  // 同站换乘边：该站所有线路两两相连（双向）
  for (const [station, set] of linesAt) {
    if (set.size < 2) continue;
    const arr = Array.from(set);
    for (let i = 0; i < arr.length; i++) {
      for (let j = i + 1; j < arr.length; j++) {
        const a = arr[i];
        const b = arr[j];
        addEdge(nodeKey(station, a), {
          to: nodeKey(station, b),
          toStation: station,
          toLine: b,
          distKm: 0,
          seconds: TRANSFER_TIME + WAIT_TIME,
          isTransfer: true,
        });
        addEdge(nodeKey(station, b), {
          to: nodeKey(station, a),
          toStation: station,
          toLine: a,
          distKm: 0,
          seconds: TRANSFER_TIME + WAIT_TIME,
          isTransfer: true,
        });
      }
    }
  }

  return { adj, linesAt, lineMap, stationMap };
}

/** 根级票价阶梯（metro 系统）：分段 → 线性延伸 → 默认起步价。对齐 FareCalculator.calcBaseFare。 */
export function fareOf(f: Fare | undefined, distKm: number): number {
  if (distKm <= 0) return 0;
  const base = f?.default_fare ?? 2;
  for (const seg of f?.segments ?? []) {
    if (distKm >= seg.rangeStart && distKm < seg.rangeEnd) return seg.fare;
  }
  const ext = f?.linearExtension;
  if (ext && distKm >= ext.threshold) {
    return ext.baseFare + (distKm - ext.threshold) * ext.ratePerKm;
  }
  return base;
}

/** 单个计价系统按里程计价（对齐 FareSystemRule.fareFor）。 */
function systemFare(project: Project, sysId: string, distKm: number): { total: number; systemName: string; isSpecial: boolean } {
  const f = project.fare;
  const rule: FareSystem | undefined = sysId === 'metro' ? undefined : (f?.systems ?? []).find((s) => s.id === sysId);
  if (!rule) return { total: fareOf(f, distKm), systemName: '地铁', isSpecial: false };
  let raw: number;
  const mode = rule.mode || 'ladder';
  if (mode === 'flat') {
    raw = rule.baseFare ?? 0;
  } else if (mode === 'perKm') {
    raw = (rule.baseFare ?? 0) + (rule.ratePerKm ?? 0) * distKm;
  } else if (rule.segments?.length) {
    let hit: number | null = null;
    let maxFare = 0;
    for (const s of rule.segments) {
      if (distKm >= s.rangeStart && distKm < s.rangeEnd) {
        hit = s.fare;
        break;
      }
      if (s.fare > maxFare) maxFare = s.fare;
    }
    if (hit != null) raw = hit;
    else if (rule.linearExtension && distKm >= rule.linearExtension.threshold) {
      raw = rule.linearExtension.baseFare + (distKm - rule.linearExtension.threshold) * rule.linearExtension.ratePerKm;
    } else raw = maxFare;
  } else {
    raw = fareOf(f, distKm);
  }
  if (rule.minFare != null && raw < rule.minFare) raw = rule.minFare;
  if (rule.roundTo != null) {
    const p = Math.pow(10, rule.roundTo);
    raw = Math.round(raw * p) / p;
  }
  return { total: raw, systemName: rule.name || sysId, isSpecial: true };
}

/** 查找特殊线路票价：all 一口价，或按起止站匹配 segment。 */
function findSpecialFare(project: Project, lineId: string, from: string, to: string): number | null {
  const specials = project.fare?.specialLines ?? [];
  const rules = specials.filter((s) => s.line === lineId);
  if (!rules.length) return null;
  for (const r of rules) {
    if (r.all) return r.fare;
  }
  for (const r of rules) {
    if (r.segment && r.segment.from === from && r.segment.to === to) return r.fare;
  }
  return null;
}

/** 按 FareCalculator 口径计算整条路线的票价与明细：特殊线路单独结算，其余按计价系统累计里程。 */
export function calcRouteFare(project: Project, segments: PlanSegment[]): { fare: number; details: FareDetail[] } {
  const f = project.fare;
  const merge = f?.mergeAcrossSystems === true;
  const details: FareDetail[] = [];
  let acc: { sysId: string; dist: number; lineId: string; lineName: string; start: string; end: string } | null = null;
  const flush = (): void => {
    if (!acc || acc.dist <= 0) {
      acc = null;
      return;
    }
    const r = systemFare(project, acc.sysId, acc.dist);
    details.push({
      lineId: acc.lineId,
      lineName: acc.lineName,
      systemId: acc.sysId,
      systemName: r.systemName,
      start: acc.start,
      end: acc.end,
      distanceKm: acc.dist,
      total: r.total,
      isSpecial: r.isSpecial,
    });
    acc = null;
  };

  for (const seg of segments) {
    const special = findSpecialFare(project, seg.lineId, seg.from, seg.to);
    if (special != null) {
      flush();
      details.push({
        lineId: seg.lineId,
        lineName: seg.lineName,
        systemId: seg.lineId,
        systemName: '特殊票价',
        start: seg.from,
        end: seg.to,
        distanceKm: seg.distanceKm,
        total: special,
        isSpecial: true,
      });
      continue;
    }
    const line = project.lines.find((l) => l.id === seg.lineId);
    const sysId = merge ? 'metro' : line?.fare_system || 'metro';
    let combine = true;
    if (!merge && sysId !== 'metro') {
      const rule = (f?.systems ?? []).find((s) => s.id === sysId);
      combine = rule ? rule.combine : true;
    }
    if (acc && (acc.sysId !== sysId || !combine)) flush();
    if (!acc) acc = { sysId, dist: 0, lineId: seg.lineId, lineName: seg.lineName, start: seg.from, end: seg.to };
    acc.dist += seg.distanceKm;
    acc.end = seg.to;
  }
  flush();

  let total = details.reduce((s, d) => s + d.total, 0);
  const cap = f?.fare_cap ?? 0;
  if (cap > 0) total = Math.min(total, cap);
  total = Math.round(total * 100) / 100;
  for (const d of details) d.total = Math.round(d.total * 100) / 100;
  return { fare: total, details };
}

interface HeapItem {
  node: string;
  cost: number;
}

class MinHeap {
  private a: HeapItem[] = [];
  size(): number {
    return this.a.length;
  }
  push(item: HeapItem): void {
    const a = this.a;
    a.push(item);
    let i = a.length - 1;
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (a[p].cost <= a[i].cost) break;
      [a[p], a[i]] = [a[i], a[p]];
      i = p;
    }
  }
  pop(): HeapItem | undefined {
    const a = this.a;
    if (!a.length) return undefined;
    const top = a[0];
    const last = a.pop()!;
    if (a.length) {
      a[0] = last;
      let i = 0;
      for (;;) {
        const l = i * 2 + 1;
        const r = l + 1;
        let m = i;
        if (l < a.length && a[l].cost < a[m].cost) m = l;
        if (r < a.length && a[r].cost < a[m].cost) m = r;
        if (m === i) break;
        [a[m], a[i]] = [a[i], a[m]];
        i = m;
      }
    }
    return top;
  }
}

function costOf(weight: PlanWeight, s: SearchState, project: Project): number {
  switch (weight) {
    case 'few':
      return s.transfers * 900 + s.seconds * 0.12 + s.distKm * 2;
    case 'short':
      return s.distKm * 90 + s.seconds * 0.1 + s.transfers * 120;
    case 'cheap':
      return fareOf(project.fare, s.distKm) * 240 + s.seconds * 0.2 + s.transfers * 180;
    case 'fast':
    default:
      return s.seconds + s.transfers * 30 + s.distKm * 2;
  }
}

function buildRoute(project: Project, g: Graph, goal: SearchState, weight: PlanWeight): PlanRoute {
  const chain: SearchState[] = [];
  for (let s: SearchState | undefined = goal; s; s = s.parent) chain.unshift(s);

  const segments: PlanSegment[] = [];
  let cur: WipSeg | null = null;
  const finalize = (): void => {
    if (!cur) return;
    segments.push({
      lineId: cur.lineId,
      lineName: cur.lineName,
      color: cur.color,
      from: cur.from,
      to: cur.to,
      stations: cur.stations,
      distanceKm: cur.distanceKm,
      minutes: Math.max(1, Math.round(cur.seconds / 60)),
      direction: cur.direction,
    });
    cur = null;
  };

  for (let i = 1; i < chain.length; i++) {
    const e = chain[i].incoming!;
    if (e.isTransfer) {
      finalize();
      continue;
    }
    const line = g.lineMap.get(e.toLine);
    if (!line) continue;
    const fromStation = chain[i - 1].station;
    if (cur && cur.lineId === line.id) {
      cur.to = e.toStation;
      cur.stations.push(e.toStation);
      cur.distanceKm += e.distKm;
      cur.seconds += e.seconds;
    } else {
      finalize();
      cur = {
        lineId: line.id,
        lineName: line.name,
        color: line.color,
        from: fromStation,
        to: e.toStation,
        stations: [fromStation, e.toStation],
        distanceKm: e.distKm,
        seconds: e.seconds,
        direction: directionText(line, fromStation, e.toStation),
      };
    }
  }
  finalize();

  const distanceKm = segments.reduce((s, x) => s + x.distanceKm, 0);
  const path = chain.map((s) => s.station).filter((n, i, a) => i === 0 || a[i - 1] !== n);
  const fareRes = calcRouteFare(project, segments);
  return {
    path,
    segments,
    distanceKm,
    minutes: Math.max(1, Math.round(goal.seconds / 60)),
    transfers: goal.transfers,
    stops: goal.stops,
    fare: fareRes.fare,
    fareDetails: fareRes.details,
    weight,
  };
}

/** 规划一条路线；不可达或站点不存在返回 null。 */
export function planRoute(project: Project, start: string, end: string, opts: PlanOptions = {}): PlanRoute | null {
  const weight = opts.weight ?? 'fast';
  const future = opts.future ?? false;
  if (!start || !end) return null;
  if (start === end) {
    return { path: [start], segments: [], distanceKm: 0, minutes: 0, transfers: 0, stops: 0, fare: 0, fareDetails: [], weight };
  }
  const g = buildGraph(project, future);
  if (!g.linesAt.has(start) || !g.linesAt.has(end)) return null;

  const best = new Map<string, SearchState>();
  const heap = new MinHeap();
  for (const lineId of g.linesAt.get(start)!) {
    const node = nodeKey(start, lineId);
    const st: SearchState = {
      node,
      station: start,
      lineId,
      seconds: ENTRY_TIME + WAIT_TIME,
      distKm: 0,
      transfers: 0,
      stops: 0,
    };
    best.set(node, st);
    heap.push({ node, cost: costOf(weight, st, project) });
  }

  let goal: SearchState | null = null;
  while (heap.size()) {
    const cur = heap.pop()!;
    const state = best.get(cur.node);
    if (!state) continue;
    if (cur.cost > costOf(weight, state, project) + 1e-6) continue;
    if (state.station === end) {
      goal = state;
      break;
    }
    for (const e of g.adj.get(cur.node) ?? []) {
      if (e.isTransfer && state.transfers >= MAX_TRANSFERS) continue;
      const next: SearchState = {
        node: e.to,
        station: e.toStation,
        lineId: e.toLine,
        seconds: state.seconds + e.seconds,
        distKm: state.distKm + e.distKm,
        transfers: state.transfers + (e.isTransfer ? 1 : 0),
        stops: state.stops + (e.isTransfer ? 0 : 1),
        parent: state,
        incoming: e,
      };
      const old = best.get(e.to);
      if (!old || costOf(weight, next, project) < costOf(weight, old, project) - 1e-6) {
        best.set(e.to, next);
        heap.push({ node: e.to, cost: costOf(weight, next, project) });
      }
    }
  }
  if (!goal) return null;
  return buildRoute(project, g, goal, weight);
}
