// 线路组织操作：贯通、拆开、支线转独立（纯函数，前后端共用）。

import type { Line, LineSegment } from './types';

/** 反转一个站间段（交换端点、反转转弯点）。 */
export function reverseSegment(seg: LineSegment): LineSegment {
  return { ...seg, a: seg.b, b: seg.a, pts: seg.pts ? [...seg.pts].reverse() : seg.pts };
}

/** 反转一组站间段（整线反向）。 */
function reverseSegments(segs: LineSegment[]): LineSegment[] {
  return segs.map(reverseSegment).reverse();
}

/** 由站序生成站间段（无转弯点，曲线平滑）。 */
export function segmentsFromStations(stationIds: string[], curve: LineSegment['curve'] = 'smooth'): LineSegment[] {
  const out: LineSegment[] = [];
  for (let i = 0; i + 1 < stationIds.length; i++) {
    out.push({ a: stationIds[i], b: stationIds[i + 1], curve });
  }
  return out;
}

/**
 * 贯通：把 other 线并入 keep 线（两线须共享一个端点站）。
 * 返回合并后的线路；不共享端点时返回 null。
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
    station_ids = keep.station_ids.concat(other.station_ids.slice(1));
    segments = keepSegs.concat(otherSegs);
  } else if (ke === oe) {
    station_ids = keep.station_ids.concat(other.station_ids.slice(0, -1).reverse());
    segments = keepSegs.concat(reverseSegments(otherSegs));
  } else if (ks === oe) {
    station_ids = other.station_ids.slice(0, -1).concat(keep.station_ids);
    segments = otherSegs.concat(keepSegs);
  } else if (ks === os) {
    station_ids = other.station_ids.slice().reverse().concat(keep.station_ids.slice(1));
    segments = reverseSegments(otherSegs).concat(keepSegs);
  } else {
    return null;
  }
  return { ...keep, station_ids, segments };
}

/** 找到某站在线路站序中的下标（不含首尾端点的中间站）。 */
export function splitIndex(line: Line, stationName: string): number {
  const i = line.station_ids.indexOf(stationName);
  if (i <= 0 || i >= line.station_ids.length - 1) return -1;
  return i;
}

/**
 * 在中间站拆开：把一条线拆成两条。
 * 返回 [前半条, 后半条]；stationName 非中间站时返回 null。
 */
export function splitLineAt(line: Line, stationName: string, newId: string): [Line, Line] | null {
  const i = splitIndex(line, stationName);
  if (i < 0) return null;
  const segs = line.segments ?? segmentsFromStations(line.station_ids);
  const first: Line = {
    ...line,
    station_ids: line.station_ids.slice(0, i + 1),
    segments: segs.slice(0, i),
  };
  const second: Line = {
    ...line,
    id: newId,
    name: `${line.name}支线`,
    station_ids: line.station_ids.slice(i),
    segments: segs.slice(i),
  };
  first.geometry = [];
  second.geometry = [];
  return [first, second];
}
