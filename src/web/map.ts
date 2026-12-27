/**
 * Leaflet 地图：图层管理、线网渲染与全部地图侧交互。
 *
 * 职责：
 *   - 在 `#map` 容器上初始化 Leaflet 地图，维护七个图层组（站点 / 线路 / 换乘形状 / 平台手柄 / 控制点 / 画线预览 / 搜索结果）；
 *   - 订阅 store：任何状态变化都触发 `render()` 全量重绘（线路与自动插值点 → 站点 → 控制点 → 画线预览 → 标签避让）；
 *   - 承载所有地图交互：选择 / 拖动站点、建站、画线（含延长与支线）、换乘站平台坐标拖动、控制点增删拖、
 *     搜索定位与结果标记、右键删除（删除键触发，需经 confirmNative 确认）。
 *
 * 与其他模块的关系：
 *   - 只读 store 的状态 + 调用 store 的数据操作函数（upsertStation / moveSegmentPt / addSegmentPt …）；
 *   - 控制点包括各段转弯点与线路站点（站点本身即曲线控制点），选中线路时一并显示并支持拖动；
 *   - 提示统一走 showToast，需要确认的破坏性操作走 confirmNative（dialogs.ts）；
 *   - 坐标一律以 `[经度, 纬度]` 存储，交给 Leaflet 前用 `lonLat()` 转成 `[lat, lng]`；
 *   - 站点在某条线路上的位置优先取 `station.platform_coords[lineId]`（换乘站每线独立坐标），缺省回退站主坐标 lat/lon。
 *
 * 约定：图层每次重绘都整体 clearLayers 后重建，不要缓存 Leaflet 图层对象跨次使用。
 */

import L from 'leaflet';
import 'leaflet/dist/leaflet.css';

import {
  getState,
  markDirty,
  nextLineId,
  redo,
  removeLine,
  removeStation,
  renameStation,
  setPendingLine,
  setSelection,
  setSelectedControlPoint,
  setTool,
  stationByName,
  stationIsFutureOnly,
  stationIsRemovedOnly,
  subscribe,
  undo,
  upsertLine,
  upsertStation,
  moveSegmentPt,
  addSegmentPt,
  removeSegmentPt,
  commitUndo,
  type PendingLine,
} from './store';
import type { Line, LineSegment, Project, SearchHit, SegmentType, Station } from '../shared/types';
import { curveLine, trackCurve } from '../shared/curves';
import { haversineM, lineControlChain, lineGeometry, lineGeometryDetail } from '../shared/metro';
import { api } from './api';
import { confirmNative, showToast } from './dialogs';

// ---------- 模块级实例与图层 ----------

/** 地图实例（initMap 时创建；ui.ts 侧也用到，如搜索时取地图中心作为 near 参数）。 */
export let map: L.Map;

// 六个常驻图层组：各自在重绘时 clearLayers 后重建，互不干扰；挂载顺序即叠放顺序（后挂在上）。
const stationLayer = L.layerGroup(); // 站点标记 + 常驻站名 tooltip
const lineLayer = L.layerGroup(); // 线路区间折线（按段渲染）
const transferShapeLayer = L.layerGroup(); // 换乘站白色形状（圆 / 胶囊 / 凸包）
const platformHandleLayer = L.layerGroup(); // 选中换乘站时各线平台坐标的可拖 handle
const controlPointLayer = L.layerGroup(); // 选中线路后全部曲线控制点（站点 + 各段转弯点）handle 与控制多边形
const previewLayer = L.layerGroup(); // 画线草稿预览
const searchLayer = L.layerGroup(); // 搜索结果标记

/** 当前底图瓦片图层（切换底图时先移除它）；null 表示无底图。 */
let tileLayer: L.TileLayer | null = null;
/** 画线工具下从最后落点到鼠标位置的「橡皮筋」预览线（不随 store 重绘，单独增删）。 */
let hoverLine: L.Polyline | null = null;
/** 正在拖动控制点（站点控制点或段内转弯点）时置 true：此时跳过控制点层重建，避免正在拖动的 handle 被销毁导致拖动中断。 */
let draggingControlPoint = false;

// ---------- 云瓦片底图（OSM 官方标准 / CARTO 深色）----------

// ---------- 站点标记缓存与标签避让 ----------

/** 当前已渲染的站点标记：站名 → marker（每次 renderStations 整体清空重建）。 */
const stationMarkers = new Map<string, L.Marker>();
const stationLabelPrio = new Map<string, number>(); // 标签避让优先级：选中 0 / 换乘 1 / 普通 2
/** 站名标签避让的防抖定时器（缩放结束、重绘后延迟 90ms 统一执行）。 */
let declutterTimer: number | undefined;

/** 普通站点标记图标：小圆点（背景取站点所属首条线路的颜色），选中时追加 selected 类放大。 */
function stationIcon(selected: boolean, color: string): L.DivIcon {
  const cls = ['station-marker', 'normal'];
  if (selected) cls.push('selected');
  return L.divIcon({
    className: cls.join(' '),
    html: `<span style="background:${color}"></span>`,
    iconSize: [14, 14],
    iconAnchor: [7, 7],
  });
}

/** 换乘站主标记：透明点击区域，白色形状由 transfer-shapes 层绘制（同 MetroAndroid）。 */
function transferMarkerIcon(): L.DivIcon {
  return L.divIcon({
    className: 'transfer-marker',
    html: '',
    iconSize: [24, 24],
    iconAnchor: [12, 12],
  });
}

/** 项目坐标 [经度, 纬度] → Leaflet 的 [纬度, 经度]。 */
function lonLat([lon, lat]: [number, number]): L.LatLngExpression {
  return [lat, lon];
}

/**
 * 初始化 Leaflet 地图（由 main.ts 在 buildSkeleton 之后调用一次）。
 * 步骤：创建地图实例（初始中心 / 缩放取 store）→ 暴露调试句柄 → 设置默认底图 →
 *       挂载全部图层组 → 绑定交互 → 首次渲染并订阅 store 后续重绘。
 */
export function initMap(container: HTMLElement): void {
  const s = getState();
  map = L.map(container, {
    center: [s.mapCenter.lat, s.mapCenter.lon],
    zoom: s.zoom,
    zoomControl: true,
  });
  (window as unknown as { __map__: L.Map }).__map__ = map;
  // 调试句柄（无头测试用）
  (window as unknown as Record<string, unknown>).__metro = {
    addSegmentPt,
    removeSegmentPt,
    moveSegmentPt,
    getProject: () => getState().project,
    getState: () => getState(),
  };

  // 默认底图：OSM 标准瓦片
  setTileStyle('osm');

  // 图层组挂载顺序即叠放顺序：线路在下，站点 / 换乘形状 / 手柄 / 转弯点 / 预览 / 搜索结果依次在上
  stationLayer.addTo(map);
  lineLayer.addTo(map);
  transferShapeLayer.addTo(map);
  platformHandleLayer.addTo(map);
  controlPointLayer.addTo(map);
  previewLayer.addTo(map);
  searchLayer.addTo(map);

  wireInteractions();
  updateStationLabelSize();
  // 缩放结束后：重算站名字号 + 重新做站名标签避让
  map.on('zoomend', () => {
    updateStationLabelSize();
    scheduleStationDeclutter();
  });
  render();
  subscribe(render);
}

/**
 * 切换底图样式：'osm' 标准（OSM 官方瓦片）/ 'dark' 深色（CARTO）/ 'none' 无底图。
 * 同时把样式名写入 window.__tileStyle，供 ui.ts 的 renderToolbar 高亮对应按钮。
 */
export function setTileStyle(style: 'osm' | 'dark' | 'none'): void {
  (window as unknown as { __tileStyle: string }).__tileStyle = style;
  if (!map) return;
  // 先移除旧瓦片图层，再按新样式（若有）创建
  if (tileLayer) {
    map.removeLayer(tileLayer);
    tileLayer = null;
  }
  map.getContainer().style.background = '';
  if (style === 'osm') {
    tileLayer = L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', {
      maxZoom: 19,
      attribution: '&copy; OpenStreetMap contributors',
    });
  } else if (style === 'dark') {
    tileLayer = L.tileLayer('https://{s}.basemaps.cartocdn.com/dark_all/{z}/{x}/{y}{r}.png', {
      maxZoom: 19,
      attribution: '&copy; OpenStreetMap &copy; CARTO',
    });
  }
  if (tileLayer) tileLayer.addTo(map);
}

/** 平滑飞到指定经纬度（缩放级别缺省取当前与 13 的较大值，保证放大到街区级）。 */
export function flyTo(lat: number, lon: number, zoom?: number): void {
  map.flyTo([lat, lon], zoom ?? Math.max(map.getZoom(), 13));
}

/** 飞到指定站点（按站名查站主坐标；站不存在则不动）。 */
export function flyToStation(name: string): void {
  const st = stationByName(name);
  if (st) flyTo(st.lat, st.lon);
}

/** 缩放到能容纳全部站点的范围（打开 / 导入项目后调用；无站点时不处理）。 */
export function fitProject(): void {
  const p = getState().project;
  if (p.stations.length === 0) return;
  const bounds = L.latLngBounds(p.stations.map((s) => [s.lat, s.lon] as L.LatLngExpression));
  map.fitBounds(bounds, { padding: [40, 40] });
}

// ---------- 渲染 ----------

