/**
 * UI 层：布局骨架、工具栏、左右面板、搜索、导入导出、状态栏、站点 / 线路信息页与各类编辑弹窗。
 *
 * 职责划分：
 *   - buildSkeleton()：一次性写入 #app 的整段静态 DOM（之后所有渲染都只更新这些节点）；
 *   - initUI()：绑定所有控件事件 + 首次渲染 + 订阅 store（每次状态变化 → renderAll）；
 *   - 渲染函数（renderXxx）：只读 getState()，把面板 / 列表 / 信息页重画为 HTML；
 *   - 事件处理函数（wireXxx / 各监听器）：读取表单值后调用 store 的数据操作或 setXxx，
 *     再给 showToast 反馈；破坏性操作先 await confirmNative。
 *
 * 交互约定（近期改造）：
 *   - 提示统一走 showToast（dialogs.ts），不用 alert；
 *   - 删除站 / 线 / 项目等确认走 confirmNative（Windows 原生弹框），下拉 / 文本输入不弹框；
 *   - 编辑类输入（站名重命名、线路名 / 颜色、画线草稿的名称与颜色、项目信息）使用内联表单并自动同步到 store，
 *     例如左侧「项目」四个输入框 change 即写回 project，线路信息页的「重命名 / 改色」展开 #inline-line-editor；
 *   - 线路属性的编辑放在信息页表单里（change 即 upsertLine），不单独做命名弹窗。
 *
 * 与其他模块的关系：
 *   - 地图相关能力（定位、建站、画线完成、搜索标记、简图预览）来自 map.ts / schematicView.ts；
 *   - 数据装载 / 导出走 api.ts（后端保存、导出）或 shared/metro.ts（前端本地导入 JSON）；
 *   - 嵌入宿主时保存走 embedBridge.saveToHost()，由宿主写入其地图库；
 *   - 所有动态文本拼进 HTML 前必须经过 esc() 转义。
 */

import type { LeafletMouseEvent } from 'leaflet';

import { api } from './api';
import { saveToHost } from './embedBridge';
import { map, finishPendingLine, fitProject, flyTo, flyToStation, setTileStyle, showSearchResults, useSearchResult } from './map';
import {
  commitUndo,
  getState,
  markDirty,
  nextLineId,
  removeLine,
  removeStation,
  renameStation as renameStationInStore,
  refreshLineGeometries,
  setCurve,
  setFutureMode,
  setPendingLine,
  setProject,
  setSelection,
  setTool,
  stationIsFutureOnly,
  subscribe,
  upsertLine,
  upsertStation,
  type Tool,
} from './store';
import {
  emptyProject,
  type Accessibility,
  type AccessibilityItem,
  type CrowdPeriod,
  type CrowdRule,
  type CurveMode,
  type Fare,
  type FareSegment,
  type FareSystem,
  type Line,
  type Project,
  type SearchHit,
  type SegmentType,
  type SpecialLineFare,
  type StationStatus,
} from '../shared/types';
import { mergeLines, splitIndex, splitLineAt } from '../shared/lineOps';
import { planRoute, type PlanRoute, type PlanWeight, type VirtualMode } from '../shared/planner';
import { openSchematicPreview } from './schematicView';
import { importMetro } from '../shared/metro';
import { confirmNative, showToast } from './dialogs';

/** 最近一次搜索的结果列表（供 renderSearchResults 生成的按钮回调按下标取用）。 */
let searchHits: SearchHit[] = [];
/** 已保存项目的精简缓存（id / 名称 / 城市），由 refreshProjects 刷新，供「打开」内联列表渲染。 */
let projects: { id: string; name: string; key_city: string }[] = [];

// ---------- 内联图标（24×24 线性 SVG，避免外部图标库依赖） ----------

const IC = {
  tram: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect width="16" height="16" x="4" y="3" rx="2"/><path d="M4 11h16"/><path d="M12 3v8"/><path d="m8 19-2 3"/><path d="m18 22-2-3"/><path d="M8 15h.01"/><path d="M16 15h.01"/></svg>`,
  pin: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M20 10c0 6-8 12-8 12S4 16 4 10a8 8 0 0 1 16 0Z"/><circle cx="12" cy="10" r="3"/></svg>`,
  file: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><path d="M14 2v6h6"/></svg>`,
  chart: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 3v18h18"/><path d="M18 17V9"/><path d="M13 17V5"/><path d="M8 17v-3"/></svg>`,
  route: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="6" cy="19" r="3"/><circle cx="18" cy="5" r="3"/><path d="M12 19h4.5a3.5 3.5 0 0 0 0-7h-9a3.5 3.5 0 0 1 0-7H12"/></svg>`,
  edit: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 20h9"/><path d="M16.5 3.5a2.12 2.12 0 0 1 3 3L7 19l-4 1 1-4Z"/></svg>`,
};

/**
 * 生成编辑器静态骨架（由 main.ts 最先调用，替换 #app 的 innerHTML）。
 * 结构：#hudTop 顶栏（搜索 + 工具按钮）→ #leftPanel 左侧（工具 / 画线草稿内联表单 / 线形 / 底图 / 项目）→
 *       #rightPanel 右侧（选区详情或站点 / 线路列表）→ #toolbar 状态栏 → #map → 搜索下拉 → #modal → #toast。
 * 约定：后续所有函数通过固定 id 查找这些节点，因此 id 改名必须同步全文件引用。
 */
export function buildSkeleton(): void {
  const app = document.getElementById('app')!;
  app.innerHTML = `
    <header class="hud" id="hudTop">
      <div class="glass searchbox">
        <input id="search-input" type="text" placeholder="搜索地名 / 站点 / 地址定位…" />
        <button id="search-btn" class="btn sm secondary">定位</button>
      </div>
      <div class="spacer"></div>
      <div class="cluster glass actions">
        <button id="btn-future" class="btn sm" title="切换现在 / 未来模式">现在</button>
        <button id="btn-fare" class="btn sm" title="编辑票价体系">票价</button>
        <button id="btn-nav" class="btn sm" title="路线导航测试（不绘制地图，仅显示分段路线）">导航</button>
        <button id="btn-schematic" class="btn sm" title="自动线网简图预览">简图</button>
        <button id="btn-import" class="btn sm" title="导入本地地铁 JSON">导入</button>
        <button id="btn-new" class="btn sm" title="新建项目">新建</button>
        <button id="btn-open" class="btn sm" title="打开已保存项目">打开</button>
        <button id="btn-save" class="btn sm primary">保存</button>
        <button id="btn-export" class="btn sm" title="导出 MetroAndroid JSON">导出</button>
      </div>
    </header>

    <div class="glass hud panel" id="leftPanel">
      <div class="p-head">
        <span class="badge">${IC.edit}</span>
        <div class="p-title">
          <div class="pt-main" id="hud-city">—</div>
          <div class="pt-sub"><span id="hud-project">—</span> · <span id="hud-stats">0 站 · 0 线</span></div>
        </div>
      </div>
      <div class="p-body">
        <div class="sec-label">工具</div>
        <div class="seg-ctl grow">
          <button class="tool" data-tool="select" title="选择 / 拖动站点，点击线路选中">选择</button>
          <button class="tool" data-tool="station" title="点击地图空白处建站（自动识别名称）">建站</button>
          <button class="tool" data-tool="line" title="依次点击站点 / 空白建站，Shift+点击加控制点，回车完成">画线</button>
        </div>
        <button class="btn primary sm block" id="btn-finish-line" style="margin-top:8px" disabled>完成当前线路（Enter）</button>
        <div class="inline-editor hidden" id="pending-line-form">
          <div class="inline-row">
            <label>线路名 <input id="pending-line-name" type="text" placeholder="如 1号线" style="width:118px"></label>
            <label>颜色
              <input id="pending-line-color-pick" type="color" value="#2f6fa8">
              <input id="pending-line-color" type="text" value="#2f6fa8" placeholder="#RRGGBB" style="width:82px">
            </label>
          </div>
        </div>
        <div class="hint" id="tool-hint"></div>

        <div class="sec-label">线形</div>
        <div class="seg-ctl grow">
          <button class="tool" data-curve="straight" title="折线直连">直线</button>
          <button class="tool" data-curve="smooth" title="整线插值平滑，站点与转弯点均为控制点">平滑</button>
          <button class="tool" data-curve="arc" title="直线 + 圆弧，转弯点圆弧倒角">圆弧</button>
        </div>

        <div class="sec-label">底图</div>
        <div class="seg-ctl grow">
          <button class="tool" data-tile="osm">标准</button>
          <button class="tool" data-tile="dark">深色</button>
          <button class="tool" data-tile="none">无</button>
        </div>

        <div class="sec-label">项目</div>
        <div id="project-info" class="card" style="padding:10px 12px;margin-bottom:0"></div>
        <div id="project-list-box" class="inline-editor hidden"></div>
      </div>
    </div>

    <div class="glass hud panel" id="rightPanel">
      <div class="p-head">
        <span class="badge">${IC.route}</span>
        <div class="p-title" id="right-title">线路与站点</div>
        <button class="iconbtn" id="right-back" title="返回列表" style="display:none">←</button>
      </div>
      <div class="p-body">
        <div id="selection-panel" style="display:none"></div>
        <div class="p-sec" id="sec-stations">
          <div class="sec-label">站点 <span id="station-count" class="tag">0</span></div>
          <div class="list" id="station-list"></div>
        </div>
        <div class="p-sec" id="sec-lines" style="margin-top:16px">
          <div class="sec-label">线路 <span id="line-count" class="tag">0</span></div>
          <div class="list" id="line-list"></div>
        </div>
      </div>
    </div>

    <footer class="glass hud" id="toolbar">
      <span class="bar-item" id="status-left">就绪</span>
      <span class="bar-item" id="status-coord"></span>
      <span class="bar-item" id="status-right"></span>
    </footer>

    <div id="map"></div>
    <div id="search-results" class="search-results hidden"></div>
    <div id="modal" class="modal hidden">
      <div class="modal-box">
        <div class="modal-head"><span id="modal-title">标题</span><button id="modal-close" class="btn-close">×</button></div>
        <div class="modal-body" id="modal-body"></div>
      </div>
    </div>
    <div id="toast" class="toast hidden"></div>
  `;
}

// ---------- 初始化 ----------

/**
 * 初始化 UI（main.ts 在 buildSkeleton 之后调用一次）：
 * 依次绑定各区域事件 → 拉取已保存项目列表 → 首次 renderAll → 订阅 store，之后任何状态变化都重画面板。
 * 注意：订阅回调只做重绘，不在其中改状态，避免递归触发。
 */
export function initUI(): void {
  wireToolbar(); // 左侧工具 / 线形 / 底图按钮 + 完成线路
  wirePendingForm(); // 画线草稿的名称 / 颜色内联表单
  wireSearch(); // 顶栏搜索框
  wireTopbar(); // 顶栏：未来模式 / 票价 / 导航 / 简图 / 导入 / 新建 / 打开 / 保存 / 导出
  wireModal(); // 模态框关闭
  wireStatusBar(); // 底部经纬度显示
  wireBack(); // 右侧面板返回按钮
  wireBeforeUnload(); // 未保存离开提醒
  refreshProjects(); // 预取已保存项目列表（异步，不阻塞首屏）
  renderAll();
  subscribe(() => renderAll());
}

// ---------- 渲染（只读 state → 重写 DOM） ----------

/** 面板总渲染：由 initUI 首次调用、并由 store 订阅在每次状态变化时调用；各子渲染互相独立。 */
function renderAll(): void {
  renderToolbar();
  renderProjectInfo();
  renderStationList();
  renderLineList();
  renderSelection();
  renderStatus();
}

/**
 * 渲染左侧工具栏状态：
 *   - 高亮当前工具（data-tool）与线形（data-curve）；
 *   - 按状态给出 #tool-hint 操作提示（画线中区分延长 / 支线 / 普通新建）；
 *   - 「完成当前线路」按钮仅在存在画线草稿时可用；
 *   - 高亮当前底图（读取 window.__tileStyle）；
 *   - 未来模式按钮文案与点亮态；
 *   - 最后刷新画线草稿的内联表单。
 */
function renderToolbar(): void {
  const tool = getState().tool;
  document.querySelectorAll('.tool[data-tool]').forEach((el) => {
    el.classList.toggle('active', (el as HTMLElement).dataset.tool === tool);
  });
  const curve = getState().curve;
  document.querySelectorAll('.tool[data-curve]').forEach((el) => {
    el.classList.toggle('active', (el as HTMLElement).dataset.curve === curve);
  });
  const hint = document.getElementById('tool-hint')!;
  const pl = getState().pendingLine;
  if (pl) {
    if (pl.extendLineId) {
      hint.textContent = `延长线路 ${pl.station_ids.length} 站，继续点击站点，Shift+点击加控制点，回车完成`;
    } else if (pl.branchFrom) {
      hint.textContent = `创建支线 ${pl.station_ids.length} 站，继续点击站点，Shift+点击加控制点，回车完成`;
    } else {
      hint.textContent = `绘制中，已选 ${pl.station_ids.length} 站，Shift+点击加控制点，回车或点击完成结束`;
    }
  } else if (tool === 'select') {
    hint.textContent = getState().selection?.type === 'line'
      ? '点击线路曲线加控制点；方形为站点、圆形为转弯点、小圆点为自动插值点；拖动控制点调整曲线；Ctrl+Z/Y 撤销重做'
      : '拖动站点移动；点击线路选中后显示控制点与插值点；Delete 删除选中；Ctrl+Z/Y 撤销重做';
  } else if (tool === 'station') {
    hint.textContent = '点击地图空白处新建站点（名称自动识别，可稍后编辑）';
  } else {
    hint.textContent = '点击站点/空白建站；点终点站延长线路；点选中线路中间站建支线；Shift+点击加控制点；回车完成';
  }
  const btn = document.getElementById('btn-finish-line') as HTMLButtonElement;
  btn.disabled = !pl;
  document.querySelectorAll('.tool[data-tile]').forEach((el) => {
    const key = (el as HTMLElement).dataset.tile as 'osm' | 'dark' | 'none';
    el.classList.toggle('active', (window as any).__tileStyle === key);
  });
  // 未来模式按钮态
  const fb = document.getElementById('btn-future') as HTMLButtonElement;
  fb.textContent = getState().futureMode ? '未来' : '现在';
  fb.classList.toggle('on', getState().futureMode);
  renderPendingForm();
}

