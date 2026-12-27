/**
 * 浏览器端应用全局状态（轻量「单 store + 发布订阅」）。
 *
 * 职责：
 *   - 持有当前项目（project）、编辑工具（tool）、选区（selection）、画线草稿（pendingLine）、
 *     地图视口（mapCenter / zoom）、未来模式、线形选择、选中的转弯点，以及未保存标记 dirty；
 *   - 提供纯数据操作（站点 / 线路 / 区间 / 转弯点的增删改），改完自动 markDirty 并 emit；
 *   - 提供快照式撤销 / 重做。
 *
 * 与其他模块的关系：
 *   - ui.ts / map.ts 订阅本模块，任何 emit 都会触发面板与地图重绘（renderAll / render）；
 *   - embedBridge.ts 也通过订阅感知状态变化，把脏标记与导出 JSON 回传宿主；
 *   - 所有导出函数都是「原地改 state，再 emit」；除 getState() 外不要直接持有内部对象长期缓存。
 *
 * 关键约定：
 *   - 每个编辑动作前调用 commitUndo()（或 ensureHistory()）记录一次快照，最多保留 MAX_UNDO 步；
 *   - 批量动作（导入、贯通、拆线、拖拽过程中多次写入）用 beginTransaction() / endTransaction() 包裹，
 *     事务内只由 beginTransaction 记一次快照，避免一次操作产生多个撤销步。
 */

import { lineGeometry, reconnectSegmentsAfterStationRemoval } from '../shared/metro';
import { emptyProject, type CurveMode, type Line, type LineSegment, type Project, type Station } from '../shared/types';

/** 编辑工具：选择（拖动/选中/删）、建站（点击空白建站）、画线（逐站连成新线）。 */
export type Tool = 'select' | 'station' | 'line';

/** 当前选区：站点按站名定位，线路按 id 定位。 */
export interface Selection {
  type: 'station' | 'line';
  name: string; // station name 或 line id
}

/**
 * 某个曲线控制点的定位：
 *   - 段内转弯点：lineId + segIndex + ptIndex；
 *   - 站点控制点（站点本身也是控制点）：lineId + station。
 */
export interface ControlPointRef {
  lineId: string;
  /** 段内转弯点所在的段下标（站点控制点时为 undefined） */
  segIndex?: number;
  /** 段内转弯点在 seg.pts 中的下标（站点控制点时为 undefined） */
  ptIndex?: number;
  /** 站点控制点对应的站名（段内转弯点时为 undefined） */
  station?: string;
}

/**
 * 画线草稿（尚未提交为正式线路时的临时状态）。
 *
 * 状态机说明：在地图上用「画线」工具逐次点击，草稿不断累积站点与转弯点，最后 finishPendingLine 落库；
 * 三种形态由字段区分：
 *   - 普通新建：全部字段为空；
 *   - 延长已有线路：extendLineId + extendAtEnd（true=接在线路末尾，false=接在开头），首个站是原线路的端点站；
 *   - 创建支线：branchFrom 记录分叉线路与分叉站，新线从该站开始画并共享它。
 */
export interface PendingLine {
  id: string;
  name: string;
  color: string;
  curve: CurveMode;
  station_ids: string[];
  /** 每段转弯点：turnPoints[i] 属于段 i（station_ids[i] → station_ids[i+1]，最后一段未闭合）。 */
  turnPoints: [number, number][][];
  /** 仅供预览渲染的采样折线（由 pendingGeometry 实时重算）。 */
  geometry: [number, number][];
  /** 延长已有线路：从该线路终点继续画（true=从末尾，false=从开头）。 */
  extendLineId?: string;
  extendAtEnd?: boolean;
  /** 创建支线：从该线路的分叉站开始画一条新线（共享该站）。 */
  branchFrom?: { lineId: string; station: string };
}

/** 应用全局状态的全部字段（含草稿与瞬时 UI 状态）。 */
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
  /** 选中的曲线控制点（站点控制点或段内转弯点），用于高亮 / 拖动 / 删除。 */
  selectedControlPoint: ControlPointRef | null;
}

// ---------- 发布订阅 ----------

/** 所有状态监听者（ui / map / embedBridge 均在此注册）；emit 时同步逐个调用。 */
const listeners = new Set<() => void>();

/** 唯一的状态实例；模块生命周期内常驻，所有导出函数都直接操作它。 */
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

