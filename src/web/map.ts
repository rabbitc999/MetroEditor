// Leaflet 地图与渲染、交互。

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
import { curveLine } from '../shared/curves';
import { haversineM, lineGeometry } from '../shared/metro';
import { api } from './api';

export let map: L.Map;

const stationLayer = L.layerGroup();
const lineLayer = L.layerGroup();
const transferShapeLayer = L.layerGroup();
const platformHandleLayer = L.layerGroup();
const controlPointLayer = L.layerGroup();
const previewLayer = L.layerGroup();
const searchLayer = L.layerGroup();

let tileLayer: L.TileLayer | null = null;
let hoverLine: L.Polyline | null = null;
let draggingControlPoint = false;

// ---------- 本地矢量底图（有本地数据则默认优先）+ OSM 云瓦片（兜底）----------
const basemapLayer = L.layerGroup(); // 本地路网/水系矢量层（置于最底层）
let basemapRenderer: L.Renderer | null = null; // 持久化 canvas 渲染器，避免重复 addLayer 造成泄漏
let localOsmAvailable = false;
let localBaseStyle: 'osm' | 'dark' | 'none' = 'osm';
let basemapFetchTimer: number | undefined;
let basemapRequestSeq = 0;

// 低于此缩放级别用云瓦片（避免全国视图加载海量矢量）
const LOCAL_MIN_ZOOM = 11;

const BASEMAP_PALETTES = {
  osm: {
    bg: '#f2efe9',
    water: '#a6cbe8',
    rail: '#b0b4ba',
    motorway: '#f3a92f',
    trunk: '#f7c05a',
    primary: '#fce6a8',
    secondary: '#ffffff',
    tertiary: '#f7f7f7',
  },
  dark: {
    bg: '#191b1f',
    water: '#27405c',
    rail: '#565c68',
    motorway: '#d99a3d',
    trunk: '#b98a4a',
    primary: '#8a8f9c',
    secondary: '#6a6f7c',
    tertiary: '#494e58',
  },
} as const;

const stationMarkers = new Map<string, L.Marker>();
const stationLabelPrio = new Map<string, number>(); // 标签避让优先级：选中 0 / 换乘 1 / 普通 2
let declutterTimer: number | undefined;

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

function lonLat([lon, lat]: [number, number]): L.LatLngExpression {
  return [lat, lon];
}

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

  setTileStyle('osm');

  basemapLayer.addTo(map);
  stationLayer.addTo(map);
  lineLayer.addTo(map);
  transferShapeLayer.addTo(map);
  platformHandleLayer.addTo(map);
  controlPointLayer.addTo(map);
  previewLayer.addTo(map);
  searchLayer.addTo(map);

  wireInteractions();
  initLocalBasemap();
  updateStationLabelSize();
  map.on('zoomend', () => {
    updateStationLabelSize();
    scheduleStationDeclutter();
  });
  render();
  subscribe(render);
}

export function setTileStyle(style: 'osm' | 'dark' | 'none'): void {
  (window as unknown as { __tileStyle: string }).__tileStyle = style;
  localBaseStyle = style;
  refreshBasemap();
}

/** 本地矢量底图优先：本地数据可用且缩放到城市级时用本地，否则用 OSM 云瓦片。 */
function refreshBasemap(): void {
  if (!map) return;
  const style = localBaseStyle;
  const useLocal = localOsmAvailable && style !== 'none' && map.getZoom() >= LOCAL_MIN_ZOOM;
  if (useLocal) {
    if (tileLayer) {
      map.removeLayer(tileLayer);
      tileLayer = null;
    }
    map.getContainer().style.background = BASEMAP_PALETTES[style === 'dark' ? 'dark' : 'osm'].bg;
    scheduleBasemapFetch();
  } else {
    ensureCloudTileLayer(style);
    map.getContainer().style.background = '';
    basemapLayer.clearLayers();
  }
}

