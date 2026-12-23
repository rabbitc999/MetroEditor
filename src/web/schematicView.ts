/**
 * 线网简图预览：用八方向自动排版算法生成 SVG（站名避让、滚轮缩放、拖动平移）。
 *
 * 职责：
 *   - 调用 `shared/schematic.ts` 的 buildSchematic 得到排版结果（各线路折线、站点坐标、bbox），
 *     再在本文件内拼成纯 SVG 字符串，挂到一个 `#sch-overlay` 浮层里（不依赖 Leaflet 地图）；
 *   - 站名标签避让（buildLabels）：按换乘站优先尝试 8 个候选方位，重叠则放弃该标签；
 *   - 交互：滚轮以指针为中心缩放、按住拖动平移、「全图」回到适配视野、Esc / 关闭按钮退出。
 *
 * 与其它模块的关系：仅由 ui.ts 的顶栏「简图」按钮调用 openSchematicPreview(project, futureMode)，
 * 不读写 store，也不触发地图重绘；同一时刻只允许存在一个浮层（打开前先关闭旧实例）。
 *
 * 注意：生成的 HTML 里站名 / 城市名等动态文本一律经 escHtml 转义。
 */

import type { Project } from '../shared/types';
import { buildSchematic, type SchematicData } from '../shared/schematic';

// ---------- 绘图常量（简图内部坐标单位，非经纬度） ----------

const LINE_W = 20; // 线路描边宽度
const CASING_W = 34; // 线路外包白边宽度（比线路宽，形成描边效果）
const R_NORMAL = 12; // 普通站圆半径
const R_TRANSFER = 21; // 换乘站圆半径
const FS = 42; // 站名字号
const PAD = 90; // 「全图」视野四周留白
/** 初始视野约 13 个标准站距（保证站名可读）；「全图」按钮可看全部。 */
const INIT_VIEW_UNITS = 86.4 * 13;

// ---------- 标签排版辅助 ----------

/** 一个已定位的站名标签：坐标 + 文本锚点（start=文字在点右侧 / end=左侧 / middle=居中）。 */
interface LabelBox {
  x: number;
  y: number;
  anchor: 'start' | 'end' | 'middle';
  text: string;
}

/** HTML 转义（站名、城市名、线路色可能含特殊字符）。 */
function escHtml(s: string): string {
  return s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c] as string);
}

/** 估算文本像素宽度：ASCII 按 0.58 字宽，其余（中文等全角）按 1 字宽，用于避让碰撞盒计算。 */
function textWidth(t: string, fs: number): number {
  let w = 0;
  for (const ch of t) w += /[\u0000-\u00ff]/.test(ch) ? fs * 0.58 : fs;
  return w;
}

/**
 * 站名标签避让：按换乘站优先，依次尝试右 / 左 / 上 / 下 / 四角，重叠则跳过。
 *
 * 算法：先把所有站点圆（含 2 单位外扩）放入已占用矩形 occ，再把站点按「换乘站优先 → 从上到下 → 从左到右」
 * 排序，每个站依次尝试 8 个候选位置，取第一个不与 occ 相交的位置定稿并登记占用，全部冲突则不放标签。
 */
