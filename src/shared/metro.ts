// MetroEditor / MetroAndroid 地图 JSON 的导入与导出（纯 TS，前后端共用）。

import { curveLine, type Pt } from './curves';
import { simplifyPath } from './fit';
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

/** 两点间球面距离（米），Haversine 公式。 */
export function haversineM(lon1: number, lat1: number, lon2: number, lat2: number): number {
  const r = 6371000;
  const dLat = ((lat2 - lat1) * Math.PI) / 180;
  const dLon = ((lon2 - lon1) * Math.PI) / 180;
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos((lat1 * Math.PI) / 180) * Math.cos((lat2 * Math.PI) / 180) * Math.sin(dLon / 2) ** 2;
  return 2 * r * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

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

/** 沿折线两点间的路径距离（米）；无法定位时退回直线距离。 */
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

/** 从 MetroAndroid 完整地图 JSON 导入为编辑器 Project。 */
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
  };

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

    // 由轨道里程（spans）+ 站序生成可编辑的站间段（B 样条控制点）与整线折线。
    const trackGeom = buildTrackGeometry(tracks, spans, stationIds, isLoop, typeOf);
    const geometry = trackGeom.geometry;
    const segments = trackGeom.segments;
    // 改线/撤销线路：未来方向单独建段，供未来模式渲染。
    let futureSegments: LineSegment[] | undefined;
    if (futureStationIds) {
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

// ---------- 轨道几何（tracks + spans → 里程切片，同 MetroAndroid geometry.ts） ----------

interface TrackGeo {
  id: string;
  path: [number, number][];
  cd: number[]; // 累计里程 km
  total: number;
}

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

/** 线性切片：fromKm → toKm（可反序）。 */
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

/** 里程区间切片：环线首尾接缝走短边（对齐 MetroAndroid trackSlicePoints）。
 *  d>half 走逆时针短边（from→0, total→to）；-d>half 走顺时针短边（from→total, 0→to）。 */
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

/** 由 spans + 站序生成整线折线与可编辑站间段（B 样条控制点）。 */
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

/** 解析交路（区间车）：[{ name, stations: [站名...] }]。 */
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

function lineEndpoints(l: Line): [string, string] {
  return [l.station_ids[0] ?? '', l.station_ids[l.station_ids.length - 1] ?? ''];
}

/** 由站 + 段生成渲染折线（segments 有控制点时用曲线采样，否则用 geometry / 站坐标直连）。 */
export function lineGeometry(l: Line, stationMap: Map<string, Station>): [number, number][] {
  const segs = l.segments;
  // 有区间台账（segments 已定义）时以 segments 为准：删中间站删空区间后应保持断开，
  // 不再回落到旧 geometry 或按 station_ids 直连，避免把缺口两端重新连起来。
  if (segs !== undefined) {
    if (!segs.length) return [];
    const coordOf = (name: string): [number, number] => {
      const s = stationMap.get(name);
      if (!s) return [0, 0];
      const pc = s.platform_coords?.[l.id];
      return pc && pc.length >= 2 ? [pc[0], pc[1]] : [s.lon, s.lat];
    };
    const pts: [number, number][] = [];
    for (let i = 0; i < segs.length; i++) {
      const seg = segs[i];
      const ctrl: Pt[] = [coordOf(seg.a), ...(seg.pts ?? []), coordOf(seg.b)];
      const curve = curveLine(ctrl, seg.curve ?? 'smooth');
      const slice = i === 0 ? curve : curve.slice(1);
      pts.push(...slice);
    }
    return pts.length >= 2 ? pts : [];
  }
  if (l.geometry.length >= 2) return l.geometry;
  return l.station_ids.map((n) => {
    const s = stationMap.get(n);
    return [s?.lon ?? 0, s?.lat ?? 0] as [number, number];
  });
}

/** 生成某条线路一个方向的站点序列（含 next 距离 km）。 */
function directionStations(
  project: Project,
  l: Line,
  stationMap: Map<string, Station>,
  names: string[],
  reverse: boolean,
): Record<string, unknown>[] {
  const seq = reverse ? [...names].reverse() : names;
  return seq.map((n, i) => {
    const s = stationMap.get(n);
    const lon = s?.lon ?? 0;
    const lat = s?.lat ?? 0;
    let next: number | null = null;
    if (i + 1 < seq.length) {
      const ns = stationMap.get(seq[i + 1]);
      if (ns) {
        const distM = l.geometry.length >= 2 ? pathDistanceM(l.geometry, lon, lat, ns.lon, ns.lat) : haversineM(lon, lat, ns.lon, ns.lat);
        next = Math.round((distM / 1000) * 1000) / 1000;
      }
    }
    return { name: n, next, dwell_time: null, city: project.key_city };
  });
}

function defaultTransferTypes(): Record<string, unknown>[] {
  return [
    { id: 'SAME', name: '同台换乘', time: 120, status: 'OPERATING', security_check: false },
    { id: 'STAIR', name: '节点换乘', time: 180, status: 'OPERATING', security_check: false },
    { id: 'HALL', name: '站厅换乘', time: 240, status: 'OPERATING', security_check: false },
    { id: 'CHANNEL', name: '通道换乘', time: 300, status: 'OPERATING', security_check: false },
    { id: 'CHANNEL_LONG', name: '长距离通道换乘', time: 600, status: 'OPERATING', security_check: false },
    { id: 'CHANNEL_LONG_LONG', name: '长长距离通道换乘', time: 840, status: 'OPERATING', security_check: false },
    { id: 'OUT', name: '出站换乘', time: 600, status: 'OUT_STATION', security_check: false },
    { id: 'OUT_LONG', name: '长距离出站换乘', time: 900, status: 'OUT_STATION', security_check: false },
    { id: 'PENDING', name: '暂缓开通换乘', time: 300, status: 'PENDING', security_check: false },
  ];
}

function todayStr(): string {
  const d = new Date();
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

/** 把编辑器 Project 导出为 MetroEditor 兼容的完整 JSON。 */
export function exportMetro(p: Project): Record<string, unknown> {
  const stationMap = new Map(p.stations.map((s) => [s.name, s]));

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

  const linesJson: Record<string, Record<string, unknown>> = {};
  for (const l of p.lines) {
    // 站点状态（暂缓开通等）回写
    const withStatus = (arr: Record<string, unknown>[]) =>
      arr.map((x) => {
        const s = stationMap.get(String(x?.name ?? ''));
        return s?.status ? { ...x, status: s.status } : x;
      });
    const tracksPath = lineGeometry(l, stationMap);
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
    if ((futureStops.size > 0 || removedStops.size > 0) && nowNames.length > 0) {
      // 部分开通 / 改线线路：现在方向（is_future_removed） + 未来方向（is_future）
      const [ns, ne] = [nowNames[0], nowNames[nowNames.length - 1]];
      const [fs, fe] = [futureNames[0], futureNames[futureNames.length - 1]];
      directionArr = [
        dir('0', ns, ne, withStatus(directionStations(p, l, stationMap, nowNames, false)), false, true, nowNames),
        dir('1', ne, ns, withStatus(directionStations(p, l, stationMap, nowNames, true)), false, true, nowNames),
        dir('2', fs, fe, withStatus(directionStations(p, l, stationMap, futureNames, false)), true, false, futureNames),
        dir('3', fe, fs, withStatus(directionStations(p, l, stationMap, futureNames, true)), true, false, futureNames),
      ];
    } else {
      const [start, end] = lineEndpoints(l);
      const isF = l.is_future ?? false;
      const isR = l.is_future_removed ?? false;
      directionArr = [
        dir('0', start, end, withStatus(directionStations(p, l, stationMap, l.station_ids, false)), isF, isR, l.station_ids),
        dir('1', end, start, withStatus(directionStations(p, l, stationMap, l.station_ids, true)), isF, isR, l.station_ids),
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
      geometry: { tracks: [{ id: 'T1', path: tracksPath }], spans: [] },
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
        time: 240,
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
    transfer_types: defaultTransferTypes(),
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
    virtual_transfers: [],
    station_modes: [],
    depots: [],
    labels: [],
    zones: [],
    run_time_calibration: null,
    basemap: null,
    background: {},
  };
}

export type { Line, Project, Station, Transfer };