// ---------- 画线草稿内联表单（自动同步到 pendingLine，无弹框） ----------
//
// 设计：进入画线后左侧出现「线路名 + 颜色」两个输入；用户每次修改直接写回 store 的 pendingLine，
// 不弹任何对话框。只在草稿切换（pendingLine.id 变化）时用草稿值回填输入框，
// 以免用户输入过程中被 store 的重渲染覆盖光标 / 内容。

/** 上次回填表单的草稿 id；与当前草稿 id 不同才重新回填输入框。 */
let pendingFormId = '';

/**
 * 显示 / 隐藏并回填画线草稿表单（renderToolbar 每次调用）。
 * 隐藏条件：无草稿或处于「延长已有线路」模式（延长沿用原线路的名称与颜色，不允许改名）。
 */
function renderPendingForm(): void {
  const box = document.getElementById('pending-line-form');
  const nameEl = document.getElementById('pending-line-name') as HTMLInputElement;
  const colorEl = document.getElementById('pending-line-color') as HTMLInputElement;
  const pickEl = document.getElementById('pending-line-color-pick') as HTMLInputElement;
  if (!box) return;
  const pl = getState().pendingLine;
  if (!pl || pl.extendLineId) {
    box.classList.add('hidden');
    pendingFormId = '';
    return;
  }
  box.classList.remove('hidden');
  // 仅当草稿换了一条（id 变化）才回填，避免打断正在输入的用户
  if (pendingFormId !== pl.id) {
    pendingFormId = pl.id;
    nameEl.value = pl.name || '';
    colorEl.value = pl.color || '#2f6fa8';
    pickEl.value = /^#[0-9a-fA-F]{6}$/.test(pl.color) ? pl.color : '#2f6fa8';
  }
}

/**
 * 绑定画线草稿表单：名称 change 即写回；颜色支持取色器（pickEl）与文本框（colorEl）双向同步。
 * 文本框格式非法时给出 Toast 并把两个输入框恢复为草稿当前值，不写脏数据。
 */
function wirePendingForm(): void {
  const nameEl = document.getElementById('pending-line-name') as HTMLInputElement;
  const colorEl = document.getElementById('pending-line-color') as HTMLInputElement;
  const pickEl = document.getElementById('pending-line-color-pick') as HTMLInputElement;
  // 线路名：失焦 / 回车触发 change 后提交并自动同步
  nameEl.addEventListener('change', () => {
    const pl = getState().pendingLine;
    if (pl) setPendingLine({ ...pl, name: nameEl.value.trim() });
  });
  // 提交文本框颜色：校验 #RRGGBB，非法则回滚显示并提示
  const commitColor = (): void => {
    const pl = getState().pendingLine;
    if (!pl) return;
    const v = colorEl.value.trim();
    if (!/^#[0-9a-fA-F]{6}$/.test(v)) {
      showToast('颜色格式应为 #RRGGBB');
      colorEl.value = pl.color;
      pickEl.value = /^#[0-9a-fA-F]{6}$/.test(pl.color) ? pl.color : '#2f6fa8';
      return;
    }
    if (pl.color !== v) setPendingLine({ ...pl, color: v });
  };
  // 文本框输入合法时实时联动取色器（仅预览，不提交）
  colorEl.addEventListener('input', () => {
    if (/^#[0-9a-fA-F]{6}$/.test(colorEl.value.trim())) pickEl.value = colorEl.value.trim();
  });
  colorEl.addEventListener('change', commitColor);
  // 取色器选中后写回文本框并立即提交
  pickEl.addEventListener('change', () => {
    colorEl.value = pickEl.value;
    commitColor();
  });
}

/**
 * 渲染左侧「项目」信息卡：城市 / 项目名 / 作者 / 版本四个内联输入框，change 即写回 project 并标脏（无保存按钮、无弹框）。
 * 注意：每次 store 变化都会重写 innerHTML，因此事件在每个输入框上重新绑定（bindField）。
 */
function renderProjectInfo(): void {
  const p = getState().project;
  const hudCity = document.getElementById('hud-city')!;
  const hudProject = document.getElementById('hud-project')!;
  const hudStats = document.getElementById('hud-stats')!;
  hudCity.textContent = p.key_city || '未命名';
  hudProject.textContent = p.name || '—';
  hudStats.textContent = `${p.stations.length} 站 · ${p.lines.length} 线`;

  const el = document.getElementById('project-info')!;
  el.innerHTML = `
    <div class="kv"><span>城市</span><b><input id="proj-city" type="text" value="${esc(p.key_city ?? '')}" placeholder="未命名" style="width:150px"></b></div>
    <div class="kv"><span>项目名</span><b><input id="proj-name" type="text" value="${esc(p.name ?? '')}" placeholder="项目名" style="width:150px"></b></div>
    <div class="kv"><span>作者</span><b><input id="proj-author" type="text" value="${esc(p.author ?? '')}" placeholder="作者" style="width:150px"></b></div>
    <div class="kv"><span>版本</span><b><input id="proj-version" type="text" value="${esc(p.version ?? '')}" placeholder="V1.0" style="width:150px"></b></div>
    ${p.id ? `<div class="kv"><span>ID</span><b class="mono">${esc(p.id)}</b></div>` : ''}
  `;
  // 为某个项目字段绑定内联编辑：change 时若值有变化则记快照 → 写字段 → markDirty（store emit 触发本页重绘）；回车等价失焦提交
  const bindField = (id: string, key: 'key_city' | 'name' | 'author' | 'version'): void => {
    const input = document.getElementById(id) as HTMLInputElement | null;
    if (!input) return;
    const commit = (): void => {
      const cur = getState().project;
      const v = input.value.trim();
      if ((cur[key] ?? '') === v) return; // 值未变：不产生撤销步
      commitUndo();
      cur[key] = v;
      markDirty();
    };
    input.addEventListener('change', commit);
    input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') input.blur();
    });
  };
  bindField('proj-city', 'key_city');
  bindField('proj-name', 'name');
  bindField('proj-author', 'author');
  bindField('proj-version', 'version');
}

/**
 * 渲染右侧「站点」列表：按站名排序，显示所属线路色点与线路名；现在模式隐藏「仅未来开通」的规划站。
 * 点击条目 → 选中该站并飞到其位置（见 map.flyToStation）。
 */
function renderStationList(): void {
  const p = getState().project;
  const futureMode = getState().futureMode;
  const count = document.getElementById('station-count')!;
  count.textContent = String(p.stations.length);
  const list = document.getElementById('station-list')!;
  const sel = getState().selection;
  list.innerHTML = '';
  const sorted = [...p.stations].sort((a, b) => a.name.localeCompare(b.name, 'zh'));
  for (const s of sorted) {
    const futureOnly = stationIsFutureOnly(s.name);
    // 现在模式隐藏「仅未来开通」的规划站
    if (!futureMode && futureOnly) continue;
    const lines = p.lines.filter((l) => l.station_ids.includes(s.name));
    const li = document.createElement('div');
    li.className = 'list-item' + (sel?.type === 'station' && sel.name === s.name ? ' active' : '');
    const futureTag = futureOnly ? ' · 未来' : '';
    li.innerHTML = `<span class="line-dot" style="background:${lines.length ? esc(lines[0].color) : '#98a6b8'}"></span>
      <span class="grow"><span class="name">${esc(s.name)}</span><span class="sub">${lines.length ? lines.map((l) => esc(l.name)).join('、') : '未接入线路'}${futureTag}</span></span>`;
    // 点击列表项：选中该站并定位地图
    li.onclick = () => {
      setSelection({ type: 'station', name: s.name });
      flyToStation(s.name);
    };
    list.appendChild(li);
  }
}

/**
 * 渲染右侧「线路」列表：显示色点、线路名、站数及未来属性标签（未来 / 含未来段 / 未来改线）。
 * 点击条目 → 选中该线路（右侧随即切到线路信息页）。
 */
function renderLineList(): void {
  const p = getState().project;
  const count = document.getElementById('line-count')!;
  count.textContent = String(p.lines.length);
  const list = document.getElementById('line-list')!;
  const sel = getState().selection;
  list.innerHTML = '';
  for (const l of p.lines) {
    const li = document.createElement('div');
    li.className = 'list-item' + (sel?.type === 'line' && sel.name === l.id ? ' active' : '');
    const future = l.is_future
      ? ' · 未来'
      : l.future_stops?.length
        ? ` · 含未来段${l.removed_stops?.length ? '·改线' : ''}`
        : l.removed_stops?.length
          ? ' · 未来改线'
          : '';
    li.innerHTML = `<span class="line-dot" style="background:${esc(l.color)}"></span>
      <span class="grow"><span class="name">${esc(l.name)}</span><span class="sub">${l.station_ids.length} 站${future}</span></span>`;
    li.onclick = () => setSelection({ type: 'line', name: l.id });
    list.appendChild(li);
  }
}

/**
 * 渲染右侧面板的「选区相关」部分：
 *   - 无选区：标题「线路与站点」，显示站点 / 线路两个列表，隐藏详情区与返回按钮；
 *   - 有选区：标题改为站点名 / 线路名，隐藏列表，详情区 #selection-panel 交给 renderStationInfo / renderLineInfo 重绘。
 */
function renderSelection(): void {
  const title = document.getElementById('right-title')!;
  const back = document.getElementById('right-back')!;
  const panel = document.getElementById('selection-panel')!;
  const secSt = document.getElementById('sec-stations')!;
  const secLn = document.getElementById('sec-lines')!;
  const sel = getState().selection;
  if (!sel) {
    title.textContent = '线路与站点';
    back.style.display = 'none';
    panel.style.display = 'none';
    secSt.style.display = '';
    secLn.style.display = '';
    return;
  }
  if (sel.type === 'station') {
    const s = getState().project.stations.find((x) => x.name === sel.name);
    title.textContent = s ? s.name : sel.name;
  } else {
    const l = getState().project.lines.find((x) => x.id === sel.name);
    title.textContent = l ? l.name : sel.name;
  }
  back.style.display = '';
  panel.style.display = '';
  secSt.style.display = 'none';
  secLn.style.display = 'none';

  if (sel.type === 'station') renderStationInfo(panel, sel.name);
  else renderLineInfo(panel, sel.name);
}

// ---------- 站点信息页（移植自 MetroDesktop） ----------

/**
 * 渲染站点详情（覆盖 #selection-panel 的 innerHTML），并在渲染后重新绑定全部控件。
 * 内容：基本信息卡（状态 / 线路标签 / 坐标）、站点信息（状态、别名、链接）、无障碍设施（盲道、电梯、
 *       厕所、母婴室、坡道、求助点、其他、来源、日期）、途经线路与方向、换乘关系。
 * 交互约定：
 *   - 所有下拉 / 文本域 / 输入框 change 即写回（upsertStation），无保存按钮；
 *   - 「重命名」展开内联编辑器 #inline-station-editor：change 或回车提交、Esc 取消，重名 / 空名显示行内错误；
 *   - 「删除」先 confirmNative 原生确认，确认后 removeStation 并清空选区。
 */
