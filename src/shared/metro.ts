// MetroEditor / MetroAndroid 地图 JSON 的导入与导出（纯 TS，前后端共用）。
// 模块职责：
//   - 在编辑器内部模型 Project 与 MetroAndroid/MetroEditor 地图 JSON 之间双向转换；
//   - 提供球面距离（haversineM）、沿折线路径距离（pathDistanceM）等几何工具；
//   - 把 JSON 中的轨道轨迹（tracks）按里程切片（spans）还原为可编辑的站间段与整线折线。
// 使用层：src/server（导入导出接口）、src/web（编辑器保存/加载、渲染折线）、src/desktop（地图与信息页）。
// 关键约定：
//   - 坐标均为 [lon, lat] 经纬度（度），里程单位为公里（km），球面距离为米（m）；
//   - 导出结果尽量保持 MetroAndroid JSON 口径（snake_case 字段名与默认值），导入时对缺失字段做宽容兜底；
//   - 线路几何优先由 segments 台账生成，无 segments 时退回 geometry 或站点直连；
//   - 环线里程切片在首尾接缝处走短边，与 MetroAndroid trackSlicePoints 对齐。

import { curveLine, trackCurve, trackCurveSampleIndex, type Pt } from './curves';
import { simplifyPath, SIMPLIFY_EPS } from './fit';
import type {
  Accessibility,
  AccessibilityItem,
  CrowdPeriod,
  CrowdRule,
  Fare,
  FareSegment,
  FareSystem,
  Line,
  LineSegment,
  LinearExtension,
  Project,
  Routing,
  SegmentType,
  SpecialLineFare,
  Station,
  StationStatus,
  Transfer,
  TransferDiscount,
} from './types';

/** MetroAndroid 原始地图 JSON 的宽松结构：除已知字段外允许任意扩展键。 */
export interface MetroRaw {
  key_city?: string;
  author?: string;
  version?: string;
  other_cities?: string[];
  stations?: Record<string, unknown>[];
  lines?: Record<string, Record<string, unknown>>;
  transfers?: Record<string, unknown>[];
  [k: string]: unknown;
}

/**
 * 两点间球面距离（米），Haversine 公式。
 * @param lon1 起点经度（度）
 * @param lat1 起点纬度（度）
 * @param lon2 终点经度（度）
 * @param lat2 终点纬度（度）
 * @returns 球面大圆距离（米），地球半径取 6371 km。
 */
