// 曲线几何算法（适配经纬度平面坐标）。
// 三种线形：
//   - straight：折线直连（穿过所有控制点）
//   - smooth  ：夹紧均匀三次 B 样条（导入地图逐段还原实测轨道时使用）
//   - arc     ：直线 + 圆弧（转弯点圆弧倒角，半径自动取放得下的最大值）
// 整线控制点插值使用 trackCurve（分段三次 Hermite，穿过所有站点与控制点）：
// 起点切线沿第一条控制弦、终点切线沿最后一条控制弦，闭合线路首尾切线取两者角平分线，
// 保证任一段插值后其余段连续平滑而不退化为折线。
// 模块职责：把少量控制点（站点 + 站间转弯点）离散化为可渲染的高密度折线。
// 使用层：src/shared/metro.ts（导入还原、线段重连、折线渲染）、src/web 地图绘制与编辑器画线。
// 关键约定：
//   - 坐标 [lon, lat] 直接当作平面直角坐标处理（地铁尺度下误差可忽略）；
//   - step 为采样步长（单位与坐标一致，即「度」），默认 CURVE_STEP ≈ 0.0004 度（约 44 m）；
//   - 采样结果首点≈起点、末点=终点，中间点按步长均匀分布。

import type { CurveMode } from './types';

/** 平面坐标点 [lon, lat]（经纬度，度）。 */
export type Pt = [number, number];

/** 采样步长（度，约 44 m），用于曲线离散化。 */
export const CURVE_STEP = 0.0004;

// ---------- 基础向量与距离工具 ----------

/** 两点欧氏距离（直接按经纬度差值计算）。 */
const dist = (a: Pt, b: Pt): number => Math.hypot(a[0] - b[0], a[1] - b[1]);
/** 向量归一化；零向量回退为 (1, 0) 避免除零。 */
const unit = (x: number, y: number): Pt => {
  const l = Math.hypot(x, y) || 1;
  return [x / l, y / l];
};

// ---------- 采样辅助：直线与圆弧 ----------

/**
 * 两点间直线采样（含终点，不含起点）。
 * 按弧长以 step 为间隔均分，至少输出 1 个点。
 * @param out 输出点数组（原地追加）
 * @param A 线段起点
 * @param B 线段终点
 * @param step 采样步长（度）
 */
function arcLine(out: Pt[], A: Pt, B: Pt, step: number): void {
  const L = dist(A, B);
  if (L < 1e-9) return;
  const k = Math.max(1, Math.ceil(L / step));
  for (let j = 1; j <= k; j++) out.push([A[0] + (B[0] - A[0]) * j / k, A[1] + (B[1] - A[1]) * j / k]);
}

/**
 * 从 A 沿切线 tA 走一段圆弧到 B，返回终点切线。
 * 几何原理：圆弧过 A、B 且 A 点切线为 tA，可唯一确定圆心（位于 A 点切线法向上）
 * 与半径 R = |AB|² / (2·|tA × AB|)；当切线几乎平行于 AB（|cross| 很小时）退化为直线段。
 * 采样按圆心角 sweep 均分，至少 2 段。
 * @param out 输出点数组（原地追加，不含 A、含 B）
 * @param A 圆弧起点
 * @param tA A 点单位切向量
 * @param B 圆弧终点
 * @param step 采样步长（度）
 * @returns B 点处的单位切向量
 */
function arcTo(out: Pt[], A: Pt, tA: Pt, B: Pt, step: number): Pt {
  const cx = B[0] - A[0], cy = B[1] - A[1], c2 = cx * cx + cy * cy;
  if (c2 < 1e-12) return tA;
  const cr = tA[0] * cy - tA[1] * cx, dot = tA[0] * cx + tA[1] * cy, L = Math.sqrt(c2);
  if (Math.abs(cr) < 1e-4 * L) { arcLine(out, A, B, step); return unit(cx, cy); }
  const R = c2 / (2 * Math.abs(cr)), sg = cr > 0 ? 1 : -1;
  const ox = A[0] - tA[1] * sg * R, oy = A[1] + tA[0] * sg * R;
  const sweep = 2 * Math.atan2(Math.abs(cr), dot);
  const k = Math.max(2, Math.ceil(R * sweep / step));
  const a0 = Math.atan2(A[1] - oy, A[0] - ox);
  for (let j = 1; j <= k; j++) {
    const a = a0 + sg * sweep * j / k;
    out.push([ox + R * Math.cos(a), oy + R * Math.sin(a)]);
  }
  const ae = a0 + sg * sweep;
  return [-Math.sin(ae) * sg, Math.cos(ae) * sg];
}