function renderStationInfo(detail: HTMLElement, name: string): void {
  const p = getState().project;
  const s = p.stations.find((x) => x.name === name);
  if (!s) return;
  const lines = p.lines.filter((l) => l.station_ids.includes(s.name));
  const isTransfer = lines.length >= 2;
  const status = s.status ?? '';
  const acc = s.accessibility ?? {};
  const tac = acc.tactilePaving ?? '';
  const elev = (acc.elevators ?? []).map((e) => `${e.scope ? e.scope + ': ' : ''}${e.where ?? ''}`).join('\n');
  const toiletsText = (acc.toilets ?? []).map((x) => `${x.kind ? x.kind + ': ' : ''}${x.where ?? ''}`).join('\n');
  const nursingText = (acc.nursing ?? []).map((x) => x.where ?? '').join('\n');
  const rampsText = (acc.ramps ?? []).map((x) => x.where ?? '').join('\n');
  const helpText = (acc.helpPoints ?? []).map((x) => x.where ?? '').join('\n');
  const extrasText = (acc.extras ?? []).map((x) => `${x.name ? x.name + ': ' : ''}${x.where ?? ''}`).join('\n');
  const otherNamesText = (s.otherNames ?? []).join(', ');
  const linkText = (s.link ?? []).join('\n');

  // ---------- 组装 HTML 片段（全部动态文本经 esc 转义） ----------
  const lineTags = lines.map((l) => `<span class="tag" style="color:#fff;background:${esc(l.color)}">${esc(l.name)}</span>`).join('');

  // 站点状态选项：空串 = 正常（写回时删除 status 字段）
  const statusOpts = [
    ['', '正常'],
    ['pending', '暂缓开通（过站不停）'],
    ['deferred', '暂缓开通'],
    ['closed', '临时停运'],
  ]
    .map(([v, t]) => `<option value="${v}" ${status === v ? 'selected' : ''}>${t}</option>`)
    .join('');

  // 每条途经线路一行：取「现在」方向的起终点（排除未来站）+ 未来 / 撤销标签
  const dirRows = lines
    .map((l) => {
      const futureSet = new Set(l.future_stops ?? []);
      const nowSeq = l.station_ids.filter((n) => !futureSet.has(n));
      const st0 = nowSeq[0] ?? '—';
      const stN = nowSeq[nowSeq.length - 1] ?? '—';
      const fut = !!l.is_future || !!(l.future_stops && l.future_stops.includes(name));
      const rem = !!(l.removed_stops && l.removed_stops.includes(name));
      const mark = fut
        ? ' <span class="tag warn" style="margin-left:4px">未来</span>'
        : rem
          ? ' <span class="tag danger" style="margin-left:4px">撤销</span>'
          : '';
      return `<div class="kv"><span>${esc(l.name)}${mark}</span><b>${esc(st0)} → ${esc(stN)}</b></div>`;
    })
    .join('');

  // 换乘关系：project.transfers 里以本站为到达站的条目
  const transfers = (p.transfers ?? []).filter((t) => t.station === name);
  const transferRows = transfers
    .map((t) => `<div class="kv"><span>${esc(t.from)} → ${esc(t.to)}</span><b>${esc(t.transfer_type ?? '站内换乘')}</b></div>`)
    .join('');

  const statusLabel: Record<string, string> = { pending: '暂缓开通', deferred: '暂缓开通', closed: '临时停运' };
  const statusTag = status ? `<span class="tag warn">${statusLabel[status] ?? status}</span>` : `<span class="tag good">正常运营</span>`;

  detail.innerHTML = `
    <div class="card">
      <div class="card-title">${esc(s.name)}</div>
      <div style="margin-top:2px">${statusTag}</div>
      ${lineTags ? `<div class="tagbox">${lineTags}</div>` : `<div class="muted small" style="margin-top:8px">未接入任何线路</div>`}
      <div class="grid">
        <div class="tile"><div class="label">城市</div><div class="value">${esc(s.city ?? p.key_city ?? '—')}</div></div>
        <div class="tile"><div class="label">途经线路</div><div class="value">${lines.length} 条</div></div>
        <div class="tile"><div class="label">经度</div><div class="value">${s.lon.toFixed(5)}</div></div>
        <div class="tile"><div class="label">纬度</div><div class="value">${s.lat.toFixed(5)}</div></div>
      </div>
    </div>

    <div class="card">
      <div class="card-title">站点信息</div>
      <div class="kv"><span>站点状态</span><b><select id="st-status">${statusOpts}</select></b></div>
      <div class="kv"><span>别名</span><b><input id="st-other-names" type="text" value="${esc(otherNamesText)}" placeholder="逗号分隔"></b></div>
      <div class="kv kv-top"><span>链接</span><b><textarea id="st-link" rows="2" placeholder="每行一条 URL">${esc(linkText)}</textarea></b></div>
    </div>

    <div class="card">
      <div class="card-title">无障碍设施</div>
      <div class="kv"><span>盲道</span><b><select id="st-tactile">
        <option value="" ${tac === '' ? 'selected' : ''}>未知</option>
        <option value="available" ${tac === 'available' ? 'selected' : ''}>有</option>
        <option value="partial" ${tac === 'partial' ? 'selected' : ''}>部分</option>
        <option value="unavailable" ${tac === 'unavailable' ? 'selected' : ''}>无</option>
      </select></b></div>
      <div class="kv kv-top"><span>电梯</span><b><textarea id="st-elev" rows="2" placeholder="每行一条，格式 scope: where">${esc(elev)}</textarea></b></div>
      <div class="kv kv-top"><span>厕所</span><b><textarea id="st-toilets" rows="2" placeholder="每行一条，格式 kind: where">${esc(toiletsText)}</textarea></b></div>
      <div class="kv kv-top"><span>母婴室</span><b><textarea id="st-nursing" rows="2" placeholder="每行一条，格式 where">${esc(nursingText)}</textarea></b></div>
      <div class="kv kv-top"><span>坡道</span><b><textarea id="st-ramps" rows="2" placeholder="每行一条，格式 where">${esc(rampsText)}</textarea></b></div>
      <div class="kv kv-top"><span>求助点</span><b><textarea id="st-help" rows="2" placeholder="每行一条，格式 where">${esc(helpText)}</textarea></b></div>
      <div class="kv kv-top"><span>其他设施</span><b><textarea id="st-extras" rows="2" placeholder="每行一条，格式 name: where">${esc(extrasText)}</textarea></b></div>
      <div class="kv"><span>来源</span><b><input id="st-src" type="text" value="${esc(acc.source ?? '')}"></b></div>
      <div class="kv"><span>更新日期</span><b><input id="st-updated" type="text" value="${esc(acc.updated ?? '')}"></b></div>
    </div>

    ${dirRows ? `<div class="card"><div class="card-title">途经线路与方向</div>${dirRows}</div>` : ''}
    ${transferRows ? `<div class="card"><div class="card-title">换乘</div>${transferRows}</div>` : ''}
    ${isTransfer ? `<div class="hint" style="padding-top:2px">拖动地图上各线的彩色圆点，可单独调整该站在此线上的位置（自动吸附到线路）。</div>` : ''}

    <div class="btn-row">
      <button class="btn sm" id="btn-rename-station">重命名</button>
      <button class="btn sm danger" id="btn-del-station">删除</button>
    </div>
    <div class="inline-editor hidden" id="inline-station-editor">
      <div class="inline-row">
        <label>新站名 <input id="inline-station-name" type="text" value="${esc(s.name)}" placeholder="输入后自动同步" style="width:180px;max-width:100%"></label>
      </div>
      <div class="inline-error hidden" id="inline-station-error"></div>
    </div>`;

  // ---------- 绑定：站点基础字段（change 即写回，无弹框） ----------
  document.getElementById('st-status')!.addEventListener('change', (e) => {
    const v = (e.target as HTMLSelectElement).value as StationStatus | '';
    const next = { ...s };
    if (v) next.status = v as StationStatus;
    else delete next.status; // 选回「正常」时移除 status 字段
    upsertStation(next);
  });
  /**
   * 合并写入无障碍设施：patch 与现有 accessibility 浅合并，并剔除空数组 / 空字符串字段；
   * 合并后整个 accessibility 为空则删除该字段，保持导出数据干净。
   */
  const setAcc = (patch: Accessibility): void => {
    const merged: Accessibility = { ...s.accessibility, ...patch };
    const clean: Accessibility = {};
    if (merged.toilets?.length) clean.toilets = merged.toilets;
    if (merged.nursing?.length) clean.nursing = merged.nursing;
    if (merged.elevators?.length) clean.elevators = merged.elevators;
    if (merged.ramps?.length) clean.ramps = merged.ramps;
    if (merged.helpPoints?.length) clean.helpPoints = merged.helpPoints;
    if (merged.extras?.length) clean.extras = merged.extras;
    if (merged.tactilePaving) clean.tactilePaving = merged.tactilePaving;
    if (merged.source) clean.source = merged.source;
    if (merged.updated) clean.updated = merged.updated;
    const next = { ...s };
    if (Object.keys(clean).length) next.accessibility = clean;
    else delete next.accessibility;
    upsertStation(next);
  };
  // 文本域 ↔ 结构化的互转约定：每行一项；带前缀的写「key: where」（key 为 scope / kind / name），
  // 不带冒号的整行都当作 where。下面 parseKV / parseWhere 分别对应两种写法。
  const parseKV = (txt: string, key: 'scope' | 'kind' | 'name'): AccessibilityItem[] =>
    txt
      .split('\n')
      .map((x) => x.trim())
      .filter(Boolean)
      .map((line) => {
        const i = line.indexOf(':');
        if (i > 0) return { [key]: line.slice(0, i).trim(), where: line.slice(i + 1).trim() };
        return { where: line };
      });
  const parseWhere = (txt: string): AccessibilityItem[] =>
    txt
      .split('\n')
      .map((x) => x.trim())
      .filter(Boolean)
      .map((where) => ({ where }));
  // 无障碍设施各字段：失焦（change）即解析并写回
  document.getElementById('st-tactile')!.addEventListener('change', (e) => {
    setAcc({ tactilePaving: (e.target as HTMLSelectElement).value });
  });
  document.getElementById('st-elev')!.addEventListener('change', (e) => {
    setAcc({ elevators: parseKV((e.target as HTMLTextAreaElement).value, 'scope') });
  });
  document.getElementById('st-toilets')!.addEventListener('change', (e) => {
    setAcc({ toilets: parseKV((e.target as HTMLTextAreaElement).value, 'kind') });
  });
  document.getElementById('st-nursing')!.addEventListener('change', (e) => {
    setAcc({ nursing: parseWhere((e.target as HTMLTextAreaElement).value) });
  });
  document.getElementById('st-ramps')!.addEventListener('change', (e) => {
    setAcc({ ramps: parseWhere((e.target as HTMLTextAreaElement).value) });
  });
  document.getElementById('st-help')!.addEventListener('change', (e) => {
    setAcc({ helpPoints: parseWhere((e.target as HTMLTextAreaElement).value) });
  });
  document.getElementById('st-extras')!.addEventListener('change', (e) => {
    setAcc({ extras: parseKV((e.target as HTMLTextAreaElement).value, 'name') });
  });
  document.getElementById('st-src')!.addEventListener('change', (e) => {
    setAcc({ source: (e.target as HTMLInputElement).value.trim() });
  });
  document.getElementById('st-updated')!.addEventListener('change', (e) => {
    setAcc({ updated: (e.target as HTMLInputElement).value.trim() });
  });
  // 别名：逗号（中英文）分隔；链接：每行一条
  document.getElementById('st-other-names')!.addEventListener('change', (e) => {
    const arr = (e.target as HTMLInputElement).value.split(/[,，]/).map((x) => x.trim()).filter(Boolean);
    const next = { ...s };
    if (arr.length) next.otherNames = arr;
    else delete next.otherNames;
    upsertStation(next);
  });
  document.getElementById('st-link')!.addEventListener('change', (e) => {
    const arr = (e.target as HTMLTextAreaElement).value.split('\n').map((x) => x.trim()).filter(Boolean);
    const next = { ...s };
    if (arr.length) next.link = arr;
    else delete next.link;
    upsertStation(next);
  });
  // ---------- 绑定：内联重命名表单与删除 ----------
  // 内联重命名：点「重命名」展开编辑行，输入后失焦 / 回车提交，Esc 还原并收起；
  // 校验：空名、与原名相同（直接收起）、与既有站重名（行内错误提示，不提交）。
  const stEditor = document.getElementById('inline-station-editor')!;
  const stInput = document.getElementById('inline-station-name') as HTMLInputElement;
  const stError = document.getElementById('inline-station-error')!;
  const openStEditor = (): void => {
    stEditor.classList.remove('hidden');
    stError.classList.add('hidden');
    stInput.value = s.name;
    stInput.focus();
    stInput.select();
  };
  const closeStEditor = (): void => {
    stEditor.classList.add('hidden');
    stError.classList.add('hidden');
  };
  /** 提交重命名：先校验，再 renameStationInStore 同步迁移全部引用，并把选区改指新站名。 */
  const submitSt = (): void => {
    const newName = stInput.value.trim();
    if (!newName) {
      stError.textContent = '站名不能为空';
      stError.classList.remove('hidden');
      return;
    }
    if (newName === s.name) {
      closeStEditor();
      return;
    }
    if (getState().project.stations.some((x) => x.name === newName)) {
      stError.textContent = '已存在同名站点';
      stError.classList.remove('hidden');
      return;
    }
    renameStationInStore(s.name, newName);
    setSelection({ type: 'station', name: newName });
    showToast(`已重命名为 ${newName}`);
  };
  document.getElementById('btn-rename-station')!.onclick = openStEditor;
  stInput.addEventListener('change', submitSt);
  stInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      stInput.blur();
    } else if (e.key === 'Escape') {
      e.preventDefault();
      stInput.value = s.name;
      closeStEditor();
    }
  });
  // 删除站点：必须先经原生确认框同意（Windows 弹框），确认后删除并清空选区
  document.getElementById('btn-del-station')!.onclick = async () => {
    if (await confirmNative(`删除站点 ${s.name}？`, '删除站点')) {
      removeStation(s.name);
      setSelection(null);
    }
  };
}

// ---------- 线路信息页（移植自 MetroDesktop） ----------

/**
 * 渲染线路详情（覆盖 #selection-panel），并在渲染后重新绑定全部控件。
 * 内容：概览卡（线路里程 / 开通年份 / 站数 / 方向、站点链可点）、线路属性表单（change 即 upsertLine）、
 *       区间表（每段可改线形与地上 / 地下类型）、快车停靠站勾选、交路列表，
 *       以及操作按钮：重命名 / 改色（展开内联表单，自动同步）、创建支线、贯通、拆开、删除。
 * 约定：
 *   - 所有属性输入都走 applyLine(patch) 整条写回（独占一个撤销步），不使用弹窗；
 *   - 「重命名 / 改色」展开 #inline-line-editor，输入 change 即提交，Esc 还原；
 *   - 删除、贯通等破坏性或结构性操作：删除用 confirmNative，贯通 / 拆开弹模态框选择对象。
 */