export function haversineM(lon1: number, lat1: number, lon2: number, lat2: number): number {
  const r = 6371000;
  const dLat = ((lat2 - lat1) * Math.PI) / 180;
  const dLon = ((lon2 - lon1) * Math.PI) / 180;
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos((lat1 * Math.PI) / 180) * Math.cos((lat2 * Math.PI) / 180) * Math.sin(dLon / 2) ** 2;
  return 2 * r * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

/**
 * 在折线顶点中查找距离给定坐标最近的顶点下标（经纬度平面欧氏距离近似）。
 * @param polyline 折线顶点数组 [lon, lat][]
 * @param lon 目标经度（度）
 * @param lat 目标纬度（度）
 * @returns 最近顶点的数组下标。
 */
function nearestIndex(polyline: [number, number][], lon: number, lat: number): number {
  let best = 0;
  let bestD = Infinity;
  for (let i = 0; i < polyline.length; i++) {
    const d = (polyline[i][0] - lon) ** 2 + (polyline[i][1] - lat) ** 2;
    if (d < bestD) {
      bestD = d;
      best = i;
    }
  }
  return best;
}

/**
 * 沿折线两点间的路径距离（米）；无法定位时退回直线距离。
 * 做法：把起终点吸附到折线上最近的顶点，累加两顶点之间各段 Haversine 距离。
 * @param polyline 参考折线 [lon, lat][]
 * @param lon1 起点经度（度）
 * @param lat1 起点纬度（度）
 * @param lon2 终点经度（度）
 * @param lat2 终点纬度（度）
 * @returns 沿折线的里程（米）；折线无效或起终点吸附到同一顶点时返回两点直线距离。
 */
export function pathDistanceM(
  polyline: [number, number][],
  lon1: number,
  lat1: number,
  lon2: number,
  lat2: number,
): number {
  if (polyline.length < 2) return haversineM(lon1, lat1, lon2, lat2);
  const i1 = nearestIndex(polyline, lon1, lat1);
  const i2 = nearestIndex(polyline, lon2, lat2);
  if (i1 === i2) return haversineM(lon1, lat1, lon2, lat2);
  const [lo, hi] = i1 < i2 ? [i1, i2] : [i2, i1];
  let acc = 0;
  for (let i = lo; i < hi; i++) {
    acc += haversineM(polyline[i][0], polyline[i][1], polyline[i + 1][0], polyline[i + 1][1]);
  }
  return acc > 0 ? acc : haversineM(lon1, lat1, lon2, lat2);
}

/**
 * 从 MetroAndroid 完整地图 JSON 导入为编辑器 Project。
 * 算法说明：
 *   1. 站点：读取基础坐标、别名/链接、每线平台坐标与无障碍信息；
 *   2. 线路：把 direction 数组拆成「现在方向」与「未来方向」，按两者站集关系判定
 *      延伸 / 撤销 / 端点拼接延伸 / 路由变更，推导 station_ids 与 future_stops / removed_stops / future_station_ids；
 *   3. 几何：由 tracks（轨迹折线）+ spans（里程区间）切片还原站间段 segments 与整线 geometry；
 *   4. 运营与计价：回写站点状态、区间地上地下类型、快车、交路，并解析 price / crowd_rules。
 * 注意：空数组的 every 恒为 true，判断包含关系前必须确认两端站序都非空。
 * @param raw MetroAndroid / MetroEditor 原始 JSON
 * @returns 可直接交给编辑器与规划器使用的 Project
 */
export function importMetro(raw: MetroRaw): Project {
  const p: Project = {
    key_city: String(raw.key_city ?? ''),
    name: String(raw.key_city ?? ''),
    author: String(raw.author ?? ''),
    version: String(raw.version ?? ''),
    other_cities: Array.isArray(raw.other_cities)
      ? raw.other_cities.map(String)
      : [],
    stations: [],
    lines: [],
    transfers: [],
    transfer_types: Array.isArray(raw.transfer_types)
      ? (raw.transfer_types as Project['transfer_types'])
      : undefined,
    virtual_transfers: Array.isArray(raw.virtual_transfers)
      ? (raw.virtual_transfers as Project['virtual_transfers'])
      : [],
    out_station_transfers: Array.isArray(raw.out_station_transfers)
      ? (raw.out_station_transfers as Project['out_station_transfers'])
      : undefined,
    // 底图背景几何与 bbox 原样保留，避免编辑器保存后桌面地图丢失路网 / 绿地与拖动范围
    background: raw.background && typeof raw.background === 'object'
      ? (raw.background as Record<string, unknown>)
      : undefined,
  };

  // 站点：基础字段 + 每线平台坐标 + 别名/链接 + 无障碍信息
  for (const s of raw.stations ?? []) {
    const name = String(s?.name ?? '');
    if (!name) continue;
    // 每线平台坐标：stations[].platform_coords = { "G14": [lon, lat], ... }
    const pcRaw = (s as Record<string, unknown> | undefined)?.platform_coords;
    let platform_coords: Record<string, [number, number]> | undefined;
    if (pcRaw && typeof pcRaw === 'object') {
      const m: Record<string, [number, number]> = {};
      for (const [lid, c] of Object.entries(pcRaw as Record<string, unknown>)) {
        if (Array.isArray(c) && c.length >= 2) m[lid] = [Number(c[0]), Number(c[1])];
      }
      if (Object.keys(m).length) platform_coords = m;
    }
    const st: Station = {
      name,
      lon: Number(s?.lon ?? 0),
      lat: Number(s?.lat ?? 0),
      city: String(s?.city ?? ''),
    };
    if (platform_coords) st.platform_coords = platform_coords;
    // 别名 / 链接
    const otherNames = Array.isArray(s?.otherNames)
      ? ((s as Record<string, unknown>).otherNames as unknown[]).map(String).filter(Boolean)
      : [];
    if (otherNames.length) st.otherNames = otherNames;
    const sLinks = Array.isArray(s?.link)
      ? ((s as Record<string, unknown>).link as unknown[]).map(String).filter(Boolean)
      : [];
    if (sLinks.length) st.link = sLinks;
    // 无障碍信息（完整对齐 JSON accessibility）
    const acc = (s as Record<string, unknown> | undefined)?.accessibility as Record<string, unknown> | undefined;
    if (acc && typeof acc === 'object') {
      const items = (v: unknown): AccessibilityItem[] | undefined => {
        if (!Array.isArray(v)) return undefined;
        const arr = (v as Record<string, unknown>[]).map((x) => {
          const o: AccessibilityItem = {};
          if (x?.scope != null) o.scope = String(x.scope);
          if (x?.where != null) o.where = String(x.where);
          if (x?.kind != null) o.kind = String(x.kind);
          if (x?.name != null) o.name = String(x.name);
          if (x?.line != null) o.line = String(x.line);
          if (x?.area != null) o.area = String(x.area);
          return o;
        });
        return arr.length ? arr : undefined;
      };
      const a: Accessibility = {};
      const toilets = items(acc.toilets);
      if (toilets) a.toilets = toilets;
      const nursing = items(acc.nursing);
      if (nursing) a.nursing = nursing;
      const elevators = items(acc.elevators);
      if (elevators) a.elevators = elevators;
      const ramps = items(acc.ramps);
      if (ramps) a.ramps = ramps;
      const helpPoints = items(acc.helpPoints);
      if (helpPoints) a.helpPoints = helpPoints;
      const extras = items(acc.extras);
      if (extras) a.extras = extras;
      if (typeof acc.tactilePaving === 'string') a.tactilePaving = acc.tactilePaving;
      if (typeof acc.source === 'string') a.source = acc.source;
      if (typeof acc.updated === 'string') a.updated = acc.updated;
      if (Object.keys(a).length) st.accessibility = a;
    }
    p.stations.push(st);
  }

  // 线路：区分现在方向 / 未来方向，推导站序与未来差异站点
  for (const [id, lo] of Object.entries(raw.lines ?? {})) {
    const dirs = Array.isArray(lo?.direction) ? (lo.direction as Record<string, unknown>[]) : [];
    // 方向分为「现在方向」（is_future !== true，含 is_future_removed）与「未来方向」（is_future === true）。
    const isFutureDir = (d: Record<string, unknown> | undefined) => d?.is_future === true;
    const nowDirs = dirs.filter((d) => !isFutureDir(d as Record<string, unknown>));
    const futDirs = dirs.filter((d) => isFutureDir(d as Record<string, unknown>));

    const stOf = (d: Record<string, unknown> | undefined) =>
      (Array.isArray(d?.station) ? (d.station as Record<string, unknown>[]) : []).map((x) => String(x?.name ?? '')).filter(Boolean);
    const longest = (arr: Record<string, unknown>[]) =>
      arr.reduce<Record<string, unknown> | undefined>((best, d) => (stOf(d).length > stOf(best).length ? d : best), undefined);

    // 代表性方向：完整线位优先取未来方向（含延伸段），否则取现在方向。
    const repFuture = longest(futDirs);
    const repNow = longest(nowDirs);
    const primary = repFuture ?? repNow ?? (dirs[0] as Record<string, unknown> | undefined);

    const nowStations = stOf(repNow);
    const futureStations = stOf(repFuture);
    const nowSet = new Set<string>(nowStations);
    const futureSet = new Set<string>(futureStations);
    // 未来与现在的关系：延伸（⊇）· 撤销（⊆）· 端点拼接延伸 · 路由变更，分别处理。
    // 注意：空数组的 every 恒为 true，必须显式要求两端都非空，否则「无未来方向」的普通线路会被误判为撤销线。
    const futureSuperset = futureStations.length > 0 && nowStations.length > 0 && nowStations.every((n) => futureSet.has(n));
    const nowSuperset = nowStations.length > 0 && futureStations.length > 0 && futureStations.every((n) => nowSet.has(n));
    let stationIds: string[];
    let futureStops: string[];
    let removedStops: string[];
    let futureStationIds: string[] | undefined;
    if (futureSuperset || nowStations.length === 0) {
      // 延伸线（未来 ⊇ 现在）或纯未来线路：用未来站序承载完整线位
      stationIds = futureStations.length ? futureStations : nowStations;
      futureStops = stationIds.filter((n) => !nowSet.has(n));
      removedStops = [];
    } else if (nowSuperset) {
      // 撤销线：现在 ⊇ 未来（未来撤销部分站）
      stationIds = nowStations;
      futureStops = [];
      removedStops = nowStations.filter((n) => !futureSet.has(n));
      if (futureStations.length) futureStationIds = futureStations;
    } else if (futureStations.length === 0) {
      // 无未来方向：普通线路（未来不变，不产生撤销站）；仅当整线标记未来取消时才整条撤销。
      stationIds = nowStations;
      futureStops = [];
      removedStops = repNow?.is_future_removed === true ? [...nowStations] : [];
    } else {
      const fFirst = futureStations[0];
      const fLast = futureStations[futureStations.length - 1];
      const nFirst = nowStations[0];
      const nLast = nowStations[nowStations.length - 1];
      if (fLast === nFirst) {
        // 未来在现在之前延伸（未来终点接现在起点）：拼接为完整线
        stationIds = [...futureStations, ...nowStations.slice(1)];
        futureStops = futureStations.filter((n) => !nowSet.has(n));
        removedStops = [];
      } else if (fFirst === nLast) {
        // 未来在现在之后延伸（未来起点接现在终点）
        stationIds = [...nowStations.slice(0, -1), ...futureStations];
        futureStops = futureStations.filter((n) => !nowSet.has(n));
        removedStops = [];
      } else {
        // 路由变更（如 13 号线拆分）：现在与未来路由不同，分别保存
        stationIds = nowStations;
        futureStops = futureStations.filter((n) => !nowSet.has(n));
        removedStops = nowStations.filter((n) => !futureSet.has(n));
        if (futureStations.length) futureStationIds = futureStations;
      }
    }

    const geo = (lo?.geometry as Record<string, unknown> | undefined) ?? {};
    const tracks = Array.isArray(geo.tracks) ? (geo.tracks as Record<string, unknown>[]) : [];
    const spans = Array.isArray(geo.spans) ? (geo.spans as Record<string, unknown>[]) : [];
    const isLoop = primary?.is_loop === true;

    // 运营数据（暂缓站、区间、快车、交路）优先取现在方向，否则退回未来方向。
    const ops = repNow ?? repFuture ?? (dirs[0] as Record<string, unknown> | undefined);
    const opsStations = stOf(ops);

    // 暂缓开通 / 临时停运站点：direction[].station[].status
    for (const st of opsStations) {
      const so = p.stations.find((x) => x.name === st);
      if (!so || so.status) continue;
      const dirSt = (ops?.station as Record<string, unknown>[] | undefined)?.find((x) => String(x?.name) === st);
      const status = dirSt?.status as string | undefined;
      if (status === 'pending' || status === 'deferred' || status === 'closed') so.status = status as StationStatus;
    }

    // 地上地下区间：direction[].segment_types = [{ from, to, type }]
    const segTypes = Array.isArray(ops?.segment_types) ? (ops.segment_types as Record<string, unknown>[]) : [];
    const typeOf = (a: string, b: string): SegmentType | undefined => {
      const t = segTypes.find((x) => x?.from === a && x?.to === b);
      const v = t?.type as string | undefined;
      return v === 'surface' || v === 'elevated' || v === 'underground' ? (v as SegmentType) : undefined;
    };

    // 由轨道里程（spans）+ 站序生成可编辑的站间段与整线折线；
    // 若 JSON 内已有编辑器保存的 segments（含控制点 pts），优先直接还原，避免几何信息在往返中丢失。
    const trackGeom = buildTrackGeometry(tracks, spans, stationIds, isLoop, typeOf);
    const geometry = trackGeom.geometry;
    const segments = parseEditorSegments(lo?.segments) ?? trackGeom.segments;
    // 改线/撤销线路：未来方向单独建段，供未来模式渲染。
    let futureSegments = parseEditorSegments(lo?.future_segments);
    if (!futureSegments && futureStationIds) {
      futureSegments = buildTrackGeometry(tracks, spans, futureStationIds, isLoop, typeOf).segments;
    }

    const strArr = (v: unknown): string[] | undefined => {
      if (!Array.isArray(v)) return undefined;
      const a = (v as unknown[]).map(String).filter(Boolean);
      return a.length ? a : undefined;
    };
    const line: Line = {
      id,
      name: String(lo?.name ?? id),
      color: String(lo?.color ?? '#888888'),
      station_ids: stationIds,
      geometry,
      whole_interp: lo?.whole_interp === true ? true : undefined,
      open_year: typeof lo?.open_year === 'number' ? lo.open_year : null,
      is_future: nowDirs.length === 0 && futDirs.length > 0,
      is_future_removed: futDirs.length === 0 && repNow?.is_future_removed === true,
      is_fast: ops?.is_fast === true,
      is_loop: isLoop,
      english_name: lo?.english_name != null ? String(lo.english_name) : undefined,
      city: lo?.city != null ? String(lo.city) : undefined,
      maxspeed: lo?.maxspeed != null ? Number(lo.maxspeed) : undefined,
      formation: strArr(lo?.formation),
      power_kw: lo?.power_kw != null ? Number(lo.power_kw) : undefined,
      brake: lo?.brake != null ? Number(lo.brake) : undefined,
      special: lo?.special === true,
      disabled: lo?.disabled === true,
      pending: strArr(lo?.pending),
      image: typeof lo?.image === 'string' ? lo.image : undefined,
      link: strArr(lo?.link),
      resource_links: strArr(lo?.resource_links),
      fare_system: lo?.fare_system != null ? String(lo.fare_system) : undefined,
    };
    if (futureStops.length) line.future_stops = futureStops;
    if (removedStops.length) line.removed_stops = removedStops;
    if (futureStationIds) line.future_station_ids = futureStationIds;
    if (futureSegments) line.future_segments = futureSegments;
    if (segments) line.segments = segments;
    const express = Array.isArray(ops?.express_stops) ? (ops.express_stops as unknown[]).map(String).filter(Boolean) : [];
    if (express.length) line.express_stops = express;
    const routings = parseRoutings(ops);
    if (routings) line.routings = routings;
    p.lines.push(line);
  }

  // 换乘关系：缺省 transfer_type 按站厅换乘 HALL 处理
  for (const t of raw.transfers ?? []) {
    const station = String(t?.station ?? '');
    const from = String(t?.from ?? '');
    const to = String(t?.to ?? '');
    if (!station || !from || !to) continue;
    p.transfers!.push({
      station,
      from,
      to,
      transfer_type: String(t?.type ?? 'HALL'),
      ...(t?.time != null ? { time: Number(t.time) } : {}),
      ...(t?.fare_mode === 'split' || t?.fare_mode === 'continuous'
        ? { fare_mode: t.fare_mode } : {}),
    });
  }

  // 票价体系（完整导入：分段、线性延伸、换乘优惠、特殊线路、封顶、多票制）
  const price = raw.price as Record<string, unknown> | undefined;
  if (price && typeof price === 'object') {
    const parseSegs = (v: unknown): FareSegment[] =>
      Array.isArray(v)
        ? (v as Record<string, unknown>[]).map((x) => ({
            rangeStart: Number(x?.rangeStart ?? 0),
            rangeEnd: Number(x?.rangeEnd ?? 0),
            fare: Number(x?.fare ?? 0),
          }))
        : [];
    const le = price.linearExtension as Record<string, unknown> | undefined;
    const td = price.transferDiscount as Record<string, unknown> | undefined;
    const linearExtension: LinearExtension | undefined = le
      ? { threshold: Number(le.threshold ?? 0), baseFare: Number(le.baseFare ?? 0), ratePerKm: Number(le.ratePerKm ?? 0) }
      : undefined;
    const transferDiscount: TransferDiscount | undefined = td
      ? { enabled: Boolean(td.enabled), discount_amount: Number(td.discount_amount ?? 0), time_limit_minutes: Number(td.time_limit_minutes ?? 0) }
      : undefined;
    const specialLines: SpecialLineFare[] = Array.isArray(price.specialLines)
      ? (price.specialLines as Record<string, unknown>[]).map((x) => {
          const seg = x?.segment as Record<string, unknown> | undefined;
          return {
            line: String(x?.line ?? ''),
            all: Boolean(x?.all),
            fare: Number(x?.fare ?? 0),
            segment: seg ? { from: String(seg.from ?? ''), to: String(seg.to ?? '') } : undefined,
          };
        })
      : [];
    const systems: FareSystem[] = Array.isArray(price.systems)
      ? (price.systems as Record<string, unknown>[]).map((x) => {
          const sLe = x?.linearExtension as Record<string, unknown> | undefined;
          const sys: FareSystem = {
            id: String(x?.id ?? ''),
            name: String(x?.name ?? ''),
            mode: String(x?.mode ?? 'ladder'),
            combine: Boolean(x?.combine),
          };
          const sSegs = parseSegs(x?.segments);
          if (sSegs.length) sys.segments = sSegs;
          if (sLe) sys.linearExtension = { threshold: Number(sLe.threshold ?? 0), baseFare: Number(sLe.baseFare ?? 0), ratePerKm: Number(sLe.ratePerKm ?? 0) };
          if (x?.baseFare != null) sys.baseFare = Number(x.baseFare);
          if (x?.ratePerKm != null) sys.ratePerKm = Number(x.ratePerKm);
          if (x?.minFare != null) sys.minFare = Number(x.minFare);
          if (x?.roundTo != null) sys.roundTo = Number(x.roundTo);
          if (x?.note != null) sys.note = String(x.note);
          return sys;
        })
      : [];
    p.fare = {
      currency: String(price.currency ?? 'CNY'),
      pricingType: String(price.pricingType ?? 'distance'),
      default_fare: Number(price.default_fare ?? 2),
      segments: parseSegs(price.segments),
      linearExtension,
      transferDiscount,
      specialLines,
      fare_cap: Number(price.fare_cap ?? 0),
      systems,
      mergeAcrossSystems: Boolean(price.mergeAcrossSystems),
    };
  }

  // 拥挤度规则（按方向 id，如 B2_0）
  const crowdRaw = Array.isArray(raw.crowd_rules) ? (raw.crowd_rules as Record<string, unknown>[]) : [];
  const crowdRules: CrowdRule[] = [];
  for (const cr of crowdRaw) {
    const id = String(cr?.id ?? '');
    if (!id) continue;
    const periods: CrowdPeriod[] = Array.isArray(cr?.periods)
      ? (cr.periods as Record<string, unknown>[]).map((p) => {
          const item: CrowdPeriod = {
            from: String(p?.from ?? ''),
            to: String(p?.to ?? ''),
            factor: Number(p?.factor ?? 1),
          };
          if (Array.isArray(p?.days)) item.days = (p.days as unknown[]).map(String).filter(Boolean);
          return item;
        })
      : [];
    crowdRules.push({ id, periods });
  }
  if (crowdRules.length) p.crowd_rules = crowdRules;

  return p;
}

// ---------- 可编辑区间台账（导出时随 JSON 保存，导入时优先还原控制点） ----------

/**
 * 解析线路 JSON 中的可编辑区间台账（a / b / curve / pts / type）。
 * 编辑器保存时把 segments 一并写入 JSON，重新打开时优先使用，避免只靠 tracks + spans 反推而丢失控制点；
 * 导入 MetroAndroid 原生地图（无此字段）返回 undefined，继续走里程切片还原。
 * @param v 线路 JSON 中的 segments / future_segments 字段
 * @returns 区间数组；字段缺失或无效时返回 undefined
 */
function parseEditorSegments(v: unknown): LineSegment[] | undefined {
  if (!Array.isArray(v) || !v.length) return undefined;
  const out: LineSegment[] = [];
  for (const item of v) {
    const o = item as Record<string, unknown>;
    const a = o?.a != null ? String(o.a) : '';
    const b = o?.b != null ? String(o.b) : '';
    if (!a || !b) continue;
    const seg: LineSegment = {
      a,
      b,
      curve: o.curve === 'straight' || o.curve === 'arc' ? o.curve : 'smooth',
    };
    if (Array.isArray(o.pts)) {
      const pts: [number, number][] = [];
      for (const p of o.pts as unknown[]) {
        if (Array.isArray(p) && p.length >= 2 && Number.isFinite(Number(p[0])) && Number.isFinite(Number(p[1]))) {
          pts.push([Number(p[0]), Number(p[1])]);
        }
      }
      if (pts.length) seg.pts = pts;
    }
    if (o.type === 'surface' || o.type === 'elevated' || o.type === 'underground') seg.type = o.type;
    out.push(seg);
  }
  return out.length ? out : undefined;
}

// ---------- 轨道几何（tracks + spans → 里程切片，同 MetroAndroid geometry.ts） ----------

/** 轨道轨迹及其累计里程索引：path 为原始折线，cd[i] 为起点到第 i 个顶点的里程（km）。 */
interface TrackGeo {
  id: string;
  path: [number, number][];
  cd: number[]; // 累计里程 km
  total: number;
}

/**
 * 解析 tracks 数组为 id → TrackGeo 的索引，同时预计算每个顶点的累计里程（km）。
 * 跳过缺少 id 或顶点数不足 2 的无效轨道。
 * @param tracks JSON 中的 tracks 原始数组
 * @returns 轨道 id 到几何对象的映射
 */
function buildTrackMap(tracks: Record<string, unknown>[]): Map<string, TrackGeo> {
  const m = new Map<string, TrackGeo>();
  for (const t of tracks) {
    const id = String(t?.id ?? '');
    const pathRaw = Array.isArray(t?.path) ? (t.path as unknown[][]) : [];
    const path = pathRaw
      .filter((pt) => Array.isArray(pt) && pt.length >= 2)
      .map((pt) => [Number(pt[0]), Number(pt[1])] as [number, number]);
    if (!id || path.length < 2) continue;
    const cd = [0];
    for (let i = 1; i < path.length; i++) {
      cd.push(cd[i - 1] + haversineM(path[i - 1][0], path[i - 1][1], path[i][0], path[i][1]) / 1000);
    }
    m.set(id, { id, path, cd, total: cd[cd.length - 1] });
  }
  return m;
}

/**
 * 在轨道上按累计里程插值取点：二分查找所在折线段后按比例线性插值。
 * @param t 轨道几何及其累计里程表
 * @param km 目标里程（km），越界时钳制到轨道首尾端点
 * @returns 该里程处的 [lon, lat] 坐标
 */
function trackPointAtKm(t: TrackGeo, km: number): [number, number] {
  const { path, cd } = t;
  if (km <= cd[0]) return path[0];
  if (km >= cd[cd.length - 1]) return path[path.length - 1];
  let lo = 0;
  let hi = cd.length - 1;
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if (cd[mid] <= km) lo = mid;
    else hi = mid;
  }
  const seg = cd[hi] - cd[lo];
  const frac = seg > 0 ? (km - cd[lo]) / seg : 0;
  return [
    path[lo][0] + (path[hi][0] - path[lo][0]) * frac,
    path[lo][1] + (path[hi][1] - path[lo][1]) * frac,
  ];
}