function buildLabels(data: SchematicData): LabelBox[] {
  type Box = [number, number, number, number]; // [minX, minY, maxX, maxY]
  const occ: Box[] = [];
  // 站点圆本身先占位，标签不能压住任何站点图形
  for (const s of data.stations) {
    const r = (s.transfer ? R_TRANSFER : R_NORMAL) + 2;
    occ.push([s.x - r, s.y - r, s.x + r, s.y + r]);
  }
  // 矩形相交判定
  const hit = (b: Box): boolean => occ.some((o) => b[0] < o[2] && b[2] > o[0] && b[1] < o[3] && b[3] > o[1]);
  const out: LabelBox[] = [];
  const order = [...data.stations].sort(
    (a, b) => Number(b.transfer) - Number(a.transfer) || a.y - b.y || a.x - b.x,
  );
  const gap = 9;
  for (const s of order) {
    const r = s.transfer ? R_TRANSFER : R_NORMAL;
    const w = textWidth(s.name, FS);
    const h = FS * 1.08;
    const baseY = s.y + FS * 0.34; // 文字基线：垂直居中于站点圆心
    // 8 个候选位置：右 / 左 / 上 / 下 / 右上 / 右下 / 左上 / 左下（每个附带其占用矩形）
    const cands: { anchor: LabelBox['anchor']; x: number; y: number; box: Box }[] = [
      { anchor: 'start', x: s.x + r + gap, y: baseY, box: [s.x + r + gap, s.y - h / 2, s.x + r + gap + w, s.y + h / 2] },
      { anchor: 'end', x: s.x - r - gap, y: baseY, box: [s.x - r - gap - w, s.y - h / 2, s.x - r - gap, s.y + h / 2] },
      { anchor: 'middle', x: s.x, y: s.y - r - gap, box: [s.x - w / 2, s.y - r - gap - h, s.x + w / 2, s.y - r - gap] },
      { anchor: 'middle', x: s.x, y: s.y + r + gap + FS * 0.82, box: [s.x - w / 2, s.y + r + gap, s.x + w / 2, s.y + r + gap + h] },
      { anchor: 'start', x: s.x + r * 0.72 + gap, y: s.y - r * 0.72, box: [s.x + r * 0.72 + gap, s.y - r * 0.72 - h, s.x + r * 0.72 + gap + w, s.y - r * 0.72] },
      { anchor: 'start', x: s.x + r * 0.72 + gap, y: s.y + r * 0.72 + FS * 0.82, box: [s.x + r * 0.72 + gap, s.y + r * 0.72, s.x + r * 0.72 + gap + w, s.y + r * 0.72 + h] },
      { anchor: 'end', x: s.x - r * 0.72 - gap, y: s.y - r * 0.72, box: [s.x - r * 0.72 - gap - w, s.y - r * 0.72 - h, s.x - r * 0.72 - gap, s.y - r * 0.72] },
      { anchor: 'end', x: s.x - r * 0.72 - gap, y: s.y + r * 0.72 + FS * 0.82, box: [s.x - r * 0.72 - gap - w, s.y + r * 0.72, s.x - r * 0.72 - gap, s.y + r * 0.72 + h] },
    ];
    // 取第一个不冲突的候选位置：占用其矩形并记录标签，全部冲突则该站不显示站名
    for (const c of cands) {
      if (!hit(c.box)) {
        occ.push(c.box);
        out.push({ x: c.x, y: c.y, anchor: c.anchor, text: s.name });
        break;
      }
    }
  }
  return out;
}

// ---------- 浮层生命周期 ----------

/** 当前浮层注册在 document 上的 Esc 关闭处理器（关闭时需一并移除，避免泄漏）。 */
let escHandler: ((e: KeyboardEvent) => void) | null = null;

/** 关闭简图预览：移除 #sch-overlay 节点并注销 Esc 监听（可重复调用）。 */
export function closeSchematicPreview(): void {
  document.getElementById('sch-overlay')?.remove();
  if (escHandler) {
    document.removeEventListener('keydown', escHandler, true);
    escHandler = null;
  }
}

/**
 * 打开线网简图预览；无线可排时返回 false。
 *
 * @param project 当前项目（取站点 / 线路）
 * @param future 是否按未来模式（含规划 / 在建线路）排版，仅影响标题标签与传给 buildSchematic 的选项
 * @returns 是否成功打开（false 表示没有可排版的线路，调用方应给 Toast 提示）
 *
 * 流程：排版 → 生成 SVG 字符串 → 挂载并定位视野 → 绑定缩放 / 平移 / 按钮 / Esc。
 */
