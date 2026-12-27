// 路线规划引擎（纯 TS，前后端共用）。
// 逻辑对齐 MetroAndroid MetroGraph / MetroDesktop planner.js：
//   节点 = 站点 + 线路，同线相邻站双向可达，同站换线路计入换乘时间与换乘次数；
//   用 Dijkstra 按权重搜索（最快 / 最少换乘 / 最短距离 / 最低票价）；
//   结果整理为分段路线（每段同一条线），并按票价体系算价。
// 模块职责：线网图构建（含环线闭合、同站换乘、异名站虚拟换乘）、代价权重、Dijkstra 最短路、
//   路线分段还原以及整条路线的票价结算。
// 使用层：src/server（路线查询接口）、src/web（页面路径查询）、src/desktop（行程信息展示）。
// 关键约定：
//   - 站名在同一项目中唯一，图节点键为「站名@@线路id」；
//   - 时间单位为秒（对外展示再换算为分钟），里程单位为公里，票价单位为元；
//   - 未来模式通过 visibleStationIds 过滤未来站/撤销站与对应区间；
//   - 换乘口径与 MetroAndroid DataParser / StationUtils / FareCalculator 同步：
//     transfers + transfer_types 决定状态与耗时，out_station_transfers 与 virtual_transfers
//     的 fare_mode（continuous / split）决定出站换乘是否切断票价。

import type { Fare, FareSystem, Line, Project, Station, TransferFareMode, VirtualTransferMode } from './types';
import { haversineM } from './metro';

// ---------- 对外类型 ----------

/** 规划权重：fast 最快 / few 最少换乘 / short 最短距离 / cheap 最低票价。 */
export type PlanWeight = 'fast' | 'few' | 'short' | 'cheap';
/** 虚拟换乘出行方式：auto 自动选最快，walk 仅步行，bus 优先公交 */
export type VirtualMode = 'auto' | 'walk' | 'bus';

/** 规划结果中的一段：同一线路上的连续乘车段，或一段异名站虚拟换乘（步行/公交接驳）。 */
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
  /** 是否为异名站虚拟换乘段（非乘车） */
  isVirtual?: boolean;
  /** 虚拟换乘方式 */
  mode?: 'walk' | 'bus';
  /** 公交接驳线路一览 */
  busLines?: string[];
  /** 接驳说明（走法、票价、时限） */
  note?: string;
  /** 该换乘段的计价方式：continuous 连续 / split 分段 */
  fareMode?: TransferFareMode;
  /** 进入本段前经过分段计价（split）出站换乘，结算时需先切断计费 */
  splitBefore?: boolean;
}

/** 一条完整规划路线：途经站序、分段明细、总里程/耗时/换乘次数/站数与总票价。 */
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

/** 票价明细条目：一次连续计费区间的线路、计价系统、起止站、里程与小计。 */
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

/** 规划选项：权重、时间轴模式与虚拟换乘方式偏好。 */
export interface PlanOptions {
  weight?: PlanWeight;
  /** 未来模式（按 future_stops / removed_stops 过滤站点与线路） */
  future?: boolean;
  /** 虚拟换乘方式：auto（默认，自动选最快）/ walk / bus */
  virtualMode?: VirtualMode;
}

// ---------- 运营参数与内部结构 ----------

// 运营参数（与 MetroAndroid operation_params 默认值一致）
const ENTRY_TIME = 120; // 进站时间（秒）
const WAIT_TIME = 150; // 平均候车（秒）
const DWELL_TIME = 45; // 每站停站（秒）
const TRANSFER_TIME = 300; // 同站换乘步行（秒）
const SPEED_KMH = 35; // 均速（km/h）
const ROUTE_FACTOR = 1.15; // 直线距离 → 轨道里程估算系数
const MAX_TRANSFERS = 8;

