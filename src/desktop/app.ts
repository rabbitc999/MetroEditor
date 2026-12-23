/**
 * 应用外壳模块：集中管理全局状态、hash 路由、侧栏导航与地图数据加载。
 * 页面模块统一注册到 Pages，由 render() 按路由分发。
 *
 * 职责：
 * - 维护全局 state（地图 raw/派生 data、时间轴 future、查询条件、结果与设置）；
 * - 解析 `#/page?encodeURIComponent(JSON)` 形式的 hash 路由，负责 go / back；
 * - 构建侧栏导航、切换顶栏标题与右侧操作区，调用页面模块 render(content, ctx)；
 * - 选择并加载地图（指定地图 → 上次使用 → 优先北京 → 列表第一份）；
 * - 线路编辑页的未保存修改状态（dirty）与保存回调，供侧栏切换、离开页面与 Electron 退出确认使用。
 *
 * 导出：boot（启动流程）、loadData（加载/切换地图）、render（按当前 hash 重绘）、
 * go / back（路由跳转）、App（页面上下文 ctx 的别名）。
 * 依赖：./ui（DOM 工具与提示）、./data（MetroData 派生视图）、./pages（各功能页模块注册表 Pages），
 * 以及 window.desktop 桌面桥（地图读写、键值存储、confirmSave 确认框）。
 * 关键约定：
 * - 浏览器开发模式下 window.desktop 由 bridge.ts 的 HTTP 兜底提供；
 * - 仅当路由不是 editor 时清空 editorDirty，避免切换页面后残留脏标记；
 * - 未来模式（futureMode）改变会影响数据派生视图，因此切换后必须重新 loadData 再 render。
 */

import { UI } from './ui';
import { MetroData } from './data';
import { Pages } from './pages';

// ---------- 静态配置：侧栏图标 / 导航结构 / 标题映射 ----------

// 侧栏图标（线性 SVG，跟随激活态颜色变化）
const ICONS = {
  query: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="11" cy="11" r="7"/><path d="m20 20-3.5-3.5"/></svg>',
  map: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m3 6 6-3 6 3 6-3v15l-6 3-6-3-6 3z"/><path d="M9 3v15M15 6v15"/></svg>',
  city: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 21h18M5 21V7l7-4 7 4v14M9 21v-5h6v5M9 10h.01M15 10h.01"/></svg>',
  editor: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 20h9"/><path d="M16.5 3.5a2.12 2.12 0 0 1 3 3L7 19l-4 1 1-4Z"/></svg>',
  station: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M20 10c0 6-8 12-8 12S4 16 4 10a8 8 0 0 1 16 0Z"/><circle cx="12" cy="10" r="3"/></svg>',
  line: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="4" y="3" width="16" height="14" rx="3"/><path d="M4 11h16M8 17l-2 4M16 17l2 4M8 15h.01M16 15h.01"/></svg>',
  route: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="6" cy="19" r="3"/><circle cx="18" cy="5" r="3"/><path d="M12 19h4.5a3.5 3.5 0 0 0 0-7h-9a3.5 3.5 0 0 1 0-7H12"/></svg>',
  favorites: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m12 3 2.9 5.9 6.5.9-4.7 4.6 1.1 6.5L12 18l-5.8 3 1.1-6.5L2.6 9.8l6.5-.9z"/></svg>',
  history: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 12a9 9 0 1 0 3-6.7L3 8"/><path d="M3 3v5h5M12 7v5l3 2"/></svg>',
  commute: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 10.5 12 3l9 7.5"/><path d="M5 9.5V21h14V9.5"/><path d="M9 21v-6h6v6"/></svg>',
  checkin: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9"/><path d="m8 12 2.5 2.5L16 9"/></svg>',
  detector: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9"/><circle cx="12" cy="12" r="3"/><path d="M12 3v3M12 18v3M3 12h3M18 12h3"/></svg>',
  multistop: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="5" cy="18" r="2"/><circle cx="12" cy="12" r="2"/><circle cx="19" cy="6" r="2"/><path d="m6.6 16.5 4-3M13.4 10.5l4-3"/></svg>',
  coverage: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="3" width="7" height="7" rx="1"/><rect x="14" y="3" width="7" height="7" rx="1"/><rect x="3" y="14" width="7" height="7" rx="1"/><rect x="14" y="14" width="7" height="7" rx="1"/></svg>',
  maps: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2Z"/></svg>',
  settings: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.7 1.7 0 0 0 .3 1.9l.1.1-2 2-.1-.1a1.7 1.7 0 0 0-1.9-.3 1.7 1.7 0 0 0-1 1.5V21h-3v-.1a1.7 1.7 0 0 0-1-1.5 1.7 1.7 0 0 0-1.9.3l-.1.1-2-2 .1-.1a1.7 1.7 0 0 0 .3-1.9 1.7 1.7 0 0 0-1.5-1H3v-3h.1a1.7 1.7 0 0 0 1.5-1 1.7 1.7 0 0 0-.3-1.9l-.1-.1 2-2 .1.1a1.7 1.7 0 0 0 1.9.3H9a1.7 1.7 0 0 0 1-1.5V3h3v.1a1.7 1.7 0 0 0 1 1.5 1.7 1.7 0 0 0 1.9-.3l.1-.1 2 2-.1.1a1.7 1.7 0 0 0-.3 1.9V9a1.7 1.7 0 0 0 1.5 1H21v3h-.1a1.7 1.7 0 0 0-1.5 1z"/></svg>',
};