export function openSchematicPreview(project: Project, future: boolean): boolean {
  const data = buildSchematic(project, { future });
  if (!data) return false;
  closeSchematicPreview(); // 保证同一时刻只有一个浮层

  // ---------- 生成 SVG 片段 ----------
  // 坐标保留 1 位小数以减小 SVG 体积
  const fmt = (n: number): string => String(Math.round(n * 10) / 10);
  // 折线点集 → SVG path 的 d 属性
  const pathD = (pts: [number, number][]): string => 'M' + pts.map((p) => `${fmt(p[0])} ${fmt(p[1])}`).join('L');
  const labels = buildLabels(data);

  // 先白底粗描边（casing），再画彩色线路本体，两者叠出「线路带白边」的视觉效果
  const casingSvg = data.routes
    .map((r) => `<path d="${pathD(r.points)}" stroke="#ffffff" stroke-width="${CASING_W}"/>`)
    .join('');
  const routesSvg = data.routes
    .map((r) => `<path d="${pathD(r.points)}" stroke="${escHtml(r.color)}" stroke-width="${LINE_W}"/>`)
    .join('');
  // 站点：换乘站画大圆 + 粗描边，普通站画小圆
  const stationsSvg = data.stations
    .map((s) =>
      s.transfer
        ? `<circle cx="${fmt(s.x)}" cy="${fmt(s.y)}" r="${R_TRANSFER}" fill="#ffffff" stroke="#242b36" stroke-width="6"/>`
        : `<circle cx="${fmt(s.x)}" cy="${fmt(s.y)}" r="${R_NORMAL}" fill="#ffffff" stroke="#242b36" stroke-width="4"/>`,
    )
    .join('');
  // 站名文本（位置与锚点来自 buildLabels 的避让结果）
  const labelsSvg = labels
    .map(
      (l) =>
        `<text class="sch-label" x="${fmt(l.x)}" y="${fmt(l.y)}" font-size="${FS}" text-anchor="${l.anchor}">${escHtml(l.text)}</text>`,
    )
    .join('');

  // ---------- 组装浮层 DOM ----------
  const city = project.key_city || project.name || '未命名';
  const overlay = document.createElement('div');
  overlay.id = 'sch-overlay';
  overlay.className = 'sch-overlay';
  overlay.innerHTML = `
    <div class="sch-bar">
      <b class="sch-title">线网简图预览</b>
      <span class="tag">${future ? '未来' : '现在'}</span>
      <span class="muted small">${escHtml(city)} · ${data.routes.length} 线 · ${data.stations.length} 站</span>
      <span class="sch-spacer"></span>
      <span class="muted small sch-hint">滚轮缩放 · 拖动平移</span>
      <label class="small" style="display:inline-flex;align-items:center;gap:5px;cursor:pointer"><input type="checkbox" id="sch-labels-toggle" checked> 站名</label>
      <button class="btn sm" id="sch-fit">全图</button>
      <button class="btn sm" id="sch-close">关闭</button>
    </div>
    <div class="sch-body">
      <svg class="sch-svg" xmlns="http://www.w3.org/2000/svg" preserveAspectRatio="xMidYMid meet">
        <g class="sch-casing" fill="none" stroke-linecap="round" stroke-linejoin="round">${casingSvg}</g>
        <g class="sch-lines" fill="none" stroke-linecap="round" stroke-linejoin="round">${routesSvg}</g>
        <g class="sch-stations">${stationsSvg}</g>
        <g class="sch-labels">${labelsSvg}</g>
      </svg>
    </div>`;
  document.body.appendChild(overlay);

  // ---------- 视野（viewBox）控制 ----------
  // 所有缩放/平移都只改 vb 并写回 viewBox，SVG 内容本身不重建
  const svg = overlay.querySelector('.sch-svg') as SVGSVGElement;
  let vb = { x: 0, y: 0, w: 1, h: 1 };
  const apply = (): void => {
    svg.setAttribute('viewBox', `${fmt(vb.x)} ${fmt(vb.y)} ${fmt(vb.w)} ${fmt(vb.h)}`);
  };
  /** 「全图」：以内容 bbox（加留白）为中心，按容器宽高比扩展较短边后完整显示。 */
  const fit = (): void => {
    const rect = svg.getBoundingClientRect();
    const ratio = rect.width / Math.max(1, rect.height);
    let w = data.bbox.maxX - data.bbox.minX + PAD * 2;
    let h = data.bbox.maxY - data.bbox.minY + PAD * 2;
    if (w / h < ratio) w = h * ratio;
    else h = w / ratio;
    const cx = (data.bbox.minX + data.bbox.maxX) / 2;
    const cy = (data.bbox.minY + data.bbox.maxY) / 2;
    vb = { x: cx - w / 2, y: cy - h / 2, w, h };
    apply();
  };
  /** 初始视野：内容较小时等同「全图」；线网很大时只聚焦到站点中位数附近约 13 个站距，保证站名可读。 */
  const initView = (): void => {
    const rect = svg.getBoundingClientRect();
    const ratio = rect.width / Math.max(1, rect.height);
    const fullW = data.bbox.maxX - data.bbox.minX + PAD * 2;
    const fullH = data.bbox.maxY - data.bbox.minY + PAD * 2;
    if (fullH <= INIT_VIEW_UNITS) {
      fit();
      return;
    }
    // 以站点中位数为中心，约 13 个站距视野
    const med = (arr: number[]): number => {
      const s = [...arr].sort((a, b) => a - b);
      return s[s.length >> 1] ?? 0;
    };
    const cx = med(data.stations.map((s) => s.x));
    const cy = med(data.stations.map((s) => s.y));
    let h = INIT_VIEW_UNITS;
    let w = h * ratio;
    if (w > fullW) {
      w = fullW;
      h = w / ratio;
    }
    vb = { x: cx - w / 2, y: cy - h / 2, w, h };
    apply();
  };
  initView();

  // ---------- 交互：滚轮缩放（以指针位置为中心） ----------
  // 思路：先把指针屏幕坐标换算成 SVG 内容坐标 (sx, sy)，再按缩放系数 f 缩短/拉长 vb，
  // 并平移 vb 起点使 (sx, sy) 在缩放前后落在同一屏幕位置。
  svg.addEventListener(
    'wheel',
    (e: WheelEvent) => {
      e.preventDefault();
      const rect = svg.getBoundingClientRect();
      const sx = vb.x + ((e.clientX - rect.left) / rect.width) * vb.w;
      const sy = vb.y + ((e.clientY - rect.top) / rect.height) * vb.h;
      const f = e.deltaY < 0 ? 1 / 1.2 : 1.2;
      vb = { x: sx - (sx - vb.x) * f, y: sy - (sy - vb.y) * f, w: vb.w * f, h: vb.h * f };
      apply();
    },
    { passive: false },
  );

  // ---------- 交互：拖动平移 ----------
  // 记录按下时的指针位置与当时 viewBox 起点；移动时按屏幕位移换算成内容单位反向平移 vb。
  let drag: { x: number; y: number; start: { x: number; y: number; w: number; h: number } } | null = null;
  svg.addEventListener('pointerdown', (e: PointerEvent) => {
    drag = { x: e.clientX, y: e.clientY, start: { ...vb } };
    svg.classList.add('dragging');
    svg.setPointerCapture(e.pointerId);
  });
  svg.addEventListener('pointermove', (e: PointerEvent) => {
    if (!drag) return;
    const rect = svg.getBoundingClientRect();
    vb.x = drag.start.x - ((e.clientX - drag.x) / rect.width) * drag.start.w;
    vb.y = drag.start.y - ((e.clientY - drag.y) / rect.height) * drag.start.h;
    apply();
  });
  const endDrag = (): void => {
    drag = null;
    svg.classList.remove('dragging');
  };
  svg.addEventListener('pointerup', endDrag);
  svg.addEventListener('pointercancel', endDrag);

  // ---------- 交互：工具条按钮与快捷键 ----------
  overlay.querySelector('#sch-fit')!.addEventListener('click', fit);
  overlay.querySelector('#sch-close')!.addEventListener('click', closeSchematicPreview);
  // 站名开关：仅切换标签分组的显示，不重新计算避让
  const lblToggle = overlay.querySelector('#sch-labels-toggle') as HTMLInputElement;
  lblToggle.addEventListener('change', () => {
    const g = svg.querySelector('.sch-labels') as SVGGElement | null;
    if (g) g.style.display = lblToggle.checked ? '' : 'none';
  });

  // Esc 关闭：用捕获阶段监听并阻止继续传播，避免同时触发编辑器（取消画线等）的全局快捷键。
  escHandler = (e: KeyboardEvent) => {
    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      closeSchematicPreview();
    }
  };
  document.addEventListener('keydown', escHandler, true);
  return true;
}
