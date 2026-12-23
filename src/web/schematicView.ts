// 线网简图预览：用八方向自动排版算法生成 SVG（站名避让、滚轮缩放、拖动平移）。

import type { Project } from '../shared/types';
import { buildSchematic, type SchematicData } from '../shared/schematic';

const LINE_W = 20;
const CASING_W = 34;
const R_NORMAL = 12;
const R_TRANSFER = 21;
const FS = 42;
const PAD = 90;
/** 初始视野约 13 个标准站距（保证站名可读）；「全图」按钮可看全部。 */
const INIT_VIEW_UNITS = 86.4 * 13;

interface LabelBox {
  x: number;
  y: number;
  anchor: 'start' | 'end' | 'middle';
  text: string;
}

function escHtml(s: string): string {
  return s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c] as string);
}

function textWidth(t: string, fs: number): number {
  let w = 0;
  for (const ch of t) w += /[\u0000-\u00ff]/.test(ch) ? fs * 0.58 : fs;
  return w;
}

/** 站名标签避让：按换乘站优先，依次尝试右 / 左 / 上 / 下 / 四角，重叠则跳过。 */
function buildLabels(data: SchematicData): LabelBox[] {
  type Box = [number, number, number, number];
  const occ: Box[] = [];
  for (const s of data.stations) {
    const r = (s.transfer ? R_TRANSFER : R_NORMAL) + 2;
    occ.push([s.x - r, s.y - r, s.x + r, s.y + r]);
  }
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
    const baseY = s.y + FS * 0.34;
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

let escHandler: ((e: KeyboardEvent) => void) | null = null;

export function closeSchematicPreview(): void {
  document.getElementById('sch-overlay')?.remove();
  if (escHandler) {
    document.removeEventListener('keydown', escHandler, true);
    escHandler = null;
  }
}

/** 打开线网简图预览；无线可排时返回 false。 */
export function openSchematicPreview(project: Project, future: boolean): boolean {
  const data = buildSchematic(project, { future });
  if (!data) return false;
  closeSchematicPreview();

  const fmt = (n: number): string => String(Math.round(n * 10) / 10);
  const pathD = (pts: [number, number][]): string => 'M' + pts.map((p) => `${fmt(p[0])} ${fmt(p[1])}`).join('L');
  const labels = buildLabels(data);

  const casingSvg = data.routes
    .map((r) => `<path d="${pathD(r.points)}" stroke="#ffffff" stroke-width="${CASING_W}"/>`)
    .join('');
  const routesSvg = data.routes
    .map((r) => `<path d="${pathD(r.points)}" stroke="${escHtml(r.color)}" stroke-width="${LINE_W}"/>`)
    .join('');
  const stationsSvg = data.stations
    .map((s) =>
      s.transfer
        ? `<circle cx="${fmt(s.x)}" cy="${fmt(s.y)}" r="${R_TRANSFER}" fill="#ffffff" stroke="#242b36" stroke-width="6"/>`
        : `<circle cx="${fmt(s.x)}" cy="${fmt(s.y)}" r="${R_NORMAL}" fill="#ffffff" stroke="#242b36" stroke-width="4"/>`,
    )
    .join('');
  const labelsSvg = labels
    .map(
      (l) =>
        `<text class="sch-label" x="${fmt(l.x)}" y="${fmt(l.y)}" font-size="${FS}" text-anchor="${l.anchor}">${escHtml(l.text)}</text>`,
    )
    .join('');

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

  const svg = overlay.querySelector('.sch-svg') as SVGSVGElement;
  let vb = { x: 0, y: 0, w: 1, h: 1 };
  const apply = (): void => {
    svg.setAttribute('viewBox', `${fmt(vb.x)} ${fmt(vb.y)} ${fmt(vb.w)} ${fmt(vb.h)}`);
  };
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

  // 滚轮缩放（以指针位置为中心）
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

  // 拖动平移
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

  overlay.querySelector('#sch-fit')!.addEventListener('click', fit);
  overlay.querySelector('#sch-close')!.addEventListener('click', closeSchematicPreview);
  const lblToggle = overlay.querySelector('#sch-labels-toggle') as HTMLInputElement;
  lblToggle.addEventListener('change', () => {
    const g = svg.querySelector('.sch-labels') as SVGGElement | null;
    if (g) g.style.display = lblToggle.checked ? '' : 'none';
  });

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