// 侧栏导航结构：分组标题 + 页面 id/名称。id 与 Pages 中的键一一对应。
const NAV = [
  {
    title: '基础功能', items: [
      { id: 'query', label: '路线查询', ico: '查' },
      { id: 'map', label: '线路地图', ico: '图' },
      { id: 'city', label: '城市详情', ico: '城' },
      { id: 'editor', label: '线路编辑', ico: '编' }
    ]
  },
  {
    title: '工具', items: [
      { id: 'station', label: '站点信息', ico: '站' },
      { id: 'line', label: '线路详情', ico: '线' },
      { id: 'route', label: '路线详情', ico: '路' },
      { id: 'favorites', label: '收藏路线', ico: '藏' },
      { id: 'history', label: '历史行程', ico: '史' },
      { id: 'commute', label: '通勤距离', ico: '勤' },
      { id: 'checkin', label: '站点打卡', ico: '卡' },
      { id: 'detector', label: '站点探测器', ico: '探' },
      { id: 'multistop', label: '多站规划', ico: '多' },
      { id: 'coverage', label: '覆盖预览', ico: '盖' }
    ]
  },
  {
    title: '管理', items: [
      { id: 'maps', label: '选择地图', ico: '库' },
      { id: 'settings', label: '设置', ico: '设' }
    ]
  }
];
// 页面 id 到顶栏标题的映射；未知 id 回退为应用名。
const TITLES = {
  query: '路线查询', map: '线路地图', city: '城市详情', editor: '线路编辑',
  station: '站点信息', line: '线路详情', route: '路线详情',
  favorites: '收藏路线', history: '历史行程', commute: '通勤距离',
  checkin: '站点打卡', detector: '站点探测器', multistop: '多站规划', coverage: '覆盖预览',
  maps: '选择地图', settings: '设置'
};

// ---------- 全局状态与编辑器脏标记 ----------

// 全局可变状态：地图原始数据/派生数据、查询条件、结果与各页面读写偏好。
const state: any = {
  mapName: '', raw: null, data: null, future: false,
  start: '', end: '', weight: 'fast', results: [], selected: null,
  settings: {}, params: {}
};

// 线路编辑页的未保存状态与保存回调，供离开页面 / 关闭窗口时确认。
let currentPage = '';
let editorDirty = false;
let editorSaveFn: (() => Promise<boolean>) | null = null;

// Electron 主进程通过 window.__metroIsDirty 读取脏标记；__metroEditorSave 供主进程触发保存。
Object.defineProperty(window, '__metroIsDirty', {
  configurable: true,
  get: () => editorDirty,
});
Object.defineProperty(window, '__metroEditorSave', {
  configurable: true,
  value: () => (editorSaveFn ? editorSaveFn() : Promise.resolve(true)),
});

// 传给每个页面 render() 的上下文：状态、跳转、提示、存储与顶栏操作区。
// 页面通过 ctx 读写全局状态并操作顶栏，避免直接依赖 app 内部实现。
const ctx: any = {
  state,
  /** @return {*} 当前派生地图数据（随 state.data 变化） */
  get data() { return state.data; },
  go,
  back,
  toast: UI.toast,
  /** 读取本地数据，缺失时返回默认值。 */
  load: (key, def) => window.desktop.readStore(key).then(v => v == null ? def : v),
  /** 写入本地数据。 */
  save: (key, value) => window.desktop.writeStore(key, value),
  /**
   * 重置顶栏右侧操作区并放入给定节点（支持单个节点或数组）。
   * @param {HTMLElement|HTMLElement[]|null} nodes 要展示的控件
   */
  setRight: (nodes) => {
    const bar = document.getElementById('topbarRight');
    UI.clear(bar);
    for (const n of (Array.isArray(nodes) ? nodes : (nodes ? [nodes] : []))) bar.appendChild(n);
  },
  /** 设置顶栏标题。 */
  setTitle: (title) => { document.getElementById('pageTitle').textContent = title; },
  /** 线路编辑页同步未保存状态及保存动作。 */
  setEditorState: (dirty, save) => { editorDirty = !!dirty; if (save) editorSaveFn = save; }
};