/**
 * 全局重绘入口（initMap 首次调用一次，之后每次 store emit 都会调用）。
 * 顺序：线路 → 站点（含换乘形状 / 平台手柄）→ 控制点 → 画线预览 → 调度站名标签避让。
 * 页面本身不保存渲染结果，所有图层都是全量重建，因此重绘函数必须是纯「读 state 画图」。
 */
function render(): void {
  const s = getState();
  // 先画线路，再画站点与换乘标识，保证换乘站白色图形盖在线路之上
  renderLines(s.project);
  renderStations(s.project);
  renderControlPoints(s.project);
  renderPreview();
  scheduleStationDeclutter();
}

// ---------- 站名标签（字号随缩放 + 避让隐藏，参考 MetroAndroid declutterLabels） ----------

/** 字号随缩放自适应：城市全览约 10px，放大最大 16px，缩小最小 6px。 */
function updateStationLabelSize(): void {
  if (!map) return;
  // 以 zoom=9.5 为基准，按相对缩放倍率的 0.6 次幂平滑变化，结果写到 CSS 变量供 .station-label 使用
  const rel = Math.pow(2, map.getZoom() - 9.5);
  const px = Math.min(16, Math.max(6, 10 * Math.pow(rel, 0.6)));
  map.getContainer().style.setProperty('--station-label-size', `${px.toFixed(1)}px`);
}

/** 90ms 防抖调度站名标签避让（zoomend、每次 render 都会触发，短时间内合并为一次）。 */
function scheduleStationDeclutter(): void {
  if (declutterTimer) window.clearTimeout(declutterTimer);
  declutterTimer = window.setTimeout(declutterStationLabels, 90);
}

/**
 * 站名标签避让：优先级高的保留，互相重叠的隐藏（缩小后自动隐藏标签）。
 * 优先级来自 stationLabelPrio：选中站 0 > 换乘站 1 > 普通站 2；同优先级按屏幕 x 从左到右。
 * 通过 getBoundingClientRect 取真实渲染位置，逐个与已保留标签做带 2px 容差的相交检测。
 */
function declutterStationLabels(): void {
  type Box = { el: HTMLElement; pri: number; x: number; y: number; w: number; h: number };
  const all: { name: string; el: HTMLElement }[] = [];
  // 先把所有标签恢复可见，再重新计算，保证上一次被隐藏的标签有机会重新出现
  for (const [name, marker] of stationMarkers) {
    const tip = marker.getTooltip();
    const el = tip?.getElement() as HTMLElement | undefined;
    if (!el) continue;
    el.style.visibility = '';
    all.push({ name, el });
  }
  const items: Box[] = [];
  for (const { name, el } of all) {
    const r = el.getBoundingClientRect();
    if (r.width <= 0 || r.height <= 0) continue;
    items.push({ el, pri: stationLabelPrio.get(name) ?? 2, x: r.left, y: r.top, w: r.width, h: r.height });
  }
  items.sort((a, b) => a.pri - b.pri || a.x - b.x);
  const kept: Box[] = [];
  const pad = 2; // 相邻标签之间保留的最小间隙（像素）
  // 贪心：优先级高的先占位，后来的若与任一已保留标签相交则隐藏自身
  for (const it of items) {
    let clash = false;
    for (const k of kept) {
      if (it.x < k.x + k.w + pad && it.x + it.w + pad > k.x && it.y < k.y + k.h + pad && it.y + it.h + pad > k.y) {
        clash = true;
        break;
      }
    }
    if (clash) it.el.style.visibility = 'hidden';
    else kept.push(it);
  }
}

/**
 * 渲染站点图层（每次重绘全量重建）：站点标记、常驻站名 tooltip、换乘站白色形状、选中换乘站的平台手柄。
 * @param p 当前项目
 *
 * 可见性规则：
 *   - 现在模式隐藏「仅未来开通」的规划站；未来模式隐藏「仅未来撤销」的站；未来站以淡化样式显示；
 *   - 换乘站（经过线路 ≥ 2 条）不画彩色圆点，而是用透明点击区 + transferShapeLayer 上的白色形状；
 *   - 站点标记仅在「选择」工具且非换乘站时可拖动（换乘站通过平台手柄分别调整各线坐标）。
 */
function renderStations(p: Project): void {
  stationLayer.clearLayers();
  stationMarkers.clear();
  stationLabelPrio.clear();
  transferShapeLayer.clearLayers();
  platformHandleLayer.clearLayers();

  const sel = getState().selection;
  const selectMode = getState().tool === 'select';
  const futureMode = getState().futureMode;
  for (const st of p.stations) {
    const lineIds = stationLineIds(p, st.name);
    const transfer = lineIds.length >= 2;
    const futureOnly = stationIsFutureOnly(st.name);
    const removedOnly = stationIsRemovedOnly(st.name);
    // 现在模式隐藏「仅未来开通」的规划站；未来模式隐藏「仅未来撤销」的站；未来站以淡化样式显示。
    if (!futureMode && futureOnly) continue;
    if (futureMode && removedOnly) continue;
    const selected = sel?.type === 'station' && sel.name === st.name;
    const color = lineColorOf(p, lineIds[0]);

    // 站点标记：换乘站用透明点击区（白色形状另画），普通站用小圆点且可拖动
    const marker = L.marker([st.lat, st.lon], {
      icon: transfer ? transferMarkerIcon() : stationIcon(selected, color),
      draggable: selectMode && !transfer,
      bubblingMouseEvents: true,
      keyboard: false,
    });
    marker.bindTooltip(st.name, {
      permanent: true,
      direction: 'top',
      offset: [0, -14],
      className: 'station-label',
    });
    if (futureOnly && !futureMode) marker.setOpacity(0.55);
    // 点击标记：仅「选择」工具下把选区切到该站（其余工具点击由地图 click 统一处理）
    marker.on('click', () => {
      if (selectMode) setSelection({ type: 'station', name: st.name });
    });
    // 拖动结束：把站主坐标与各线平台坐标一起改到新位置
    marker.on('dragend', () => onStationDragEnd(st.name, marker));
    marker.addTo(stationLayer);
    stationMarkers.set(st.name, marker);
    // 记录标签避让优先级：选中 0 > 换乘 1 > 普通 2
    stationLabelPrio.set(st.name, selected ? 0 : transfer ? 1 : 2);

    // 换乘站白色形状：由各线在本站的平台坐标决定（2 点=胶囊，≥3 点=凸包）
    if (transfer) {
      renderTransferShape(st, lineIds, selected);
    }
    // 换乘站选中时画各线平台坐标的可拖 handle
    if (transfer && selected && selectMode) {
      renderPlatformHandles(st, lineIds);
    }
  }
}

// ---------- 换乘站相关 ----------

/** 经过指定站点的所有线路（按 project.lines 顺序）。 */
function linesThrough(p: Project, name: string): Line[] {
  return p.lines.filter((l) => l.station_ids.includes(name));
}

/** 经过指定站点的线路 id 列表；长度 ≥ 2 即视为换乘站。 */
function stationLineIds(p: Project, name: string): string[] {
  return linesThrough(p, name).map((l) => l.id);
}

/** 取线路颜色（线路不存在时回退中性灰 #888）。 */
function lineColorOf(p: Project, lineId: string | undefined): string {
  if (!lineId) return '#888';
  const l = p.lines.find((x) => x.id === lineId);
  return l ? l.color : '#888';
}

/** 该站在某条线上的平台坐标（缺省回退到站主坐标）。 */
function platformCoord(st: Station, lineId: string): [number, number] {
  const pc = st.platform_coords?.[lineId];
  return pc && pc.length >= 2 ? [pc[0], pc[1]] : [st.lon, st.lat];
}

/** 去重后的平台坐标点集合（距离小于 1e-7 度视为同一点，避免重复参与凸包 / 胶囊计算）。 */
function uniquePoints(pts: [number, number][]): [number, number][] {
  const out: [number, number][] = [];
  for (const p of pts) {
    if (!out.some((q) => Math.hypot(q[0] - p[0], q[1] - p[1]) < 1e-7)) out.push(p);
  }
  return out;
}

/** Andrew 单调链凸包（经纬度作平面近似，地铁尺度足够）。 */
function convexHull(pts: [number, number][]): [number, number][] {
  const p = pts.slice().sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  if (p.length <= 2) return p;
  const cross = (o: [number, number], a: [number, number], b: [number, number]) =>
    (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0]);
  const lower: [number, number][] = [];
  for (const pt of p) {
    while (lower.length >= 2 && cross(lower[lower.length - 2], lower[lower.length - 1], pt) <= 0) lower.pop();
    lower.push(pt);
  }
  const upper: [number, number][] = [];
  for (let i = p.length - 1; i >= 0; i--) {
    const pt = p[i];
    while (upper.length >= 2 && cross(upper[upper.length - 2], upper[upper.length - 1], pt) <= 0) upper.pop();
    upper.push(pt);
  }
  lower.pop();
  upper.pop();
  return lower.concat(upper);
}

// 换乘形状描边（屏幕像素恒定，同 MetroAndroid map.js §17）：
// 外层深灰 + 内层白，两者差 3.6px 即露出的细边；圆角由 round cap/join 产生。
const TRANSFER_OUTER = 12;
const TRANSFER_INNER = 8.4;
const TRANSFER_EDGE = '#666';

/**
 * 换乘站白色形状（同 MetroAndroid map.js §17 逻辑）：
 * 各线在本站的平台坐标（缺省回退主坐标）去重后：
 *   - 1 点        → 白底深边小圆；
 *   - 2 点        → 胶囊（粗白描边 + 深灰细边）；
 *   - ≥3 点       → 凸包（白底 + 深灰细边）。
 */