// ---------- 线形算法 ----------

/**
 * 分段三次 Hermite：曲线穿过所有控制点，切线取相邻弦方向的角平分线。
 * 算法说明：
 *   - 开放线路：首点切线严格沿第一条控制弦（起点方向约束），末点切线严格沿最后一条控制弦（终点方向约束），
 *     中间点取前后两条弦单位向量之和的归一化方向，保证相邻段在站点 / 控制点处方向连续（C1）；
 *   - 闭合线路（首尾控制点重合）：首尾切线统一取第一条弦与最后一条弦的角平分线，避免闭合接缝处出现折角；
 *   - 每段按三次 Hermite 基函数（h00/h10/h01/h11）插值，切线长度取该段弦长 L，
 *     因此曲线严格穿过每个控制点；仅两个控制点时退化为直线采样。
 * @param ctrl 控制点序列（站坐标 + 转弯点），至少 2 个点才有曲线意义
 * @param step 采样步长（度），默认 CURVE_STEP
 * @returns 采样折线，含起点与终点
 */
export function trackCurve(ctrl: Pt[], step: number = CURVE_STEP): Pt[] {
  const n = ctrl.length;
  if (n < 2) return ctrl.map((p) => [p[0], p[1]]);
  const dir = (i: number): Pt => unit(ctrl[i + 1][0] - ctrl[i][0], ctrl[i + 1][1] - ctrl[i][1]);
  const closed = n >= 4 && dist(ctrl[0], ctrl[n - 1]) < 1e-9;
  const T: Pt[] = [];
  for (let i = 0; i < n; i++) {
    if (closed && (i === 0 || i === n - 1)) {
      const a = dir(0), b = dir(n - 2);
      T.push(unit(a[0] + b[0], a[1] + b[1]));
    } else if (i === 0) T.push(dir(0));
    else if (i === n - 1) T.push(dir(n - 2));
    else {
      const a = dir(i - 1), b = dir(i);
      T.push(unit(a[0] + b[0], a[1] + b[1]));
    }
  }
  const out: Pt[] = [];
  for (let i = 0; i + 1 < n; i++) {
    const p1 = ctrl[i], p2 = ctrl[i + 1];
    const L = dist(p1, p2);
    const k = Math.max(1, Math.ceil(L / step));
    const straight = n === 2;
    const m0x = T[i][0] * L, m0y = T[i][1] * L, m1x = T[i + 1][0] * L, m1y = T[i + 1][1] * L;
    for (let j = 0; j < k; j++) {
      const t = j / k;
      if (j === 0) { out.push([p1[0], p1[1]]); continue; }
      if (straight) { out.push([p1[0] + (p2[0] - p1[0]) * t, p1[1] + (p2[1] - p1[1]) * t]); continue; }
      const t2 = t * t, t3 = t2 * t;
      const h00 = 2 * t3 - 3 * t2 + 1, h10 = t3 - 2 * t2 + t, h01 = -2 * t3 + 3 * t2, h11 = t3 - t2;
      out.push([h00 * p1[0] + h10 * m0x + h01 * p2[0] + h11 * m1x, h00 * p1[1] + h10 * m0y + h01 * p2[1] + h11 * m1y]);
    }
  }
  out.push([ctrl[n - 1][0], ctrl[n - 1][1]]);
  return out;
}

/**
 * de Boor 求值：夹紧均匀三次 B 样条在参数 u 处的点。
 * 节点向量为夹紧形式（首尾各重复 4 次），u ∈ [0, m-4]；三次基（p=3）用 de Boor 递推求值。
 * @param Q 控制点数组（至少 4 个）
 * @param u 样条参数
 * @returns 曲线在 u 处的坐标
 */
