// UI：布局、工具栏、面板、搜索、导入导出、状态栏、站点/线路信息页。

import type { LeafletMouseEvent } from 'leaflet';

import { api } from './api';
import { map, finishPendingLine, fitProject, flyTo, flyToStation, setTileStyle, showSearchResults, useSearchResult } from './map';
import {
  commitUndo,
  getState,
  markDirty,
  nextLineId,
  removeLine,
  removeStation,
  renameStation as renameStationInStore,
  setCurve,
  setFutureMode,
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
import { planRoute, type PlanRoute, type PlanWeight } from '../shared/planner';
import { openSchematicPreview } from './schematicView';
import { importMetro } from '../shared/metro';

let searchHits: SearchHit[] = [];
let projects: { id: string; name: string; key_city: string }[] = [];

// ---------- 内联图标 ----------

const IC = {
  tram: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect width="16" height="16" x="4" y="3" rx="2"/><path d="M4 11h16"/><path d="M12 3v8"/><path d="m8 19-2 3"/><path d="m18 22-2-3"/><path d="M8 15h.01"/><path d="M16 15h.01"/></svg>`,
  pin: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M20 10c0 6-8 12-8 12S4 16 4 10a8 8 0 0 1 16 0Z"/><circle cx="12" cy="10" r="3"/></svg>`,
  file: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><path d="M14 2v6h6"/></svg>`,
  chart: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 3v18h18"/><path d="M18 17V9"/><path d="M13 17V5"/><path d="M8 17v-3"/></svg>`,
  route: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="6" cy="19" r="3"/><circle cx="18" cy="5" r="3"/><path d="M12 19h4.5a3.5 3.5 0 0 0 0-7h-9a3.5 3.5 0 0 1 0-7H12"/></svg>`,
  edit: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 20h9"/><path d="M16.5 3.5a2.12 2.12 0 0 1 3 3L7 19l-4 1 1-4Z"/></svg>`,
};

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
          <button class="tool" data-tool="line" title="依次点击站点 / 空白建站，Shift+点击加转弯点，回车完成">画线</button>
        </div>
        <button class="btn primary sm block" id="btn-finish-line" style="margin-top:8px" disabled>完成当前线路（Enter）</button>
        <div class="hint" id="tool-hint"></div>

        <div class="sec-label">线形</div>
        <div class="seg-ctl grow">
          <button class="tool" data-curve="straight" title="折线直连">直线</button>
          <button class="tool" data-curve="smooth" title="B 样条平滑，转弯点作控制柄">平滑</button>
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

export function initUI(): void {
  wireToolbar();
  wireSearch();
  wireTopbar();
  wireModal();
  wireStatusBar();
  wireBack();
  wireBeforeUnload();
  refreshProjects();
  renderAll();
  subscribe(() => renderAll());
}

// ---------- 渲染 ----------

function renderAll(): void {
  renderToolbar();
  renderProjectInfo();
  renderStationList();
  renderLineList();
  renderSelection();
  renderStatus();
}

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
      hint.textContent = `延长线路：${pl.station_ids.length} 站，继续点击站点，Shift+点击加转弯点，回车完成`;
    } else if (pl.branchFrom) {
      hint.textContent = `创建支线：${pl.station_ids.length} 站，继续点击站点，Shift+点击加转弯点，回车完成`;
    } else {
      hint.textContent = `绘制中：${pl.station_ids.length} 站，Shift+点击加转弯点，回车或点「完成」结束`;
    }
  } else if (tool === 'select') {
    hint.textContent = getState().selection?.type === 'line'
      ? '点击线路曲线加关键点；拖动关键点调半径；选中关键点后 Delete 删除；Ctrl+Z/Y 撤销重做'
      : '拖动站点移动；点击线路选中；Delete 删除选中；Ctrl+Z/Y 撤销重做';
  } else if (tool === 'station') {
    hint.textContent = '点击地图空白处新建站点（名称自动识别，可稍后编辑）';
  } else {
    hint.textContent = '点击站点/空白建站；点终点站延长线路；点选中线路中间站建支线；Shift+点击加转弯点；回车完成';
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
}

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
  const bindField = (id: string, key: 'key_city' | 'name' | 'author' | 'version'): void => {
    const input = document.getElementById(id) as HTMLInputElement | null;
    if (!input) return;
    const commit = (): void => {
      const cur = getState().project;
      const v = input.value.trim();
      if ((cur[key] ?? '') === v) return;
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
    li.onclick = () => {
      setSelection({ type: 'station', name: s.name });
      flyToStation(s.name);
    };
    list.appendChild(li);
  }
}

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

  const lineTags = lines.map((l) => `<span class="tag" style="color:#fff;background:${esc(l.color)}">${esc(l.name)}</span>`).join('');

  const statusOpts = [
    ['', '正常'],
    ['pending', '暂缓开通（过站不停）'],
    ['deferred', '暂缓开通'],
    ['closed', '临时停运'],
  ]
    .map(([v, t]) => `<option value="${v}" ${status === v ? 'selected' : ''}>${t}</option>`)
    .join('');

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
      <div class="kv kv-top"><span>电梯</span><b><textarea id="st-elev" rows="2" placeholder="每行一条：scope: where">${esc(elev)}</textarea></b></div>
      <div class="kv kv-top"><span>厕所</span><b><textarea id="st-toilets" rows="2" placeholder="每行一条：kind: where">${esc(toiletsText)}</textarea></b></div>
      <div class="kv kv-top"><span>母婴室</span><b><textarea id="st-nursing" rows="2" placeholder="每行一条：where">${esc(nursingText)}</textarea></b></div>
      <div class="kv kv-top"><span>坡道</span><b><textarea id="st-ramps" rows="2" placeholder="每行一条：where">${esc(rampsText)}</textarea></b></div>
      <div class="kv kv-top"><span>求助点</span><b><textarea id="st-help" rows="2" placeholder="每行一条：where">${esc(helpText)}</textarea></b></div>
      <div class="kv kv-top"><span>其他设施</span><b><textarea id="st-extras" rows="2" placeholder="每行一条：name: where">${esc(extrasText)}</textarea></b></div>
      <div class="kv"><span>来源</span><b><input id="st-src" type="text" value="${esc(acc.source ?? '')}"></b></div>
      <div class="kv"><span>更新日期</span><b><input id="st-updated" type="text" value="${esc(acc.updated ?? '')}"></b></div>
    </div>

    ${dirRows ? `<div class="card"><div class="card-title">途经线路与方向</div>${dirRows}</div>` : ''}
    ${transferRows ? `<div class="card"><div class="card-title">换乘</div>${transferRows}</div>` : ''}
    ${isTransfer ? `<div class="hint" style="padding-top:2px">拖动地图上各线的彩色圆点，可单独调整该站在此线上的位置（自动吸附到线路）。</div>` : ''}

    <div class="btn-row">
      <button class="btn sm" id="btn-rename-station">重命名</button>
      <button class="btn sm danger" id="btn-del-station">删除</button>
    </div>`;

  document.getElementById('st-status')!.addEventListener('change', (e) => {
    const v = (e.target as HTMLSelectElement).value as StationStatus | '';
    const next = { ...s };
    if (v) next.status = v as StationStatus;
    else delete next.status;
    upsertStation(next);
  });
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
  document.getElementById('btn-rename-station')!.onclick = () => renameStation(s.name);
  document.getElementById('btn-del-station')!.onclick = () => {
    if (window.confirm(`删除站点「${s.name}」？`)) {
      removeStation(s.name);
      setSelection(null);
    }
  };
}

// ---------- 线路信息页（移植自 MetroDesktop） ----------

function renderLineInfo(detail: HTMLElement, lineId: string): void {
  const p = getState().project;
  const l = p.lines.find((x) => x.id === lineId);
  if (!l) return;
  const nowSeq = l.station_ids.filter((n) => !(l.future_stops ?? []).includes(n));
  const [start, end] = [nowSeq[0] ?? '—', nowSeq[nowSeq.length - 1] ?? '—'];
  const isLoop = l.station_ids.length > 2 && l.station_ids[0] === l.station_ids[l.station_ids.length - 1];

  // 属性标签
  const tags: string[] = [];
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
    </div>`;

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
  document.getElementById('btn-crowd-line')!.onclick = () => crowdModal(l.id);
  detail.querySelectorAll('select[data-seg]').forEach((el) => {
    el.addEventListener('change', () => {
      const i = Number((el as HTMLElement).dataset.seg);
      const k = (el as HTMLElement).dataset.k as 'curve' | 'type';
      const v = (el as HTMLSelectElement).value;
      const segs2 = (l.segments ?? []).map((sg, j) => (j === i ? { ...sg, [k]: v } : sg));
      upsertLine({ ...l, segments: segs2 });
    });
  });
  detail.querySelectorAll('input[data-es]').forEach((el) => {
    el.addEventListener('change', () => {
      const nm = (el as HTMLElement).dataset.es!;
      const set = new Set(l.express_stops ?? []);
      if ((el as HTMLInputElement).checked) set.add(nm);
      else set.delete(nm);
      applyLine({ express_stops: Array.from(set) });
    });
  });
  detail.querySelectorAll('button[data-rm-route]').forEach((el) => {
    el.addEventListener('click', () => {
      const i = Number((el as HTMLElement).dataset.rmRoute);
      const routings2 = (l.routings ?? []).filter((_, j) => j !== i);
      applyLine({ routings: routings2 });
    });
  });
  detail.querySelectorAll('.station-chain a[data-st]').forEach((a) => {
    a.addEventListener('click', () => {
      const nm = (a as HTMLElement).dataset.st!;
      setSelection({ type: 'station', name: nm });
      flyToStation(nm);
    });
  });
  document.getElementById('btn-add-route')!.onclick = () => addRouting(l.id);
  document.getElementById('btn-rename-line')!.onclick = () => renameLine(l.id);
  document.getElementById('btn-recolor-line')!.onclick = () => recolorLine(l.id);
  document.getElementById('btn-branch-line')!.onclick = () => {
    setTool('line');
    showToast(`点击「${l.name}」的中间站，从该站分叉画支线（Enter 完成）`);
  };
  document.getElementById('btn-merge-line')!.onclick = () => mergeModal(l.id);
  document.getElementById('btn-split-line')!.onclick = () => splitModal(l.id);
  document.getElementById('btn-del-line')!.onclick = () => {
    if (window.confirm(`删除线路「${l.name}」？`)) {
      removeLine(l.id);
      setSelection(null);
    }
  };
}

