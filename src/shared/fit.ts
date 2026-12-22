// 折线简化与曲线拟合工具（用于把密集采样折线还原成可编辑的控制点）。

import type { Pt } from './curves';

/** 默认抽稀阈值（度，约 55 m）：去掉直线段上的密集采样点，保留转弯点。 */
export const SIMPLIFY_EPS = 0.0005;

/** 点到线段 AB 的垂直距离（经纬度平面近似，地铁尺度足够）。 */
function pointSegDist(p: Pt, a: Pt, b: Pt): number {
  const dx = b[0] - a[0], dy = b[1] - a[1];
  const l2 = dx * dx + dy * dy;
  if (l2 < 1e-12) return Math.hypot(p[0] - a[0], p[1] - a[1]);
  let t = ((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / l2;
  t = Math.max(0, Math.min(1, t));
  const px = a[0] + t * dx, py = a[1] + t * dy;
  return Math.hypot(p[0] - px, p[1] - py);
}

/** Douglas–Peucker 抽稀（迭代实现，避免深递归），保留首尾点，返回按原序的关键点。 */
export function simplifyPath(pts: Pt[], epsilon: number = SIMPLIFY_EPS): Pt[] {
  if (pts.length <= 2) return pts.map((p) => [p[0], p[1]] as Pt);
  const stack: [number, number][] = [[0, pts.length - 1]];
  const keep = new Set<number>([0, pts.length - 1]);
  while (stack.length) {
    const [lo, hi] = stack.pop()!;
    let maxD = 0, idx = -1;
    for (let i = lo + 1; i < hi; i++) {
      const d = pointSegDist(pts[i], pts[lo], pts[hi]);
      if (d > maxD) { maxD = d; idx = i; }
    }
    if (idx >= 0 && maxD > epsilon) {
      keep.add(idx);
      stack.push([lo, idx], [idx, hi]);
    }
  }
  const out: Pt[] = [];
  for (let i = 0; i < pts.length; i++) if (keep.has(i)) out.push([pts[i][0], pts[i][1]]);
  return out;
}