function renderLineInfo(detail: HTMLElement, lineId: string): void {
  const p = getState().project;
  const l = p.lines.find((x) => x.id === lineId);
  if (!l) return;
  const nowSeq = l.station_ids.filter((n) => !(l.future_stops ?? []).includes(n));
  const [start, end] = [nowSeq[0] ?? '—', nowSeq[nowSeq.length - 1] ?? '—'];
  const isLoop = l.station_ids.length > 2 && l.station_ids[0] === l.station_ids[l.station_ids.length - 1];

  // 属性标签
  const tags: string[] = [];
  // 仅统计「现在」的起终点：排除标记为未来站的站点
  if (l.is_future) tags.push('<span class="tag warn">未来开通</span>');
  if (l.is_future_removed) tags.push('<span class="tag danger">未来取消</span>');
  if (l.future_stops?.length) tags.push(`<span class="tag warn">含未来延伸 ${l.future_stops.length} 站</span>`);
  if (l.removed_stops?.length) tags.push(`<span class="tag danger">未来撤销 ${l.removed_stops.length} 站</span>`);
  if (l.is_fast) tags.push('<span class="tag warn">快车</span>');
  if ((l.express_stops ?? []).length) tags.push(`<span class="tag warn">大站快车 ${l.express_stops!.length} 站</span>`);
  if (l.direction_type) tags.push(`<span class="tag est">${esc(l.direction_type)}</span>`);

  // 区间列表（可编辑线形 / 建设方式）
  const segs = l.segments ?? [];
  const segRows = segs
    .map((sg, i) => {
      const curve = sg.curve ?? 'smooth';
      const type = sg.type ?? 'underground';
      return `<div class="kv">
        <span>${esc(sg.a)} → ${esc(sg.b)}</span>
        <b style="display:flex;gap:4px">
          <select data-seg="${i}" data-k="curve">
            <option value="straight" ${curve === 'straight' ? 'selected' : ''}>直线</option>
            <option value="smooth" ${curve === 'smooth' ? 'selected' : ''}>平滑</option>
            <option value="arc" ${curve === 'arc' ? 'selected' : ''}>圆弧</option>
          </select>
          <select data-seg="${i}" data-k="type">
            <option value="underground" ${type === 'underground' ? 'selected' : ''}>地下</option>
            <option value="surface" ${type === 'surface' ? 'selected' : ''}>地面</option>
            <option value="elevated" ${type === 'elevated' ? 'selected' : ''}>高架</option>
          </select>
        </b>
      </div>`;
    })
    .join('');

  // 快车停靠站勾选框：以 line.station_ids 为全集
  const express = l.express_stops ?? [];
  const expressChecks = l.station_ids
    .map((n) => `<label style="display:inline-flex;align-items:center;gap:3px;margin-right:10px;font-size:12px"><input type="checkbox" data-es="${esc(n)}" ${express.includes(n) ? 'checked' : ''}>${esc(n)}</label>`)
    .join('');

  const routings = l.routings ?? [];
  const routingRows = routings
    .map(
      (r, i) => `<div class="kv"><span>${esc(r.name)}</span><b><span class="mono" style="font-size:11px">${esc(r.stations[0] ?? '')}~${esc(r.stations[r.stations.length - 1] ?? '')}</span>
        <button class="btn sm danger" data-rm-route="${i}" style="margin-left:6px">删</button></b></div>`,
    )
    .join('');

  const futureSet = new Set(l.future_stops ?? []);
  const removedSet = new Set(l.removed_stops ?? []);
  const chainHtml = l.station_ids
    .map((n, i) => {
      const fut = futureSet.has(n);
      const rem = removedSet.has(n);
      const cls = fut ? ' class="fut" title="未来开通"' : rem ? ' class="rem" title="未来撤销"' : '';
      return (i === 0 ? '' : ' — ') + `<a data-st="${esc(n)}"${cls}>${esc(n)}</a>`;
    })
    .join('');

  detail.innerHTML = `
    <div class="card">
      <div class="card-title"><span class="swatch" style="background:${esc(l.color)}"></span>${esc(l.name)}</div>
      <div class="tagbox" style="margin-top:6px">${tags.length ? tags.join('') : '<span class="tag good">已开通</span>'}</div>
      <div class="grid">
        <div class="tile"><div class="label">线路里程</div><div class="value">${lineLengthKm(l, p).toFixed(1)} km</div></div>
        <div class="tile"><div class="label">开通年份</div><div class="value">${l.open_year ?? '—'}</div></div>
        <div class="tile"><div class="label">车站数</div><div class="value">${l.station_ids.length} 站</div></div>
        <div class="tile"><div class="label">方向</div><div class="value" style="font-size:14px">${esc(start)} → ${esc(end)}${isLoop ? '（环线）' : ''}</div></div>
      </div>
      <div class="card-title" style="margin-top:14px;font-size:13px;color:var(--muted)">站点链</div>
      <div class="station-chain">${chainHtml}</div>
    </div>

    <div class="card">
      <div class="card-title">线路属性</div>
      <div class="kv"><span>开通年份</span><b><input id="line-open-year" type="number" value="${l.open_year ?? ''}"></b></div>
      <div class="kv"><span>英文名</span><b><input id="line-english" type="text" value="${esc(l.english_name ?? '')}"></b></div>
      <div class="kv"><span>方向类型</span><b><input id="line-dir-type" type="text" value="${esc(l.direction_type ?? '')}" placeholder="主线 / 支线"></b></div>
      <div class="kv"><span>计价系统</span><b><input id="line-fare-system" type="text" value="${esc(l.fare_system ?? 'metro')}" placeholder="metro / suburban / tram / rail"></b></div>
      <div class="kv"><span>最高速度 km/h</span><b><input id="line-maxspeed" type="number" value="${l.maxspeed ?? ''}" placeholder="80"></b></div>
      <div class="kv"><span>编组</span><b><input id="line-formation" type="text" value="${esc((l.formation ?? []).join(', '))}" placeholder="6B / 6A, 6B"></b></div>
      <div class="kv"><span>功率 kW</span><b><input id="line-power" type="number" value="${l.power_kw ?? ''}"></b></div>
      <div class="kv"><span>制动</span><b><input id="line-brake" type="number" step="0.01" value="${l.brake ?? ''}"></b></div>
      <div class="kv"><span>属性</span><b style="display:flex;gap:10px;font-size:12px;flex-wrap:wrap">
        <label><input type="checkbox" id="line-future" ${l.is_future ? 'checked' : ''}> 未来线路</label>
        <label><input type="checkbox" id="line-fast" ${l.is_fast ? 'checked' : ''}> 快车</label>
        <label><input type="checkbox" id="line-special" ${l.special ? 'checked' : ''}> 特殊</label>
        <label><input type="checkbox" id="line-disabled" ${l.disabled ? 'checked' : ''}> 停用</label>
      </b></div>
      <div class="kv"><span>图片</span><b><input id="line-image" type="text" value="${esc(l.image ?? '')}" placeholder="图片 URL"></b></div>
      <div class="kv kv-top"><span>链接</span><b><textarea id="line-link" rows="2" placeholder="每行一条 URL">${esc((l.link ?? []).join('\n'))}</textarea></b></div>
      <div class="kv kv-top"><span>资源链接</span><b><textarea id="line-resources" rows="2" placeholder="每行一条 URL">${esc((l.resource_links ?? []).join('\n'))}</textarea></b></div>
      <div class="kv"><span>待开通站</span><b><input id="line-pending" type="text" value="${esc((l.pending ?? []).join(', '))}" placeholder="站名以逗号分隔"></b></div>
      <div class="kv"><span>拥挤度</span><b><button class="btn sm" id="btn-crowd-line">编辑拥挤度</button></b></div>
    </div>

    ${segRows ? `<div class="card"><div class="card-title">区间（线形 / 建设方式）</div>${segRows}</div>` : ''}
    ${l.station_ids.length ? `<div class="card"><div class="card-title">快车停靠站</div>${expressChecks || '<span class="muted small">无可停靠站</span>'}</div>` : ''}
    <div class="card">
      <div class="card-title">交路</div>
      ${routingRows || '<span class="muted small">无交路</span>'}
      <div class="btn-row" style="margin-top:8px"><button class="btn sm" id="btn-add-route">＋添加交路</button></div>
    </div>

    <div class="btn-row">
      <button class="btn sm" id="btn-rename-line">重命名</button>
      <button class="btn sm" id="btn-recolor-line">改色</button>
      <button class="btn sm" id="btn-branch-line">创建支线</button>
      <button class="btn sm" id="btn-merge-line">贯通</button>
      <button class="btn sm" id="btn-split-line">拆开</button>
      <button class="btn sm danger" id="btn-del-line">删除</button>
    </div>
    <div class="inline-editor hidden" id="inline-line-editor">
      <div class="inline-row">
        <label>线路名 <input id="inline-line-name" type="text" value="${esc(l.name)}" placeholder="输入后自动同步" style="width:140px"></label>
        <label>颜色
          <input id="inline-line-color-pick" type="color" value="${/^#[0-9a-fA-F]{6}$/.test(l.color) ? esc(l.color) : '#2f6fa8'}">
          <input id="inline-line-color" type="text" value="${esc(l.color)}" placeholder="#RRGGBB" style="width:90px">
        </label>
      </div>
      <div class="inline-error hidden" id="inline-line-error"></div>
    </div>`;

  // ---------- 绑定：线路属性表单（change 即整条写回 upsertLine，自动同步、无保存按钮） ----------
  const applyLine = (patch: Partial<typeof l>) => upsertLine({ ...l, ...patch });
  document.getElementById('line-open-year')!.addEventListener('change', (e) => {
    const v = (e.target as HTMLInputElement).value;
    applyLine({ open_year: v === '' ? null : Number(v) });
  });
  document.getElementById('line-dir-type')!.addEventListener('change', (e) => {
    applyLine({ direction_type: (e.target as HTMLInputElement).value });
  });
  document.getElementById('line-future')!.addEventListener('change', (e) => {
    applyLine({ is_future: (e.target as HTMLInputElement).checked });
  });
  document.getElementById('line-fast')!.addEventListener('change', (e) => {
    applyLine({ is_fast: (e.target as HTMLInputElement).checked });
  });
  // 两个文本切分器：逗号 / 顿号分隔（编组、待开通站）与换行分隔（链接、资源链接）
  const splitList = (v: string): string[] => v.split(/[,，]/).map((x) => x.trim()).filter(Boolean);
  const splitLines = (v: string): string[] => v.split('\n').map((x) => x.trim()).filter(Boolean);
  document.getElementById('line-english')!.addEventListener('change', (e) => {
    applyLine({ english_name: (e.target as HTMLInputElement).value.trim() });
  });
  document.getElementById('line-fare-system')!.addEventListener('change', (e) => {
    applyLine({ fare_system: (e.target as HTMLInputElement).value.trim() || 'metro' });
  });
  document.getElementById('line-maxspeed')!.addEventListener('change', (e) => {
    const v = (e.target as HTMLInputElement).value;
    applyLine({ maxspeed: v === '' ? undefined : Number(v) });
  });
  document.getElementById('line-formation')!.addEventListener('change', (e) => {
    const arr = splitList((e.target as HTMLInputElement).value);
    applyLine({ formation: arr.length ? arr : undefined });
  });
  document.getElementById('line-power')!.addEventListener('change', (e) => {
    const v = (e.target as HTMLInputElement).value;
    applyLine({ power_kw: v === '' ? null : Number(v) });
  });
  document.getElementById('line-brake')!.addEventListener('change', (e) => {
    const v = (e.target as HTMLInputElement).value;
    applyLine({ brake: v === '' ? null : Number(v) });
  });
  document.getElementById('line-special')!.addEventListener('change', (e) => {
    applyLine({ special: (e.target as HTMLInputElement).checked });
  });
  document.getElementById('line-disabled')!.addEventListener('change', (e) => {
    applyLine({ disabled: (e.target as HTMLInputElement).checked });
  });
  document.getElementById('line-image')!.addEventListener('change', (e) => {
    applyLine({ image: (e.target as HTMLInputElement).value.trim() || null });
  });
  document.getElementById('line-link')!.addEventListener('change', (e) => {
    applyLine({ link: splitLines((e.target as HTMLTextAreaElement).value) });
  });
  document.getElementById('line-resources')!.addEventListener('change', (e) => {
    applyLine({ resource_links: splitLines((e.target as HTMLTextAreaElement).value) });
  });
  document.getElementById('line-pending')!.addEventListener('change', (e) => {
    const arr = splitList((e.target as HTMLInputElement).value);
    applyLine({ pending: arr.length ? arr : undefined });
  });
  // 拥挤度：按线路的两个方向编辑时段（crowd_rules）
  document.getElementById('btn-crowd-line')!.onclick = () => crowdModal(l.id);
  // 区间表：每行的两个下拉分别改该段的线形 curve / 建设方式 type
  detail.querySelectorAll('select[data-seg]').forEach((el) => {
    el.addEventListener('change', () => {
      const i = Number((el as HTMLElement).dataset.seg);
      const k = (el as HTMLElement).dataset.k as 'curve' | 'type';
      const v = (el as HTMLSelectElement).value;
      const segs2 = (l.segments ?? []).map((sg, j) => (j === i ? { ...sg, [k]: v } : sg));
      // 切换线形时同步整线插值标记：全线平滑则启用，其余线形退回逐段曲线
      const wholeInterp = k === 'curve'
        ? (segs2.every((sg) => (sg.curve ?? 'smooth') === 'smooth') ? true : undefined)
        : l.whole_interp;
      upsertLine({ ...l, segments: segs2, whole_interp: wholeInterp });
    });
  });
  // 快车停靠站：勾选 / 取消勾选即增删 express_stops
  detail.querySelectorAll('input[data-es]').forEach((el) => {
    el.addEventListener('change', () => {
      const nm = (el as HTMLElement).dataset.es!;
      const set = new Set(l.express_stops ?? []);
      if ((el as HTMLInputElement).checked) set.add(nm);
      else set.delete(nm);
      applyLine({ express_stops: Array.from(set) });
    });
  });
  // 交路：逐行「删」按钮按行号移除对应交路
  detail.querySelectorAll('button[data-rm-route]').forEach((el) => {
    el.addEventListener('click', () => {
      const i = Number((el as HTMLElement).dataset.rmRoute);
      const routings2 = (l.routings ?? []).filter((_, j) => j !== i);
      applyLine({ routings: routings2 });
    });
  });
  // 站点链：点击站名跳转到该站详情（选中 + 地图定位）
  detail.querySelectorAll('.station-chain a[data-st]').forEach((a) => {
    a.addEventListener('click', () => {
      const nm = (a as HTMLElement).dataset.st!;
      setSelection({ type: 'station', name: nm });
      flyToStation(nm);
    });
  });
  // ---------- 内联表单：线路重命名 / 改色（输入后失焦即同步，Esc 还原） ----------
  // 说明：#inline-line-editor 默认隐藏，由「重命名」或「改色」按钮展开并把焦点移到对应输入框；
  //       提交时都用 getState() 取最新线路对象，避免闭包里的 l 已过期。
  const lnEditor = document.getElementById('inline-line-editor')!;
  const lnName = document.getElementById('inline-line-name') as HTMLInputElement;
  const lnColorPick = document.getElementById('inline-line-color-pick') as HTMLInputElement;
  const lnColor = document.getElementById('inline-line-color') as HTMLInputElement;
  const lnError = document.getElementById('inline-line-error')!;
  /** 展开内联表单并回填当前值；focus 决定聚焦名称还是颜色输入框。 */
  const openLnEditor = (focus: 'name' | 'color'): void => {
    const cur = getState().project.lines.find((x) => x.id === lineId) ?? l;
    lnEditor.classList.remove('hidden');
    lnError.classList.add('hidden');
    lnName.value = cur.name;
    lnColor.value = cur.color;
    if (/^#[0-9a-fA-F]{6}$/.test(cur.color)) lnColorPick.value = cur.color;
    (focus === 'name' ? lnName : lnColor).focus();
    (focus === 'name' ? lnName : lnColor).select();
  };
  const closeLnEditor = (): void => {
    lnEditor.classList.add('hidden');
    lnError.classList.add('hidden');
  };
  // 取色器与文本颜色框双向联动（文本合法时才同步取色器）
  lnColorPick.addEventListener('input', () => {
    lnColor.value = lnColorPick.value;
    lnError.classList.add('hidden');
  });
  lnColor.addEventListener('input', () => {
    if (/^#[0-9a-fA-F]{6}$/.test(lnColor.value.trim())) lnColorPick.value = lnColor.value.trim();
    lnError.classList.add('hidden');
  });
  /** 提交线路名：空名报错并还原；与现值不同才写回并 Toast。 */
  const submitName = (): void => {
    const cur = getState().project.lines.find((x) => x.id === lineId);
    if (!cur) return;
    const name = lnName.value.trim();
    if (!name) {
      lnError.textContent = '线路名不能为空';
      lnError.classList.remove('hidden');
      lnName.value = cur.name;
      return;
    }
    lnError.classList.add('hidden');
    if (name !== cur.name) {
      upsertLine({ ...cur, name });
      showToast(`已更新线路名 ${name}`);
    }
  };
  /** 提交线路颜色：非 #RRGGBB 报错并还原；与现值不同才写回并 Toast。 */
  const submitColor = (): void => {
    const cur = getState().project.lines.find((x) => x.id === lineId);
    if (!cur) return;
    const color = lnColor.value.trim();
    if (!/^#[0-9a-fA-F]{6}$/.test(color)) {
      lnError.textContent = '颜色格式应为 #RRGGBB';
      lnError.classList.remove('hidden');
      lnColor.value = cur.color;
      return;
    }
    lnError.classList.add('hidden');
    if (color !== cur.color) {
      upsertLine({ ...cur, color });
      showToast(`已更新线路颜色`);
    }
  };
  lnName.addEventListener('change', submitName);
  lnColor.addEventListener('change', submitColor);
  for (const input of [lnName, lnColor]) {
    input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        input.blur();
      } else if (e.key === 'Escape') {
        e.preventDefault();
        const cur = getState().project.lines.find((x) => x.id === lineId);
        if (cur) {
          lnName.value = cur.name;
          lnColor.value = cur.color;
        }
        closeLnEditor();
      }
    });
  }
  // 线路操作按钮：添加交路 / 重命名 / 改色 / 创建支线 / 贯通 / 拆开 / 删除
  document.getElementById('btn-add-route')!.onclick = () => addRouting(l.id);
  document.getElementById('btn-rename-line')!.onclick = () => openLnEditor('name');
  document.getElementById('btn-recolor-line')!.onclick = () => openLnEditor('color');
  // 创建支线：切到画线工具并给出操作提示，之后第一步点击该线中间站即进入支线草稿（见 map.handleLineClick）
  document.getElementById('btn-branch-line')!.onclick = () => {
    setTool('line');
    showToast(`点击 ${l.name} 的中间站，从该站分叉画支线（Enter 完成）`);
  };
  document.getElementById('btn-merge-line')!.onclick = () => mergeModal(l.id);
  document.getElementById('btn-split-line')!.onclick = () => splitModal(l.id);
  // 删除线路：原生确认框同意后才删除并清空选区
  document.getElementById('btn-del-line')!.onclick = async () => {
    if (await confirmNative(`删除线路 ${l.name}？`, '删除线路')) {
      removeLine(l.id);
      setSelection(null);
    }
  };
}