/** 保证 OSM 云瓦片层与目标样式一致（none 则移除）。 */
function ensureCloudTileLayer(style: 'osm' | 'dark' | 'none'): void {
  if (tileLayer) {
    const cur = (tileLayer as L.TileLayer & { __style?: string }).__style;
    if (cur === style) return;
    map.removeLayer(tileLayer);
    tileLayer = null;
  }
  if (style === 'none') return;
  if (style === 'osm') {
    tileLayer = L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', {
      maxZoom: 19,
      attribution: '&copy; OpenStreetMap contributors',
    });
  } else {
    tileLayer = L.tileLayer('https://{s}.basemaps.cartocdn.com/dark_all/{z}/{x}/{y}{r}.png', {
      maxZoom: 19,
      attribution: '&copy; OpenStreetMap &copy; CARTO',
    });
  }
  (tileLayer as L.TileLayer & { __style?: string }).__style = style;
  tileLayer.addTo(map);
}

/** 探测本地底图数据可用性，并监听视口变化按需拉取。 */
async function initLocalBasemap(): Promise<void> {
  try {
    const st = await api.osmbaseStatus();
    localOsmAvailable = st.available;
  } catch {
    localOsmAvailable = false;
  }
  refreshBasemap();
  map.on('moveend', refreshBasemap);
  map.on('zoomend', refreshBasemap);
}

function scheduleBasemapFetch(): void {
  if (basemapFetchTimer) window.clearTimeout(basemapFetchTimer);
  basemapFetchTimer = window.setTimeout(fetchAndRenderBasemap, 250);
}

async function fetchAndRenderBasemap(): Promise<void> {
  if (!localOsmAvailable || localBaseStyle === 'none' || map.getZoom() < LOCAL_MIN_ZOOM) return;
  const seq = ++basemapRequestSeq;
  const b = map.getBounds();
  const padLon = (b.getEast() - b.getWest()) * 0.35;
  const padLat = (b.getNorth() - b.getSouth()) * 0.35;
  const minLon = Math.max(-180, b.getWest() - padLon);
  const minLat = Math.max(-90, b.getSouth() - padLat);
  const maxLon = Math.min(180, b.getEast() + padLon);
  const maxLat = Math.min(90, b.getNorth() + padLat);
  try {
    const fc = await api.osmbaseTiles([minLon, minLat, maxLon, maxLat]);
    if (seq !== basemapRequestSeq) return; // 已被更新的请求取代
    renderBasemapFeatures(fc.features);
  } catch {
    if (seq !== basemapRequestSeq) return;
    // 本地底图读取失败：回退 OSM 云瓦片
    localOsmAvailable = false;
    ensureCloudTileLayer(localBaseStyle);
    map.getContainer().style.background = '';
    basemapLayer.clearLayers();
  }
}

function basemapFeatureStyle(feat: { properties?: { kind?: string; cls?: string } }): L.PathOptions {
  const props = feat.properties ?? {};
  const kind = props.kind;
  const cls = props.cls ?? '';
  const pal = BASEMAP_PALETTES[localBaseStyle === 'dark' ? 'dark' : 'osm'];
  if (kind === 'water') return { color: pal.water, weight: 2, opacity: 0.85 };
  if (kind === 'rail') return { color: pal.rail, weight: 1.5, opacity: 0.9, dashArray: '7 3' };
  if (cls.startsWith('motorway') || cls.startsWith('trunk')) return { color: pal.motorway, weight: 3, opacity: 0.95 };
  if (cls.startsWith('primary')) return { color: pal.primary, weight: 2.5, opacity: 0.9 };
  if (cls.startsWith('secondary')) return { color: pal.secondary, weight: 2, opacity: 0.9 };
  return { color: pal.tertiary, weight: 1.5, opacity: 0.85 };
}

function renderBasemapFeatures(features: unknown[]): void {
  if (!basemapRenderer) basemapRenderer = L.canvas({ padding: 0.5 });
  basemapLayer.clearLayers();
  const g = L.geoJSON({ type: 'FeatureCollection', features } as GeoJSON.FeatureCollection, {
    interactive: false,
    style: (feat) => ({
      ...basemapFeatureStyle(feat as { properties?: { kind?: string; cls?: string } }),
      renderer: basemapRenderer!,
    }),
  });
  g.addTo(basemapLayer);
}

export function flyTo(lat: number, lon: number, zoom?: number): void {
  map.flyTo([lat, lon], zoom ?? Math.max(map.getZoom(), 13));
}