/** 图的边：乘车边（isTransfer=false）或换乘/虚拟换乘边（isTransfer=true，里程记 0）。 */
interface Edge {
  to: string;
  toStation: string;
  toLine: string;
  distKm: number;
  seconds: number;
  isTransfer: boolean;
  isVirtual?: boolean;
  mode?: 'walk' | 'bus';
  busLines?: string[];
  /** 出站换乘计价方式（continuous / split） */
  fareMode?: TransferFareMode;
  /** 同站出站换乘标记 */
  outStation?: boolean;
  /** 接驳说明 */
  note?: string;
}

/** 线网图：邻接表、每站可达线路集合、线路与站点索引。 */
interface Graph {
  adj: Map<string, Edge[]>;
  linesAt: Map<string, Set<string>>;
  lineMap: Map<string, Line>;
  stationMap: Map<string, Station>;
}

/** Dijkstra 搜索状态：累计时间/里程/换乘/站数，parent 与 incoming 用于回溯路径。 */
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

/** 还原路线时正在累积的乘车段（同线连续边合并为一段后才落入 PlanSegment）。 */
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
  isVirtual?: boolean;
  mode?: 'walk' | 'bus';
  busLines?: string[];
  fareMode?: TransferFareMode;
  note?: string;
  splitBefore?: boolean;
}

// ---------- 虚拟换乘方式选择 ----------

/**
 * 按出行方式偏好从虚拟换乘规则里挑一个可用方式。
 * 规则未提供 modes 时，用旧的 time_minutes / mode 字段合成单一方式以兼容旧数据。
 * @param v 虚拟换乘规则（modes 或旧字段）
 * @param pref 偏好：auto 取耗时最短；walk / bus 仅在该方式中取最短
 * @returns 选中的方式；无符合偏好的方式时返回 null
 */
export function pickVirtualMode(v: { modes?: VirtualTransferMode[]; time_minutes?: number; mode?: 'walk' | 'bus' }, pref: VirtualMode = 'auto') {
  const modes = (v.modes && v.modes.length ? v.modes : [
    { mode: (v.mode === 'bus' ? 'bus' : 'walk') as 'walk' | 'bus', minutes: Number(v.time_minutes || 6), label: v.mode === 'bus' ? '公交' : '步行' },
  ]).filter(m => m.mode === 'walk' || m.mode === 'bus');
  if (!modes.length) return null;
  const pool = pref === 'auto' ? modes : modes.filter(m => m.mode === pref);
  if (!pool.length) return null;
  return pool.reduce((a, b) => (b.minutes < a.minutes ? b : a));
}

/** 图节点键：「站名@@线路id」，同一站不同线路是不同节点。 */
function nodeKey(station: string, lineId: string): string {
  return `${station}@@${lineId}`;
}

/** 站内换乘类型 ID：缺失类型表时视为可通行（对齐 DataParser.isInStationTransferType）。 */
const IN_STATION_TRANSFER_TYPES = new Set([
  'SAME', 'HALL', 'STAIR', 'CHANNEL', 'CHANNEL_LONG', 'OPERATING',
]);

/** 生成与顺序无关的无向对键，用于换乘规则查询。 */
function pairKey(a: string, b: string): string {
  return a < b ? `${a}|${b}` : `${b}|${a}`;
}

/** 归一化换乘状态：站内类型折叠为 operating，其余（out_station / pending / closed）转小写。 */
function normalizeTransferStatus(rawType: string | undefined, typeStatus: string | undefined): string {
  const raw = (typeStatus || rawType || 'OPERATING').toUpperCase();
  return IN_STATION_TRANSFER_TYPES.has(raw) ? 'operating' : raw.toLowerCase();
}

