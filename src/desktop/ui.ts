/**
 * 轻量 DOM 工具模块：以 el() 为核心构造节点，避免引入前端框架。
 *
 * 职责：提供无框架的 DOM 构建与展示辅助函数（创建节点、清空、卡片、键值行、磁贴、
 * 按钮、空状态、轻提示、格式化文本）。
 * 导出：el / clear / card / row / tile / button / empty / toast / fmtKm / fmtMinutes，
 * 以及聚合对象 UI（供页面以 window.UI 方式复用同一套 api 引用）。
 * 依赖：仅浏览器 DOM API，不依赖其它业务模块。
 * 约定：el() 的 html 属性直接写入 innerHTML，仅可用于可信内容；toast 依赖页面中的 #toast 节点。
 */

/**
 * 创建 DOM 元素并批量设置属性/子节点。
 * 特殊属性：class/text/html/style 走专用逻辑；on* 作为事件监听；其余走 setAttribute。
 * @param {string} tag 标签名
 * @param {object} [attrs] 属性对象；值为 null/false 的键被忽略
 * @param {HTMLElement|HTMLElement[]|string} [children] 子节点或文本
 * @return {HTMLElement} 构造好的元素
 */
/** el() 可接收的子节点类型：文本、数字或 DOM 节点；null/undefined/false 会被跳过。 */
export type ElChild = Node | string | number | null | undefined | false;
/** el() 的属性对象：class/text/html/style/on* 有专用处理，其余作为 HTML 属性写入。 */
export type ElAttrs = Record<string, unknown>;

// ---------- 节点构造 ----------

export function el(tag: string, attrs?: ElAttrs, children?: ElChild | ElChild[]): any {
  const node = document.createElement(tag);
  attrs = attrs || {};
  for (const k of Object.keys(attrs)) {
    const v: any = attrs[k];
    if (v == null || v === false) continue;
    if (k === 'class') node.className = v;
    else if (k === 'text') node.textContent = v;
    else if (k === 'html') node.innerHTML = v;
    else if (k === 'style') Object.assign(node.style, v);
    else if (k.startsWith('on') && typeof v === 'function') {
      node.addEventListener(k.slice(2).toLowerCase(), v);
    } else if (v === true) node.setAttribute(k, '');
    else node.setAttribute(k, v);
  }
  for (const child of (Array.isArray(children) ? children : (children ? [children] : []))) {
    if (child == null || child === false) continue;
    node.appendChild(typeof child === 'string' || typeof child === 'number'
      ? document.createTextNode(String(child)) : child as Node);
  }
  return node;
}

// ---------- 复合组件 ----------

/**
 * 清空节点的所有子节点。
 * @param {HTMLElement} node 目标节点
 * @return {HTMLElement} 同一节点，便于链式调用
 */
export function clear(node: HTMLElement): HTMLElement {
  while (node.firstChild) node.removeChild(node.firstChild);
  return node;
}

/**
 * 生成带标题的卡片容器。
 * @param {string} title 卡片标题；为空则不生成 h2
 * @param {HTMLElement|HTMLElement[]} children 卡片内容
 * @param {string} [note] 卡片底部说明文字（弱化小字）
 * @return {HTMLElement} 卡片节点
 */
export function card(title: string, children?: ElChild | ElChild[], note?: string): HTMLElement {
  const body = el('div', { class: 'card' });
  if (title) body.appendChild(el('h2', { text: title }));
  for (const c of (Array.isArray(children) ? children : [children])) {
    if (c) body.appendChild(c);
  }
  if (note) body.appendChild(el('div', { class: 'small muted', text: note }));
  return body;
}

/**
 * 生成“键-值”信息行，值缺失时显示破折号占位。
 * @param {string} k 键（标签）
 * @param {*} v 值
 * @return {HTMLElement} 行节点
 */
export function row(k: string, v: unknown): HTMLElement {
  return el('div', { class: 'row' }, [
    el('div', { class: 'k', text: k }),
    el('div', { class: 'v', text: v == null || v === '' ? '—' : String(v) })
  ]);
}

/**
 * 生成磁贴块：上方标签、下方大号数值，用于指标概览。
 * @param {string} label 标签
 * @param {string} value 数值文本
 * @return {HTMLElement} 磁贴节点
 */
export function tile(label: string, value: unknown): HTMLElement {
  return el('div', { class: 'tile' }, [
    el('div', { class: 'label', text: label }),
    el('div', { class: 'value', text: value })
  ]);
}

/**
 * 生成按钮，绑定点击回调并附加样式类。
 * @param {string} text 按钮文字
 * @param {Function} onClick 点击回调
 * @param {string} [cls] 附加样式类（secondary/ghost 等）
 * @return {HTMLElement} 按钮节点
 */
export function button(text: string, onClick: (ev: MouseEvent) => void, cls?: string): HTMLElement {
  return el('button', { class: 'btn ' + (cls || ''), text, onclick: onClick });
}

/**
 * 生成空状态提示块。
 * @param {string} text 提示文字；为空时显示“暂无数据”
 * @return {HTMLElement} 空状态节点
 */
export function empty(text?: string): HTMLElement {
  return el('div', { class: 'empty', text: text || '暂无数据' });
}

// ---------- 提示与格式化 ----------

// 复用同一个计时器，保证连续提示时以最后一次为准（2.2 秒后自动隐藏）。
let toastTimer: number | null = null;
/**
 * 在页面底部显示短暂提示，重复调用会重置隐藏计时。
 * @param {string} message 提示内容
 */
export function toast(message: string): void {
  const node = document.getElementById('toast');
  if (!node) return;
  node.textContent = message;
  node.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { node.hidden = true; }, 2200);
}

/**
 * 格式化里程为“X.X km”。
 * @param {number} v 里程（km）
 * @return {string} 格式化文本
 */
export function fmtKm(v: number): string {
  return Number(v || 0).toFixed(1) + ' km';
}

/**
 * 格式化秒数为分钟文本，至少 1 分钟。
 * @param {number} sec 秒数
 * @return {string} 形如“X 分钟”
 */
export function fmtMinutes(sec: number): string {
  const m = Math.max(1, Math.round((Number(sec) || 0) / 60));
  return m + ' 分钟';
}

/**
 * 汇总全部 DOM 工具函数，便于整体挂载或按属性访问（如 UI.el / UI.toast）。
 */
const api = { el, clear, card, row, tile, button, empty, toast, fmtKm, fmtMinutes };
/** UI 工具集：与具名导出指向同一批函数引用。 */
export const UI = api;