function bsplineAt(Q: Pt[], u: number): Pt {
  const m = Q.length, p = 3, nk = m - 3;
  const knot = (i: number): number => (i <= 3 ? 0 : i >= m ? nk : i - 3);
  const k = Math.min(Math.floor(u), nk - 1) + 3;
  const d: Pt[] = [];
  for (let j = 0; j <= p; j++) d.push([Q[j + k - p][0], Q[j + k - p][1]]);
  for (let r = 1; r <= p; r++) {
    for (let j = p; j >= r; j--) {
      const i = j + k - p;
      const den = knot(i + p - r + 1) - knot(i);
      const a = den > 0 ? (u - knot(i)) / den : 0;
      d[j] = [(1 - a) * d[j - 1][0] + a * d[j][0], (1 - a) * d[j - 1][1] + a * d[j][1]];
    }
  }
  return d[p];
}

/**
 * 平滑曲线（夹紧均匀三次 B 样条）：转弯点作控制柄，曲线过首尾、圆顺地绕过中间转弯点。
 * 算法说明：
 *   - 中间转弯点直接作为 B 样条控制点；
 *   - 为保证曲线过起点/终点且出发方向指向第一个转弯点，在两端各补一个距离端点 0.4×首段长度的「引导控制点」；
 *   - 控制点总数 Q = n + 2，样条参数域为 [0, Q.length - 4]，按总控制折线长的 1.3 倍估算采样点数后均匀采样。
 * 因此曲线不穿过中间转弯点（被「削圆」），仅首尾精确经过控制点；仅 2 点时退化为直线（Hermite）。
 * @param ctrl 控制点序列（首尾为站点、中间为转弯点）
 * @param step 采样步长（度），默认 CURVE_STEP
 * @returns 采样折线，含起点与终点
 */
export function splineCurve(ctrl: Pt[], step: number = CURVE_STEP): Pt[] {
  const n = ctrl.length;
  if (n < 2) return ctrl.map((p) => [p[0], p[1]]);
  if (n === 2) return trackCurve(ctrl, step);
  const P0 = ctrl[0], P1 = ctrl[n - 1], inner = ctrl.slice(1, n - 1);
  const first = inner[0], last = inner[inner.length - 1];
  const t0 = unit(first[0] - P0[0], first[1] - P0[1]);
  const t1 = unit(P1[0] - last[0], P1[1] - last[1]);
  const k0 = 0.4 * dist(P0, first), k1 = 0.4 * dist(P1, last);
  const Q: Pt[] = [
    P0,
    [P0[0] + t0[0] * k0, P0[1] + t0[1] * k0],
    ...inner,
    [P1[0] - t1[0] * k1, P1[1] - t1[1] * k1],
    P1,
  ];
  let lq = 0;
  for (let i = 0; i + 1 < Q.length; i++) lq += dist(Q[i], Q[i + 1]);
  const N = Math.max(8, Math.ceil(lq / step * 1.3));
  const nk = Q.length - 3;
  const out: Pt[] = [];
  for (let j = 0; j <= N; j++) out.push(bsplineAt(Q, nk * j / N));
  return out;
}

/**
 * 圆弧线形：折线倒圆角，转弯点是相邻两段直线的交点，曲线切过它而不穿过它。
 * 算法说明：
 *   1. 计算每段直线方向与总长，以及每个内部顶点的转角半角正切 tanH 与单位法向关系；
 *   2. 统一半径 R 取所有段都放得下的最大值：R ≤ L_i / (tanH_i + tanH_{i+1})；
 *   3. 顶点切线长 T = tanH × R，再按相邻段剩余长度做钳制，保证一段内两切点不重叠；
 *   4. 逐顶点生成「直线到切点 A → 圆弧 A 到 B（arcTo）→ 继续直线」，最后接到终点。
 * 每个转弯点被半径为 R 的圆弧替代，曲线不经过顶点本身。
 * @param ctrl 控制点序列（首尾为站点、中间为转弯点）
 * @param step 采样步长（度），默认 CURVE_STEP
 * @returns 采样折线，含起点与终点
 */