// ---------- 工具函数 ----------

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

function renderStatus(): void {
  const p = getState().project;
  const left = document.getElementById('status-left')!;
  const right = document.getElementById('status-right')!;
  left.textContent = `项目：${p.key_city || '未命名'}${getState().dirty ? ' · 未保存' : ''}`;
  right.textContent = `${p.stations.length} 站 · ${p.lines.length} 线${getState().futureMode ? ' · 未来模式' : ''}`;
}

// ---------- 工具栏 ----------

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

function wireSearch(): void {
  const input = document.getElementById('search-input') as HTMLInputElement;
  const doSearch = async () => {
    const q = input.value.trim();
    if (!q) return;
    showToast('搜索中…');
    try {
      const center = map.getCenter();
      const res = await api.search(q, { lat: center.lat, lon: center.lng }, 8000, 10);
      searchHits = res.hits;
      if (res.hits.length === 0) {
        showToast('未找到匹配结果');
        return;
      }
      showSearchResults(res.hits);
      renderSearchResults();
    } catch (e) {
      showToast('搜索失败：' + (e as Error).message);
    }
  };
  document.getElementById('search-btn')!.addEventListener('click', doSearch);
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') doSearch();
  });
}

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

  document.getElementById('btn-new')!.addEventListener('click', () => {
    const city = window.prompt('城市名称（如 深圳）：', '');
    if (city === null) return;
    const p = emptyProject(city.trim());
    setProject(p);
    showToast('已新建项目');
  });

  document.getElementById('btn-open')!.addEventListener('click', () => openProjectModal());

  document.getElementById('btn-import')!.addEventListener('click', () => triggerImportFile());

  document.getElementById('btn-save')!.addEventListener('click', async () => {
    const p = getState().project;
    if (!p.key_city) {
      const city = window.prompt('请输入城市名称：', '');
      if (!city) return;
      p.key_city = city.trim();
      p.name = p.name || city.trim();
      markDirty();
    }
    showToast('保存中…');
    try {
      const res = await api.saveProject(JSON.parse(JSON.stringify(p)));
      p.id = res.id;
      setProject(p);
      refreshProjects();
      showToast('已保存');
    } catch (e) {
      showToast('保存失败：' + (e as Error).message);
    }
  });

  document.getElementById('btn-export')!.addEventListener('click', async () => {
    const p = getState().project;
    if (!p.key_city) {
      window.alert('请先填写城市名称');
      return;
    }
    try {
      const exported = await api.export(JSON.parse(JSON.stringify(p)));
      downloadJson(exported, `${p.key_city}地铁.json`);
      showToast('已导出 JSON');
    } catch (e) {
      showToast('导出失败：' + (e as Error).message);
    }
  });
}