// ---------- 工具函数 ----------

/** 取线路绘图坐标序列：优先用缓存的 l.geometry，否则按站序取站主坐标（旧数据兜底）。 */
function lineCoords(l: Line, p: Project): [number, number][] {
  if (l.geometry && l.geometry.length >= 2) return l.geometry;
  const m = new Map(p.stations.map((s) => [s.name, s] as const));
  const out: [number, number][] = [];
  for (const n of l.station_ids) {
    const s = m.get(n);
    if (s) out.push([s.lon, s.lat]);
  }
  return out;
}

/** 线路里程（公里）：对绘图坐标逐点用 Haversine 公式累加（地球半径 6371km）。 */
function lineLengthKm(l: Line, p: Project): number {
  const g = lineCoords(l, p);
  let km = 0;
  for (let i = 1; i < g.length; i++) {
    const [lon1, lat1] = g[i - 1];
    const [lon2, lat2] = g[i];
    const dLat = ((lat2 - lat1) * Math.PI) / 180;
    const dLon = ((lon2 - lon1) * Math.PI) / 180;
    const a = Math.sin(dLat / 2) ** 2 + Math.cos((lat1 * Math.PI) / 180) * Math.cos((lat2 * Math.PI) / 180) * Math.sin(dLon / 2) ** 2;
    km += 2 * 6371 * Math.asin(Math.sqrt(a));
  }
  return km;
}

/** 渲染底部状态栏：左侧项目名 + 未保存标记；右侧站点 / 线路计数 + 当前模式。 */
function renderStatus(): void {
  const p = getState().project;
  const left = document.getElementById('status-left')!;
  const right = document.getElementById('status-right')!;
  left.textContent = `项目 ${p.key_city || '未命名'}${getState().dirty ? ' · 未保存' : ''}`;
  right.textContent = `${p.stations.length} 站 · ${p.lines.length} 线${getState().futureMode ? ' · 未来模式' : ''}`;
}

// ---------- 工具栏 ----------

/**
 * 绑定左侧工具栏按钮（按钮由 buildSkeleton 生成，只绑定一次）：
 *   - data-tool：切换编辑工具（选择 / 建站 / 画线）；
 *   - data-curve：切换新建区间的线形（直线 / 平滑 / 圆弧）；
 *   - #btn-finish-line：提交当前画线草稿（等价 Enter）；
 *   - data-tile：切换底图（写入 window.__tileStyle 后调用 map.setTileStyle 并刷新按钮高亮）。
 */
function wireToolbar(): void {
  document.querySelectorAll('.tool[data-tool]').forEach((el) => {
    el.addEventListener('click', () => {
      setTool((el as HTMLElement).dataset.tool as Tool);
    });
  });
  document.querySelectorAll('.tool[data-curve]').forEach((el) => {
    el.addEventListener('click', () => {
      setCurve((el as HTMLElement).dataset.curve as CurveMode);
    });
  });
  document.getElementById('btn-finish-line')!.addEventListener('click', () => {
    finishPendingLine();
  });
  document.querySelectorAll('.tool[data-tile]').forEach((el) => {
    el.addEventListener('click', () => {
      const key = (el as HTMLElement).dataset.tile as 'osm' | 'dark' | 'none';
      (window as any).__tileStyle = key;
      setTileStyle(key);
      renderToolbar();
    });
  });
}

// ---------- 搜索 ----------

/**
 * 绑定顶栏搜索框（#search-input + #search-btn）：点击「定位」或输入框回车触发 doSearch。
 * 流程：调 api.search(q, 当前地图中心, 8000m, 10) → 成功则写入 searchHits、在地图上标记（showSearchResults）
 *       并渲染下拉列表（renderSearchResults）；失败 / 无结果用 Toast 提示，不弹窗。
 */
function wireSearch(): void {
  const input = document.getElementById('search-input') as HTMLInputElement;
  const doSearch = async () => {
    const q = input.value.trim();
    if (!q) return;
    showToast('搜索中…');
    try {
      const center = map.getCenter(); // 以当前地图中心为 near，让结果按距离加权
      const res = await api.search(q, { lat: center.lat, lon: center.lng }, 8000, 10);
      searchHits = res.hits;
      if (res.hits.length === 0) {
        showToast('未找到匹配结果');
        return;
      }
      showSearchResults(res.hits);
      renderSearchResults();
    } catch (e) {
      showToast('搜索失败，' + (e as Error).message);
    }
  };
  document.getElementById('search-btn')!.addEventListener('click', doSearch);
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') doSearch();
  });
}

/**
 * 渲染搜索下拉结果（#search-results）：每项含序号、名称、类型/详情，以及「定位」和「建站」两个动作；
 * 点击整行等同「定位」，点击按钮时 stopPropagation 防止冒泡触发整行。结果为空则隐藏面板。
 */
function renderSearchResults(): void {
  const box = document.getElementById('search-results')!;
  if (searchHits.length === 0) {
    box.classList.add('hidden');
    return;
  }
  box.classList.remove('hidden');
  box.innerHTML = searchHits
    .map(
      (h, i) => `
      <div class="sr-item" data-i="${i}">
        <span class="sr-idx">${i + 1}</span>
        <span class="sr-name">${esc(h.name)}</span>
        <span class="sr-kind">${esc(h.kind)} · ${esc(h.detail)}</span>
        <span class="sr-actions">
          <button class="btn sm" data-act="fly">定位</button>
          <button class="btn sm primary" data-act="use">建站</button>
        </span>
      </div>`,
    )
    .join('');
  box.querySelectorAll('.sr-item').forEach((item) => {
    const i = Number((item as HTMLElement).dataset.i);
    item.querySelector('[data-act="fly"]')!.addEventListener('click', (e) => {
      e.stopPropagation();
      flyTo(searchHits[i].lat, searchHits[i].lon);
    });
    item.querySelector('[data-act="use"]')!.addEventListener('click', (e) => {
      e.stopPropagation();
      useSearchResult(searchHits[i]);
    });
    (item as HTMLElement).addEventListener('click', () => {
      flyTo(searchHits[i].lat, searchHits[i].lon);
    });
  });
}

// ---------- 顶栏：新建/打开/导入/保存/导出 ----------

/**
 * 绑定顶栏动作按钮（buildSkeleton 生成后只绑一次）：
 *   - 未来模式切换、票价体系编辑、路线导航测试、线网简图预览；
 *   - 新建（空项目，焦点落到左侧城市输入框）、打开（展开内联已保存项目列表）、导入（系统文件选择框）；
 *   - 保存：独立打开时把项目整体 POST 到后端并回填 id、清空历史；嵌入桌面版时交由宿主写入地图库；
 *     导出：后端转换为 MetroAndroid JSON 后下载。
 * 约定：保存 / 导出前要求已填城市名（否则聚焦左侧输入框并 Toast 提示）；所有反馈用 Toast，不弹确认框。
 */
function wireTopbar(): void {
  document.getElementById('btn-future')!.addEventListener('click', () => {
    const next = !getState().futureMode;
    setFutureMode(next);
    showToast(next ? '已切换到未来模式（显示规划 / 在建线路）' : '已切换到现在模式');
  });

  document.getElementById('btn-fare')!.addEventListener('click', () => fareModal());
  document.getElementById('btn-nav')!.addEventListener('click', () => navModal());
  document.getElementById('btn-schematic')!.addEventListener('click', () => {
    const ok = openSchematicPreview(getState().project, getState().futureMode);
    if (!ok) showToast('暂无可用线路生成简图');
  });

  // 新建：以空项目整体替换（同时清空选区、画线草稿、撤销栈），焦点落到左侧城市输入框
  document.getElementById('btn-new')!.addEventListener('click', () => {
    const p = emptyProject('');
    setProject(p);
    const cityInput = document.getElementById('proj-city') as HTMLInputElement | null;
    cityInput?.focus();
    showToast('已新建项目，在左侧项目填写城市名称即可自动同步');
  });

  document.getElementById('btn-open')!.addEventListener('click', () => openProjectModal());

  document.getElementById('btn-import')!.addEventListener('click', () => triggerImportFile());

  document.getElementById('btn-save')!.addEventListener('click', async () => {
    // 嵌入桌面版时由宿主写入其地图库（与「应用回浏览」一致），不写编辑器独立的 projects 目录
    if (window.parent !== window) {
      saveToHost();
      return;
    }
    const p = getState().project;
    if (!p.key_city) {
      (document.getElementById('proj-city') as HTMLInputElement | null)?.focus();
      showToast('请先在左侧项目填写城市名称（会自动同步）');
      return;
    }
    showToast('保存中…');
    try {
      // 保存时按最新插值曲线更新轨道 polyline，再深拷贝提交，避免后端序列化期间本地继续编辑互相影响
      refreshLineGeometries(p);
      const res = await api.saveProject(JSON.parse(JSON.stringify(p)));
      p.id = res.id;
      // 保存成功：回填 id 并整体 setProject（清脏标记、重置撤销/重做栈），再刷新已保存项目列表
      setProject(p);
      refreshProjects();
      showToast('已保存');
    } catch (e) {
      showToast('保存失败，' + (e as Error).message);
    }
  });

  document.getElementById('btn-export')!.addEventListener('click', async () => {
    const p = getState().project;
    if (!p.key_city) {
      (document.getElementById('proj-city') as HTMLInputElement | null)?.focus();
      showToast('请先在左侧项目填写城市名称（会自动同步）');
      return;
    }
    try {
      // 导出前同样按插值曲线刷新轨道 polyline，再交给后端转成 MetroAndroid 结构下载
      refreshLineGeometries(p);
      const exported = await api.export(JSON.parse(JSON.stringify(p)));
      downloadJson(exported, `${p.key_city}地铁.json`);
      showToast('已导出 JSON');
    } catch (e) {
      showToast('导出失败，' + (e as Error).message);
    }
  });
}

/** 拉取已保存项目列表并写入 projects 缓存；失败时置空（不影响本地编辑）。 */
async function refreshProjects(): Promise<void> {
  try {
    const res = await api.listProjects();
    projects = res.projects.map((p) => ({ id: p.id, name: p.name, key_city: p.key_city }));
  } catch {
    projects = [];
  }
}

/** 「打开」按钮：展开 / 收起左侧「项目」下方的已保存项目内联列表（不弹模态框），展开时重绘列表。 */
function openProjectModal(): void {
  const box = document.getElementById('project-list-box')!;
  if (!box.classList.contains('hidden')) {
    box.classList.add('hidden');
    return;
  }
  box.classList.remove('hidden');
  renderProjectList();
}

/**
 * 渲染已保存项目列表（#project-list-box）：每行显示项目名 +「打开」「删」。
 *   打开：GET 项目 → setProject 替换当前项目 → 收起列表 → fitProject 适配视野 → Toast；
 *   删：先 confirmNative 原生确认，确认后调 DELETE 并刷新缓存与列表。
 */
function renderProjectList(): void {
  const box = document.getElementById('project-list-box')!;
  box.innerHTML = `
    <div class="inline-row"><b>已保存项目</b></div>
    ${projects.length === 0 ? '<div class="muted small">暂无已保存项目</div>' : ''}
    ${projects
      .map(
        (p) => `
      <div class="inline-row" data-id="${esc(p.id)}" style="justify-content:space-between;border-top:1px solid var(--line);padding-top:6px">
        <span class="grow" style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap" title="${esc(p.name)}">${esc(p.name)}</span>
        <button class="btn sm" data-act="open">打开</button>
        <button class="btn sm danger" data-act="del">删</button>
      </div>`,
      )
      .join('')}`;
  box.querySelectorAll('[data-id]').forEach((item) => {
    const id = (item as HTMLElement).dataset.id!;
    item.querySelector('[data-act="open"]')!.addEventListener('click', async () => {
      try {
        const p = await api.getProject(id);
        setProject(p);
        box.classList.add('hidden');
        fitProject();
        showToast('已打开项目');
      } catch (err) {
        showToast('打开失败，' + (err as Error).message);
      }
    });
    item.querySelector('[data-act="del"]')!.addEventListener('click', async () => {
      if (!(await confirmNative(`删除项目 ${projects.find((x) => x.id === id)?.name ?? id}？`, '删除项目'))) return;
      try {
        await api.deleteProject(id);
        await refreshProjects();
        renderProjectList();
      } catch (err) {
        showToast('删除失败，' + (err as Error).message);
      }
    });
  });
}