/** 读取当前全局状态（只读视图；修改请走本模块的 action / 数据操作函数，以便 emit 通知）。 */
export function getState(): StoreState {
  return state;
}

/** 订阅状态变化（UI 面板、地图重绘、嵌入桥都借此驱动）；返回取消订阅函数。 */
export function subscribe(fn: () => void): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

/** 广播一次状态变化：同步通知所有监听者（监听者内部不要直接改 state，避免递归 emit）。 */
function emit() {
  listeners.forEach((fn) => fn());
}

// ---------- 基础 setter（改字段后 emit） ----------

/**
 * 按插值曲线重算全部线路的缓存折线（geometry）。
 * 区间台账 segments 的线形与转弯点是轨道的唯一真源：编辑完成后统一刷新，
 * 保证导出的 tracks.path 与 direction[].station[].next 里程始终跟随最新插值曲线，
 * 不再沿用导入或画线时固化的旧折线。
 * @param p 当前项目（原地更新每条线路的 geometry）
 */
export function refreshLineGeometries(p: Project): void {
  const stationMap = new Map(p.stations.map((s) => [s.name, s]));
  for (const l of p.lines) {
    l.geometry = lineGeometry(l, stationMap);
  }
}

/** 整体替换项目（新建 / 打开 / 导入 / 载入宿主数据）：同时重置选区、画线草稿、脏标记与撤销/重做栈。 */
export function setProject(p: Project) {
  state.project = p;
  // 载入时按插值曲线规范化缓存折线，但不置脏，避免刚导入就提示未保存
  refreshLineGeometries(p);
  state.selection = null;
  state.pendingLine = null;
  state.dirty = false;
  undoStack.length = 0;
  redoStack.length = 0;
  inTransaction = false;
  emit();
}

/** 切换编辑工具（选择 / 建站 / 画线），并清除已选中的转弯点。 */
export function setTool(t: Tool) {
  state.tool = t;
  state.selectedControlPoint = null;
  emit();
}

/** 设置当前选区（站点或线路）；切换选区时一并清除转弯点选中态。 */
export function setSelection(s: Selection | null) {
  state.selection = s;
  state.selectedControlPoint = null;
  emit();
}

/** 写入画线草稿（传 null 表示完成或取消画线）；每次传入新对象以触发订阅方重绘预览。 */
export function setPendingLine(pl: PendingLine | null) {
  state.pendingLine = pl;
  emit();
}

/** 记录地图中心（重新渲染 / 宿主同步时使用）。 */
export function setMapCenter(c: { lat: number; lon: number }) {
  state.mapCenter = c;
  emit();
}

/** 记录地图缩放级别。 */
export function setZoom(z: number) {
  state.zoom = z;
  emit();
}

/** 切换未来模式（true 显示并编辑规划 / 在建线路，false 显示现状）。 */
export function setFutureMode(v: boolean) {
  state.futureMode = v;
  emit();
}

/** 设置后续新建区间使用的线形（直线 / 平滑 / 圆弧）。 */
export function setCurve(c: CurveMode) {
  state.curve = c;
  emit();
}

/** 选中 / 取消选中某个曲线控制点（站点或转弯点），用于高亮、拖动及 Delete 删除。 */
export function setSelectedControlPoint(ref: ControlPointRef | null) {
  state.selectedControlPoint = ref;
  emit();
}

/** 标记项目有未保存修改并通知（嵌入桥据此把 dirty 同步给宿主）；同时按插值曲线刷新轨道折线。 */
export function markDirty() {
  refreshLineGeometries(state.project);
  state.dirty = true;
  emit();
}

/** 外部已将当前项目保存时清除未保存标记（不重置撤销栈）。 */
export function markSaved() {
  state.dirty = false;
  emit();
}

// ---------- 草案撤销重做（快照式） ----------
//
// 实现要点：不做逆操作（inverse patch），而是每次编辑前把「整个 project 深拷贝 + 当前选区」压入 undoStack。
//   - 快照用 JSON 深拷贝，代价可控（项目为纯数据），换来的是任何编辑都不必手写回滚逻辑；
//   - undo：把「当前状态」压入 redoStack，再弹出 undoStack 顶恢复到 state；
//   - redo：对称操作，两者互相搬运快照；
//   - 新的一次编辑（commitUndo）会清空 redoStack，符合常见编辑器的线性历史语义；
//   - MAX_UNDO 限制栈深，超出丢弃最旧快照；
//   - 恢复快照时丢弃 pendingLine（草稿不属于快照内容），并把 dirty 置 true。