function renderTransferShape(st: Station, lineIds: string[], selected: boolean): void {
  const pts = uniquePoints(lineIds.map((id) => platformCoord(st, id)));
  const edge = selected ? '#12b7f5' : TRANSFER_EDGE;

  // 各线平台坐标重合（或未单独设置）：画白底深边小圆
  if (pts.length < 2) {
    L.circleMarker(lonLat([st.lon, st.lat]), {
      radius: 5,
      color: edge,
      weight: 3.6,
      fillColor: '#fff',
      fillOpacity: 1,
      interactive: false,
    }).addTo(transferShapeLayer);
    return;
  }

  if (pts.length === 2) {
    const latlngs = pts.map(lonLat);
    L.polyline(latlngs, { color: edge, weight: TRANSFER_OUTER, lineCap: 'round', opacity: 1, interactive: false }).addTo(
      transferShapeLayer,
    );
    L.polyline(latlngs, { color: '#fff', weight: TRANSFER_INNER, lineCap: 'round', opacity: 1, interactive: false }).addTo(
      transferShapeLayer,
    );
    return;
  }

  const hull = convexHull(pts);
  if (hull.length < 3) {
    L.circleMarker(lonLat([st.lon, st.lat]), {
      radius: 5,
      color: edge,
      weight: 3.6,
      fillColor: '#fff',
      fillOpacity: 1,
      interactive: false,
    }).addTo(transferShapeLayer);
    return;
  }
  const latlngs = hull.map(lonLat);
  L.polygon(latlngs, {
    color: edge,
    weight: TRANSFER_OUTER,
    lineJoin: 'round',
    lineCap: 'round',
    fillColor: '#fff',
    fillOpacity: 1,
    interactive: false,
  }).addTo(transferShapeLayer);
  L.polygon(latlngs, {
    color: '#fff',
    weight: TRANSFER_INNER,
    lineJoin: 'round',
    lineCap: 'round',
    fillColor: '#fff',
    fillOpacity: 1,
    interactive: false,
  }).addTo(transferShapeLayer);
}

/**
 * 选中换乘站时，画各线平台坐标的可拖动 handle。
 * 每条经过的线路画一个 handle（颜色 = 该线颜色，tooltip 显示线路名），初始位置取 platformCoord；
 * 拖到该线附近（≤ PLATFORM_SNAP_DIST_M）会吸附到线路上，松手后写入 platform_coords 并重算站主坐标。
 */
function renderPlatformHandles(st: Station, lineIds: string[]): void {
  const p = getState().project;
  for (const lid of lineIds) {
    const line = p.lines.find((l) => l.id === lid);
    if (!line) continue;
    const pc = platformCoord(st, lid);
    const handle = L.marker(lonLat(pc), {
      icon: L.divIcon({
        className: 'platform-handle',
        html: `<span style="background:${line.color}"></span>`,
        iconSize: [16, 16],
        iconAnchor: [8, 8],
      }),
      draggable: true,
      bubblingMouseEvents: true,
      keyboard: false,
    });
    handle.bindTooltip(line.name, { direction: 'bottom', offset: [0, 6], className: 'station-label' });
    handle.on('dragend', () => onPlatformHandleDragEnd(st.name, lid, handle));
    handle.addTo(platformHandleLayer);
  }
}

/** 平台坐标 handle 拖动结束：拖到线路附近（阈值内）才吸附到线路几何，否则保留拖放位置。 */
const PLATFORM_SNAP_DIST_M = 200;

/**
 * 平台坐标 handle 拖动结束（由 renderPlatformHandles 绑定的 dragend 回调）。
 *
 * 步骤与约束：
 *   1. 取 handle 松手位置，先用「当前线路线形」lineGeometry（随站点 / 控制点实时变化）求最近投影点，
 *      不用导入时固化的旧 geometry，保证吸附目标与屏幕所见一致；
 *   2. 距离 ≤ PLATFORM_SNAP_DIST_M 才吸附（否则保留用户拖放位置，允许把站点摆在线路外侧）；
 *   3. 写入 station.platform_coords[lineId] → recenterTransferStation 重算站主坐标（各线坐标均值）→
 *      upsertStation 落库并 markDirty（撤销栈由 upsertStation 内部记录一次快照）。
 */
function onPlatformHandleDragEnd(name: string, lineId: string, handle: L.Marker): void {
  const p = getState().project;
  const st = stationByName(name);
  const line = p.lines.find((l) => l.id === lineId);
  if (!st || !line) return;
  const ll = handle.getLatLng();
  let snapped: [number, number] = [ll.lng, ll.lat];
  // 用当前线路线形（随站点 / 控制点实时变化），而不是导入时固化的旧 geometry
  const stationMap = new Map(p.stations.map((s) => [s.name, s]));
  const geom = lineGeometry(line, stationMap);
  if (geom.length >= 2) {
    const r = nearestOnPolyline(geom, ll.lng, ll.lat);
    if (r.distM <= PLATFORM_SNAP_DIST_M) snapped = r.point;
  }
  // 写入该线专属平台坐标，并同步站主坐标（换乘站主位置取各线坐标均值）
  st.platform_coords = st.platform_coords ?? {};
  st.platform_coords[lineId] = snapped;
  recenterTransferStation(st);
  upsertStation({ ...st });
  markDirty();
}

/** 换乘站主坐标 = 各线平台坐标均值，保证主标记落在各线坐标之间（非换乘站不做处理）。 */
function recenterTransferStation(st: Station): void {
  const p = getState().project;
  const lineIds = stationLineIds(p, st.name);
  if (lineIds.length < 2) return;
  const pts = lineIds.map((id) => platformCoord(st, id));
  if (!pts.length) return;
  st.lon = pts.reduce((s, pt) => s + pt[0], 0) / pts.length;
  st.lat = pts.reduce((s, pt) => s + pt[1], 0) / pts.length;
}

/** 点到折线的最近投影点及距离（米），用于「仅在指定距离内才吸附」。 */
function nearestOnPolyline(geometry: [number, number][], lon: number, lat: number): { point: [number, number]; distM: number } {
  let best: [number, number] = [lon, lat];
  let bestD = Infinity;
  for (let i = 0; i < geometry.length - 1; i++) {
    const pr = projectToSegment(geometry[i], geometry[i + 1], lon, lat);
    const d = haversineM(pr[0], pr[1], lon, lat);
    if (d < bestD) {
      bestD = d;
      best = pr;
    }
  }
  return { point: best, distM: bestD };
}

/**
 * 精确投影：经纬度平面上的最近点（把经纬度当平面坐标，站点尺度误差可忽略）。
 * 返回折线上离 (lon, lat) 最近的点；distM 为二者的大圆距离（米），用于阈值判定。
 */
function projectToSegment(
  a: [number, number],
  b: [number, number],
  lon: number,
  lat: number,
): [number, number] {
  const dx = b[0] - a[0];
  const dy = b[1] - a[1];
  const len2 = dx * dx + dy * dy;
  if (len2 === 0) return [a[0], a[1]];
  let t = ((lon - a[0]) * dx + (lat - a[1]) * dy) / len2;
  t = Math.max(0, Math.min(1, t));
  return [a[0] + t * dx, a[1] + t * dy];
}

/** 区间样式：地下实线、地面点划线、高架虚线；未来线路整体虚线淡化。 */
function segStyle(color: string, type: SegmentType, selected: boolean, future: boolean): L.PolylineOptions {
  const weight = selected ? 8 : 5; // 选中线路加粗
  const opts: L.PolylineOptions = { color, weight, opacity: future ? 0.55 : 0.95, lineJoin: 'round', lineCap: 'round', bubblingMouseEvents: false };
  // 线型约定：未来段虚线 8-6；高架长划 6-4；地面点划 2-4；地下为实线
  if (future) opts.dashArray = '8 6'; // 未来段：虚线
  else if (type === 'elevated') opts.dashArray = '6 4'; // 高架
  else if (type === 'surface') opts.dashArray = '2 4'; // 地面
  return opts;
}

/**
 * 渲染线路图层（每次重绘全量重建，按「线 → 段」两层循环逐段画折线）。
 *
 * 每段折线的控制点序列 = 起点站在该线上的坐标 + 该段转弯点 pts + 终点站在该线上的坐标，
 * 再按 seg.curve 采样成平滑折线；因此修改站点 / 平台坐标 / 转弯点都会立即反映到线路形状。
 * 可见性按模式区分：现在模式跳过含未来站的区间；未来模式跳过含「未来撤销站」的区间，
 * 且改线 / 撤销线路优先改用 future_segments（未来方向段）。
 */