/**
 * 线性切片：fromKm → toKm（可反序）。
 * 返回两端插值点及区间内所有轨道顶点，保证折线形状与轨道一致。
 * @param t 轨道几何
 * @param fromKm 起始里程（km）
 * @param toKm 终止里程（km）；小于 fromKm 时结果反向
 * @returns 切片折线 [lon, lat][]
 */
function sliceLinear(t: TrackGeo, fromKm: number, toKm: number): [number, number][] {
  const { path, cd } = t;
  const rev = toKm < fromKm;
  const lo = Math.min(fromKm, toKm);
  const hi = Math.max(fromKm, toKm);
  const out: [number, number][] = [trackPointAtKm(t, lo)];
  for (let i = 0; i < path.length; i++) if (cd[i] > lo && cd[i] < hi) out.push(path[i]);
  out.push(trackPointAtKm(t, hi));
  if (rev) out.reverse();
  return out;
}

/**
 * 里程区间切片：环线首尾接缝走短边（对齐 MetroAndroid trackSlicePoints）。
 * 算法说明：环线站点分布在首尾相接的闭合轨道上，两站间的实际路径可能跨过 0/total 接缝。
 *   记 d = toKm - fromKm，总长 total：
 *   - d > total/2：逆时针方向跨度更短，走「fromKm → 0」再接「total → toKm」；
 *   - -d > total/2：顺时针方向跨度更短，走「fromKm → total」再接「0 → toKm」；
 *   - 其余情况直接线性切片；非环线始终线性切片。
 * 注意：两条分段切片在接缝处各有一个端点（0 与 total 位置重合），拼接时用 slice(1) 去重。
 * @param t 轨道几何
 * @param fromKm 起始里程（km）
 * @param toKm 终止里程（km）
 * @param isLoop 该轨道是否属于环线
 * @returns 沿轨道从 fromKm 到 toKm 的折线点列
 */
