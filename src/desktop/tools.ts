/**
 * 页面共享小工具模块：线路/站点条目、搜索框、时间格式等，挂到 PageTools。
 *
 * 职责：沉淀多个功能页重复使用的受控 DOM 片段构造器与轻量工具函数，
 * 统一列表项、状态标签、空状态、搜索过滤与相对时间的展示口径。
 * 导出：PageTools —— 聚合了 viewFor / statusTag / lineItem / lineList / stationItem /
 * filtered / searchInput / timeAgo / emptyAction 的对象（本文件各内部函数不单独导出）。
 * 依赖：./ui（UI.el、UI.button、UI.empty 等 DOM 构造）、./data（MetroData 派生数据查询）。
 * 约定：ctx 为页面上下文，含 state / data / go；列表项点击统一通过 ctx.go 跳转详情页。
 */
import { UI } from './ui';
import { MetroData as D } from './data';

// 聚合所有共享工具函数，文件末尾以 PageTools 导出。
const Tools: Record<string, any> = {};

// ---------- 时间轴与状态标签 ----------

/**
 * 取得指定时间轴的数据视图：若与当前视图时间轴一致则复用，否则复制并覆盖 future 标志。
 * @param {object} data MetroData 派生数据
 * @param {boolean} future 目标时间轴
 * @return {object} 数据视图
 */
function viewFor(data, future) {
  return future === undefined || future === data.future ? data : Object.assign({}, data, { future: !!future });
}

/**
 * 生成线路状态标签（现有/规划/未开通）。
 * 对应 MetroData.lineStatus 的 current / future / closed 三态。
 * @param {object} ctx 应用上下文
 * @param {string} id 线路 ID
 * @return {HTMLElement} 状态标签节点
 */
function statusTag(ctx, id) {
  const status = D.lineStatus(ctx.data, id);
  if (status === 'future') return UI.el('span', { class: 'tag warn', text: '规划' });
  if (status === 'current') return UI.el('span', { class: 'tag', text: '现有' });
  return UI.el('span', { class: 'tag danger', text: '未开通' });
}

// ---------- 列表条目 ----------

/**
 * 生成单条线路条目：色点、名称、里程/编组副标题、状态标签；点击跳转线路详情。
 * @param {object} ctx 应用上下文
 * @param {string} id 线路 ID
 * @param {object} [opts] 选项：future 时间轴、showStatus 是否显示状态标签
 * @return {HTMLElement} 线路条目节点
 */
function lineItem(ctx, id, opts) {
  opts = opts || {};
  const line = (ctx.data.raw.lines || {})[id];
  if (!line) return UI.el('div', { class: 'list-item muted', text: id });
  // 未显式指定时间轴时跟随当前 state.future，保证里程与顶部时间轴开关一致。
  const future = opts.future === undefined ? ctx.state.future : opts.future;
  const km = D.lineLength(viewFor(ctx.data, future), id);
  // 副标题由“里程 · 编组”拼接，缺失的项不占位。
  const subParts = [];
  if (km > 0) subParts.push(UI.fmtKm(km));
  if (line.formation && line.formation.length) subParts.push(line.formation.join('/'));
  const item = UI.el('div', { class: 'list-item' }, [
    UI.el('span', { class: 'line-dot', style: { background: line.color || '#12B7F5' } }),
    UI.el('div', { class: 'grow' }, [
      UI.el('div', { text: line.name || id }),
      UI.el('div', { class: 'sub', text: subParts.join(' · ') })
    ]),
    opts.showStatus === false ? null : statusTag(ctx, id),
    UI.el('span', { class: 'muted small', text: '›' })
  ]);
  item.addEventListener('click', () => ctx.go('line', { id }));
  return item;
}

/**
 * 生成线路列表：按线路名称中文排序后逐条调用 lineItem。
 * @param {object} ctx 应用上下文
 * @param {string[]} ids 线路 ID 数组
 * @param {object} [opts] 传给 lineItem 的选项
 * @return {HTMLElement} 列表容器
 */