function renderLines(p: Project): void {
  lineLayer.clearLayers();

  const sel = getState().selection;
  const futureMode = getState().futureMode;
  const stationMap = new Map(p.stations.map((s) => [s.name, s]));
  const isFutureStop = (l: Line, name: string) => !!l.is_future || !!(l.future_stops && l.future_stops.includes(name));
  const isRemovedStop = (l: Line, name: string) => !!(l.removed_stops && l.removed_stops.includes(name));
  for (const l of p.lines) {
    // 未来模式隐藏「未来撤销」线路；现在模式隐藏「未来」线路。
    if (futureMode ? l.is_future_removed : l.is_future) continue;
    const selected = sel?.type === 'line' && sel.name === l.id;
    // 该线在某站上的取点：优先该线专属平台坐标，否则回退站主坐标
    const coordOf = (name: string): [number, number] => {
      const s = stationMap.get(name);
      if (!s) return [0, 0];
      const pc = s.platform_coords?.[l.id];
      return pc && pc.length >= 2 ? [pc[0], pc[1]] : [s.lon, s.lat];
    };
    // 逐段渲染：支持曲线 + 地上地下区间样式 + 未来延伸段虚线
    // 改线/撤销线路在未来模式用未来方向段（future_segments），其余情况用主线段。
    // 删除中间站时已重连前后站并保留原几何，因此 segments 台账始终是连通且贴合原线位的。
    const segs = futureMode && l.future_segments && l.future_segments.length
      ? l.future_segments
      : l.segments !== undefined
        ? l.segments
        : null;
    if (segs) {
      // 整线控制点插值：全部为平滑段时，按站点与各段控制点整线 Hermite 插值，
      // 地上/地下样式只影响显示，不阻断插值；任一段插值后其余段自动插值不断成折线；
      // 起止切线沿首末控制弦，中间站取相邻弦角平分线。
      const allSmooth = segs.length >= 2 && segs.every(
        (s) => (s.curve ?? 'smooth') === 'smooth'
          && !isFutureStop(l, s.a) && !isFutureStop(l, s.b)
          && !(futureMode && (isRemovedStop(l, s.a) || isRemovedStop(l, s.b))),
      );
      const wholeInterp = allSmooth && (l.whole_interp === true || segs.every((s) => !(s.pts && s.pts.length)));
      if (wholeInterp) {
        // 与导出 tracks/spans 同源的整线插值曲线，再按段边界切片，保留高架/地面虚线样式
        const detail = lineGeometryDetail(l, coordOf, segs);
        for (let i = 0; i < segs.length; i++) {
          const seg = segs[i];
          if (!isVisibleSegment(l, seg)) continue;
          const r = detail.segRanges[i];
          if (!r) continue;
          const slice = detail.path.slice(r.start, r.end + 1);
          if (slice.length < 2) continue;
          const poly = L.polyline(slice.map(lonLat), segStyle(l.color, seg.type ?? 'underground', selected, false));
          poly.on('click', (e) => onLineClick(l.id, e.latlng));
          if (i === 0) poly.bindTooltip(l.name, { direction: 'center', className: 'line-label' });
          poly.addTo(lineLayer);
        }
      } else {
        for (const seg of segs) {
          const aFuture = isFutureStop(l, seg.a);
          const bFuture = isFutureStop(l, seg.b);
          // 现在模式：跳过含未来站的区间（只画已开通段）
          if (!futureMode && (aFuture || bFuture)) continue;
          // 未来模式：跳过含「未来撤销站」的区间（只画未来线位）
          if (futureMode && (isRemovedStop(l, seg.a) || isRemovedStop(l, seg.b))) continue;
          const ctrl: [number, number][] = [coordOf(seg.a), ...(seg.pts ?? []), coordOf(seg.b)];
          // 按段线形（straight / smooth / arc）采样成折线；转弯点 pts 作为样条控制点或圆弧倒角点
          const curve = curveLine(ctrl, seg.curve ?? 'smooth');
          const latlngs = curve.map(lonLat);
          if (latlngs.length < 2) continue;
          const poly = L.polyline(latlngs, segStyle(l.color, seg.type ?? 'underground', selected, !futureMode && (aFuture || bFuture)));
          // 点击线段：选择线路；已选中时在点击处的最近段添加转弯点（见 onLineClick）
          poly.on('click', (e) => onLineClick(l.id, e.latlng));
          poly.bindTooltip(l.name, { direction: 'center', className: 'line-label' });
          poly.addTo(lineLayer);
        }
      }
    } else {
      // 无 segments 台账的旧数据：按整条 lineGeometry / 站序画一条折线
      const latlngs = lineLatLngs(l, p);
      if (latlngs.length >= 2) {
        const poly = L.polyline(latlngs, segStyle(l.color, 'underground', selected, !futureMode && !!l.is_future));
        poly.on('click', (e) => onLineClick(l.id, e.latlng));
        poly.bindTooltip(l.name, { direction: 'center', className: 'line-label' });
        poly.addTo(lineLayer);
      }
    }
    // 选中线路时显示线路级自动生成的插值点（与保存/导出的轨道 polyline 同源）
    if (selected && getState().tool === 'select') {
      addInterpolationDots(lineGeometry(l, stationMap), lineLayer);
    }
  }
}

/**
 * 把线路插值后实际生成的轨道采样点画成小白色圆点（仅可视化，不参与点击与拖动）。
 * 低缩放下相邻采样点可能只有 1~2px，按屏幕像素间距抽稀，保证点位清晰可辨又不互相糊成一片。
 * @param points 插值折线（lineGeometry / pendingGeometry 的输出，与导出 polyline 同源）
 * @param layer 目标图层（线路层或预览层）
 */
function addInterpolationDots(points: [number, number][], layer: L.LayerGroup): void {
  if (points.length < 2) return;
  const minPx = 8;
  let last: L.Point | null = null;
  for (const pt of points) {
    const screen = map.latLngToContainerPoint(lonLat(pt));
    if (last && last.distanceTo(screen) < minPx) continue;
    L.circleMarker(lonLat(pt), {
      radius: 2.2,
      color: '#fff',
      weight: 1,
      fillColor: '#fff',
      fillOpacity: 0.95,
      interactive: false,
    }).addTo(layer);
    last = screen;
  }
}

/**
 * 无线段台账（旧数据）时的整线折线：
 *   1. 有缓存几何 lineGeometry 则直接用；
 *   2. 已升级为「有 segments 字段但为空」（整线站被删空）则返回空，不再按站序硬连；
 *   3. 更早的数据才按 station_ids 逐站取坐标（同样优先平台坐标）。
 */
function lineLatLngs(l: Line, p: Project): L.LatLngExpression[] {
  const stationMap = new Map(p.stations.map((s) => [s.name, s]));
  const path = lineGeometry(l, stationMap);
  if (path.length >= 2) return path.map(lonLat);
  // 有区间台账但已无区间（整线站被删空）：不再回退站序直连
  if (l.segments !== undefined) return [];
  return l.station_ids
    .map((n) => {
      const s = p.stations.find((x) => x.name === n);
      if (!s) return null;
      const pc = s.platform_coords?.[l.id];
      return pc && pc.length >= 2 ? lonLat(pc) : lonLat([s.lon, s.lat]);
    })
    .filter((x): x is L.LatLngExpression => !!x);
}

// ---------- 曲线控制点（站点 + 段内转弯点）编辑 ----------
//
// 数据：线路曲线由「站点坐标」与 LineSegment.pts（[经度, 纬度]，顺序从 seg.a 到 seg.b）共同控制，
//       站点本身就是控制点之一（纯平滑整线按整线 Hermite 插值穿过全部站点）。
// 交互：只有「选择」工具 + 选中某条线路时才渲染控制点与淡虚线控制多边形；点击 handle 将其设为
//       selectedControlPoint；拖动时静默改坐标并由本模块立即重画线路 / 站点（不进撤销栈每一步）；
//       dragstart 记一次快照、dragend 置脏；选中转弯点后按 Delete 删除该点，选中站点控制点则
//       按 Delete 删除站点；点击已选中线路的曲线则在最近段追加新转弯点。
// 约束：拖动期间把 draggingControlPoint 置 true，renderControlPoints 会直接返回——
//       否则 store 每次 emit 触发重绘会把正在拖的 handle 从图层移除，导致拖动中断。

/** 取某条线路在某站上的绘图坐标：优先该线专属平台坐标，缺省回退站主坐标；站不存在返回 [0,0]。 */
function lineCoord(l: Line, name: string): [number, number] {
  const s = stationByName(name);
  if (!s) return [0, 0];
  const pc = s.platform_coords?.[l.id];
  return pc && pc.length >= 2 ? [pc[0], pc[1]] : [s.lon, s.lat];
}

/** 曲线控制点条目：站点控制点（方形锚点）或段内转弯点（圆形控制柄）。 */
type CurveControlPoint =
  | { kind: 'station'; station: string; coord: [number, number] }
  | { kind: 'turn'; segIndex: number; ptIndex: number; coord: [number, number] };

/** 当前时间轴模式下该段是否可见（与 renderLines 的可见性判定保持一致）。 */
function isVisibleSegment(l: Line, seg: LineSegment): boolean {
  const futureMode = getState().futureMode;
  const isFutureStop = (name: string) => !!l.is_future || !!(l.future_stops && l.future_stops.includes(name));
  const isRemovedStop = (name: string) => !!(l.removed_stops && l.removed_stops.includes(name));
  if (!futureMode && (isFutureStop(seg.a) || isFutureStop(seg.b))) return false;
  if (futureMode && (isRemovedStop(seg.a) || isRemovedStop(seg.b))) return false;
  return true;
}

/**
 * 按段序取选中线路在当前时间轴下可见的全部控制点（站点 + 段内转弯点）。
 * 站点坐标优先取该线平台坐标，与曲线采样口径一致；相邻同名站点（环线闭合处）只保留一次，避免重叠 handle。
 */
