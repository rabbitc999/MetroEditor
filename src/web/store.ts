// 应用全局状态：当前项目 + 编辑工具 + 选区。简单发布订阅，驱动 UI 与地图重绘。

import { emptyProject, type CurveMode, type Line, type LineSegment, type Project, type Station } from '../shared/types';

export type Tool = 'select' | 'station' | 'line';

export interface Selection {
  type: 'station' | 'line';
  name: string; // station name 或 line id
}

/** 某个转弯点（关键点）的定位：线路 id + 段下标 + 段内转弯点下标。 */
export interface ControlPointRef {
  lineId: string;
  segIndex: number;
  ptIndex: number;
}

export interface PendingLine {
  id: string;
  name: string;
  color: string;
  curve: CurveMode;
  station_ids: string[];
  /** 每段转弯点：turnPoints[i] 属于段 i（station_ids[i] → station_ids[i+1]，最后一段未闭合）。 */
  turnPoints: [number, number][][];
  geometry: [number, number][];
  /** 延长已有线路：从该线路终点继续画（true=从末尾，false=从开头）。 */
  extendLineId?: string;
  extendAtEnd?: boolean;
  /** 创建支线：从该线路的分叉站开始画一条新线（共享该站）。 */
  branchFrom?: { lineId: string; station: string };
}

interface StoreState {
  project: Project;
  tool: Tool;
  selection: Selection | null;
  pendingLine: PendingLine | null;
  mapCenter: { lat: number; lon: number };
  zoom: number;
  dirty: boolean;
  /** 未来模式：true 显示并编辑未来（规划/在建）线路。 */
  futureMode: boolean;
  /** 当前绘线线形。 */
  curve: CurveMode;
  /** 选中的转弯点（关键点），用于拖动 / 删除。 */
  selectedControlPoint: ControlPointRef | null;
}

const listeners = new Set<() => void>();

const state: StoreState = {
  project: emptyProject(),
  tool: 'select',
  selection: null,
  pendingLine: null,
  // 默认居中北京
  mapCenter: { lat: 39.9042, lon: 116.4074 },
  zoom: 11,
  dirty: false,
  futureMode: false,
  curve: 'smooth',
  selectedControlPoint: null,
};

export function getState(): StoreState {
  return state;
}

export function subscribe(fn: () => void): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

function emit() {
  listeners.forEach((fn) => fn());
}

export function setProject(p: Project) {
  state.project = p;
  state.selection = null;
  state.pendingLine = null;
  state.dirty = false;
  undoStack.length = 0;
  redoStack.length = 0;
  inTransaction = false;
  emit();
}

export function setTool(t: Tool) {
  state.tool = t;
  state.selectedControlPoint = null;
  emit();
}

export function setSelection(s: Selection | null) {
  state.selection = s;
  state.selectedControlPoint = null;
  emit();
}

export function setPendingLine(pl: PendingLine | null) {
  state.pendingLine = pl;
  emit();
}

export function setMapCenter(c: { lat: number; lon: number }) {
  state.mapCenter = c;
  emit();
}

export function setZoom(z: number) {
  state.zoom = z;
  emit();
}

export function setFutureMode(v: boolean) {
  state.futureMode = v;
  emit();
}

export function setCurve(c: CurveMode) {
  state.curve = c;
  emit();
}

export function setSelectedControlPoint(ref: ControlPointRef | null) {
  state.selectedControlPoint = ref;
  emit();
}

export function markDirty() {
  state.dirty = true;
  emit();
}

// ---------- 草案撤销重做（快照式） ----------

interface Snapshot {
  project: Project;
  selection: Selection | null;
}

const undoStack: Snapshot[] = [];
const redoStack: Snapshot[] = [];
const MAX_UNDO = 50;
let inTransaction = false;

function takeSnapshot(): Snapshot {
  return { project: JSON.parse(JSON.stringify(state.project)), selection: state.selection };
}

function restore(s: Snapshot) {
  state.project = s.project;
  state.selection = s.selection;
  state.pendingLine = null;
  state.dirty = true;
  emit();
}

/** 记录一次编辑前的快照（供撤销）。 */
export function commitUndo() {
  undoStack.push(takeSnapshot());
  if (undoStack.length > MAX_UNDO) undoStack.shift();
  redoStack.length = 0;
}

/** 批量操作（如导入、贯通、拆线）用事务包裹：只记一次快照，避免内部多次修改各自记快照。 */
export function beginTransaction() {
  commitUndo();
  inTransaction = true;
}
export function endTransaction() {
  inTransaction = false;
}

function ensureHistory() {
  if (!inTransaction) commitUndo();
}

export function undo(): void {
  if (!undoStack.length) return;
  redoStack.push(takeSnapshot());
  restore(undoStack.pop()!);
}

export function redo(): void {
  if (!redoStack.length) return;
  undoStack.push(takeSnapshot());
  restore(redoStack.pop()!);
}

export function canUndo(): boolean {
  return undoStack.length > 0;
}

export function canRedo(): boolean {
  return redoStack.length > 0;
}

// ---------- 数据操作（纯函数，改完 emit） ----------

export function upsertStation(s: Station) {
  ensureHistory();
  const p = state.project;
  const idx = p.stations.findIndex((x) => x.name === s.name);
  if (idx >= 0) {
    p.stations[idx] = { ...p.stations[idx], ...s };
  } else {
    p.stations.push(s);
  }
  markDirty();
}