function sliceTrack(t: TrackGeo, fromKm: number, toKm: number, isLoop: boolean): [number, number][] {
  const total = t.total;
  const d = toKm - fromKm;
  if (isLoop && d > total / 2) {
    const a = sliceLinear(t, fromKm, 0);
    const b = sliceLinear(t, total, toKm);
    return a.concat(b.slice(1));
  }
  if (isLoop && -d > total / 2) {
    const a = sliceLinear(t, fromKm, total);
    const b = sliceLinear(t, 0, toKm);
    return a.concat(b.slice(1));
  }
  return sliceLinear(t, fromKm, toKm);
}

/**
 * 由 spans + 站序生成整线折线与可编辑站间段（B 样条控制点）。
 * 算法说明：
 *   - 按站序构造相邻站对（环线补末站→首站的闭合段）；
 *   - 每个站对查找 spans 中对应的里程区间，用 sliceTrack 从轨道切出该段折线；
 *     若 span 记录方向与实际站序相反则翻转点列；
 *   - 中间顶点经 Douglas–Peucker 抽稀（simplifyPath）后存入 LineSegment.pts 作为平滑曲线控制点；
 *   - 无对应 span（如未来延伸段无轨道数据）时保留无 pts 的站间段，由渲染层按站点坐标兜底连接。
 * @param tracks JSON 的 tracks 原始数组
 * @param spans JSON 的 spans 原始数组（from/to/from_km/to_km/track）
 * @param stationIds 该方向的完整站序
 * @param isLoop 是否环线（决定接缝走短边与闭合段）
 * @param typeOf 查某相邻站对建设方式（地上/地下/高架）的函数
 * @returns geometry 为整线渲染折线；segments 为站间段台账（无有效站对时不返回该字段）
 */
function buildTrackGeometry(
  tracks: Record<string, unknown>[],
  spans: Record<string, unknown>[],
  stationIds: string[],
  isLoop: boolean,
  typeOf: (a: string, b: string) => SegmentType | undefined,
): { geometry: [number, number][]; segments?: LineSegment[] } {
  const trackMap = buildTrackMap(tracks);
  const geometry: [number, number][] = [];
  const segments: LineSegment[] = [];
  // 相邻站对：普通线路 n-1 段；环线首尾不重复时额外补「末站 → 首站」闭合段。
  const pairs: [string, string][] = [];
  for (let i = 0; i + 1 < stationIds.length; i++) pairs.push([stationIds[i], stationIds[i + 1]]);
  if (isLoop && stationIds.length > 2 && stationIds[0] !== stationIds[stationIds.length - 1]) {
    pairs.push([stationIds[stationIds.length - 1], stationIds[0]]);
  }
  for (let pi = 0; pi < pairs.length; pi++) {
    const a = pairs[pi][0];
    const b = pairs[pi][1];
    const span = spans.find((s) => (s?.from === a && s?.to === b) || (s?.from === b && s?.to === a));
    const seg: LineSegment = { a, b, curve: 'smooth' };
    const t = typeOf(a, b);
    if (t) seg.type = t;
    if (span) {
      const tr = trackMap.get(String(span.track));
      if (tr) {
        let pts = sliceTrack(tr, Number(span.from_km), Number(span.to_km), isLoop);
        // span 记录的是反序（b→a），翻转回 a→b
        if (span.from === b) pts = pts.slice().reverse();
        if (geometry.length === 0) geometry.push(...pts);
        else geometry.push(...pts.slice(1));
        const inner = pts.slice(1, -1);
        if (inner.length) seg.pts = simplifyPath(inner);
      }
    }
    // 无对应 span（未来延伸段没有轨道数据，或数据缺该区间）时仍保留站间段，
    // 渲染按两端站点坐标连接（对齐 MetroAndroid 的 Hermite 兜底，不丢段）。
    segments.push(seg);
  }
  return { geometry, segments: segments.length ? segments : undefined };
}

/**
 * 解析交路（区间车）：[{ name, stations: [站名...] }]。
 * 过滤掉缺少名称或站序为空的条目；无有效交路时返回 undefined。
 */