/** 点击「导入」直接弹出系统文件选择框，解析 MetroAndroid / MetroEditor 格式 JSON。 */
function triggerImportFile(): void {
  const input = document.createElement('input');
  input.type = 'file';
  input.accept = '.json,application/json';
  input.style.display = 'none';
  input.onchange = () => {
    const f = input.files?.[0];
    if (f) doImportFile(f);
    input.remove();
  };
  document.body.appendChild(input);
  input.click();
}

/**
 * 读取用户选中的 JSON 文件并导入：FileReader 读文本 → JSON.parse → importMetro 规范化 →
 * setProject + fitProject；解析 / 结构错误用 Toast 报出（不会破坏当前项目）。
 */
function doImportFile(file: File): void {
  showToast('解析中…');
  const reader = new FileReader();
  reader.onload = () => {
    try {
      const raw = JSON.parse(String(reader.result));
      const project = importMetro(raw);
      setProject(project);
      fitProject();
      showToast(`已导入 ${project.stations.length} 站 / ${project.lines.length} 线`);
    } catch (err) {
      showToast('导入失败，' + (err as Error).message);
    }
  };
  reader.onerror = () => showToast('读取文件失败');
  reader.readAsText(file);
}

// ---------- 编辑操作（模态框类：交路 / 贯通 / 拆开 / 票价 / 拥挤度 / 导航） ----------

/** 添加交路（区间车）：从主线站点序列中选择起终点区间（按站序下标取闭区间，反向选择会自动交换下标）。 */
function addRouting(lineId: string): void {
  const p = getState().project;
  const l = p.lines.find((x) => x.id === lineId);
  if (!l || l.station_ids.length < 2) return;
  const opts = l.station_ids.map((n) => `<option value="${esc(n)}">${esc(n)}</option>`).join('');
  openModal('添加交路', `
    <div class="row" style="gap:8px;flex-wrap:wrap">
      <label>名称 <input id="rt-name" type="text" value="${esc(l.name)}区间" style="width:120px"></label>
      <label>起 <select id="rt-from">${opts}</select></label>
      <label>止 <select id="rt-to">${opts}</select></label>
      <button class="btn primary" id="rt-ok">确定</button>
    </div>`);
  const to = document.getElementById('rt-to') as HTMLSelectElement;
  to.selectedIndex = Math.max(0, l.station_ids.length - 1);
  document.getElementById('rt-ok')!.onclick = () => {
    const name = (document.getElementById('rt-name') as HTMLInputElement).value.trim() || `${l.name}区间`;
    const a = (document.getElementById('rt-from') as HTMLSelectElement).value;
    const b = (document.getElementById('rt-to') as HTMLSelectElement).value;
    const ia = l.station_ids.indexOf(a);
    const ib = l.station_ids.indexOf(b);
    if (ia < 0 || ib < 0 || ia === ib) {
      showToast('请选择不同的起止站');
      return;
    }
    const lo = Math.min(ia, ib); // 起终点按站序归一化，反向选择也得到同一闭区间
    const hi = Math.max(ia, ib);
    const stations = l.station_ids.slice(lo, hi + 1);
    upsertLine({ ...l, routings: [...(l.routings ?? []), { name, stations }] });
    closeModal();
    showToast('已添加交路');
  };
}

/**
 * 贯通：把另一条与本线共享端点的线并入本线。
 * 候选 = 首站或末站与本线首 / 末站相同的其他线路；点击「并入」后 mergeLines 生成合并后的线路，
 * 覆盖写回本线、删除被并入的线路，选区保持在本线 id 上（合并结果站序 / 区间台账由 lineOps 保证）。
 */
function mergeModal(lineId: string): void {
  const p = getState().project;
  const l = p.lines.find((x) => x.id === lineId);
  if (!l) return;
  const ends = new Set([l.station_ids[0], l.station_ids[l.station_ids.length - 1]]);
  const candidates = p.lines.filter((o) => {
    if (o.id === l.id) return false;
    const os = o.station_ids[0];
    const oe = o.station_ids[o.station_ids.length - 1];
    return ends.has(os) || ends.has(oe);
  });
  if (!candidates.length) {
    showToast('没有可与本线贯通的线路（需共享端点站）');
    return;
  }
  const rows = candidates
    .map((o) => `<div class="sr-item" data-id="${esc(o.id)}"><span class="line-dot" style="background:${esc(o.color)}"></span><span class="sr-name">${esc(o.name)}</span><span class="sr-actions"><button class="btn sm primary" data-act="merge">并入</button></span></div>`)
    .join('');
  openModal(`贯通 ${esc(l.name)}`, `<div class="modal-list">${rows}</div>`);
  document.querySelectorAll('#modal-body .sr-item').forEach((item) => {
    const id = (item as HTMLElement).dataset.id!;
    item.querySelector('[data-act="merge"]')!.addEventListener('click', (e) => {
      e.stopPropagation();
      const other = p.lines.find((x) => x.id === id);
      if (!other) return;
      const merged = mergeLines(l, other);
      if (!merged) {
        showToast('无法贯通');
        return;
      }
      upsertLine(merged);
      removeLine(other.id);
      closeModal();
      setSelection({ type: 'line', name: l.id });
      showToast(`已并入 ${other.name}`);
    });
  });
}

/**
 * 拆开：在中间站把本线拆成两条。
 * 可选站点为去掉首末站后的中间站；splitLineAt(line, 站名, nextLineId()) 生成 [前段, 后段]，
 * 两段都 upsertLine 落库，选区切到前段线路。
 */
function splitModal(lineId: string): void {
  const p = getState().project;
  const l = p.lines.find((x) => x.id === lineId);
  if (!l) return;
  const mids = l.station_ids.slice(1, -1);
  if (!mids.length) {
    showToast('本线没有中间站，无法拆开');
    return;
  }
  const opts = mids.map((n) => `<option value="${esc(n)}">${esc(n)}</option>`).join('');
  openModal(`拆开 ${esc(l.name)}`, `
    <div class="row" style="gap:8px">
      <label>在 <select id="sp-station">${opts}</select> 拆开</label>
      <button class="btn primary" id="sp-ok">确定</button>
    </div>`);
  document.getElementById('sp-ok')!.onclick = () => {
    const st = (document.getElementById('sp-station') as HTMLSelectElement).value;
    if (splitIndex(l, st) < 0) {
      showToast('请选择中间站');
      return;
    }
    const pair = splitLineAt(l, st, nextLineId());
    if (!pair) return;
    const [first, second] = pair;
    upsertLine(first);
    upsertLine(second);
    closeModal();
    setSelection({ type: 'line', name: first.id });
    showToast(`已在 ${st} 拆开为 ${first.name} 与 ${second.name}`);
  };
}

/** 票价体系缺省值（project.fare 缺失时用它初始化编辑表单，也是 normalizeFare 的兜底模板）。 */
function defaultFare(): Fare {
  return {
    currency: 'CNY',
    pricingType: 'distance',
    default_fare: 2,
    segments: [],
    linearExtension: { threshold: 96, baseFare: 12, ratePerKm: 0.1 },
    transferDiscount: { enabled: false, discount_amount: 0, time_limit_minutes: 0 },
    specialLines: [],
    fare_cap: 0,
    systems: [{ id: 'metro', name: '地铁', mode: 'ladder', combine: true, note: '' }],
    mergeAcrossSystems: false,
  };
}

/** 补齐缺失字段，保证编辑界面字段齐全。 */
function normalizeFare(f: Fare | undefined): Fare {
  const d = defaultFare();
  if (!f) return d;
  return {
    currency: f.currency ?? d.currency,
    pricingType: f.pricingType ?? d.pricingType,
    default_fare: f.default_fare ?? d.default_fare,
    segments: f.segments ?? [],
    linearExtension: f.linearExtension ?? d.linearExtension,
    transferDiscount: f.transferDiscount ?? d.transferDiscount,
    specialLines: f.specialLines ?? [],
    fare_cap: f.fare_cap ?? 0,
    systems: f.systems ?? d.systems,
    mergeAcrossSystems: f.mergeAcrossSystems ?? false,
  };
}

/** 票制体系计价方式的中文名（ladder=里程阶梯 / perKm=每公里 / flat=一票制）。 */
function modeName(m: string): string {
  return m === 'ladder' ? '里程阶梯' : m === 'perKm' ? '每公里' : m === 'flat' ? '一票制' : m;
}

// ---------- 票价体系编辑 ----------

/**
 * 票价体系编辑（完整：分段阶梯、线性延伸、换乘优惠、特殊线路、封顶、多票制）。
 *
 * 交互模型（与其它编辑弹窗一致）：表单不做逐字段写回，而是
 *   1. 打开时 collect 未定义，先用 normalizeFare 补齐字段并渲染全部行（阶梯段 / 特殊线路 / 票制体系都是可增删的行）；
 *   2. 增删行（加一段、删某行、加特殊线路、加体系）时：先 collect() 读回当前表单 → 改数组 → 暂存 p.fare → 重新打开本弹窗重绘；
 *   3. 只有点「保存」才 collect() 正式写回 p.fare 并 markDirty（一次编辑一步撤销）。
 * 注意：未点保存直接关闭弹窗时，增删行可能已写入 p.fare（沿用原实现行为）。
 */