async function refreshProjects(): Promise<void> {
  try {
    const res = await api.listProjects();
    projects = res.projects.map((p) => ({ id: p.id, name: p.name, key_city: p.key_city }));
  } catch {
    projects = [];
  }
}

function openProjectModal(): void {
  openModal('打开项目', `
    <div class="modal-list">
      ${projects.length === 0 ? '<p class="muted">暂无已保存项目</p>' : ''}
      ${projects
        .map(
          (p) => `
        <div class="sr-item" data-id="${esc(p.id)}">
          <span class="sr-name">${esc(p.name)}</span>
          <span class="sr-kind">${esc(p.key_city)} · ${esc(p.id)}</span>
          <span class="sr-actions">
            <button class="btn sm primary" data-act="open">打开</button>
            <button class="btn sm danger" data-act="del">删除</button>
          </span>
        </div>`,
        )
        .join('')}
    </div>`);
  document.querySelectorAll('#modal-body .sr-item').forEach((item) => {
    const id = (item as HTMLElement).dataset.id!;
    item.querySelector('[data-act="open"]')!.addEventListener('click', async (e) => {
      e.stopPropagation();
      try {
        const p = await api.getProject(id);
        setProject(p);
        closeModal();
        fitProject();
        showToast('已打开项目');
      } catch (err) {
        showToast('打开失败：' + (err as Error).message);
      }
    });
    item.querySelector('[data-act="del"]')!.addEventListener('click', async (e) => {
      e.stopPropagation();
      if (!window.confirm('删除该项目？')) return;
      try {
        await api.deleteProject(id);
        await refreshProjects();
        openProjectModal();
      } catch (err) {
        showToast('删除失败：' + (err as Error).message);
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
      showToast('导入失败：' + (err as Error).message);
    }
  };
  reader.onerror = () => showToast('读取文件失败');
  reader.readAsText(file);
}

// ---------- 编辑操作 ----------

function renameStation(name: string): void {
  const p = getState().project;
  const s = p.stations.find((x) => x.name === name);
  if (!s) return;
  const nn = window.prompt('新站名：', s.name);
  if (!nn || !nn.trim() || nn.trim() === s.name) return;
  const newName = nn.trim();
  if (p.stations.some((x) => x.name === newName)) {
    showToast('已存在同名站点');
    return;
  }
  renameStationInStore(name, newName);
  setSelection({ type: 'station', name: newName });
}

function renameLine(id: string): void {
  const p = getState().project;
  const l = p.lines.find((x) => x.id === id);
  if (!l) return;
  const nn = window.prompt('新线路名：', l.name);
  if (!nn || !nn.trim()) return;
  l.name = nn.trim();
  markDirty();
}

function recolorLine(id: string): void {
  const p = getState().project;
  const l = p.lines.find((x) => x.id === id);
  if (!l) return;
  const c = window.prompt('线路颜色（#RRGGBB）：', l.color);
  if (!c || !/^#[0-9a-fA-F]{6}$/.test(c.trim())) {
    if (c !== null) showToast('颜色格式应为 #RRGGBB');
    return;
  }
  l.color = c.trim();
  markDirty();
}

/** 添加交路（区间车）：从主线站点序列中选择起终点区间。 */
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
    const lo = Math.min(ia, ib);
    const hi = Math.max(ia, ib);
    const stations = l.station_ids.slice(lo, hi + 1);
    upsertLine({ ...l, routings: [...(l.routings ?? []), { name, stations }] });
    closeModal();
    showToast('已添加交路');
  };
}

/** 贯通：把另一条与本线共享端点的线并入本线。 */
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

/** 拆开：在中间站把本线拆成两条。 */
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
    showToast(`已在「${st}」拆开为 ${first.name} 与 ${second.name}`);
  };
}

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