function lineControlPoints(l: Line, p: Project): CurveControlPoint[] {
  const stationMap = new Map(p.stations.map((s) => [s.name, s]));
  const coordOf = (name: string): [number, number] => {
    const s = stationMap.get(name);
    if (!s) return [0, 0];
    const pc = s.platform_coords?.[l.id];
    return pc && pc.length >= 2 ? [pc[0], pc[1]] : [s.lon, s.lat];
  };
  const out: CurveControlPoint[] = [];
  const segs = l.segments ?? [];
  if (segs.length) {
    let lastStation = '';
    segs.forEach((seg, segIndex) => {
      if (!isVisibleSegment(l, seg)) return;
      if (seg.a !== lastStation) {
        out.push({ kind: 'station', station: seg.a, coord: coordOf(seg.a) });
        lastStation = seg.a;
      }
      (seg.pts ?? []).forEach((pt, ptIndex) => {
        out.push({ kind: 'turn', segIndex, ptIndex, coord: [pt[0], pt[1]] });
      });
      out.push({ kind: 'station', station: seg.b, coord: coordOf(seg.b) });
      lastStation = seg.b;
    });
  } else {
    for (const name of l.station_ids) {
      out.push({ kind: 'station', station: name, coord: coordOf(name) });
    }
  }
  return out;
}

/**
 * 曲线控制点 handle 图标：站点为方形锚点，段内转弯点为圆形控制柄，白底 + 线路色描边（选中为橙色放大）。
 * @param color 线路颜色
 * @param selected 是否为当前选中控制点
 * @param isStation 是否为站点控制点
 */
function controlPointIcon(color: string, selected: boolean, isStation: boolean): L.DivIcon {
  const sz = selected ? 16 : 12;
  return L.divIcon({
    className: 'control-point-handle' + (isStation ? ' station-cp' : '') + (selected ? ' selected' : ''),
    html: `<span style="border-color:${selected ? '#f59e0b' : color}"></span>`,
    iconSize: [sz, sz],
    iconAnchor: [sz / 2, sz / 2],
  });
}

/**
 * 拖动站点控制点时静默更新站点坐标（不 emit，避免重建正在拖动的 handle）。
 * 非换乘站视为整站平移：主坐标与所有经过线路的 platform_coords 同步；
 * 换乘站只改当前线路的平台坐标并重算主坐标，避免影响其它线路。
 * @param lineId 当前编辑线路 id
 * @param name 站点名
 * @param coord 新的 [经度, 纬度]
 */
function moveLineStationControlPoint(lineId: string, name: string, coord: [number, number]): void {
  const st = stationByName(name);
  if (!st) return;
  const p = getState().project;
  if (stationLineIds(p, name).length >= 2) {
    st.platform_coords = { ...(st.platform_coords ?? {}), [lineId]: coord };
    recenterTransferStation(st);
    return;
  }
  const pc: Record<string, [number, number]> = { ...(st.platform_coords ?? {}) };
  for (const l of p.lines) {
    if (l.station_ids.includes(name)) pc[l.id] = coord;
  }
  st.lon = coord[0];
  st.lat = coord[1];
  st.platform_coords = pc;
}

/**
 * 选中线路后渲染全部曲线控制点（站点 + 各段转弯点）与淡虚线控制多边形。
 * 跳过条件：正在拖动控制点、非「选择」工具、未选中线路。
 */
function renderControlPoints(p: Project): void {
  controlPointLayer.clearLayers();
  if (draggingControlPoint) return;
  if (getState().tool !== 'select') return;
  const sel = getState().selection;
  const selCp = getState().selectedControlPoint;
  if (!sel || sel.type !== 'line') return;
  const l = p.lines.find((x) => x.id === sel.name);
  if (!l) return;
  const cps = lineControlPoints(l, p);
  // 控制多边形：按曲线控制点顺序连接，直观展示站点与转弯点共同决定线形
  if (cps.length >= 2) {
    L.polyline(cps.map((c) => lonLat(c.coord)), {
      color: l.color,
      weight: 1.5,
      opacity: 0.45,
      dashArray: '3 5',
      interactive: false,
    }).addTo(controlPointLayer);
  }
  for (const cpRef of cps) {
    const isSel = !!selCp && selCp.lineId === l.id && (cpRef.kind === 'station'
      ? selCp.station === cpRef.station
      : selCp.segIndex === cpRef.segIndex && selCp.ptIndex === cpRef.ptIndex);
    const cp = L.marker(lonLat(cpRef.coord), {
      icon: controlPointIcon(l.color, isSel, cpRef.kind === 'station'),
      draggable: true,
      bubblingMouseEvents: false,
      keyboard: false,
    });
    // 点击控制点高亮；拖动开始上锁并记一次撤销快照，拖动中静默改坐标并直接重画线路与站点
    if (cpRef.kind === 'station') {
      const ref = { lineId: l.id, station: cpRef.station };
      cp.on('click', () => setSelectedControlPoint(ref));
      cp.on('dragstart', () => {
        draggingControlPoint = true;
        commitUndo();
      });
      cp.on('drag', () => {
        const ll = cp.getLatLng();
        moveLineStationControlPoint(l.id, cpRef.station, [ll.lng, ll.lat]);
        renderLines(getState().project);
        renderStations(getState().project);
      });
      cp.on('dragend', () => {
        draggingControlPoint = false;
        setSelectedControlPoint(ref);
        markDirty();
      });
    } else {
      const { segIndex, ptIndex } = cpRef;
      const ref = { lineId: l.id, segIndex, ptIndex };
      cp.on('click', () => setSelectedControlPoint(ref));
      cp.on('dragstart', () => {
        draggingControlPoint = true;
        commitUndo();
      });
      cp.on('drag', () => {
        const ll = cp.getLatLng();
        moveSegmentPt(l.id, segIndex, ptIndex, [ll.lng, ll.lat]);
        renderLines(getState().project);
      });
      cp.on('dragend', () => {
        draggingControlPoint = false;
        setSelectedControlPoint(ref);
        markDirty();
      });
    }
    cp.addTo(controlPointLayer);
  }
}

/** 点到线段距离（像素），点 / 线段均为容器像素坐标。 */
function pointSegDist(p: L.Point, a: L.Point, b: L.Point): number {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const len2 = dx * dx + dy * dy;
  let t = len2 === 0 ? 0 : ((p.x - a.x) * dx + (p.y - a.y) * dy) / len2;
  t = Math.max(0, Math.min(1, t));
  const cx = a.x + t * dx;
  const cy = a.y + t * dy;
  return Math.hypot(p.x - cx, p.y - cy);
}

/**
 * 找点击位置最近的段下标（距曲线像素容差内）。
 * 整线控制点插值线路先用与渲染同源的整线曲线定位最近采样点，再映射到最近控制弦所属区间；
 * 其余（导入实测轨道 / 直线 / 圆弧）逐段按曲线采样求点到线段距离。
 * 最近距离超过 12px 判定为「没点在线路上」，返回 -1。用于「点击已选中线路添加转弯点」定位插入段。
 */
function nearestSegIndex(l: Line, latlng: L.LatLng): number {
  const tolerancePx = 12;
  const pt = map.latLngToContainerPoint(latlng);
  const segs = l.segments ?? [];
  const coordOf = (name: string) => lineCoord(l, name);
  // 全部为平滑段即按整线插值定位，地上/地下样式不阻断判断
  const allSmooth = segs.length >= 2 && segs.every(
    (s) => (s.curve ?? 'smooth') === 'smooth',
  );
  const wholeInterp = allSmooth && (l.whole_interp === true || segs.every((s) => !(s.pts && s.pts.length)));
  if (wholeInterp) {
    const chain = lineControlChain(l, coordOf, segs, (s) => isVisibleSegment(l, s));
    const geom = trackCurve(chain.map((n) => n.pt));
    let best = -1;
    let bestD = Infinity;
    for (let j = 0; j + 1 < geom.length; j++) {
      const d = pointSegDist(pt, map.latLngToContainerPoint(lonLat(geom[j])), map.latLngToContainerPoint(lonLat(geom[j + 1])));
      if (d < bestD) { bestD = d; best = j; }
    }
    if (bestD > tolerancePx || best < 0) return -1;
    const anchor = map.latLngToContainerPoint(lonLat(geom[best]));
    let segBest = -1;
    let segD = Infinity;
    for (let i = 0; i + 1 < chain.length; i++) {
      const d = pointSegDist(anchor,
        map.latLngToContainerPoint(lonLat(chain[i].pt)),
        map.latLngToContainerPoint(lonLat(chain[i + 1].pt)));
      if (d < segD) { segD = d; segBest = chain[i + 1].segIndex; }
    }
    return segBest;
  }
  let best = -1;
  let bestD = Infinity;
  for (let i = 0; i < segs.length; i++) {
    const seg = segs[i];
    const ctrl: [number, number][] = [lineCoord(l, seg.a), ...(seg.pts ?? []), lineCoord(l, seg.b)];
    const curve = curveLine(ctrl, seg.curve ?? 'smooth');
    for (let j = 0; j + 1 < curve.length; j++) {
      const a = map.latLngToContainerPoint([curve[j][1], curve[j][0]]);
      const b = map.latLngToContainerPoint([curve[j + 1][1], curve[j + 1][0]]);
      const d = pointSegDist(pt, a, b);
      if (d < bestD) {
        bestD = d;
        best = i;
      }
    }
  }
  return bestD <= tolerancePx ? best : -1;
}

