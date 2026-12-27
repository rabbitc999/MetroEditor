// 与后端 Rust 模型对应的类型定义。
// 模块职责：集中声明项目数据模型（站点、线路、站间段、票价、换乘、搜索与项目元信息等）的 TypeScript 类型。
// 使用层：src/shared 其它模块（metro / planner / lineOps / schematic）、src/web 编辑器与页面、src/desktop 渲染层。
// 关键约定：
//   - 字段命名保持 MetroAndroid / MetroEditor JSON 的 snake_case 口径，可选字段由 metro.ts 导入/导出时补齐默认值；
//   - 坐标统一为 WGS84 经纬度 [lon, lat]（度），距离/里程单位为公里（km），时间单位为秒或分钟（以字段注释为准）；
//   - 线路站序用 station_ids 表达，站间几何用 segments（可编辑台账）与 geometry（渲染缓存折线）表达。

// ---------- 运营状态、无障碍与拥挤度 ----------

/** 站点状态：pending 暂缓开通（过站不停）· deferred 暂缓开通 · closed 临时停运。 */
export type StationStatus = 'pending' | 'deferred' | 'closed';

/** 无障碍设施条目（对齐 JSON accessibility.*）。 */
export interface AccessibilityItem {
  scope?: string;
  where?: string;
  kind?: string;
  line?: string | null;
  area?: string | null;
  name?: string;
}

/** 站点无障碍信息（对齐 JSON accessibility）。 */
export interface Accessibility {
  toilets?: AccessibilityItem[];
  nursing?: AccessibilityItem[];
  elevators?: AccessibilityItem[];
  ramps?: AccessibilityItem[];
  helpPoints?: AccessibilityItem[];
  extras?: AccessibilityItem[];
  tactilePaving?: string;
  source?: string;
  updated?: string;
}

/** 拥挤度时段规则。 */
export interface CrowdPeriod {
  from: string;
  to: string;
  factor: number;
  days?: string[];
}

/** 拥挤度规则（按方向 id，如 B2_0）。 */
export interface CrowdRule {
  id: string;
  periods: CrowdPeriod[];
}

// ---------- 站点与线路 ----------

/** 站点：项目中的唯一站点实体，经度归一化坐标见 platform_coords（换乘站各线可单独定位）。 */
export interface Station {
  name: string;
  lon: number;
  lat: number;
  city?: string;
  /** 别名（JSON otherNames） */
  otherNames?: string[];
  /** 参考链接（JSON link） */
  link?: string[];
  /** 每线独立平台坐标（换乘站各线可单独定位），lineId -> [lon, lat]。 */
  platform_coords?: Record<string, [number, number]>;
  /** 站点状态（暂缓开通 / 临时停运），未开通线路上的站常为 pending。 */
  status?: StationStatus;
  /** 无障碍信息。 */
  accessibility?: Accessibility;
}

/** 线形：直线 / 平滑（B 样条）/ 圆弧。 */
export type CurveMode = 'straight' | 'smooth' | 'arc';

/** 区间建设方式：地下 / 地面 / 高架。 */
export type SegmentType = 'underground' | 'surface' | 'elevated';

/** 站间段（编辑模型）：相邻两站之间的一段轨道。 */
export interface LineSegment {
  /** 起始站名 */
  a: string;
  /** 终止站名 */
  b: string;
  /** 转弯点（站间控制点，不含两端站），经纬度 */
  pts?: [number, number][];
  /** 线形，默认 straight */
  curve?: CurveMode;
  /** 建设方式，默认 underground */
  type?: SegmentType;
}

/** 交路（区间车）：主线上的一个子区间，覆盖一段连续的站。 */
export interface Routing {
  name: string;
  stations: string[];
}