function modeName(m: string): string {
  return m === 'ladder' ? '里程阶梯' : m === 'perKm' ? '每公里' : m === 'flat' ? '一票制' : m;
}

/** 票价体系编辑（完整：分段阶梯、线性延伸、换乘优惠、特殊线路、封顶、多票制）。 */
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
  document.getElementById('fare-save')!.onclick = () => {
    p.fare = collect();
    markDirty();
    closeModal();
    showToast('票价已保存');
  };
}

// ---------- 拥挤度编辑（按线路方向，对齐 crowd_rules） ----------

const DAY_WORK = ['mon', 'tue', 'wed', 'thu', 'fri'];
const DAY_WEEKEND = ['sat', 'sun'];

function daysKind(days?: string[]): 'all' | 'work' | 'weekend' | 'custom' {
  if (!days?.length) return 'all';
  const s = [...days].sort().join(',');
  if (s === [...DAY_WORK].sort().join(',')) return 'work';
  if (s === [...DAY_WEEKEND].sort().join(',')) return 'weekend';
  return 'custom';
}

function crowdModal(lineId: string): void {
  const p = getState().project;
  const l = p.lines.find((x) => x.id === lineId);
  if (!l) return;
  const dirIds = [`${l.id}_0`, `${l.id}_1`];
  const first = l.station_ids[0] ?? '';
  const last = l.station_ids[l.station_ids.length - 1] ?? '';
  const dirLabels = [`正向 ${first} → ${last}`, `反向 ${last} → ${first}`];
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
  const saveRules = (lineRules: CrowdRule[]): void => {
    const others = (p.crowd_rules ?? []).filter((r) => !dirIds.includes(r.id));
    p.crowd_rules = [...others, ...lineRules];
  };

  document.getElementById('crowd-save')!.onclick = () => {
    saveRules(collect());
    markDirty();
    closeModal();
    showToast('拥挤度已保存');
  };
  document.querySelectorAll('[data-crowd-row]').forEach((row) => {
    const sel = row.querySelector('[data-cf="days"]') as HTMLSelectElement;
    const custom = row.querySelector('[data-cf="daysCustom"]') as HTMLInputElement;
    sel.addEventListener('change', () => {
      custom.disabled = sel.value !== 'custom';
      if (sel.value !== 'custom') custom.value = '';
    });
  });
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

let navFrom = '';
let navTo = '';
let navWeight: PlanWeight = 'fast';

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
    navFrom = fromEl.value.trim();
    navTo = toEl.value.trim();
    navWeight = wEl.value as PlanWeight;
    const el = document.getElementById('nav-result');
    if (el) el.innerHTML = renderNavResult();
  };
  document.getElementById('nav-go')!.addEventListener('click', go);
  document.getElementById('nav-weight')!.addEventListener('change', go);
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