// ---------- 路由 ----------

/**
 * 解析 URL hash 为路由对象。
 * 形如 #/page?%7B...%7D，查询串是 JSON 经 encodeURIComponent 后的结果。
 * @return {{page: string, params: object}} 页面 id 与参数；解析失败时参数为空对象
 */
function parseHash() {
  const raw = location.hash.replace(/^#\/?/, '');
  if (!raw) return { page: 'query', params: {} };
  const [page, query] = raw.split('?');
  let params = {};
  if (query) {
    try { params = JSON.parse(decodeURIComponent(query)); } catch (e) { params = {}; }
  }
  return { page: page || 'query', params };
}

/**
 * 跳转页面：把参数序列化进 hash，由 hashchange 触发 render。
 * 目标与当前 hash 相同时不会触发 hashchange，故手动调用 render 强制刷新。
 * @param {string} page 页面 id
 * @param {object} [params] 传给页面的参数
 * @returns {void}
 */
function go(page, params = {}) {
  const url = '#/' + page + (params && Object.keys(params).length
    ? '?' + encodeURIComponent(JSON.stringify(params)) : '');
  if (location.hash === url) render();
  else location.hash = url;
}

/**
 * 返回上一页；无历史时回到查询页。
 * @returns {void}
 */
function back() {
  if (history.length > 1) history.back();
  else go('query');
}

// ---------- 侧栏导航 ----------

/**
 * 重建侧栏导航，高亮当前活动页面；点击项会关闭移动端抽屉并跳转。
 * 若当前正处于线路编辑页且有未保存修改，点击其它导航项前会先弹出保存确认：
 * 选择“取消”留在编辑页；选择“保存”但保存失败也会中止离开。
 * @param {string} active 当前页面 id
 */
function renderNav(active) {
  const nav = document.getElementById('nav');
  UI.clear(nav);
  for (const group of NAV) {
    if (group.title) nav.appendChild(UI.el('div', { class: 'nav-group', text: group.title }));
    for (const item of group.items) {
      nav.appendChild(UI.el('div', {
        class: 'nav-item' + (item.id === active ? ' active' : ''),
        onclick: async () => {
          // 关闭窄屏抽屉与编辑页专用侧栏。
          document.body.classList.remove('nav-open', 'editor-sidebar-open');
          // 离开编辑页前的未保存确认。
          if (currentPage === 'editor' && item.id !== 'editor' && editorDirty) {
            const choice = await window.desktop.confirmSave('leave');
            if (choice === 'cancel') return;
            if (choice === 'save' && editorSaveFn) {
              const ok = await editorSaveFn();
              if (!ok) { UI.toast('保存失败，已取消离开'); return; }
            }
            ctx.setEditorState(false);
          }
          go(item.id);
        }
      }, [
        UI.el('span', { class: 'ico', html: ICONS[item.id] || '' }),
        UI.el('span', { text: item.label })
      ]));
    }
  }
}

// ---------- 页面渲染 ----------

/**
 * 根据当前 hash 渲染页面：重建侧栏、设置标题、清空内容区并调用页面模块。
 * 页面未实现或抛错时展示空状态，避免整个应用崩溃。
 * @returns {void}
 */
function render() {
  const { page, params } = parseHash();
  currentPage = page;
  // 切到非编辑页时清除脏标记；编辑页自身会在渲染后重新同步状态。
  if (page !== 'editor') { editorDirty = false; editorSaveFn = null; }
  state.params = params;
  const module = Pages[page];
  const content = document.getElementById('content');
  UI.clear(content);
  // 地图/编辑页内容区铺满，不套用普通页面的留白容器。
  content.classList.toggle('map-mode', page === 'map' || page === 'editor');
  document.body.classList.toggle('editor-mode', page === 'editor');
  ctx.setTitle(TITLES[page] || 'Metro View');
  ctx.setRight(null);
  renderNav(page);
  // 页面模块未注册：显示占位空状态。
  if (!module) {
    content.appendChild(UI.empty('页面尚未实现：' + page));
    return;
  }
  try {
    module.render(content, ctx);
  } catch (e) {
    console.error(e);
    content.appendChild(UI.empty('页面出错：' + e.message));
  }
}

// ---------- 地图数据加载 ----------

/**
 * 加载并解析地图：选择目标地图（优先指定值→上次使用→北京→第一份），
 * 读取 JSON 文本后交给 MetroData.create 生成派生视图，并持久化“上次地图”。
 * 会重置查询结果与选中项。
 * 传入 rawOverride 时跳过地图库读取（用于编辑器保存/导入后直接刷新当前数据）。
 * @param {string} [name] 指定地图名；省略时按上述优先级选择
 * @param {object|string} [rawOverride] 直接传入或覆盖的地图原始数据；传入时会写回地图库
 * @returns {Promise<void>}
 */
async function loadData(name?: string, rawOverride?: any) {
  let raw;
  let chosen = name || state.mapName;
  // 分支一：外部直接提供 raw（编辑器/导入场景），写入地图库并沿用或生成文件名。
  if (rawOverride != null) {
    raw = typeof rawOverride === 'string' ? JSON.parse(rawOverride) : rawOverride;
    if (!chosen) chosen = (raw.key_city || '编辑地图') + '_编辑.json';
    if (!chosen.endsWith('.json')) chosen += '.json';
    await window.desktop.saveMap(chosen, JSON.stringify(raw, null, 1));
  } else {
    // 分支二：从地图库读取，按“指定 → 上次使用 → 北京 → 第一份”的顺序选择地图。
    const maps = await window.desktop.listMaps();
    if (!maps.length) throw new Error('没有找到地图数据');
    if (!chosen || !maps.some(m => m.name === chosen)) {
      const saved = await ctx.load('lastMap', '');
      chosen = maps.some(m => m.name === saved) ? saved :
        (maps.find(m => m.name.indexOf('北京') >= 0) || maps[0]).name;
    }
    const rawText = await window.desktop.readMap(chosen);
    if (!rawText) throw new Error('读取地图失败：' + chosen);
    raw = JSON.parse(rawText);
  }
  // 更新全局状态并重建派生索引（索引依赖 future 时间轴标志）。
  state.mapName = chosen;
  state.raw = raw;
  state.data = MetroData.create(raw, state.future);
  document.getElementById('statusMap').textContent = '当前地图：' + chosen.replace('.json', '');
  await ctx.save('lastMap', chosen);
  // 切换地图后旧的查询结果与选中项不再有效。
  state.results = [];
  state.selected = null;
}

// ---------- 启动流程 ----------

/**
 * 启动流程：读取设置并同步到 UI，绑定未来模式/菜单/hashchange 事件，加载地图后首次渲染。
 * @returns {Promise<void>}
 */
async function boot() {
  // 读取持久化设置并同步到状态与顶栏开关。
  state.settings = await ctx.load('settings', {}) || {};
  state.future = !!state.settings.futureMode;
  state.weight = state.settings.weight || 'fast';
  document.getElementById('futureToggle').checked = state.future;

  // 切换时间轴需重载数据（地图派生视图依赖 future 标志）并重绘。
  document.getElementById('futureToggle').addEventListener('change', async (e) => {
    state.future = e.target.checked;
    state.settings.futureMode = state.future;
    await ctx.save('settings', state.settings);
    await loadData(state.mapName);
    render();
  });
  // 窄屏下用菜单按钮切换侧栏抽屉的显隐。
  document.getElementById('menuBtn').addEventListener('click', () => {
    if (document.body.classList.contains('editor-mode')) {
      document.body.classList.toggle('editor-sidebar-open');
    } else {
      document.body.classList.toggle('nav-open');
    }
  });
  // 监听 hash 变化驱动页面切换（未被 go() 覆盖的场景，如浏览器前进后退）。
  window.addEventListener('hashchange', render);
  // 浏览器模式下刷新/关闭页面时，编辑页有未保存改动也提示一次（Electron 由主进程弹原生框）
  if (!navigator.userAgent.includes('Electron')) {
    window.addEventListener('beforeunload', (e) => {
      if (!editorDirty) return;
      e.preventDefault();
      e.returnValue = '';
    });
  }

  // 首次加载地图并渲染；失败时在内容区展示错误原因。
  try {
    await loadData();
    render();
  } catch (e) {
    const content = document.getElementById('content');
    content.appendChild(UI.empty('启动失败：' + e.message));
  }
}

// ---------- 导出 ----------

// 暴露给页面：切换地图后可主动触发重载与重绘。
ctx.loadData = loadData;
ctx.render = render;
/**
 * 应用外壳的对外接口。
 * boot / loadData / render 为具名导出；App 为页面上下文 ctx 的别名（ctx 额外挂载了 loadData、render，
 * 因此同样实现 PageContext 中的同名方法）。
 */
export { boot, loadData, render, go, back, ctx as App };
