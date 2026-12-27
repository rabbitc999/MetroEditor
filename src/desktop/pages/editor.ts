/**
 * 「线路编辑」功能页：把完整的地铁线路编辑器嵌入 Metro View 的侧栏/顶栏体系。
 * 通过 postMessage 与 editor.html 通信：宿主顶栏驱动编辑器，编辑器回传最新 JSON。
 *
 * 页面 id：editor（类名 editor-page / editor-frame，配合 styles.css 的 body.editor-mode 悬浮顶栏样式）。
 * 结构：一个占满内容区的 iframe（src = editor.html?embed=1，嵌入模式下隐藏编辑器自身的重复操作按钮），
 *       所有按钮统一放到宿主顶栏 ctx.setRight。
 *
 * ===== 消息桥协议（方向：宿主 → 编辑器，即 parent → iframe）=====
 *   metro-editor:load          { raw, name }      把当前浏览地图 JSON 载入编辑器；编辑器回 loaded 或 error
 *   metro-editor:cmd           { cmd }            顶栏命令：import / save / export / undo / redo / requestRaw / markSaved
 *                                                 （undo/redo/requestRaw/markSaved 由 embedBridge 直接处理，其余模拟点击编辑器内 #btn-<cmd>）
 *   metro-editor:markSaved     -                  通知编辑器本次内容已落盘，用于清除脏标记
 *   metro-editor:confirmResult { id, ok }         回传宿主原生确认框结果，解除编辑器内挂起的确认 Promise
 *
 * ===== 消息桥协议（方向：编辑器 → 宿主，即 iframe → parent）=====
 *   metro-editor:raw     { raw, name }    导出后的最新地图 JSON 与城市名；变更后约 200ms 防抖推送，requestRaw 时立即回传
 *   metro-editor:save    { raw, name }    编辑器内点击「保存」，请求宿主把最新 JSON 写入地图库
 *   metro-editor:dirty   { dirty }        脏标记变化（有未保存改动为 true）；宿主据此登记 saveEditor 供离开/退出确认
 *   metro-editor:loaded  { name }         载入当前地图成功
 *   metro-editor:error   { message }      载入或操作失败
 *   metro-editor:confirm { id, message, title }  编辑器请求原生确认框；宿主弹 window.desktop.confirm 后回 confirmResult
 *
 * ===== 未保存确认约定 =====
 *   ctx.setEditorState(dirty, save) 把编辑器脏状态与保存回调登记到宿主 App：
 *   切换页面或退出时若 dirty，App 先调 window.desktop.confirmSave，用户选「保存」才执行 save()；
 *   save() 返回 false 时 App 取消离开。因此保存逻辑必须返回是否成功。
 *
 * 数据：ctx.state.raw / ctx.state.mapName（当前浏览地图）；回写时经 ctx.loadData('<城市>_编辑.json', raw)
 *       保存为新的地图文件，不直接覆盖原地图。
 */

import { UI } from '../ui';
import type { PageContext } from '../types';

/**
 * 宿主编解码的 postMessage 消息体（两侧字段均可选，按 type 区分）：
 * - 宿主→编辑器：type='metro-editor:load' | 'metro-editor:cmd' | 'metro-editor:markSaved' | 'metro-editor:confirmResult'
 * - 编辑器→宿主：type='metro-editor:raw' | 'metro-editor:save' | 'metro-editor:dirty' | 'metro-editor:loaded' | 'metro-editor:error' | 'metro-editor:confirm'
 */
interface EditorMessage {
  type?: string;
  cmd?: string;
  raw?: unknown;
  name?: string;
  message?: string;
  dirty?: boolean;
  id?: number;
  title?: string;
  ok?: boolean;
}

declare global {
  interface Window {
    __editorMessageHandler?: (event: MessageEvent) => void;
  }
}

/**
 * 渲染线路编辑页：创建 iframe、注册消息监听与顶栏按钮。
 * 本页自身不直接渲染任何按钮到内容区，全部通过与 iframe 的 postMessage 协议协作；
 * 重复进入本页时会先摘除上一次注册的 message 监听，避免同一消息被处理多次。
 * @param {HTMLElement} content 页面内容容器
 * @param {object} ctx 应用上下文
 * @return {void}
 */