function parseRoutings(d0: Record<string, unknown> | undefined): Routing[] | undefined {
  const arr = d0?.routings;
  if (!Array.isArray(arr) || !arr.length) return undefined;
  const out: Routing[] = [];
  for (const r of arr as Record<string, unknown>[]) {
    const name = String(r?.name ?? '');
    const stations = Array.isArray(r?.stations) ? (r.stations as unknown[]).map(String).filter(Boolean) : [];
    if (name && stations.length) out.push({ name, stations });
  }
  return out.length ? out : undefined;
}

/**
 * 取线路首末站名（用于方向起终点与换乘派生）。
 * @param l 线路
 * @returns [首站名, 末站名]；空站序时返回空字符串
 */
function lineEndpoints(l: Line): [string, string] {
  return [l.station_ids[0] ?? '', l.station_ids[l.station_ids.length - 1] ?? ''];
}

// ---------- 线路几何生成与删除站点后的区间重连 ----------

/**
 * 删除站点后自动连接前后相邻站，并保留原线路几何。
 *  把 `prev → name` 与 `name → next` 两段按原线形采样后拼接，抽稀成新段的转弯点，
 *  其余区间完全不动，因此整条线路的轨道形状与删除前一致（不塌缩成 prev→next 直线）。
 *  返回新的 segments；若原线路没有 segments 台账则返回 undefined。
 * 算法说明：
 *   1. 深拷贝 segments，避免修改入参；
 *   2. 在环形站序中定位被删站 name 的前驱 prev 与后继 next（普通线路端点无两侧邻站时跳过）；
 *   3. 分别对 prev→name、name→next 两段调用 curveLine 采样并按前进方向拼接；
 *   4. simplifyPath 抽稀后取内部点作为新段 prev→next 的 pts，用 straight 逐点穿过以贴合原轨迹；
 *   5. 用新段替换原两段并从台账中移除所有涉及 name 的残段。
 * @param segs 原站间段台账；undefined 表示该线路没有台账
 * @param ids 当前站序（含被删站）
 * @param name 被删除的站名
 * @param coordOf 按站名取坐标的函数（考虑每线平台坐标）
 * @param isLoop 是否环线（环线任意站被删都要连接两侧邻站）
 * @param epsilon 抽稀阈值（度），默认与导入轨道一致
 * @returns 重连后的新 segments 数组；原台账不存在时返回 undefined
 */
export function reconnectSegmentsAfterStationRemoval(
  segs: LineSegment[] | undefined,
  ids: string[],
  name: string,
  coordOf: (station: string) => [number, number],
  isLoop = false,
  epsilon = SIMPLIFY_EPS,
): LineSegment[] | undefined {
  if (!segs) return undefined;
  const out: LineSegment[] = segs.map((s) => ({
    ...s,
    pts: s.pts ? s.pts.map((p) => [p[0], p[1]] as [number, number]) : undefined,
  }));
  // 环线首尾站名相同时视为环形序列（去掉重复末站）；环线任一站被删都要连上两侧邻站
  const ring = isLoop && ids.length > 2 && ids[0] === ids[ids.length - 1] ? ids.slice(0, -1) : ids;
  const circular = isLoop;
  const findSeg = (a: string, b: string): number =>
    out.findIndex((s) => (s.a === a && s.b === b) || (s.a === b && s.b === a));
  const sampleSeg = (seg: LineSegment, from: string, to: string): [number, number][] => {
    const forward = seg.a === from && seg.b === to;
    const pts = seg.pts ? (forward ? seg.pts : [...seg.pts].reverse()) : [];
    return curveLine([coordOf(from), ...pts, coordOf(to)], seg.curve ?? 'smooth');
  };

  for (let i = 0; i < ring.length; i++) {
    if (ring[i] !== name) continue;
    const prev = i > 0 ? ring[i - 1] : circular ? ring[ring.length - 1] : undefined;
    const next = i + 1 < ring.length ? ring[i + 1] : circular ? ring[0] : undefined;
    if (!prev || !next || prev === name || next === name) continue;
    const j1 = findSeg(prev, name);
    const j2 = findSeg(name, next);
    if (j1 < 0 || j2 < 0 || j1 === j2) continue;
    const merged = sampleSeg(out[j1], prev, name).concat(sampleSeg(out[j2], name, next).slice(1));
    const simplified = simplifyPath(merged, epsilon); // 与导入轨道同一抽稀精度，忠实保留原曲线
    const inner = simplified.length > 2 ? simplified.slice(1, -1) : undefined;
    const c1 = out[j1];
    const c2 = out[j2];
    const replacement: LineSegment = {
      a: prev,
      b: next,
      // 有保留下来的几何点时用直线折线逐点穿过，最大程度贴合原轨道；否则沿用原线形
      curve: inner?.length ? 'straight' : (c1.curve ?? c2.curve ?? 'smooth'),
      ...(inner?.length ? { pts: inner } : {}),
      ...(c1.type ?? c2.type ? { type: c1.type ?? c2.type } : {}),
    };
    const lo = Math.min(j1, j2);
    const hi = Math.max(j1, j2);
    out.splice(hi, 1);
    out.splice(lo, 1, replacement);
  }
  return out.filter((s) => s.a !== name && s.b !== name);
}

/** 整线控制链节点：控制点坐标及其所属区间下标（用于把整线插值采样映射回段）。 */
export interface ControlChainNode {
  pt: Pt;
  /** 所属段下标（起点站对应第一段） */
  segIndex: number;
}

/** 整线控制链及各区间起止站在链中的节点下标（供整线插值后按段切分与套用地上/地下样式）。 */
export interface ControlChain {
  nodes: ControlChainNode[];
  /** 与 segs 等长；不可见段为 { start: -1, end: -1 } */
  segStations: { start: number; end: number }[];
}

/**
 * 按段序生成整线控制点链与段边界：起点站 + 每段 pts + 终点站，并标注每个控制点所属区间。
 * 站点坐标优先取该线的 platform_coords，缺省回退站点经纬度；相邻重合点（环线闭合重复站等）去重，
 * 避免零长度控制弦导致切线方向退化。
 * @param l 线路
 * @param coordOf 站名 → [经度, 纬度]
 * @param segs 参与生成的区间（缺省取 l.segments）
 * @param visible 可见性过滤（与渲染时间轴保持一致）
 * @returns 控制链节点与每段起止站下标
 */
export function lineControlChainInfo(
  l: Line,
  coordOf: (name: string) => Pt,
  segs: LineSegment[] = l.segments ?? [],
  visible?: (seg: LineSegment) => boolean,
): ControlChain {
  const nodes: ControlChainNode[] = [];
  const segStations: { start: number; end: number }[] = [];
  const push = (pt: Pt, segIndex: number): number => {
    const prev = nodes[nodes.length - 1];
    if (prev && Math.hypot(prev.pt[0] - pt[0], prev.pt[1] - pt[1]) < 1e-7) return nodes.length - 1;
    nodes.push({ pt: [pt[0], pt[1]], segIndex });
    return nodes.length - 1;
  };
  let lastB: string | null = null;
  segs.forEach((seg, i) => {
    if (visible && !visible(seg)) {
      segStations.push({ start: -1, end: -1 });
      return;
    }
    const start = seg.a !== lastB ? push(coordOf(seg.a), i) : nodes.length - 1;
    for (const pt of seg.pts ?? []) push(pt, i);
    const end = push(coordOf(seg.b), i);
    segStations.push({ start, end });
    lastB = seg.b;
  });
  return { nodes, segStations };
}

/** 取整线控制点链（节点数组），便捷包装见 lineControlChainInfo。 */
export function lineControlChain(
  l: Line,
  coordOf: (name: string) => Pt,
  segs: LineSegment[] = l.segments ?? [],
  visible?: (seg: LineSegment) => boolean,
): ControlChainNode[] {
  return lineControlChainInfo(l, coordOf, segs, visible).nodes;
}

/** 整线轨道采样折线及其区间边界，供渲染与导出 tracks/spans 共用，确保两者同源。 */
export interface LineGeometryDetail {
  /** 整线轨道采样点 [lon, lat][] */
  path: [number, number][];
  /** 每个区间在 path 中的采样下标范围与起止站名 */
  segRanges: { a: string; b: string; start: number; end: number; type?: SegmentType }[];
}