export function flyToStation(name: string): void {
  const st = stationByName(name);
  if (st) flyTo(st.lat, st.lon);
}

export function fitProject(): void {
  const p = getState().project;
  if (p.stations.length === 0) return;
  const bounds = L.latLngBounds(p.stations.map((s) => [s.lat, s.lon] as L.LatLngExpression));
  map.fitBounds(bounds, { padding: [40, 40] });
}

// ---------- 渲染 ----------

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
  const rel = Math.pow(2, map.getZoom() - 9.5);
  const px = Math.min(16, Math.max(6, 10 * Math.pow(rel, 0.6)));
  map.getContainer().style.setProperty('--station-label-size', `${px.toFixed(1)}px`);
}

function scheduleStationDeclutter(): void {
  if (declutterTimer) window.clearTimeout(declutterTimer);
  declutterTimer = window.setTimeout(declutterStationLabels, 90);
}

/** 站名标签避让：优先级高的保留，互相重叠的隐藏（缩小后自动隐藏标签）。 */
function declutterStationLabels(): void {
  type Box = { el: HTMLElement; pri: number; x: number; y: number; w: number; h: number };
  const all: { name: string; el: HTMLElement }[] = [];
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
  const pad = 2;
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
    marker.on('click', () => {
      if (selectMode) setSelection({ type: 'station', name: st.name });
    });
    marker.on('dragend', () => onStationDragEnd(st.name, marker));
    marker.addTo(stationLayer);
    stationMarkers.set(st.name, marker);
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

function linesThrough(p: Project, name: string): Line[] {
  return p.lines.filter((l) => l.station_ids.includes(name));
}

function stationLineIds(p: Project, name: string): string[] {
  return linesThrough(p, name).map((l) => l.id);
}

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

/** 去重后的平台坐标点集合。 */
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

/** 选中换乘站时，画各线平台坐标的可拖动 handle。 */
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
  st.platform_coords = st.platform_coords ?? {};
  st.platform_coords[lineId] = snapped;
  recenterTransferStation(st);
  upsertStation({ ...st });
  markDirty();
}

/** 换乘站主坐标 = 各线平台坐标均值，保证主标记落在各线坐标之间。 */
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
  const weight = selected ? 8 : 5;
  const opts: L.PolylineOptions = { color, weight, opacity: future ? 0.55 : 0.95, lineJoin: 'round', lineCap: 'round', bubblingMouseEvents: false };
  if (future) opts.dashArray = '8 6';
  else if (type === 'elevated') opts.dashArray = '6 4';
  else if (type === 'surface') opts.dashArray = '2 4';
  return opts;
}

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
    const coordOf = (name: string): [number, number] => {
      const s = stationMap.get(name);
      if (!s) return [0, 0];
      const pc = s.platform_coords?.[l.id];
      return pc && pc.length >= 2 ? [pc[0], pc[1]] : [s.lon, s.lat];
    };
    // 逐段渲染：支持曲线 + 地上地下区间样式 + 未来延伸段虚线
    // 改线/撤销线路在未来模式用未来方向段（future_segments），其余情况用主线段。
    const segs = futureMode && l.future_segments?.length
      ? l.future_segments
      : l.segments && l.segments.length
        ? l.segments
        : null;
    if (segs) {
      for (const seg of segs) {
        const aFuture = isFutureStop(l, seg.a);
        const bFuture = isFutureStop(l, seg.b);
        // 现在模式：跳过含未来站的区间（只画已开通段）
        if (!futureMode && (aFuture || bFuture)) continue;
        // 未来模式：跳过含「未来撤销站」的区间（只画未来线位）
        if (futureMode && (isRemovedStop(l, seg.a) || isRemovedStop(l, seg.b))) continue;
        const ctrl: [number, number][] = [coordOf(seg.a), ...(seg.pts ?? []), coordOf(seg.b)];
        const curve = curveLine(ctrl, seg.curve ?? 'smooth');
        const latlngs = curve.map(lonLat);
        if (latlngs.length < 2) continue;
        const poly = L.polyline(latlngs, segStyle(l.color, seg.type ?? 'underground', selected, !futureMode && (aFuture || bFuture)));
        poly.on('click', (e) => onLineClick(l.id, e.latlng));
        poly.bindTooltip(l.name, { direction: 'center', className: 'line-label' });
        poly.addTo(lineLayer);
      }
    } else {
      const latlngs = lineLatLngs(l, p);
      if (latlngs.length < 2) continue;
      const poly = L.polyline(latlngs, segStyle(l.color, 'underground', selected, !futureMode && !!l.is_future));
      poly.on('click', (e) => onLineClick(l.id, e.latlng));
      poly.bindTooltip(l.name, { direction: 'center', className: 'line-label' });
      poly.addTo(lineLayer);
    }
  }
}