/** 画线草稿预览：按当前线形插值的虚线 + 控制多边形 + 控制点（站点也是控制点）+ 起点圆点。 */
function renderPreview(): void {
  previewLayer.clearLayers();
  const pl = getState().pendingLine;
  if (!pl || pl.geometry.length === 0) return;
  // 控制多边形按「站点 → 段内转弯点 → 站点」顺序连接，与成线后显示的控制点一致
  const cps: [number, number][] = [];
  for (let i = 0; i < pl.station_ids.length; i++) {
    const s = stationByName(pl.station_ids[i]);
    if (s) cps.push([s.lon, s.lat]);
    for (const tp of pl.turnPoints[i] ?? []) cps.push(tp);
  }
  if (cps.length >= 2) {
    L.polyline(cps.map(lonLat), {
      color: pl.color,
      weight: 1.5,
      opacity: 0.45,
      dashArray: '3 5',
      interactive: false,
    }).addTo(previewLayer);
  }
  const latlngs = pl.geometry.map(lonLat);
  L.polyline(latlngs, {
    color: pl.color,
    weight: 5,
    opacity: 0.7,
    dashArray: '8 6',
  }).addTo(previewLayer); // 预测的新线路走向
  // 显示画线草稿自动生成的插值点，与成线后的轨道点口径一致
  addInterpolationDots(pl.geometry, previewLayer);
  L.circleMarker(latlngs[0], { radius: 5, color: pl.color, fillColor: '#fff', fillOpacity: 1 }).addTo(previewLayer); // 起点
  // 站点控制点（方形锚点）与段内转弯点（圆形控制柄），仅作预览展示
  for (let i = 0; i < pl.station_ids.length; i++) {
    const s = stationByName(pl.station_ids[i]);
    if (s) {
      L.marker(lonLat([s.lon, s.lat]), {
        icon: controlPointIcon(pl.color, false, true),
        interactive: false,
        keyboard: false,
      }).addTo(previewLayer);
    }
    for (const tp of pl.turnPoints[i] ?? []) {
      L.marker(lonLat(tp), {
        icon: controlPointIcon(pl.color, false, false),
        interactive: false,
        keyboard: false,
      }).addTo(previewLayer);
    }
  }
}

// ---------- 交互 ----------

/**
 * 绑定所有地图级交互（initMap 调用一次）：
 *   - 地图 click：按当前工具分派 —— 建站 / 画线（Shift 加转弯点）/ 选择（点空白清空选区）；
 *   - mousemove：画线且已有落点时绘制「橡皮筋」预览线，否则清理；
 *   - 全局 keydown：Ctrl+Z 撤销、Ctrl+Shift+Z 或 Ctrl+Y 重做、Enter 完成画线、Esc 取消画线、
 *     Delete/Backspace 优先删除选中的控制点（转弯点直接删、站点控制点走删除站点确认），否则经 confirmNative 删除选中的站 / 线（输入框内不拦截）。
 */
function wireInteractions(): void {
  map.on('click', (e: L.LeafletMouseEvent) => {
    const tool = getState().tool;
    if (tool === 'station') {
      // 建站工具：点已有站等价于选中它，点空白则新建并自动识别名称
      handleAddStation(e.latlng);
    } else if (tool === 'line') {
      // 画线工具：Shift+点击 = 在当前段追加转弯点
      const shift = !!(e.originalEvent as MouseEvent | undefined)?.shiftKey;
      handleLineClick(e.latlng, shift);
    } else {
      // select：点空白清空选区
      const near = findNearStation(e.latlng);
      setSelection(near ? { type: 'station', name: near } : null);
    }
  });

  // 画线工具的橡皮筋线：最后落站 + 已加转弯点 + 鼠标按当前线形插值，预览与成线一致
  map.on('mousemove', (e: L.LeafletMouseEvent) => {
    const pl = getState().pendingLine;
    if (getState().tool === 'line' && pl && pl.station_ids.length > 0) {
      const lastIdx = pl.station_ids.length - 1;
      const last = stationByName(pl.station_ids[lastIdx]);
      const start: [number, number] = last ? [last.lon, last.lat] : [e.latlng.lng, e.latlng.lat];
      const turns = pl.turnPoints[lastIdx] ?? [];
      const mouse: [number, number] = [e.latlng.lng, e.latlng.lat];
      // 平滑线形带上前一站作为切线参考，使橡皮筋在最后落站处与整线插值方向圆顺衔接
      if (pl.curve === 'smooth') {
        const prev = lastIdx > 0 ? stationByName(pl.station_ids[lastIdx - 1]) : null;
        const ctrl: [number, number][] = prev ? [[prev.lon, prev.lat], start, ...turns, mouse] : [start, ...turns, mouse];
        drawHoverLine(trackCurve(ctrl));
      } else {
        drawHoverLine(curveLine([start, ...turns, mouse], pl.curve));
      }
    } else if (hoverLine) {
      clearHoverLine();
    }
  });

  // 全局快捷键（输入框 / 文本域内不拦截，交给原生编辑行为）
  document.addEventListener('keydown', (e: KeyboardEvent) => {
    const target = e.target as HTMLElement | null;
    if (target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA')) return;
    // 撤销 / 重做
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'z') {
      e.preventDefault();
      if (e.shiftKey) redo();
      else undo();
      return;
    }
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'y') {
      e.preventDefault();
      redo();
      return;
    }
    // 画线草稿：Enter 完成、Esc 取消
    if (e.key === 'Enter' && getState().pendingLine) {
      finishPendingLine();
    } else if (e.key === 'Escape' && getState().pendingLine) {
      setPendingLine(null);
      clearHoverLine();
    } else if ((e.key === 'Delete' || e.key === 'Backspace') && getState().tool === 'select') {
      // 优先删除选中的控制点：转弯点直接移除；站点控制点走「删除站点」确认流程；否则删除选中的站 / 线
      const cp = getState().selectedControlPoint;
      if (cp && cp.station) {
        setSelection({ type: 'station', name: cp.station });
        deleteSelection();
      } else if (cp && cp.segIndex !== undefined && cp.ptIndex !== undefined) {
        removeSegmentPt(cp.lineId, cp.segIndex, cp.ptIndex);
        setSelectedControlPoint(null);
      } else {
        deleteSelection();
      }
    }
  });
}

/** 画（或重画）画线橡皮筋：把旧线移除后按插值曲线点列新建一条灰色虚线。 */
function drawHoverLine(points: [number, number][]): void {
  clearHoverLine();
  if (points.length < 2) return;
  hoverLine = L.polyline(points.map(lonLat), {
    color: '#888',
    weight: 2,
    dashArray: '4 4',
    opacity: 0.6,
  }).addTo(map);
}

/** 移除橡皮筋线并清空引用（取消画线、完成画线、鼠标不在画线工具时调用）。 */
function clearHoverLine(): void {
  if (hoverLine) {
    map.removeLayer(hoverLine);
    hoverLine = null;
  }
}

/**
 * 点击线路折线（仅在「选择」工具下生效；其他工具下点击会穿透地图 click 做建站 / 画线）。
 * 两种行为：
 *   - 该线尚未选中 → 仅切换选区为这条线路；
 *   - 该线已选中 → 视为「在这条线上加点」：用 nearestSegIndex 找点击处最近的区间，
 *     在 12px 容差内则把点击坐标追加为该段的一个转弯点（addSegmentPt，自动进撤销栈）。
 */
function onLineClick(id: string, latlng?: L.LatLng): void {
  if (getState().tool !== 'select') return;
  const sel = getState().selection;
  if (sel?.type === 'line' && sel.name === id && latlng) {
    // 点击已选中线路的曲线 → 在该处添加关键点（转弯点）
    const l = getState().project.lines.find((x) => x.id === id);
    if (l) {
      const segIndex = nearestSegIndex(l, latlng);
      if (segIndex >= 0) addSegmentPt(id, segIndex, [latlng.lng, latlng.lat]);
    }
  } else {
    setSelection({ type: 'line', name: id });
  }
}

/**
 * 站点标记拖动结束：把新的主坐标写入，并同步到该站经过的所有线路的平台坐标。
 *
 * 注意：站点坐标有两个来源——主坐标 (lat, lon) 与每线独立的 platform_coords；
 * 拖动主标记视为「整站平移」，因此所有经过线路的 platform_coords 一并覆盖为新位置；
 * 又因 upsertStation 会替换 store 里的站点对象，必须先在局部变量上组装好再一次性写入。
 */
function onStationDragEnd(name: string, marker: L.Marker): void {
  const ll = marker.getLatLng();
  const st = stationByName(name);
  if (!st) return;
  const p = getState().project;
  // 同步该站所有经过线路上的平台坐标（渲染时按 platform_coords 优先取点）
  const pc: Record<string, [number, number]> = { ...(st.platform_coords ?? {}) };
  for (const l of p.lines) {
    if (l.station_ids.includes(name)) pc[l.id] = [ll.lng, ll.lat];
  }
  // upsertStation 会替换 store 里的站点对象，必须先组装好再一次写入
  upsertStation({ ...st, lat: ll.lat, lon: ll.lng, platform_coords: pc });
}

/**
 * 建站工具点击：命中已有站（14px 容差）则只是选中；否则先用占位名「新站点」立即建站并选中，
 * 再异步逆地理编码把站名改成最近 POI / 居民地名称（用户可随时在内联表单里再改）。
 */
function handleAddStation(latlng: L.LatLng): void {
  const near = findNearStation(latlng);
  if (near) {
    setSelection({ type: 'station', name: near });
    return;
  }
  // 先以占位名立即建站，再异步自动识别真实名称（不打断用户）
  const temp = uniqueStationName('新站点');
  upsertStation({ name: temp, lon: latlng.lng, lat: latlng.lat, city: getState().project.key_city });
  setSelection({ type: 'station', name: temp });
  autoRenameStation(temp, latlng.lat, latlng.lng);
}