export function removeStation(name: string) {
  ensureHistory();
  const p = state.project;
  p.stations = p.stations.filter((s) => s.name !== name);
  // 从所有线路里移除该站：只删经过该站的相邻区间，不补连缺口（删中间站后线路在此断开）
  for (const l of p.lines) {
    l.station_ids = l.station_ids.filter((n) => n !== name);
    if (l.segments) l.segments = l.segments.filter((sg) => sg.a !== name && sg.b !== name);
    if (l.future_segments) l.future_segments = l.future_segments.filter((sg) => sg.a !== name && sg.b !== name);
    if (l.future_station_ids) l.future_station_ids = l.future_station_ids.filter((n) => n !== name);
    if (l.future_stops) l.future_stops = l.future_stops.filter((n) => n !== name);
    if (l.removed_stops) l.removed_stops = l.removed_stops.filter((n) => n !== name);
    if (l.express_stops) l.express_stops = l.express_stops.filter((n) => n !== name);
    if (l.pending) l.pending = l.pending.filter((n) => n !== name);
  }
  markDirty();
}

/** 站点重命名：同步迁移所有引用（线路站序、区间端点、快车停靠、交路）与选区。 */
export function renameStation(oldName: string, newName: string) {
  if (!oldName || oldName === newName) return;
  const p = state.project;
  if (!p.stations.some((s) => s.name === oldName)) return;
  commitUndo();
  p.stations = p.stations.map((s) => (s.name === oldName ? { ...s, name: newName } : s));
  for (const l of p.lines) {
    if (l.station_ids.includes(oldName)) {
      l.station_ids = l.station_ids.map((n) => (n === oldName ? newName : n));
    }
    if (l.segments) {
      l.segments = l.segments.map((sg) => ({
        ...sg,
        a: sg.a === oldName ? newName : sg.a,
        b: sg.b === oldName ? newName : sg.b,
      }));
    }
    if (l.express_stops?.includes(oldName)) {
      l.express_stops = l.express_stops.map((n) => (n === oldName ? newName : n));
    }
    if (l.routings) {
      l.routings = l.routings.map((r) => ({ ...r, stations: r.stations.map((n) => (n === oldName ? newName : n)) }));
    }
  }
  if (state.selection?.type === 'station' && state.selection.name === oldName) {
    state.selection = { type: 'station', name: newName };
  }
  markDirty();
}

export function upsertLine(l: Line) {
  ensureHistory();
  const p = state.project;
  const idx = p.lines.findIndex((x) => x.id === l.id);
  if (idx >= 0) {
    p.lines[idx] = l;
  } else {
    p.lines.push(l);
  }
  markDirty();
}

/** 确保线路有 segments（缺省时由站序生成直线段）。 */
function ensureSegments(l: Line): LineSegment[] {
  if (!l.segments || l.segments.length === 0) {
    l.segments = [];
    for (let i = 0; i + 1 < l.station_ids.length; i++) {
      l.segments.push({ a: l.station_ids[i], b: l.station_ids[i + 1], curve: state.curve });
    }
  }
  return l.segments;
}

/** 修改线路某段（recordUndo=false 用于连续拖动，只在拖动开始时记一次快照；emit=false 用于拖动中静默更新）。 */
export function mutateSegment(lineId: string, segIndex: number, fn: (seg: LineSegment) => void, recordUndo = true, emitChange = true) {
  const l = state.project.lines.find((x) => x.id === lineId);
  if (!l) return;
  const segs = ensureSegments(l);
  if (!segs[segIndex]) return;
  if (recordUndo) ensureHistory();
  fn(segs[segIndex]);
  if (emitChange) markDirty();
}

/** 拖动更新某段的一个转弯点（控制轨道半径），静默更新（由拖动回调负责重绘）。 */
export function moveSegmentPt(lineId: string, segIndex: number, ptIndex: number, pt: [number, number]) {
  mutateSegment(
    lineId,
    segIndex,
    (seg) => {
      if (seg.pts?.[ptIndex]) seg.pts[ptIndex] = [pt[0], pt[1]];
    },
    false,
    false,
  );
}

/** 在某段添加一个转弯点（关键点）。 */
export function addSegmentPt(lineId: string, segIndex: number, pt: [number, number]) {
  mutateSegment(lineId, segIndex, (seg) => {
    seg.pts = seg.pts ?? [];
    seg.pts.push([pt[0], pt[1]]);
  });
}

/** 删除某段的一个转弯点（关键点）。 */
export function removeSegmentPt(lineId: string, segIndex: number, ptIndex: number) {
  mutateSegment(lineId, segIndex, (seg) => {
    seg.pts?.splice(ptIndex, 1);
    if (seg.pts && seg.pts.length === 0) seg.pts = undefined;
  });
}

export function removeLine(id: string) {
  ensureHistory();
  const p = state.project;
  p.lines = p.lines.filter((l) => l.id !== id);
  markDirty();
}

export function nextLineId(): string {
  const p = state.project;
  let n = p.lines.length + 1;
  while (p.lines.some((l) => l.id === `L${n}`)) n++;
  return `L${n}`;
}

export function stationByName(name: string): Station | undefined {
  return state.project.stations.find((s) => s.name === name);
}

/** 该站是否「仅未来开通」（现在模式下不显示；所有途经线路都把它标为未来/延伸段）。 */
export function stationIsFutureOnly(name: string): boolean {
  const p = state.project;
  const lines = p.lines.filter((l) => l.station_ids.includes(name));
  if (lines.length === 0) return false;
  return lines.every((l) => !!l.is_future || !!(l.future_stops && l.future_stops.includes(name)));
}

/** 该站是否「仅未来撤销」（未来模式下不显示；所有途经线路都把它标为撤销/改线被拆出）。 */
export function stationIsRemovedOnly(name: string): boolean {
  const p = state.project;
  const lines = p.lines.filter((l) => l.station_ids.includes(name));
  if (lines.length === 0) return false;
  return lines.every((l) => !!l.is_future_removed || !!(l.removed_stops && l.removed_stops.includes(name)));
}