/**
 * 由站 + 段生成整线轨道折线及各区间采样边界。
 * 算法说明：
 *   - 整线控制点插值（whole_interp 或全平滑无 pts）：用整线三次 Hermite 插值（trackCurve）
 *     穿过全部站点与控制点：任一段加了控制点后其余段不会退回 2 点直线，起止切线分别沿首末控制弦，
 *     中间站取相邻弦角平分线，站点与控制点均精确落在轨道上，弯道自然圆顺；
 *     借助 trackCurveSampleIndex 把控制链节点下标精确映射回采样点下标；
 *   - 其余情形（含导入地图的实测轨道 pts、直线/圆弧）按段调用 curveLine，
 *     相邻段衔接处去掉重复的首点（curve.slice(1)），保留原轨道几何与线形语义；
 *   - 站点坐标优先取该线的 platform_coords，缺省回退站点经纬度；
 *   - 无 segments 时依次退回缓存的 geometry，最后按 station_ids 站序直连。
 * @param l 线路
 * @param stationMap 站名 → 站点映射，或直接给出站名 → 坐标的函数
 * @param segs 参与生成的区间（缺省取 l.segments）
 * @returns 整线折线与区间采样边界；点数不足 2 时 path 为空数组
 */
export function lineGeometryDetail(
  l: Line,
  stationMap: Map<string, Station> | ((name: string) => Pt),
  segs: LineSegment[] = l.segments ?? [],
): LineGeometryDetail {
  const coordOf: (name: string) => Pt = typeof stationMap === 'function'
    ? stationMap
    : (name) => {
        const s = stationMap.get(name);
        if (!s) return [0, 0];
        const pc = s.platform_coords?.[l.id];
        return pc && pc.length >= 2 ? [pc[0], pc[1]] : [s.lon, s.lat];
      };
  // 有区间台账（segments 已定义）时以 segments 为准；删中间站已重连前后站并保留原几何
  if (segs !== undefined) {
    if (!segs.length) return { path: [], segRanges: [] };
    // 全部为平滑线形即允许整线插值（地上/地下样式只影响显示，不阻断插值）
    const allSmooth = segs.every((s) => (s.curve ?? 'smooth') === 'smooth');
    // 编辑器整线插值：有控制点也走整线插值；兼容旧数据全平滑无 pts 的情形
    const wholeInterp = allSmooth && (l.whole_interp === true || segs.every((s) => !(s.pts && s.pts.length)));
    if (wholeInterp) {
      const chain = lineControlChainInfo(l, coordOf, segs);
      const ctrl = chain.nodes.map((n) => n.pt);
      const sample = trackCurveSampleIndex(ctrl);
      const path = trackCurve(ctrl);
      const segRanges: LineGeometryDetail['segRanges'] = [];
      segs.forEach((seg, i) => {
        const st = chain.segStations[i];
        if (!st || st.start < 0 || st.end < 0) return;
        segRanges.push({ a: seg.a, b: seg.b, start: sample[st.start], end: sample[st.end], type: seg.type });
      });
      return { path, segRanges };
    }
    const path: [number, number][] = [];
    const segRanges: LineGeometryDetail['segRanges'] = [];
    for (let i = 0; i < segs.length; i++) {
      const seg = segs[i];
      const ctrl: Pt[] = [coordOf(seg.a), ...(seg.pts ?? []), coordOf(seg.b)];
      const curve = curveLine(ctrl, seg.curve ?? 'smooth');
      const start = path.length ? path.length - 1 : 0;
      path.push(...(i === 0 ? curve : curve.slice(1)));
      segRanges.push({ a: seg.a, b: seg.b, start, end: path.length - 1, type: seg.type });
    }
    return { path: path.length >= 2 ? path : [], segRanges };
  }
  const path = l.geometry.length >= 2
    ? l.geometry
    : l.station_ids.map((n) => coordOf(n) as [number, number]);
  return { path, segRanges: [] };
}

/** 由站 + 段生成整线渲染折线，便捷包装见 lineGeometryDetail。 */
export function lineGeometry(l: Line, stationMap: Map<string, Station>): [number, number][] {
  return lineGeometryDetail(l, stationMap).path;
}

// ---------- 与 MetroAndroid map.js 对齐的线路级轨道里程 ----------

/**
 * 两点间球面大圆距离（km），与 MetroAndroid map.js 的 kmBetweenLonLat 完全同口径。
 * 地球半径取 6371.0088 km，避免导出 spans.from_km/to_km 与渲染端累计里程产生偏差。
 */
function kmBetweenLonLat(a: Pt, b: Pt): number {
  const r = 6371.0088;
  const p1 = (a[1] * Math.PI) / 180;
  const p2 = (b[1] * Math.PI) / 180;
  const dp = p2 - p1;
  const dl = ((b[0] - a[0]) * Math.PI) / 180;
  const h = Math.sin(dp / 2) ** 2 + Math.cos(p1) * Math.cos(p2) * Math.sin(dl / 2) ** 2;
  return 2 * r * Math.asin(Math.min(1, Math.sqrt(h)));
}

/** 计算轨道折线上每个顶点处的累计里程（km），与 map.js 的 trackCumKm 同口径。 */
function trackCumKm(path: Pt[]): number[] {
  const cd = [0];
  for (let i = 1; i < path.length; i++) cd.push(cd[i - 1] + kmBetweenLonLat(path[i - 1], path[i]));
  return cd;
}

/** 在折线指定下标区间内查找距离目标坐标最近的顶点下标。 */
function nearestIndexRange(path: Pt[], target: Pt, lo: number, hi: number): number {
  const from = Math.max(0, Math.min(lo, hi));
  const to = Math.min(path.length - 1, Math.max(lo, hi));
  let best = from;
  let bestD = Infinity;
  for (let i = from; i <= to; i++) {
    const d = (path[i][0] - target[0]) ** 2 + (path[i][1] - target[1]) ** 2;
    if (d < bestD) { bestD = d; best = i; }
  }
  return best;
}

/**
 * 按 MetroAndroid map.js 的轨道切片口径生成线路级 spans。
 * 每个相邻站对写入正反两条 span，from_km / to_km 为站点在整线 tracks[0].path 上的精确累计里程，
 * 使 map.js 的 trackSlicePoints 能直接切片出编辑后的原样插值曲线，无需改动地图代码。
 * @param detail 整线轨道折线与区间采样边界
 * @param sequences 各方向站序（现在正向/反向、未来正向/反向）
 * @param coordOf 站名 → [lon, lat]
 * @param isLoop 是否为环线；环线需补首尾闭合区间的 span，与 map.js 自动追加的闭合段对齐
 * @returns 可直接写入 lineInfo.geometry.spans 的区间数组
 */
function lineGeometrySpans(
  detail: LineGeometryDetail,
  sequences: string[][],
  coordOf: (name: string) => Pt,
  isLoop: boolean,
): Record<string, unknown>[] {
  const path = detail.path;
  if (path.length < 2) return [];
  const cum = trackCumKm(path);
  const ranges = detail.segRanges;
  const spans: Record<string, unknown>[] = [];
  const seen = new Set<string>();
  const push = (from: string, to: string, fkm: number, tkm: number) => {
    for (const [a, b, ka, kb] of [
      [from, to, fkm, tkm],
      [to, from, tkm, fkm],
    ] as const) {
      const key = a + '|' + b;
      if (seen.has(key)) continue;
      seen.add(key);
      spans.push({
        track: 'T1',
        from: a,
        to: b,
        from_km: Math.round(ka * 1e6) / 1e6,
        to_km: Math.round(kb * 1e6) / 1e6,
      });
    }
  };
  for (const rawSeq of sequences) {
    // 环线站序不重复首站，补上首站形成闭合区间，与 map.js 的 isLoop 首尾线段一致
    const seq = isLoop && rawSeq.length > 2 && rawSeq[0] !== rawSeq[rawSeq.length - 1]
      ? [...rawSeq, rawSeq[0]]
      : rawSeq;
    if (seq.length < 2) continue;
    // 依据站序与区间台账的同向/反向匹配数决定行走方向
    let fwd = 0;
    let rev = 0;
    for (let i = 0; i + 1 < seq.length; i++) {
      const r = ranges.find((x) =>
        (x.a === seq[i] && x.b === seq[i + 1]) || (x.a === seq[i + 1] && x.b === seq[i]));
      if (!r) continue;
      if (r.a === seq[i] && r.b === seq[i + 1]) fwd++;
      else rev++;
    }
    const ordered = rev > fwd ? [...ranges].reverse() : ranges;
    let cursor = 0;
    let prevIdx = -1;
    let desc = false;
    for (let i = 0; i + 1 < seq.length; i++) {
      const a = seq[i];
      const b = seq[i + 1];
      let ka: number | undefined;
      let kb: number | undefined;
      for (let k = cursor; k < ordered.length; k++) {
        const r = ordered[k];
        if (r.a === a && r.b === b) { ka = cum[r.start]; kb = cum[r.end]; cursor = k + 1; break; }
        if (r.a === b && r.b === a) { ka = cum[r.end]; kb = cum[r.start]; cursor = k + 1; break; }
      }
      if (ka === undefined || kb === undefined) {
        // 台账缺失或未来方向站序与台账不同：在整线折线上按坐标单调吸附定位站位
        const ia: number = prevIdx < 0
          ? nearestIndexRange(path, coordOf(a), 0, path.length - 1)
          : nearestIndexRange(path, coordOf(a), desc ? 0 : prevIdx, desc ? prevIdx : path.length - 1);
        const ib: number = nearestIndexRange(path, coordOf(b), desc ? 0 : ia, desc ? ia : path.length - 1);
        desc = ib < ia;
        ka = cum[ia];
        kb = cum[ib];
        prevIdx = ib;
      } else {
        prevIdx = -1;
      }
      push(a, b, ka, kb);
    }
  }
  return spans;
}