function fareModal(): void {
  const p = getState().project;
  const fare = normalizeFare(p.fare);

  const segRows = fare.segments
    .map(
      (s, i) => `<div class="row" style="gap:4px;margin-bottom:4px;align-items:center">
        <input data-fs="s" data-i="${i}" type="number" value="${s.rangeStart}" style="width:60px" title="起 km">
        <span class="muted">–</span>
        <input data-fs="e" data-i="${i}" type="number" value="${s.rangeEnd}" style="width:60px" title="止 km">
        <span class="muted">→</span>
        <input data-fs="f" data-i="${i}" type="number" value="${s.fare}" style="width:60px" title="票价 元">
        <button class="btn sm danger" data-fs="rm" data-i="${i}">删</button>
      </div>`,
    )
    .join('');

  const slRows = fare.specialLines!
    .map((x, i) => {
      const lineOpts = p.lines.map((l) => `<option value="${esc(l.id)}" ${l.id === x.line ? 'selected' : ''}>${esc(l.name)}</option>`).join('');
      const opts = !p.lines.some((l) => l.id === x.line) && x.line
        ? `<option value="${esc(x.line)}" selected>${esc(x.line)}</option>${lineOpts}`
        : lineOpts;
      return `<div class="row" style="gap:4px;margin-bottom:4px;align-items:center;flex-wrap:wrap">
        <select data-sl="line" data-i="${i}" style="max-width:130px">${opts}</select>
        <label style="font-size:12px"><input data-sl="all" data-i="${i}" type="checkbox" ${x.all ? 'checked' : ''}> 全线</label>
        <input data-sl="fare" data-i="${i}" type="number" value="${x.fare}" style="width:60px" title="票价 元">
        <input data-sl="from" data-i="${i}" type="text" value="${esc(x.segment?.from ?? '')}" placeholder="起站" style="width:76px" title="区间起站（全线则留空）">
        <input data-sl="to" data-i="${i}" type="text" value="${esc(x.segment?.to ?? '')}" placeholder="止站" style="width:76px" title="区间止站">
        <button class="btn sm danger" data-sl="rm" data-i="${i}">删</button>
      </div>`;
    })
    .join('');

  const sysRows = fare.systems!
    .map((sy, i) => {
      const modeSel = ['ladder', 'perKm', 'flat']
        .map((m) => `<option value="${m}" ${m === sy.mode ? 'selected' : ''}>${modeName(m)}</option>`)
        .join('');
      return `<div style="border:1px solid var(--line);border-radius:8px;padding:8px;margin-bottom:8px">
        <div class="row" style="gap:4px;align-items:center;flex-wrap:wrap">
          <input data-sy="id" data-i="${i}" type="text" value="${esc(sy.id)}" placeholder="id" style="width:66px" title="体系 id">
          <input data-sy="name" data-i="${i}" type="text" value="${esc(sy.name)}" placeholder="名称" style="width:78px">
          <select data-sy="mode" data-i="${i}">${modeSel}</select>
          <label style="font-size:12px"><input data-sy="combine" data-i="${i}" type="checkbox" ${sy.combine ? 'checked' : ''}> 合并计费</label>
          <button class="btn sm danger" data-sy="rm" data-i="${i}">删</button>
        </div>
        <div class="row" style="gap:6px;margin-top:4px;flex-wrap:wrap">
          <label style="font-size:12px">起价 <input data-sy="baseFare" data-i="${i}" type="number" step="0.01" value="${sy.baseFare ?? ''}" style="width:56px"></label>
          <label style="font-size:12px">元/km <input data-sy="ratePerKm" data-i="${i}" type="number" step="0.01" value="${sy.ratePerKm ?? ''}" style="width:56px"></label>
          <label style="font-size:12px">最低 <input data-sy="minFare" data-i="${i}" type="number" step="0.01" value="${sy.minFare ?? ''}" style="width:56px"></label>
          <label style="font-size:12px">取整 <input data-sy="roundTo" data-i="${i}" type="number" step="0.01" value="${sy.roundTo ?? ''}" style="width:56px"></label>
        </div>
        <input data-sy="note" data-i="${i}" type="text" value="${esc(sy.note ?? '')}" placeholder="备注" style="width:100%;margin-top:4px">
      </div>`;
    })
    .join('');

  openModal('票价体系', `
    <div style="padding-right:4px">
      <div class="row" style="gap:8px;margin-bottom:4px;flex-wrap:wrap">
        <label>起步价 <input id="fare-default" type="number" step="0.01" value="${fare.default_fare}" style="width:70px"></label>
        <label>计价方式
          <select id="fare-type">
            <option value="distance" ${fare.pricingType === 'distance' ? 'selected' : ''}>按里程</option>
            <option value="flat" ${fare.pricingType === 'flat' ? 'selected' : ''}>一票制</option>
            <option value="station" ${fare.pricingType === 'station' ? 'selected' : ''}>按站</option>
          </select>
        </label>
        <label>封顶价 <input id="fare-cap" type="number" step="0.01" value="${fare.fare_cap ?? 0}" style="width:70px" title="0=不封顶"></label>
      </div>

      <div class="sec-label" style="margin-top:4px">里程阶梯（km → 元）</div>
      ${segRows || '<div class="muted" style="font-size:12px">暂无分段</div>'}
      <button class="btn sm" id="fare-add-seg" style="margin-top:4px">＋加一段</button>

      <div class="sec-label">线性延伸（阶梯之外）</div>
      <div class="row" style="gap:8px;flex-wrap:wrap">
        <label style="font-size:12px">阈值 km <input id="fare-le-thr" type="number" value="${fare.linearExtension!.threshold}" style="width:64px"></label>
        <label style="font-size:12px">基准价 <input id="fare-le-base" type="number" step="0.01" value="${fare.linearExtension!.baseFare}" style="width:64px"></label>
        <label style="font-size:12px">元/km <input id="fare-le-rate" type="number" step="0.01" value="${fare.linearExtension!.ratePerKm}" style="width:64px"></label>
      </div>

      <div class="sec-label">换乘优惠</div>
      <div class="row" style="gap:8px;flex-wrap:wrap;align-items:center">
        <label style="font-size:12px"><input id="fare-td-on" type="checkbox" ${fare.transferDiscount!.enabled ? 'checked' : ''}> 启用</label>
        <label style="font-size:12px">优惠额 <input id="fare-td-amt" type="number" step="0.01" value="${fare.transferDiscount!.discount_amount}" style="width:64px"></label>
        <label style="font-size:12px">限时分钟 <input id="fare-td-min" type="number" value="${fare.transferDiscount!.time_limit_minutes}" style="width:64px"></label>
      </div>

      <div class="sec-label">特殊线路票价（机场线等一口价/区间价）</div>
      ${slRows || '<div class="muted" style="font-size:12px">暂无</div>'}
      <button class="btn sm" id="fare-add-sl" style="margin-top:4px">＋加特殊线路</button>

      <div class="sec-label">票制体系（地铁 / 市郊铁路 / 有轨电车 / 国铁…）</div>
      ${sysRows || '<div class="muted" style="font-size:12px">暂无</div>'}
      <button class="btn sm" id="fare-add-sys" style="margin-top:4px">＋加体系</button>

      <div class="row" style="gap:8px;align-items:center;margin-top:8px">
        <label style="font-size:12px"><input id="fare-merge" type="checkbox" ${fare.mergeAcrossSystems ? 'checked' : ''}> 跨体系合并计费</label>
      </div>
    </div>
    <div class="btn-row" style="padding:8px 0 0">
      <button class="btn sm primary" id="fare-save">保存</button>
    </div>`);

  /** 从当前 DOM 读回完整票价对象：按行收集阶梯分段、特殊线路、票制体系（空数值按 0 / NaN 跳过）。 */
  const collect = (): Fare => {
    const segs: FareSegment[] = [];
    document.querySelectorAll('[data-fs="s"]').forEach((el) => {
      const i = Number((el as HTMLElement).dataset.i);
      const s = Number((el as HTMLInputElement).value);
      const e = Number((document.querySelector(`[data-fs="e"][data-i="${i}"]`) as HTMLInputElement).value);
      const f = Number((document.querySelector(`[data-fs="f"][data-i="${i}"]`) as HTMLInputElement).value);
      segs.push({ rangeStart: s, rangeEnd: e, fare: f });
    });
    const specialLines: SpecialLineFare[] = [];
    document.querySelectorAll('[data-sl="line"]').forEach((el) => {
      const i = Number((el as HTMLElement).dataset.i);
      const line = (el as HTMLSelectElement).value;
      const all = (document.querySelector(`[data-sl="all"][data-i="${i}"]`) as HTMLInputElement).checked;
      const fv = Number((document.querySelector(`[data-sl="fare"][data-i="${i}"]`) as HTMLInputElement).value);
      const from = (document.querySelector(`[data-sl="from"][data-i="${i}"]`) as HTMLInputElement).value.trim();
      const to = (document.querySelector(`[data-sl="to"][data-i="${i}"]`) as HTMLInputElement).value.trim();
      specialLines.push({ line, all, fare: fv, segment: all ? undefined : { from, to } });
    });
    const systems: FareSystem[] = [];
    document.querySelectorAll('[data-sy="id"]').forEach((el) => {
      const i = Number((el as HTMLElement).dataset.i);
      const g = (key: string) =>
        document.querySelector(`[data-sy="${key}"][data-i="${i}"]`) as HTMLInputElement | HTMLSelectElement | null;
      const sys: FareSystem = {
        id: (g('id') as HTMLInputElement).value.trim(),
        name: (g('name') as HTMLInputElement).value.trim(),
        mode: (g('mode') as HTMLSelectElement).value,
        combine: (g('combine') as HTMLInputElement).checked,
      };
      const n = (key: string) => Number((g(key) as HTMLInputElement).value);
      if (!Number.isNaN(n('baseFare'))) sys.baseFare = n('baseFare');
      if (!Number.isNaN(n('ratePerKm'))) sys.ratePerKm = n('ratePerKm');
      if (!Number.isNaN(n('minFare'))) sys.minFare = n('minFare');
      if (!Number.isNaN(n('roundTo'))) sys.roundTo = n('roundTo');
      const note = (g('note') as HTMLInputElement).value.trim();
      if (note) sys.note = note;
      systems.push(sys);
    });
    return {
      currency: 'CNY',
      pricingType: (document.getElementById('fare-type') as HTMLSelectElement).value,
      default_fare: Number((document.getElementById('fare-default') as HTMLInputElement).value) || 0,
      segments: segs,
      linearExtension: {
        threshold: Number((document.getElementById('fare-le-thr') as HTMLInputElement).value) || 0,
        baseFare: Number((document.getElementById('fare-le-base') as HTMLInputElement).value) || 0,
        ratePerKm: Number((document.getElementById('fare-le-rate') as HTMLInputElement).value) || 0,
      },
      transferDiscount: {
        enabled: (document.getElementById('fare-td-on') as HTMLInputElement).checked,
        discount_amount: Number((document.getElementById('fare-td-amt') as HTMLInputElement).value) || 0,
        time_limit_minutes: Number((document.getElementById('fare-td-min') as HTMLInputElement).value) || 0,
      },
      specialLines,
      fare_cap: Number((document.getElementById('fare-cap') as HTMLInputElement).value) || 0,
      systems,
      mergeAcrossSystems: (document.getElementById('fare-merge') as HTMLInputElement).checked,
    };
  };

  // ---------- 行的增删：先 collect 当前表单 → 改数组 → 暂存到 p.fare 并整窗重绘 ----------
  // 说明：重绘后回到表单顶部，且此时尚未 markDirty，点「保存」才正式落库。
  document.getElementById('fare-add-seg')!.onclick = () => {
    const cur = collect();
    const last = cur.segments[cur.segments.length - 1];
    cur.segments.push({ rangeStart: last ? last.rangeEnd : 0, rangeEnd: last ? last.rangeEnd + 6 : 6, fare: last ? last.fare + 1 : 2 });
    p.fare = cur;
    fareModal();
  };
  document.querySelectorAll('[data-fs="rm"]').forEach((el) => {
    el.addEventListener('click', () => {
      const i = Number((el as HTMLElement).dataset.i);
      const cur = collect();
      cur.segments = cur.segments.filter((_, j) => j !== i);
      p.fare = cur;
      fareModal();
    });
  });
  document.getElementById('fare-add-sl')!.onclick = () => {
    const cur = collect();
    cur.specialLines!.push({ line: p.lines[0]?.id ?? '', all: true, fare: 0 });
    p.fare = cur;
    fareModal();
  };
  document.querySelectorAll('[data-sl="rm"]').forEach((el) => {
    el.addEventListener('click', () => {
      const i = Number((el as HTMLElement).dataset.i);
      const cur = collect();
      cur.specialLines = cur.specialLines!.filter((_, j) => j !== i);
      p.fare = cur;
      fareModal();
    });
  });
  document.getElementById('fare-add-sys')!.onclick = () => {
    const cur = collect();
    cur.systems!.push({ id: `sys${cur.systems!.length + 1}`, name: '新体系', mode: 'ladder', combine: false, note: '' });
    p.fare = cur;
    fareModal();
  };
  document.querySelectorAll('[data-sy="rm"]').forEach((el) => {
    el.addEventListener('click', () => {
      const i = Number((el as HTMLElement).dataset.i);
      const cur = collect();
      cur.systems = cur.systems!.filter((_, j) => j !== i);
      p.fare = cur;
      fareModal();
    });
  });
  // 保存：collect 回写 project.fare → 标脏 → 关闭弹窗 → Toast
  document.getElementById('fare-save')!.onclick = () => {
    p.fare = collect();
    markDirty();
    closeModal();
    showToast('票价已保存');
  };
}

// ---------- 拥挤度编辑（按线路方向，对齐 crowd_rules） ----------
// 数据约定：每条线路两个方向各对应一条 CrowdRule，id 固定为 `${lineId}_0`（正向）/ `${lineId}_1`（反向）；
// 每条规则内含若干时段 CrowdPeriod{ from, to, factor, days? }，days 缺省表示每日。
// 交互：弹窗内按方向分两栏，可加 / 删时段、选「每日 / 工作日 / 周末 / 自定义（手填逗号分隔星期）」与倍率；
//       任何增删都会先把当前表单 collect 成规则数组 → 写回 project.crowd_rules → 整窗重绘；「保存」只是 collect + 标脏 + 关闭。

const DAY_WORK = ['mon', 'tue', 'wed', 'thu', 'fri'];
const DAY_WEEKEND = ['sat', 'sun'];

/** 把 days 数组归类为下拉选项值：无 days=每日，周一~五=工作日，周六日=周末，其余=自定义。 */
function daysKind(days?: string[]): 'all' | 'work' | 'weekend' | 'custom' {
  if (!days?.length) return 'all';
  const s = [...days].sort().join(',');
  if (s === [...DAY_WORK].sort().join(',')) return 'work';
  if (s === [...DAY_WEEKEND].sort().join(',')) return 'weekend';
  return 'custom';
}

/**
 * 拥挤度编辑弹窗（按线路两个方向编辑时段规则）。
 * 规则 id 约定见上方段注释；只保留 periods 非空的方向规则，写回时按 id 替换 / 追加，
 * 不触碰其它线路的规则（saveRules）；「保存」只负责 collect + markDirty + 关闭。
 */
function crowdModal(lineId: string): void {
  const p = getState().project;
  const l = p.lines.find((x) => x.id === lineId);
  if (!l) return;
  // 两个方向的规则 id 与展示名（正向：首站→末站；反向：末站→首站）
  const dirIds = [`${l.id}_0`, `${l.id}_1`];
  const first = l.station_ids[0] ?? '';
  const last = l.station_ids[l.station_ids.length - 1] ?? '';
  const dirLabels = [`正向 ${first} → ${last}`, `反向 ${last} → ${first}`];
  /** 取某方向已有的规则；没有则返回一个待创建的空白规则。 */
  const getRule = (dirId: string): CrowdRule =>
    (p.crowd_rules ?? []).find((r) => r.id === dirId) ?? { id: dirId, periods: [] };

  const dayOpts = (kind: string): string =>
    [
      ['all', '每日'],
      ['work', '工作日'],
      ['weekend', '周末'],
      ['custom', '自定义'],
    ]
      .map(([v, t]) => `<option value="${v}" ${v === kind ? 'selected' : ''}>${t}</option>`)
      .join('');

  /** 渲染某方向的时段行：起止时间 + 拥挤倍率 + 星期范围（自定义时右侧文本框可编辑，其余禁用）。 */
  const periodRows = (dirId: string): string => {
    const rule = getRule(dirId);
    if (!rule.periods.length) return '<div class="muted small">暂无拥挤时段</div>';
    return rule.periods
      .map((per, i) => {
        const kind = daysKind(per.days);
        return `<div class="row" style="gap:6px;margin-bottom:6px;align-items:center;flex-wrap:wrap" data-crowd-row data-dir="${esc(dirId)}" data-i="${i}">
          <input data-cf="from" type="text" value="${esc(per.from)}" placeholder="07:30" style="width:64px">
          <span class="muted">–</span>
          <input data-cf="to" type="text" value="${esc(per.to)}" placeholder="09:00" style="width:64px">
          <input data-cf="factor" type="number" step="0.1" min="1" value="${per.factor}" style="width:56px" title="拥挤倍率">
          <select data-cf="days" style="width:86px">${dayOpts(kind)}</select>
          <input data-cf="daysCustom" type="text" value="${esc(kind === 'custom' ? (per.days ?? []).join(',') : '')}" placeholder="${kind === 'custom' ? 'mon,tue' : ''}" style="width:92px" ${kind === 'custom' ? '' : 'disabled'}>
          <button class="btn sm danger" data-cf="rm">删</button>
        </div>`;
      })
      .join('');
  };

  openModal(`拥挤度 · ${l.name}`, `
    ${dirIds
      .map(
        (dirId, k) => `
      <div class="sec-label" style="margin-top:8px">方向 ${k} · ${esc(dirLabels[k])}</div>
      <div data-crowd-box="${esc(dirId)}">${periodRows(dirId)}</div>
      <button class="btn sm" data-crowd-add="${esc(dirId)}" style="margin-bottom:8px">＋添加时段</button>`,
      )
      .join('')}
    <div class="btn-row" style="padding:6px 0 0"><button class="btn sm primary" id="crowd-save">保存</button></div>
  `);

  /**
   * 从弹窗 DOM 收集规则：按行的 data-dir 分组，星期下拉换算成 days 字段
   * （工作日 / 周末取常量数组，自定义按逗号拆分为小写星期缩写，每日则不写 days）。
   * 只输出 periods 非空的方向规则。
   */
  const collect = (): CrowdRule[] => {
    const byDir = new Map<string, CrowdPeriod[]>();
    document.querySelectorAll('[data-crowd-row]').forEach((row) => {
      const el = row as HTMLElement;
      const dir = el.dataset.dir!;
      const g = (f: string) => el.querySelector(`[data-cf="${f}"]`) as HTMLInputElement | HTMLSelectElement;
      const from = (g('from') as HTMLInputElement).value.trim();
      const to = (g('to') as HTMLInputElement).value.trim();
      const factor = Number((g('factor') as HTMLInputElement).value) || 1;
      const kind = (g('days') as HTMLSelectElement).value;
      const item: CrowdPeriod = { from, to, factor };
      if (kind === 'work') item.days = [...DAY_WORK];
      else if (kind === 'weekend') item.days = [...DAY_WEEKEND];
      else if (kind === 'custom') {
        const d = (g('daysCustom') as HTMLInputElement).value
          .split(/[,，]/)
          .map((x) => x.trim().toLowerCase())
          .filter(Boolean);
        if (d.length) item.days = d;
      }
      if (!byDir.has(dir)) byDir.set(dir, []);
      byDir.get(dir)!.push(item);
    });
    const out: CrowdRule[] = [];
    for (const dirId of dirIds) {
      const periods = byDir.get(dirId) ?? [];
      if (periods.length) out.push({ id: dirId, periods });
    }
    return out;
  };
  /** 只替换本线两个方向的规则，保留 project.crowd_rules 中其它线路的规则。 */
  const saveRules = (lineRules: CrowdRule[]): void => {
    const others = (p.crowd_rules ?? []).filter((r) => !dirIds.includes(r.id));
    p.crowd_rules = [...others, ...lineRules];
  };

  // ---------- 事件绑定：保存 / 切换星期类型 / 加时段 / 删时段 ----------
  document.getElementById('crowd-save')!.onclick = () => {
    saveRules(collect());
    markDirty();
    closeModal();
    showToast('拥挤度已保存');
  };
  // 星期下拉改为「自定义」时启用右侧文本框，改回其它类型则清空并禁用
  document.querySelectorAll('[data-crowd-row]').forEach((row) => {
    const sel = row.querySelector('[data-cf="days"]') as HTMLSelectElement;
    const custom = row.querySelector('[data-cf="daysCustom"]') as HTMLInputElement;
    sel.addEventListener('change', () => {
      custom.disabled = sel.value !== 'custom';
      if (sel.value !== 'custom') custom.value = '';
    });
  });
  // 加时段：先 collect 现有行，再给该方向追加一个默认时段（07:30–09:00、倍率 1.5、工作日），写回后整窗重绘
  document.querySelectorAll('[data-crowd-add]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const dir = (btn as HTMLElement).dataset.crowdAdd!;
      const rules = collect();
      let rule = rules.find((r) => r.id === dir);
      if (!rule) {
        rule = { id: dir, periods: [] };
        rules.push(rule);
      }
      rule.periods.push({ from: '07:30', to: '09:00', factor: 1.5, days: [...DAY_WORK] });
      saveRules(rules);
      crowdModal(lineId);
    });
  });
  // 删时段：按行号移除后写回（saveRules 会丢弃 periods 为空的方向规则），整窗重绘
  document.querySelectorAll('[data-crowd-row] [data-cf="rm"]').forEach((btn) => {
    btn.addEventListener('click', (ev) => {
      ev.stopPropagation();
      const row = (btn as HTMLElement).closest('[data-crowd-row]') as HTMLElement;
      const dir = row.dataset.dir!;
      const idx = Number(row.dataset.i);
      const rules = collect();
      const rule = rules.find((r) => r.id === dir);
      if (rule) rule.periods = rule.periods.filter((_, i) => i !== idx);
      saveRules(rules.filter((r) => r.periods.length));
      crowdModal(lineId);
    });
  });
}