/** 一步历史：编辑前的项目深拷贝 + 当时的选区（撤销时一并还原选区，避免选区指向已不存在的对象）。 */
interface Snapshot {
  project: Project;
  selection: Selection | null;
}

const undoStack: Snapshot[] = [];
const redoStack: Snapshot[] = [];
const MAX_UNDO = 50;
/** 事务进行中：为 true 时 ensureHistory 不再记快照，保证批量操作只占一个撤销步。 */
let inTransaction = false;

/** 生成当前状态的快照（深拷贝 project，选区直接引用拷贝即可）。 */
function takeSnapshot(): Snapshot {
  return { project: JSON.parse(JSON.stringify(state.project)), selection: state.selection };
}

/** 用快照覆盖当前状态：丢弃画线草稿、刷新轨道折线、置脏并通知重绘。 */
function restore(s: Snapshot) {
  state.project = s.project;
  state.selection = s.selection;
  state.pendingLine = null;
  markDirty();
}

/** 记录一次编辑前的快照（供撤销）；压栈时同步清空重做栈。 */
export function commitUndo() {
  undoStack.push(takeSnapshot());
  if (undoStack.length > MAX_UNDO) undoStack.shift();
  redoStack.length = 0;
}

/**
 * 开启事务：先记一次快照，之后的 ensureHistory 不再重复记录。
 * 批量操作（如导入、贯通、拆线）用事务包裹：只记一次快照，避免内部多次修改各自记快照。
 */
export function beginTransaction() {
  commitUndo();
  inTransaction = true;
}
/** 结束事务：恢复「每次编辑各自记快照」的默认行为。 */
export function endTransaction() {
  inTransaction = false;
}

/** 供数据操作函数调用的钩子：非事务中则立即记录快照。 */
function ensureHistory() {
  if (!inTransaction) commitUndo();
}

/** 撤销一步：当前状态进重做栈，弹出撤销栈顶恢复（栈空时无操作）。 */
export function undo(): void {
  if (!undoStack.length) return;
  redoStack.push(takeSnapshot());
  restore(undoStack.pop()!);
}

/** 重做一步：当前状态进撤销栈，弹出重做栈顶恢复（栈空时无操作）。 */
export function redo(): void {
  if (!redoStack.length) return;
  undoStack.push(takeSnapshot());
  restore(redoStack.pop()!);
}

/** 是否可撤销（工具栏 / 快捷键 / 宿主命令可按需禁灰）。 */
export function canUndo(): boolean {
  return undoStack.length > 0;
}

/** 是否可重做。 */
export function canRedo(): boolean {
  return redoStack.length > 0;
}

// ---------- 数据操作（纯函数，改完 emit） ----------
// 每个操作都先 ensureHistory()（事务中则跳过），最后 markDirty() 以 emit 并置脏。

/**
 * 新建或更新站点：按站名匹配，存在则以传入对象覆盖同名字段（浅合并），不存在则追加。
 * 注意：站点以 name 为主键，调用方需保证改名走 renameStation。
 */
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

/**
 * 删除站点，并同步清理所有线路对它的引用。
 *
 * 删除中间站时「重连保形」：
 *   - 用 reconnectSegmentsAfterStationRemoval 把被删站的前后两个区间合并为一段，
 *     保留/重建原有轨道曲线几何（转弯点、线形、地上地下类型），而不是把前后站简单直线相连；
 *   - 若被删的是线路端点（或环线的闭合点），则相应去掉首/尾区间，不做额外重连；
 *   - 主线段 segments 与未来方向段 future_segments 各自按其站序独立处理；
 *   - 被删站还要从未来站序、未来停靠、撤销站、停靠站、待开通站、交路站序中一并剔除；
 *   - 末尾按 markDirty 统一以插值曲线重算缓存折线，使导出的 tracks.path 与站间距计算一致；
 *   - 若当前选中的正是该站，清空选区。
 */
