// 折线简化与曲线拟合工具（用于把密集采样折线还原成可编辑的控制点）。
// 模块职责：提供 Douglas–Peucker 折线抽稀，把轨道/曲线的高密度采样点压缩为少量关键转弯点。
// 使用层：src/shared/metro.ts（导入轨道生成站间段转弯点、删除站点后重连区间）。
// 关键约定：坐标按经纬度平面处理，距离与 epsilon 的单位均为「度」（地铁尺度下足够精确）。

import type { Pt } from './curves';

/** 默认抽稀阈值（度，约 55 m）：去掉直线段上的密集采样点，保留转弯点。 */
export const SIMPLIFY_EPS = 0.0005;

// ---------- 几何距离与抽稀 ----------

/**
 * 点到线段 AB 的垂直距离（经纬度平面近似，地铁尺度足够）。
 * 投影参数 t 钳制到 [0, 1]，落在端点外时退化为到端点的距离。
 * @param p 待测点
 * @param a 线段起点
 * @param b 线段终点
 * @returns 点到线段的欧氏距离（度）
 */
function pointSegDist(p: Pt, a: Pt, b: Pt): number {
  const dx = b[0] - a[0], dy = b[1] - a[1];
  const l2 = dx * dx + dy * dy;
  if (l2 < 1e-12) return Math.hypot(p[0] - a[0], p[1] - a[1]);
  let t = ((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / l2;
  t = Math.max(0, Math.min(1, t));
  const px = a[0] + t * dx, py = a[1] + t * dy;
  return Math.hypot(p[0] - px, p[1] - py);
}

/**
 * Douglas–Peucker 抽稀（迭代实现，避免深递归），保留首尾点，返回按原序的关键点。
 * 算法说明：
 *   1. 用显式栈保存待处理的子折线 [lo, hi]，首尾下标 0 与 n-1 始终保留；
 *   2. 对每个子段找距离弦 lo→hi 最远的中间点，若其垂距大于 epsilon 则保留该点，
 *      并以它为界把子段拆成 [lo, idx]、[idx, hi] 两段压栈继续细分；
 *   3. 所有保留点按下标升序输出（保持原折线方向）。
 * 复杂度 O(n log n) 平均、最坏 O(n²)；epsilon 越大保留点越少。
 * @param pts 原始折线点列
 * @param epsilon 抽稀阈值（度），默认 SIMPLIFY_EPS
 * @returns 关键点数组（首尾必含），点数为新拷贝
 */
export function simplifyPath(pts: Pt[], epsilon: number = SIMPLIFY_EPS): Pt[] {
  if (pts.length <= 2) return pts.map((p) => [p[0], p[1]] as Pt);
  // 迭代栈：每项为一段待检查的子折线区间 [lo, hi]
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
      // 以最远点为界，左右两段继续细分
      stack.push([lo, idx], [idx, hi]);
    }
  }
  // 按原始下标顺序输出保留点
  const out: Pt[] = [];
  for (let i = 0; i < pts.length; i++) if (keep.has(i)) out.push([pts[i][0], pts[i][1]]);
  return out;
}