function renderNavResult(): string {
  const p = getState().project;
  const future = getState().futureMode;
  if (!navFrom || !navTo) return '<div class="muted small">请输入起点与终点站名</div>';
  if (navFrom === navTo) return '<div class="muted small">起点与终点相同</div>';
  const names = new Set(p.stations.map((s) => s.name));
  if (!names.has(navFrom)) return `<div class="muted small">未找到站点「${esc(navFrom)}」</div>`;
  if (!names.has(navTo)) return `<div class="muted small">未找到站点「${esc(navTo)}」</div>`;
  const route = planRoute(p, navFrom, navTo, { weight: navWeight, future });
  if (!route) return '<div class="muted small">未找到可行路线（站点可能未接入线路或不可达）</div>';
  return renderRouteHtml(route);
}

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
          <div class="small muted">${seg.distanceKm.toFixed(1)} km · ${seg.minutes} 分钟 · ${seg.stations.length - 1} 站${seg.direction ? ' · ' + esc(seg.direction) : ''}</div>
          <div class="station-chain">${chain}</div>
        </div>
        ${
          next
            ? `<div class="small" style="color:#c98200;margin:0 0 8px 2px">换乘：${esc(seg.to)}，${esc(seg.lineName)} → ${esc(next.lineName)}</div>`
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

function wireModal(): void {
  document.getElementById('modal-close')!.addEventListener('click', closeModal);
  document.getElementById('modal')!.addEventListener('click', (e) => {
    if (e.target === document.getElementById('modal')) closeModal();
  });
}

/** 页面退出（刷新 / 关闭标签）前：有未保存修改时让浏览器弹出「离开此页？」确认，用户可取消后先保存。 */
function wireBeforeUnload(): void {
  window.addEventListener('beforeunload', (e: BeforeUnloadEvent) => {
    if (!getState().dirty) return;
    e.preventDefault();
    e.returnValue = '';
  });
}

function wireBack(): void {
  document.getElementById('right-back')!.addEventListener('click', () => setSelection(null));
}

function openModal(title: string, bodyHtml: string): void {
  document.getElementById('modal-title')!.textContent = title;
  document.getElementById('modal-body')!.innerHTML = bodyHtml;
  document.getElementById('modal')!.classList.remove('hidden');
}

function closeModal(): void {
  document.getElementById('modal')!.classList.add('hidden');
}

function wireStatusBar(): void {
  map.on('mousemove', (e: LeafletMouseEvent) => {
    const coord = document.getElementById('status-coord')!;
    coord.textContent = `经纬度：${e.latlng.lat.toFixed(5)}, ${e.latlng.lng.toFixed(5)}`;
  });
}

let toastTimer: number | undefined;
function showToast(msg: string): void {
  const t = document.getElementById('toast')!;
  t.textContent = msg;
  t.classList.remove('hidden');
  if (toastTimer) window.clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => t.classList.add('hidden'), 2200);
}

function downloadJson(data: unknown, filename: string): void {
  const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  a.click();
  URL.revokeObjectURL(url);
}

function esc(s: string): string {
  return s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c] as string));
}