/**
 * 生成某条线路一个方向的站点序列（含 next 距离 km）。
 * next 为本站到下一站的沿轨道距离（保留 3 位小数），终点站为 null；dwell_time 由 JSON 约定占位为 null。
 * @param project 所属项目（取 key_city）
 * @param l 线路
 * @param stationMap 站名 → 站点映射
 * @param names 该方向的站序
 * @param reverse 是否反向输出站序
 * @param stationKm 站名 → 整线轨道累计里程（km），用于与 spans 对齐 next 距离
 * @returns 导出 JSON 所需的站点条目数组
 */
function directionStations(
  project: Project,
  l: Line,
  stationMap: Map<string, Station>,
  names: string[],
  reverse: boolean,
  stationKm?: Map<string, number>,
): Record<string, unknown>[] {
  const seq = reverse ? [...names].reverse() : names;
  return seq.map((n, i) => {
    const s = stationMap.get(n);
    const lon = s?.lon ?? 0;
    const lat = s?.lat ?? 0;
    let next: number | null = null;
    if (i + 1 < seq.length) {
      const ns = stationMap.get(seq[i + 1]);
      const ka = stationKm?.get(n);
      const kb = stationKm?.get(seq[i + 1]);
      if (ka != null && kb != null) {
        next = Math.round(Math.abs(kb - ka) * 1000) / 1000;
      } else if (ns) {
        const distM = l.geometry.length >= 2 ? pathDistanceM(l.geometry, lon, lat, ns.lon, ns.lat) : haversineM(lon, lat, ns.lon, ns.lat);
        next = Math.round((distM / 1000) * 1000) / 1000;
      }
    }
    return { name: n, next, dwell_time: null, city: project.key_city };
  });
}

/**
 * 导出 JSON 的默认换乘类型表（同台 / 节点 / 站厅 / 通道 / 出站 / 暂缓等）及其标准步行耗时。
 * MetroEditor 读取 transfers[].type 时依赖这些预置 id。
 */
function defaultTransferTypes(): Record<string, unknown>[] {
  return [
    { id: 'SAME', name: '同台换乘', time: 120, status: 'OPERATING', security_check: false },
    { id: 'STAIR', name: '节点换乘', time: 180, status: 'OPERATING', security_check: false },
    { id: 'HALL', name: '站厅换乘', time: 240, status: 'OPERATING', security_check: false },
    { id: 'CHANNEL', name: '通道换乘', time: 300, status: 'OPERATING', security_check: false },
    { id: 'CHANNEL_LONG', name: '长距离通道换乘', time: 600, status: 'OPERATING', security_check: false },
    { id: 'CHANNEL_LONG_LONG', name: '长长距离通道换乘', time: 840, status: 'OPERATING', security_check: false },
    { id: 'OUT', name: '出站换乘', time: 600, status: 'OUT_STATION', security_check: false },
    { id: 'OUT_STATION', name: '出站换乘', time: 600, status: 'OUT_STATION', security_check: false },
    { id: 'OUT_LONG', name: '长距离出站换乘', time: 900, status: 'OUT_STATION', security_check: false },
    { id: 'PENDING', name: '暂缓开通换乘', time: 300, status: 'PENDING', security_check: false },
  ];
}