function lineLatLngs(l: Line, p: Project): L.LatLngExpression[] {
  const stationMap = new Map(p.stations.map((s) => [s.name, s]));
  const path = lineGeometry(l, stationMap);
  if (path.length >= 2) return path.map(lonLat);
  return l.station_ids
    .map((n) => {
      const s = p.stations.find((x) => x.name === n);
      if (!s) return null;
      const pc = s.platform_coords?.[l.id];
      return pc && pc.length >= 2 ? lonLat(pc) : lonLat([s.lon, s.lat]);
    })
    .filter((x): x is L.LatLngExpression => !!x);
}

// ---------- 转弯点（关键点）编辑 ----------

function lineCoord(l: Line, name: string): [number, number] {
  const s = stationByName(name);
  if (!s) return [0, 0];
  const pc = s.platform_coords?.[l.id];
  return pc && pc.length >= 2 ? [pc[0], pc[1]] : [s.lon, s.lat];
}

/** 转弯点（关键点）handle 图标：白底圆点 + 线路色描边（选中为橙色放大）。 */
function controlPointIcon(color: string, selected: boolean): L.DivIcon {
  const sz = selected ? 16 : 12;
  return L.divIcon({
    className: 'control-point-handle' + (selected ? ' selected' : ''),
    html: `<span style="border-color:${color}"></span>`,
    iconSize: [sz, sz],
    iconAnchor: [sz / 2, sz / 2],
  });
}

/** 选中线路后渲染各段转弯点 handle（可拖动控制轨道半径）。 */
function renderControlPoints(p: Project): void {
  controlPointLayer.clearLayers();
  if (draggingControlPoint) return;
  if (getState().tool !== 'select') return;
  const sel = getState().selection;
  const selCp = getState().selectedControlPoint;
  if (!sel || sel.type !== 'line') return;
  const l = p.lines.find((x) => x.id === sel.name);
  if (!l || !l.segments) return;
  l.segments.forEach((seg, segIndex) => {
    (seg.pts ?? []).forEach((pt, ptIndex) => {
      const isSel = !!selCp && selCp.lineId === l.id && selCp.segIndex === segIndex && selCp.ptIndex === ptIndex;
      const cp = L.marker([pt[1], pt[0]], {
        icon: controlPointIcon(isSel ? '#f59e0b' : l.color, isSel),
        draggable: true,
        bubblingMouseEvents: false,
      });
      cp.on('click', () => setSelectedControlPoint({ lineId: l.id, segIndex, ptIndex }));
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
        setSelectedControlPoint({ lineId: l.id, segIndex, ptIndex });
        markDirty();
      });
      cp.addTo(controlPointLayer);
    });
  });
}

/** 点到线段距离（像素）。 */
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

