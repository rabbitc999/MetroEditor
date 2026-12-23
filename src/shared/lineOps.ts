// 线路组织操作：贯通、拆开、支线转独立（纯函数，前后端共用）。
// 模块职责：对线路的站序与站间段台账做结构性编辑，保持 segments 与 station_ids 一致。
// 使用层：src/web 编辑器的线路组织面板与 store 动作、src/server 的线路整理接口。
// 关键约定：所有函数不修改入参（返回新对象/数组）；station_ids 为站序，segments 为相邻站对台账（可为空）。

import type { Line, LineSegment } from './types';

// ---------- 站间段工具 ----------

/**
 * 反转一个站间段（交换端点、反转转弯点）。
 * @param seg 原站间段（不修改）
 * @returns 端点交换、pts 逆序后的新站间段
 */
export function reverseSegment(seg: LineSegment): LineSegment {
  return { ...seg, a: seg.b, b: seg.a, pts: seg.pts ? [...seg.pts].reverse() : seg.pts };
}

/**
 * 反转一组站间段（整线反向）。
 * 先逐段反转端点与转弯点，再把数组顺序倒置，使整条线从末站→首站。
 */
function reverseSegments(segs: LineSegment[]): LineSegment[] {
  return segs.map(reverseSegment).reverse();
}

/**
 * 由站序生成站间段（无转弯点，曲线平滑）。
 * @param stationIds 站序（相邻两站生成一段）
 * @param curve 线形，默认 smooth
 * @returns 长度为 max(0, stationIds.length - 1) 的站间段数组
 */
export function segmentsFromStations(stationIds: string[], curve: LineSegment['curve'] = 'smooth'): LineSegment[] {
  const out: LineSegment[] = [];
  for (let i = 0; i + 1 < stationIds.length; i++) {
    out.push({ a: stationIds[i], b: stationIds[i + 1], curve });
  }
  return out;
}

// ---------- 贯通与拆开 ----------

/**
 * 贯通：把 other 线并入 keep 线（两线须共享一个端点站）。
 * 返回合并后的线路；不共享端点时返回 null。
 * 算法说明：比较两线各自的起终点（ks/ke/os/oe），按共享端点的位置选 4 种拼接方式之一：
 *   - keep 终点 = other 起点：other 正序接在 keep 后；
 *   - keep 终点 = other 终点：other 反序接在 keep 后；
 *   - keep 起点 = other 终点：other 接在 keep 前；
 *   - keep 起点 = other 起点：other 反序接在 keep 前；
 * 站序拼接时去掉重复的共享端点，segments 同步拼接/反转以保持与站序对应，其余属性沿用 keep。
 * @param keep 保留 id 与属性的主线路
 * @param other 被并入的线路
 * @returns 合并后的新 Line；无共享端点时返回 null
 */
export function mergeLines(keep: Line, other: Line): Line | null {
  const ks = keep.station_ids[0];
  const ke = keep.station_ids[keep.station_ids.length - 1];
  const os = other.station_ids[0];
  const oe = other.station_ids[other.station_ids.length - 1];
  const keepSegs = keep.segments ?? segmentsFromStations(keep.station_ids);
  const otherSegs = other.segments ?? segmentsFromStations(other.station_ids);

  let station_ids: string[];
  let segments: LineSegment[];
  if (ke === os) {
    // keep 终点 = other 起点：other 正序接在 keep 之后
    station_ids = keep.station_ids.concat(other.station_ids.slice(1));
    segments = keepSegs.concat(otherSegs);
  } else if (ke === oe) {
    // keep 终点 = other 终点：other 反序后接在 keep 之后
    station_ids = keep.station_ids.concat(other.station_ids.slice(0, -1).reverse());
    segments = keepSegs.concat(reverseSegments(otherSegs));
  } else if (ks === oe) {
    // keep 起点 = other 终点：other 正序接在 keep 之前
    station_ids = other.station_ids.slice(0, -1).concat(keep.station_ids);
    segments = otherSegs.concat(keepSegs);
  } else if (ks === os) {
    // keep 起点 = other 起点：other 反序后接在 keep 之前
    station_ids = other.station_ids.slice().reverse().concat(keep.station_ids.slice(1));
    segments = reverseSegments(otherSegs).concat(keepSegs);
  } else {
    return null;
  }
  return { ...keep, station_ids, segments };
}

/**
 * 找到某站在线路站序中的下标（不含首尾端点的中间站）。
 * @param line 目标线路
 * @param stationName 站名
 * @returns 中间站下标；端点站或不存在时返回 -1
 */
export function splitIndex(line: Line, stationName: string): number {
  const i = line.station_ids.indexOf(stationName);
  if (i <= 0 || i >= line.station_ids.length - 1) return -1;
  return i;
}

/**
 * 在中间站拆开：把一条线拆成两条。
 * 返回 [前半条, 后半条]；stationName 非中间站时返回 null。
 * 拆分点 stationName 同时作为两条线的端点；站间段按拆分下标 i 切成前后两段（前半取 [0, i)，后半取 [i, end)），
 * 前半条保留原 id 与名称，后半条使用 newId 且名称追加「支线」；两条线的 geometry 缓存清空待重算。
 * @param line 原线路
 * @param stationName 拆开所在的中间站名
 * @param newId 后半条线路的新 id
 * @returns [前半条, 后半条]；stationName 不是中间站时返回 null
 */
export function splitLineAt(line: Line, stationName: string, newId: string): [Line, Line] | null {
  const i = splitIndex(line, stationName);
  if (i < 0) return null;
  const segs = line.segments ?? segmentsFromStations(line.station_ids);
  // 前半条：站序 [0..i]，站间段 [0..i-1]
  const first: Line = {
    ...line,
    station_ids: line.station_ids.slice(0, i + 1),
    segments: segs.slice(0, i),
  };
  // 后半条：站序 [i..end]，站间段 [i..end]，改为新 id 与「支线」名称
  const second: Line = {
    ...line,
    id: newId,
    name: `${line.name}支线`,
    station_ids: line.station_ids.slice(i),
    segments: segs.slice(i),
  };
  // 几何缓存与拆分后的站序不再对应，清空后由渲染层按 segments 重新生成
  first.geometry = [];
  second.geometry = [];
  return [first, second];
}