/** 取本地日期字符串 YYYY-MM-DD，用于导出 JSON 的 update_date 字段。 */
function todayStr(): string {
  const d = new Date();
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

// ---------- 导出为 MetroEditor / MetroAndroid JSON ----------

/**
 * 把编辑器 Project 导出为 MetroEditor 兼容的完整 JSON。
 * 算法说明：
 *   1. 站点：为每站生成所属线路的起终点方向列表 lines、各线平台坐标 platform_coords，并回写状态与无障碍；
 *   2. 线路：由 station_ids / future_stops / removed_stops 拆出现在与未来方向（各含正反两方向），
 *      写入 segment_types、routings、express_stops，并以 lineGeometryDetail 生成单轨 tracks 路径与
 *      同口径的 spans 里程区间，使 MetroAndroid map.js 无需改动代码即可原样渲染插值曲线；
 *   3. 换乘：保留显式 transfers 并去重，再为共享同一站点的线路两两自动派生站厅换乘；
 *   4. 其余运营参数、票价、拥挤度等按 MetroEditor 默认结构补齐后输出。
 * 注意：未设置的数值/数组字段会写入 MetroEditor 约定的默认值（如 open_year=2020、maxspeed=80）。
 * @param p 编辑器项目
 * @returns 可直接序列化落盘的完整地图 JSON 对象
 */
export function exportMetro(p: Project): Record<string, unknown> {
  const stationMap = new Map(p.stations.map((s) => [s.name, s]));

  // 站点导出：所属线路方向、平台坐标、别名链接、状态与无障碍信息
  const stationsJson = p.stations.map((s) => {
    const linesList: { id: string; start: string; end: string }[] = [];
    const seen = new Set<string>();
    for (const l of p.lines) {
      if (!l.station_ids.includes(s.name)) continue;
      const [start, end] = lineEndpoints(l);
      for (const [a, b] of [
        [start, end],
        [end, start],
      ] as const) {
        const key = `${l.id}|${a}|${b}`;
        if (!seen.has(key)) {
          seen.add(key);
          linesList.push({ id: l.id, start: a, end: b });
        }
      }
    }
    const platformCoords: Record<string, [number, number]> = {};
    for (const l of p.lines) {
      if (!l.station_ids.includes(s.name)) continue;
      const pc = s.platform_coords?.[l.id];
      platformCoords[l.id] = pc && pc.length >= 2 ? [pc[0], pc[1]] : [s.lon, s.lat];
    }
    return {
      name: s.name,
      lon: s.lon,
      lat: s.lat,
      city: s.city || p.key_city,
      otherNames: s.otherNames ?? [],
      lines: linesList,
      link: s.link ?? [],
      platform_coords: platformCoords,
      ...(s.status ? { status: s.status } : {}),
      ...(s.accessibility ? { accessibility: s.accessibility } : {}),
    };
  });

  // 线路导出：方向拆分（现在/未来、正向/反向）与轨道折线
  const linesJson: Record<string, Record<string, unknown>> = {};
  for (const l of p.lines) {
    // 站点状态（暂缓开通等）回写
    const withStatus = (arr: Record<string, unknown>[]) =>
      arr.map((x) => {
        const s = stationMap.get(String(x?.name ?? ''));
        return s?.status ? { ...x, status: s.status } : x;
      });
    const detail = lineGeometryDetail(l, stationMap);
    const tracksPath = detail.path;
    const coordOf = (name: string): Pt => {
      const s = stationMap.get(name);
      if (!s) return [0, 0];
      const pc = s.platform_coords?.[l.id];
      return pc && pc.length >= 2 ? [pc[0], pc[1]] : [s.lon, s.lat];
    };
    const cum = trackCumKm(tracksPath);
    const stationKm = new Map<string, number>();
    for (const r of detail.segRanges) {
      if (!stationKm.has(r.a)) stationKm.set(r.a, cum[r.start]);
      stationKm.set(r.b, cum[r.end]);
    }
    // 地上地下区间：由 segments 生成 segment_types（双向）
    const segTypes: Record<string, unknown>[] = [];
    for (const seg of l.segments ?? []) {
      if (!seg.type || seg.type === 'underground') continue;
      segTypes.push({ from: seg.a, to: seg.b, type: seg.type });
      segTypes.push({ from: seg.b, to: seg.a, type: seg.type });
    }
    const express = l.express_stops ?? [];
    const routings = (l.routings ?? []).map((r) => ({ name: r.name, stations: r.stations }));
    const dir = (
      idSuffix: string,
      s: string,
      e: string,
      st: Record<string, unknown>[],
      isFuture: boolean,
      isFutureRemoved: boolean,
      names: string[],
    ) => ({
      id: `${l.id}_${idSuffix}`,
      start: s,
      end: e,
      is_loop: l.is_loop ?? (names.length > 2 && names[0] === names[names.length - 1]),
      is_fast: l.is_fast ?? false,
      direction_type: '',
      station: st,
      routings,
      express_stops: express,
      is_future: isFuture,
      is_future_removed: isFutureRemoved,
      connect_station: null,
      via_directions: [],
      segment_types: segTypes,
      waypoints: [],
    });

    let directionArr: Record<string, unknown>[];
    const futureStops = new Set(l.future_stops ?? []);
    const removedStops = new Set(l.removed_stops ?? []);
    const nowNames = l.station_ids.filter((n) => !futureStops.has(n));
    const futureNames = l.future_station_ids ?? l.station_ids.filter((n) => !removedStops.has(n));
    // 按所有方向站序生成线路级 spans，与 tracks[0].path 的累计里程严格对齐
    const sequences = (futureStops.size > 0 || removedStops.size > 0) && nowNames.length > 0
      ? [nowNames, [...nowNames].reverse(), futureNames, [...futureNames].reverse()]
      : [l.station_ids, [...l.station_ids].reverse()];
    const isLoop = l.is_loop ?? (l.station_ids.length > 2 && l.station_ids[0] === l.station_ids[l.station_ids.length - 1]);
    const spans = lineGeometrySpans(detail, sequences, coordOf, isLoop);
    if ((futureStops.size > 0 || removedStops.size > 0) && nowNames.length > 0) {
      // 部分开通 / 改线线路：现在方向（is_future_removed） + 未来方向（is_future）
      const [ns, ne] = [nowNames[0], nowNames[nowNames.length - 1]];
      const [fs, fe] = [futureNames[0], futureNames[futureNames.length - 1]];
      directionArr = [
        dir('0', ns, ne, withStatus(directionStations(p, l, stationMap, nowNames, false, stationKm)), false, true, nowNames),
        dir('1', ne, ns, withStatus(directionStations(p, l, stationMap, nowNames, true, stationKm)), false, true, nowNames),
        dir('2', fs, fe, withStatus(directionStations(p, l, stationMap, futureNames, false, stationKm)), true, false, futureNames),
        dir('3', fe, fs, withStatus(directionStations(p, l, stationMap, futureNames, true, stationKm)), true, false, futureNames),
      ];
    } else {
      const [start, end] = lineEndpoints(l);
      const isF = l.is_future ?? false;
      const isR = l.is_future_removed ?? false;
      directionArr = [
        dir('0', start, end, withStatus(directionStations(p, l, stationMap, l.station_ids, false, stationKm)), isF, isR, l.station_ids),
        dir('1', end, start, withStatus(directionStations(p, l, stationMap, l.station_ids, true, stationKm)), isF, isR, l.station_ids),
      ];
    }

    linesJson[l.id] = {
      name: l.name,
      english_name: l.english_name ?? '',
      city: l.city || p.key_city,
      color: l.color,
      open_year: l.open_year ?? 2020,
      maxspeed: l.maxspeed ?? 80,
      formation: l.formation ?? ['6B'],
      power_kw: l.power_kw ?? null,
      brake: l.brake ?? null,
      special: l.special ?? false,
      disabled: l.disabled ?? false,
      pending: l.pending ?? [],
      image: l.image ?? null,
      link: l.link ?? [],
      resource_links: l.resource_links ?? [],
      direction: directionArr,
      fare_system: l.fare_system ?? 'metro',
      // 线路级几何同时写入 tracks 与 spans：MetroAndroid map.js 的 trackSlicePoints 直接按此还原插值曲线
      geometry: { tracks: [{ id: 'T1', path: tracksPath }], spans },
      // 一并保存可编辑区间台账（含控制点 / 线形 / 地上地下类型），避免保存后重新打开丢失几何
      ...(l.segments ? { segments: l.segments } : {}),
      ...(l.future_segments ? { future_segments: l.future_segments } : {}),
      ...(l.whole_interp ? { whole_interp: true } : {}),
    };
  }

  // 换乘：显式 + 共享站自动派生
  const transfers: Record<string, unknown>[] = [];
  const seenTransfer = new Set<string>();
  for (const t of p.transfers ?? []) {
    const key = `${t.station}|${t.from}|${t.to}`;
    if (!seenTransfer.has(key)) {
      seenTransfer.add(key);
      transfers.push({
        station: t.station,
        from: t.from,
        to: t.to,
        type: t.transfer_type || 'HALL',
        time: t.time != null ? t.time : 240,
        ...(t.fare_mode ? { fare_mode: t.fare_mode } : {}),
      });
    }
  }
  for (const s of p.stations) {
    const lineIds = p.lines.filter((l) => l.station_ids.includes(s.name)).map((l) => l.id).sort();
    for (let i = 0; i < lineIds.length; i++) {
      for (let j = i + 1; j < lineIds.length; j++) {
        const key = `${s.name}|${lineIds[i]}|${lineIds[j]}`;
        if (!seenTransfer.has(key)) {
          seenTransfer.add(key);
          transfers.push({ station: s.name, from: lineIds[i], to: lineIds[j], type: 'HALL', time: 240 });
        }
      }
    }
  }

  // 票价与拥挤度等顶层字段直接透传（缺省时使用 MetroEditor 默认阶梯票价）
  // 票价默认采用 0-6km 2 元、6-12km 3 元、12-18km 4 元、18km 以上 5 元的阶梯价
  return {
    key_city: p.key_city,
    author: p.author || '小兔糖糖_OvO',
    version: p.version || 'V1.0',
    create_date: '',
    update_date: todayStr(),
    other_cities: p.other_cities ?? [],
    operation_params: {
      inner_transfer_time: 300,
      out_station_transfer_time: 900,
      dwell_time: 45,
      entry_time: 120,
      avg_board_time: 3,
    },
    price: {
      currency: p.fare?.currency ?? 'CNY',
      pricingType: p.fare?.pricingType ?? 'distance',
      default_fare: p.fare?.default_fare ?? 2,
      segments: p.fare?.segments?.length
        ? p.fare.segments
        : [
            { rangeStart: 0, rangeEnd: 6, fare: 2 },
            { rangeStart: 6, rangeEnd: 12, fare: 3 },
            { rangeStart: 12, rangeEnd: 18, fare: 4 },
            { rangeStart: 18, rangeEnd: 200, fare: 5 },
          ],
      linearExtension: p.fare?.linearExtension ?? { threshold: 96, baseFare: 12, ratePerKm: 0.1 },
      transferDiscount: p.fare?.transferDiscount ?? { enabled: false, discount_amount: 0, time_limit_minutes: 0 },
      specialLines: p.fare?.specialLines ?? [],
      fare_cap: p.fare?.fare_cap ?? 0,
      systems: p.fare?.systems?.length
        ? p.fare.systems
        : [{ id: 'metro', name: '地铁', mode: 'ladder', combine: true, note: '' }],
      mergeAcrossSystems: p.fare?.mergeAcrossSystems ?? false,
    },
    transfer_types: p.transfer_types?.length ? p.transfer_types : defaultTransferTypes(),
    out_station_transfers: p.out_station_transfers ?? [],
    operator_companies: [],
    stations: stationsJson,
    lines: linesJson,
    transfers,
    open_times: [],
    headway_rules: [],
    crowd_rules: p.crowd_rules ?? [],
    dwell_rules: [],
    speed_limits: [],
    special_line_rules: [],
    virtual_transfers: p.virtual_transfers ?? [],
    station_modes: [],
    depots: [],
    labels: [],
    zones: [],
    run_time_calibration: null,
    basemap: null,
    background: p.background ?? {},
  };
}

/** 重新导出模型类型，方便调用方仅从 metro 模块获取导入导出相关类型。 */
export type { Line, Project, Station, Transfer };