function lineList(ctx, ids, opts) {
  const box = UI.el('div', { class: 'list' });
  if (!ids || !ids.length) {
    box.appendChild(UI.empty('暂无线路'));
    return box;
  }
  // 按中文名称排序，避免不同页面出现顺序不一致的线路列表。
  const sorted = ids.slice().sort((a, b) => {
    const na = ((ctx.data.raw.lines || {})[a] || {}).name || a;
    const nb = ((ctx.data.raw.lines || {})[b] || {}).name || b;
    return na.localeCompare(nb, 'zh-CN');
  });
  for (const id of sorted) box.appendChild(lineItem(ctx, id, opts));
  return box;
}

/**
 * 生成站点条目：点击跳转站点详情。
 * @param {object} ctx 应用上下文
 * @param {string} name 站名
 * @param {string} sub 副标题文本（如所属线路）
 * @return {HTMLElement} 站点条目节点
 */
function stationItem(ctx, name, sub) {
  const item = UI.el('div', { class: 'list-item' }, [
    UI.el('span', { class: 'line-dot', style: { background: '#12B7F5' } }),
    UI.el('div', { class: 'grow' }, [
      UI.el('div', { text: name }),
      UI.el('div', { class: 'sub', text: sub || '' })
    ]),
    UI.el('span', { class: 'muted small', text: '›' })
  ]);
  item.addEventListener('click', () => ctx.go('station', { name }));
  return item;
}

// ---------- 搜索与空状态 ----------

/**
 * 按子串（忽略大小写）过滤字符串数组；查询为空时原样返回。
 * @param {string[]} items 待过滤数组
 * @param {string} query 查询词
 * @return {string[]} 匹配项
 */
function filtered(items, query) {
  const q = String(query || '').trim().toLowerCase();
  if (!q) return items;
  return items.filter(s => String(s).toLowerCase().indexOf(q) >= 0);
}

/**
 * 生成搜索输入框，输入时以当前值回调 onChange。
 * @param {string} placeholder 占位提示
 * @param {Function} onChange 输入变化回调，接收输入值
 * @return {HTMLInputElement} 输入框节点
 */
function searchInput(placeholder, onChange) {
  const input = UI.el('input', {
    type: 'search', placeholder: placeholder || '搜索'
  });
  input.addEventListener('input', () => onChange(input.value));
  return input;
}

// ---------- 时间格式化和组装 ----------

/**
 * 把时间戳格式化为相对时间（“刚刚/N 分钟前/小时前/天前”），超过约一月显示日期。
 * @param {number} ts 毫秒时间戳
 * @return {string} 相对时间文本
 */
function timeAgo(ts) {
  const d = Date.now() - Number(ts || 0);
  if (!Number.isFinite(d) || d < 0) return '刚刚';
  if (d < 60000) return '刚刚';
  if (d < 3600000) return Math.floor(d / 60000) + ' 分钟前';
  if (d < 86400000) return Math.floor(d / 3600000) + ' 小时前';
  if (d < 2592000000) return Math.floor(d / 86400000) + ' 天前';
  return new Date(Number(ts)).toLocaleDateString('zh-CN');
}

/**
 * 生成带引导按钮的空状态块。
 * @param {string} text 提示文字
 * @param {string} buttonText 按钮文字；为空则不生成按钮
 * @param {Function} onClick 按钮点击回调
 * @return {HTMLElement} 空状态节点
 */
function emptyAction(text, buttonText, onClick) {
  return UI.el('div', { class: 'empty' }, [
    UI.el('div', { text: text }),
    buttonText ? UI.button(buttonText, onClick, 'secondary') : null
  ]);
}

// ---------- 导出 ----------

// 集中挂载到聚合对象，页面通过 PageTools.xxx 调用。
Tools.viewFor = viewFor;
Tools.statusTag = statusTag;
Tools.lineItem = lineItem;
Tools.lineList = lineList;
Tools.stationItem = stationItem;
Tools.filtered = filtered;
Tools.searchInput = searchInput;
Tools.timeAgo = timeAgo;
Tools.emptyAction = emptyAction;

/**
 * 页面共享工具集：聚合本文件全部构造函数，供各功能页直接复用。
 * 包含 viewFor、statusTag、lineItem、lineList、stationItem、filtered、
 * searchInput、timeAgo、emptyAction。
 */
export const PageTools = Tools;