// ---------- 路线导航测试（仅分段路线，不绘制地图） ----------
// 只在弹窗内展示分段结果，不在地图上画线；以下四个模块级变量用于记住上次的查询条件（重开弹窗时恢复）。

let navFrom = ''; // 起点站名
let navTo = ''; // 终点站名
let navWeight: PlanWeight = 'fast'; // 规划策略：fast / few（最少换乘）/ short（最短距离）/ cheap（最低票价）
let navVirtualMode: VirtualMode = 'auto'; // 虚拟换乘处理：auto / walk / bus

/**
 * 路线导航测试弹窗：起终点用 datalist 联想站名，可交换起终点、切换策略与虚拟换乘模式。
 * 任一控件变化或点「规划」/ 回车都会重新执行 go()：把输入写回模块变量，再重绘 #nav-result（renderNavResult）。
 * 起终点为空或不在当前站点集中时自动回退为站点列表的首 / 末站。
 */
function navModal(): void {
  const p = getState().project;
  const names = Array.from(new Set(p.stations.map((s) => s.name))).sort((a, b) => a.localeCompare(b, 'zh'));
  if (!names.length) {
    showToast('请先导入或新建站点');
    return;
  }
  if (!navFrom || !names.includes(navFrom)) navFrom = names[0];
  if (!navTo || !names.includes(navTo)) navTo = names[names.length - 1];
  const options = names.map((n) => `<option value="${esc(n)}"></option>`).join('');

  openModal('路线导航测试', `
    <div class="row" style="gap:8px;flex-wrap:wrap;align-items:center;margin-bottom:8px">
      <label>起点 <input id="nav-from" list="nav-stations" value="${esc(navFrom)}" placeholder="站名" style="width:130px"></label>
      <button class="btn sm" id="nav-swap" title="交换起终点">⇄</button>
      <label>终点 <input id="nav-to" list="nav-stations" value="${esc(navTo)}" placeholder="站名" style="width:130px"></label>
      <label>策略
        <select id="nav-weight">
          <option value="fast" ${navWeight === 'fast' ? 'selected' : ''}>最快</option>
          <option value="few" ${navWeight === 'few' ? 'selected' : ''}>最少换乘</option>
          <option value="short" ${navWeight === 'short' ? 'selected' : ''}>最短距离</option>
          <option value="cheap" ${navWeight === 'cheap' ? 'selected' : ''}>最低票价</option>
        </select>
      </label>
      <label>虚拟换乘
        <select id="nav-vmode">
          <option value="auto" ${navVirtualMode === 'auto' ? 'selected' : ''}>自动（最快）</option>
          <option value="walk" ${navVirtualMode === 'walk' ? 'selected' : ''}>仅步行</option>
          <option value="bus" ${navVirtualMode === 'bus' ? 'selected' : ''}>优先公交</option>
        </select>
      </label>
      <button class="btn sm primary" id="nav-go">规划</button>
    </div>
    <datalist id="nav-stations">${options}</datalist>
    <div id="nav-result">${renderNavResult()}</div>
    <div class="hint" style="padding:6px 0 0">导航测试仅在下方显示分段路线，不在地图上绘制。</div>
  `);
  const go = (): void => {
    const fromEl = document.getElementById('nav-from') as HTMLInputElement;
    const toEl = document.getElementById('nav-to') as HTMLInputElement;
    const wEl = document.getElementById('nav-weight') as HTMLSelectElement;
    const vmEl = document.getElementById('nav-vmode') as HTMLSelectElement;
    navFrom = fromEl.value.trim();
    navTo = toEl.value.trim();
    navWeight = wEl.value as PlanWeight;
    navVirtualMode = vmEl.value as VirtualMode;
    const el = document.getElementById('nav-result');
    if (el) el.innerHTML = renderNavResult();
  };
  document.getElementById('nav-go')!.addEventListener('click', go);
  document.getElementById('nav-weight')!.addEventListener('change', go);
  document.getElementById('nav-vmode')!.addEventListener('change', go);
  document.getElementById('nav-from')!.addEventListener('keydown', (e) => {
    if ((e as KeyboardEvent).key === 'Enter') go();
  });
  document.getElementById('nav-to')!.addEventListener('keydown', (e) => {
    if ((e as KeyboardEvent).key === 'Enter') go();
  });
  document.getElementById('nav-swap')!.addEventListener('click', () => {
    const fromEl = document.getElementById('nav-from') as HTMLInputElement;
    const toEl = document.getElementById('nav-to') as HTMLInputElement;
    const t = fromEl.value;
    fromEl.value = toEl.value;
    toEl.value = t;
    go();
  });
}

/**
 * 生成导航结果 HTML：校验起终点（空 / 相同 / 不存在均有明确提示），
 * 调 shared/planner.planRoute（带当前策略、是否未来模式、虚拟换乘模式），
 * 无可行路线时给出原因说明，成功则交给 renderRouteHtml 渲染分段卡片。
 */
function renderNavResult(): string {
  const p = getState().project;
  const future = getState().futureMode;
  if (!navFrom || !navTo) return '<div class="muted small">请输入起点与终点站名</div>';
  if (navFrom === navTo) return '<div class="muted small">起点与终点相同</div>';
  const names = new Set(p.stations.map((s) => s.name));
  if (!names.has(navFrom)) return `<div class="muted small">未找到站点 ${esc(navFrom)}</div>`;
  if (!names.has(navTo)) return `<div class="muted small">未找到站点 ${esc(navTo)}</div>`;
  const route = planRoute(p, navFrom, navTo, { weight: navWeight, future, virtualMode: navVirtualMode });
  if (!route) return '<div class="muted small">未找到可行路线（站点可能未接入线路或不可达）</div>';
  return renderRouteHtml(route);
}

/**
 * 渲染一条规划路线的卡片：顶部汇总（总耗时 / 里程 / 换乘次数 / 票价）+ 票价明细，
 * 下方逐段卡片（线路色条、上车站→下车站、站数或距离 / 时间 / 方向；虚拟换乘显示「出站步行 / 公交接驳」），
 * 相邻两段同为实体乘车时在段间提示换乘站与换乘线路。
 */
function renderRouteHtml(route: PlanRoute): string {
  const overview = `
    <div class="grid" style="margin-top:0">
      <div class="tile"><div class="label">总耗时</div><div class="value">${route.minutes} 分钟</div></div>
      <div class="tile"><div class="label">里程</div><div class="value">${route.distanceKm.toFixed(1)} km</div></div>
      <div class="tile"><div class="label">换乘</div><div class="value">${route.transfers} 次</div></div>
      <div class="tile"><div class="label">票价</div><div class="value">¥${route.fare}</div></div>
    </div>`;
  const segs = route.segments
    .map((seg, i) => {
      const next = route.segments[i + 1];
      const chain = seg.stations.map((n) => esc(n)).join(' — ');
      return `
        <div class="card" style="padding:12px;margin-bottom:8px">
          <div class="row" style="gap:8px;align-items:center;flex-wrap:wrap">
            <span class="line-dot" style="background:${esc(seg.color)}"></span>
            <b>${esc(seg.lineName)}</b>
            <span class="muted small">${esc(seg.from)} → ${esc(seg.to)}</span>
          </div>
          <div style="height:4px;border-radius:2px;background:${esc(seg.color)};margin:8px 0"></div>
          <div class="small muted">${seg.isVirtual ? '' : seg.distanceKm.toFixed(1) + ' km · '}${seg.minutes} 分钟 · ${seg.isVirtual
            ? (seg.mode === 'bus' ? '公交接驳' + (seg.busLines?.length ? '（' + esc(seg.busLines.join(' / ')) + '）' : '') : '出站步行')
            : (seg.stations.length - 1) + ' 站'}${seg.direction ? ' · ' + esc(seg.direction) : ''}</div>
          <div class="station-chain">${chain}</div>
        </div>
        ${
          next && !seg.isVirtual && !next.isVirtual
            ? `<div class="small" style="color:#c98200;margin:0 0 8px 2px">在 ${esc(seg.to)} 换乘，${esc(seg.lineName)} → ${esc(next.lineName)}</div>`
            : ''
        }`;
    })
    .join('');
  const fareDetailHtml = route.fareDetails?.length
    ? `<div class="small muted" style="margin-top:6px">票价明细：${route.fareDetails
        .map(
          (d) =>
            `${esc(d.lineName)}${d.isSpecial && d.systemName ? '（' + esc(d.systemName) + '）' : ''} ${d.distanceKm.toFixed(1)}km ¥${d.total}`,
        )
        .join(' · ')}</div>`
    : '';
  return `${overview}${fareDetailHtml}<div class="sec-label" style="margin-top:12px">分段路线</div>${segs || '<div class="muted small">无需乘坐地铁</div>'}`;
}

// ---------- 模态框 / 提示 / 状态栏 ----------

/** 绑定模态框关闭：右上角 × 按钮，以及点击遮罩层空白处（target 为 #modal 本身时）关闭。 */
function wireModal(): void {
  document.getElementById('modal-close')!.addEventListener('click', closeModal);
  document.getElementById('modal')!.addEventListener('click', (e) => {
    if (e.target === document.getElementById('modal')) closeModal();
  });
}

/**
 * 页面退出（刷新 / 关闭标签）前：有未保存修改时让浏览器弹出「离开此页？」确认，用户可取消后先保存。
 *  Electron 桌面壳下由主进程在窗口 close 事件中统一弹原生确认框，避免重复提示。
 * 约定：通过只读属性 window.__metroIsDirty 暴露脏标记，桌面壳主进程可通过 executeJavaScript 读取。
 */
function wireBeforeUnload(): void {
  Object.defineProperty(window, '__metroIsDirty', {
    configurable: true,
    get: () => getState().dirty,
  });
  // Electron 下由主进程统一拦截窗口关闭并弹原生确认，这里不再注册 beforeunload
  if (navigator.userAgent.includes('Electron')) return;
  window.addEventListener('beforeunload', (e: BeforeUnloadEvent) => {
    if (!getState().dirty) return;
    e.preventDefault();
    e.returnValue = '';
  });
}

/** 右侧面板「←」返回按钮：清空选区，回到站点 / 线路列表。 */
function wireBack(): void {
  document.getElementById('right-back')!.addEventListener('click', () => setSelection(null));
}

/** 打开模态框：填充标题与 body HTML 并去掉 hidden（内容由调用方负责绑定事件）。 */
function openModal(title: string, bodyHtml: string): void {
  document.getElementById('modal-title')!.textContent = title;
  document.getElementById('modal-body')!.innerHTML = bodyHtml;
  document.getElementById('modal')!.classList.remove('hidden');
}

/** 关闭模态框（仅加 hidden，不清空 body；下次 openModal 会整体覆盖）。 */
function closeModal(): void {
  document.getElementById('modal')!.classList.add('hidden');
}

/** 绑定底部状态栏的坐标显示：跟随地图鼠标移动实时更新鼠标处经纬度。 */
function wireStatusBar(): void {
  map.on('mousemove', (e: LeafletMouseEvent) => {
    const coord = document.getElementById('status-coord')!;
    coord.textContent = `经纬度 ${e.latlng.lat.toFixed(5)}, ${e.latlng.lng.toFixed(5)}`;
  });
}

/** 把任意对象按 2 空格缩进序列化为 JSON 并触发浏览器下载（导出 MetroAndroid JSON 用）。 */
function downloadJson(data: unknown, filename: string): void {
  const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  a.click();
  URL.revokeObjectURL(url);
}

/** HTML 转义：所有插入 innerHTML 的动态文本（站名、线路名、城市、URL 等）都必须先过这里。 */
function esc(s: string): string {
  return s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c] as string));
}