export function removeStation(name: string) {
  ensureHistory();
  const p = state.project;
  const stationMap = new Map(p.stations.map((s) => [s.name, s]));
  // 取某站在某条线上的坐标：优先该线专属的平台坐标（换乘站每线坐标可不同），否则回退站主坐标
  const coordOf = (l: Line, n: string): [number, number] => {
    const s = stationMap.get(n);
    if (!s) return [0, 0];
    const pc = s.platform_coords?.[l.id];
    return pc && pc.length >= 2 ? [pc[0], pc[1]] : [s.lon, s.lat];
  };

  for (const l of p.lines) {
    const mainIds = l.station_ids;
    const mainLoop = l.is_loop === true || (mainIds.length > 2 && mainIds[0] === mainIds[mainIds.length - 1]);
    // 删除中间站：把前后两站自动连成一段，并保留原轨道曲线几何
    if (mainIds.includes(name)) {
      l.segments = reconnectSegmentsAfterStationRemoval(l.segments, mainIds, name, (n) => coordOf(l, n), mainLoop);
      l.station_ids = mainIds.filter((n) => n !== name);
    }
    if (l.future_segments) {
      // 未来方向段同样做「删中间站重连保形」
      const futIds = l.future_station_ids ?? mainIds;
      const futLoop = l.is_loop === true || (futIds.length > 2 && futIds[0] === futIds[futIds.length - 1]);
      l.future_segments = reconnectSegmentsAfterStationRemoval(l.future_segments, futIds, name, (n) => coordOf(l, n), futLoop);
    }
    if (l.future_station_ids) l.future_station_ids = l.future_station_ids.filter((n) => n !== name);
    if (l.future_stops) l.future_stops = l.future_stops.filter((n) => n !== name);
    if (l.removed_stops) l.removed_stops = l.removed_stops.filter((n) => n !== name);
    if (l.express_stops) l.express_stops = l.express_stops.filter((n) => n !== name);
    if (l.pending) l.pending = l.pending.filter((n) => n !== name);
    if (l.routings) l.routings = l.routings.map((r) => ({ ...r, stations: r.stations.filter((n) => n !== name) }));
  }
  p.stations = p.stations.filter((s) => s.name !== name);
  if (state.selection?.type === 'station' && state.selection.name === name) state.selection = null;
  markDirty();
}

/** 站点重命名：同步迁移所有引用（线路站序、区间端点、快车停靠、交路）与选区。
 *  实现上先 commitUndo 记一次快照，再遍历线路逐字段替换；名称冲突由调用方（UI 表单）先行校验。 */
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

/** 新建或整条替换线路（按 id 匹配）：存在则整体覆盖，不存在则追加。 */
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
/**
 * 修改线路某段的通用入口。
 * @param fn 对段对象的原地修改（如调整 curve / type / pts）
 * @param recordUndo 是否记录快照；连续拖动时只在拖动开始记一次，过程中传 false
 * @param emitChange 是否标脏并 emit；拖动过程中传 false 静默写入，由拖动回调负责重绘
 */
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

/** 在某段添加一个转弯点（控制点）。 */
export function addSegmentPt(lineId: string, segIndex: number, pt: [number, number]) {
  const l = state.project.lines.find((x) => x.id === lineId);
  mutateSegment(lineId, segIndex, (seg) => {
    seg.pts = seg.pts ?? [];
    seg.pts.push([pt[0], pt[1]]);
    // 对全平滑线路自动启用整线插值：新控制点立即改变曲线，其余段也不会退回逐段直线
    if (l && (l.segments ?? []).every((s) => (s.curve ?? 'smooth') === 'smooth')) {
      l.whole_interp = true;
    }
  });
}

/** 删除某段的一个转弯点（关键点）。 */
export function removeSegmentPt(lineId: string, segIndex: number, ptIndex: number) {
  mutateSegment(lineId, segIndex, (seg) => {
    seg.pts?.splice(ptIndex, 1);
    if (seg.pts && seg.pts.length === 0) seg.pts = undefined;
  });
}

/** 删除整条线路（连同其区间与交路；站点本身保留，可能变成无线路接入的孤立站）。 */
export function removeLine(id: string) {
  ensureHistory();
  const p = state.project;
  p.lines = p.lines.filter((l) => l.id !== id);
  markDirty();
}

/** 生成下一个可用的线路 id（形如 L1、L2…，跳过已被占用的编号）。 */
export function nextLineId(): string {
  const p = state.project;
  let n = p.lines.length + 1;
  while (p.lines.some((l) => l.id === `L${n}`)) n++;
  return `L${n}`;
}

// ---------- 查询辅助 ----------

/** 按站名查找站点对象（找不到返回 undefined）。 */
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