/** 生成唯一站点名（同名则追加序号 2、3…），避免与既有站点重名冲突。 */
function uniqueStationName(base: string): string {
  const names = new Set(getState().project.stations.map((s) => s.name));
  if (!names.has(base)) return base;
  let i = 2;
  while (names.has(`${base}${i}`)) i++;
  return `${base}${i}`;
}

/** 异步逆地理编码识别站点名：优先最近 POI，其次最近居民地；失败则保留占位名。 */
/**
 * 异步逆地理编码识别站点名：优先最近 POI，其次最近居民地；失败则保留占位名。
 * 改名成功后还要检查当前画线草稿：若草稿的 station_ids 里引用了占位名，需同步替换，
 * 否则后续提交线路时会找不到站点。
 */
async function autoRenameStation(tempName: string, lat: number, lon: number): Promise<void> {
  let cand: string | null = null;
  try {
    const r = await api.reverse(lat, lon);
    cand = r.nearest_poi?.name || r.nearest_place?.name || null;
  } catch {
    /* 网络/无索引时静默，保留占位名供用户编辑 */
  }
  if (!cand || cand === tempName) return;
  // 去重后改名（store 会同步迁移线路引用与选区）
  const name = uniqueStationName(cand);
  renameStation(tempName, name);
  // 若在画线草稿中，同步草稿里的站名引用
  const pl = getState().pendingLine;
  if (pl && pl.station_ids.includes(tempName)) {
    pl.station_ids = pl.station_ids.map((n) => (n === tempName ? name : n));
    setPendingLine({ ...pl });
  }
  showToast(`已自动识别站点名 ${name}（可在信息页编辑）`);
}

/** 新建一条空白画线草稿（分配新线路 id、取一个未占用的调色板颜色、沿用当前线形）。 */
function newPendingLine(): PendingLine {
  return {
    id: nextLineId(),
    name: '',
    color: pickColor(),
    curve: getState().curve,
    station_ids: [],
    turnPoints: [],
    geometry: [],
  };
}

/**
 * 找到以某站为端点的线路（优先终点，其次起点）。画线时首次点到端点站即进入「延长」模式。
 * 返回命中的线路与端点位置（true=线路末尾，false=线路开头）。
 */
function lineEndingAt(name: string): { line: Line; atEnd: boolean } | null {
  for (const l of getState().project.lines) {
    if (l.station_ids.length < 2) continue;
    if (l.station_ids[l.station_ids.length - 1] === name) return { line: l, atEnd: true };
    if (l.station_ids[0] === name) return { line: l, atEnd: false };
  }
  return null;
}

/** 该站是否为线路的首站或末站（判定「延长」与「支线分叉」的前提）。 */
function isLineEndpoint(l: Line, name: string): boolean {
  return l.station_ids.length >= 2 && (l.station_ids[0] === name || l.station_ids[l.station_ids.length - 1] === name);
}

/**
 * 由画线草稿（站序 + 转弯点）生成站间段。
 * 约定：turnPoints[i] 是第 i 段（station_ids[i] → station_ids[i+1]）的转弯点；
 * 段数与站点数始终满足 segments.length = station_ids.length - 1（循环只到倒数第二站）。
 * 每段线形沿用草稿当前 curve；无转弯点的段不写 pts 字段。
 */
function pendingToSegments(pl: PendingLine): LineSegment[] {
  const segments: LineSegment[] = [];
  for (let i = 0; i + 1 < pl.station_ids.length; i++) {
    const seg: LineSegment = { a: pl.station_ids[i], b: pl.station_ids[i + 1], curve: pl.curve };
    const tp = pl.turnPoints[i] ?? [];
    if (tp.length) seg.pts = tp;
    segments.push(seg);
  }
  return segments;
}

/**
 * 反转一组站间段（整线反向）。
 * 约束：段顺序要逆序、每段的 a / b 要互换、段内转弯点 pts 也要逆序，
 * 否则样条曲线方向会与新的站序不一致（曲线形状错位）。
 */
function reverseSegmentsLocal(segs: LineSegment[]): LineSegment[] {
  return segs.map((seg) => ({ ...seg, a: seg.b, b: seg.a, pts: seg.pts ? [...seg.pts].reverse() : seg.pts })).reverse();
}

/**
 * 画线预览折线：按当前线形插值生成，与成线后的 lineGeometry 口径完全一致。
 * 平滑线形按「站点 + 各段控制点」整线 Hermite 插值，任一段有控制点时其余段也自动插值不断成折线；
 * 直线 / 圆弧线形逐段调用 curveLine（起点站 + 段内转弯点 + 终点站）。
 * 单站草稿返回该站单点，供橡皮筋线起点使用；结果写入 pendingLine.geometry。
 */
function pendingGeometry(pl: PendingLine): [number, number][] {
  const coordOf = (name: string): [number, number] => {
    const s = stationByName(name);
    return s ? [s.lon, s.lat] : [0, 0];
  };
  if (pl.curve === 'smooth' && pl.station_ids.length >= 2) {
    const ctrl: [number, number][] = [];
    for (let i = 0; i < pl.station_ids.length; i++) {
      ctrl.push(coordOf(pl.station_ids[i]));
      for (const tp of pl.turnPoints[i] ?? []) ctrl.push(tp);
    }
    return trackCurve(ctrl);
  }
  const pts: [number, number][] = [];
  for (let i = 0; i + 1 < pl.station_ids.length; i++) {
    const ctrl: [number, number][] = [
      coordOf(pl.station_ids[i]),
      ...(pl.turnPoints[i] ?? []),
      coordOf(pl.station_ids[i + 1]),
    ];
    const curve = curveLine(ctrl, pl.curve);
    pts.push(...(i === 0 ? curve : curve.slice(1)));
  }
  if (pts.length >= 2) return pts;
  return pl.station_ids.length ? [coordOf(pl.station_ids[0])] : [];
}

/**
 * 画线工具点击处理：pendingLine 状态机的唯一推进入口。
 *
 * 每次点击可能改变草稿的三种形态（见 store.PendingLine 注释：新建 / 延长 / 支线）：
 *   1. 点在站点上（14px 容差内）：
 *      - 与最后一个落点重复 → 忽略；
 *      - 若草稿还是空草稿（未进入延长 / 支线模式）：点到某条线路的端点站 → 转为「延长该线路」模式
 *        （继承原线路名与颜色，预置该端点站）；若点到「当前选中线路」的中间站 → 转为「创建支线」模式
 *        （新线从该分叉站开始，名称默认「原线名支线」）；
 *      - 其余情况：直接把该站追加到站序末尾（同一站可再次点击以构成环线）。
 *   2. Shift + 点击空白：给「最后一段」（最后一站到下一站之间）追加一个转弯点 turnPoints[last]；
 *      尚未落任何站则提示先点起点。
 *   3. 点击空白（无 Shift）：在该处立刻建一个占位名站点（自动逆地理编码改名），并作为下一站追加。
 *
 * 收尾：每步都重算预览几何 pendingGeometry → setPendingLine 触发重绘 → renderPreview 刷新预览折线。
 * 提交落库在 finishPendingLine（Enter 或「完成当前线路」按钮）。
 */
function handleLineClick(latlng: L.LatLng, shiftKey: boolean): void {
  const near = findNearStation(latlng);
  const pl = getState().pendingLine ?? newPendingLine();
  if (near) {
    const last = pl.station_ids[pl.station_ids.length - 1];
    if (near === last) return; // 重复点击同一站：不作处理
    // 第一次点击站点：判断延长已有线路 / 创建支线
    if (pl.station_ids.length === 0 && !pl.extendLineId && !pl.branchFrom) {
      const ending = lineEndingAt(near);
      if (ending) {
        // 命中某条线路的端点 → 进入延长模式，继承原线名称与颜色
        pl.extendLineId = ending.line.id;
        pl.extendAtEnd = ending.atEnd;
        pl.name = ending.line.name;
        pl.color = ending.line.color;
        pl.station_ids.push(near);
        pl.turnPoints.push([]);
        pl.geometry = pendingGeometry(pl);
        setPendingLine({ ...pl });
        renderPreview();
        showToast(`延长线路 ${ending.line.name}，继续点击站点（Enter 完成）`);
        return;
      }
      // 点到当前选中线路的中间站 → 进入支线模式（从该分叉站另起一条新线）
      const sel = getState().selection;
      if (sel?.type === 'line') {
        const l = getState().project.lines.find((x) => x.id === sel.name);
        if (l && l.station_ids.includes(near) && !isLineEndpoint(l, near)) {
          pl.branchFrom = { lineId: l.id, station: near };
          pl.name = `${l.name}支线`;
          pl.color = l.color;
          pl.station_ids.push(near);
          pl.turnPoints.push([]);
          pl.geometry = pendingGeometry(pl);
          setPendingLine({ ...pl });
          renderPreview();
          showToast(`从 ${near} 分叉创建支线，继续点击站点（Enter 完成）`);
          return;
        }
      }
    }
    // 普通落站：追加到站序，并为「新的一段」预建空的转弯点数组，保证 turnPoints[i] 与段下标对齐
    pl.station_ids.push(near);
    pl.turnPoints.push([]);
  } else if (shiftKey) {
    // 转弯点：属于最后一段（最后一站 → 下一个将要落的站）
    if (pl.station_ids.length === 0) {
      showToast('请先点击一个站点作为起点');
      return;
    }
    const segIdx = pl.station_ids.length - 1; // 转弯点归属的段下标 = 最后一站的下标
    while (pl.turnPoints.length <= segIdx) pl.turnPoints.push([]); // 补齐未闭合段的数组
    pl.turnPoints[segIdx].push([latlng.lng, latlng.lat]);
  } else {
    // 空白处建站并连接（名称自动识别，可稍后编辑）
    const temp = uniqueStationName('新站点');
    upsertStation({ name: temp, lon: latlng.lng, lat: latlng.lat, city: getState().project.key_city });
    pl.station_ids.push(temp);
    pl.turnPoints.push([]);
    autoRenameStation(temp, latlng.lat, latlng.lng);
  }
  // 草稿内容变化后重算预览几何并通知重绘
  pl.geometry = pendingGeometry(pl);
  setPendingLine({ ...pl });
  renderPreview();
}