/** 取出站换乘计价方式：缺省 continuous（与 StationUtils.getOutStationFareMode 一致）。 */
function outStationFareMode(mode: string | undefined): TransferFareMode {
  return mode === 'split' ? 'split' : 'continuous';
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

/**
 * 取站点在某条线路上的坐标。
 * 换乘站优先取该线专属的 platform_coords，缺省回退站点统一经纬度。
 * @returns [lon, lat]；站点不存在时返回 null
 */
function stationCoord(st: Station | undefined, lineId: string): [number, number] | null {
  if (!st) return null;
  const pc = st.platform_coords?.[lineId];
  if (pc && pc.length >= 2) return [pc[0], pc[1]];
  return [st.lon, st.lat];
}

/**
 * 方向描述：沿线路站序判断开往首站还是末站。
 * 仅在 from 到 to 沿 station_ids 正向移动时写「开往 末站」，反向写「开往 首站」。
 */
function directionText(l: Line, from: string, to: string): string {
  const ids = l.station_ids;
  const fi = ids.indexOf(from);
  const ti = ids.indexOf(to);
  if (fi < 0 || ti < 0 || fi === ti) return '';
  return fi < ti ? `开往 ${ids[ids.length - 1]}` : `开往 ${ids[0]}`;
}

// ---------- 线网图构建 ----------

/**
 * 构建「站点+线路」图（含同站换乘边、环线闭合边与异名站虚拟换乘边）。
 * 算法说明：
 *   - 乘车边：对每条线路取当前时间轴可见站序；有 segments 台账时以台账的相邻站对为准
 *     （删站后已重连，保证导航与地图线位一致），否则按站序相邻连接；环线补末站→首站闭合边。
 *     单向边耗时 = 距离/限速 + 停站时间，距离 = 球面直线距离 × 绕行系数，速度上限 45 km/h；
 *     每条边同时添加反向边，构成无向图。
 *   - 同站换乘边：同一站点出现的线路两两双向连接，耗时按 transfers[].time → transfer_types[].time →
 *     运营参数回退，再加平均候车；closed 与现在模式 pending 换乘禁行，里程 0；
 *   - 虚拟换乘边：异名站 a/b 各自所有线路组合双向连边（未来模式跳过已撤销规则），
 *     合并 virtual_transfers 与异名站 out_station_transfers，按 virtualMode 选择步行或公交方式计耗时，
 *     携带 fare_mode（continuous 不切断票价 / split 切断）与接驳说明。
 * @param project 项目数据
 * @param future 是否按未来模式（未来站/撤销站变更）建图
 * @param virtualMode 虚拟换乘方式偏好（auto / walk / bus）
 * @returns 邻接表、站点线路集合及线路/站点索引
 */
export function buildGraph(project: Project, future = false, virtualMode: VirtualMode = 'auto'): Graph {
  const stationMap = new Map(project.stations.map((s) => [s.name, s]));
  const lineMap = new Map(project.lines.map((l) => [l.id, l]));
  const adj = new Map<string, Edge[]>();
  const linesAt = new Map<string, Set<string>>();

  // 换乘索引：类型表、显式换乘规则与同站出站换乘计价方式（对齐 DataParser.parseTransfers）
  const transferTypes = new Map((project.transfer_types ?? []).map((t) => [t.id, t]));
  const transferRules = new Map<string, { status: string; seconds: number; fareMode: TransferFareMode }>();
  const params = (project as Project & { operation_params?: Record<string, unknown> }).operation_params ?? {};
  const fallbackTransfer = Number(params.inner_transfer_time || TRANSFER_TIME);
  const outStationTransfer = Number(params.out_station_transfer_time || 900);
  for (const tr of project.transfers ?? []) {
    if (!tr || !tr.station || !tr.from || !tr.to) continue;
    const type = transferTypes.get(tr.transfer_type || '');
    const status = normalizeTransferStatus(tr.transfer_type, type?.status);
    const outStation = status === 'out_station';
    const explicit = Number(tr.time || 0);
    const typeTime = Number(type?.time || 0);
    const seconds = explicit > 0 ? explicit
      : (typeTime > 0 ? typeTime : (outStation ? outStationTransfer : fallbackTransfer));
    transferRules.set(`${tr.station}|${pairKey(tr.from, tr.to)}`, {
      status,
      seconds,
      fareMode: outStation ? outStationFareMode(tr.fare_mode) : 'continuous',
    });
  }
  // 同站出站换乘补充表：按站名 + 线路对补齐计价方式
  for (const ot of project.out_station_transfers ?? []) {
    if (!ot || !ot.station_a || ot.station_a !== ot.station_b) continue;
    for (const a of ot.lines_a ?? []) {
      for (const b of ot.lines_b ?? []) {
        if (a === b) continue;
        const key = `${ot.station_a}|${pairKey(a, b)}`;
        const rule = transferRules.get(key);
        if (rule && rule.status === 'out_station' && !ot.fare_mode) continue;
        transferRules.set(key, { status: 'out_station', seconds: outStationTransfer, fareMode: outStationFareMode(ot.fare_mode) });
      }
    }
  }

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
      // 以区间台账为准：删中间站时已重连前后站，导航结果与地图线位一致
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

  // 同站换乘边：该站所有线路两两相连（双向），按显式规则取耗时、状态与出站换乘计价方式
  for (const [station, set] of linesAt) {
    if (set.size < 2) continue;
    const arr = Array.from(set);
    for (let i = 0; i < arr.length; i++) {
      for (let j = i + 1; j < arr.length; j++) {
        const a = arr[i];
        const b = arr[j];
        const rule = transferRules.get(`${station}|${pairKey(a, b)}`);
        // 关闭或现在模式暂缓开通的换乘不可通行（未来模式允许 pending）
        const status = rule?.status ?? 'operating';
        if (status === 'closed' || (status === 'pending' && !future)) continue;
        const seconds = (rule?.seconds ?? fallbackTransfer) + WAIT_TIME;
        const outStation = status === 'out_station';
        addEdge(nodeKey(station, a), {
          to: nodeKey(station, b),
          toStation: station,
          toLine: b,
          distKm: 0,
          seconds,
          isTransfer: true,
          outStation,
          fareMode: rule?.fareMode ?? 'continuous',
        });
        addEdge(nodeKey(station, b), {
          to: nodeKey(station, a),
          toStation: station,
          toLine: a,
          distKm: 0,
          seconds,
          isTransfer: true,
          outStation,
          fareMode: rule?.fareMode ?? 'continuous',
        });
      }
    }
  }

  // 异名站虚拟换乘边：合并 virtual_transfers 与异名站 out_station_transfers，
  // 按方式（步行 / 公交）选择耗时，fare_mode 决定票价是否切断（缺省 split）。
  const virtualRules = [
    ...(project.virtual_transfers ?? []),
    ...(project.out_station_transfers ?? [])
      .filter((v) => v && v.station_a && v.station_b && v.station_a !== v.station_b),
  ];
  for (const v of virtualRules) {
    if (!v || !v.station_a || !v.station_b || v.station_a === v.station_b) continue;
    if (future && 'is_future_removed' in v && v.is_future_removed) continue;
    const aSet = linesAt.get(v.station_a);
    const bSet = linesAt.get(v.station_b);
    if (!aSet || !bSet) continue;
    const chosen = pickVirtualMode(v, virtualMode);
    if (!chosen) continue;
    const seconds = Math.max(1, Math.round(chosen.minutes * 60));
    const fareMode: TransferFareMode = v.fare_mode === 'continuous' ? 'continuous' : 'split';
    for (const aLine of aSet) {
      for (const bLine of bSet) {
        addEdge(nodeKey(v.station_a, aLine), {
          to: nodeKey(v.station_b, bLine),
          toStation: v.station_b,
          toLine: bLine,
          distKm: 0,
          seconds,
          isTransfer: true,
          isVirtual: true,
          mode: chosen.mode,
          busLines: chosen.lines,
          fareMode,
          note: v.note || '',
        });
        addEdge(nodeKey(v.station_b, bLine), {
          to: nodeKey(v.station_a, aLine),
          toStation: v.station_a,
          toLine: aLine,
          distKm: 0,
          seconds,
          isTransfer: true,
          isVirtual: true,
          mode: chosen.mode,
          busLines: chosen.lines,
          fareMode,
          note: v.note || '',
        });
      }
    }
  }

  return { adj, linesAt, lineMap, stationMap };
}

// ---------- 票价计算 ----------

/**
 * 根级票价阶梯（metro 系统）：分段 → 线性延伸 → 默认起步价。对齐 FareCalculator.calcBaseFare。
 * 取价规则：里程 <= 0 返回 0；命中 [rangeStart, rangeEnd) 分段则取 fare；
 * 超出分段且达到 linearExtension.threshold 时按 baseFare + 超出里程 × ratePerKm 线性加价；
 * 其余情况取默认起步价 default_fare。
 * @param f 项目票价体系（可为空）
 * @param distKm 累计乘车里程（公里）
 * @returns 未取整的票价（元）
 */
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

/**
 * 单个计价系统按里程计价（对齐 FareSystemRule.fareFor）。
 * 支持 flat 一票制、perKm 每公里、ladder 里程阶梯（含 linearExtension 与最高档兜底），
 * 再应用 minFare 下限与 roundTo 小数位取整；metro 或不存在的系统回退根级 fareOf。
 * @param project 项目数据
 * @param sysId 计价系统 id（'metro' 表示根级地铁票价）
 * @param distKm 该计费区间累计里程（公里）
 * @returns 小计、系统显示名以及是否为独立系统（isSpecial 为 true 时明细按系统名展示）
 */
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

/**
 * 查找特殊线路票价：all 一口价，或按起止站匹配 segment。
 * 优先匹配该线的 all 一口价规则，其次匹配起止站完全一致的区间规则。
 * @returns 命中的票价（元）；无匹配返回 null
 */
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

/**
 * 按 FareCalculator 口径计算整条路线的票价与明细：特殊线路单独结算，其余按计价系统累计里程。
 * 算法说明：
 *   顺序扫描路线分段，维护一个「当前计费区间」累加器 acc；
 *   - 虚拟换乘段：不累计地铁里程；仅分段计价（split，缺省）切断当前区间，
 *     连续计价（continuous）不切断，纯步行区间不收费；
 *   - 同站出站换乘分段标记（splitBefore）：同样先结算当前区间再重新起算；
 *   - 特殊票价线路（all 或起止站匹配）：先结算当前区间，再单独生成一条明细；
 *   - 普通乘车段：按线路 fare_system 取计价系统 id；mergeAcrossSystems 为真时全部并入 metro。
 *     系统切换，或当前系统 combine=false（不与其他线合并计费）时，先结算再新开区间；
 *   最后对明细求和，应用 fare_cap 封顶并保留两位小数，明细小计同样保留两位小数。
 * @param project 项目数据（读取 fare 配置与线路 fare_system）
 * @param segments 路线分段（含虚拟换乘段）
 * @returns fare 为路线总票价（元），details 为逐段计费明细
 */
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
    // 虚拟换乘：仅分段计价（缺省 split）切断计费，连续计价（continuous）保持累计
    if (seg.isVirtual) {
      if (seg.fareMode !== 'continuous') flush();
      continue;
    }
    // 同站分段计价出站换乘：进入下一段乘车前先结算当前区间
    if (seg.splitBefore) flush();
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

// ---------- 最小堆与代价函数 ----------

/** 二叉最小堆元素：节点键 + 当前代价值。 */
interface HeapItem {
  node: string;
  cost: number;
}

/** 按 cost 排序的二叉最小堆，供 Dijkstra 反复取最小代价节点。 */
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

/**
 * 把搜索状态换算为可比较的标量代价，由权重决定时间、换乘、距离、票价各占的比重。
 * - fast：秒数为主，换乘与里程轻微惩罚；
 * - few：换乘次数权重最高（每次约 15 分钟）；
 * - short：里程为主，时间和换乘作次要惩罚；
 * - cheap：以当前累计里程的阶梯票价为主，时间与换乘作次要惩罚。
 */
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

// ---------- 路径还原 ----------

/**
 * 由 Dijkstra 终点的 parent 链回溯生成对外路线。
 * 算法说明：
 *   - 先沿 parent 反向回溯再反转，得到从起点到终点的状态链；
 *   - 遍历相邻状态的入边：虚拟换乘边先结束当前乘车段，再单独生成步行/公交接驳段；
 *     同站换乘边结束当前乘车段；普通乘车边若与当前段同线则合并累加，否则新开一段；
 *   - 最终整理出去重站序 path、分段 segments、总里程、分钟数、换乘次数并调用 calcRouteFare 算价。
 * @param project 项目数据（用于票价计算）
 * @param g 建好的线网图（取线路名称/颜色）
 * @param goal Dijkstra 搜到的终点状态
 * @param weight 本次规划所用权重（原样写回结果）
 * @returns 完整规划路线
 */
function buildRoute(project: Project, g: Graph, goal: SearchState, weight: PlanWeight): PlanRoute {
  const chain: SearchState[] = [];
  for (let s: SearchState | undefined = goal; s; s = s.parent) chain.unshift(s);

  const segments: PlanSegment[] = [];
  let cur: WipSeg | null = null;
  let pendingSplit = false;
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
      ...(cur.isVirtual
        ? { isVirtual: true, mode: cur.mode, busLines: cur.busLines, fareMode: cur.fareMode, note: cur.note }
        : (cur.splitBefore ? { splitBefore: true } : {})),
    });
    cur = null;
  };

  for (let i = 1; i < chain.length; i++) {
    const e = chain[i].incoming!;
    if (e.isVirtual) {
      finalize();
      const from = chain[i - 1].station;
      const mode = e.mode || 'walk';
      const lines = e.busLines || [];
      segments.push({
        lineId: mode === 'bus' ? 'BUS' : 'WALK',
        lineName: mode === 'bus'
          ? (lines.length ? '公交接驳 · ' + lines.join(' / ') : '公交接驳')
          : '出站步行',
        color: '#9AA5B1',
        from,
        to: e.toStation,
        stations: [from, e.toStation],
        distanceKm: 0,
        minutes: Math.max(1, Math.round(e.seconds / 60)),
        direction: '',
        isVirtual: true,
        mode,
        busLines: lines,
        fareMode: e.fareMode ?? 'split',
        note: e.note || '',
      });
      continue;
    }
    if (e.isTransfer) {
      finalize();
      // 同站分段计价出站换乘：下一段乘车前切断票价（与 StationUtils.isSplitFareTransferEdge 一致）
      if (e.outStation && e.fareMode === 'split') pendingSplit = true;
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
        splitBefore: pendingSplit,
      };
      pendingSplit = false;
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

// ---------- 路线规划入口 ----------

/**
 * 规划一条路线；不可达或站点不存在返回 null。
 * 算法说明（Dijkstra + 最小堆）：
 *   1. 起点站可搭乘的每条线路各建一个初始状态（计进站时间 + 平均候车），压入最小堆；
 *   2. 每次弹出当前代价最小的候选，若代价已过期（大于 best 中该节点的最新代价）则跳过；
 *      若该状态已到达终点站则结束搜索（目标为任意线路上的终点站节点）；
 *   3. 松弛邻边：换乘边累计 transfer 次数（超过 MAX_TRANSFERS 不再换乘），乘车边累计停站数；
 *      新状态的标量代价更小时更新 best 并入堆；
 *   4. 把终点状态交给 buildRoute 还原成分段路线并计算票价。
 * 注意：同一「站点+线路」节点只保留当前权重下代价最低的状态；起终点相同直接返回零耗时路线。
 * @param project 项目数据
 * @param start 起点站名
 * @param end 终点站名
 * @param opts 权重、时间轴（现在/未来）与虚拟换乘方式偏好
 * @returns 规划路线；起终点为空、站点不在线网中或不可达时返回 null
 */
export function planRoute(project: Project, start: string, end: string, opts: PlanOptions = {}): PlanRoute | null {
  const weight = opts.weight ?? 'fast';
  const future = opts.future ?? false;
  const virtualMode = opts.virtualMode ?? 'auto';
  if (!start || !end) return null;
  if (start === end) {
    return { path: [start], segments: [], distanceKm: 0, minutes: 0, transfers: 0, stops: 0, fare: 0, fareDetails: [], weight };
  }
  const g = buildGraph(project, future, virtualMode);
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