/** 线路：站序 + 区间几何 + 运营属性 + 未来模式差异站点/区间的完整描述。 */
export interface Line {
  id: string;
  name: string;
  color: string;
  station_ids: string[];
  /** 渲染折线（缓存 / 导出用，由 segments + 曲线算法生成） */
  geometry: [number, number][];
  /** 站间段（编辑模型，缺省时按 station_ids 直线段） */
  segments?: LineSegment[];
  /**
   * 整线控制点插值标记：true 表示 seg.pts 是稀疏控制点，全线按 Hermite 插值穿过全部站点与控制点，
   * 任一段插值后其余段也会自动插值而不断成折线；缺省（导入地图的实测轨道）保持逐段还原几何。
   */
  whole_interp?: boolean;
  open_year?: number | null;
  /** 未来线路（规划 / 在建，未开通）——整条线均为未来 */
  is_future?: boolean;
  /** 未来将撤销（现在存在，未来会撤销）——整条线未来消失 */
  is_future_removed?: boolean;
  /** 未来仅开通的站点（部分开通线路的延伸段）：这些站及相邻段在现在模式隐藏、未来模式以虚线显示。 */
  future_stops?: string[];
  /** 未来将撤销的站点（现在存在、未来取消，如改线被拆出的路段）：这些站现在模式显示、未来模式隐藏。 */
  removed_stops?: string[];
  /** 未来方向完整站序（改线/撤销类线路的现在与未来路由不同时，用于未来模式渲染与导出）。 */
  future_station_ids?: string[];
  /** 未来方向站间段（改线/撤销类线路，未来模式渲染用）。 */
  future_segments?: LineSegment[];
  /** 快车 */
  is_fast?: boolean;
  /** 环线（首尾闭合） */
  is_loop?: boolean;
  /** 快车停靠站（站名） */
  express_stops?: string[];
  /** 区间车交路 */
  routings?: Routing[];
  /** 方向类型（如 主线/支线 等，自由文本） */
  direction_type?: string;
  /** 英文名 */
  english_name?: string;
  /** 城市 */
  city?: string;
  /** 最高速度 km/h */
  maxspeed?: number;
  /** 编组（如 ["6B"] / ["6A","6B"]） */
  formation?: string[];
  /** 功率 kW */
  power_kw?: number | null;
  /** 制动 */
  brake?: number | null;
  /** 特殊线路（额外计价） */
  special?: boolean;
  /** 停用 */
  disabled?: boolean;
  /** 待开通站点 */
  pending?: string[];
  /** 图片（URL 或 data） */
  image?: string | null;
  /** 参考链接（JSON link） */
  link?: string[];
  /** 资源链接 */
  resource_links?: string[];
  /** 计价系统（metro / suburban / tram / rail） */
  fare_system?: string;
}

// ---------- 票价体系 ----------

/** 分段票价。 */
/** 里程落在 [rangeStart, rangeEnd) 公里区间时取 fare。 */
export interface FareSegment {
  rangeStart: number;
  rangeEnd: number;
  fare: number;
}

/** 阶梯之外的线性延伸计价（超过 threshold 公里后，每公里加 ratePerKm）。 */
export interface LinearExtension {
  threshold: number;
  baseFare: number;
  ratePerKm: number;
}

/** 换乘优惠。 */
export interface TransferDiscount {
  enabled: boolean;
  discount_amount: number;
  time_limit_minutes: number;
}

/** 特殊线路票价（机场线等一口价 / 指定区间价）。 */
export interface SpecialLineFare {
  line: string;
  all: boolean;
  fare: number;
  segment?: { from: string; to: string };
}

/** 单套票制（地铁 / 市郊铁路 / 有轨电车 / 国铁城际等）。 */
export interface FareSystem {
  id: string;
  name: string;
  mode: string; // ladder（里程阶梯）/ perKm（每公里）/ flat（一票制）
  combine: boolean; // 是否全网合并计费
  segments?: FareSegment[];
  linearExtension?: LinearExtension;
  baseFare?: number;
  ratePerKm?: number;
  minFare?: number;
  roundTo?: number;
  note?: string;
}

/** 票价体系（完整可编辑）。 */
export interface Fare {
  currency: string;
  pricingType: string;
  default_fare: number;
  segments: FareSegment[];
  linearExtension?: LinearExtension;
  transferDiscount?: TransferDiscount;
  specialLines?: SpecialLineFare[];
  fare_cap?: number;
  systems?: FareSystem[];
  mergeAcrossSystems?: boolean;
}

// ---------- 换乘 ----------

/** 出站换乘的计价方式：continuous 连续计费（不切断票价）/ split 分段计费（二次扣费）。 */
export type TransferFareMode = 'continuous' | 'split';

/** 同站换乘：station 站内 from 线 → to 线，transfer_type 为换乘类型（如 HALL / STAIR / CHANNEL）。 */
export interface Transfer {
  station: string;
  from: string;
  to: string;
  transfer_type?: string;
  /** 显式换乘耗时（秒），缺省时回退到换乘类型时间 */
  time?: number;
  /** 出站换乘计价方式（仅 OUT_STATION 类型有效） */
  fare_mode?: TransferFareMode;
}

/** 换乘类型元信息：id 对应 transfers[].type，status 决定可通行性与是否出站。 */
export interface TransferType {
  id: string;
  name: string;
  time: number;
  status: string;
  security_check?: boolean;
}