/**
 * 完成当前画线草稿（Enter / 「完成当前线路」按钮 / 嵌入宿主命令触发）。
 * 分支处理：
 *   - 站点不足 2 个 → Toast 提示并保留草稿；
 *   - 延长模式（extendLineId）→ 交给 finishExtendLine 追加到原线路；
 *   - 支线模式（branchFrom）→ 交给 finishBranchLine 新建支线；
 *   - 普通新建 → 由站序 + 转弯点生成 segments 后新建线路，名称缺省「线路 <id>」。
 * 成功收尾时统一：清空草稿、移除橡皮筋、切回「选择」工具、Toast 提示（新线路名可在左侧表单继续改）。
 */
export function finishPendingLine(): void {
  const pl = getState().pendingLine;
  if (!pl) return;
  if (pl.station_ids.length < 2) {
    showToast('线路至少需要 2 个站点');
    return;
  }
  if (pl.extendLineId) {
    finishExtendLine(pl);
    return;
  }
  if (pl.branchFrom) {
    finishBranchLine(pl);
    return;
  }
  // 普通新建：站序 → 区间台账；upsertLine 的 markDirty 会按插值曲线自动生成轨道折线
  const segments = pendingToSegments(pl);
  const line: Line = {
    id: pl.id,
    name: pl.name.trim() || `线路 ${pl.id}`,
    color: pl.color,
    station_ids: [...pl.station_ids],
    geometry: pl.geometry,
    segments,
    // 平滑线形启用整线控制点插值：任一段加控制点后其余段也会自动插值
    whole_interp: pl.curve === 'smooth' ? true : undefined,
  };
  upsertLine(line);
  // 收尾：清预览、清草稿、退出画线工具
  clearHoverLine();
  setPendingLine(null);
  setTool('select');
  showToast(`已创建线路 ${line.name}（左侧表单可随时改名 / 改色）`);
}

/**
 * 延长已有线路：把画线草稿的新站追加到原线路端点。
 * 约束：
 *   - 草稿第 0 站就是原线路的端点站（已在原线中），故新站取 station_ids.slice(1)；
 *   - 原线路若有 segments 台账，则新旧区间直接拼接；旧数据无 segments 时先用原站序补生成一份；
 *   - 接在开头（extendAtEnd=false）时，新站序与新段都要整体反向，保证方向仍是「起点 → 终点」。
 */
function finishExtendLine(pl: PendingLine): void {
  const p = getState().project;
  const l = p.lines.find((x) => x.id === pl.extendLineId);
  if (!l) {
    showToast('原线路不存在');
    setPendingLine(null);
    return;
  }
  // 原线路的区间台账（旧数据缺省时按站序补直线/当前线形段）
  const baseSegs = l.segments ?? pendingToSegments({ ...pl, station_ids: l.station_ids, turnPoints: [] });
  const newSegs = pendingToSegments(pl);
  const newStations = pl.station_ids.slice(1); // 去掉已在原线的端点站
  if (pl.extendAtEnd) {
    // 接在终点之后：直接拼接
    l.station_ids = l.station_ids.concat(newStations);
    l.segments = baseSegs.concat(newSegs);
  } else {
    // 接在起点之前：新站序、新段（含段内转弯点）均需反转后再拼到原线前面
    l.station_ids = [...newStations].reverse().concat(l.station_ids);
    l.segments = reverseSegmentsLocal(newSegs).concat(baseSegs);
  }
  if (pl.curve === 'smooth') l.whole_interp = true;
  upsertLine(l);
  clearHoverLine();
  setPendingLine(null);
  setTool('select');
  showToast(`已延长线路 ${l.name}`);
}

/**
 * 创建支线：从分叉站画出一条新线路（共享该站）。
 * 与主线独立成条：草稿第 0 站（分叉站）属于两条线，因此该站自动成为换乘站；
 * 名称 / 颜色缺省继承原线（「原线名支线」），最后按最新站点重算几何缓存。
 */
function finishBranchLine(pl: PendingLine): void {
  const p = getState().project;
  const src = p.lines.find((x) => x.id === pl.branchFrom!.lineId);
  const segments = pendingToSegments(pl);
  const line: Line = {
    id: pl.id,
    name: pl.name.trim() || (src ? `${src.name}支线` : '支线'),
    color: pl.color || src?.color || pickColor(),
    station_ids: [...pl.station_ids],
    geometry: pl.geometry,
    segments,
    whole_interp: pl.curve === 'smooth' ? true : undefined,
  };
  upsertLine(line);
  clearHoverLine();
  setPendingLine(null);
  setTool('select');
  showToast(`已创建支线 ${line.name}`);
}

/**
 * 删除当前选区（Delete / Backspace 键触发，且没有选中转弯点时）：
 * 先用 confirmNative 弹 Windows 原生确认框，确认后才调用 removeStation / removeLine 并清空选区；
 * 取消则什么都不做。站点删除的重连保形逻辑见 store.removeStation。
 */
function deleteSelection(): void {
  const sel = getState().selection;
  if (!sel) return;
  if (sel.type === 'station') {
    void confirmNative(`删除站点 ${sel.name}？`, '删除站点').then((ok) => {
      if (!ok) return;
      removeStation(sel.name);
      setSelection(null);
    });
  } else if (sel.type === 'line') {
    const l = getState().project.lines.find((x) => x.id === sel.name);
    void confirmNative(`删除线路 ${l?.name ?? sel.name}？`, '删除线路').then((ok) => {
      if (!ok) return;
      removeLine(sel.name);
      setSelection(null);
    });
  }
}

/** 在像素容差（14px）内查找最近站点：建站 / 画线 / 点击空白时用于判断是否点中了已有站点，没命中返回 null。 */
function findNearStation(latlng: L.LatLng): string | null {
  const p = getState().project;
  const tolerancePx = 14;
  const pt = map.latLngToContainerPoint(latlng);
  let best: string | null = null;
  let bestD = Infinity;
  for (const s of p.stations) {
    const sp = map.latLngToContainerPoint([s.lat, s.lon]);
    const d = Math.hypot(sp.x - pt.x, sp.y - pt.y);
    if (d < tolerancePx && d < bestD) {
      bestD = d;
      best = s.name;
    }
  }
  return best;
}

// ---------- 搜索结果标记 ----------

/**
 * 把搜索结果画成地图标记（由 ui.ts 搜索成功后调用）：编号气泡 + 站点名 tooltip；
 * 点击标记等同点击结果列表里的「建站」（useSearchResult）。每次调用先清空上一批结果。
 */
export function showSearchResults(hits: SearchHit[]): void {
  searchLayer.clearLayers();
  hits.forEach((h, i) => {
    const marker = L.circleMarker([h.lat, h.lon], {
      radius: 7,
      color: '#12b7f5',
      weight: 2,
      fillColor: '#12b7f5',
      fillOpacity: 0.35,
    });
    marker.bindTooltip(`${i + 1}. ${h.name}`, { direction: 'top' });
    marker.on('click', () => {
      useSearchResult(h);
    });
    marker.addTo(searchLayer);
  });
}

/** 清空搜索结果标记（重新搜索或关闭结果列表时调用）。 */
export function clearSearchMarkers(): void {
  searchLayer.clearLayers();
}

/**
 * 以搜索结果为站点：直接建站（用户已点击「建站」，或点击了地图上的搜索标记）。
 * 同名站点已存在时只定位并选中（提示已存在），不覆盖原有坐标与设施信息。
 */
export function useSearchResult(h: SearchHit): void {
  const name = h.name;
  const existing = stationByName(name);
  if (existing) {
    flyTo(existing.lat, existing.lon);
    setSelection({ type: 'station', name });
    showToast(`站点 ${name} 已存在`);
    return;
  }
  upsertStation({ name, lon: h.lon, lat: h.lat, city: getState().project.key_city });
  flyTo(h.lat, h.lon);
  setSelection({ type: 'station', name });
  showToast(`已在 ${name} 处新建站点`);
}

// ---------- 线路配色 ----------

/** 新线路默认调色板（按顺序取第一个未被已用线路占用的颜色）。 */
const PALETTE = ['#e24b4a', '#12b7f5', '#2e9e44', '#f5a623', '#8b5cf6', '#ec4899', '#14b8a6', '#64748b', '#a23337', '#1d4ed8'];

/** 为新线路挑一个当前未被占用的颜色；全部占用时按线路数取模回绕。 */
function pickColor(): string {
  const used = new Set(getState().project.lines.map((l) => l.color.toLowerCase()));
  for (const c of PALETTE) {
    if (!used.has(c.toLowerCase())) return c;
  }
  return PALETTE[getState().project.lines.length % PALETTE.length];
}