/** 找点击位置最近的段下标（距曲线像素容差内）。 */
function nearestSegIndex(l: Line, latlng: L.LatLng): number {
  const tolerancePx = 12;
  const pt = map.latLngToContainerPoint(latlng);
  const segs = l.segments ?? [];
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

function renderPreview(): void {
  previewLayer.clearLayers();
  const pl = getState().pendingLine;
  if (!pl || pl.geometry.length === 0) return;
  const latlngs = pl.geometry.map(lonLat);
  L.polyline(latlngs, {
    color: pl.color,
    weight: 5,
    opacity: 0.7,
    dashArray: '8 6',
  }).addTo(previewLayer);
  L.circleMarker(latlngs[0], { radius: 5, color: pl.color, fillColor: '#fff', fillOpacity: 1 }).addTo(previewLayer);
}

// ---------- 交互 ----------

function wireInteractions(): void {
  map.on('click', (e: L.LeafletMouseEvent) => {
    const tool = getState().tool;
    if (tool === 'station') {
      handleAddStation(e.latlng);
    } else if (tool === 'line') {
      const shift = !!(e.originalEvent as MouseEvent | undefined)?.shiftKey;
      handleLineClick(e.latlng, shift);
    } else {
      // select：点空白清空选区
      const near = findNearStation(e.latlng);
      setSelection(near ? { type: 'station', name: near } : null);
    }
  });

  map.on('mousemove', (e: L.LeafletMouseEvent) => {
    const pl = getState().pendingLine;
    if (getState().tool === 'line' && pl && pl.geometry.length > 0) {
      drawHoverLine(pl.geometry[pl.geometry.length - 1], [e.latlng.lng, e.latlng.lat]);
    } else if (hoverLine) {
      clearHoverLine();
    }
  });

  document.addEventListener('keydown', (e: KeyboardEvent) => {
    const target = e.target as HTMLElement | null;
    if (target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA')) return;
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
    if (e.key === 'Enter' && getState().pendingLine) {
      finishPendingLine();
    } else if (e.key === 'Escape' && getState().pendingLine) {
      setPendingLine(null);
      clearHoverLine();
    } else if ((e.key === 'Delete' || e.key === 'Backspace') && getState().tool === 'select') {
      // 优先删除选中的转弯点（关键点），否则删除选中的站 / 线
      const cp = getState().selectedControlPoint;
      if (cp) {
        removeSegmentPt(cp.lineId, cp.segIndex, cp.ptIndex);
        setSelectedControlPoint(null);
      } else {
        deleteSelection();
      }
    }
  });
}

function drawHoverLine(from: [number, number], to: [number, number]): void {
  clearHoverLine();
  hoverLine = L.polyline([lonLat(from), lonLat(to)], {
    color: '#888',
    weight: 2,
    dashArray: '4 4',
    opacity: 0.6,
  }).addTo(map);
}

function clearHoverLine(): void {
  if (hoverLine) {
    map.removeLayer(hoverLine);
    hoverLine = null;
  }
}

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

/** 生成唯一站点名（同名追加序号）。 */
function uniqueStationName(base: string): string {
  const names = new Set(getState().project.stations.map((s) => s.name));
  if (!names.has(base)) return base;
  let i = 2;
  while (names.has(`${base}${i}`)) i++;
  return `${base}${i}`;
}

/** 异步逆地理编码识别站点名：优先最近 POI，其次最近居民地；失败则保留占位名。 */
async function autoRenameStation(tempName: string, lat: number, lon: number): Promise<void> {
  let cand: string | null = null;
  try {
    const r = await api.reverse(lat, lon);
    cand = r.nearest_poi?.name || r.nearest_place?.name || null;
  } catch {
    /* 网络/无索引时静默，保留占位名供用户编辑 */
  }
  if (!cand || cand === tempName) return;
  const name = uniqueStationName(cand);
  renameStation(tempName, name);
  // 若在画线草稿中，同步草稿里的站名引用
  const pl = getState().pendingLine;
  if (pl && pl.station_ids.includes(tempName)) {
    pl.station_ids = pl.station_ids.map((n) => (n === tempName ? name : n));
    setPendingLine({ ...pl });
  }
  mapToast(`已自动识别站点名：${name}（可在信息页编辑）`);
}

let mapToastTimer: number | undefined;
function mapToast(msg: string): void {
  const t = document.getElementById('toast');
  if (!t) return;
  t.textContent = msg;
  t.classList.remove('hidden');
  if (mapToastTimer) window.clearTimeout(mapToastTimer);
  mapToastTimer = window.setTimeout(() => t.classList.add('hidden'), 2600);
}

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

/** 找到以某站为端点的线路（优先终点，其次起点）。 */
function lineEndingAt(name: string): { line: Line; atEnd: boolean } | null {
  for (const l of getState().project.lines) {
    if (l.station_ids.length < 2) continue;
    if (l.station_ids[l.station_ids.length - 1] === name) return { line: l, atEnd: true };
    if (l.station_ids[0] === name) return { line: l, atEnd: false };
  }
  return null;
}

function isLineEndpoint(l: Line, name: string): boolean {
  return l.station_ids.length >= 2 && (l.station_ids[0] === name || l.station_ids[l.station_ids.length - 1] === name);
}

/** 由画线草稿（站序 + 转弯点）生成站间段。 */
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

/** 反转一组站间段（整线反向）。 */
function reverseSegmentsLocal(segs: LineSegment[]): LineSegment[] {
  return segs.map((seg) => ({ ...seg, a: seg.b, b: seg.a, pts: seg.pts ? [...seg.pts].reverse() : seg.pts })).reverse();
}

/** 画线预览折线：站 + 转弯点控制序列按当前线形采样。 */
function pendingGeometry(pl: PendingLine): [number, number][] {
  const p = getState().project;
  const ctrl: [number, number][] = [];
  const coordOf = (name: string): [number, number] => {
    const s = p.stations.find((x) => x.name === name);
    return s ? [s.lon, s.lat] : [0, 0];
  };
  for (let i = 0; i < pl.station_ids.length; i++) {
    ctrl.push(coordOf(pl.station_ids[i]));
    for (const t of pl.turnPoints[i] ?? []) ctrl.push(t);
  }
  return curveLine(ctrl, pl.curve);
}

function handleLineClick(latlng: L.LatLng, shiftKey: boolean): void {
  const near = findNearStation(latlng);
  const pl = getState().pendingLine ?? newPendingLine();
  if (near) {
    const last = pl.station_ids[pl.station_ids.length - 1];
    if (near === last) return;
    // 第一次点击站点：判断延长已有线路 / 创建支线
    if (pl.station_ids.length === 0 && !pl.extendLineId && !pl.branchFrom) {
      const ending = lineEndingAt(near);
      if (ending) {
        pl.extendLineId = ending.line.id;
        pl.extendAtEnd = ending.atEnd;
        pl.name = ending.line.name;
        pl.color = ending.line.color;
        pl.station_ids.push(near);
        pl.turnPoints.push([]);
        pl.geometry = pendingGeometry(pl);
        setPendingLine({ ...pl });
        renderPreview();
        mapToast(`延长线路「${ending.line.name}」，继续点击站点（Enter 完成）`);
        return;
      }
      const sel = getState().selection;
      if (sel?.type === 'line') {
        const l = getState().project.lines.find((x) => x.id === sel.name);
        if (l && l.station_ids.includes(near) && !isLineEndpoint(l, near)) {
          pl.branchFrom = { lineId: l.id, station: near };
          pl.station_ids.push(near);
          pl.turnPoints.push([]);
          pl.geometry = pendingGeometry(pl);
          setPendingLine({ ...pl });
          renderPreview();
          mapToast(`从「${near}」分叉创建支线，继续点击站点（Enter 完成）`);
          return;
        }
      }
    }
    pl.station_ids.push(near);
    pl.turnPoints.push([]);
  } else if (shiftKey) {
    // 转弯点：属于最后一段
    if (pl.station_ids.length === 0) {
      window.alert('请先点击一个站点作为起点');
      return;
    }
    const segIdx = pl.station_ids.length - 1;
    while (pl.turnPoints.length <= segIdx) pl.turnPoints.push([]);
    pl.turnPoints[segIdx].push([latlng.lng, latlng.lat]);
  } else {
    // 空白处建站并连接（名称自动识别，可稍后编辑）
    const temp = uniqueStationName('新站点');
    upsertStation({ name: temp, lon: latlng.lng, lat: latlng.lat, city: getState().project.key_city });
    pl.station_ids.push(temp);
    pl.turnPoints.push([]);
    autoRenameStation(temp, latlng.lat, latlng.lng);
  }
  pl.geometry = pendingGeometry(pl);
  setPendingLine({ ...pl });
  renderPreview();
}

export function finishPendingLine(): void {
  const pl = getState().pendingLine;
  if (!pl) return;
  if (pl.station_ids.length < 2) {
    window.alert('线路至少需要 2 个站点');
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
  const name = window.prompt('线路名称（如 1号线）：', pl.name || '');
  if (name === null) return;
  const color = window.prompt('线路颜色（#RRGGBB）：', pl.color) || pl.color;
  const segments = pendingToSegments(pl);
  const stationMap = new Map(getState().project.stations.map((s) => [s.name, s]));
  const line: Line = {
    id: pl.id,
    name: name.trim() || `线路 ${pl.id}`,
    color,
    station_ids: [...pl.station_ids],
    geometry: pl.geometry,
    segments,
  };
  line.geometry = lineGeometry(line, stationMap);
  upsertLine(line);
  clearHoverLine();
  setPendingLine(null);
  setTool('select');
}

/** 延长已有线路：把画线草稿的新站追加到原线路端点。 */
function finishExtendLine(pl: PendingLine): void {
  const p = getState().project;
  const l = p.lines.find((x) => x.id === pl.extendLineId);
  if (!l) {
    window.alert('原线路不存在');
    setPendingLine(null);
    return;
  }
  const baseSegs = l.segments ?? pendingToSegments({ ...pl, station_ids: l.station_ids, turnPoints: [] });
  const newSegs = pendingToSegments(pl);
  const newStations = pl.station_ids.slice(1); // 去掉已在原线的端点站
  if (pl.extendAtEnd) {
    l.station_ids = l.station_ids.concat(newStations);
    l.segments = baseSegs.concat(newSegs);
  } else {
    l.station_ids = [...newStations].reverse().concat(l.station_ids);
    l.segments = reverseSegmentsLocal(newSegs).concat(baseSegs);
  }
  upsertLine(l);
  clearHoverLine();
  setPendingLine(null);
  setTool('select');
  mapToast(`已延长线路「${l.name}」`);
}

/** 创建支线：从分叉站画出一条新线路（共享该站）。 */
function finishBranchLine(pl: PendingLine): void {
  const p = getState().project;
  const src = p.lines.find((x) => x.id === pl.branchFrom!.lineId);
  const name = window.prompt('支线名称：', src ? `${src.name}支线` : '支线');
  if (name === null) return;
  const color = window.prompt('支线颜色（#RRGGBB）：', src?.color ?? pl.color) || src?.color || pl.color;
  const segments = pendingToSegments(pl);
  const stationMap = new Map(p.stations.map((s) => [s.name, s]));
  const line: Line = {
    id: pl.id,
    name: name.trim() || '支线',
    color,
    station_ids: [...pl.station_ids],
    geometry: pl.geometry,
    segments,
  };
  line.geometry = lineGeometry(line, stationMap);
  upsertLine(line);
  clearHoverLine();
  setPendingLine(null);
  setTool('select');
  mapToast(`已创建支线「${line.name}」`);
}

function deleteSelection(): void {
  const sel = getState().selection;
  if (!sel) return;
  if (sel.type === 'station') {
    if (window.confirm(`删除站点「${sel.name}」？`)) {
      removeStation(sel.name);
      setSelection(null);
    }
  } else if (sel.type === 'line') {
    if (window.confirm(`删除线路「${sel.name}」？`)) {
      removeLine(sel.name);
      setSelection(null);
    }
  }
}

// 在像素容差内查找最近站点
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

export function clearSearchMarkers(): void {
  searchLayer.clearLayers();
}

// 以搜索结果为站点：确认后建站
export function useSearchResult(h: SearchHit): void {
  const name = h.name;
  if (window.confirm(`在「${name}」处新建站点？`)) {
    const existing = stationByName(name);
    if (existing) {
      flyTo(existing.lat, existing.lon);
      setSelection({ type: 'station', name });
      return;
    }
    upsertStation({ name, lon: h.lon, lat: h.lat, city: getState().project.key_city });
    flyTo(h.lat, h.lon);
    setSelection({ type: 'station', name });
  }
}

const PALETTE = ['#e24b4a', '#12b7f5', '#2e9e44', '#f5a623', '#8b5cf6', '#ec4899', '#14b8a6', '#64748b', '#a23337', '#1d4ed8'];

function pickColor(): string {
  const used = new Set(getState().project.lines.map((l) => l.color.toLowerCase()));
  for (const c of PALETTE) {
    if (!used.has(c.toLowerCase())) return c;
  }
  return PALETTE[getState().project.lines.length % PALETTE.length];
}