function render(content: HTMLElement, ctx: PageContext): void {
  // ---------- 创建 iframe（占满内容区，?embed=1 为嵌入模式） ----------
  const page = UI.el('div', { class: 'editor-page' });
  const frame = UI.el('iframe', {
    id: 'editorFrame',
    class: 'editor-frame',
    src: 'editor.html?embed=1',
    title: '线路编辑',
  });
  page.appendChild(frame);
  content.appendChild(page);

  // ---------- 协议下发工具与本地缓存 ----------
  // latestRaw / latestName：编辑器最近一次回传的 JSON 与城市名，作为「应用回浏览」与保存的数据来源。
  // dirty：编辑器是否有未保存改动（来自 metro-editor:dirty）。
  let latestRaw: unknown = null;
  let latestName = '';
  let dirty = false;

  /**
   * 向编辑器 iframe 发送一条消息；iframe 未就绪时静默忽略。
   * @param {Record<string, unknown>} msg 消息体，必须带 type 字段
   */
  const post = (msg: Record<string, unknown>) => {
    if (frame.contentWindow) frame.contentWindow.postMessage(msg, '*');
  };
  /**
   * 发送 metro-editor:cmd 命令：import/export 由编辑器内对应按钮响应，
   * undo/redo/requestRaw/markSaved 由 embedBridge 直接处理。
   * @param {string} name 命令名
   */
  const cmd = (name: string) => post({ type: 'metro-editor:cmd', cmd: name });

  /**
   * 把编辑器导出的 JSON 写入宿主地图库（<城市>_编辑.json），并通知编辑器清脏。
   * 宿主保存不依赖编辑器内部的独立项目存储，直接走 ctx.loadData 更新当前浏览数据。
   * @param {unknown} raw 编辑器导出的完整地图 JSON
   * @param {string} name 编辑器回传的城市名
   * @return {Promise<boolean>} 写入成功返回 true
   */
  const persistRaw = async (raw: unknown, name: string): Promise<boolean> => {
    try {
      const base = (name || ctx.state.mapName || '编辑地图').replace(/\.json$/i, '');
      const fileName = base + '_编辑.json';
      // 早期保存的编辑地图可能已丢失背景，若宿主当前地图带有背景几何则补回
      const obj = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : null;
      const hostBg = ctx.state.raw?.background;
      if (obj && (!obj.background || Object.keys(obj.background as Record<string, unknown>).length === 0)
        && hostBg && Object.keys(hostBg).length > 0) {
        obj.background = hostBg;
      }
      await ctx.loadData(fileName, raw);
      latestRaw = raw;
      latestName = name;
      post({ type: 'metro-editor:markSaved' });
      ctx.toast('已保存为 ' + fileName);
      return true;
    } catch (e) {
      ctx.toast('保存失败，' + (e as Error).message);
      return false;
    }
  };

  /**
   * 保存编辑器内容并同步到宿主地图库；返回是否保存成功。
   * 流程（供顶栏「保存」与 App 的未保存确认调用）：
   *   1. 下发 requestRaw 取编辑器最新 JSON（导出前编辑器已按插值曲线刷新轨道 polyline）；
   *   2. 收到 metro-editor:raw 后调用 persistRaw 写入宿主地图库并通知编辑器清脏；
   *   3. 收到 metro-editor:error 或 10 秒超时返回 false，避免永远挂起。
   * @param {boolean} force 主动点「保存」时为 true，即使尚未收到过数据也强制请求并落盘
   * @return {Promise<boolean>} true 表示保存成功、可安全离开编辑器
   */
  const saveEditor = (force = false): Promise<boolean> => new Promise((resolve) => {
    // 被动离开且从未收到过编辑器数据时无需保存，直接放行。
    if (!force && latestRaw == null) { resolve(true); return; }
    let settled = false;
    /**
     * 结束本次保存等待：清理超时器与临时监听，拿到 raw 时写入宿主地图库。
     * @param {boolean} ok 是否收到有效数据
     */
    const finish = async (ok: boolean) => {
      if (settled) return;
      settled = true;
      window.clearTimeout(timer);
      window.removeEventListener('message', onMsg);
      if (!ok || latestRaw == null) { resolve(false); return; }
      resolve(await persistRaw(latestRaw, latestName));
    };
    // 超时兜底：10 秒内未收到最新 JSON 时结束，避免永远挂起。
    const timer = window.setTimeout(() => { void finish(false); }, 10000);
    /** 保存期间的临时监听：只关心 raw / error 两类回包。 */
    const onMsg = (event: MessageEvent) => {
      const m = (event.data || {}) as EditorMessage;
      if (m.type === 'metro-editor:raw') {
        latestRaw = m.raw;
        latestName = m.name || '';
        void finish(true);
      } else if (m.type === 'metro-editor:error') {
        void finish(false);
      }
    };
    window.addEventListener('message', onMsg);
    cmd('requestRaw');
  });

  // ---------- 常驻消息监听：处理编辑器主动推送 ----------
  // 先摘除旧监听：页面重复渲染时避免多个 handler 并存。
  if (window.__editorMessageHandler) {
    window.removeEventListener('message', window.__editorMessageHandler);
  }
  /**
   * 宿主常驻监听器：更新最新 JSON / 脏状态，并把编辑器请求转成宿主 UI 行为。
   * @param {MessageEvent} event postMessage 事件
   */
  const onMessage = (event: MessageEvent) => {
    const msg = (event.data || {}) as EditorMessage;
    if (msg.type === 'metro-editor:raw') {
      // 仅缓存，供「应用回浏览」和 saveEditor 使用。
      latestRaw = msg.raw;
      latestName = msg.name || '';
    } else if (msg.type === 'metro-editor:save') {
      // 编辑器内点击「保存」：直接把最新 JSON 写入宿主地图库并清脏。
      if (msg.raw != null) void persistRaw(msg.raw, msg.name || '');
    } else if (msg.type === 'metro-editor:dirty') {
      // 脏状态同步给 App：离开/退出时据此决定是否弹保存确认。
      dirty = !!msg.dirty;
      ctx.setEditorState(dirty, saveEditor);
    } else if (msg.type === 'metro-editor:error') {
      ctx.toast(msg.message || '操作失败');
    } else if (msg.type === 'metro-editor:loaded') {
      ctx.toast('已载入当前地图到编辑器');
    } else if (msg.type === 'metro-editor:confirm' && typeof msg.id === 'number') {
      // 编辑器内的确认框请求：宿主弹 Windows 原生确认框，再按同一 id 回传结果。
      void window.desktop.confirm(msg.message || '请确认', msg.title || '请确认').then((ok) => {
        post({ type: 'metro-editor:confirmResult', id: msg.id, ok });
      });
    }
  };
  window.__editorMessageHandler = onMessage;
  window.addEventListener('message', onMessage);
  // 初始登记为“无未保存改动”，并带上保存回调，后续由 dirty 消息更新。
  ctx.setEditorState(false, saveEditor);

  // ---------- 宿主顶栏按钮 → 编辑器消息 ----------
  // 顶栏操作区沿用 Metro View 的按钮样式，编辑器自身重复的按钮在嵌入模式下隐藏。
  ctx.setRight([
    // 载入当前地图：把宿主正在浏览的 raw 以 metro-editor:load 推给编辑器。
    UI.button('载入当前地图', () => {
      if (!ctx.state.raw) { ctx.toast('当前没有可载入的地图'); return; }
      post({ type: 'metro-editor:load', raw: ctx.state.raw, name: ctx.state.mapName });
    }, 'secondary'),
    // 导入 / 导出由编辑器内同名按钮（#btn-import / #btn-export）响应；保存直接写入宿主地图库。
    UI.button('导入', () => cmd('import'), 'secondary'),
    UI.button('保存', () => { void saveEditor(true); }, 'secondary'),
    UI.button('导出', () => cmd('export'), 'secondary'),
    // 撤销/重做由 embedBridge 直接调用编辑器 store 的 undo/redo。
    UI.button('撤销', () => cmd('undo'), 'secondary'),
    UI.button('重做', () => cmd('redo'), 'secondary'),
    // 应用回浏览：把编辑器最新 JSON 另存为「<城市>_编辑.json」并设为当前地图，随后跳地图页。
    UI.button('应用回浏览', async () => {
      // 与其余顶栏按钮保持同一 secondary 样式
      if (latestRaw == null) { ctx.toast('编辑器还没有数据'); return; }
      // 文件名基于编辑器回传的城市名，缺失时退回当前地图名或默认名；去掉已有 .json 后缀。
      const base = (latestName || ctx.state.mapName || '编辑地图').replace(/\.json$/i, '');
      const name = base + '_编辑.json';
      try {
        await ctx.loadData(name, latestRaw);
        // 写入成功后通知编辑器清除脏标记，避免此后离开仍提示未保存。
        post({ type: 'metro-editor:markSaved' });
        ctx.toast('已保存为 ' + name + ' 并切换到浏览');
        ctx.go('map');
      } catch (e) {
        ctx.toast('应用失败，' + (e as Error).message);
      }
    }, 'secondary'),
  ]);
}

export default { render };