export function arcCurve(ctrl: Pt[], step: number = CURVE_STEP): Pt[] {
  const n = ctrl.length;
  if (n < 2) return ctrl.map((p) => [p[0], p[1]]);
  if (n === 2) return trackCurve(ctrl, step);

  const dir: Pt[] = [], Ln: number[] = [];
  for (let i = 0; i + 1 < n; i++) {
    const dx = ctrl[i + 1][0] - ctrl[i][0], dy = ctrl[i + 1][1] - ctrl[i][1];
    const L = Math.hypot(dx, dy) || 1;
    Ln.push(L);
    dir.push([dx / L, dy / L]);
  }
  // 每个内部顶点的转角半角正切
  const tanH: number[] = [0];
  for (let k = 1; k <= n - 2; k++) {
    const a = dir[k - 1], b = dir[k];
    const cross = a[0] * b[1] - a[1] * b[0];
    const dot = a[0] * b[0] + a[1] * b[1];
    tanH.push(Math.tan(Math.atan2(Math.abs(cross), dot) / 2));
  }
  tanH.push(0);
  // 统一半径：受限于每段长度
  let R = Infinity;
  for (let i = 0; i <= n - 2; i++) {
    const a = tanH[i], b = tanH[i + 1];
    if (a + b > 1e-6) R = Math.min(R, Ln[i] / (a + b));
  }
  if (!isFinite(R)) R = 0;
  // 每顶点切线长，保证段内两切点不重叠
  const T = tanH.map((t) => t * R);
  for (let k = 1; k <= n - 2; k++) {
    if (tanH[k] > 1e-4) T[k] = Math.max(T[k], Math.min(Ln[k - 1] - T[k - 1], Ln[k] - T[k + 1]));
  }
  const out: Pt[] = [[ctrl[0][0], ctrl[0][1]]];
  let cur: Pt = [ctrl[0][0], ctrl[0][1]];
  for (let k = 1; k <= n - 2; k++) {
    const H = ctrl[k], d0 = dir[k - 1], d1 = dir[k];
    const a: Pt = [H[0] - d0[0] * T[k], H[1] - d0[1] * T[k]];
    const b: Pt = [H[0] + d1[0] * T[k], H[1] + d1[1] * T[k]];
    arcLine(out, cur, a, step);
    arcTo(out, a, d0, b, step);
    cur = b;
  }
  arcLine(out, cur, [ctrl[n - 1][0], ctrl[n - 1][1]], step);
  return out;
}

/**
 * 计算 trackCurve 输出折线中每个控制点对应的采样下标（供按段切分整线插值曲线）。
 * trackCurve 对第 i 条控制弦输出 k_i = max(1, ceil(L_i / step)) 个点（不含弦末点），最后再补一个终点；
 * 因此 controlIndex[i] 恰好是整线折线上第 i 个控制点的位置。
 * @param ctrl 控制点序列
 * @param step 采样步长（需与 trackCurve 一致）
 * @returns 与控制点等长的下标数组
 */
export function trackCurveSampleIndex(ctrl: Pt[], step: number = CURVE_STEP): number[] {
  const idx: number[] = [0];
  for (let i = 0; i + 1 < ctrl.length; i++) {
    const k = Math.max(1, Math.ceil(dist(ctrl[i], ctrl[i + 1]) / step));
    idx.push(idx[idx.length - 1] + k);
  }
  return idx;
}

// ---------- 线形分发与选项 ----------

/**
 * 按线形生成采样折线。
 * @param ctrl 控制点序列（首尾站点 + 中间转弯点）
 * @param mode 线形：straight 折线直连 / smooth B 样条 / arc 圆弧倒角
 * @param step 采样步长（度），默认 CURVE_STEP
 * @returns 采样折线；控制点不足 2 个时原样返回拷贝
 */
export function curveLine(ctrl: Pt[], mode: CurveMode, step: number = CURVE_STEP): Pt[] {
  if (ctrl.length < 2) return ctrl.map((p) => [p[0], p[1]]);
  if (mode === 'smooth') return splineCurve(ctrl, step);
  if (mode === 'arc') return arcCurve(ctrl, step);
  // straight：折线直连（穿过所有控制点）
  return ctrl.map((p) => [p[0], p[1]]);
}

/** 线形取值与中文名称对照表（供历史数据兼容；编辑界面已移除线形切换，统一平滑）。 */
export const CURVE_MODES: { id: CurveMode; name: string }[] = [
  { id: 'straight', name: '直线' },
  { id: 'smooth', name: '平滑' },
  { id: 'arc', name: '圆弧' },
];