/** 虚拟换乘的出行方式选项（步行 / 公交等） */
export interface VirtualTransferMode {
  mode: 'walk' | 'bus';
  minutes: number;
  label: string;
  lines?: string[];
}

/** 异名站之间的虚拟换乘（出站换乘） */
export interface VirtualTransfer {
  station_a: string;
  station_b: string;
  /** 默认推荐方式耗时（分钟），向后兼容旧字段 */
  time_minutes: number;
  mode?: 'walk' | 'bus';
  bus_lines?: string[];
  modes?: VirtualTransferMode[];
  security_check?: boolean;
  is_future_removed?: boolean;
  via_directions?: unknown;
  /** 计价方式：缺省 split（两段独立计费），continuous 表示时限内连续计费 */
  fare_mode?: TransferFareMode;
  /** 连续计价的时限（分钟） */
  limit_minutes?: number;
  /** 换乘走法、票价、时限等说明 */
  note?: string;
}

/** 同站出站换乘规则：出闸再进站，区分连续计价与分段计价。 */
export interface OutStationTransfer {
  station_a: string;
  station_b: string;
  lines_a?: string[];
  lines_b?: string[];
  time_minutes: number;
  fare_mode?: TransferFareMode;
  limit_minutes?: number;
  note?: string;
}

/** 项目：编辑器导入/导出的顶层文档，聚合站点、线路、换乘、票价与拥挤度规则。 */
export interface Project {
  id?: string;
  key_city: string;
  name?: string;
  author?: string;
  version?: string;
  other_cities?: string[];
  stations: Station[];
  lines: Line[];
  transfers?: Transfer[];
  /** 换乘类型表（状态、耗时、中文名） */
  transfer_types?: TransferType[];
  /** 异名站虚拟换乘（可含步行/公交多种方式） */
  virtual_transfers?: VirtualTransfer[];
  /** 同站出站换乘规则（连续/分段计价） */
  out_station_transfers?: OutStationTransfer[];
  /** 票价体系（可编辑） */
  fare?: Fare;
  /** 拥挤度规则（按方向 id） */
  crowd_rules?: CrowdRule[];
  /** 底图背景几何与 bbox（绿地 / 建筑 / 路网 / 主干道，不含水系），保存往返时原样保留 */
  background?: Record<string, unknown>;
  extra?: unknown;
}

// ---------- 搜索、反向地理编码与周边查询结果 ----------

/** 搜索结果条目：kind 为对象类别（site / line 等），distance_m 为与查询点的球面距离（米）。 */
export interface SearchHit {
  kind: string;
  id: number;
  name: string;
  name_en: string;
  detail: string;
  lat: number;
  lon: number;
  distance_m?: number;
  coords?: [number, number][];
}

/** 搜索响应：原查询串 + 命中列表。 */
export interface SearchResult {
  query: string;
  hits: SearchHit[];
}

/** 反向地理编码结果：坐标所在位置、最近居民地 / POI 与文字摘要。 */
export interface ReverseResult {
  lat: number;
  lon: number;
  /** 最近居民地 / 地物 */
  nearest_place: { name: string; detail: string; distance_m: number } | null;
  /** 最近 POI */
  nearest_poi: { name: string; detail: string; distance_m: number } | null;
  summary: string;
}

/** 周边查询命中的单个设施／地点。 */
export interface NearbyItem {
  kind: string;
  id: number;
  name: string;
  detail: string;
  lat: number;
  lon: number;
  distance_m: number;
}

/** 周边查询响应：查询串、中心地、所属行政区列表与设施列表。 */
export interface NearbyResult {
  query: string;
  center: { name: string; kind: string; lat: number; lon: number };
  admin: { name: string }[];
  items: NearbyItem[];
}

// ---------- 项目列表与元信息 ----------

/** 城市数据条目：城市名与对应的数据文件名。 */
export interface CityEntry {
  file: string;
  city: string;
}

/** 项目列表项：项目 ID、名称、主城市与最后更新时间（ISO 字符串）。 */
export interface ProjectMeta {
  id: string;
  name: string;
  key_city: string;
  updated_at: string;
}

// ---------- 工厂函数 ----------

/**
 * 创建一个空白项目，供新建项目时初始化默认字段。
 * @param city 主城市名（写入 key_city 与 name），留空表示尚未指定城市。
 * @returns 仅含默认元信息、站点/线路/换乘均为空数组的 Project。
 */
export function emptyProject(city = ''): Project {
  return {
    key_city: city,
    name: city,
    author: '小兔糖糖_OvO',
    version: 'V1.0',
    other_cities: [],
    stations: [],
    lines: [],
    transfers: [],
  };
}
